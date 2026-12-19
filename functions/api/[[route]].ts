import { createWorkerApiApp } from "../../worker/app";
import type { WorkerEnv } from "../../worker/types";

/* ============================================================================
 * Cloudflare Pages Functions Bridge (`functions/api/[[route]].ts`)
 * Delegates 100% of `/api/*` routes to the unified Tanage Worker Hono app.
 * Note: For 24/7 Cron-scheduled background Web Push, deploy via `wrangler deploy`
 * using `wrangler.jsonc` (`worker/index.ts`).
 * ========================================================================== */

interface PagesEventContext {
  readonly request: Request;
  readonly env: WorkerEnv;
  waitUntil?(promise: Promise<unknown>): void;
}

export async function onRequest(context: PagesEventContext): Promise<Response> {
  const execCtx =
    typeof context.waitUntil === "function"
      ? { waitUntil: (p: Promise<unknown>) => context.waitUntil!(p) }
      : undefined;
  const app = createWorkerApiApp(context.env, execCtx);
  return app.fetch(context.request);
}
