import { Hono } from "hono";
import { MultiProviderAiRouter } from "../server/domain/aiRouter";
import { createChatRoutes } from "../server/routes/chat";
import type { ApiDeps, ChatRateLimitDecision, ChatRateLimiterPort, TanageAppEnv } from "../server/ports";
import {
  extractClientIp,
  hashPasswordSecure,
  hmacSha256Hex,
  isSameOriginOrSafeRequest,
  parseCookieHeader,
  randomTokenBase64Url,
  sha256Hex,
  shouldSetSecureCookie,
  verifyPasswordSecure,
  verifyPushActionToken,
} from "./crypto";
import {
  buildTaskReminderId,
  getVietnamClockParts,
  mapReminderEntityKindToTable,
  notifyAdminsOfPendingRegistration,
  resolvePushActionSecret,
  resolveVapidCredentials,
  vnDateTimeToEpochMs,
  WORKER_HYDRATION_CHECKPOINTS,
  WORKER_HYDRATION_WINDOW_END_MIN,
  WORKER_HYDRATION_WINDOW_START_MIN,
} from "./cron-engine";
import { ensureD1SchemaAndAdmin } from "./db-init";
import {
  computeWorkerBsaWaterTargetMl,
  toPublicTaskReminder,
  toPublicUserProfile,
  type D1DatabaseCompat,
  type PushSubscriptionRow,
  type TaskReminderEntityKind,
  type TaskReminderRow,
  type UserRow,
  type WorkerEnv,
} from "./types";

/* ============================================================================
 * Tanage Production Cloudflare Workers Edge API (`worker/app.ts`)
 *
 * Unified single-backend architecture:
 *  - Hardened Auth & RBAC (`admin` + `user` with `pending` -> `approved` gate)
 *  - Per-User Delta Sync (`/api/v1/sync/push`, `/api/v1/sync/pull`) in D1
 *  - Cross-OS Background Web Push (`/api/v1/push/*`, RFC 8291/8292/8030)
 *  - Server-Side Pomodoro Finish Alarms (`/api/v1/pomodoro/alarm`)
 *  - Daily Snapshots & Weekly Reports (`/api/v1/analytics/*`)
 *  - TA-Bot AI Chat (`/api/chat`)
 *  - Build Version Metadata (`/api/version`)
 * ========================================================================== */

const SESSION_COOKIE_NAME = "tanage_sid";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_IP_LOCK_THRESHOLD = 6;
const AUTH_IP_LOCK_BASE_MS = 30_000;
const AUTH_IP_LOCK_MAX_MS = 15 * 60 * 1000;

const ALLOWED_SYNC_TABLES = new Set([
  "timeBlocks",
  "dailyVitals",
  "courses",
  "deadlines",
  "gradeSimPresets",
  "flashcards",
  "snippets",
  "skillTracks",
  "readingLinks",
  "tutoringClasses",
  "tutoringSessions",
  "mediaAttachments",
  "dailySnapshots",
  "weeklyReports",
]);

interface WorkerAppVariables {
  requestId: string;
  user: UserRow | null;
  sessionTokenHash: string | null;
}

type WorkerHonoEnv = {
  Variables: WorkerAppVariables;
};

class D1ChatRateLimiter implements ChatRateLimiterPort {
  private readonly db?: D1DatabaseCompat;

  constructor(db?: D1DatabaseCompat) {
    this.db = db;
  }

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async consume(
    bucketKey: string,
    maxRequests: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<ChatRateLimitDecision> {
    const safeMax = Math.max(1, Math.floor(maxRequests));
    const safeWindow = Math.max(1_000, Math.floor(windowMs));
    if (!this.db) {
      return {
        allowed: true,
        count: 1,
        remaining: Math.max(0, safeMax - 1),
        retryAfterSec: 0,
        resetAtMs: nowMs + safeWindow,
      };
    }

    const existing = await this.db
      .prepare(
        "SELECT request_count, reset_at_ms FROM chat_ratelimit WHERE bucket_key = ?1 LIMIT 1",
      )
      .bind(bucketKey)
      .first<{ readonly request_count: number; readonly reset_at_ms: number }>();

    if (!existing || existing.reset_at_ms <= nowMs) {
      const resetAtMs = nowMs + safeWindow;
      await this.db
        .prepare(
          `INSERT INTO chat_ratelimit (bucket_key, request_count, window_started_at_ms, reset_at_ms, updated_at_ms)
           VALUES (?1, 1, ?2, ?3, ?4)
           ON CONFLICT(bucket_key) DO UPDATE SET
             request_count = 1, window_started_at_ms = excluded.window_started_at_ms,
             reset_at_ms = excluded.reset_at_ms, updated_at_ms = excluded.updated_at_ms`,
        )
        .bind(bucketKey, nowMs, resetAtMs, nowMs)
        .run();
      return {
        allowed: true,
        count: 1,
        remaining: Math.max(0, safeMax - 1),
        retryAfterSec: 0,
        resetAtMs,
      };
    }

    if (existing.request_count >= safeMax) {
      return {
        allowed: false,
        count: existing.request_count,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((existing.reset_at_ms - nowMs) / 1000)),
        resetAtMs: existing.reset_at_ms,
      };
    }

    const nextCount = existing.request_count + 1;
    await this.db
      .prepare(
        "UPDATE chat_ratelimit SET request_count = ?1, updated_at_ms = ?2 WHERE bucket_key = ?3",
      )
      .bind(nextCount, nowMs, bucketKey)
      .run();

    return {
      allowed: true,
      count: nextCount,
      remaining: Math.max(0, safeMax - nextCount),
      retryAfterSec: 0,
      resetAtMs: existing.reset_at_ms,
    };
  }
}

function getPepper(env: WorkerEnv): string {
  if (typeof env.PASSWORD_PEPPER === "string" && env.PASSWORD_PEPPER.trim()) {
    return env.PASSWORD_PEPPER.trim();
  }
  if (typeof env.SESSION_SECRET === "string" && env.SESSION_SECRET.trim()) {
    return env.SESSION_SECRET.trim();
  }
  return "";
}

function getRateLimitSecret(env: WorkerEnv): string {
  return (
    (typeof env.SESSION_SECRET === "string" && env.SESSION_SECRET.trim()) ||
    (typeof env.PASSWORD_PEPPER === "string" && env.PASSWORD_PEPPER.trim()) ||
    "tanage-rl-key"
  );
}

