import type {
  D1DatabaseCompat,
  PushSubscriptionRow,
  UserRow,
  WorkerEnv,
} from "./types";
import {
  buildDeclarativePushEnvelope,
  sendWebPushMessage,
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

  const waterTarget = Math.max(1200, Math.round(user.weight_kg * 35) + (workoutDone ? 400 : 0));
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

export async function runScheduledCronTick(
  db: D1DatabaseCompat,
  env: WorkerEnv,
  nowMs = Date.now(),
): Promise<{ readonly pushesSent: number; readonly snapshotsSealed: number }> {
  const vn = getVietnamClockParts(nowMs);
  const vapid = resolveVapidCredentials(env);
  let pushesSent = 0;
  let snapshotsSealed = 0;

  // Cleanup old dedupe keys (> 14 days) once per hour at minute 17
  if (vn.minute === 17) {
    await db
      .prepare("DELETE FROM push_deliveries WHERE sent_at < ?1")
      .bind(nowMs - 14 * 86_400_000)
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

    for (const row of records) {
      const rec = safeParseJson<Record<string, unknown>>(row.payload_json);
      if (!rec) continue;

      if (row.entity_table === "dailyVitals" && rec.dateKey === vn.dateKey) {
        todayWaterMl = Number(rec.waterMl ?? 0) || 0;
        todayWorkoutDone = Boolean(rec.workoutDone);
      }

      // Courses (University TKB)
      if (row.entity_table === "courses") {
        const startHm = String(rec.startTimeHm ?? "");
        const startMin = parseHmToMin(startHm);
        const courseLabel = `${String(rec.code ?? "")} ${String(rec.name ?? "")}`.trim();
        const room = String(rec.room ?? "").trim();

        if (rec.dayOfWeek === vn.dayOfWeek && startMin >= 0) {
          const triggerMin = startMin - prefs.preClassLeadMinutes;
          if (vn.minutesOfDay >= triggerMin && vn.minutesOfDay <= triggerMin + 1) {
            const dedupeKey = `course:${user.id}:${row.entity_id}:${vn.dateKey}`;
            if (await claimDeliveryDedupe(db, dedupeKey, user.id, "class_reminder", nowMs)) {
              pushesSent += await dispatchPushToUserDevices(
                db,
                vapid,
                activeSubs,
                {
                  title: `Sắp vào lớp ${startHm} · còn ${prefs.preClassLeadMinutes}p`,
                  body: room ? `${courseLabel} · Phòng ${room}` : courseLabel,
                  targetPath: "/?tab=schedule",
                  kind: "class_reminder",
                  tag: `course-${row.entity_id}`,
                  entityId: row.entity_id,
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
        const topic = String(rec.topic ?? "Ca dạy thêm");

        if (rec.dateKey === vn.dateKey && startMin >= 0) {
          const triggerMin = startMin - prefs.preClassLeadMinutes;
          if (vn.minutesOfDay >= triggerMin && vn.minutesOfDay <= triggerMin + 1) {
            const dedupeKey = `tut:${user.id}:${row.entity_id}:${vn.dateKey}`;
            if (await claimDeliveryDedupe(db, dedupeKey, user.id, "tutoring_reminder", nowMs)) {
              pushesSent += await dispatchPushToUserDevices(
                db,
                vapid,
                activeSubs,
                {
                  title: `Ca dạy lúc ${startHm} · còn ${prefs.preClassLeadMinutes}p`,
                  body: `${topic} (${String(rec.mode ?? "Offline")})`,
                  targetPath: "/?tab=tutoring",
                  kind: "tutoring_reminder",
                  tag: `tut-${row.entity_id}`,
                  entityId: row.entity_id,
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

      // Personal TimeBlocks (dated OR weekly recurring)
      if (row.entity_table === "timeBlocks" && rec.completed !== true) {
        const startHm = String(rec.startTimeHm ?? "");
        const startMin = parseHmToMin(startHm);
        const title = String(rec.title ?? "Lịch trình");
        const recurrenceDays = Array.isArray(rec.recurrenceDays) ? rec.recurrenceDays : [];
        const matchesToday =
          rec.dateKey === vn.dateKey || recurrenceDays.includes(vn.dayOfWeek);
        const matchesTomorrow =
          rec.dateKey === vn.tomorrowDateKey || recurrenceDays.includes(vn.tomorrowDayOfWeek);

        if (matchesToday && startMin >= 0) {
          const triggerMin = startMin - prefs.preClassLeadMinutes;
          if (vn.minutesOfDay >= triggerMin && vn.minutesOfDay <= triggerMin + 1) {
            const dedupeKey = `tb:${user.id}:${row.entity_id}:${vn.dateKey}`;
            if (await claimDeliveryDedupe(db, dedupeKey, user.id, "schedule_reminder", nowMs)) {
              pushesSent += await dispatchPushToUserDevices(
                db,
                vapid,
                activeSubs,
                {
                  title: `Nhắc lịch ${startHm} · còn ${prefs.preClassLeadMinutes}p`,
                  body: title,
                  targetPath: "/?tab=schedule",
                  kind: "schedule_reminder",
                  tag: `tb-${row.entity_id}`,
                  entityId: row.entity_id,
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

    // 2b. Smart Health Push — Hydration Pace Check (10:30, 14:30, 17:30, 20:00 VN)
    if (prefs.healthNudgesEnabled) {
      const hydrationCheckpoints: Record<string, number> = {
        "10:30": 0.3,
        "14:30": 0.55,
        "17:30": 0.78,
        "20:00": 0.92,
      };
      const expectedRatio = hydrationCheckpoints[vn.timeHm];
      if (expectedRatio !== undefined) {
        const waterTarget =
          Math.max(1200, Math.round(user.weight_kg * 35)) + (todayWorkoutDone ? 400 : 0);
        const expectedMl = Math.round(waterTarget * expectedRatio);
        if (todayWaterMl + 250 < expectedMl) {
          const dedupeKey = `water:${user.id}:${vn.dateKey}:${vn.timeHm}`;
          if (await claimDeliveryDedupe(db, dedupeKey, user.id, "health_hydration", nowMs)) {
            pushesSent += await dispatchPushToUserDevices(
              db,
              vapid,
              activeSubs,
              {
                title: `Nhắc uống nước · ${vn.timeHm}`,
                body: `Hôm nay mới ${todayWaterMl}/${waterTarget}ml. Uống thêm 1 cốc 250ml để giữ tỉnh táo nhé.`,
                targetPath: "/?tab=routine",
                kind: "health_hydration",
                tag: `water-${vn.dateKey}`,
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
