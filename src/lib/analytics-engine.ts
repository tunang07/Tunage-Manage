import type {
  CourseScheduleRecord,
  DailySnapshotRecord,
  DailyVitalsRecord,
  TimeBlockRecord,
  TutoringSessionRecord,
  WeeklyReportRecord,
} from "@/db/tanage-db";
import {
  addDaysToDateKey,
  getDayOfWeekFromDateKey,
  getIsoWeekKeyFromDateKey,
  getMondayWeekDateKeys,
  getPreviousIsoWeekKey,
} from "@/lib/date-vn";
import { computeDynamicWaterTargetMl } from "@/lib/health-engine";
import { routineRepo } from "@/repositories/routine-repo";
import type { FocusContextKind, SleepLateReason } from "@/types/domain";

/* ============================================================================
 * Tanage Analytics Engine (`src/lib/analytics-engine.ts`)
 * Implements "Cuốn chiếu sạch ngày & Mở niêm phong cuối tuần":
 * - Computes live 5-pillar scores + 0–100 Discipline & Balance Score for any day
 * - Auto-seals past days (`dateKey < todayDateKey`) into Dexie `dailySnapshots`
 * - Auto-unseals completed Mon–Sun weeks on Monday into `weeklyReports`
 * ========================================================================== */

export interface UserHealthGoals {
  readonly weightKg: number;
  readonly heightCm?: number;
  readonly waterGoalMl: number;
  readonly sleepGoalHours: number;
  readonly workoutGoalDays: number;
}

export interface AnalyticsSourceData {
  readonly timeBlocks: readonly TimeBlockRecord[];
  readonly vitals: readonly DailyVitalsRecord[];
  readonly courses: readonly CourseScheduleRecord[];
  readonly tutoringSessions: readonly TutoringSessionRecord[];
}

export const FOCUS_DAILY_TARGET_MIN = 90;

function clampScore(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val)));
}

export function computeDaySnapshot(
  dateKey: string,
  data: AnalyticsSourceData,
  goals: UserHealthGoals,
  options: { readonly status?: "live" | "sealed"; readonly nowMs?: number } = {},
): DailySnapshotRecord {
  const nowMs = options.nowMs ?? Date.now();
  const status = options.status ?? "live";
  const dow = getDayOfWeekFromDateKey(dateKey);
  const weekKey = getIsoWeekKeyFromDateKey(dateKey);

  const vitals = data.vitals.find(
    (v) => v.deletedAt === null && v.dateKey === dateKey,
  );

  const dayBlocks = data.timeBlocks.filter(
    (b) => b.deletedAt === null && b.dateKey === dateKey,
  );
  const dayCourses = data.courses.filter(
    (c) => c.deletedAt === null && c.dayOfWeek === dow,
  );
  const dayTutoring = data.tutoringSessions.filter(
    (s) => s.deletedAt === null && s.dateKey === dateKey,
  );

  const totalTasks = dayBlocks.length + dayCourses.length + dayTutoring.length;
  const completedTasks =
    dayBlocks.filter((b) => b.completed).length +
    dayCourses.filter((c) => c.lastCheckInDateKey === dateKey).length +
    dayTutoring.filter((s) => s.status === "completed").length;

  const waterMl = vitals?.waterMl ?? 0;
  const workoutDone = vitals?.workoutDone ?? false;
  const waterTargetMl = computeDynamicWaterTargetMl(
    goals.weightKg,
    workoutDone,
    { heightCm: goals.heightCm },
  );
  const caffeineMg = vitals?.caffeineMg ?? 0;
  const sleepHours = vitals?.sleepHours ?? 0;
  const sleepQuality = vitals?.sleepQuality ?? null;
  const sleepLateReason = vitals?.sleepLateReason ?? null;
  const focusMinutes = vitals?.focusMinutes ?? 0;
  const workoutMinutes =
    (vitals?.workoutLogs ?? []).reduce((sum, w) => sum + w.durationMin, 0) ||
    (workoutDone ? 30 : 0);

  const contextMap = new Map<
    string,
    { minutes: number; kind: FocusContextKind }
  >();
  for (const ses of vitals?.focusSessions ?? []) {
    const label = ses.contextLabel.trim() || "Tự học";
    const prev = contextMap.get(label) ?? { minutes: 0, kind: ses.contextKind };
    contextMap.set(label, {
      minutes: prev.minutes + ses.durationMin,
      kind: prev.kind,
    });
  }
  if (contextMap.size === 0 && focusMinutes > 0) {
    contextMap.set("Tự học", { minutes: focusMinutes, kind: "free" });
  }
  const focusBreakdown = Array.from(contextMap.entries())
    .map(([label, v]) => ({ label, minutes: v.minutes, kind: v.kind }))
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, 8);

  const hasAnyActivity =
    totalTasks > 0 ||
    waterMl > 0 ||
    sleepHours > 0 ||
    focusMinutes > 0 ||
    workoutDone;

  const scheduleScore =
    totalTasks > 0
      ? clampScore((completedTasks / totalTasks) * 100)
      : hasAnyActivity
        ? 80
        : 0;
  const focusScore = clampScore((focusMinutes / FOCUS_DAILY_TARGET_MIN) * 100);
  const waterScore = clampScore((waterMl / Math.max(1000, waterTargetMl)) * 100);
  const rawSleepScore =
    sleepHours > 0
      ? (sleepHours / Math.max(5, goals.sleepGoalHours)) * 100
      : 0;
  const qualityPenalty =
    sleepHours > 0 && sleepQuality !== null && sleepQuality <= 2 ? 12 : 0;
  const sleepScore = clampScore(rawSleepScore - qualityPenalty);
  const workoutScore = workoutDone ? 100 : 0;

  const overallScore = clampScore(
    scheduleScore * 0.3 +
      focusScore * 0.25 +
      sleepScore * 0.2 +
      waterScore * 0.15 +
      workoutScore * 0.1,
  );

  return {
    id: dateKey,
    dateKey,
    weekKey,
    status,
    sealedAt: nowMs,
    overallScore,
    pillars: {
      schedule: scheduleScore,
      focus: focusScore,
      sleep: sleepScore,
      water: waterScore,
      workout: workoutScore,
    },
    waterMl,
    waterTargetMl,
    caffeineMg,
    sleepHours,
    sleepGoalHours: goals.sleepGoalHours,
    sleepQuality,
    sleepLateReason,
    workoutDone,
    workoutMinutes,
    focusMinutes,
    focusBreakdown,
    completedTasks,
    totalTasks,
    updatedAt: nowMs,
    syncStatus: "pending",
    deletedAt: null,
  };
}

