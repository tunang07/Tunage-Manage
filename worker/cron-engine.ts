import { signPushActionToken } from "./crypto";
import {
  computeWorkerBsaWaterTargetMl,
  type D1DatabaseCompat,
  type PushSubscriptionRow,
  type TaskReminderEntityKind,
  type TaskReminderRow,
  type UserRow,
  type WorkerEnv,
} from "./types";
import {
  buildDeclarativePushEnvelope,
  sendWebPushMessage,
  type PushNotificationActionItem,
  type VapidCredentials,
} from "./web-push";

/* ============================================================================
 * Tanage 24/7 Background Cron Engine (`* * * * *` on Cloudflare Workers)
 *
 * All time calculations strictly use Vietnam timezone (Asia/Ho_Chi_Minh, UTC+7).
 * Handles:
 *  1. Pomodoro finish OS push alarms (fires even when phone is locked/closed)
 *  2. Schedule / Course / Tutoring pre-event OS push (10 / 15 / 30 min lead)
 *  3. Academic Deadline & Exam alerts (24h and 2h prior)
 *  4. Smart Health pushes (Hydration pace + Bedtime calculated from tomorrow's first class)
 *  5. Midnight VN Daily Snapshot sealing (00:00–00:05 VN)
 *  6. Monday morning Weekly Report generation & OS push (07:30 VN)
 *  7. Instant Admin push when a new user registers awaiting approval
 * ========================================================================== */

interface ParsedPrefs {
  readonly enabled: boolean;
  readonly preClassLeadMinutes: 10 | 15 | 30;
  readonly pomodoroPushEnabled: boolean;
  readonly deadlineAndTuitionAlerts: boolean;
  readonly healthNudgesEnabled: boolean;
  readonly weeklySundayDigest: boolean;
  readonly quietHours: {
    readonly enabled: boolean;
    readonly startHm: string;
    readonly endHm: string;
  };
}

const DEFAULT_PARSED_PREFS: ParsedPrefs = {
  enabled: true,
  preClassLeadMinutes: 15,
  pomodoroPushEnabled: true,
  deadlineAndTuitionAlerts: true,
  healthNudgesEnabled: true,
  weeklySundayDigest: true,
  quietHours: { enabled: true, startHm: "23:00", endHm: "06:30" },
};

