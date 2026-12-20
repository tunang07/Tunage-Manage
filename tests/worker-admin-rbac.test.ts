import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { createWorkerApiApp } from "../worker/app";
import { hashPasswordSecure } from "../worker/crypto";
import type {
  D1DatabaseCompat,
  D1PreparedStatementCompat,
  WorkerEnv,
} from "../worker/types";

/**
 * In-memory SQLite D1-compatible adapter backed by Node's built-in `node:sqlite`.
 * Translates D1 `?1`, `?2` positional bindings cleanly for exact edge-SQL parity.
 */
function createSqliteD1Compat(): D1DatabaseCompat {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const makeStmt = (
    query: string,
    params: readonly unknown[] = [],
  ): D1PreparedStatementCompat => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values);
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(query);
      const row = stmt.get(...(params as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) {
        return (row[colName] as T) ?? null;
      }
      return row as T;
    },
    async all<T = Record<string, unknown>>(): Promise<{ readonly results: T[] }> {
      const stmt = sqlite.prepare(query);
      const rows = stmt.all(...(params as never[])) as T[];
      return { results: rows };
    },
    async run() {
      const stmt = sqlite.prepare(query);
      const info = stmt.run(...(params as never[]));
      return {
        success: true,
        meta: {
          changes: Number(info.changes ?? 0),
          last_row_id: Number(info.lastInsertRowid ?? 0),
        },
      };
    },
  });

  return {
    prepare(query: string) {
      return makeStmt(query);
    },
  };
}

function extractSidCookie(res: Response): string | null {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return null;
  const match = /tanage_sid=([^;]+)/.exec(setCookie);
  return match ? `tanage_sid=${match[1]}` : null;
}

