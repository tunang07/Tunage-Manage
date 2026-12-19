import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import {
  InMemoryAuthRateLimitStore,
  OWNER_COOKIE_NAME,
  OwnerAuthAdapter,
  createOwnerSessionToken,
  hashOwnerPasswordScrypt,
} from "../server/adapters/owner-auth-adapter";
import { InMemoryChatRateLimiter } from "../server/adapters/pg-chat-rate-limiter";
import { MultiProviderAiRouter } from "../server/domain/aiRouter";
import type { TanageAppEnv } from "../server/ports";
import {
  CHAT_RATE_LIMIT_MAX_REQUESTS,
  createChatRoutes,
} from "../server/routes/chat";
import { createWorkerApiApp } from "../worker/app";
import type { D1DatabaseCompat, D1PreparedStatementCompat } from "../worker/types";

const TEST_SECRET =
  "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
const OWNER_HASH = hashOwnerPasswordScrypt("TestOwnerPass#2026");

function buildValidCookie(nowSec = Math.floor(Date.now() / 1000)): string {
  const token = createOwnerSessionToken(
    {
      sub: "owner",
      iat: nowSec,
      exp: nowSec + 25 * 24 * 60 * 60,
      v: 1,
    },
    TEST_SECRET,
  );
  return `${OWNER_COOKIE_NAME}=${token}`;
}

function createSampleChatBody() {
  return {
    message: "Kiểm tra lịch học và giấc ngủ hôm nay giúp mình",
    history: [],
    context: {
      nowIso: "2026-12-19T14:00:00+07:00",
      timezone: "Asia/Ho_Chi_Minh",
      todayDateKey: "2026-12-19",
      currentMonthKey: "2026-12",
      activeTab: "routine",
      tutoringClassesAllowlist: [],
      coursesAllowlist: [],
      timeBlockCategoriesAllowlist: ["study", "code", "tutoring", "life"],
      snippetTechTagsAllowlist: [
        "TypeScript",
        "React/PWA",
        "SQL/Backend",
        "Rust",
        "DSA",
      ],
      freeSlots14d: [],
      scheduleConflicts: [],
    },
  };
}