export interface VnClockParts {
  readonly dateKey: string;
  readonly yesterdayDateKey: string;
  readonly tomorrowDateKey: string;
  readonly weekKey: string;
  readonly prevWeekKey: string;
  readonly dayOfWeek: 1 | 2 | 3 | 4 | 5 | 6 | 7; // 1=Mon..7=Sun
  readonly tomorrowDayOfWeek: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly hour: number;
  readonly minute: number;
  readonly minutesOfDay: number;
  readonly timeHm: string;
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

export const WORKER_HYDRATION_WINDOW_START_MIN = 7 * 60; // 07:00 VN
export const WORKER_HYDRATION_WINDOW_END_MIN = 22 * 60; // 22:00 VN
export const WORKER_HYDRATION_CHECKPOINTS = [
  "07:30",
  "09:30",
  "11:30",
  "14:00",
  "16:30",
  "19:00",
  "21:00",
] as const;
const WORKER_HYDRATION_CHECKPOINT_SET = new Set<string>(
  WORKER_HYDRATION_CHECKPOINTS,
);

export const TASK_PRE_PUSH_ACTIONS: readonly PushNotificationActionItem[] = [
  { action: "task_okie", title: "🟢 Okie" },
  { action: "task_snooze", title: "🔴 Hoãn" },
];

export const TASK_DONE_PUSH_ACTIONS: readonly PushNotificationActionItem[] = [
  { action: "task_confirm_done", title: "✅ Xong" },
  { action: "task_extend_15", title: "⏳ +15p" },
];

export const HYDRATION_PUSH_ACTIONS: readonly PushNotificationActionItem[] = [
  { action: "water_150", title: "💧 150 ml" },
  { action: "water_250", title: "💧 250 ml" },
  { action: "water_500", title: "💧 500 ml" },
];

const PUSH_ACTION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export function resolvePushActionSecret(env: WorkerEnv): string {
  return (
    (typeof env.VAPID_PRIVATE_KEY === "string" && env.VAPID_PRIVATE_KEY.trim()) ||
    (typeof env.SESSION_SECRET === "string" && env.SESSION_SECRET.trim()) ||
    (typeof env.PASSWORD_PEPPER === "string" && env.PASSWORD_PEPPER.trim()) ||
    "tanage-action-key"
  );
}

export function vnDateTimeToEpochMs(
  dateKey: string,
  minutesOfDay: number,
): number {
  const [y, m, d] = dateKey.split("-").map((v) => Number.parseInt(v, 10));
  return (
    Date.UTC(y || 2026, (m || 1) - 1, d || 1, 0, 0, 0) +
    minutesOfDay * 60_000 -
    VN_OFFSET_MS
  );
}

export function buildTaskReminderId(
  userId: string,
  entityKind: TaskReminderEntityKind,
  entityId: string,
  dateKey: string,
): string {
  return `${userId}:${entityKind}:${entityId}:${dateKey}`;
}

export function mapReminderEntityKindToTable(
  entityKind: TaskReminderEntityKind,
): "timeBlocks" | "courses" | "tutoringSessions" {
  if (entityKind === "course") return "courses";
  if (entityKind === "tutoringSession") return "tutoringSessions";
  return "timeBlocks";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcDateKey(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function computeIsoWeekKeyFromDateKey(dateKey: string): string {
  const [y, m, d] = dateKey.split("-").map((v) => Number.parseInt(v, 10));
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(
    ((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7,
  );
  return `${dt.getUTCFullYear()}-W${pad2(weekNo)}`;
}

export function getVietnamClockParts(nowMs = Date.now()): VnClockParts {
  const vn = new Date(nowMs + VN_OFFSET_MS);
  const dateKey = formatUtcDateKey(vn);
  const yesterdayDateKey = formatUtcDateKey(new Date(nowMs + VN_OFFSET_MS - 86_400_000));
  const tomorrowDateKey = formatUtcDateKey(new Date(nowMs + VN_OFFSET_MS + 86_400_000));
  const lastWeekDateKey = formatUtcDateKey(new Date(nowMs + VN_OFFSET_MS - 7 * 86_400_000));
  const rawDow = vn.getUTCDay(); // 0=Sun..6=Sat
  const dayOfWeek = (rawDow === 0 ? 7 : rawDow) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
  const tomorrowDayOfWeek = ((dayOfWeek % 7) + 1) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
  const hour = vn.getUTCHours();
  const minute = vn.getUTCMinutes();
  return {
    dateKey,
    yesterdayDateKey,
    tomorrowDateKey,
    weekKey: computeIsoWeekKeyFromDateKey(dateKey),
    prevWeekKey: computeIsoWeekKeyFromDateKey(lastWeekDateKey),
    dayOfWeek,
    tomorrowDayOfWeek,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    timeHm: `${pad2(hour)}:${pad2(minute)}`,
  };
}

function parseHmToMin(hm: string): number {
  const [h, m] = hm.split(":").map((v) => Number.parseInt(v, 10));
  if (!Number.isFinite(h) || !Number.isFinite(m)) return -1;
  return h * 60 + m;
}

function formatMinToHm(totalMin: number): string {
  const wrapped = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(wrapped / 60))}:${pad2(wrapped % 60)}`;
}

function isInQuietHours(
  nowMin: number,
  quiet: ParsedPrefs["quietHours"],
): boolean {
  if (!quiet.enabled) return false;
  const start = parseHmToMin(quiet.startHm);
  const end = parseHmToMin(quiet.endHm);
  if (start < 0 || end < 0 || start === end) return false;
  if (start < end) {
    return nowMin >= start && nowMin < end;
  }
  return nowMin >= start || nowMin < end;
}

export function resolveVapidCredentials(env: WorkerEnv): VapidCredentials | null {
  const publicKey =
    typeof env.VAPID_PUBLIC_KEY === "string" ? env.VAPID_PUBLIC_KEY.trim() : "";
  const privateKey =
    typeof env.VAPID_PRIVATE_KEY === "string" ? env.VAPID_PRIVATE_KEY.trim() : "";
  const subject =
    typeof env.VAPID_SUBJECT === "string" && env.VAPID_SUBJECT.trim()
      ? env.VAPID_SUBJECT.trim()
      : "mailto:admin@tanage.app";
  if (publicKey.length < 40 || privateKey.length < 20) return null;
  return { subject, publicKey, privateKey };
}

function parsePrefsJson(raw: string): ParsedPrefs {
  try {
    const parsed = JSON.parse(raw) as Partial<ParsedPrefs>;
    const lead =
      parsed.preClassLeadMinutes === 10 ||
      parsed.preClassLeadMinutes === 15 ||
      parsed.preClassLeadMinutes === 30
        ? parsed.preClassLeadMinutes
        : 15;
    return {
      enabled: parsed.enabled !== false,
      preClassLeadMinutes: lead,
      pomodoroPushEnabled: parsed.pomodoroPushEnabled !== false,
      deadlineAndTuitionAlerts: parsed.deadlineAndTuitionAlerts !== false,
      healthNudgesEnabled: parsed.healthNudgesEnabled !== false,
      weeklySundayDigest: parsed.weeklySundayDigest !== false,
      quietHours: {
        enabled: parsed.quietHours?.enabled ?? true,
        startHm: parsed.quietHours?.startHm ?? "23:00",
        endHm: parsed.quietHours?.endHm ?? "06:30",
      },
    };
  } catch {
    return DEFAULT_PARSED_PREFS;
  }
}

async function claimDeliveryDedupe(
  db: D1DatabaseCompat,
  dedupeKey: string,
  userId: string,
  kind: string,
  nowMs: number,
): Promise<boolean> {
  const existing = await db
    .prepare("SELECT dedupe_key FROM push_deliveries WHERE dedupe_key = ?1 LIMIT 1")
    .bind(dedupeKey)
    .first();
  if (existing) return false;
  await db
    .prepare(
      `INSERT OR IGNORE INTO push_deliveries (dedupe_key, user_id, kind, sent_at)
       VALUES (?1, ?2, ?3, ?4)`,
    )
    .bind(dedupeKey, userId, kind, nowMs)
    .run();
  return true;
}

export async function dispatchPushToUserDevices(
  db: D1DatabaseCompat,
  vapid: VapidCredentials,
  subs: readonly PushSubscriptionRow[],
  input: {
    readonly title: string;
    readonly body: string;
    readonly targetPath: string;
    readonly kind: string;
    readonly tag?: string;
    readonly entityId?: string;
    readonly entityKind?: TaskReminderEntityKind;
    readonly reminderId?: string;
    readonly dateKey?: string;
    readonly promptKind?: "hydration" | "task_pre" | "task_done";
    readonly waterTargetMl?: number;
    readonly waterCurrentMl?: number;
    readonly taskTitle?: string;
    readonly startTimeHm?: string;
    readonly durationMin?: number;
    readonly actionToken?: string;
    readonly actions?: readonly PushNotificationActionItem[];
    readonly eventId: string;
  },
  nowMs = Date.now(),
): Promise<number> {
  let delivered = 0;
  for (const sub of subs) {
    const envelope = buildDeclarativePushEnvelope({
      ...input,
      appOrigin: sub.app_origin,
    });
    const outcome = await sendWebPushMessage(
      { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
      envelope,
      vapid,
    );

    if (outcome.ok) {
      delivered += 1;
      await db
        .prepare(
          `UPDATE push_subscriptions
           SET failure_count = 0, last_success_at = ?1, updated_at = ?1
           WHERE endpoint = ?2`,
        )
        .bind(nowMs, sub.endpoint)
        .run();
    } else if (outcome.expired) {
      await db
        .prepare("DELETE FROM push_subscriptions WHERE endpoint = ?1")
        .bind(sub.endpoint)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE push_subscriptions
           SET failure_count = failure_count + 1, updated_at = ?1
           WHERE endpoint = ?2`,
        )
        .bind(nowMs, sub.endpoint)
        .run();
    }
  }
  return delivered;
}