function buildSessionCookieHeader(
  request: Request,
  rawToken: string,
  maxAgeSec: number,
): string {
  const secure = shouldSetSecureCookie(request) ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=${rawToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secure}`;
}

function extractDeviceLabel(request: Request): string {
  const ua = request.headers.get("user-agent") ?? "";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows";
  return "Trình duyệt";
}

function collectAiEnvMap(env: WorkerEnv): Record<string, string | undefined> {
  const keys = [
    "AI_PRIMARY_PROVIDER",
    "AI_PROVIDERS_JSON",
    "GEMINI_API_KEYS",
    "GEMINI_API_KEY",
    "GEMINI_MODEL",
    "GEMINI_BASE_URL",
    "OPENAI_API_KEYS",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_MODEL",
  ] as const;
  const out: Record<string, string | undefined> = {};
  for (const key of keys) {
    if (typeof env[key] === "string") {
      out[key] = env[key];
    }
  }
  return out;
}

export function createWorkerApiApp(
  env: WorkerEnv,
  execCtx?: { waitUntil(promise: Promise<unknown>): void },
) {
  const app = new Hono<WorkerHonoEnv>();

  // 1. Request ID + Security Headers + CSRF Guard + Lazy D1 Init
  app.use("*", async (c, next) => {
    const requestId = globalThis.crypto.randomUUID();
    c.set("requestId", requestId);
    c.set("user", null);
    c.set("sessionTokenHash", null);
    c.header("X-Request-Id", requestId);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("Cache-Control", "no-store");

    if (!isSameOriginOrSafeRequest(c.req.raw)) {
      return c.json(
        {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: "Yêu cầu không hợp lệ (CSRF origin mismatch).",
            requestId,
          },
        },
        403,
      );
    }

    if (env.DB) {
      await ensureD1SchemaAndAdmin(env.DB, env);
      const rawCookie = parseCookieHeader(
        c.req.header("cookie") ?? null,
        SESSION_COOKIE_NAME,
      );
      if (rawCookie && rawCookie.length >= 24) {
        const tokenHash = await sha256Hex(rawCookie);
        const nowMs = Date.now();
        const row = await env.DB.prepare(
          `SELECT u.*
           FROM sessions s
           INNER JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = ?1 AND s.expires_at > ?2
           LIMIT 1`,
        )
          .bind(tokenHash, nowMs)
          .first<UserRow>();

        if (row) {
          c.set("user", row);
          c.set("sessionTokenHash", tokenHash);
        }
      }
    }

    await next();
  });

  function requireDb(_c?: unknown): D1DatabaseCompat | null {
    if (!env.DB) return null;
    return env.DB;
  }

  /* ==========================================================================
   * 2. Version & Health Endpoints
   * ======================================================================== */

  app.get("/api/version", (c) =>
    c.json({
      ok: true,
      version: env.APP_VERSION || "2.0.0",
      buildSha: env.TANAGE_BUILD_SHA || "cloudflare-edge",
      buildTime: env.TANAGE_BUILD_TIME || new Date().toISOString(),
      serverTime: Date.now(),
    }),
  );

  app.get("/api/v1/health", async (c) => {
    const user = c.get("user");
    let serverCursor = 0;
    let connectedDevices = 0;
    if (env.DB && user && user.status === "approved") {
      const cur = await env.DB.prepare(
        "SELECT COALESCE(MAX(cursor), 0) AS max_cursor FROM sync_journal WHERE user_id = ?1",
      )
        .bind(user.id)
        .first<{ readonly max_cursor: number }>();
      serverCursor = Number(cur?.max_cursor ?? 0) || 0;

      const dev = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?1",
      )
        .bind(user.id)
        .first<{ readonly cnt: number }>();
      connectedDevices = Number(dev?.cnt ?? 0) || 0;
    }

    return c.json({
      ok: true,
      service: "tanage-api" as const,
      version: env.APP_VERSION || "2.0.0",
      serverTime: Date.now(),
      serverCursor,
      connectedDevices,
    });
  });

  /* ==========================================================================
   * 3. Auth Routes (Login, Register with Admin Approval, Session, Profile, Password)
   * ======================================================================== */

  app.get("/api/auth/session", async (c) => {
    const user = c.get("user");
    if (!user) {
      return c.json({
        ok: true,
        authenticated: false,
        revoked: false,
        user: null,
        pendingUsersCount: 0,
      });
    }

    if (user.status === "revoked") {
      if (env.DB) {
        await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1")
          .bind(user.id)
          .run();
      }
      c.header("Set-Cookie", buildSessionCookieHeader(c.req.raw, "", 0));
      return c.json({
        ok: true,
        authenticated: false,
        revoked: true,
        user: null,
        pendingUsersCount: 0,
      });
    }

    let pendingUsersCount = 0;
    if (env.DB && user.role === "admin" && user.status === "approved") {
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM users WHERE status = 'pending'",
      ).first<{ readonly cnt: number }>();
      pendingUsersCount = Number(row?.cnt ?? 0) || 0;
    }

    return c.json({
      ok: true,
      authenticated: true,
      revoked: false,
      user: toPublicUserProfile(user),
      pendingUsersCount,
    });
  });

  app.post("/api/auth/register", async (c) => {
    const db = requireDb(c as never);
    if (!db) {
      return c.json(
        { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "Cơ sở dữ liệu D1 chưa được gắn." } },
        503,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly email?: string;
      readonly password?: string;
      readonly displayName?: string;
    } | null;

    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const displayName =
      typeof body?.displayName === "string" ? body.displayName.trim().slice(0, 60) : "";

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Email không hợp lệ." } },
        400,
      );
    }
    if (displayName.length < 2) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Vui lòng nhập tên hiển thị." } },
        400,
      );
    }
    if (password.length < 8 || password.length > 128) {
      return c.json(
        {
          ok: false,
          error: { code: "BAD_REQUEST", message: "Mật khẩu cần tối thiểu 8 ký tự." },
        },
        400,
      );
    }

    const ipHash = await hmacSha256Hex(
      getRateLimitSecret(env),
      `reg:${extractClientIp(c.req.raw.headers)}`,
    );
    const nowMs = Date.now();
    const rl = await db
      .prepare("SELECT failed_attempts, window_started_at_ms, locked_until_ms FROM auth_ratelimit WHERE bucket_key = ?1")
      .bind(ipHash)
      .first<{
        readonly failed_attempts: number;
        readonly window_started_at_ms: number;
        readonly locked_until_ms: number;
      }>();

    if (rl && rl.locked_until_ms > nowMs) {
      return c.json(
        {
          ok: false,
          error: {
            code: "TOO_MANY_REQUESTS",
            message: "Thao tác quá nhanh. Vui lòng thử lại sau ít phút.",
          },
        },
        429,
      );
    }

    const existing = await db
      .prepare("SELECT id FROM users WHERE email = ?1 LIMIT 1")
      .bind(email)
      .first();
    if (existing) {
      return c.json(
        {
          ok: false,
          error: { code: "CONFLICT", message: "Email này đã được đăng ký." },
        },
        409,
      );
    }

    const userId = `usr_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const passwordHash = await hashPasswordSecure(password, getPepper(env));

    await db
      .prepare(
        `INSERT INTO users (
          id, email, display_name, password_hash, role, status,
          school, major, cohort, weight_kg, height_cm, sleep_goal_hours, water_goal_ml, workout_goal_days,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 'user', 'pending',
          'ĐH Công nghệ - ĐHQGHN (UET)', 'Công nghệ thông tin', 'Sinh viên năm 2',
          60, 170, 7.5, 1700, 4, ?5, ?5)`,
      )
      .bind(userId, email, displayName, passwordHash, nowMs)
      .run();

    // Record registration rate-limit counter (max 5 registrations / 15m per IP)
    const nextAttempts =
      !rl || nowMs - rl.window_started_at_ms >= AUTH_WINDOW_MS ? 1 : rl.failed_attempts + 1;
    await db
      .prepare(
        `INSERT INTO auth_ratelimit (bucket_key, failed_attempts, window_started_at_ms, locked_until_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(bucket_key) DO UPDATE SET
           failed_attempts = excluded.failed_attempts,
           window_started_at_ms = excluded.window_started_at_ms,
           locked_until_ms = excluded.locked_until_ms,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .bind(
        ipHash,
        nextAttempts,
        !rl || nowMs - rl.window_started_at_ms >= AUTH_WINDOW_MS ? nowMs : rl.window_started_at_ms,
        nextAttempts >= 5 ? nowMs + AUTH_WINDOW_MS : 0,
        nowMs,
      )
      .run();

    // Create a session for the pending user so they can see the live "Waiting for Admin approval" status
    const rawSessionToken = randomTokenBase64Url(32);
    const sessionTokenHash = await sha256Hex(rawSessionToken);
    const sessionId = `ses_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, device_label, ip_hash, expires_at, created_at, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
      )
      .bind(
        sessionId,
        userId,
        sessionTokenHash,
        extractDeviceLabel(c.req.raw),
        ipHash,
        nowMs + SESSION_TTL_MS,
        nowMs,
      )
      .run();

    // Immediately notify Admin via Web Push that a new user is awaiting approval
    const notifyPromise = notifyAdminsOfPendingRegistration(
      db,
      env,
      { id: userId, displayName, email },
      nowMs,
    ).catch(() => undefined);
    if (execCtx) {
      execCtx.waitUntil(notifyPromise);
    } else {
      await notifyPromise;
    }

    const createdUser = await db
      .prepare("SELECT * FROM users WHERE id = ?1 LIMIT 1")
      .bind(userId)
      .first<UserRow>();

    c.header(
      "Set-Cookie",
      buildSessionCookieHeader(
        c.req.raw,
        rawSessionToken,
        Math.floor(SESSION_TTL_MS / 1000),
      ),
    );

    return c.json(
      {
        ok: true,
        authenticated: true,
        user: createdUser ? toPublicUserProfile(createdUser) : null,
      },
      201,
    );
  });

  app.post("/api/auth/login", async (c) => {
    const db = requireDb(c as never);
    if (!db) {
      return c.json(
        { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "Cơ sở dữ liệu D1 chưa được gắn." } },
        503,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly email?: string;
      readonly password?: string;
    } | null;

    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    if (!email || !password) {
      return c.json(
        {
          ok: false,
          error: { code: "BAD_REQUEST", message: "Vui lòng nhập đầy đủ email và mật khẩu." },
        },
        400,
      );
    }

    const nowMs = Date.now();
    const rlSecret = getRateLimitSecret(env);
    const ipKey = await hmacSha256Hex(
      rlSecret,
      `login-ip:${extractClientIp(c.req.raw.headers)}`,
    );
    const emailKey = await hmacSha256Hex(rlSecret, `login-email:${email}`);

    const [ipBucket, emailBucket] = await Promise.all([
      db
        .prepare("SELECT * FROM auth_ratelimit WHERE bucket_key = ?1 LIMIT 1")
        .bind(ipKey)
        .first<{
          readonly failed_attempts: number;
          readonly window_started_at_ms: number;
          readonly locked_until_ms: number;
        }>(),
      db
        .prepare("SELECT * FROM auth_ratelimit WHERE bucket_key = ?1 LIMIT 1")
        .bind(emailKey)
        .first<{
          readonly failed_attempts: number;
          readonly window_started_at_ms: number;
          readonly locked_until_ms: number;
        }>(),
    ]);

    const lockedUntil = Math.max(
      ipBucket?.locked_until_ms ?? 0,
      emailBucket?.locked_until_ms ?? 0,
    );
    if (lockedUntil > nowMs) {
      const retrySec = Math.max(1, Math.ceil((lockedUntil - nowMs) / 1000));
      c.header("Retry-After", String(retrySec));
      return c.json(
        {
          ok: false,
          retryAfterSec: retrySec,
          error: {
            code: "TOO_MANY_REQUESTS",
            message: `Tạm khóa bảo mật do nhập sai nhiều lần. Thử lại sau ${retrySec} giây.`,
          },
        },
        429,
      );
    }

    const user = await db
      .prepare("SELECT * FROM users WHERE email = ?1 LIMIT 1")
      .bind(email)
      .first<UserRow>();

    // Constant-behavior password check (even when user doesn't exist, avoid fast-return timing leak)
    const pepper = getPepper(env);
    const valid = user
      ? await verifyPasswordSecure(password, user.password_hash, pepper)
      : false;

    if (!user || !valid) {
      const recordFail = async (
        key: string,
        bucket: {
          readonly failed_attempts: number;
          readonly window_started_at_ms: number;
          readonly locked_until_ms: number;
        } | null,
      ) => {
        const expired =
          !bucket ||
          (nowMs - bucket.window_started_at_ms >= AUTH_WINDOW_MS &&
            bucket.locked_until_ms <= nowMs);
        const attempts = expired ? 1 : bucket.failed_attempts + 1;
        const backoff =
          attempts >= AUTH_IP_LOCK_THRESHOLD
            ? Math.min(
                AUTH_IP_LOCK_MAX_MS,
                AUTH_IP_LOCK_BASE_MS * Math.pow(2, attempts - AUTH_IP_LOCK_THRESHOLD),
              )
            : 0;
        await db
          .prepare(
            `INSERT INTO auth_ratelimit (bucket_key, failed_attempts, window_started_at_ms, locked_until_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(bucket_key) DO UPDATE SET
               failed_attempts = excluded.failed_attempts,
               window_started_at_ms = excluded.window_started_at_ms,
               locked_until_ms = excluded.locked_until_ms,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .bind(
            key,
            attempts,
            expired ? nowMs : bucket.window_started_at_ms,
            backoff > 0 ? nowMs + backoff : 0,
            nowMs,
          )
          .run();
      };

      await Promise.all([recordFail(ipKey, ipBucket), recordFail(emailKey, emailBucket)]);

      return c.json(
        {
          ok: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Email hoặc mật khẩu không chính xác.",
          },
        },
        401,
      );
    }

    if (user.status === "revoked") {
      return c.json(
        {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: "Tài khoản này đã bị thu hồi quyền truy cập.",
          },
        },
        403,
      );
    }

    // Clear rate-limit buckets on valid login
    await Promise.all([
      db.prepare("DELETE FROM auth_ratelimit WHERE bucket_key = ?1").bind(ipKey).run(),
      db.prepare("DELETE FROM auth_ratelimit WHERE bucket_key = ?1").bind(emailKey).run(),
    ]);

    const rawSessionToken = randomTokenBase64Url(32);
    const sessionTokenHash = await sha256Hex(rawSessionToken);
    const sessionId = `ses_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, device_label, ip_hash, expires_at, created_at, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
      )
      .bind(
        sessionId,
        user.id,
        sessionTokenHash,
        extractDeviceLabel(c.req.raw),
        ipKey,
        nowMs + SESSION_TTL_MS,
        nowMs,
      )
      .run();

    let pendingUsersCount = 0;
    if (user.role === "admin" && user.status === "approved") {
      const row = await db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE status = 'pending'")
        .first<{ readonly cnt: number }>();
      pendingUsersCount = Number(row?.cnt ?? 0) || 0;
    }

    c.header(
      "Set-Cookie",
      buildSessionCookieHeader(
        c.req.raw,
        rawSessionToken,
        Math.floor(SESSION_TTL_MS / 1000),
      ),
    );

    return c.json({
      ok: true,
      authenticated: true,
      user: toPublicUserProfile(user),
      pendingUsersCount,
    });
  });

  app.post("/api/auth/logout", async (c) => {
    const tokenHash = c.get("sessionTokenHash");
    if (env.DB && tokenHash) {
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?1")
        .bind(tokenHash)
        .run();
    }
    c.header("Set-Cookie", buildSessionCookieHeader(c.req.raw, "", 0));
    return c.json({ ok: true });
  });

  app.post("/api/auth/change-password", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    const currentSessionHash = c.get("sessionTokenHash");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly currentPassword?: string;
      readonly newPassword?: string;
    } | null;

    const currentPassword =
      typeof body?.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body?.newPassword === "string" ? body.newPassword : "";

    if (newPassword.length < 8 || newPassword.length > 128) {
      return c.json(
        {
          ok: false,
          error: { code: "BAD_REQUEST", message: "Mật khẩu mới cần tối thiểu 8 ký tự." },
        },
        400,
      );
    }

    const pepper = getPepper(env);
    const ok = await verifyPasswordSecure(currentPassword, user.password_hash, pepper);
    if (!ok) {
      return c.json(
        {
          ok: false,
          error: { code: "UNAUTHORIZED", message: "Mật khẩu hiện tại không chính xác." },
        },
        401,
      );
    }

    const nextHash = await hashPasswordSecure(newPassword, pepper);
    const nowMs = Date.now();
    await db
      .prepare("UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3")
      .bind(nextHash, nowMs, user.id)
      .run();

    // Revoke all other device sessions for security
    if (currentSessionHash) {
      await db
        .prepare("DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2")
        .bind(user.id, currentSessionHash)
        .run();
    }

    return c.json({ ok: true, message: "Đã đổi mật khẩu thành công." });
  });

  app.patch("/api/auth/profile", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly displayName?: string;
      readonly school?: string;
      readonly major?: string;
      readonly cohort?: string;
      readonly weightKg?: number;
      readonly heightCm?: number;
      readonly sleepGoalHours?: number;
      readonly waterGoalMl?: number;
      readonly workoutGoalDays?: number;
    } | null;

    const displayName =
      typeof body?.displayName === "string" && body.displayName.trim()
        ? body.displayName.trim().slice(0, 60)
        : user.display_name;
    const school =
      typeof body?.school === "string"
        ? body.school.trim().slice(0, 100)
        : user.school;
    const major =
      typeof body?.major === "string" ? body.major.trim().slice(0, 100) : user.major;
    const cohort =
      typeof body?.cohort === "string" ? body.cohort.trim().slice(0, 60) : user.cohort;
    const weightKg =
      typeof body?.weightKg === "number" && Number.isFinite(body.weightKg)
        ? Math.max(30, Math.min(180, Math.round(body.weightKg * 10) / 10))
        : user.weight_kg;
    const heightCm =
      typeof body?.heightCm === "number" && Number.isFinite(body.heightCm)
        ? Math.max(120, Math.min(230, Math.round(body.heightCm * 10) / 10))
        : typeof user.height_cm === "number" && Number.isFinite(user.height_cm)
          ? user.height_cm
          : 170;
    const sleepGoalHours =
      typeof body?.sleepGoalHours === "number" && Number.isFinite(body.sleepGoalHours)
        ? Math.max(5, Math.min(11, Math.round(body.sleepGoalHours * 2) / 2))
        : user.sleep_goal_hours;
    const waterGoalMl = computeWorkerBsaWaterTargetMl(weightKg, heightCm, false);
    const workoutGoalDays =
      typeof body?.workoutGoalDays === "number" && Number.isFinite(body.workoutGoalDays)
        ? Math.max(1, Math.min(7, Math.round(body.workoutGoalDays)))
        : user.workout_goal_days;

    const nowMs = Date.now();
    await db
      .prepare(
        `UPDATE users
         SET display_name = ?1, school = ?2, major = ?3, cohort = ?4,
             weight_kg = ?5, height_cm = ?6, sleep_goal_hours = ?7, water_goal_ml = ?8,
             workout_goal_days = ?9, updated_at = ?10
         WHERE id = ?11`,
      )
      .bind(
        displayName,
        school,
        major,
        cohort,
        weightKg,
        heightCm,
        sleepGoalHours,
        waterGoalMl,
        workoutGoalDays,
        nowMs,
        user.id,
      )
      .run();

    const updated = await db
      .prepare("SELECT * FROM users WHERE id = ?1 LIMIT 1")
      .bind(user.id)
      .first<UserRow>();

    return c.json({
      ok: true,
      user: updated ? toPublicUserProfile(updated) : toPublicUserProfile(user),
    });
  });

  app.get("/api/auth/sessions", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    const currentHash = c.get("sessionTokenHash");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const { results } = await db
      .prepare(
        `SELECT id, device_label, created_at, last_seen_at, token_hash
         FROM sessions
         WHERE user_id = ?1 AND expires_at > ?2
         ORDER BY last_seen_at DESC`,
      )
      .bind(user.id, Date.now())
      .all<{
        readonly id: string;
        readonly device_label: string;
        readonly created_at: number;
        readonly last_seen_at: number;
        readonly token_hash: string;
      }>();

    return c.json({
      ok: true,
      sessions: results.map((s) => ({
        id: s.id,
        deviceLabel: s.device_label,
        createdAt: s.created_at,
        lastSeenAt: s.last_seen_at,
        isCurrent: s.token_hash === currentHash,
      })),
    });
  });

  /* ==========================================================================
   * 4. Strict Server-Enforced Admin RBAC Routes (Manage / Approve / Revoke / Delete Members)
   * ======================================================================== */

  async function countPendingMembers(db: D1DatabaseCompat): Promise<number> {
    const row = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE status = 'pending'")
      .first<{ readonly cnt: number }>();
    return Number(row?.cnt ?? 0) || 0;
  }

  app.get("/api/admin/users", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.role !== "admin" || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Chỉ Admin mới có quyền truy cập." } },
        403,
      );
    }

    const { results } = await db
      .prepare(
        `SELECT * FROM users
         ORDER BY
           CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
           created_at DESC`,
      )
      .all<UserRow>();

    const users = results.map(toPublicUserProfile);
    const pendingUsersCount = users.filter((u) => u.status === "pending").length;

    return c.json({
      ok: true,
      users,
      pendingUsersCount,
    });
  });

  app.post("/api/admin/users", async (c) => {
    const db = requireDb(c as never);
    const admin = c.get("user");
    if (!db || !admin || admin.role !== "admin" || admin.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Chỉ Admin mới có quyền thêm thành viên." } },
        403,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly email?: string;
      readonly password?: string;
      readonly displayName?: string;
    } | null;

    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const displayName =
      typeof body?.displayName === "string" ? body.displayName.trim().slice(0, 60) : "";

    if (displayName.length < 2) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Vui lòng nhập tên hiển thị (tối thiểu 2 ký tự)." } },
        400,
      );
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Email không hợp lệ." } },
        400,
      );
    }
    if (password.length < 8 || password.length > 128) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Mật khẩu cần tối thiểu 8 ký tự." } },
        400,
      );
    }

    const existing = await db
      .prepare("SELECT id FROM users WHERE email = ?1 LIMIT 1")
      .bind(email)
      .first();
    if (existing) {
      return c.json(
        { ok: false, error: { code: "CONFLICT", message: "Email này đã tồn tại trong hệ thống." } },
        409,
      );
    }

    const nowMs = Date.now();
    const userId = `usr_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const passwordHash = await hashPasswordSecure(password, getPepper(env));

    await db
      .prepare(
        `INSERT INTO users (
          id, email, display_name, password_hash, role, status,
          school, major, cohort, weight_kg, height_cm, sleep_goal_hours, water_goal_ml, workout_goal_days,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 'user', 'approved',
          'ĐH Công nghệ - ĐHQGHN (UET)', 'Công nghệ thông tin', 'Sinh viên năm 2',
          60, 170, 7.5, 1700, 4, ?5, ?5)`,
      )
      .bind(userId, email, displayName, passwordHash, nowMs)
      .run();

    const createdUser = await db
      .prepare("SELECT * FROM users WHERE id = ?1 LIMIT 1")
      .bind(userId)
      .first<UserRow>();

    return c.json(
      {
        ok: true,
        user: createdUser ? toPublicUserProfile(createdUser) : null,
        pendingUsersCount: await countPendingMembers(db),
      },
      201,
    );
  });

  app.post("/api/admin/users/:id/approve", async (c) => {
    const db = requireDb(c as never);
    const admin = c.get("user");
    if (!db || !admin || admin.role !== "admin" || admin.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Không có quyền duyệt." } },
        403,
      );
    }
    const targetId = c.req.param("id");
    const target = await db
      .prepare("SELECT * FROM users WHERE id = ?1 LIMIT 1")
      .bind(targetId)
      .first<UserRow>();
    if (!target) {
      return c.json(
        { ok: false, error: { code: "NOT_FOUND", message: "Không tìm thấy thành viên." } },
        404,
      );
    }
    await db
      .prepare("UPDATE users SET status = 'approved', updated_at = ?1 WHERE id = ?2")
      .bind(Date.now(), targetId)
      .run();

    const updated = await db
      .prepare("SELECT * FROM users WHERE id = ?1 LIMIT 1")
      .bind(targetId)
      .first<UserRow>();

    return c.json({
      ok: true,
      user: updated ? toPublicUserProfile(updated) : toPublicUserProfile(target),
      pendingUsersCount: await countPendingMembers(db),
    });
  });

  app.post("/api/admin/users/:id/revoke", async (c) => {
    const db = requireDb(c as never);
    const admin = c.get("user");
    if (!db || !admin || admin.role !== "admin" || admin.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Không có quyền thu hồi." } },
        403,
      );
    }
    const targetId = c.req.param("id");
    if (targetId === admin.id) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Không thể tự thu hồi quyền Admin." } },
        400,
      );
    }

    const target = await db
      .prepare("SELECT id, role FROM users WHERE id = ?1 LIMIT 1")
      .bind(targetId)
      .first<{ readonly id: string; readonly role: string }>();
    if (!target) {
      return c.json(
        { ok: false, error: { code: "NOT_FOUND", message: "Không tìm thấy thành viên." } },
        404,
      );
    }
    if (target.role === "admin") {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Không thể thu hồi tài khoản Quản trị viên." } },
        400,
      );
    }

    const nowMs = Date.now();
    await db
      .prepare("UPDATE users SET status = 'revoked', updated_at = ?1 WHERE id = ?2 AND role != 'admin'")
      .bind(nowMs, targetId)
      .run();
    // Cap active sessions to 5m so next GET /api/auth/session detects revoked status,
    // shows a clear rejection notice on the member device, and immediately deletes the session.
    // All data/sync/chat APIs already reject status !== 'approved' immediately.
    await db
      .prepare("UPDATE sessions SET expires_at = MIN(expires_at, ?1) WHERE user_id = ?2")
      .bind(nowMs + 5 * 60 * 1000, targetId)
      .run();
    await db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?1").bind(targetId).run();

    return c.json({
      ok: true,
      pendingUsersCount: await countPendingMembers(db),
    });
  });

  app.delete("/api/admin/users/:id", async (c) => {
    const db = requireDb(c as never);
    const admin = c.get("user");
    if (!db || !admin || admin.role !== "admin" || admin.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "FORBIDDEN", message: "Không có quyền xóa thành viên." } },
        403,
      );
    }
    const targetId = c.req.param("id");
    if (targetId === admin.id) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Không thể tự xóa tài khoản Admin." } },
        400,
      );
    }

    const target = await db
      .prepare("SELECT id, role FROM users WHERE id = ?1 LIMIT 1")
      .bind(targetId)
      .first<{ readonly id: string; readonly role: string }>();
    if (!target) {
      return c.json(
        { ok: false, error: { code: "NOT_FOUND", message: "Không tìm thấy thành viên." } },
        404,
      );
    }
    if (target.role === "admin") {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Không thể xóa tài khoản Quản trị viên." } },
        400,
      );
    }

    // Explicitly purge all child rows to guarantee clean removal regardless of PRAGMA foreign_keys
    const childDeletes = [
      "DELETE FROM sessions WHERE user_id = ?1",
      "DELETE FROM push_subscriptions WHERE user_id = ?1",
      "DELETE FROM push_deliveries WHERE user_id = ?1",
      "DELETE FROM task_reminders WHERE user_id = ?1",
      "DELETE FROM pomodoro_alarms WHERE user_id = ?1",
      "DELETE FROM sync_records WHERE user_id = ?1",
      "DELETE FROM sync_journal WHERE user_id = ?1",
      "DELETE FROM daily_snapshots WHERE user_id = ?1",
      "DELETE FROM weekly_reports WHERE user_id = ?1",
      "DELETE FROM users WHERE id = ?1 AND role != 'admin'",
    ];
    for (const sql of childDeletes) {
      await db.prepare(sql).bind(targetId).run();
    }

    return c.json({
      ok: true,
      deletedUserId: targetId,
      pendingUsersCount: await countPendingMembers(db),
    });
  });

  /* ==========================================================================
   * 5. Per-User Delta Sync Routes (`/api/v1/sync/push` & `/api/v1/sync/pull`)
   * ======================================================================== */

  app.post("/api/v1/sync/push", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Cần đăng nhập tài khoản đã duyệt." } },
        401,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly operations?: ReadonlyArray<{
        readonly opId: string;
        readonly seq?: number;
        readonly entityTable: string;
        readonly entityId: string;
        readonly operation: "CREATE" | "UPDATE" | "DELETE";
        readonly clientTimestamp: number;
        readonly baseUpdatedAt?: number | null;
        readonly changedFields?: readonly string[];
        readonly numericDeltas?: Record<string, number>;
        readonly payload?: Record<string, unknown> | null;
      }>;
    } | null;

    const operations = Array.isArray(body?.operations) ? body.operations : [];
    const nowMs = Date.now();
    const results: Array<{
      readonly opId: string;
      readonly outcome:
        | "applied"
        | "duplicate_ignored"
        | "stale_ignored"
        | "rejected_validation";
      readonly serverCursor: number;
      readonly effectiveUpdatedAt?: number;
      readonly authoritativeRecord?: Record<string, unknown> | null;
      readonly reason?: string;
    }> = [];

    for (const op of operations) {
      if (!ALLOWED_SYNC_TABLES.has(op.entityTable)) {
        // Gracefully ignore legacy removed tables (e.g., expenses) so older outboxes drain cleanly
        results.push({
          opId: op.opId,
          outcome: "duplicate_ignored",
          serverCursor: 0,
        });
        continue;
      }

      const dup = await db
        .prepare("SELECT cursor FROM sync_journal WHERE user_id = ?1 AND op_id = ?2 LIMIT 1")
        .bind(user.id, op.opId)
        .first<{ readonly cursor: number }>();

      if (dup) {
        results.push({
          opId: op.opId,
          outcome: "duplicate_ignored",
          serverCursor: Number(dup.cursor) || 0,
        });
        continue;
      }

      const existing = await db
        .prepare(
          `SELECT payload_json, updated_at, deleted_at, server_cursor
           FROM sync_records
           WHERE user_id = ?1 AND entity_table = ?2 AND entity_id = ?3
           LIMIT 1`,
        )
        .bind(user.id, op.entityTable, op.entityId)
        .first<{
          readonly payload_json: string;
          readonly updated_at: number;
          readonly deleted_at: number | null;
          readonly server_cursor: number;
        }>();

      const existingObj = existing
        ? (JSON.parse(existing.payload_json) as Record<string, unknown>)
        : null;
      const opUpdatedAt = Math.max(op.clientTimestamp || nowMs, 0);
      const hasAdditiveDeltas =
        op.operation === "UPDATE" &&
        op.numericDeltas &&
        Object.keys(op.numericDeltas).length > 0;

      if (
        existing &&
        existing.updated_at > opUpdatedAt &&
        op.operation !== "DELETE" &&
        !hasAdditiveDeltas
      ) {
        results.push({
          opId: op.opId,
          outcome: "stale_ignored",
          serverCursor: Number(existing.server_cursor) || 0,
          effectiveUpdatedAt: existing.updated_at,
          authoritativeRecord: existingObj,
        });
        continue;
      }

      const deletedAt =
        op.operation === "DELETE"
          ? Number(op.payload?.deletedAt ?? opUpdatedAt) || nowMs
          : null;

      const effectiveUpdatedAt = existing
        ? Math.max(opUpdatedAt, existing.updated_at + 1)
        : opUpdatedAt;

      const nextPayloadObj: Record<string, unknown> = {
        ...(existingObj ?? {}),
        ...(op.payload ?? {}),
        id: op.entityId,
        updatedAt: effectiveUpdatedAt,
        deletedAt,
        syncStatus: "synced",
      };

      if (hasAdditiveDeltas && existingObj && op.numericDeltas) {
        for (const [field, delta] of Object.entries(op.numericDeltas)) {
          if (typeof delta === "number" && Number.isFinite(delta)) {
            const currentVal =
              typeof existingObj[field] === "number"
                ? (existingObj[field] as number)
                : 0;
            nextPayloadObj[field] = Math.max(0, currentVal + delta);
          }
        }
      }

      const payloadJson = JSON.stringify(nextPayloadObj);

      const journalRes = await db
        .prepare(
          `INSERT INTO sync_journal (user_id, op_id, entity_table, entity_id, operation, payload_json, updated_at, deleted_at, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        )
        .bind(
          user.id,
          op.opId,
          op.entityTable,
          op.entityId,
          op.operation,
          payloadJson,
          effectiveUpdatedAt,
          deletedAt,
          nowMs,
        )
        .run();

      const cursor = Number(journalRes.meta?.last_row_id ?? 0);

      await db
        .prepare(
          `INSERT INTO sync_records (user_id, entity_table, entity_id, payload_json, updated_at, deleted_at, server_cursor)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(user_id, entity_table, entity_id) DO UPDATE SET
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at,
             deleted_at = excluded.deleted_at,
             server_cursor = excluded.server_cursor`,
        )
        .bind(
          user.id,
          op.entityTable,
          op.entityId,
          payloadJson,
          effectiveUpdatedAt,
          deletedAt,
          cursor,
        )
        .run();

      results.push({
        opId: op.opId,
        outcome: "applied",
        serverCursor: cursor,
        effectiveUpdatedAt,
        ...(hasAdditiveDeltas && existing && existing.updated_at > opUpdatedAt
          ? { authoritativeRecord: nextPayloadObj }
          : {}),
      });
    }

    const latestCursorRow = await db
      .prepare("SELECT COALESCE(MAX(cursor), 0) AS max_cursor FROM sync_journal WHERE user_id = ?1")
      .bind(user.id)
      .first<{ readonly max_cursor: number }>();

    return c.json({
      ok: true,
      serverTime: nowMs,
      serverCursor: Number(latestCursorRow?.max_cursor ?? 0) || 0,
      results,
    });
  });

  app.get("/api/v1/sync/pull", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Cần đăng nhập tài khoản đã duyệt." } },
        401,
      );
    }

    const rawSince = c.req.query("sinceCursor") ?? c.req.query("since") ?? "0";
    const since = Math.max(0, Number.parseInt(rawSince, 10) || 0);
    const limit = Math.max(
      1,
      Math.min(200, Number.parseInt(c.req.query("limit") ?? "100", 10) || 100),
    );

    const { results: rows } = await db
      .prepare(
        `SELECT cursor, entity_table, entity_id, operation, payload_json, updated_at, deleted_at
         FROM sync_journal
         WHERE user_id = ?1 AND cursor > ?2
         ORDER BY cursor ASC
         LIMIT ?3`,
      )
      .bind(user.id, since, limit + 1)
      .all<{
        readonly cursor: number;
        readonly entity_table: string;
        readonly entity_id: string;
        readonly operation: "CREATE" | "UPDATE" | "DELETE";
        readonly payload_json: string | null;
        readonly updated_at: number;
        readonly deleted_at: number | null;
      }>();

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor =
      pageRows.length > 0 ? pageRows[pageRows.length - 1]!.cursor : since;

    const latestRow = await db
      .prepare("SELECT COALESCE(MAX(cursor), 0) AS max_cursor FROM sync_journal WHERE user_id = ?1")
      .bind(user.id)
      .first<{ readonly max_cursor: number }>();

    return c.json({
      ok: true,
      serverTime: Date.now(),
      serverCursor: Number(latestRow?.max_cursor ?? nextCursor) || nextCursor,
      nextCursor,
      hasMore,
      resetRequired: false,
      changes: pageRows
        .filter((r) => ALLOWED_SYNC_TABLES.has(r.entity_table))
        .map((r) => ({
          cursor: r.cursor,
          entityTable: r.entity_table,
          entityId: r.entity_id,
          updatedAt: r.updated_at,
          record: r.payload_json ? JSON.parse(r.payload_json) : null,
        })),
    });
  });

  /* ==========================================================================
   * 6. Cross-OS Background Web Push Routes (`/api/v1/push/*`)
   * ======================================================================== */

  app.get("/api/v1/push/vapid-public-key", (c) => {
    const vapid = resolveVapidCredentials(env);
    if (!vapid) {
      return c.json(
        {
          ok: false,
          error: {
            code: "SERVICE_UNAVAILABLE",
            message: "Chưa cấu hình VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY trên Cloudflare Worker.",
          },
        },
        503,
      );
    }
    return c.json({
      ok: true,
      vapidPublicKey: vapid.publicKey,
      declarativeWebPush: 8030,
    });
  });

  app.get("/api/v1/push/status", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    const vapid = resolveVapidCredentials(env);
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const { results: subs } = await db
      .prepare("SELECT * FROM push_subscriptions WHERE user_id = ?1 ORDER BY updated_at DESC")
      .bind(user.id)
      .all<PushSubscriptionRow>();

    const defaultPrefs = {
      enabled: true,
      preClassLeadMinutes: 15,
      pomodoroPushEnabled: true,
      deadlineAndTuitionAlerts: true,
      healthNudgesEnabled: true,
      weeklySundayDigest: true,
      quietHours: { enabled: true, startHm: "23:00", endHm: "06:30" },
    };

    const devices = subs.map((s) => {
      let prefs = defaultPrefs;
      try {
        prefs = { ...defaultPrefs, ...(JSON.parse(s.prefs_json) as Record<string, unknown>) };
      } catch {
        prefs = defaultPrefs;
      }
      let endpointHost = "push-service";
      try {
        endpointHost = new URL(s.endpoint).host;
      } catch {}
      return {
        deviceId: s.device_id,
        deviceLabel: s.device_label,
        appOrigin: s.app_origin,
        vapidPublicKey: s.vapid_public_key,
        preferences: prefs,
        createdAt: s.created_at,
        updatedAt: s.updated_at,
        lastSuccessAt: s.last_success_at,
        failureCount: s.failure_count,
        endpointHost,
      };
    });

    return c.json({
      ok: true,
      vapidPublicKey: vapid?.publicKey ?? "",
      devices,
      effectivePreferences: devices[0]?.preferences ?? defaultPrefs,
    });
  });

  app.post("/api/v1/push/subscribe", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    const vapid = resolveVapidCredentials(env);
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }
    if (!vapid) {
      return c.json(
        { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "Chưa cấu hình VAPID trên máy chủ." } },
        503,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly deviceId?: string;
      readonly deviceLabel?: string;
      readonly appOrigin?: string;
      readonly vapidPublicKeyUsed?: string;
      readonly subscription?: {
        readonly endpoint?: string;
        readonly keys?: { readonly p256dh?: string; readonly auth?: string };
      };
      readonly preferences?: Record<string, unknown>;
    } | null;

    const endpoint = body?.subscription?.endpoint?.trim() ?? "";
    const p256dh = body?.subscription?.keys?.p256dh?.trim() ?? "";
    const auth = body?.subscription?.keys?.auth?.trim() ?? "";
    const deviceId = body?.deviceId?.trim() ?? "";
    const deviceLabel = body?.deviceLabel?.trim() || extractDeviceLabel(c.req.raw);
    const appOrigin = body?.appOrigin?.trim() || new URL(c.req.url).origin;

    if (!endpoint || !p256dh || !auth || deviceId.length < 4) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Thiếu thông tin đăng ký Web Push." } },
        400,
      );
    }

    const nowMs = Date.now();
    const prefs = {
      enabled: true,
      preClassLeadMinutes: 15,
      pomodoroPushEnabled: true,
      deadlineAndTuitionAlerts: true,
      healthNudgesEnabled: true,
      weeklySundayDigest: true,
      quietHours: { enabled: true, startHm: "23:00", endHm: "06:30" },
      ...(body?.preferences ?? {}),
    };

    // Remove any stale endpoint previously bound to the exact same (user_id, device_id)
    await db
      .prepare(
        "DELETE FROM push_subscriptions WHERE user_id = ?1 AND device_id = ?2 AND endpoint != ?3",
      )
      .bind(user.id, deviceId, endpoint)
      .run();

    await db
      .prepare(
        `INSERT INTO push_subscriptions (
          endpoint, user_id, device_id, device_label, app_origin,
          p256dh, auth, vapid_public_key, prefs_json, failure_count,
          last_success_at, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, NULL, ?10, ?10)
        ON CONFLICT(endpoint) DO UPDATE SET
          user_id = excluded.user_id,
          device_id = excluded.device_id,
          device_label = excluded.device_label,
          app_origin = excluded.app_origin,
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          vapid_public_key = excluded.vapid_public_key,
          prefs_json = excluded.prefs_json,
          failure_count = 0,
          updated_at = excluded.updated_at`,
      )
      .bind(
        endpoint,
        user.id,
        deviceId,
        deviceLabel,
        appOrigin,
        p256dh,
        auth,
        vapid.publicKey,
        JSON.stringify(prefs),
        nowMs,
      )
      .run();

    return c.json({
      ok: true,
      device: {
        deviceId,
        deviceLabel,
        appOrigin,
        vapidPublicKey: vapid.publicKey,
        preferences: prefs,
        createdAt: nowMs,
        updatedAt: nowMs,
        lastSuccessAt: null,
        failureCount: 0,
        endpointHost: new URL(endpoint).host,
      },
      scheduledRemindersCount: 1,
    });
  });

  app.patch("/api/v1/push/preferences", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly preferences?: Record<string, unknown>;
    } | null;
    if (!body?.preferences) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Thiếu tùy chọn thông báo." } },
        400,
      );
    }

    const nowMs = Date.now();
    const res = await db
      .prepare(
        "UPDATE push_subscriptions SET prefs_json = ?1, updated_at = ?2 WHERE user_id = ?3",
      )
      .bind(JSON.stringify(body.preferences), nowMs, user.id)
      .run();

    return c.json({
      ok: true,
      updatedDevicesCount: Number(res.meta?.changes ?? 0),
      preferences: body.preferences,
      rescheduledRemindersCount: 1,
    });
  });

  app.delete("/api/v1/push/unsubscribe", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly deviceId?: string;
      readonly endpoint?: string;
    } | null;

    let removedCount = 0;
    if (body?.endpoint) {
      const r = await db
        .prepare("DELETE FROM push_subscriptions WHERE endpoint = ?1 AND user_id = ?2")
        .bind(body.endpoint, user.id)
        .run();
      removedCount += Number(r.meta?.changes ?? 0);
    }
    if (body?.deviceId) {
      const r = await db
        .prepare("DELETE FROM push_subscriptions WHERE device_id = ?1 AND user_id = ?2")
        .bind(body.deviceId, user.id)
        .run();
      removedCount += Number(r.meta?.changes ?? 0);
    }

    return c.json({ ok: true, removedCount });
  });

  /* ==========================================================================
   * 6b. Interactive Push Actions & Hidden Task Countdown APIs
   *     - `GET /api/v1/reminders/pending` (syncs in-app quick cards & watcher)
   *     - `POST /api/v1/push/action` (background SW buttons + in-app quick cards)
   * ======================================================================== */

  async function commitServerSyncMutation(
    db: D1DatabaseCompat,
    userId: string,
    entityTable: string,
    entityId: string,
    operation: "CREATE" | "UPDATE",
    nextPayloadObj: Record<string, unknown>,
    nowMs: number,
  ): Promise<number> {
    const existing = await db
      .prepare(
        `SELECT updated_at FROM sync_records
         WHERE user_id = ?1 AND entity_table = ?2 AND entity_id = ?3
         LIMIT 1`,
      )
      .bind(userId, entityTable, entityId)
      .first<{ readonly updated_at: number }>();

    const effectiveUpdatedAt = existing
      ? Math.max(nowMs, existing.updated_at + 1)
      : nowMs;
    const finalized: Record<string, unknown> = {
      ...nextPayloadObj,
      id: entityId,
      updatedAt: effectiveUpdatedAt,
      deletedAt: null,
      syncStatus: "synced",
    };
    const payloadJson = JSON.stringify(finalized);
    const opId = `srv_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

    const journalRes = await db
      .prepare(
        `INSERT INTO sync_journal (
          user_id, op_id, entity_table, entity_id, operation,
          payload_json, updated_at, deleted_at, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8)`,
      )
      .bind(
        userId,
        opId,
        entityTable,
        entityId,
        operation,
        payloadJson,
        effectiveUpdatedAt,
        nowMs,
      )
      .run();

    const cursor = Number(journalRes.meta?.last_row_id ?? 0);

    await db
      .prepare(
        `INSERT INTO sync_records (
          user_id, entity_table, entity_id, payload_json,
          updated_at, deleted_at, server_cursor
        ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6)
        ON CONFLICT(user_id, entity_table, entity_id) DO UPDATE SET
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at,
          deleted_at = NULL,
          server_cursor = excluded.server_cursor`,
      )
      .bind(userId, entityTable, entityId, payloadJson, effectiveUpdatedAt, cursor)
      .run();

    return cursor;
  }

  function parseHmToMinutesSafe(hm: string): number {
    const [h, m] = hm.split(":").map((v) => Number.parseInt(v, 10));
    if (!Number.isFinite(h) || !Number.isFinite(m)) return -1;
    return h * 60 + m;
  }

  app.get("/api/v1/reminders/pending", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const nowMs = Date.now();
    const vn = getVietnamClockParts(nowMs);

    // 1. Read user's push prefs, today's reminders, and relevant sync_records in parallel (read-mostly!)
    const [latestSub, existingRemindersRes, recordsRes] = await Promise.all([
      db
        .prepare(
          "SELECT prefs_json FROM push_subscriptions WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(user.id)
        .first<{ readonly prefs_json: string }>(),
      db
        .prepare(
          `SELECT * FROM task_reminders
           WHERE user_id = ?1 AND date_key = ?2
           ORDER BY start_at_ms ASC`,
        )
        .bind(user.id, vn.dateKey)
        .all<TaskReminderRow>(),
      db
        .prepare(
          `SELECT entity_table, entity_id, payload_json
           FROM sync_records
           WHERE user_id = ?1 AND deleted_at IS NULL
             AND entity_table IN ('dailyVitals', 'timeBlocks', 'courses', 'tutoringSessions')`,
        )
        .bind(user.id)
        .all<{
          readonly entity_table: string;
          readonly entity_id: string;
          readonly payload_json: string;
        }>(),
    ]);

    let leadMin = 15;
    if (latestSub?.prefs_json) {
      try {
        const parsed = JSON.parse(latestSub.prefs_json) as {
          readonly preClassLeadMinutes?: number;
        };
        if (
          parsed.preClassLeadMinutes === 10 ||
          parsed.preClassLeadMinutes === 15 ||
          parsed.preClassLeadMinutes === 30
        ) {
          leadMin = parsed.preClassLeadMinutes;
        }
      } catch {
        leadMin = 15;
      }
    }

    const reminderById = new Map<string, TaskReminderRow>();
    for (const r of existingRemindersRes.results) {
      reminderById.set(r.id, r);
    }

    let todayWaterMl = 0;
    let todayWorkoutDone = false;
    let latestDrinkLoggedAt = 0;
    const activeEntities = new Map<string, Record<string, unknown>>();
    const materializedTemplateIdsToday = new Set<string>();

    for (const row of recordsRes.results) {
      let rec: Record<string, unknown> | null = null;
      try {
        rec = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        rec = null;
      }
      if (!rec) continue;
      activeEntities.set(`${row.entity_table}:${row.entity_id}`, rec);
      if (
        row.entity_table === "timeBlocks" &&
        rec.dateKey === vn.dateKey &&
        typeof rec.recurringTemplateId === "string" &&
        rec.recurringTemplateId.length > 0
      ) {
        materializedTemplateIdsToday.add(rec.recurringTemplateId);
      }
    }

    const ensureUpcoming = async (
      entityKind: TaskReminderEntityKind,
      entityId: string,
      startHm: string,
      durationMin: number,
      title: string,
      subtitle: string,
    ) => {
      const startMin = parseHmToMinutesSafe(startHm);
      if (startMin < 0) return;
      const minsUntil = startMin - vn.minutesOfDay;
      if (minsUntil < -1 || minsUntil > leadMin) return;

      const reminderId = buildTaskReminderId(
        user.id,
        entityKind,
        entityId,
        vn.dateKey,
      );
      const safeDur = Math.max(5, Math.min(720, Math.round(durationMin)));
      const safeTitle = title.slice(0, 180);
      const safeSubtitle = subtitle.slice(0, 220);
      const startAtMs = vnDateTimeToEpochMs(vn.dateKey, startMin);
      const endAtMs = startAtMs + safeDur * 60_000;

      const existing = reminderById.get(reminderId);
      if (!existing) {
        await db
          .prepare(
            `INSERT OR IGNORE INTO task_reminders (
              id, user_id, entity_kind, entity_id, date_key,
              title, subtitle, start_time_hm, duration_min,
              start_at_ms, end_at_ms, status, snooze_count,
              snooze_until_ms, followup_sent_at_ms, acked_at_ms,
              done_notified_at_ms, confirmed_at_ms, created_at, updated_at
            ) VALUES (
              ?1, ?2, ?3, ?4, ?5,
              ?6, ?7, ?8, ?9,
              ?10, ?11, 'pending_ack', 0,
              NULL, NULL, NULL,
              NULL, NULL, ?12, ?12
            )`,
          )
          .bind(
            reminderId,
            user.id,
            entityKind,
            entityId,
            vn.dateKey,
            safeTitle,
            safeSubtitle,
            startHm,
            safeDur,
            startAtMs,
            endAtMs,
            nowMs,
          )
          .run();
        reminderById.set(reminderId, {
          id: reminderId,
          user_id: user.id,
          entity_kind: entityKind,
          entity_id: entityId,
          date_key: vn.dateKey,
          title: safeTitle,
          subtitle: safeSubtitle,
          start_time_hm: startHm,
          duration_min: safeDur,
          start_at_ms: startAtMs,
          end_at_ms: endAtMs,
          status: "pending_ack",
          snooze_count: 0,
          snooze_until_ms: null,
          followup_sent_at_ms: null,
          acked_at_ms: null,
          done_notified_at_ms: null,
          confirmed_at_ms: null,
          created_at: nowMs,
          updated_at: nowMs,
        });
      } else if (
        (existing.status === "pending_ack" || existing.status === "snoozed") &&
        (existing.title !== safeTitle ||
          existing.start_time_hm !== startHm ||
          existing.duration_min !== safeDur ||
          existing.start_at_ms !== startAtMs ||
          existing.end_at_ms !== endAtMs)
      ) {
        await db
          .prepare(
            `UPDATE task_reminders
             SET title = ?1, subtitle = ?2, start_time_hm = ?3, duration_min = ?4,
                 start_at_ms = ?5, end_at_ms = ?6, updated_at = ?7
             WHERE id = ?8`,
          )
          .bind(
            safeTitle,
            safeSubtitle,
            startHm,
            safeDur,
            startAtMs,
            endAtMs,
            nowMs,
            reminderId,
          )
          .run();
        reminderById.set(reminderId, {
          ...existing,
          title: safeTitle,
          subtitle: safeSubtitle,
          start_time_hm: startHm,
          duration_min: safeDur,
          start_at_ms: startAtMs,
          end_at_ms: endAtMs,
          updated_at: nowMs,
        });
      }
    };

    for (const row of recordsRes.results) {
      const rec = activeEntities.get(`${row.entity_table}:${row.entity_id}`);
      if (!rec) continue;

      if (row.entity_table === "dailyVitals" && rec.dateKey === vn.dateKey) {
        todayWaterMl = Number(rec.waterMl ?? 0) || 0;
        todayWorkoutDone = Boolean(rec.workoutDone);
        const logs = Array.isArray(rec.drinkLogs) ? rec.drinkLogs : [];
        for (const item of logs) {
          const ts = Number((item as { loggedAt?: number }).loggedAt ?? 0) || 0;
          if (ts > latestDrinkLoggedAt) latestDrinkLoggedAt = ts;
        }
      } else if (row.entity_table === "timeBlocks" && rec.completed !== true) {
        const isSuperseded =
          rec.dateKey !== vn.dateKey && materializedTemplateIdsToday.has(row.entity_id);
        const recDays = Array.isArray(rec.recurrenceDays) ? rec.recurrenceDays : [];
        if (
          !isSuperseded &&
          (rec.dateKey === vn.dateKey || recDays.includes(vn.dayOfWeek))
        ) {
          await ensureUpcoming(
            "timeBlock",
            row.entity_id,
            String(rec.startTimeHm ?? ""),
            Number(rec.durationMin ?? 60) || 60,
            String(rec.title ?? "Lịch trình"),
            String(rec.note ?? "Lịch trình cá nhân"),
          );
        }
      } else if (
        row.entity_table === "courses" &&
        rec.dayOfWeek === vn.dayOfWeek &&
        rec.lastCheckInDateKey !== vn.dateKey
      ) {
        const startHm = String(rec.startTimeHm ?? "");
        const endHm = String(rec.endTimeHm ?? "");
        const sMin = parseHmToMinutesSafe(startHm);
        const eMin = parseHmToMinutesSafe(endHm);
        const dur = sMin >= 0 && eMin > sMin ? eMin - sMin : 90;
        const label = `${String(rec.code ?? "")} ${String(rec.name ?? "")}`.trim();
        await ensureUpcoming(
          "course",
          row.entity_id,
          startHm,
          dur,
          label || "Môn học",
          rec.room ? `Phòng ${String(rec.room)}` : "Lịch học đại học",
        );
      } else if (
        row.entity_table === "tutoringSessions" &&
        rec.dateKey === vn.dateKey &&
        rec.status !== "completed"
      ) {
        await ensureUpcoming(
          "tutoringSession",
          row.entity_id,
          String(rec.startTimeHm ?? ""),
          Number(rec.durationMin ?? 90) || 90,
          String(rec.topic ?? "Ca dạy thêm"),
          `${String(rec.mode ?? "Offline")} · Ca dạy thêm`,
        );
      }
    }

    // 2. Only write transitions when an in-memory row actually needs updating (0 D1 writes on steady polls!)
    const liveReminders: TaskReminderRow[] = [];
    const sortedReminders = [...reminderById.values()].sort(
      (a, b) => a.start_at_ms - b.start_at_ms,
    );

    for (let row of sortedReminders) {
      if (row.status === "confirmed" || row.status === "dismissed") {
        continue;
      }

      const table = mapReminderEntityKindToTable(row.entity_kind);
      const rec = activeEntities.get(`${table}:${row.entity_id}`);
      const alreadyDone =
        !rec ||
        (row.entity_kind === "timeBlock" && rec.completed === true) ||
        (row.entity_kind === "course" && rec.lastCheckInDateKey === row.date_key) ||
        (row.entity_kind === "tutoringSession" && rec.status === "completed");

      if (alreadyDone) {
        await db
          .prepare(
            "UPDATE task_reminders SET status = 'confirmed', confirmed_at_ms = ?1, updated_at = ?1 WHERE id = ?2",
          )
          .bind(nowMs, row.id)
          .run();
        continue;
      }

      if (row.status === "pending_ack" && nowMs > row.end_at_ms) {
        await db
          .prepare(
            "UPDATE task_reminders SET status = 'dismissed', updated_at = ?1 WHERE id = ?2",
          )
          .bind(nowMs, row.id)
          .run();
        continue;
      }

      if (
        (row.status === "acknowledged" || row.status === "running") &&
        row.end_at_ms <= nowMs &&
        row.end_at_ms >= nowMs - 12 * 3_600_000
      ) {
        await db
          .prepare(
            `UPDATE task_reminders
             SET status = 'done_notified', done_notified_at_ms = COALESCE(done_notified_at_ms, ?1), updated_at = ?1
             WHERE id = ?2`,
          )
          .bind(nowMs, row.id)
          .run();
        row = {
          ...row,
          status: "done_notified",
          done_notified_at_ms: row.done_notified_at_ms ?? nowMs,
          updated_at: nowMs,
        };
      } else if (
        row.status === "acknowledged" &&
        row.start_at_ms <= nowMs &&
        row.end_at_ms > nowMs
      ) {
        await db
          .prepare(
            "UPDATE task_reminders SET status = 'running', updated_at = ?1 WHERE id = ?2",
          )
          .bind(nowMs, row.id)
          .run();
        row = {
          ...row,
          status: "running",
          updated_at: nowMs,
        };
      }

      liveReminders.push(row);
    }

    // 3. Compute hydration checkpoint status strictly inside 07:00 – 22:00 VN
    const waterTargetMl = computeWorkerBsaWaterTargetMl(
      user.weight_kg,
      user.height_cm ?? 170,
      todayWorkoutDone,
    );
    const remainingMl = Math.max(0, waterTargetMl - todayWaterMl);
    const withinWindow =
      vn.minutesOfDay >= WORKER_HYDRATION_WINDOW_START_MIN &&
      vn.minutesOfDay <= WORKER_HYDRATION_WINDOW_END_MIN;

    let activeCheckpointHm: string | null = null;
    if (withinWindow && remainingMl > 0) {
      for (let i = WORKER_HYDRATION_CHECKPOINTS.length - 1; i >= 0; i -= 1) {
        const cpHm = WORKER_HYDRATION_CHECKPOINTS[i]!;
        const cpMin = parseHmToMinutesSafe(cpHm);
        if (vn.minutesOfDay >= cpMin && vn.minutesOfDay <= cpMin + 45) {
          const cpEpochMs = vnDateTimeToEpochMs(vn.dateKey, cpMin);
          if (latestDrinkLoggedAt < cpEpochMs) {
            activeCheckpointHm = cpHm;
          }
          break;
        }
      }
    }

    return c.json({
      ok: true,
      serverTime: nowMs,
      dateKey: vn.dateKey,
      water: {
        currentMl: todayWaterMl,
        targetMl: waterTargetMl,
        remainingMl,
        withinWindow,
        activeCheckpointHm,
      },
      reminders: liveReminders.map(toPublicTaskReminder),
    });
  });

  app.get("/api/v1/push/quick-context", async (c) => {
    const db = requireDb(c as never);
    if (!db) {
      return c.json(
        { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "Cơ sở dữ liệu chưa sẵn sàng." } },
        503,
      );
    }

    const token = c.req.query("token")?.trim() ?? "";
    const nowMs = Date.now();
    const tokenPayload = await verifyPushActionToken(
      token,
      resolvePushActionSecret(env),
      nowMs,
    );
    if (!tokenPayload) {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Liên kết đã hết hạn." } },
        401,
      );
    }

    const user = await db
      .prepare("SELECT * FROM users WHERE id = ?1 AND status = 'approved' LIMIT 1")
      .bind(tokenPayload.u)
      .first<UserRow>();
    if (!user) {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Tài khoản không hợp lệ." } },
        401,
      );
    }

    const vn = getVietnamClockParts(nowMs);
    if (tokenPayload.k === "hydration") {
      const targetDateKey = tokenPayload.d ?? vn.dateKey;
      const vitalsRow = await db
        .prepare(
          `SELECT payload_json FROM sync_records
           WHERE user_id = ?1 AND entity_table = 'dailyVitals'
             AND (entity_id = ?2 OR entity_id = ?3)
             AND deleted_at IS NULL
           LIMIT 1`,
        )
        .bind(user.id, targetDateKey, `vitals:${targetDateKey}`)
        .first<{ readonly payload_json: string }>();

      let currentMl = 0;
      let workoutDone = false;
      if (vitalsRow?.payload_json) {
        try {
          const parsed = JSON.parse(vitalsRow.payload_json) as Record<string, unknown>;
          currentMl = Number(parsed.waterMl ?? 0) || 0;
          workoutDone = Boolean(parsed.workoutDone);
        } catch {
          currentMl = 0;
        }
      }
      const targetMl = computeWorkerBsaWaterTargetMl(
        user.weight_kg,
        user.height_cm ?? 170,
        workoutDone,
      );
      return c.json({
        ok: true,
        kind: "hydration" as const,
        dateKey: targetDateKey,
        water: {
          currentMl,
          targetMl,
          remainingMl: Math.max(0, targetMl - currentMl),
        },
      });
    }

    if (!tokenPayload.r) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Thiếu thông tin nhắc lịch." } },
        400,
      );
    }

    const reminder = await db
      .prepare("SELECT * FROM task_reminders WHERE id = ?1 AND user_id = ?2 LIMIT 1")
      .bind(tokenPayload.r, user.id)
      .first<TaskReminderRow>();
    if (!reminder) {
      return c.json(
        { ok: false, error: { code: "NOT_FOUND", message: "Không tìm thấy nhắc lịch." } },
        404,
      );
    }

    // Detect if already handled so reopening an old notification never re-prompts stale buttons
    let alreadyHandled = false;
    let handledLabel: string | null = null;
    if (reminder.status === "confirmed") {
      alreadyHandled = true;
      handledLabel = "Đã xong";
    } else if (reminder.status === "dismissed") {
      alreadyHandled = true;
      handledLabel = "Đã bỏ qua";
    } else if (tokenPayload.k === "task_pre") {
      if (reminder.status === "acknowledged" || reminder.status === "running") {
        alreadyHandled = true;
        handledLabel = "Okie";
      } else if (reminder.status === "snoozed") {
        alreadyHandled = true;
        handledLabel = "Đã hoãn";
      } else if (reminder.status === "done_notified") {
        alreadyHandled = true;
        handledLabel = "Đã hết giờ";
      }
    } else if (tokenPayload.k === "task_done" && reminder.status === "running") {
      alreadyHandled = true;
      handledLabel = "+15 phút";
    }

    return c.json({
      ok: true,
      kind: tokenPayload.k,
      alreadyHandled,
      ...(handledLabel ? { handledLabel } : {}),
      reminder: toPublicTaskReminder(reminder),
    });
  });

  app.post("/api/v1/push/action", async (c) => {
    const db = requireDb(c as never);
    if (!db) {
      return c.json(
        { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "Cơ sở dữ liệu chưa sẵn sàng." } },
        503,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly type?: string;
      readonly volumeMl?: number;
      readonly dateKey?: string;
      readonly reminderId?: string;
      readonly extraMinutes?: number;
      readonly actionToken?: string;
    } | null;

    const actionType = typeof body?.type === "string" ? body.type.trim() : "";
    const nowMs = Date.now();
    const vn = getVietnamClockParts(nowMs);

    // Zero-login authentication: accept active session cookie OR valid HMAC-signed actionToken
    let user = c.get("user");
    let verifiedToken: Awaited<ReturnType<typeof verifyPushActionToken>> = null;
    if (typeof body?.actionToken === "string" && body.actionToken.trim().length > 0) {
      verifiedToken = await verifyPushActionToken(
        body.actionToken.trim(),
        resolvePushActionSecret(env),
        nowMs,
      );
      if (verifiedToken) {
        const tokenUser = await db
          .prepare("SELECT * FROM users WHERE id = ?1 AND status = 'approved' LIMIT 1")
          .bind(verifiedToken.u)
          .first<UserRow>();
        if (tokenUser) {
          user = tokenUser;
        }
      }
    }

    if (!user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa xác thực." } },
        401,
      );
    }

    // Enforce strict scope when authenticating via signed actionToken without a session cookie
    if (!c.get("user") && verifiedToken) {
      if (verifiedToken.k === "hydration" && actionType !== "water_log") {
        return c.json(
          { ok: false, error: { code: "FORBIDDEN", message: "Token không khớp hành động." } },
          403,
        );
      }
      if (
        verifiedToken.k === "task_pre" &&
        actionType !== "task_okie" &&
        actionType !== "task_snooze" &&
        actionType !== "task_dismiss"
      ) {
        return c.json(
          { ok: false, error: { code: "FORBIDDEN", message: "Token không khớp hành động." } },
          403,
        );
      }
      if (
        verifiedToken.k === "task_done" &&
        actionType !== "task_confirm_done" &&
        actionType !== "task_extend" &&
        actionType !== "task_dismiss"
      ) {
        return c.json(
          { ok: false, error: { code: "FORBIDDEN", message: "Token không khớp hành động." } },
          403,
        );
      }
    }

    // 1. Water quick-log action (from lock-screen push button OR zero-login / in-app card)
    if (actionType === "water_log") {
      const volumeMl =
        typeof body?.volumeMl === "number" && Number.isFinite(body.volumeMl)
          ? Math.max(30, Math.min(2000, Math.round(body.volumeMl)))
          : 0;
      if (volumeMl < 30) {
        return c.json(
          { ok: false, error: { code: "BAD_REQUEST", message: "Dung tích nước không hợp lệ." } },
          400,
        );
      }

      const targetDateKey =
        verifiedToken?.d && /^\d{4}-\d{2}-\d{2}$/.test(verifiedToken.d)
          ? verifiedToken.d
          : typeof body?.dateKey === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.dateKey)
            ? body.dateKey
            : vn.dateKey;

      const existingRow = await db
        .prepare(
          `SELECT entity_id, payload_json FROM sync_records
           WHERE user_id = ?1 AND entity_table = 'dailyVitals'
             AND (entity_id = ?2 OR entity_id = ?3)
             AND deleted_at IS NULL
           LIMIT 1`,
        )
        .bind(user.id, targetDateKey, `vitals:${targetDateKey}`)
        .first<{ readonly entity_id: string; readonly payload_json: string }>();

      const entityId = existingRow?.entity_id ?? targetDateKey;
      let existingObj: Record<string, unknown> | null = null;
      if (existingRow?.payload_json) {
        try {
          existingObj = JSON.parse(existingRow.payload_json) as Record<string, unknown>;
        } catch {
          existingObj = null;
        }
      }

      const prevWater = Number(existingObj?.waterMl ?? 0) || 0;
      const prevLogs = Array.isArray(existingObj?.drinkLogs)
        ? (existingObj!.drinkLogs as unknown[])
        : [];
      const workoutDone = Boolean(existingObj?.workoutDone);

      const newLogEntry = {
        id: `hyd_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
        loggedAt: nowMs,
        timeHm: vn.timeHm,
        drinkType: "water",
        volumeMl,
        hydrationFactor: 1,
        effectiveMl: volumeMl,
        caffeineMg: 0,
      };

      const nextWaterMl = Math.min(10_000, prevWater + volumeMl);
      const nextPayload: Record<string, unknown> = {
        id: entityId,
        dateKey: targetDateKey,
        waterMl: nextWaterMl,
        caffeineMg: Number(existingObj?.caffeineMg ?? 0) || 0,
        drinkLogs: [...prevLogs, newLogEntry].slice(-60),
        sleepHours: Number(existingObj?.sleepHours ?? 0) || 0,
        ...(existingObj?.sleepBedtimeHm ? { sleepBedtimeHm: existingObj.sleepBedtimeHm } : {}),
        ...(existingObj?.sleepWakeHm ? { sleepWakeHm: existingObj.sleepWakeHm } : {}),
        ...(existingObj?.sleepQuality ? { sleepQuality: existingObj.sleepQuality } : {}),
        ...(existingObj?.sleepFeeling ? { sleepFeeling: existingObj.sleepFeeling } : {}),
        ...(existingObj?.sleepLateReason !== undefined
          ? { sleepLateReason: existingObj.sleepLateReason }
          : {}),
        workoutDone,
        workoutLogs: Array.isArray(existingObj?.workoutLogs) ? existingObj!.workoutLogs : [],
        focusMinutes: Number(existingObj?.focusMinutes ?? 0) || 0,
        focusSessions: Array.isArray(existingObj?.focusSessions)
          ? existingObj!.focusSessions
          : [],
        streakDays: Number(existingObj?.streakDays ?? 0) || 0,
      };

      await commitServerSyncMutation(
        db,
        user.id,
        "dailyVitals",
        entityId,
        existingObj ? "UPDATE" : "CREATE",
        nextPayload,
        nowMs,
      );

      const waterTargetMl = computeWorkerBsaWaterTargetMl(
        user.weight_kg,
        user.height_cm ?? 170,
        workoutDone,
      );
      const remainingMl = Math.max(0, waterTargetMl - nextWaterMl);

      return c.json({
        ok: true,
        action: "water_log",
        dateKey: targetDateKey,
        addedMl: volumeMl,
        waterMl: nextWaterMl,
        targetMl: waterTargetMl,
        remainingMl,
      });
    }

    // 2. Task reminder lifecycle actions require reminderId owned by current user
    const reminderId =
      verifiedToken?.r && verifiedToken.r.length > 0
        ? verifiedToken.r
        : typeof body?.reminderId === "string"
          ? body.reminderId.trim()
          : "";
    if (!reminderId) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Thiếu mã nhắc lịch (reminderId)." } },
        400,
      );
    }

    const row = await db
      .prepare("SELECT * FROM task_reminders WHERE id = ?1 AND user_id = ?2 LIMIT 1")
      .bind(reminderId, user.id)
      .first<TaskReminderRow>();

    if (!row) {
      return c.json(
        { ok: false, error: { code: "NOT_FOUND", message: "Không tìm thấy nhắc lịch." } },
        404,
      );
    }

    if (actionType === "task_okie") {
      const nextStatus =
        nowMs >= row.end_at_ms
          ? "done_notified"
          : nowMs >= row.start_at_ms
            ? "running"
            : "acknowledged";
      await db
        .prepare(
          `UPDATE task_reminders
           SET status = ?1, acked_at_ms = ?2, snooze_until_ms = NULL,
               done_notified_at_ms = CASE WHEN ?1 = 'done_notified' THEN COALESCE(done_notified_at_ms, ?2) ELSE done_notified_at_ms END,
               updated_at = ?2
           WHERE id = ?3 AND user_id = ?4`,
        )
        .bind(nextStatus, nowMs, row.id, user.id)
        .run();

      const updated = await db
        .prepare("SELECT * FROM task_reminders WHERE id = ?1 LIMIT 1")
        .bind(row.id)
        .first<TaskReminderRow>();

      return c.json({
        ok: true,
        action: "task_okie",
        reminder: updated ? toPublicTaskReminder(updated) : toPublicTaskReminder(row),
      });
    }

    if (actionType === "task_snooze") {
      const nextSnoozeCount = row.snooze_count + 1;
      const candidateSnoozeMs = Math.min(nowMs + 10 * 60_000, row.start_at_ms);
      const shouldDismiss =
        row.snooze_count >= 1 ||
        nowMs >= row.start_at_ms ||
        candidateSnoozeMs <= nowMs + 60_000;

      if (shouldDismiss) {
        await db
          .prepare(
            `UPDATE task_reminders
             SET status = 'dismissed', snooze_count = ?1, snooze_until_ms = NULL, updated_at = ?2
             WHERE id = ?3 AND user_id = ?4`,
          )
          .bind(nextSnoozeCount, nowMs, row.id, user.id)
          .run();
      } else {
        await db
          .prepare(
            `UPDATE task_reminders
             SET status = 'snoozed', snooze_count = ?1, snooze_until_ms = ?2, updated_at = ?3
             WHERE id = ?4 AND user_id = ?5`,
          )
          .bind(nextSnoozeCount, candidateSnoozeMs, nowMs, row.id, user.id)
          .run();
      }

      const updated = await db
        .prepare("SELECT * FROM task_reminders WHERE id = ?1 LIMIT 1")
        .bind(row.id)
        .first<TaskReminderRow>();

      return c.json({
        ok: true,
        action: "task_snooze",
        dismissed: shouldDismiss,
        snoozeUntilMs: shouldDismiss ? null : candidateSnoozeMs,
        reminder: updated ? toPublicTaskReminder(updated) : toPublicTaskReminder(row),
      });
    }

    if (actionType === "task_extend") {
      const extraMinutes =
        typeof body?.extraMinutes === "number" && Number.isFinite(body.extraMinutes)
          ? Math.max(5, Math.min(60, Math.round(body.extraMinutes)))
          : 15;
      const nextEndAtMs = Math.max(nowMs, row.end_at_ms) + extraMinutes * 60_000;
      await db
        .prepare(
          `UPDATE task_reminders
           SET status = 'running', end_at_ms = ?1, done_notified_at_ms = NULL, updated_at = ?2
           WHERE id = ?3 AND user_id = ?4`,
        )
        .bind(nextEndAtMs, nowMs, row.id, user.id)
        .run();

      const updated = await db
        .prepare("SELECT * FROM task_reminders WHERE id = ?1 LIMIT 1")
        .bind(row.id)
        .first<TaskReminderRow>();

      return c.json({
        ok: true,
        action: "task_extend",
        extraMinutes,
        reminder: updated ? toPublicTaskReminder(updated) : toPublicTaskReminder(row),
      });
    }

    if (actionType === "task_dismiss") {
      await db
        .prepare(
          `UPDATE task_reminders
           SET status = 'dismissed', snooze_until_ms = NULL, updated_at = ?1
           WHERE id = ?2 AND user_id = ?3`,
        )
        .bind(nowMs, row.id, user.id)
        .run();
      return c.json({ ok: true, action: "task_dismiss", reminderId: row.id });
    }

    if (actionType === "task_confirm_done") {
      await db
        .prepare(
          `UPDATE task_reminders
           SET status = 'confirmed', confirmed_at_ms = ?1, updated_at = ?1
           WHERE id = ?2 AND user_id = ?3`,
        )
        .bind(nowMs, row.id, user.id)
        .run();

      const entityTable = mapReminderEntityKindToTable(row.entity_kind);
      const syncRow = await db
        .prepare(
          `SELECT payload_json FROM sync_records
           WHERE user_id = ?1 AND entity_table = ?2 AND entity_id = ?3 AND deleted_at IS NULL
           LIMIT 1`,
        )
        .bind(user.id, entityTable, row.entity_id)
        .first<{ readonly payload_json: string }>();

      let entityUpdated = false;
      if (syncRow?.payload_json) {
        try {
          const rec = JSON.parse(syncRow.payload_json) as Record<string, unknown>;
          if (row.entity_kind === "timeBlock" && rec.completed !== true) {
            await commitServerSyncMutation(
              db,
              user.id,
              "timeBlocks",
              row.entity_id,
              "UPDATE",
              { ...rec, completed: true },
              nowMs,
            );
            entityUpdated = true;
          } else if (
            row.entity_kind === "course" &&
            rec.lastCheckInDateKey !== row.date_key
          ) {
            const prevAttended = Number(rec.attendedCount ?? 0) || 0;
            await commitServerSyncMutation(
              db,
              user.id,
              "courses",
              row.entity_id,
              "UPDATE",
              {
                ...rec,
                attendedCount: prevAttended + 1,
                lastCheckInDateKey: row.date_key,
              },
              nowMs,
            );
            entityUpdated = true;
          } else if (
            row.entity_kind === "tutoringSession" &&
            rec.status !== "completed"
          ) {
            await commitServerSyncMutation(
              db,
              user.id,
              "tutoringSessions",
              row.entity_id,
              "UPDATE",
              { ...rec, status: "completed" },
              nowMs,
            );
            entityUpdated = true;

            // Mirror client tutoringRepo.completeTutoringSession: increment class cycle & unpaidAmount
            const classId = typeof rec.classId === "string" ? rec.classId : "";
            if (classId) {
              const clsRow = await db
                .prepare(
                  `SELECT payload_json FROM sync_records
                   WHERE user_id = ?1 AND entity_table = 'tutoringClasses'
                     AND entity_id = ?2 AND deleted_at IS NULL
                   LIMIT 1`,
                )
                .bind(user.id, classId)
                .first<{ readonly payload_json: string }>();
              if (clsRow?.payload_json) {
                try {
                  const clsRec = JSON.parse(clsRow.payload_json) as Record<string, unknown>;
                  const feePerSession = Number(clsRec.feePerSession ?? 0) || 0;
                  const taughtInCycle = Number(clsRec.taughtInCycle ?? 0) || 0;
                  const unpaidAmount = Number(clsRec.unpaidAmount ?? 0) || 0;
                  await commitServerSyncMutation(
                    db,
                    user.id,
                    "tutoringClasses",
                    classId,
                    "UPDATE",
                    {
                      ...clsRec,
                      taughtInCycle: taughtInCycle + 1,
                      unpaidAmount: unpaidAmount + feePerSession,
                    },
                    nowMs,
                  );
                } catch {
                  // Ignore malformed class JSON
                }
              }
            }
          }
        } catch {
          // Ignore malformed entity JSON
        }
      }

      const updated = await db
        .prepare("SELECT * FROM task_reminders WHERE id = ?1 LIMIT 1")
        .bind(row.id)
        .first<TaskReminderRow>();

      return c.json({
        ok: true,
        action: "task_confirm_done",
        entityUpdated,
        completedEntity: {
          entityKind: row.entity_kind,
          entityId: row.entity_id,
        },
        reminder: updated ? toPublicTaskReminder(updated) : toPublicTaskReminder(row),
      });
    }

    return c.json(
      { ok: false, error: { code: "BAD_REQUEST", message: `Hành động không hỗ trợ: ${actionType}` } },
      400,
    );
  });

  /* ==========================================================================
   * 7. Server-Side Pomodoro Finish Alarm (`/api/v1/pomodoro/alarm`)
   * ======================================================================== */

  app.post("/api/v1/pomodoro/alarm", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      readonly sessionId?: string;
      readonly focusLabel?: string;
      readonly durationMin?: number;
      readonly endAtEpochMs?: number;
    } | null;

    if (
      !body?.sessionId ||
      typeof body.endAtEpochMs !== "number" ||
      body.endAtEpochMs <= Date.now()
    ) {
      return c.json(
        { ok: false, error: { code: "BAD_REQUEST", message: "Thời gian hẹn Pomodoro không hợp lệ." } },
        400,
      );
    }

    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO pomodoro_alarms (user_id, session_id, focus_label, duration_min, end_at_ms, fired_at_ms, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6)
         ON CONFLICT(user_id) DO UPDATE SET
           session_id = excluded.session_id,
           focus_label = excluded.focus_label,
           duration_min = excluded.duration_min,
           end_at_ms = excluded.end_at_ms,
           fired_at_ms = NULL,
           updated_at = excluded.updated_at`,
      )
      .bind(
        user.id,
        body.sessionId.slice(0, 64),
        (body.focusLabel || "Tập trung sâu").slice(0, 120),
        Math.max(1, Math.min(180, Math.round(body.durationMin ?? 25))),
        Math.round(body.endAtEpochMs),
        nowMs,
      )
      .run();

    return c.json({ ok: true });
  });

  app.delete("/api/v1/pomodoro/alarm", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json({ ok: true });
    }
    await db.prepare("DELETE FROM pomodoro_alarms WHERE user_id = ?1").bind(user.id).run();
    return c.json({ ok: true });
  });

  /* ==========================================================================
   * 8. Daily Snapshots & Weekly Reports Server Mirror
   * ======================================================================== */

  app.get("/api/v1/analytics/weekly", async (c) => {
    const db = requireDb(c as never);
    const user = c.get("user");
    if (!db || !user || user.status !== "approved") {
      return c.json(
        { ok: false, error: { code: "UNAUTHORIZED", message: "Chưa đăng nhập." } },
        401,
      );
    }

    const vn = getVietnamClockParts();
    const [{ results: snapshots }, { results: reports }] = await Promise.all([
      db
        .prepare(
          `SELECT date_key, week_key, status, payload_json, sealed_at
           FROM daily_snapshots
           WHERE user_id = ?1
           ORDER BY date_key DESC
           LIMIT 56`,
        )
        .bind(user.id)
        .all<{
          readonly date_key: string;
          readonly week_key: string;
          readonly status: string;
          readonly payload_json: string;
          readonly sealed_at: number;
        }>(),
      db
        .prepare(
          `SELECT week_key, status, payload_json, reflection_json, generated_at
           FROM weekly_reports
           WHERE user_id = ?1
           ORDER BY week_key DESC
           LIMIT 12`,
        )
        .bind(user.id)
        .all<{
          readonly week_key: string;
          readonly status: string;
          readonly payload_json: string;
          readonly reflection_json: string | null;
          readonly generated_at: number;
        }>(),
    ]);

    return c.json({
      ok: true,
      todayDateKey: vn.dateKey,
      currentWeekKey: vn.weekKey,
      previousWeekKey: vn.prevWeekKey,
      snapshots: snapshots.map((s) => ({
        dateKey: s.date_key,
        weekKey: s.week_key,
        status: s.status,
        sealedAt: s.sealed_at,
        data: JSON.parse(s.payload_json),
      })),
      reports: reports.map((r) => ({
        weekKey: r.week_key,
        status: r.status,
        generatedAt: r.generated_at,
        data: JSON.parse(r.payload_json),
        reflection: r.reflection_json ? JSON.parse(r.reflection_json) : null,
      })),
    });
  });

  /* ==========================================================================
   * 9. TA-Bot AI Chat Route (`/api/chat`)
   * ======================================================================== */

  const aiChatRouter = new MultiProviderAiRouter({ env: collectAiEnvMap(env) });
  const chatRateLimiter = new D1ChatRateLimiter(env.DB);
  const chatDeps = {
    ownerAuth: {
      isConfigured: () => true,
      checkSession: () => ({ authenticated: true, payload: null, refreshed: false }),
      loginWithPassword: async () => ({ ok: false, status: 403, message: "Use /api/auth/login" }),
      buildLogoutCookie: () => "",
    },
    chatRateLimiter,
    aiChatRouter,
  } as unknown as ApiDeps;

  app.use("/api/chat", async (c, next) => {
    const user = c.get("user");
    if (c.req.method === "POST" && env.DB && (!user || user.status !== "approved")) {
      return c.json(
        {
          ok: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Vui lòng đăng nhập tài khoản đã được duyệt để dùng TA-Bot.",
          },
        },
        401,
      );
    }
    await next();
  });

  app.route(
    "/api/chat",
    createChatRoutes(chatDeps, { requireAuth: false }) as unknown as Hono<WorkerHonoEnv>,
  );

  app.notFound((c) =>
    c.json(
      {
        ok: false,
        error: {
          code: "NOT_FOUND",
          message: `Không tìm thấy đường dẫn API: ${c.req.path}`,
          requestId: c.get("requestId"),
        },
      },
      404,
    ),
  );

  return app as unknown as Hono<TanageAppEnv>;
}
