import {
  addDaysToDateKey,
  formatMinutesToHm,
  getDayOfWeekFromDateKey,
  parseHmToMinutes,
} from "@/lib/date-vn";
import type {
  CourseScheduleRecord,
  DailyVitalsRecord,
  TimeBlockRecord,
  TutoringSessionRecord,
} from "@/db/tanage-db";
import type {
  HydrationDrinkType,
  HydrationLogEntry,
  SleepLateReason,
  WorkoutActivityType,
  WorkoutIntensity,
} from "@/types/domain";

/* ============================================================================
 * Tanage Health & Circadian Engine (`src/lib/health-engine.ts`)
 * Tailored for UET-VNU Year-2 Engineering Students:
 * - Weight-based + workout-adjusted hydration target & live pace
 * - Drink hydration factor & caffeine tracking (15:00 sleep cutoff alert)
 * - Tomorrow-schedule-aware 90-minute sleep-cycle bedtime advisor
 * - Weekly Sleep Debt & workout cadence analytics
 * ========================================================================== */

export interface DrinkPresetInfo {
  readonly kind: HydrationDrinkType;
  readonly label: string;
  readonly hydrationFactor: number;
  readonly caffeinePer250Ml: number;
  readonly defaultVolumeMl: number;
}

export const DRINK_PRESETS: readonly DrinkPresetInfo[] = [
  {
    kind: "water",
    label: "Nước lọc",
    hydrationFactor: 1.0,
    caffeinePer250Ml: 0,
    defaultVolumeMl: 250,
  },
  {
    kind: "electrolyte",
    label: "Điện giải",
    hydrationFactor: 1.1,
    caffeinePer250Ml: 0,
    defaultVolumeMl: 350,
  },
  {
    kind: "milk",
    label: "Sữa",
    hydrationFactor: 1.05,
    caffeinePer250Ml: 0,
    defaultVolumeMl: 250,
  },
  {
    kind: "tea",
    label: "Trà",
    hydrationFactor: 0.9,
    caffeinePer250Ml: 40,
    defaultVolumeMl: 250,
  },
  {
    kind: "coffee",
    label: "Cà phê",
    hydrationFactor: 0.8,
    caffeinePer250Ml: 95,
    defaultVolumeMl: 200,
  },
] as const;

export const DRINK_PRESET_MAP: Readonly<
  Record<HydrationDrinkType, DrinkPresetInfo>
> = Object.fromEntries(DRINK_PRESETS.map((p) => [p.kind, p])) as Record<
  HydrationDrinkType,
  DrinkPresetInfo
>;

export const WORKOUT_ACTIVITY_OPTIONS: ReadonlyArray<{
  readonly kind: WorkoutActivityType;
  readonly label: string;
  readonly defaultMinutes: number;
}> = [
  { kind: "gym", label: "Gym", defaultMinutes: 60 },
  { kind: "run", label: "Chạy bộ", defaultMinutes: 30 },
  { kind: "calisthenics", label: "Calisthenics", defaultMinutes: 40 },
  { kind: "football", label: "Đá bóng", defaultMinutes: 60 },
  { kind: "badminton", label: "Cầu lông", defaultMinutes: 60 },
  { kind: "walk", label: "Đi bộ", defaultMinutes: 30 },
  { kind: "other", label: "Khác", defaultMinutes: 30 },
] as const;

export const WORKOUT_ACTIVITY_LABELS: Readonly<
  Record<WorkoutActivityType, string>
> = Object.fromEntries(
  WORKOUT_ACTIVITY_OPTIONS.map((o) => [o.kind, o.label]),
) as Record<WorkoutActivityType, string>;

export const WORKOUT_INTENSITY_LABELS: Readonly<
  Record<WorkoutIntensity, string>
> = {
  light: "Nhẹ",
  moderate: "Vừa",
  intense: "Cường độ cao",
};

export const SLEEP_LATE_REASON_LABELS: Readonly<
  Record<SleepLateReason, string>
> = {
  deadline: "Chạy deadline",
  coding: "Code khuya",
  exam: "Ôn thi",
  social: "Đi chơi / Bạn bè",
  insomnia: "Khó ngủ",
};

export function computeDrinkHydrationAndCaffeine(
  kind: HydrationDrinkType,
  volumeMl: number,
): { readonly effectiveMl: number; readonly caffeineMg: number } {
  const preset = DRINK_PRESET_MAP[kind] ?? DRINK_PRESET_MAP.water;
  const safeVol = Math.max(20, Math.min(2000, Math.round(volumeMl)));
  const effectiveMl = Math.round(safeVol * preset.hydrationFactor);
  const caffeineMg =
    preset.caffeinePer250Ml > 0
      ? Math.round((safeVol / 250) * preset.caffeinePer250Ml)
      : 0;
  return { effectiveMl, caffeineMg };
}

