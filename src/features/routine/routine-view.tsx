import { useEffect, useMemo, useState } from "react";
import NumberFlow from "@number-flow/react";
import {
  ArrowRight,
  CalendarClock,
  Coffee,
  Droplets,
  Dumbbell,
  Moon,
  Plus,
  RotateCcw,
} from "lucide-react";
import { toast } from "sonner";
import { ShimmerSkeleton } from "@/components/ui/shimmer-skeleton";
import { createDefaultDailyVitalsRecord } from "@/db/seed";
import { APP_META_KEYS, db } from "@/db/tanage-db";
import { HydrationSheet } from "@/features/routine/hydration-sheet";
import { RoutinePomodoroCard } from "@/features/routine/pomodoro-card";
import { SleepSheet } from "@/features/routine/sleep-sheet";
import { WorkoutSheet } from "@/features/routine/workout-sheet";
import { cn } from "@/lib/cn";
import {
  addDaysToDateKey,
  getCurrentTimeMinutesVN,
  getDayOfWeekFromDateKey,
  getIsoWeekKeyFromDateKey,
  getMondayWeekDateKeys,
  getTodayDateKeyVN,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  WORKOUT_ACTIVITY_LABELS,
  computeDynamicWaterTargetMl,
  computeHydrationPace,
  computeTomorrowBedtimeAdvice,
  computeWeeklySleepStats,
  countWorkoutsLast7Days,
  evaluateCaffeineStatus,
} from "@/lib/health-engine";
import { useAcademicsOverviewQuery } from "@/queries/use-academics-queries";
import {
  useAllDailyVitalsQuery,
  useLogHydrationMutation,
  useLogSleepMutation,
  useLogWorkoutMutation,
  useRemoveHydrationLogMutation,
  useRemoveWorkoutLogMutation,
  useRolloverTasksMutation,
  useRoutineOverviewQuery,
} from "@/queries/use-routine-queries";
import { useTutoringOverviewQuery } from "@/queries/use-tutoring-queries";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { useUIShellStore } from "@/stores/ui-shell-store";
import type { QuickCaptureMode } from "@/types/domain";

export interface RoutineViewProps {
  readonly onOpenQuickCapture?: (mode: QuickCaptureMode) => void;
  readonly onOpenScheduleTab?: () => void;
}