describe("6. Worker Admin RBAC, Member Approval Lifecycle & Per-User Data Isolation", () => {
  it("enforces strict Admin-only member management, live pending counts, revoke detection, re-approve, direct add & delete", async () => {
    const db = createSqliteD1Compat();
    const pepper = "test-pepper-tanage-rbac-2026";
    const adminPassword = "AdminPassword!2026";
    const adminHash = await hashPasswordSecure(adminPassword, pepper);

    const env: WorkerEnv = {
      DB: db,
      ADMIN_EMAIL: "tuan2k7hy@gmail.com",
      ADMIN_DISPLAY_NAME: "Tuấn Anh",
      ADMIN_PASSWORD_HASH: adminHash,
      PASSWORD_PEPPER: pepper,
      SESSION_SECRET: "test-session-secret-rbac-2026",
      APP_VERSION: "2.0.0",
    };

    const app = createWorkerApiApp(env);
    const origin = "https://tanage.doantunanghy.dpdns.org";

    const req = (
      path: string,
      opts: {
        method?: string;
        cookie?: string | null;
        body?: unknown;
        ua?: string;
      } = {},
    ) => {
      const method = opts.method ?? "GET";
      const headers = new Headers();
      headers.set("origin", origin);
      if (opts.ua) headers.set("user-agent", opts.ua);
      if (opts.cookie) headers.set("cookie", opts.cookie);
      if (opts.body !== undefined) {
        headers.set("content-type", "application/json");
      }
      return app.fetch(
        new Request(`${origin}${path}`, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
      );
    };

    // 1. Admin logs in on iPhone
    const adminLoginRes = await req("/api/auth/login", {
      method: "POST",
      ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)",
      body: { email: "tuan2k7hy@gmail.com", password: adminPassword },
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = extractSidCookie(adminLoginRes);
    assert.ok(adminCookie);
    const adminLoginBody = (await adminLoginRes.json()) as {
      ok: boolean;
      user: { id: string; role: string; status: string };
      pendingUsersCount: number;
    };
    assert.equal(adminLoginBody.user.role, "admin");
    assert.equal(adminLoginBody.user.status, "approved");
    assert.equal(adminLoginBody.pendingUsersCount, 0);

    // 2. Samsung user registers -> pending
    const samsungRegRes = await req("/api/auth/register", {
      method: "POST",
      ua: "Mozilla/5.0 (Linux; Android 14; SM-S921B)",
      body: {
        displayName: "Minh Anh Samsung",
        email: "samsung.user@example.com",
        password: "MemberPass!123",
      },
    });
    assert.equal(samsungRegRes.status, 201);
    const samsungCookie = extractSidCookie(samsungRegRes);
    assert.ok(samsungCookie);
    const samsungRegBody = (await samsungRegRes.json()) as {
      user: { id: string; role: string; status: string };
    };
    assert.equal(samsungRegBody.user.role, "user");
    assert.equal(samsungRegBody.user.status, "pending");

    // 3. Oppo user registers -> pending
    const oppoRegRes = await req("/api/auth/register", {
      method: "POST",
      ua: "Mozilla/5.0 (Linux; Android 14; CPH2625)",
      body: {
        displayName: "Bảo Ngọc Oppo",
        email: "oppo.user@example.com",
        password: "MemberPass!456",
      },
    });
    assert.equal(oppoRegRes.status, 201);
    const oppoCookie = extractSidCookie(oppoRegRes);
    assert.ok(oppoCookie);
    const oppoRegBody = (await oppoRegRes.json()) as {
      user: { id: string; role: string; status: string };
    };
    assert.equal(oppoRegBody.user.status, "pending");

    // 4. Pending members are blocked from sync & admin routes
    assert.equal(
      (await req("/api/v1/sync/pull", { cookie: samsungCookie })).status,
      401,
    );
    assert.equal(
      (await req("/api/admin/users", { cookie: samsungCookie })).status,
      403,
    );

    // 5. Admin refreshes session -> sees pendingUsersCount === 2 and lists both
    const adminSessionRes = await req("/api/auth/session", { cookie: adminCookie });
    const adminSessionBody = (await adminSessionRes.json()) as {
      pendingUsersCount: number;
    };
    assert.equal(adminSessionBody.pendingUsersCount, 2);

    const listRes = await req("/api/admin/users", { cookie: adminCookie });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      users: Array<{ id: string; email: string; status: string }>;
      pendingUsersCount: number;
    };
    assert.equal(listBody.pendingUsersCount, 2);
    assert.ok(listBody.users.some((u) => u.email === "samsung.user@example.com"));
    assert.ok(listBody.users.some((u) => u.email === "oppo.user@example.com"));

    // 6. Admin approves Samsung user -> Samsung auto-poll sees approved immediately
    const approveSamsungRes = await req(
      `/api/admin/users/${samsungRegBody.user.id}/approve`,
      { method: "POST", cookie: adminCookie, body: {} },
    );
    assert.equal(approveSamsungRes.status, 200);
    const approveSamsungBody = (await approveSamsungRes.json()) as {
      pendingUsersCount: number;
    };
    assert.equal(approveSamsungBody.pendingUsersCount, 1);

    const samsungPollRes = await req("/api/auth/session", { cookie: samsungCookie });
    const samsungPollBody = (await samsungPollRes.json()) as {
      authenticated: boolean;
      user: { role: string; status: string };
    };
    assert.equal(samsungPollBody.authenticated, true);
    assert.equal(samsungPollBody.user.role, "user");
    assert.equal(samsungPollBody.user.status, "approved");

    // Approved member still CANNOT access ANY Admin RBAC endpoint
    assert.equal(
      (await req("/api/admin/users", { cookie: samsungCookie })).status,
      403,
    );
    assert.equal(
      (
        await req("/api/admin/users", {
          method: "POST",
          cookie: samsungCookie,
          body: {
            displayName: "Sneaky",
            email: "sneaky@example.com",
            password: "Password!123",
          },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req(`/api/admin/users/${oppoRegBody.user.id}/approve`, {
          method: "POST",
          cookie: samsungCookie,
          body: {},
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req(`/api/admin/users/${oppoRegBody.user.id}`, {
          method: "DELETE",
          cookie: samsungCookie,
        })
      ).status,
      403,
    );

    // 7. Data isolation: Admin pushes a timeBlock, Samsung pulls -> 0 records!
    const adminPushRes = await req("/api/v1/sync/push", {
      method: "POST",
      cookie: adminCookie,
      body: {
        operations: [
          {
            opId: "op-admin-1",
            entityTable: "timeBlocks",
            entityId: "tb-admin-secret",
            operation: "CREATE",
            clientTimestamp: Date.now(),
            payload: {
              id: "tb-admin-secret",
              dateKey: "2026-12-20",
              order: 0,
              startTimeHm: "08:00",
              durationMin: 60,
              title: "Admin Private Block",
              category: "study",
              completed: false,
            },
          },
        ],
      },
    });
    assert.equal(adminPushRes.status, 200);

    const samsungPullRes = await req("/api/v1/sync/pull?sinceCursor=0", {
      cookie: samsungCookie,
    });
    assert.equal(samsungPullRes.status, 200);
    const samsungPullBody = (await samsungPullRes.json()) as {
      changes: unknown[];
    };
    assert.equal(samsungPullBody.changes.length, 0);

    // 8. Admin rejects Oppo user -> Oppo's next poll detects `revoked: true` & clears cookie
    const revokeOppoRes = await req(
      `/api/admin/users/${oppoRegBody.user.id}/revoke`,
      { method: "POST", cookie: adminCookie, body: {} },
    );
    assert.equal(revokeOppoRes.status, 200);
    const oppoPollRes = await req("/api/auth/session", { cookie: oppoCookie });
    const oppoPollBody = (await oppoPollRes.json()) as {
      authenticated: boolean;
      revoked: boolean;
    };
    assert.equal(oppoPollBody.authenticated, false);
    assert.equal(oppoPollBody.revoked, true);

    // Oppo cannot log in while revoked
    const oppoDeniedLogin = await req("/api/auth/login", {
      method: "POST",
      body: { email: "oppo.user@example.com", password: "MemberPass!456" },
    });
    assert.equal(oppoDeniedLogin.status, 403);

    // 9. Admin re-approves Oppo -> Oppo logs in and uses app normally
    const reapproveOppoRes = await req(
      `/api/admin/users/${oppoRegBody.user.id}/approve`,
      { method: "POST", cookie: adminCookie, body: {} },
    );
    assert.equal(reapproveOppoRes.status, 200);
    const oppoLoginOk = await req("/api/auth/login", {
      method: "POST",
      body: { email: "oppo.user@example.com", password: "MemberPass!456" },
    });
    assert.equal(oppoLoginOk.status, 200);

    // 10. Admin creates direct pre-approved member & deletes them; cannot delete self
    const directAddRes = await req("/api/admin/users", {
      method: "POST",
      cookie: adminCookie,
      body: {
        displayName: "Thành Viên Thêm Tay",
        email: "direct.member@example.com",
        password: "DirectPass!789",
      },
    });
    assert.equal(directAddRes.status, 201);
    const directAddBody = (await directAddRes.json()) as {
      user: { id: string; role: string; status: string };
    };
    assert.equal(directAddBody.user.role, "user");
    assert.equal(directAddBody.user.status, "approved");

    const directLogin = await req("/api/auth/login", {
      method: "POST",
      body: { email: "direct.member@example.com", password: "DirectPass!789" },
    });
    assert.equal(directLogin.status, 200);

    const deleteSelfRes = await req(`/api/admin/users/${adminLoginBody.user.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    assert.equal(deleteSelfRes.status, 400);

    const deleteDirectRes = await req(`/api/admin/users/${directAddBody.user.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    assert.equal(deleteDirectRes.status, 200);

    const directLoginAfterDelete = await req("/api/auth/login", {
      method: "POST",
      body: { email: "direct.member@example.com", password: "DirectPass!789" },
    });
    assert.equal(directLoginAfterDelete.status, 401);
  });
});