/**
 * Dynamic water target = round_to_50(weightKg * 35ml) + (workoutDone ? 400ml : 0).
 */
export function computeDynamicWaterTargetMl(
  weightKg: number,
  workoutDone: boolean,
  explicitBaseGoalMl?: number,
): number {
  const safeWeight =
    Number.isFinite(weightKg) && weightKg >= 30 && weightKg <= 180
      ? weightKg
      : 60;
  const weightDerived = Math.max(
    1200,
    Math.round((safeWeight * 35) / 50) * 50,
  );
  const base =
    typeof explicitBaseGoalMl === "number" && explicitBaseGoalMl >= 1000
      ? explicitBaseGoalMl
      : weightDerived;
  return base + (workoutDone ? 400 : 0);
}

export interface HydrationPaceStatus {
  readonly expectedMl: number;
  readonly deltaMl: number;
  readonly status: "goal_reached" | "on_track" | "behind";
  readonly label: string;
}

/**
 * Evaluates live hydration progress against linear waking window (07:00 – 22:00 VN).
 */
export function computeHydrationPace(
  waterMl: number,
  targetMl: number,
  nowMinVN: number,
): HydrationPaceStatus {
  const safeTarget = Math.max(1000, targetMl);
  if (waterMl >= safeTarget) {
    return {
      expectedMl: safeTarget,
      deltaMl: waterMl - safeTarget,
      status: "goal_reached",
      label: "Đạt mục tiêu",
    };
  }
  const startMin = 7 * 60;
  const endMin = 22 * 60;
  const progress = Math.max(
    0,
    Math.min(1, (nowMinVN - startMin) / (endMin - startMin)),
  );
  const expectedMl = Math.round((safeTarget * progress) / 50) * 50;
  const deltaMl = waterMl - expectedMl;

  if (deltaMl >= -200) {
    return {
      expectedMl,
      deltaMl,
      status: "on_track",
      label: "Đúng nhịp",
    };
  }
  const deficit = Math.round(Math.abs(deltaMl) / 50) * 50;
  return {
    expectedMl,
    deltaMl,
    status: "behind",
    label: `Thiếu ~${deficit} ml`,
  };
}

export interface CaffeineAdvice {
  readonly totalMg: number;
  readonly lateCutoffWarning: boolean;
  readonly highIntakeWarning: boolean;
  readonly message: string | null;
}

export function evaluateCaffeineStatus(
  caffeineMg: number,
  drinkLogs: readonly HydrationLogEntry[] | undefined,
): CaffeineAdvice {
  const logs = drinkLogs ?? [];
  const hasAfter15 = logs.some(
    (entry) =>
      entry.caffeineMg > 0 && parseHmToMinutes(entry.timeHm) >= 15 * 60,
  );
  const highIntake = caffeineMg >= 300;
  let message: string | null = null;
  if (highIntake) {
    message = `${caffeineMg} mg caffeine hôm nay — nên dừng để tránh mất ngủ`;
  } else if (hasAfter15) {
    message = "Uống caffeine sau 15:00 có thể làm trễ giấc ngủ sâu tối nay";
  }
  return {
    totalMg: caffeineMg,
    lateCutoffWarning: hasAfter15,
    highIntakeWarning: highIntake,
    message,
  };
}

/**
 * Computes sleep duration in hours (rounded to 0.25h) from bedtime & wake time `HH:mm`.
 */
export function computeSleepHoursFromHm(
  bedtimeHm: string,
  wakeHm: string,
): number {
  const bedMin = parseHmToMinutes(bedtimeHm);
  const wakeMin = parseHmToMinutes(wakeHm);
  let diff = wakeMin - bedMin;
  if (diff <= 0) diff += 24 * 60;
  // Clamp unreasonable values to [0.5, 16]
  const hours = Math.max(0.5, Math.min(16, diff / 60));
  return Math.round(hours * 10) / 10;
}

export interface TomorrowBedtimeAdvice {
  readonly tomorrowDateKey: string;
  readonly earliestEventTitle: string | null;
  readonly earliestEventHm: string | null;
  readonly targetWakeHm: string;
  readonly optimalBedtime5CyclesHm: string; // 7.5h + 15m fall asleep
  readonly fallbackBedtime4CyclesHm: string; // 6.0h + 15m fall asleep
}

/**
 * Reads tomorrow's earliest university course, tutoring session, or timeBlock
 * to suggest tonight's 90-minute sleep-cycle bedtime.
 */