export async function notifyAdminsOfPendingRegistration(
  db: D1DatabaseCompat,
  env: WorkerEnv,
  newUser: { readonly id: string; readonly displayName: string; readonly email: string },
  nowMs = Date.now(),
): Promise<void> {
  const vapid = resolveVapidCredentials(env);
  if (!vapid) return;

  const vn = getVietnamClockParts(nowMs);
  const { results: adminSubs } = await db
    .prepare(
      `SELECT ps.* FROM push_subscriptions ps
       INNER JOIN users u ON u.id = ps.user_id
       WHERE u.role = 'admin' AND u.status = 'approved'`,
    )
    .all<PushSubscriptionRow>();

  const enabledSubs = adminSubs.filter((s) => parsePrefsJson(s.prefs_json).enabled);
  if (enabledSubs.length === 0) return;

  await dispatchPushToUserDevices(
    db,
    vapid,
    enabledSubs,
    {
      title: `Duyệt thành viên mới · ${vn.timeHm}`,
      body: `${newUser.displayName} (${newUser.email}) vừa đăng ký tài khoản Tanage đang chờ bạn duyệt.`,
      targetPath: "/?tab=routine&open=members",
      kind: "admin_approval",
      tag: `admin-approval-${newUser.id}`,
      entityId: newUser.id,
      eventId: `admin-reg-${newUser.id}`,
    },
    nowMs,
  );
}

interface SyncRecordRow {
  readonly entity_table: string;
  readonly entity_id: string;
  readonly payload_json: string;
}

function safeParseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function sealYesterdaySnapshotForUser(
  db: D1DatabaseCompat,
  user: UserRow,
  yesterdayKey: string,
  records: readonly SyncRecordRow[],
  nowMs: number,
): Promise<void> {
  const existing = await db
    .prepare(
      "SELECT date_key FROM daily_snapshots WHERE user_id = ?1 AND date_key = ?2 LIMIT 1",
    )
    .bind(user.id, yesterdayKey)
    .first();
  if (existing) return;

  const yDate = new Date(`${yesterdayKey}T12:00:00Z`);
  const rawDow = yDate.getUTCDay();
  const yDow = (rawDow === 0 ? 7 : rawDow) as 1 | 2 | 3 | 4 | 5 | 6 | 7;

  let waterMl = 0;
  let sleepHours = 0;
  let workoutDone = false;
  let workoutMinutes = 0;
  let focusMinutes = 0;
  let totalTasks = 0;
  let completedTasks = 0;

  for (const row of records) {
    const rec = safeParseJson<Record<string, unknown>>(row.payload_json);
    if (!rec || rec.deletedAt !== null && rec.deletedAt !== undefined) continue;

    if (row.entity_table === "dailyVitals" && rec.dateKey === yesterdayKey) {
      waterMl = Number(rec.waterMl ?? 0) || 0;
      sleepHours = Number(rec.sleepHours ?? 0) || 0;
      workoutDone = Boolean(rec.workoutDone);
      focusMinutes = Number(rec.focusMinutes ?? 0) || 0;
      const logs = Array.isArray(rec.workoutLogs) ? rec.workoutLogs : [];
      workoutMinutes = logs.reduce(
        (sum, item) => sum + (Number((item as { durationMin?: number }).durationMin ?? 0) || 0),
        0,
      );
    } else if (row.entity_table === "timeBlocks" && rec.dateKey === yesterdayKey) {
      totalTasks += 1;
      if (rec.completed === true) completedTasks += 1;
    } else if (row.entity_table === "courses" && rec.dayOfWeek === yDow) {
      totalTasks += 1;
      if (rec.lastCheckInDateKey === yesterdayKey) completedTasks += 1;
    } else if (row.entity_table === "tutoringSessions" && rec.dateKey === yesterdayKey) {
      totalTasks += 1;
      if (rec.status === "completed") completedTasks += 1;
    }
  }

  const waterTarget = computeWorkerBsaWaterTargetMl(
    user.weight_kg,
    user.height_cm ?? 170,
    workoutDone,
  );
  const scheduleScore = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 100;
  const focusScore = Math.min(100, Math.round((focusMinutes / 90) * 100));
  const sleepScore = Math.min(100, Math.round((sleepHours / Math.max(5, user.sleep_goal_hours)) * 100));
  const waterScore = Math.min(100, Math.round((waterMl / waterTarget) * 100));
  const workoutScore = workoutDone ? 100 : 0;
  const overallScore = Math.round(
    scheduleScore * 0.3 +
      focusScore * 0.25 +
      sleepScore * 0.2 +
      waterScore * 0.15 +
      workoutScore * 0.1,
  );

  const snapshot = {
    dateKey: yesterdayKey,
    weekKey: computeIsoWeekKeyFromDateKey(yesterdayKey),
    overallScore,
    pillars: {
      schedule: scheduleScore,
      focus: focusScore,
      sleep: sleepScore,
      water: waterScore,
      workout: workoutScore,
    },
    metrics: {
      waterMl,
      waterTargetMl: waterTarget,
      sleepHours,
      workoutDone,
      workoutMinutes,
      focusMinutes,
      completedTasks,
      totalTasks,
    },
  };

  await db
    .prepare(
      `INSERT OR IGNORE INTO daily_snapshots (user_id, date_key, week_key, status, payload_json, sealed_at)
       VALUES (?1, ?2, ?3, 'sealed', ?4, ?5)`,
    )
    .bind(user.id, yesterdayKey, snapshot.weekKey, JSON.stringify(snapshot), nowMs)
    .run();
}

function isEntityCompletedOrMissing(
  entityKind: TaskReminderEntityKind,
  entityId: string,
  dateKey: string,
  recordMap: ReadonlyMap<string, Record<string, unknown>>,
): boolean {
  const table = mapReminderEntityKindToTable(entityKind);
  const rec = recordMap.get(`${table}:${entityId}`);
  if (!rec) return true;
  if (entityKind === "timeBlock") {
    return rec.completed === true;
  }
  if (entityKind === "course") {
    return rec.lastCheckInDateKey === dateKey;
  }
  return rec.status === "completed";
}

async function upsertPendingTaskReminder(
  db: D1DatabaseCompat,
  input: {
    readonly id: string;
    readonly userId: string;
    readonly entityKind: TaskReminderEntityKind;
    readonly entityId: string;
    readonly dateKey: string;
    readonly title: string;
    readonly subtitle: string;
    readonly startTimeHm: string;
    readonly durationMin: number;
    readonly startAtMs: number;
    readonly endAtMs: number;
    readonly nowMs: number;
  },
): Promise<void> {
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
      input.id,
      input.userId,
      input.entityKind,
      input.entityId,
      input.dateKey,
      input.title.slice(0, 180),
      input.subtitle.slice(0, 220),
      input.startTimeHm,
      Math.max(5, Math.min(720, Math.round(input.durationMin))),
      Math.round(input.startAtMs),
      Math.round(input.endAtMs),
      input.nowMs,
    )
    .run();
}

