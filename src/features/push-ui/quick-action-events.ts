/* ============================================================================
 * Zero-Dependency Event & Constant Bridge for Zero-Login Push Quick Actions
 *
 * Kept intentionally tiny and dependency-free so `ZeroLoginQuickActionGate`
 * (mounted at the root of `App.tsx`) never pulls `InteractiveReminderBanner`,
 * Dexie, TanStack Query, or `foregroundSyncEngine` into the initial entry chunk.
 * ========================================================================== */

export const REMINDERS_REFRESH_EVENT = "tanage:reminders-refresh";
export const QUICK_ACTION_OPEN_EVENT = "tanage:quick-action-open";
export const QUICK_ACTION_SYNC_EVENT = "tanage:quick-action-sync";

export const QUICK_HYDRATION_VOLUMES_ML = [150, 250, 350, 500] as const;

export interface QuickActionOpenDetail {
  readonly token: string;
  readonly autoAction?: string;
}

export interface QuickActionSyncDetail {
  readonly needsPull?: boolean;
  readonly refreshReminders?: boolean;
}