export function computeTomorrowBedtimeAdvice(input: {
  readonly todayDateKey: string;
  readonly courses: readonly CourseScheduleRecord[];
  readonly tutoringSessions: readonly TutoringSessionRecord[];
  readonly timeBlocks: readonly TimeBlockRecord[];
}): TomorrowBedtimeAdvice {
  const tomorrowDateKey = addDaysToDateKey(input.todayDateKey, 1);
  const tomorrowDow = getDayOfWeekFromDateKey(tomorrowDateKey);

  let earliestMin = Number.POSITIVE_INFINITY;
  let earliestTitle: string | null = null;

  for (const c of input.courses) {
    if (c.deletedAt !== null || c.dayOfWeek !== tomorrowDow) continue;
    const m = parseHmToMinutes(c.startTimeHm);
    if (m > 0 && m < earliestMin) {
      earliestMin = m;
      earliestTitle = `${c.code} · ${c.name}`;
    }
  }

  for (const s of input.tutoringSessions) {
    if (
      s.deletedAt !== null ||
      s.dateKey !== tomorrowDateKey ||
      s.status === "completed"
    ) {
      continue;
    }
    const m = parseHmToMinutes(s.startTimeHm);
    if (m > 0 && m < earliestMin) {
      earliestMin = m;
      earliestTitle = s.topic || "Ca dạy thêm";
    }
  }

  for (const b of input.timeBlocks) {
    if (b.deletedAt !== null) continue;
    const matchesDay =
      b.dateKey === tomorrowDateKey ||
      (b.recurrenceDays?.includes(tomorrowDow) ?? false);
    if (!matchesDay) continue;
    const m = parseHmToMinutes(b.startTimeHm);
    if (m > 0 && m < earliestMin) {
      earliestMin = m;
      earliestTitle = b.title;
    }
  }

  const hasEarlyEvent = Number.isFinite(earliestMin) && earliestMin < 12 * 60;
  const wakeMin = hasEarlyEvent
    ? Math.max(5 * 60, Math.min(7 * 60 + 30, earliestMin - 45))
    : 7 * 60;

  // 5 cycles = 450m + 15m fall asleep; 4 cycles = 360m + 15m fall asleep
  const bed5Min = wakeMin - (450 + 15);
  const bed4Min = wakeMin - (360 + 15);

  return {
    tomorrowDateKey,
    earliestEventTitle: hasEarlyEvent ? earliestTitle : null,
    earliestEventHm: hasEarlyEvent ? formatMinutesToHm(earliestMin) : null,
    targetWakeHm: formatMinutesToHm(wakeMin),
    optimalBedtime5CyclesHm: formatMinutesToHm(bed5Min),
    fallbackBedtime4CyclesHm: formatMinutesToHm(bed4Min),
  };
}

export interface WeeklySleepStats {
  readonly loggedDays: number;
  readonly avgHours: number;
  readonly sleepDebtHours: number;
  readonly topLateReason: SleepLateReason | null;
}

export function computeWeeklySleepStats(
  allVitals: readonly DailyVitalsRecord[],
  todayDateKey: string,
  sleepGoalHours = 7.5,
): WeeklySleepStats {
  const recentKeys = new Set(
    Array.from({ length: 7 }, (_, i) => addDaysToDateKey(todayDateKey, -i)),
  );
  const reasonCount = new Map<SleepLateReason, number>();
  let totalHours = 0;
  let loggedDays = 0;
  let debt = 0;

  for (const v of allVitals) {
    if (v.deletedAt !== null || !recentKeys.has(v.dateKey)) continue;
    if (v.sleepHours > 0) {
      loggedDays += 1;
      totalHours += v.sleepHours;
      if (v.sleepHours < sleepGoalHours) {
        debt += sleepGoalHours - v.sleepHours;
      }
    }
    if (v.sleepLateReason) {
      reasonCount.set(
        v.sleepLateReason,
        (reasonCount.get(v.sleepLateReason) ?? 0) + 1,
      );
    }
  }

  let topLateReason: SleepLateReason | null = null;
  let topCount = 0;
  for (const [reason, count] of reasonCount.entries()) {
    if (count > topCount) {
      topCount = count;
      topLateReason = reason;
    }
  }

  return {
    loggedDays,
    avgHours:
      loggedDays > 0 ? Math.round((totalHours / loggedDays) * 10) / 10 : 0,
    sleepDebtHours: Math.round(debt * 10) / 10,
    topLateReason,
  };
}

export function countWorkoutsLast7Days(
  allVitals: readonly DailyVitalsRecord[],
  todayDateKey: string,
): { readonly daysCount: number; readonly totalMinutes: number } {
  const recentKeys = new Set(
    Array.from({ length: 7 }, (_, i) => addDaysToDateKey(todayDateKey, -i)),
  );
  let daysCount = 0;
  let totalMinutes = 0;
  for (const v of allVitals) {
    if (v.deletedAt !== null || !recentKeys.has(v.dateKey)) continue;
    if (v.workoutDone) {
      daysCount += 1;
      const mins = (v.workoutLogs ?? []).reduce(
        (sum, w) => sum + w.durationMin,
        0,
      );
      totalMinutes += mins > 0 ? mins : 30;
    }
  }
  return { daysCount, totalMinutes };
}
