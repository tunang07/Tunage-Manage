import { createWorkerApiApp } from "./app";
import { runScheduledCronTick } from "./cron-engine";
import { ensureD1SchemaAndAdmin } from "./db-init";
import type { WorkerEnv } from "./types";

/* ============================================================================
 * Tanage Cloudflare Workers Production Entrypoint (`worker/index.ts`)
 *
 * - HTTP `/api/*` -> Unified Hono Edge API (Auth RBAC, D1 Sync, Web Push, Chat)
 * - HTTP all other paths -> Static PWA Assets (`env.ASSETS`) with SPA fallback
 * - Cron `* * * * *` -> 24/7 Background Push & Midnight/Monday Snapshot Engine
 * ========================================================================== */

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      const app = createWorkerApiApp(env, ctx);
      return app.fetch(request, env, ctx);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Tanage API Worker running.", { status: 200 });
  },

  async scheduled(
    _controller: ScheduledController,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (!env.DB) return;
    ctx.waitUntil(
      (async () => {
        await ensureD1SchemaAndAdmin(env.DB!, env);
        await runScheduledCronTick(env.DB!, env, Date.now());
      })(),
    );
  },
};
