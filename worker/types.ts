export interface D1PreparedStatementCompat {
  bind(...values: unknown[]): D1PreparedStatementCompat;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ readonly results: T[] }>;
  run(): Promise<{ readonly success?: boolean; readonly meta?: { readonly changes?: number; readonly last_row_id?: number } }>;
}

export interface D1DatabaseCompat {
  prepare(query: string): D1PreparedStatementCompat;
  batch?<T = unknown>(statements: D1PreparedStatementCompat[]): Promise<T[]>;
}

export interface FetcherCompat {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv {
  readonly DB?: D1DatabaseCompat;
  readonly ASSETS?: FetcherCompat;
  readonly APP_VERSION?: string;
  readonly TANAGE_BUILD_SHA?: string;
  readonly TANAGE_BUILD_TIME?: string;
  // Security secrets (ALWAYS set via `wrangler secret put`, NEVER committed)
  readonly ADMIN_EMAIL?: string;
  readonly ADMIN_DISPLAY_NAME?: string;
  readonly ADMIN_PASSWORD_HASH?: string;
  readonly PASSWORD_PEPPER?: string;
  readonly SESSION_SECRET?: string;
  readonly BETTER_AUTH_SECRET?: string;
  readonly OWNER_PASSWORD_HASH?: string;
  // Web Push VAPID keys (RFC 8291 / 8292)
  readonly VAPID_SUBJECT?: string;
  readonly VAPID_PUBLIC_KEY?: string;
  readonly VAPID_PRIVATE_KEY?: string;
  // AI Chat router secrets
  readonly AI_PRIMARY_PROVIDER?: string;
  readonly AI_PROVIDERS_JSON?: string;
  readonly GEMINI_API_KEYS?: string;
  readonly GEMINI_API_KEY?: string;
  readonly GEMINI_MODEL?: string;
  readonly GEMINI_BASE_URL?: string;
  readonly OPENAI_API_KEYS?: string;
  readonly OPENAI_API_KEY?: string;
  readonly OPENAI_BASE_URL?: string;
  readonly OPENAI_MODEL?: string;
  readonly [key: string]: unknown;
}

export type UserRole = "admin" | "user";
export type UserAccountStatus = "approved" | "pending" | "revoked";

export interface UserRow {
  readonly id: string;
  readonly email: string;
  readonly display_name: string;
  readonly password_hash: string;
  readonly role: UserRole;
  readonly status: UserAccountStatus;
  readonly school: string;
  readonly major: string;
  readonly cohort: string;
  readonly weight_kg: number;
  readonly height_cm?: number;
  readonly sleep_goal_hours: number;
  readonly water_goal_ml: number;
  readonly workout_goal_days: number;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface PublicUserProfile {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: UserRole;
  readonly status: UserAccountStatus;
  readonly school: string;
  readonly major: string;
  readonly cohort: string;
  readonly weightKg: number;
  readonly heightCm: number;
  readonly sleepGoalHours: number;
  readonly waterGoalMl: number;
  readonly workoutGoalDays: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SessionRow {
  readonly id: string;
  readonly user_id: string;
  readonly token_hash: string;
  readonly device_label: string;
  readonly ip_hash: string;
  readonly expires_at: number;
  readonly created_at: number;
  readonly last_seen_at: number;
}

export interface PushSubscriptionRow {
  readonly endpoint: string;
  readonly user_id: string;
  readonly device_id: string;
  readonly device_label: string;
  readonly app_origin: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly vapid_public_key: string;
  readonly prefs_json: string;
  readonly failure_count: number;
  readonly last_success_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export type TaskReminderEntityKind = "timeBlock" | "course" | "tutoringSession";
export type TaskReminderStatus =
  | "pending_ack"
  | "snoozed"
  | "acknowledged"
  | "running"
  | "done_notified"
  | "confirmed"
  | "dismissed";

export interface TaskReminderRow {
  readonly id: string;
  readonly user_id: string;
  readonly entity_kind: TaskReminderEntityKind;
  readonly entity_id: string;
  readonly date_key: string;
  readonly title: string;
  readonly subtitle: string;
  readonly start_time_hm: string;
  readonly duration_min: number;
  readonly start_at_ms: number;
  readonly end_at_ms: number;
  readonly status: TaskReminderStatus;
  readonly snooze_count: number;
  readonly snooze_until_ms: number | null;
  readonly followup_sent_at_ms: number | null;
  readonly acked_at_ms: number | null;
  readonly done_notified_at_ms: number | null;
  readonly confirmed_at_ms: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface PublicTaskReminder {
  readonly id: string;
  readonly entityKind: TaskReminderEntityKind;
  readonly entityId: string;
  readonly dateKey: string;
  readonly title: string;
  readonly subtitle: string;
  readonly startTimeHm: string;
  readonly durationMin: number;
  readonly startAtMs: number;
  readonly endAtMs: number;
  readonly status: TaskReminderStatus;
  readonly snoozeCount: number;
  readonly snoozeUntilMs: number | null;
}

export function toPublicTaskReminder(row: TaskReminderRow): PublicTaskReminder {
  return {
    id: row.id,
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    dateKey: row.date_key,
    title: row.title,
    subtitle: row.subtitle,
    startTimeHm: row.start_time_hm,
    durationMin: row.duration_min,
    startAtMs: row.start_at_ms,
    endAtMs: row.end_at_ms,
    status: row.status,
    snoozeCount: row.snooze_count,
    snoozeUntilMs: row.snooze_until_ms,
  };
}

export function computeWorkerBsaWaterTargetMl(
  weightKg: number,
  heightCm = 170,
  workoutDone = false,
): number {
  const safeWeight =
    Number.isFinite(weightKg) && weightKg >= 30 && weightKg <= 180
      ? weightKg
      : 60;
  const safeHeight =
    Number.isFinite(heightCm) && heightCm >= 120 && heightCm <= 230
      ? heightCm
      : 170;
  const bsa = Math.sqrt((safeHeight * safeWeight) / 3600);
  const rawBase = Math.round((bsa * 1000) / 50) * 50;
  const base = Math.max(1400, Math.min(2000, rawBase));
  return workoutDone ? Math.min(2000, base + 200) : base;
}

export function toPublicUserProfile(row: UserRow): PublicUserProfile {
  const safeHeight =
    typeof row.height_cm === "number" &&
    Number.isFinite(row.height_cm) &&
    row.height_cm >= 120 &&
    row.height_cm <= 230
      ? row.height_cm
      : 170;
  const normalizedWaterGoal = computeWorkerBsaWaterTargetMl(
    row.weight_kg,
    safeHeight,
    false,
  );
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    school: row.school,
    major: row.major,
    cohort: row.cohort,
    weightKg: row.weight_kg,
    heightCm: safeHeight,
    sleepGoalHours: row.sleep_goal_hours,
    waterGoalMl: normalizedWaterGoal,
    workoutGoalDays: row.workout_goal_days,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
