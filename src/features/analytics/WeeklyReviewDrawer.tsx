import { useCallback, useEffect, useId, useMemo, useState } from "react";
import NumberFlow from "@number-flow/react";
import { AnimatePresence, m } from "motion/react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Droplets,
  Dumbbell,
  Lock,
  Moon,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import type { EChartsCoreOption } from "echarts/core";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import type { DailySnapshotRecord, WeeklyReportRecord } from "@/db/tanage-db";
import { EChartsCanvas } from "@/features/analytics/EChartsCanvas";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { computeDaySnapshot } from "@/lib/analytics-engine";
import { cn } from "@/lib/cn";
import {
  formatDateKeyShortVN,
  getDayOfWeekFromDateKey,
  getMondayWeekDateKeys,
  getTodayDateKeyVN,
} from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import { SLEEP_LATE_REASON_LABELS } from "@/lib/health-engine";
import { useTheme } from "@/pwa/theme";
import { useAcademicsOverviewQuery } from "@/queries/use-academics-queries";
import {
  useAllDailyVitalsQuery,
  useDailySnapshotsQuery,
  useMarkWeeklyReportReviewedMutation,
  useRoutineOverviewQuery,
  useWeeklyReportsQuery,
} from "@/queries/use-routine-queries";
import { useTutoringOverviewQuery } from "@/queries/use-tutoring-queries";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";

export interface WeeklyReviewDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

type ReviewTab = "today" | "week";

const WEEKDAY_SHORT = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"] as const;

const PILLAR_META = [
  { key: "schedule", label: "Lịch trình", color: "#84cc16" },
  { key: "focus", label: "Tập trung", color: "#38bdf8" },
  { key: "sleep", label: "Giấc ngủ", color: "#818cf8" },
  { key: "water", label: "Nước uống", color: "#0ea5e9" },
  { key: "workout", label: "Vận động", color: "#10b981" },
] as const;