export function aggregateWeeklyReport(input: {
  readonly weekKey: string;
  readonly weekDateKeys: readonly string[];
  readonly snapshots: readonly DailySnapshotRecord[];
  readonly previousReport?: WeeklyReportRecord | null;
  readonly goals: UserHealthGoals;
  readonly nowMs?: number;
}): WeeklyReportRecord {
  const nowMs = input.nowMs ?? Date.now();
  const snapByDate = new Map(
    input.snapshots
      .filter((s) => s.deletedAt === null)
      .map((s) => [s.dateKey, s]),
  );

  const activeDays = input.weekDateKeys
    .map((dk) => snapByDate.get(dk))
    .filter((s): s is DailySnapshotRecord => s !== undefined);
  const divisor = Math.max(1, activeDays.length);

  let sumSchedule = 0;
  let sumFocus = 0;
  let sumSleep = 0;
  let sumWater = 0;
  let totalFocusMinutes = 0;
  let sleepHoursSum = 0;
  let sleepLoggedDays = 0;
  let sleepDebtHours = 0;
  let totalWaterMl = 0;
  let workoutDays = 0;
  let workoutTotalMinutes = 0;
  let totalTasks = 0;
  let completedTasks = 0;

  const contextTotals = new Map<
    string,
    { minutes: number; kind: FocusContextKind }
  >();
  const lateReasonCounts = new Map<SleepLateReason, number>();

  for (const s of activeDays) {
    sumSchedule += s.pillars.schedule;
    sumFocus += s.pillars.focus;
    sumSleep += s.pillars.sleep;
    sumWater += s.pillars.water;
    totalFocusMinutes += s.focusMinutes;
    totalWaterMl += s.waterMl;
    totalTasks += s.totalTasks;
    completedTasks += s.completedTasks;

    if (s.sleepHours > 0) {
      sleepHoursSum += s.sleepHours;
      sleepLoggedDays += 1;
      if (s.sleepHours < input.goals.sleepGoalHours) {
        sleepDebtHours += input.goals.sleepGoalHours - s.sleepHours;
      }
    }
    if (s.sleepLateReason) {
      lateReasonCounts.set(
        s.sleepLateReason,
        (lateReasonCounts.get(s.sleepLateReason) ?? 0) + 1,
      );
    }
    if (s.workoutDone) {
      workoutDays += 1;
      workoutTotalMinutes += s.workoutMinutes;
    }
    for (const ctx of s.focusBreakdown) {
      const prev = contextTotals.get(ctx.label) ?? {
        minutes: 0,
        kind: ctx.kind,
      };
      contextTotals.set(ctx.label, {
        minutes: prev.minutes + ctx.minutes,
        kind: prev.kind,
      });
    }
  }

  const weeklyWorkoutPillar = clampScore(
    (workoutDays / Math.max(1, input.goals.workoutGoalDays)) * 100,
  );

  const pillars = {
    schedule: clampScore(sumSchedule / divisor),
    focus: clampScore(sumFocus / divisor),
    sleep: clampScore(sumSleep / divisor),
    water: clampScore(sumWater / divisor),
    workout: weeklyWorkoutPillar,
  };

  const overallScore = clampScore(
    pillars.schedule * 0.3 +
      pillars.focus * 0.25 +
      pillars.sleep * 0.2 +
      pillars.water * 0.15 +
      pillars.workout * 0.1,
  );

  const focusByContext = Array.from(contextTotals.entries())
    .map(([label, v]) => ({ label, minutes: v.minutes, kind: v.kind }))
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, 6);

  let topLateReason: SleepLateReason | null = null;
  let maxLateCount = 0;
  for (const [reason, cnt] of lateReasonCounts.entries()) {
    if (cnt > maxLateCount) {
      maxLateCount = cnt;
      topLateReason = reason;
    }
  }

  return {
    id: input.weekKey,
    weekKey: input.weekKey,
    startDateKey: input.weekDateKeys[0]!,
    endDateKey: input.weekDateKeys[6]!,
    status: "ready",
    generatedAt: nowMs,
    reviewedAt: null,
    overallScore,
    previousWeekScore: input.previousReport
      ? input.previousReport.overallScore
      : null,
    pillars,
    previousPillars: input.previousReport
      ? input.previousReport.pillars
      : null,
    totalFocusMinutes,
    avgSleepHours:
      sleepLoggedDays > 0
        ? Math.round((sleepHoursSum / sleepLoggedDays) * 10) / 10
        : 0,
    sleepDebtHours: Math.round(sleepDebtHours * 10) / 10,
    avgWaterMl: Math.round(totalWaterMl / divisor),
    workoutDays,
    workoutTotalMinutes,
    scheduleCompletionPct:
      totalTasks > 0
        ? clampScore((completedTasks / totalTasks) * 100)
        : activeDays.length > 0
          ? pillars.schedule
          : 0,
    focusByContext,
    topLateReason,
    sealedDaysCount: Math.min(7, activeDays.length),
    updatedAt: nowMs,
    syncStatus: "pending",
    deletedAt: null,
  };
}