export async function runScheduledCronTick(
  db: D1DatabaseCompat,
  env: WorkerEnv,
  nowMs = Date.now(),
): Promise<{ readonly pushesSent: number; readonly snapshotsSealed: number }> {
  const vn = getVietnamClockParts(nowMs);
  const vapid = resolveVapidCredentials(env);
  const actionSecret = resolvePushActionSecret(env);
  let pushesSent = 0;
  let snapshotsSealed = 0;

  // Cleanup old dedupe keys (> 14 days) & old task reminders (> 7 days) once per hour at minute 17
  if (vn.minute === 17) {
    await db
      .prepare("DELETE FROM push_deliveries WHERE sent_at < ?1")
      .bind(nowMs - 14 * 86_400_000)
      .run();
    await db
      .prepare("DELETE FROM task_reminders WHERE created_at < ?1")
      .bind(nowMs - 7 * 86_400_000)
      .run();
  }

  // 1. Fire due Pomodoro finish alarms IMMEDIATELY (highest priority, ignores quiet hours)
  if (vapid) {
    const { results: dueAlarms } = await db
      .prepare(
        `SELECT user_id, session_id, focus_label, duration_min, end_at_ms
         FROM pomodoro_alarms
         WHERE fired_at_ms IS NULL AND end_at_ms <= ?1`,
      )
      .bind(nowMs + 15_000)
      .all<{
        readonly user_id: string;
        readonly session_id: string;
        readonly focus_label: string;
        readonly duration_min: number;
        readonly end_at_ms: number;
      }>();

    for (const alarm of dueAlarms) {
      await db
        .prepare("UPDATE pomodoro_alarms SET fired_at_ms = ?1 WHERE user_id = ?2")
        .bind(nowMs, alarm.user_id)
        .run();

      const { results: subs } = await db
        .prepare("SELECT * FROM push_subscriptions WHERE user_id = ?1")
        .bind(alarm.user_id)
        .all<PushSubscriptionRow>();

      const activeSubs = subs.filter((s) => {
        const p = parsePrefsJson(s.prefs_json);
        return p.enabled && p.pomodoroPushEnabled;
      });
      if (activeSubs.length === 0) continue;

      const sent = await dispatchPushToUserDevices(
        db,
        vapid,
        activeSubs,
        {
          title: `Hoàn thành Pomodoro ${alarm.duration_min}p · ${vn.timeHm}`,
          body: `Xong phiên "${alarm.focus_label}". Nghỉ ngắn 5 phút, uống ngụm nước và giãn mắt nhé.`,
          targetPath: "/?tab=routine",
          kind: "pomodoro_done",
          tag: `pomo-${alarm.session_id}`,
          entityId: alarm.session_id,
          eventId: `pomo-${alarm.session_id}`,
        },
        nowMs,
      );
      pushesSent += sent;
    }
  }

  // 1b. Hidden background task countdowns (acknowledged -> running -> done_notified)
  // Runs even if quiet hours started after the user explicitly tapped "Okie"
  await db
    .prepare(
      `UPDATE task_reminders
       SET status = 'running', updated_at = ?1
       WHERE status = 'acknowledged' AND start_at_ms <= ?1 AND end_at_ms > ?1`,
    )
    .bind(nowMs)
    .run();

  const { results: dueHiddenTasks } = await db
    .prepare(
      `SELECT * FROM task_reminders
       WHERE status IN ('acknowledged', 'running', 'done_notified')
         AND end_at_ms <= ?1
         AND end_at_ms >= ?2`,
    )
    .bind(nowMs + 15_000, nowMs - 12 * 3_600_000)
    .all<TaskReminderRow>();

  for (const task of dueHiddenTasks) {
    const entityTable = mapReminderEntityKindToTable(task.entity_kind);
    const existingSync = await db
      .prepare(
        `SELECT payload_json FROM sync_records
         WHERE user_id = ?1 AND entity_table = ?2 AND entity_id = ?3 AND deleted_at IS NULL
         LIMIT 1`,
      )
      .bind(task.user_id, entityTable, task.entity_id)
      .first<{ readonly payload_json: string }>();

    const parsedRec = existingSync
      ? safeParseJson<Record<string, unknown>>(existingSync.payload_json)
      : null;
    const alreadyDone =
      !parsedRec ||
      (task.entity_kind === "timeBlock" && parsedRec.completed === true) ||
      (task.entity_kind === "course" && parsedRec.lastCheckInDateKey === task.date_key) ||
      (task.entity_kind === "tutoringSession" && parsedRec.status === "completed");

    if (alreadyDone) {
      await db
        .prepare(
          `UPDATE task_reminders
           SET status = 'confirmed', confirmed_at_ms = ?1, updated_at = ?1
           WHERE id = ?2`,
        )
        .bind(nowMs, task.id)
        .run();
      continue;
    }

    if (task.status !== "done_notified") {
      await db
        .prepare(
          `UPDATE task_reminders
           SET status = 'done_notified', done_notified_at_ms = COALESCE(done_notified_at_ms, ?1), updated_at = ?1
           WHERE id = ?2`,
        )
        .bind(nowMs, task.id)
        .run();
    }

    if (!vapid) continue;

    // Dedupe per (task.id, task.end_at_ms) so `/reminders/pending` updating status
    // to `done_notified` never suppresses the OS completion push, while `+15p` gets a new end_at_ms.
    const doneDedupeKey = `task-done:${task.id}:${task.end_at_ms}`;
    if (!(await claimDeliveryDedupe(db, doneDedupeKey, task.user_id, "task_done", nowMs))) {
      continue;
    }

    const { results: userSubs } = await db
      .prepare("SELECT * FROM push_subscriptions WHERE user_id = ?1")
      .bind(task.user_id)
      .all<PushSubscriptionRow>();
    const activeSubs = userSubs.filter((s) => parsePrefsJson(s.prefs_json).enabled);
    if (activeSubs.length === 0) continue;

    const actionToken = await signPushActionToken(
      {
        u: task.user_id,
        k: "task_done",
        r: task.id,
        d: task.date_key,
        exp: nowMs + PUSH_ACTION_TOKEN_TTL_MS,
      },
      actionSecret,
    );
    pushesSent += await dispatchPushToUserDevices(
      db,
      vapid,
      activeSubs,
      {
        title: `Hết giờ · ${task.title}`,
        body: `${task.start_time_hm} · ${task.duration_min}p`,
        targetPath: `/?quickAction=${encodeURIComponent(actionToken)}`,
        kind: "task_done",
        tag: `task-done-${task.entity_id}-${task.date_key}`,
        entityId: task.entity_id,
        entityKind: task.entity_kind,
        reminderId: task.id,
        dateKey: task.date_key,
        promptKind: "task_done",
        taskTitle: task.title,
        startTimeHm: task.start_time_hm,
        durationMin: task.duration_min,
        actionToken,
        actions: TASK_DONE_PUSH_ACTIONS,
        eventId: doneDedupeKey,
      },
      nowMs,
    );
  }

  // 2. Process approved users for Schedule, Deadlines, Health Nudges & Snapshots
  const { results: users } = await db
    .prepare("SELECT * FROM users WHERE status = 'approved'")
    .all<UserRow>();

  for (const user of users) {
    const { results: subs } = await db
      .prepare("SELECT * FROM push_subscriptions WHERE user_id = ?1")
      .bind(user.id)
      .all<PushSubscriptionRow>();

    const activeSubs = subs.filter((s) => parsePrefsJson(s.prefs_json).enabled);
    const shouldSealMidnight = vn.hour === 0 && vn.minute <= 4;
    const shouldSendMondayDigest = vn.dayOfWeek === 1 && vn.hour === 7 && vn.minute >= 30 && vn.minute <= 34;

    if (activeSubs.length === 0 && !shouldSealMidnight && !shouldSendMondayDigest) {
      continue;
    }

    const { results: records } = await db
      .prepare(
        `SELECT entity_table, entity_id, payload_json
         FROM sync_records
         WHERE user_id = ?1 AND deleted_at IS NULL`,
      )
      .bind(user.id)
      .all<SyncRecordRow>();

    // Midnight VN Daily Snapshot sealing (00:00–00:04)
    if (shouldSealMidnight) {
      await sealYesterdaySnapshotForUser(
        db,
        user,
        vn.yesterdayDateKey,
        records,
        nowMs,
      );
      snapshotsSealed += 1;
    }

    if (!vapid || activeSubs.length === 0) continue;

    const prefs = parsePrefsJson(activeSubs[0]!.prefs_json);
    const quietNow = isInQuietHours(vn.minutesOfDay, prefs.quietHours);

    // 2a. Monday 07:30 Weekly Summary Push
    if (shouldSendMondayDigest && prefs.weeklySundayDigest) {
      const dedupeKey = `weekly:${user.id}:${vn.prevWeekKey}`;
      if (await claimDeliveryDedupe(db, dedupeKey, user.id, "weekly_digest", nowMs)) {
        pushesSent += await dispatchPushToUserDevices(
          db,
          vapid,
          activeSubs,
          {
            title: `Tổng kết tuần đã mở · ${vn.timeHm}`,
            body: `Báo cáo kỷ luật 5 trụ cột & biểu đồ 7 ngày tuần vừa rồi đã sẵn sàng. Chạm để xem & đánh giá.`,
            targetPath: "/?tab=routine&open=weekly-review",
            kind: "weekly_digest",
            tag: `weekly-${vn.prevWeekKey}`,
            eventId: dedupeKey,
          },
          nowMs,
        );
      }
    }

    if (quietNow) continue;

    let todayWaterMl = 0;
    let todayWorkoutDone = false;
    let earliestTomorrowStartMin = 24 * 60;
    let earliestTomorrowLabel = "";
    const recordMap = new Map<string, Record<string, unknown>>();
    const materializedTemplateIdsToday = new Set<string>();

    for (const row of records) {
      const rec = safeParseJson<Record<string, unknown>>(row.payload_json);
      if (!rec) continue;
      recordMap.set(`${row.entity_table}:${row.entity_id}`, rec);
      if (
        row.entity_table === "timeBlocks" &&
        rec.dateKey === vn.dateKey &&
        typeof rec.recurringTemplateId === "string" &&
        rec.recurringTemplateId.length > 0
      ) {
        materializedTemplateIdsToday.add(rec.recurringTemplateId);
      }
    }

    for (const row of records) {
      const rec = recordMap.get(`${row.entity_table}:${row.entity_id}`);
      if (!rec) continue;

      if (row.entity_table === "dailyVitals" && rec.dateKey === vn.dateKey) {
        todayWaterMl = Number(rec.waterMl ?? 0) || 0;
        todayWorkoutDone = Boolean(rec.workoutDone);
      }

      // Courses (University TKB)
      if (row.entity_table === "courses") {
        const startHm = String(rec.startTimeHm ?? "");
        const endHm = String(rec.endTimeHm ?? "");
        const startMin = parseHmToMin(startHm);
        const endMinRaw = parseHmToMin(endHm);
        const durationMin =
          startMin >= 0 && endMinRaw > startMin
            ? Math.max(30, Math.min(360, endMinRaw - startMin))
            : 90;
        const courseLabel = `${String(rec.code ?? "")} ${String(rec.name ?? "")}`.trim();
        const room = String(rec.room ?? "").trim();
        const checkedToday = rec.lastCheckInDateKey === vn.dateKey;

        if (rec.dayOfWeek === vn.dayOfWeek && startMin >= 0 && !checkedToday) {
          const triggerMin = startMin - prefs.preClassLeadMinutes;
          if (vn.minutesOfDay >= triggerMin && vn.minutesOfDay < startMin) {
            const minsLeft = Math.max(1, startMin - vn.minutesOfDay);
            const dedupeKey = `course:${user.id}:${row.entity_id}:${vn.dateKey}`;
            if (await claimDeliveryDedupe(db, dedupeKey, user.id, "class_reminder", nowMs)) {
              const reminderId = buildTaskReminderId(
                user.id,
                "course",
                row.entity_id,
                vn.dateKey,
              );
              const startAtMs = vnDateTimeToEpochMs(vn.dateKey, startMin);
              const endAtMs = startAtMs + durationMin * 60_000;
              const subtitle = room ? `${courseLabel} · Phòng ${room}` : courseLabel;
              await upsertPendingTaskReminder(db, {
                id: reminderId,
                userId: user.id,
                entityKind: "course",
                entityId: row.entity_id,
                dateKey: vn.dateKey,
                title: courseLabel || "Môn học",
                subtitle,
                startTimeHm: startHm,
                durationMin,
                startAtMs,
                endAtMs,
                nowMs,
              });
              const actionToken = await signPushActionToken(
                {
                  u: user.id,
                  k: "task_pre",
                  r: reminderId,
                  d: vn.dateKey,
                  exp: nowMs + PUSH_ACTION_TOKEN_TTL_MS,
                },
                actionSecret,
              );
              pushesSent += await dispatchPushToUserDevices(
                db,
                vapid,
                activeSubs,
                {
                  title: `${startHm} · ${courseLabel || "Môn học"}`,
                  body: `${room ? `Phòng ${room} · ` : ""}${durationMin}p · còn ${minsLeft}p`,
                  targetPath: `/?quickAction=${encodeURIComponent(actionToken)}`,
                  kind: "class_reminder",
                  tag: `course-${row.entity_id}`,
                  entityId: row.entity_id,
                  entityKind: "course",
                  reminderId,
                  dateKey: vn.dateKey,
                  promptKind: "task_pre",
                  taskTitle: courseLabel || "Môn học",
                  startTimeHm: startHm,
                  durationMin,
                  actionToken,
                  actions: TASK_PRE_PUSH_ACTIONS,
                  eventId: dedupeKey,
                },
                nowMs,
              );
            }
          }
        }

        if (rec.dayOfWeek === vn.tomorrowDayOfWeek && startMin >= 0 && startMin < earliestTomorrowStartMin) {
          earliestTomorrowStartMin = startMin;
          earliestTomorrowLabel = `${startHm} ${courseLabel}`;
        }
      }

      // Tutoring sessions
      if (row.entity_table === "tutoringSessions" && rec.status !== "completed") {
        const startHm = String(rec.startTimeHm ?? "");
        const startMin = parseHmToMin(startHm);
        const durationMin = Math.max(
          15,
          Math.min(480, Number(rec.durationMin ?? 90) || 90),
        );
        const topic = String(rec.topic ?? "Ca dạy thêm");

        if (rec.dateKey === vn.dateKey && startMin >= 0) {
          const triggerMin = startMin - prefs.preClassLeadMinutes;
          if (vn.minutesOfDay >= triggerMin && vn.minutesOfDay < startMin) {
            const minsLeft = Math.max(1, startMin - vn.minutesOfDay);
            const dedupeKey = `tut:${user.id}:${row.entity_id}:${vn.dateKey}`;
            if (await claimDeliveryDedupe(db, dedupeKey, user.id, "tutoring_reminder", nowMs)) {
              const reminderId = buildTaskReminderId(
                user.id,
                "tutoringSession",
                row.entity_id,
                vn.dateKey,
              );
              const startAtMs = vnDateTimeToEpochMs(vn.dateKey, startMin);
              const endAtMs = startAtMs + durationMin * 60_000;
              const subtitle = `${topic} (${String(rec.mode ?? "Offline")})`;
              await upsertPendingTaskReminder(db, {
                id: reminderId,
                userId: user.id,
                entityKind: "tutoringSession",
                entityId: row.entity_id,
                dateKey: vn.dateKey,
                title: topic,
                subtitle,
                startTimeHm: startHm,
                durationMin,
                startAtMs,
                endAtMs,
                nowMs,
              });
              const actionToken = await signPushActionToken(
                {
                  u: user.id,
                  k: "task_pre",
                  r: reminderId,
                  d: vn.dateKey,
                  exp: nowMs + PUSH_ACTION_TOKEN_TTL_MS,
                },
                actionSecret,
              );
              pushesSent += await dispatchPushToUserDevices(
                db,
                vapid,
                activeSubs,
                {
                  title: `${startHm} · ${topic}`,
                  body: `${String(rec.mode ?? "Offline")} · ${durationMin}p · còn ${minsLeft}p`,
                  targetPath: `/?quickAction=${encodeURIComponent(actionToken)}`,
                  kind: "tutoring_reminder",
                  tag: `tut-${row.entity_id}`,
                  entityId: row.entity_id,
                  entityKind: "tutoringSession",
                  reminderId,
                  dateKey: vn.dateKey,
                  promptKind: "task_pre",
                  taskTitle: topic,
                  startTimeHm: startHm,
                  durationMin,
                  actionToken,
                  actions: TASK_PRE_PUSH_ACTIONS,
                  eventId: dedupeKey,
                },
                nowMs,
              );
            }
          }
        }

        if (rec.dateKey === vn.tomorrowDateKey && startMin >= 0 && startMin < earliestTomorrowStartMin) {
          earliestTomorrowStartMin = startMin;
          earliestTomorrowLabel = `${startHm} ${topic}`;
        }
      }

      // Personal TimeBlocks (dated OR weekly recurring, avoiding duplicate with materialized today instance)
      if (row.entity_table === "timeBlocks" && rec.completed !== true) {
        const startHm = String(rec.startTimeHm ?? "");
        const startMin = parseHmToMin(startHm);
        const durationMin = Math.max(
          5,
          Math.min(720, Number(rec.durationMin ?? 60) || 60),
        );
        const title = String(rec.title ?? "Lịch trình");
        const recurrenceDays = Array.isArray(rec.recurrenceDays) ? rec.recurrenceDays : [];
        const isSupersededTemplateToday =
          rec.dateKey !== vn.dateKey && materializedTemplateIdsToday.has(row.entity_id);
        const matchesToday =
          !isSupersededTemplateToday &&
          (rec.dateKey === vn.dateKey || recurrenceDays.includes(vn.dayOfWeek));
        const matchesTomorrow =
          rec.dateKey === vn.tomorrowDateKey || recurrenceDays.includes(vn.tomorrowDayOfWeek);

        if (matchesToday && startMin >= 0) {
          const triggerMin = startMin - prefs.preClassLeadMinutes;
          if (vn.minutesOfDay >= triggerMin && vn.minutesOfDay < startMin) {
            const minsLeft = Math.max(1, startMin - vn.minutesOfDay);
            const dedupeKey = `tb:${user.id}:${row.entity_id}:${vn.dateKey}`;
            if (await claimDeliveryDedupe(db, dedupeKey, user.id, "schedule_reminder", nowMs)) {
              const reminderId = buildTaskReminderId(
                user.id,
                "timeBlock",
                row.entity_id,
                vn.dateKey,
              );
              const startAtMs = vnDateTimeToEpochMs(vn.dateKey, startMin);
              const endAtMs = startAtMs + durationMin * 60_000;
              await upsertPendingTaskReminder(db, {
                id: reminderId,
                userId: user.id,
                entityKind: "timeBlock",
                entityId: row.entity_id,
                dateKey: vn.dateKey,
                title,
                subtitle: String(rec.note ?? "Lịch trình cá nhân"),
                startTimeHm: startHm,
                durationMin,
                startAtMs,
                endAtMs,
                nowMs,
              });
              const actionToken = await signPushActionToken(
                {
                  u: user.id,
                  k: "task_pre",
                  r: reminderId,
                  d: vn.dateKey,
                  exp: nowMs + PUSH_ACTION_TOKEN_TTL_MS,
                },
                actionSecret,
              );
              pushesSent += await dispatchPushToUserDevices(
                db,
                vapid,
                activeSubs,
                {
                  title: `${startHm} · ${title}`,
                  body: `${durationMin}p · còn ${minsLeft}p`,
                  targetPath: `/?quickAction=${encodeURIComponent(actionToken)}`,
                  kind: "schedule_reminder",
                  tag: `tb-${row.entity_id}`,
                  entityId: row.entity_id,
                  entityKind: "timeBlock",
                  reminderId,
                  dateKey: vn.dateKey,
                  promptKind: "task_pre",
                  taskTitle: title,
                  startTimeHm: startHm,
                  durationMin,
                  actionToken,
                  actions: TASK_PRE_PUSH_ACTIONS,
                  eventId: dedupeKey,
                },
                nowMs,
              );
            }
          }
        }

        if (matchesTomorrow && startMin >= 0 && startMin < earliestTomorrowStartMin) {
          earliestTomorrowStartMin = startMin;
          earliestTomorrowLabel = `${startHm} ${title}`;
        }
      }

      // Academic Deadlines & Exams (24h and 2h prior)
      if (
        row.entity_table === "deadlines" &&
        prefs.deadlineAndTuitionAlerts &&
        rec.status === "pending" &&
        typeof rec.dueDate === "string"
      ) {
        const dueMs = Date.parse(rec.dueDate);
        if (Number.isFinite(dueMs) && dueMs > nowMs) {
          const minsLeft = Math.round((dueMs - nowMs) / 60_000);
          const windowTag =
            minsLeft >= 118 && minsLeft <= 122
              ? "2h"
              : minsLeft >= 1438 && minsLeft <= 1442
                ? "24h"
                : null;
          if (windowTag) {
            const dedupeKey = `dl:${user.id}:${row.entity_id}:${windowTag}`;
            if (await claimDeliveryDedupe(db, dedupeKey, user.id, "deadline_alert", nowMs)) {
              const kindLabel = rec.kind === "exam" ? "Lịch thi" : "Deadline";
              pushesSent += await dispatchPushToUserDevices(
                db,
                vapid,
                activeSubs,
                {
                  title: `${kindLabel} còn ${windowTag} · ${vn.timeHm}`,
                  body: `${String(rec.title ?? "")} — ${String(rec.courseName ?? "")}`,
                  targetPath: "/?tab=academics",
                  kind: "deadline_alert",
                  tag: `dl-${row.entity_id}`,
                  entityId: row.entity_id,
                  eventId: dedupeKey,
                },
                nowMs,
              );
            }
          }
        }
      }
    }

    // 2a-bis. Unacknowledged Pre-Reminder Follow-up (1x at start - 5 min) & Snoozed Re-Reminders
    const { results: unackedFollowups } = await db
      .prepare(
        `SELECT * FROM task_reminders
         WHERE user_id = ?1
           AND date_key = ?2
           AND status = 'pending_ack'
           AND followup_sent_at_ms IS NULL
           AND start_at_ms - 5 * 60000 <= ?3
           AND start_at_ms + 2 * 60000 >= ?3`,
      )
      .bind(user.id, vn.dateKey, nowMs)
      .all<TaskReminderRow>();

    for (const row of unackedFollowups) {
      if (isEntityCompletedOrMissing(row.entity_kind, row.entity_id, row.date_key, recordMap)) {
        await db
          .prepare("UPDATE task_reminders SET status = 'dismissed', updated_at = ?1 WHERE id = ?2")
          .bind(nowMs, row.id)
          .run();
        continue;
      }

      await db
        .prepare(
          "UPDATE task_reminders SET followup_sent_at_ms = ?1, updated_at = ?1 WHERE id = ?2",
        )
        .bind(nowMs, row.id)
        .run();

      const actionToken = await signPushActionToken(
        {
          u: user.id,
          k: "task_pre",
          r: row.id,
          d: row.date_key,
          exp: nowMs + PUSH_ACTION_TOKEN_TTL_MS,
        },
        actionSecret,
      );
      pushesSent += await dispatchPushToUserDevices(
        db,
        vapid,
        activeSubs,
        {
          title: `${row.start_time_hm} · ${row.title}`,
          body: `Sắp bắt đầu · ${row.duration_min}p`,
          targetPath: `/?quickAction=${encodeURIComponent(actionToken)}`,
          kind:
            row.entity_kind === "course"
              ? "class_reminder"
              : row.entity_kind === "tutoringSession"
                ? "tutoring_reminder"
                : "schedule_reminder",
          tag: `followup-${row.entity_id}`,
          entityId: row.entity_id,
          entityKind: row.entity_kind,
          reminderId: row.id,
          dateKey: row.date_key,
          promptKind: "task_pre",
          taskTitle: row.title,
          startTimeHm: row.start_time_hm,
          durationMin: row.duration_min,
          actionToken,
          actions: TASK_PRE_PUSH_ACTIONS,
          eventId: `followup:${row.id}:${nowMs}`,
        },
        nowMs,
      );
    }

    const { results: dueSnoozed } = await db
      .prepare(
        `SELECT * FROM task_reminders
         WHERE user_id = ?1
           AND status = 'snoozed'
           AND snooze_until_ms IS NOT NULL
           AND snooze_until_ms <= ?2`,
      )
      .bind(user.id, nowMs + 15_000)
      .all<TaskReminderRow>();

    for (const row of dueSnoozed) {
      if (
        isEntityCompletedOrMissing(row.entity_kind, row.entity_id, row.date_key, recordMap) ||
        nowMs > row.end_at_ms
      ) {
        await db
          .prepare("UPDATE task_reminders SET status = 'dismissed', snooze_until_ms = NULL, updated_at = ?1 WHERE id = ?2")
          .bind(nowMs, row.id)
          .run();
        continue;
      }

      await db
        .prepare(
          `UPDATE task_reminders
           SET status = 'pending_ack', snooze_until_ms = NULL, followup_sent_at_ms = ?1, updated_at = ?1
           WHERE id = ?2`,
        )
        .bind(nowMs, row.id)
        .run();

      const actionToken = await signPushActionToken(
        {
          u: user.id,
          k: "task_pre",
          r: row.id,
          d: row.date_key,
          exp: nowMs + PUSH_ACTION_TOKEN_TTL_MS,
        },
        actionSecret,
      );
      pushesSent += await dispatchPushToUserDevices(
        db,
        vapid,
        activeSubs,
        {
          title: `${row.start_time_hm} · ${row.title}`,
          body: `Nhắc lại · ${row.duration_min}p`,
          targetPath: `/?quickAction=${encodeURIComponent(actionToken)}`,
          kind:
            row.entity_kind === "course"
              ? "class_reminder"
              : row.entity_kind === "tutoringSession"
                ? "tutoring_reminder"
                : "schedule_reminder",
          tag: `snooze-${row.entity_id}`,
          entityId: row.entity_id,
          entityKind: row.entity_kind,
          reminderId: row.id,
          dateKey: row.date_key,
          promptKind: "task_pre",
          taskTitle: row.title,
          startTimeHm: row.start_time_hm,
          durationMin: row.duration_min,
          actionToken,
          actions: TASK_PRE_PUSH_ACTIONS,
          eventId: `snooze:${row.id}:${row.snooze_count}:${nowMs}`,
        },
        nowMs,
      );
    }

    // 2b. Smart Health Push — Hydration (STRICT 07:00 – 22:00 VN, 7 physiological checkpoints)
    if (prefs.healthNudgesEnabled) {
      const inHydrationWindow =
        vn.minutesOfDay >= WORKER_HYDRATION_WINDOW_START_MIN &&
        vn.minutesOfDay <= WORKER_HYDRATION_WINDOW_END_MIN;
      if (inHydrationWindow && WORKER_HYDRATION_CHECKPOINT_SET.has(vn.timeHm)) {
        const waterTarget = computeWorkerBsaWaterTargetMl(
          user.weight_kg,
          user.height_cm ?? 170,
          todayWorkoutDone,
        );
        const remainingMl = Math.max(0, waterTarget - todayWaterMl);
        if (remainingMl > 0) {
          const dedupeKey = `water:${user.id}:${vn.dateKey}:${vn.timeHm}`;
          if (await claimDeliveryDedupe(db, dedupeKey, user.id, "health_hydration", nowMs)) {
            const actionToken = await signPushActionToken(
              {
                u: user.id,
                k: "hydration",
                d: vn.dateKey,
                exp: nowMs + PUSH_ACTION_TOKEN_TTL_MS,
              },
              actionSecret,
            );
            pushesSent += await dispatchPushToUserDevices(
              db,
              vapid,
              activeSubs,
              {
                title: `Uống nước · ${vn.timeHm}`,
                body: `${todayWaterMl}/${waterTarget} ml · Còn ${remainingMl} ml`,
                targetPath: `/?quickAction=${encodeURIComponent(actionToken)}`,
                kind: "health_hydration",
                tag: `water-${vn.dateKey}`,
                dateKey: vn.dateKey,
                promptKind: "hydration",
                waterTargetMl: waterTarget,
                waterCurrentMl: todayWaterMl,
                actionToken,
                actions: HYDRATION_PUSH_ACTIONS,
                eventId: dedupeKey,
              },
              nowMs,
            );
          }
        }
      }

      // 2c. Smart Bedtime Push based on tomorrow's earliest class (5 cycles = 7.5h + 15m wind-down)
      const targetWakeMin =
        earliestTomorrowStartMin < 11 * 60
          ? Math.max(5 * 60, earliestTomorrowStartMin - 45)
          : 7 * 60;
      const idealBedMin = ((targetWakeMin - Math.round(user.sleep_goal_hours * 60) - 15) % 1440 + 1440) % 1440;
      const nudgeMin = ((idealBedMin - 25) % 1440 + 1440) % 1440;

      if (vn.minutesOfDay >= nudgeMin && vn.minutesOfDay <= nudgeMin + 1) {
        const dedupeKey = `sleep:${user.id}:${vn.dateKey}`;
        if (await claimDeliveryDedupe(db, dedupeKey, user.id, "health_bedtime", nowMs)) {
          const bedHm = formatMinToHm(idealBedMin);
          const wakeHm = formatMinToHm(targetWakeMin);
          const body = earliestTomorrowLabel
            ? `Mai có lịch sớm (${earliestTomorrowLabel}). Ngủ lúc ${bedHm} để dậy ${wakeHm} đủ ${user.sleep_goal_hours}h.`
            : `Nên khép màn hình trước ${bedHm} để ngủ đủ ${user.sleep_goal_hours}h và dậy lúc ${wakeHm}.`;
          pushesSent += await dispatchPushToUserDevices(
            db,
            vapid,
            activeSubs,
            {
              title: `Chuẩn bị đi ngủ · ${vn.timeHm}`,
              body,
              targetPath: "/?tab=routine",
              kind: "health_bedtime",
              tag: `sleep-${vn.dateKey}`,
              eventId: dedupeKey,
            },
            nowMs,
          );
        }
      }
    }
  }

  return { pushesSent, snapshotsSealed };
}