function ConcentricTodayRings({
  pillars,
  score,
}: {
  readonly pillars: DailySnapshotRecord["pillars"];
  readonly score: number;
}) {
  const rings = [
    { val: pillars.schedule, r: 74, color: "#84cc16" },
    { val: pillars.focus, r: 62, color: "#38bdf8" },
    { val: pillars.sleep, r: 50, color: "#818cf8" },
    { val: pillars.water, r: 38, color: "#0ea5e9" },
  ];

  return (
    <div className="relative mx-auto flex h-[176px] w-[176px] items-center justify-center">
      <svg
        width="176"
        height="176"
        viewBox="0 0 176 176"
        className="-rotate-90"
        aria-hidden="true"
      >
        {rings.map((ring) => {
          const c = 2 * Math.PI * ring.r;
          const pct = Math.max(0, Math.min(100, ring.val));
          const dashOffset = c * (1 - pct / 100);
          return (
            <g key={ring.r}>
              <circle
                cx="88"
                cy="88"
                r={ring.r}
                fill="none"
                stroke="currentColor"
                strokeOpacity={0.1}
                strokeWidth="8.5"
              />
              <circle
                cx="88"
                cy="88"
                r={ring.r}
                fill="none"
                stroke={ring.color}
                strokeWidth="8.5"
                strokeLinecap="round"
                strokeDasharray={c}
                strokeDashoffset={dashOffset}
                style={{ transition: "stroke-dashoffset 500ms ease" }}
              />
            </g>
          );
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="tanage-tabular text-[32px] leading-none font-extrabold text-text-main">
          <NumberFlow value={score} />
        </span>
        <span className="mt-1 text-[11px] font-semibold text-text-muted">
          / 100 điểm
        </span>
      </div>
    </div>
  );
}

export function WeeklyReviewDrawer({
  open,
  onOpenChange,
}: WeeklyReviewDrawerProps) {
  const overlayId = useId();
  const { registerOverlay, unregisterOverlay } = useShellPortal();
  const { resolvedTheme } = useTheme();
  const today = getTodayDateKeyVN();
  const todayDow = getDayOfWeekFromDateKey(today);

  const routineQuery = useRoutineOverviewQuery(today);
  const allVitalsQuery = useAllDailyVitalsQuery(open);
  const dailySnapshotsQuery = useDailySnapshotsQuery(open);
  const weeklyReportsQuery = useWeeklyReportsQuery(open);
  const academicsQuery = useAcademicsOverviewQuery();
  const tutoringQuery = useTutoringOverviewQuery();
  const markReviewedMutation = useMarkWeeklyReportReviewedMutation();

  const weightKg = useDeviceSettingsStore((s) => s.weightKg);
  const heightCm = useDeviceSettingsStore((s) => s.heightCm);
  const waterGoalMl = useDeviceSettingsStore((s) => s.waterGoalMl);
  const sleepGoalHours = useDeviceSettingsStore((s) => s.sleepGoalHours);
  const workoutGoalDays = useDeviceSettingsStore((s) => s.workoutGoalDays);

  const weeklyReports = useMemo(
    () =>
      [...(weeklyReportsQuery.data ?? [])].sort((a, b) =>
        b.weekKey.localeCompare(a.weekKey),
      ),
    [weeklyReportsQuery.data],
  );
  const dailySnapshots = dailySnapshotsQuery.data ?? [];

  const hasUnreviewedReport = weeklyReports.some((r) => r.status === "ready");
  const [activeTab, setActiveTab] = useState<ReviewTab>(() =>
    hasUnreviewedReport ? "week" : "today",
  );
  const [selectedWeekIndex, setSelectedWeekIndex] = useState(0);
  const [sealedArchiveOpen, setSealedArchiveOpen] = useState(false);

  useEffect(() => {
    if (open) {
      registerOverlay(overlayId);
      setActiveTab(hasUnreviewedReport ? "week" : "today");
      setSelectedWeekIndex(0);
      setSealedArchiveOpen(false);
      return () => {
        unregisterOverlay(overlayId);
      };
    }
    unregisterOverlay(overlayId);
    return undefined;
  }, [hasUnreviewedReport, open, overlayId, registerOverlay, unregisterOverlay]);

  const handleClose = useCallback(() => {
    haptics.tick();
    onOpenChange(false);
  }, [onOpenChange]);

  useOverlayBackBridge(open, handleClose);

  const activeReport: WeeklyReportRecord | null =
    weeklyReports[selectedWeekIndex] ?? null;

  // Mark unsealed Monday report as reviewed once opened
  useEffect(() => {
    if (!open || activeTab !== "week" || !activeReport) return;
    if (activeReport.status === "ready") {
      markReviewedMutation.mutate(activeReport.weekKey);
    }
  }, [activeReport, activeTab, markReviewedMutation, open]);

  // Live Today Snapshot (computed on the fly, never mixed with sealed past days)
  const todaySnapshot = useMemo(
    () =>
      computeDaySnapshot(
        today,
        {
          timeBlocks: routineQuery.data?.allTimeBlocks ?? [],
          vitals: allVitalsQuery.data ?? [],
          courses: academicsQuery.data?.courses ?? [],
          tutoringSessions: tutoringQuery.data?.tutoringSessions ?? [],
        },
        { weightKg, heightCm, waterGoalMl, sleepGoalHours, workoutGoalDays },
        { status: "live" },
      ),
    [
      academicsQuery.data?.courses,
      allVitalsQuery.data,
      heightCm,
      routineQuery.data?.allTimeBlocks,
      sleepGoalHours,
      today,
      tutoringQuery.data?.tutoringSessions,
      waterGoalMl,
      weightKg,
      workoutGoalDays,
    ],
  );

  // Current week Mon–Sun sealed status dots
  const currentWeekDates = useMemo(() => getMondayWeekDateKeys(today), [today]);
  const snapshotByDate = useMemo(
    () => new Map(dailySnapshots.map((s) => [s.dateKey, s])),
    [dailySnapshots],
  );
  const sealedDaysThisWeek = useMemo(
    () =>
      currentWeekDates
        .filter((dk) => dk < today)
        .map((dk) => snapshotByDate.get(dk))
        .filter((s): s is DailySnapshotRecord => s !== undefined),
    [currentWeekDates, snapshotByDate, today],
  );

  const isDark = resolvedTheme === "dark";
  const textColor = isDark ? "#E2E8F0" : "#1E293B";
  const mutedColor = isDark ? "#94A3B8" : "#64748B";
  const gridLineColor = isDark
    ? "rgba(148, 163, 184, 0.16)"
    : "rgba(15, 23, 42, 0.10)";

  // ECharts 1: 5-Pillar Weekly Radar (This Week vs Previous Week)
  const radarOption = useMemo<EChartsCoreOption>(() => {
    if (!activeReport) return {};
    const currentVals = [
      activeReport.pillars.schedule,
      activeReport.pillars.focus,
      activeReport.pillars.sleep,
      activeReport.pillars.water,
      activeReport.pillars.workout,
    ];
    const seriesData: Array<Record<string, unknown>> = [
      {
        value: currentVals,
        name: "Tuần này",
        symbol: "circle",
        symbolSize: 5,
        lineStyle: { color: "#84cc16", width: 2.2 },
        itemStyle: { color: "#84cc16" },
        areaStyle: { color: "rgba(132, 204, 22, 0.24)" },
      },
    ];
    if (activeReport.previousPillars) {
      seriesData.push({
        value: [
          activeReport.previousPillars.schedule,
          activeReport.previousPillars.focus,
          activeReport.previousPillars.sleep,
          activeReport.previousPillars.water,
          activeReport.previousPillars.workout,
        ],
        name: "Tuần trước",
        symbol: "none",
        lineStyle: { color: mutedColor, width: 1.5, type: "dashed" },
        itemStyle: { color: mutedColor },
        areaStyle: { color: "rgba(148, 163, 184, 0.08)" },
      });
    }

    return {
      tooltip: {
        trigger: "item",
        backgroundColor: isDark ? "#0F172A" : "#FFFFFF",
        borderColor: gridLineColor,
        textStyle: { color: textColor, fontSize: 12 },
      },
      legend: {
        bottom: 0,
        icon: "circle",
        itemWidth: 8,
        itemHeight: 8,
        textStyle: { color: mutedColor, fontSize: 11 },
      },
      radar: {
        radius: "66%",
        center: ["50%", "46%"],
        splitNumber: 4,
        axisName: { color: textColor, fontSize: 11, fontWeight: 600 },
        splitLine: { lineStyle: { color: gridLineColor } },
        splitArea: { show: false },
        axisLine: { lineStyle: { color: gridLineColor } },
        indicator: [
          { name: "Lịch trình", max: 100 },
          { name: "Tập trung", max: 100 },
          { name: "Giấc ngủ", max: 100 },
          { name: "Nước uống", max: 100 },
          { name: "Vận động", max: 100 },
        ],
      },
      series: [{ type: "radar", data: seriesData }],
    };
  }, [activeReport, gridLineColor, isDark, mutedColor, textColor]);

  // ECharts 2: 7-Day Combo Chart (Focus Minutes Bars + Sleep Hours Line)
  const comboOption = useMemo<EChartsCoreOption>(() => {
    if (!activeReport) return {};
    const reportWeekDates = getMondayWeekDateKeys(activeReport.startDateKey);
    const dailyFocusMinutes = reportWeekDates.map(
      (dk) => snapshotByDate.get(dk)?.focusMinutes ?? 0,
    );
    const dailySleepHours = reportWeekDates.map(
      (dk) => snapshotByDate.get(dk)?.sleepHours ?? 0,
    );
    return {
      tooltip: {
        trigger: "axis",
        backgroundColor: isDark ? "#0F172A" : "#FFFFFF",
        borderColor: gridLineColor,
        textStyle: { color: textColor, fontSize: 12 },
      },
      legend: {
        bottom: 0,
        icon: "roundRect",
        itemWidth: 10,
        itemHeight: 6,
        textStyle: { color: mutedColor, fontSize: 11 },
      },
      grid: { top: 18, left: 32, right: 30, bottom: 34 },
      xAxis: {
        type: "category",
        data: [...WEEKDAY_SHORT],
        axisLine: { lineStyle: { color: gridLineColor } },
        axisLabel: { color: mutedColor, fontSize: 11, fontWeight: 600 },
      },
      yAxis: [
        {
          type: "value",
          name: "Phút",
          nameTextStyle: { color: mutedColor, fontSize: 10 },
          splitLine: { lineStyle: { color: gridLineColor } },
          axisLabel: { color: mutedColor, fontSize: 10 },
        },
        {
          type: "value",
          name: "Giờ ngủ",
          min: 0,
          max: 10,
          nameTextStyle: { color: mutedColor, fontSize: 10 },
          splitLine: { show: false },
          axisLabel: { color: mutedColor, fontSize: 10 },
        },
      ],
      series: [
        {
          name: "Tập trung (p)",
          type: "bar",
          barWidth: 14,
          itemStyle: {
            color: "#84cc16",
            borderRadius: [5, 5, 0, 0],
          },
          data: dailyFocusMinutes,
        },
        {
          name: "Giấc ngủ (h)",
          type: "line",
          yAxisIndex: 1,
          smooth: true,
          symbol: "circle",
          symbolSize: 6,
          lineStyle: { color: "#818cf8", width: 2.4 },
          itemStyle: { color: "#818cf8" },
          data: dailySleepHours,
        },
      ],
    };
  }, [activeReport, gridLineColor, isDark, mutedColor, snapshotByDate, textColor]);

  const activeWeekRangeLabel = activeReport
    ? `${formatDateKeyShortVN(activeReport.startDateKey)} – ${formatDateKeyShortVN(activeReport.endDateKey)}`
    : "";

  const scoreDelta =
    activeReport && typeof activeReport.previousWeekScore === "number"
      ? activeReport.overallScore - activeReport.previousWeekScore
      : null;

  return (
    <AnimatePresence>
      {open && (
        <m.div
          key="weekly-review-drawer"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-70 flex justify-center bg-black/50"
        >
          <m.div
            initial={{ y: 24, opacity: 0.96 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 24, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            role="dialog"
            aria-modal="true"
            aria-label="Tổng kết & Nhịp tuần"
            className="tanage-ambient-canvas flex h-[100dvh] w-full max-w-[430px] flex-col overflow-hidden text-text-main shadow-2xl"
          >
            <div className="tanage-safe-top tanage-glass-chrome shrink-0" />

            {/* Sticky Top Bar */}
            <header className="tanage-glass-chrome tanage-chrome flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border-glass px-4">
              <h2 className="text-[17px] font-extrabold tracking-tight text-text-main">
                Tổng kết
              </h2>
              <button
                type="button"
                onClick={handleClose}
                className="tanage-chrome inline-flex min-h-[38px] items-center rounded-xl px-2 text-[14px] font-bold text-primary dark:text-accent-lime active:scale-96"
              >
                Xong
              </button>
            </header>

            {/* Mode Switcher: Hôm nay | Tổng kết tuần */}
            <div className="shrink-0 px-4 pt-3">
              <div className="grid grid-cols-2 rounded-2xl bg-surface-subtle p-1">
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setActiveTab("today");
                  }}
                  className={cn(
                    "tanage-chrome min-h-[38px] rounded-xl text-[13px] font-bold transition-colors",
                    activeTab === "today"
                      ? "bg-surface-solid text-text-main shadow-sm"
                      : "text-text-muted",
                  )}
                >
                  Hôm nay
                </button>
                <button
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setActiveTab("week");
                  }}
                  className={cn(
                    "tanage-chrome relative flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl text-[13px] font-bold transition-colors",
                    activeTab === "week"
                      ? "bg-surface-solid text-text-main shadow-sm"
                      : "text-text-muted",
                  )}
                >
                  <span>Tổng kết tuần</span>
                  {hasUnreviewedReport && (
                    <span className="h-2 w-2 rounded-full bg-accent-lime" />
                  )}
                </button>
              </div>
            </div>

            {/* Scrollable Body */}
            <div className="tanage-scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
              {activeTab === "today" ? (
                <div className="space-y-4 pb-6">
                  {/* Today Live Rings Card */}
                  <section className="tanage-glass-card tanage-tint-teal rounded-[24px] p-5">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-bold text-text-main">
                        Nhịp hôm nay · {formatDateKeyShortVN(today)}
                      </span>
                      <span className="rounded-full bg-accent-lime/20 px-2.5 py-0.5 text-[11px] font-bold text-primary dark:text-accent-lime">
                        Đang ghi nhận
                      </span>
                    </div>

                    <ConcentricTodayRings
                      pillars={todaySnapshot.pillars}
                      score={todaySnapshot.overallScore}
                    />

                    {/* 5-Pillar Horizontal Bars */}
                    <div className="mt-4 space-y-2.5">
                      {PILLAR_META.map((p) => {
                        const val = todaySnapshot.pillars[p.key];
                        return (
                          <div key={p.key} className="space-y-1">
                            <div className="flex items-center justify-between text-[12px]">
                              <span className="font-semibold text-text-main">
                                {p.label}
                              </span>
                              <span className="tanage-tabular font-mono font-bold text-text-muted">
                                {val}%
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                              <div
                                className="h-full rounded-full transition-[width] duration-300"
                                style={{
                                  width: `${val}%`,
                                  backgroundColor: p.color,
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  {/* 7-Day Sealed Status Strip (T2..CN) */}
                  <section className="tanage-glass-card tanage-tint-indigo rounded-[24px] p-4">
                    <div className="flex items-center justify-between">
                      <p className="text-[13px] font-bold text-text-main">
                        Tiến độ tuần này
                      </p>
                      <span className="text-[11.5px] font-medium text-text-muted">
                        Mở tổng kết vào Thứ 2
                      </span>
                    </div>

                    <div className="mt-3 grid grid-cols-7 gap-1.5 text-center">
                      {currentWeekDates.map((dk, idx) => {
                        const isPast = dk < today;
                        const isToday = dk === today;
                        const sealed = snapshotByDate.has(dk);
                        return (
                          <div
                            key={dk}
                            className="flex flex-col items-center gap-1.5"
                          >
                            <span
                              className={cn(
                                "text-[11px] font-bold",
                                isToday
                                  ? "text-primary dark:text-accent-lime"
                                  : "text-text-muted",
                              )}
                            >
                              {WEEKDAY_SHORT[idx]}
                            </span>
                            <div
                              className={cn(
                                "flex h-9 w-9 items-center justify-center rounded-xl border",
                                isToday
                                  ? "border-accent-lime bg-accent-lime/20 text-primary dark:text-accent-lime"
                                  : isPast && sealed
                                    ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-500"
                                    : "border-border-glass bg-surface-subtle/50 text-text-muted/40",
                              )}
                            >
                              {isPast && sealed ? (
                                <Check className="h-4 w-4" />
                              ) : isToday ? (
                                <span className="h-2 w-2 rounded-full bg-accent-lime" />
                              ) : (
                                <Lock className="h-3.5 w-3.5" />
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Optional tucked-away sealed history toggle */}
                    {sealedDaysThisWeek.length > 0 && (
                      <div className="mt-3 border-t border-border-glass/60 pt-2.5">
                        <button
                          type="button"
                          onClick={() => {
                            haptics.tick();
                            setSealedArchiveOpen((v) => !v);
                          }}
                          className="flex min-h-[34px] w-full items-center justify-between text-[12px] font-semibold text-text-muted"
                        >
                          <span>
                            Ngày đã tự chốt ({sealedDaysThisWeek.length})
                          </span>
                          <ChevronDown
                            className={cn(
                              "h-4 w-4 transition-transform",
                              sealedArchiveOpen && "rotate-180",
                            )}
                          />
                        </button>

                        {sealedArchiveOpen && (
                          <div className="mt-2 space-y-1.5">
                            {sealedDaysThisWeek.map((snap) => (
                              <div
                                key={snap.dateKey}
                                className="flex items-center justify-between rounded-xl bg-surface-subtle/60 px-3 py-2 text-[12px]"
                              >
                                <span className="font-semibold text-text-main">
                                  {WEEKDAY_SHORT[getDayOfWeekFromDateKey(snap.dateKey) - 1]}{" "}
                                  · {formatDateKeyShortVN(snap.dateKey)}
                                </span>
                                <span className="tanage-tabular font-mono font-bold text-text-muted">
                                  {snap.overallScore}đ · {snap.focusMinutes}p ·{" "}
                                  {snap.sleepHours > 0
                                    ? `${snap.sleepHours}h`
                                    : "—"}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                </div>
              ) : !activeReport ? (
                /* Empty state before first completed Monday cycle */
                <div className="space-y-4 pb-6">
                  <section className="rounded-[24px] border border-border-glass bg-surface-solid p-6 text-center">
                    <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-subtle text-text-muted">
                      <Lock className="h-5 w-5" />
                    </div>
                    <h3 className="mt-3 text-[16px] font-extrabold text-text-main">
                      Chưa đến kỳ mở tổng kết tuần
                    </h3>
                    <p className="mt-1.5 text-[13px] leading-relaxed text-text-muted">
                      Dữ liệu từng ngày từ T2 đến CN được tự động chốt mỗi nửa
                      đêm. Sang Thứ 2 tuần tới, báo cáo tổng kết và biểu đồ 5
                      trụ cột sẽ tự động mở tại đây.
                    </p>
                    <p className="tanage-tabular mt-3 text-[12px] font-bold text-primary dark:text-accent-lime">
                      Đã ghi nhận {Math.min(7, todayDow)}/7 ngày của tuần này
                    </p>
                  </section>
                </div>
              ) : (
                /* Unsealed Weekly Review Report (Apache ECharts) */
                <div className="space-y-4 pb-6">
                  {/* Week Switcher */}
                  {weeklyReports.length > 1 && (
                    <div className="flex items-center justify-between rounded-2xl border border-border-glass bg-surface-solid px-2 py-1.5">
                      <button
                        type="button"
                        disabled={selectedWeekIndex >= weeklyReports.length - 1}
                        onClick={() => {
                          haptics.tick();
                          setSelectedWeekIndex((i) =>
                            Math.min(weeklyReports.length - 1, i + 1),
                          );
                        }}
                        aria-label="Tuần trước đó"
                        className="flex h-9 w-9 items-center justify-center rounded-xl text-text-main disabled:opacity-30"
                      >
                        <ChevronLeft className="h-4.5 w-4.5" />
                      </button>
                      <span className="tanage-tabular text-[13px] font-extrabold text-text-main">
                        Tuần {activeWeekRangeLabel}
                      </span>
                      <button
                        type="button"
                        disabled={selectedWeekIndex <= 0}
                        onClick={() => {
                          haptics.tick();
                          setSelectedWeekIndex((i) => Math.max(0, i - 1));
                        }}
                        aria-label="Tuần mới hơn"
                        className="flex h-9 w-9 items-center justify-center rounded-xl text-text-main disabled:opacity-30"
                      >
                        <ChevronRight className="h-4.5 w-4.5" />
                      </button>
                    </div>
                  )}

                  {/* Hero Discipline & Balance Score */}
                  <section className="tanage-glass-card tanage-tint-emerald rounded-[24px] p-5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-[12px] font-semibold text-text-muted">
                          Điểm Kỷ luật & Cân bằng
                        </p>
                        <p className="tanage-tabular text-[12px] text-text-muted">
                          Tuần {activeWeekRangeLabel}
                        </p>
                      </div>
                      {scoreDelta !== null && (
                        <span
                          className={cn(
                            "tanage-tabular inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-extrabold",
                            scoreDelta >= 0
                              ? "bg-accent-lime/20 text-primary dark:text-accent-lime"
                              : "bg-alert-coral/15 text-alert-coral",
                          )}
                        >
                          {scoreDelta >= 0 ? (
                            <TrendingUp className="h-3.5 w-3.5" />
                          ) : (
                            <TrendingDown className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {scoreDelta >= 0 ? `+${scoreDelta}` : scoreDelta}
                          </span>
                        </span>
                      )}
                    </div>

                    <div className="mt-2 flex items-baseline gap-1.5">
                      <span className="tanage-tabular text-[42px] leading-none font-extrabold text-text-main">
                        <NumberFlow value={activeReport.overallScore} />
                      </span>
                      <span className="text-[14px] font-semibold text-text-muted">
                        / 100
                      </span>
                    </div>

                    {/* ECharts 5-Pillar Radar */}
                    <div className="mt-2">
                      <EChartsCanvas option={radarOption} height={225} />
                    </div>
                  </section>

                  {/* 7-Day Trend Combo Chart */}
                  <section className="tanage-glass-card tanage-tint-indigo rounded-[24px] p-4">
                    <h3 className="mb-1 text-[13.5px] font-extrabold text-text-main">
                      Tập trung & Giấc ngủ (T2 – CN)
                    </h3>
                    <EChartsCanvas option={comboOption} height={215} />
                  </section>

                  {/* 4 Key Weekly Metrics */}
                  <section className="grid grid-cols-2 gap-2.5">
                    <div className="tanage-glass-card tanage-tint-amber rounded-2xl p-3.5">
                      <p className="flex items-center gap-1.5 text-[11.5px] font-semibold text-text-muted">
                        <Clock3 className="h-3.5 w-3.5 text-amber-400" />
                        <span>Tổng tập trung</span>
                      </p>
                      <p className="tanage-tabular mt-1.5 text-[20px] font-extrabold text-text-main">
                        {(activeReport.totalFocusMinutes / 60).toFixed(1)}h
                      </p>
                      <p className="tanage-tabular text-[11px] text-text-muted">
                        Hoàn thành lịch {activeReport.scheduleCompletionPct}%
                      </p>
                    </div>

                    <div className="tanage-glass-card tanage-tint-indigo rounded-2xl p-3.5">
                      <p className="flex items-center gap-1.5 text-[11.5px] font-semibold text-text-muted">
                        <Moon className="h-3.5 w-3.5 text-indigo-400" />
                        <span>Giấc ngủ TB</span>
                      </p>
                      <p className="tanage-tabular mt-1.5 text-[20px] font-extrabold text-text-main">
                        {activeReport.avgSleepHours > 0
                          ? `${activeReport.avgSleepHours.toFixed(1)}h`
                          : "—"}
                      </p>
                      <p className="tanage-tabular truncate text-[11px] text-text-muted">
                        {activeReport.sleepDebtHours > 0
                          ? `Nợ ngủ ${activeReport.sleepDebtHours.toFixed(1)}h`
                          : "Đủ giấc"}
                        {activeReport.topLateReason
                          ? ` · ${SLEEP_LATE_REASON_LABELS[activeReport.topLateReason]}`
                          : ""}
                      </p>
                    </div>

                    <div className="tanage-glass-card tanage-tint-sky rounded-2xl p-3.5">
                      <p className="flex items-center gap-1.5 text-[11.5px] font-semibold text-text-muted">
                        <Droplets className="h-3.5 w-3.5 text-sky-500" />
                        <span>Nước uống TB</span>
                      </p>
                      <p className="tanage-tabular mt-1.5 text-[20px] font-extrabold text-text-main">
                        {activeReport.avgWaterMl} ml
                      </p>
                      <p className="tanage-tabular text-[11px] text-text-muted">
                        {activeReport.sealedDaysCount}/7 ngày ghi nhận
                      </p>
                    </div>

                    <div className="tanage-glass-card tanage-tint-emerald rounded-2xl p-3.5">
                      <p className="flex items-center gap-1.5 text-[11.5px] font-semibold text-text-muted">
                        <Dumbbell className="h-3.5 w-3.5 text-emerald-500" />
                        <span>Vận động</span>
                      </p>
                      <p className="tanage-tabular mt-1.5 text-[20px] font-extrabold text-text-main">
                        {activeReport.workoutDays}/{workoutGoalDays} buổi
                      </p>
                      <p className="tanage-tabular text-[11px] text-text-muted">
                        Tổng {activeReport.workoutTotalMinutes} phút
                      </p>
                    </div>
                  </section>

                  {/* Subject Focus Breakdown */}
                  {activeReport.focusByContext.length > 0 && (
                    <section className="space-y-2.5 rounded-[24px] border border-border-glass bg-surface-solid p-4">
                      <h3 className="text-[13.5px] font-extrabold text-text-main">
                        Phân bổ tập trung theo môn
                      </h3>
                      <div className="space-y-2">
                        {activeReport.focusByContext.map((item) => {
                          const maxMin =
                            activeReport.focusByContext[0]?.minutes || 1;
                          const pct = Math.max(
                            6,
                            Math.round((item.minutes / maxMin) * 100),
                          );
                          return (
                            <div key={item.label} className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-[12.5px]">
                                <span className="truncate font-semibold text-text-main">
                                  {item.label}
                                </span>
                                <span className="tanage-tabular shrink-0 font-mono text-[12px] font-bold text-text-muted">
                                  {item.minutes}p
                                </span>
                              </div>
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                                <div
                                  className="h-full rounded-full bg-accent-lime"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </div>

            <div className="tanage-safe-bottom shrink-0 bg-canvas" />
          </m.div>
        </m.div>
      )}
    </AnimatePresence>
  );
}