export async function ensurePastDaysSealedAndWeeklyReportReady(
  todayDateKey: string,
  data: AnalyticsSourceData,
  goals: UserHealthGoals,
): Promise<{
  readonly sealedDaysCount: number;
  readonly generatedReportsCount: number;
}> {
  const [existingSnapshots, existingReports] = await Promise.all([
    routineRepo.readDailySnapshots(),
    routineRepo.readWeeklyReports(),
  ]);

  const snapMap = new Map(existingSnapshots.map((s) => [s.dateKey, s]));
  const reportMap = new Map(existingReports.map((r) => [r.weekKey, r]));

  let sealedDaysCount = 0;

  for (let delta = 1; delta <= 14; delta += 1) {
    const dk = addDaysToDateKey(todayDateKey, -delta);
    const existing = snapMap.get(dk);
    if (existing && existing.status === "sealed") continue;

    const snapshot = computeDaySnapshot(dk, data, goals, { status: "sealed" });
    await routineRepo.upsertDailySnapshot(snapshot);
    snapMap.set(dk, snapshot);
    sealedDaysCount += 1;
  }

  const prevWeekAnchor = addDaysToDateKey(todayDateKey, -7);
  const twoWeeksAgoAnchor = addDaysToDateKey(todayDateKey, -14);
  const candidateAnchors = [twoWeeksAgoAnchor, prevWeekAnchor];

  let generatedReportsCount = 0;
  for (const anchor of candidateAnchors) {
    const wk = getIsoWeekKeyFromDateKey(anchor);
    if (reportMap.has(wk)) continue;

    const weekDates = getMondayWeekDateKeys(anchor);
    const weekSnaps = weekDates
      .map((d) => snapMap.get(d))
      .filter((s): s is DailySnapshotRecord => s !== undefined);

    if (weekSnaps.length === 0) continue;

    const prevWk = getPreviousIsoWeekKey(anchor);
    const prevRep = reportMap.get(prevWk) ?? null;

    const report = aggregateWeeklyReport({
      weekKey: wk,
      weekDateKeys: weekDates,
      snapshots: weekSnaps,
      previousReport: prevRep,
      goals,
    });
    await routineRepo.upsertWeeklyReport(report);
    reportMap.set(wk, report);
    generatedReportsCount += 1;
  }

  return { sealedDaysCount, generatedReportsCount };
}
