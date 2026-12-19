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

export function toPublicUserProfile(row: UserRow): PublicUserProfile {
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
    sleepGoalHours: row.sleep_goal_hours,
    waterGoalMl: row.water_goal_ml,
    workoutGoalDays: row.workout_goal_days,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