describe("3. Backend `/api/chat`: Static GET, CSRF 403, Auth 401, Zod 400, Isolated chat_ratelimit 429 & Sanitized Parallel Ping", () => {
  it("GET /api/chat returns static status WITHOUT calling LLM or touching DB rate-limiter", async () => {
    let llmCalls = 0;
    const authStore = new InMemoryAuthRateLimitStore();
    const chatLimiter = new InMemoryChatRateLimiter();

    const ownerAuth = new OwnerAuthAdapter({
      rateLimitStore: authStore,
      env: {
        OWNER_PASSWORD_HASH: OWNER_HASH,
        SESSION_SECRET: TEST_SECRET,
        SESSION_VERSION: "1",
      },
    });

    const aiRouter = new MultiProviderAiRouter({
      env: { GEMINI_API_KEYS: "SECRET_GEMINI_KEY_XYZ" },
      fetchImpl: (async () => {
        llmCalls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const app = new Hono<TanageAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-get-1");
      await next();
    });
    app.route(
      "/api/chat",
      createChatRoutes(
        {
          ownerAuth,
          chatRateLimiter: chatLimiter,
          aiChatRouter: aiRouter,
        },
        { requireAuth: true },
      ),
    );

    const resUnauth = await app.request("https://tanage.app/api/chat");
    assert.equal(resUnauth.status, 200);
    const bodyUnauth = (await resUnauth.json()) as Record<string, unknown>;
    assert.equal(bodyUnauth.aiConfigured, true);
    assert.equal(bodyUnauth.authenticated, false);
    assert.equal(bodyUnauth.providerCount, 1);
    assert.equal(bodyUnauth.primaryProvider, "gemini");
    assert.equal(llmCalls, 0);

    const resAuth = await app.request("https://tanage.app/api/chat", {
      headers: { Cookie: buildValidCookie() },
    });
    assert.equal(resAuth.status, 200);
    const bodyAuth = (await resAuth.json()) as Record<string, unknown>;
    assert.equal(bodyAuth.authenticated, true);
    assert.equal(llmCalls, 0);
    assert.equal(chatLimiter.getBucketCount("chat:owner:owner"), 0);
  });

  it("enforces CSRF 403, Auth 401, Zod 400, and isolated chat_ratelimit 429 (40 req / 10 min) WITHOUT touching auth_ratelimit", async () => {
    const authStore = new InMemoryAuthRateLimitStore();
    const chatLimiter = new InMemoryChatRateLimiter();

    const ownerAuth = new OwnerAuthAdapter({
      rateLimitStore: authStore,
      env: {
        OWNER_PASSWORD_HASH: OWNER_HASH,
        SESSION_SECRET: TEST_SECRET,
        SESSION_VERSION: "1",
      },
    });

    const aiRouter = new MultiProviderAiRouter({
      env: { OPENAI_API_KEYS: "sk-test-secret-123" },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Đã nhận!",
                    mood: "idle",
                    proposedActions: [],
                    followUpChips: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch,
    });

    const app = new Hono<TanageAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-post-1");
      await next();
    });
    app.route(
      "/api/chat",
      createChatRoutes(
        {
          ownerAuth,
          chatRateLimiter: chatLimiter,
          aiChatRouter: aiRouter,
        },
        { requireAuth: true },
      ),
    );

    const validCookie = buildValidCookie();

    // 1. CSRF Failure (wrong origin) -> 403
    const csrfRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://attacker.example",
        Host: "tanage.app",
        Cookie: validCookie,
      },
      body: JSON.stringify(createSampleChatBody()),
    });
    assert.equal(csrfRes.status, 403);

    // 2. Auth Failure (missing cookie) -> 401
    const unauthRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
      },
      body: JSON.stringify(createSampleChatBody()),
    });
    assert.equal(unauthRes.status, 401);

    // 3. Zod Failure (history > 12 messages or disallowed image mimeType) -> 400
    const badMimeRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
        Cookie: validCookie,
      },
      body: JSON.stringify({
        ...createSampleChatBody(),
        image: {
          mimeType: "image/gif",
          base64Data: "AAAA1111BBBB2222CCCC",
        },
      }),
    });
    assert.equal(badMimeRes.status, 400);

    // 4. Dedicated chat_ratelimit: 40 allowed, 41st returns 429 + Retry-After
    for (let i = 0; i < CHAT_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const okRes = await app.request("https://tanage.app/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tanage.app",
          Host: "tanage.app",
          Cookie: validCookie,
        },
        body: JSON.stringify(createSampleChatBody()),
      });
      assert.equal(okRes.status, 200, `Request #${i + 1} should succeed`);
    }

    const limitedRes = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
        Cookie: validCookie,
      },
      body: JSON.stringify(createSampleChatBody()),
    });
    assert.equal(limitedRes.status, 429);
    const retryAfter = Number.parseInt(
      limitedRes.headers.get("Retry-After") ?? "0",
      10,
    );
    assert.ok(retryAfter > 0, "Expected positive Retry-After header on 429");

    // STRICT ISOLATION: auth_ratelimit MUST remain completely untouched!
    assert.equal(await authStore.getBucket("__global__"), null);
  });

  it("runs `{ action: 'ping' }` in parallel and sanitizes every error with ZERO leakage of API keys or upstream raw bodies", async () => {
    const authStore = new InMemoryAuthRateLimitStore();
    const chatLimiter = new InMemoryChatRateLimiter();

    const ownerAuth = new OwnerAuthAdapter({
      rateLimitStore: authStore,
      env: {
        OWNER_PASSWORD_HASH: OWNER_HASH,
        SESSION_SECRET: TEST_SECRET,
        SESSION_VERSION: "1",
      },
    });

    const SECRET_GEM = "AIzaSy-SUPER-SECRET-GEMINI-KEY-99999";
    const SECRET_OAI = "sk-proj-SUPER-SECRET-OPENAI-KEY-88888";
    const RAW_UPSTREAM_BODY =
      "INTERNAL_STACK_TRACE: invalid token AIzaSy-SUPER-SECRET-GEMINI-KEY-99999 on shard-7";

    let inFlight = 0;
    let maxConcurrency = 0;

    const mockFetch = (async (input: RequestInfo | URL) => {
      inFlight += 1;
      maxConcurrency = Math.max(maxConcurrency, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;

      const url = String(input);
      if (url.includes("generativelanguage")) {
        return new Response(RAW_UPSTREAM_BODY, { status: 401 });
      }
      return new Response("upstream rate limit secret payload", { status: 429 });
    }) as typeof fetch;

    const aiRouter = new MultiProviderAiRouter({
      env: {
        GEMINI_API_KEYS: SECRET_GEM,
        OPENAI_API_KEYS: SECRET_OAI,
      },
      fetchImpl: mockFetch,
    });

    const app = new Hono<TanageAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", "req-ping-1");
      await next();
    });
    app.route(
      "/api/chat",
      createChatRoutes(
        {
          ownerAuth,
          chatRateLimiter: chatLimiter,
          aiChatRouter: aiRouter,
        },
        { requireAuth: true },
      ),
    );

    const res = await app.request("https://tanage.app/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tanage.app",
        Host: "tanage.app",
        Cookie: buildValidCookie(),
      },
      body: JSON.stringify({ action: "ping" }),
    });

    assert.equal(res.status, 200);
    const rawText = await res.text();

    // Parallel execution verified
    assert.equal(maxConcurrency, 2, "Ping must probe providers in parallel");

    // ZERO secret or raw upstream body leakage
    assert.ok(!rawText.includes(SECRET_GEM));
    assert.ok(!rawText.includes(SECRET_OAI));
    assert.ok(!rawText.includes("INTERNAL_STACK_TRACE"));
    assert.ok(!rawText.includes("shard-7"));
    assert.ok(!rawText.includes("upstream rate limit secret payload"));

    const parsed = JSON.parse(rawText) as {
      readonly ok: boolean;
      readonly providers: ReadonlyArray<{
        readonly name: string;
        readonly status: string;
      }>;
      readonly healthyCount: number;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.healthyCount, 0);
    assert.equal(parsed.providers.length, 2);
    assert.equal(
      parsed.providers.find((p) => p.name === "gemini")?.status,
      "INVALID_KEY_401",
    );
    assert.equal(
      parsed.providers.find((p) => p.name === "openai")?.status,
      "RATE_LIMITED_429",
    );
  });

  it("Cloudflare Worker API (`worker/app.ts`) runs version, health, auth session & chat status cleanly", async () => {
    const mockD1: D1DatabaseCompat = {
      prepare(): D1PreparedStatementCompat {
        const stmt: D1PreparedStatementCompat = {
          bind() {
            return stmt;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [], success: true };
          },
          async run() {
            return { success: true, meta: { changes: 0, last_row_id: 1 } };
          },
        };
        return stmt;
      },
      async batch(stmts) {
        return stmts.map(() => ({ results: [], success: true }));
      },
    };

    const workerApp = createWorkerApiApp({
      DB: mockD1,
      SESSION_SECRET: TEST_SECRET,
      APP_VERSION: "2.0.0",
    });

    const versionRes = await workerApp.request("https://tanage.app/api/version");
    assert.equal(versionRes.status, 200);
    const versionJson = (await versionRes.json()) as Record<string, unknown>;
    assert.equal(versionJson.ok, true);
    assert.equal(versionJson.version, "2.0.0");

    const healthRes = await workerApp.request("https://tanage.app/api/v1/health");
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, "tanage-api");

    const sessionRes = await workerApp.request("https://tanage.app/api/auth/session");
    assert.equal(sessionRes.status, 200);
    const sessionJson = (await sessionRes.json()) as Record<string, unknown>;
    assert.equal(sessionJson.authenticated, false);
  });
});
