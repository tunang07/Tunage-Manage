import type { D1DatabaseCompat, WorkerEnv } from "./types";

/* ============================================================================
 * Idempotent D1 Schema Bootstrap & Secret-Driven Admin Provisioning
 *
 * Security Invariant:
 * - Admin email & password hash are NEVER hardcoded in source code.
 * - They are injected exclusively via Cloudflare Worker Secrets:
 *     ADMIN_EMAIL, ADMIN_PASSWORD_HASH (or OWNER_PASSWORD_HASH), PASSWORD_PEPPER
 * ========================================================================== */

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY NOT NULL,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')) DEFAULT 'user',
    status TEXT NOT NULL CHECK (status IN ('approved', 'pending', 'revoked')) DEFAULT 'pending',
    school TEXT NOT NULL DEFAULT 'ĐH Công nghệ - ĐHQGHN (UET)',
    major TEXT NOT NULL DEFAULT 'Công nghệ thông tin',
    cohort TEXT NOT NULL DEFAULT 'Sinh viên năm 2',
    weight_kg REAL NOT NULL DEFAULT 62,
    height_cm REAL NOT NULL DEFAULT 170,
    sleep_goal_hours REAL NOT NULL DEFAULT 7.5,
    water_goal_ml INTEGER NOT NULL DEFAULT 1700,
    workout_goal_days INTEGER NOT NULL DEFAULT 4,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_status_created ON users (status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    device_label TEXT NOT NULL DEFAULT 'Thiết bị',
    ip_hash TEXT NOT NULL DEFAULT '',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id, expires_at DESC)`,
  `CREATE TABLE IF NOT EXISTS auth_ratelimit (
    bucket_key TEXT PRIMARY KEY NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    window_started_at_ms INTEGER NOT NULL,
    locked_until_ms INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_ratelimit (
    bucket_key TEXT PRIMARY KEY NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0,
    window_started_at_ms INTEGER NOT NULL,
    reset_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sync_records (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity_table TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    server_cursor INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, entity_table, entity_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sync_records_user_table ON sync_records (user_id, entity_table, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS sync_journal (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    op_id TEXT NOT NULL,
    entity_table TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('CREATE', 'UPDATE', 'DELETE')),
    payload_json TEXT,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, op_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sync_journal_user_cursor ON sync_journal (user_id, cursor ASC)`,
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    device_label TEXT NOT NULL,
    app_origin TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    vapid_public_key TEXT NOT NULL,
    prefs_json TEXT NOT NULL,
    failure_count INTEGER NOT NULL DEFAULT 0,
    last_success_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions (user_id, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS push_deliveries (
    dedupe_key TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_push_deliveries_sent ON push_deliveries (sent_at ASC)`,
  `CREATE TABLE IF NOT EXISTS pomodoro_alarms (
    user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    focus_label TEXT NOT NULL,
    duration_min INTEGER NOT NULL DEFAULT 25,
    end_at_ms INTEGER NOT NULL,
    fired_at_ms INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS daily_snapshots (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date_key TEXT NOT NULL,
    week_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('live', 'sealed')) DEFAULT 'sealed',
    payload_json TEXT NOT NULL,
    sealed_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, date_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_daily_snapshots_user_week ON daily_snapshots (user_id, week_key, date_key ASC)`,
  `CREATE TABLE IF NOT EXISTS weekly_reports (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    week_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'reviewed')) DEFAULT 'ready',
    payload_json TEXT NOT NULL,
    reflection_json TEXT,
    generated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, week_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_weekly_reports_user ON weekly_reports (user_id, week_key DESC)`,
  `CREATE TABLE IF NOT EXISTS task_reminders (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity_kind TEXT NOT NULL CHECK (entity_kind IN ('timeBlock', 'course', 'tutoringSession')),
    entity_id TEXT NOT NULL,
    date_key TEXT NOT NULL,
    title TEXT NOT NULL,
    subtitle TEXT NOT NULL DEFAULT '',
    start_time_hm TEXT NOT NULL,
    duration_min INTEGER NOT NULL DEFAULT 60,
    start_at_ms INTEGER NOT NULL,
    end_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'pending_ack', 'snoozed', 'acknowledged', 'running', 'done_notified', 'confirmed', 'dismissed'
    )) DEFAULT 'pending_ack',
    snooze_count INTEGER NOT NULL DEFAULT 0,
    snooze_until_ms INTEGER,
    followup_sent_at_ms INTEGER,
    acked_at_ms INTEGER,
    done_notified_at_ms INTEGER,
    confirmed_at_ms INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_reminders_user_date ON task_reminders (user_id, date_key, status)`,
  `CREATE INDEX IF NOT EXISTS idx_task_reminders_status_due ON task_reminders (status, end_at_ms)`,
];

let schemaBootedForDb: WeakSet<object> = new WeakSet();
let adminEnsuredForDb: WeakSet<object> = new WeakSet();

export async function ensureD1SchemaAndAdmin(
  db: D1DatabaseCompat,
  env: WorkerEnv,
): Promise<void> {
  if (!schemaBootedForDb.has(db as unknown as object)) {
    for (const sql of SCHEMA_STATEMENTS) {
      await db.prepare(sql).run();
    }
    // Idempotent online column upgrade for existing D1 databases created before migration 0002
    try {
      const { results: cols } = await db
        .prepare("PRAGMA table_info(users)")
        .all<{ readonly name?: string }>();
      const hasHeight = cols.some((col) => col.name === "height_cm");
      if (!hasHeight) {
        await db
          .prepare("ALTER TABLE users ADD COLUMN height_cm REAL NOT NULL DEFAULT 170")
          .run();
      }
    } catch {
      // Ignore if database already has column or PRAGMA unsupported
    }
    schemaBootedForDb.add(db as unknown as object);
  }

  // Secret-driven Admin account provisioning (NEVER hardcoded password in source)
  const adminEmail =
    typeof env.ADMIN_EMAIL === "string"
      ? env.ADMIN_EMAIL.trim().toLowerCase()
      : "";
  const adminPasswordHash = (
    typeof env.ADMIN_PASSWORD_HASH === "string" && env.ADMIN_PASSWORD_HASH.trim()
      ? env.ADMIN_PASSWORD_HASH.trim()
      : typeof env.OWNER_PASSWORD_HASH === "string"
        ? env.OWNER_PASSWORD_HASH.trim()
        : ""
  );

  if (!adminEmail || !adminPasswordHash) {
    return;
  }

  if (adminEnsuredForDb.has(db as unknown as object)) {
    return;
  }

  const existing = await db
    .prepare("SELECT id, role, status FROM users WHERE email = ?1 LIMIT 1")
    .bind(adminEmail)
    .first<{ readonly id: string; readonly role: string; readonly status: string }>();

  const now = Date.now();
  if (!existing) {
    const displayName =
      typeof env.ADMIN_DISPLAY_NAME === "string" && env.ADMIN_DISPLAY_NAME.trim()
        ? env.ADMIN_DISPLAY_NAME.trim()
        : "Tuấn Anh";
    await db
      .prepare(
        `INSERT INTO users (
          id, email, display_name, password_hash, role, status,
          school, major, cohort, weight_kg, height_cm, sleep_goal_hours, water_goal_ml, workout_goal_days,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 'admin', 'approved',
          'ĐH Công nghệ - ĐHQGHN (UET)', 'Công nghệ thông tin', 'Sinh viên năm 2',
          62, 170, 7.5, 1700, 4, ?5, ?5)`,
      )
      .bind("admin-primary", adminEmail, displayName, adminPasswordHash, now)
      .run();
  } else if (existing.role !== "admin" || existing.status !== "approved") {
    await db
      .prepare(
        "UPDATE users SET role = 'admin', status = 'approved', updated_at = ?1 WHERE id = ?2",
      )
      .bind(now, existing.id)
      .run();
  }
  adminEnsuredForDb.add(db as unknown as object);
}