export function RoutineView({
  onOpenScheduleTab,
}: RoutineViewProps) {
  const today = getTodayDateKeyVN();
  const todayDow = getDayOfWeekFromDateKey(today);
  const currentWeekKey = getIsoWeekKeyFromDateKey(today);

  const routineQuery = useRoutineOverviewQuery(today);
  const allVitalsQuery = useAllDailyVitalsQuery();
  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();

  const weightKg = useDeviceSettingsStore((s) => s.weightKg);
  const heightCm = useDeviceSettingsStore((s) => s.heightCm);
  const sleepGoalHours = useDeviceSettingsStore((s) => s.sleepGoalHours);
  const workoutGoalDays = useDeviceSettingsStore((s) => s.workoutGoalDays);

  const pendingDeepLink = useUIShellStore((s) => s.pendingDeepLink);
  const clearDeepLink = useUIShellStore((s) => s.clearDeepLink);

  const logDrinkMutation = useLogHydrationMutation();
  const removeDrinkMutation = useRemoveHydrationLogMutation();
  const logSleepMutation = useLogSleepMutation();
  const logWorkoutMutation = useLogWorkoutMutation();
  const removeWorkoutMutation = useRemoveWorkoutLogMutation();
  const rolloverMutation = useRolloverTasksMutation();

  const [hydrationOpen, setHydrationOpen] = useState(false);
  const [sleepOpen, setSleepOpen] = useState(false);
  const [workoutOpen, setWorkoutOpen] = useState(false);
  const [rolloverDismissedWeek, setRolloverDismissedWeek] = useState<
    string | null
  >(null);

  useEffect(() => {
    void db.appMeta
      .get(APP_META_KEYS.WEEKLY_ROLLOVER_DISMISSED_WEEK)
      .then((row) => {
        if (typeof row?.value === "string") {
          setRolloverDismissedWeek(row.value);
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!pendingDeepLink || pendingDeepLink.tab !== "routine") return;
    clearDeepLink(pendingDeepLink.nonce);
  }, [clearDeepLink, pendingDeepLink]);

  const vitals =
    routineQuery.data?.vitals ?? createDefaultDailyVitalsRecord(today);
  const allVitals = allVitalsQuery.data ?? [];
  const allTimeBlocks = routineQuery.data?.allTimeBlocks ?? [];
  const todayBlocks = routineQuery.data?.timeBlocks ?? [];
  const courses = academicsQuery.data?.courses ?? [];
  const deadlines = academicsQuery.data?.deadlines ?? [];
  const tutoringClasses = tutoringQuery.data?.tutoringClasses ?? [];
  const tutoringSessions = tutoringQuery.data?.tutoringSessions ?? [];

  const pendingDeadlines = useMemo(
    () => deadlines.filter((d) => d.status !== "completed"),
    [deadlines],
  );

  // Dynamic water goal (Height + Weight Mosteller BSA, workout +200ml capped <= 2000ml)
  const effectiveWaterTargetMl = computeDynamicWaterTargetMl(
    weightKg,
    vitals.workoutDone,
    { heightCm },
  );
  const remainingWaterMl = Math.max(0, effectiveWaterTargetMl - vitals.waterMl);
  const waterPct = Math.min(
    100,
    Math.round((vitals.waterMl / Math.max(1000, effectiveWaterTargetMl)) * 100),
  );
  const nowMinVN = getCurrentTimeMinutesVN();
  const hydrationPace = computeHydrationPace(
    vitals.waterMl,
    effectiveWaterTargetMl,
    nowMinVN,
  );
  const caffeineStatus = evaluateCaffeineStatus(
    vitals.caffeineMg ?? 0,
    vitals.drinkLogs,
  );

  // Sleep advisor & weekly debt
  const tomorrowAdvice = useMemo(
    () =>
      computeTomorrowBedtimeAdvice({
        todayDateKey: today,
        courses,
        tutoringSessions,
        timeBlocks: allTimeBlocks,
      }),
    [allTimeBlocks, courses, today, tutoringSessions],
  );
  const weeklySleepStats = useMemo(
    () => computeWeeklySleepStats(allVitals, today, sleepGoalHours),
    [allVitals, sleepGoalHours, today],
  );

  // Weekly workout count
  const weeklyWorkoutStats = useMemo(
    () => countWorkoutsLast7Days(allVitals, today),
    [allVitals, today],
  );
  const todayWorkouts = vitals.workoutLogs ?? [];
  const todayWorkoutMin = todayWorkouts.reduce(
    (sum, w) => sum + w.durationMin,
    0,
  );

  // Unfinished non-recurring personal blocks from last week (shown on Monday/Tuesday)
  const unfinishedLastWeekBlocks = useMemo(() => {
    if (todayDow > 2 || rolloverDismissedWeek === currentWeekKey) return [];
    const lastWeekKeys = new Set(
      getMondayWeekDateKeys(addDaysToDateKey(today, -7)),
    );
    return allTimeBlocks.filter(
      (b) =>
        b.deletedAt === null &&
        !b.completed &&
        lastWeekKeys.has(b.dateKey) &&
        (!b.recurrenceDays || b.recurrenceDays.length === 0) &&
        !b.recurringTemplateId,
    );
  }, [allTimeBlocks, currentWeekKey, rolloverDismissedWeek, today, todayDow]);

  // Next 3 upcoming items today from unified schedule
  const nextUpItems = useMemo(() => {
    const list: Array<{
      readonly id: string;
      readonly timeHm: string;
      readonly title: string;
      readonly tag: string;
    }> = [];

    for (const c of courses) {
      if (c.dayOfWeek === todayDow) {
        list.push({
          id: `nu-c-${c.id}`,
          timeHm: c.startTimeHm,
          title: `${c.code} · ${c.name}`,
          tag: c.room ? `P.${c.room}` : "Học vụ",
        });
      }
    }
    const clsMap = new Map(tutoringClasses.map((c) => [c.id, c]));
    for (const s of tutoringSessions) {
      if (s.dateKey === today && s.status !== "completed") {
        const cls = clsMap.get(s.classId);
        list.push({
          id: `nu-s-${s.id}`,
          timeHm: s.startTimeHm,
          title: cls ? `Dạy ${cls.studentName}` : s.topic,
          tag: s.mode,
        });
      }
    }
    for (const b of todayBlocks) {
      if (!b.completed) {
        list.push({
          id: `nu-b-${b.id}`,
          timeHm: b.startTimeHm,
          title: b.title,
          tag: "Lịch trình",
        });
      }
    }

    return list
      .filter((item) => parseHmToMinutes(item.timeHm) >= nowMinVN - 60)
      .sort(
        (a, b) => parseHmToMinutes(a.timeHm) - parseHmToMinutes(b.timeHm),
      )
      .slice(0, 3);
  }, [courses, nowMinVN, today, todayBlocks, todayDow, tutoringClasses, tutoringSessions]);

  const handleQuickWater = (volumeMl: number) => {
    haptics.success();
    logDrinkMutation.mutate({
      dateKey: today,
      drinkType: "water",
      volumeMl,
    });
  };

  const handleDismissRollover = async () => {
    haptics.tick();
    setRolloverDismissedWeek(currentWeekKey);
    await db.appMeta
      .put({
        key: APP_META_KEYS.WEEKLY_ROLLOVER_DISMISSED_WEEK,
        value: currentWeekKey,
      })
      .catch(() => undefined);
  };

  const handleRolloverToToday = () => {
    if (unfinishedLastWeekBlocks.length === 0) return;
    haptics.success();
    rolloverMutation.mutate(
      {
        blockIds: unfinishedLastWeekBlocks.map((b) => b.id),
        targetDateKey: today,
      },
      {
        onSuccess: async (movedCount) => {
          toast.success(`Đã chuyển ${movedCount} việc sang hôm nay`);
          setRolloverDismissedWeek(currentWeekKey);
          await db.appMeta
            .put({
              key: APP_META_KEYS.WEEKLY_ROLLOVER_DISMISSED_WEEK,
              value: currentWeekKey,
            })
            .catch(() => undefined);
        },
      },
    );
  };

  if (routineQuery.isPending) {
    return (
      <div className="space-y-3.5 pb-6">
        <ShimmerSkeleton className="h-28 w-full rounded-[24px]" />
        <ShimmerSkeleton className="h-44 w-full rounded-[24px]" />
        <ShimmerSkeleton className="h-36 w-full rounded-[24px]" />
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-6">
      {/* Monday Unfinished Task Rollover Prompt */}
      {unfinishedLastWeekBlocks.length > 0 && (
        <section className="tanage-glass-card tanage-tint-amber rounded-[22px] p-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-[14px] font-extrabold text-text-main">
                Tuần trước còn {unfinishedLastWeekBlocks.length} việc chưa xong
              </p>
              <p className="mt-0.5 line-clamp-1 text-[12px] text-text-muted">
                {unfinishedLastWeekBlocks
                  .slice(0, 2)
                  .map((b) => b.title)
                  .join(" · ")}
              </p>
            </div>
            <RotateCcw className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={handleRolloverToToday}
              disabled={rolloverMutation.isPending}
              className="tanage-chrome min-h-[40px] rounded-xl bg-accent-lime text-[12.5px] font-extrabold text-accent-lime-foreground active:scale-96"
            >
              Chuyển sang hôm nay
            </button>
            <button
              type="button"
              onClick={() => void handleDismissRollover()}
              className="tanage-chrome min-h-[40px] rounded-xl border border-border-glass bg-surface-subtle text-[12.5px] font-semibold text-text-muted active:scale-96"
            >
              Bỏ qua
            </button>
          </div>
        </section>
      )}

      {/* 1. Upcoming Today */}
      <section className="tanage-glass-card tanage-tint-teal rounded-[24px] p-4">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[14px] font-extrabold text-text-main">
            <CalendarClock className="h-4 w-4 text-primary dark:text-accent-lime" />
            <span>Sắp tới hôm nay</span>
          </h2>
          {onOpenScheduleTab && (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                onOpenScheduleTab();
              }}
              className="tanage-chrome inline-flex min-h-[32px] items-center gap-1 rounded-full px-2 text-[12px] font-semibold text-primary dark:text-accent-lime"
            >
              <span>Lịch trình</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {nextUpItems.length === 0 ? (
          <p className="text-[13px] text-text-muted">
            Không còn lịch cố định nào trong phần còn lại của hôm nay.
          </p>
        ) : (
          <div className="space-y-2">
            {nextUpItems.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-3 rounded-2xl bg-surface-subtle/70 px-3 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="tanage-tabular shrink-0 font-mono text-[13px] font-extrabold text-primary dark:text-accent-lime">
                    {item.timeHm}
                  </span>
                  <span className="truncate text-[13.5px] font-semibold text-text-main">
                    {item.title}
                  </span>
                </div>
                <span className="shrink-0 rounded-full bg-surface-solid px-2 py-0.5 text-[11px] font-semibold text-text-muted">
                  {item.tag}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. Health & Biological Rhythm */}
      <section className="tanage-glass-card space-y-3.5 rounded-[24px] p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-extrabold text-text-main">
            Sức khỏe & Nhịp sinh học
          </h2>
          {vitals.streakDays > 0 && (
            <span className="tanage-tabular rounded-full bg-surface-subtle px-2.5 py-0.5 text-[11px] font-bold text-text-muted">
              Chuỗi {vitals.streakDays} ngày
            </span>
          )}
        </div>

        {/* Hydration Card */}
        <div className="tanage-tint-sky space-y-2.5 rounded-2xl border p-3.5">
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setHydrationOpen(true);
            }}
            className="flex w-full items-start justify-between gap-2 text-left"
          >
            <div>
              <p className="flex items-center gap-1.5 text-[13px] font-bold text-text-main">
                <Droplets className="h-4 w-4 text-sky-500" />
                <span>Nước uống</span>
              </p>
              <div className="tanage-tabular mt-1 flex items-baseline gap-1">
                <span className="text-[22px] leading-none font-extrabold text-sky-600 dark:text-sky-400">
                  <NumberFlow value={vitals.waterMl} />
                </span>
                <span className="text-[12.5px] font-medium text-text-muted">
                  / {effectiveWaterTargetMl} ml
                </span>
              </div>
              <p className="tanage-tabular mt-1 text-[11.5px] font-semibold text-sky-600 dark:text-sky-300">
                {remainingWaterMl > 0
                  ? `Còn lại ${remainingWaterMl} ml (07:00 – 22:00)`
                  : "Đã uống đủ mục tiêu hôm nay"}
              </p>
            </div>

            <div className="flex flex-col items-end gap-1">
              <span
                className={cn(
                  "rounded-full px-2.5 py-0.5 text-[11px] font-bold",
                  hydrationPace.status === "goal_reached"
                    ? "bg-accent-lime/20 text-primary dark:text-accent-lime"
                    : hydrationPace.status === "on_track"
                      ? "bg-sky-500/15 text-sky-600 dark:text-sky-300"
                      : hydrationPace.status === "resting"
                        ? "bg-surface-solid text-text-muted"
                        : "bg-highlight-gold/20 text-highlight-gold",
                )}
              >
                {hydrationPace.label}
              </span>
              {caffeineStatus.totalMg > 0 && (
                <span className="tanage-tabular inline-flex items-center gap-1 text-[11px] font-semibold text-text-muted">
                  <Coffee className="h-3 w-3 text-highlight-gold" />
                  <span>{caffeineStatus.totalMg} mg</span>
                </span>
              )}
            </div>
          </button>

          <div className="h-2 w-full overflow-hidden rounded-full bg-surface-solid">
            <div
              className="h-full rounded-full bg-sky-500 transition-[width] duration-300"
              style={{ width: `${waterPct}%` }}
            />
          </div>

          <div className="grid grid-cols-4 gap-1.5">
            <button
              type="button"
              onClick={() => handleQuickWater(150)}
              className="tanage-chrome tanage-tabular flex min-h-[40px] items-center justify-center rounded-xl border border-sky-500/25 bg-surface-solid text-[12px] font-bold text-sky-600 dark:text-sky-400 active:scale-95"
            >
              +150 ml
            </button>
            <button
              type="button"
              onClick={() => handleQuickWater(250)}
              className="tanage-chrome tanage-tabular flex min-h-[40px] items-center justify-center rounded-xl border border-sky-500/25 bg-surface-solid text-[12px] font-bold text-sky-600 dark:text-sky-400 active:scale-95"
            >
              +250 ml
            </button>
            <button
              type="button"
              onClick={() => handleQuickWater(500)}
              className="tanage-chrome tanage-tabular flex min-h-[40px] items-center justify-center rounded-xl border border-sky-500/25 bg-surface-solid text-[12px] font-bold text-sky-600 dark:text-sky-400 active:scale-95"
            >
              +500 ml
            </button>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                setHydrationOpen(true);
              }}
              className="tanage-chrome flex min-h-[40px] items-center justify-center gap-1 rounded-xl border border-sky-500/35 bg-sky-500/10 text-[12px] font-bold text-sky-600 dark:text-sky-300 active:scale-95"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Khác</span>
            </button>
          </div>
        </div>

        {/* Sleep & Workout 2-Column Progressive Disclosure Cards */}
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setSleepOpen(true);
            }}
            className="tanage-chrome tanage-tint-indigo flex flex-col justify-between rounded-2xl border p-3.5 text-left active:scale-97"
          >
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[12.5px] font-bold text-text-main">
                <Moon className="h-4 w-4 text-indigo-400" />
                <span>Giấc ngủ</span>
              </span>
            </div>
            <div className="mt-2.5">
              <p className="tanage-tabular text-[22px] leading-none font-extrabold text-text-main">
                {vitals.sleepHours > 0 ? `${vitals.sleepHours.toFixed(1)}h` : "—"}
              </p>
              <p className="tanage-tabular mt-1.5 text-[11px] font-medium text-text-muted">
                {vitals.sleepBedtimeHm && vitals.sleepWakeHm
                  ? `${vitals.sleepBedtimeHm} – ${vitals.sleepWakeHm}`
                  : `Ngủ tối nay: ${tomorrowAdvice.optimalBedtime5CyclesHm}`}
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              haptics.tick();
              setWorkoutOpen(true);
            }}
            className="tanage-chrome tanage-tint-emerald flex flex-col justify-between rounded-2xl border p-3.5 text-left active:scale-97"
          >
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-[12.5px] font-bold text-text-main">
                <Dumbbell className="h-4 w-4 text-emerald-500" />
                <span>Vận động</span>
              </span>
            </div>
            <div className="mt-2.5">
              <p className="tanage-tabular text-[19px] leading-tight font-extrabold text-text-main">
                {todayWorkouts.length > 0
                  ? `${WORKOUT_ACTIVITY_LABELS[todayWorkouts[0]!.activityType]}`
                  : vitals.workoutDone
                    ? "Đã tập"
                    : "Chưa tập"}
              </p>
              <p className="tanage-tabular mt-1 text-[11px] font-medium text-text-muted">
                {todayWorkoutMin > 0
                  ? `${todayWorkoutMin} phút · ${weeklyWorkoutStats.daysCount}/${workoutGoalDays} buổi/tuần`
                  : `Tuần này: ${weeklyWorkoutStats.daysCount}/${workoutGoalDays} buổi`}
              </p>
            </div>
          </button>
        </div>

        {/* Contextual Pomodoro Focus Card */}
        <RoutinePomodoroCard
          focusMinutes={vitals.focusMinutes}
          focusSessions={vitals.focusSessions ?? []}
          courses={courses}
          pendingDeadlines={pendingDeadlines}
          todayBlocks={todayBlocks}
        />
      </section>

      {/* Progressive Disclosure Sheets */}
      <HydrationSheet
        open={hydrationOpen}
        onOpenChange={setHydrationOpen}
        vitals={vitals}
        targetMl={effectiveWaterTargetMl}
        workoutBonusApplied={vitals.workoutDone}
        onLogDrink={(input) =>
          logDrinkMutation.mutate({
            dateKey: today,
            drinkType: input.drinkType,
            volumeMl: input.volumeMl,
          })
        }
        onRemoveLog={(logId) =>
          removeDrinkMutation.mutate({ dateKey: today, logId })
        }
      />

      <SleepSheet
        open={sleepOpen}
        onOpenChange={setSleepOpen}
        vitals={vitals}
        sleepGoalHours={sleepGoalHours}
        tomorrowAdvice={tomorrowAdvice}
        weeklySleepStats={weeklySleepStats}
        onSaveSleep={(input) => {
          logSleepMutation.mutate({
            dateKey: today,
            ...input,
          });
          toast.success(`Đã lưu giấc ngủ ${input.sleepHours.toFixed(1)}h`);
        }}
      />

      <WorkoutSheet
        open={workoutOpen}
        onOpenChange={setWorkoutOpen}
        vitals={vitals}
        weekWorkoutDays={weeklyWorkoutStats.daysCount}
        workoutGoalDays={workoutGoalDays}
        onLogWorkout={(input) => {
          logWorkoutMutation.mutate({
            dateKey: today,
            ...input,
          });
          toast.success(
            `Đã ghi ${WORKOUT_ACTIVITY_LABELS[input.activityType]} (${input.durationMin}p)`,
          );
        }}
        onRemoveWorkout={(workoutId) =>
          removeWorkoutMutation.mutate({ dateKey: today, workoutId })
        }
      />
    </div>
  );
}
