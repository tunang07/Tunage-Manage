import { useEffect, useState } from "react";
import { Moon, Star } from "lucide-react";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import type { DailyVitalsRecord } from "@/db/tanage-db";
import type {
  SleepFeeling,
  SleepLateReason,
  UnderstandingLevel,
} from "@/types/domain";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  SLEEP_LATE_REASON_LABELS,
  computeSleepHoursFromHm,
} from "@/lib/health-engine";
import type {
  TomorrowBedtimeAdvice,
  WeeklySleepStats,
} from "@/lib/health-engine";

export interface SleepSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly vitals: DailyVitalsRecord;
  readonly sleepGoalHours: number;
  readonly tomorrowAdvice: TomorrowBedtimeAdvice;
  readonly weeklySleepStats: WeeklySleepStats;
  readonly onSaveSleep: (input: {
    readonly sleepHours: number;
    readonly bedtimeHm: string;
    readonly wakeHm: string;
    readonly quality: UnderstandingLevel;
    readonly feeling: SleepFeeling;
    readonly lateReason: SleepLateReason | null;
  }) => void;
}

const FEELING_OPTIONS: ReadonlyArray<{
  readonly id: SleepFeeling;
  readonly label: string;
}> = [
  { id: "refreshed", label: "Sảng khoái" },
  { id: "okay", label: "Bình thường" },
  { id: "tired", label: "Mệt mỏi" },
];

const LATE_REASONS: ReadonlyArray<SleepLateReason | null> = [
  null,
  "deadline",
  "coding",
  "exam",
  "social",
  "insomnia",
];

const QUALITY_STARS: readonly UnderstandingLevel[] = [1, 2, 3, 4, 5];

export function SleepSheet({
  open,
  onOpenChange,
  vitals,
  sleepGoalHours,
  tomorrowAdvice,
  weeklySleepStats,
  onSaveSleep,
}: SleepSheetProps) {
  const [bedtimeHm, setBedtimeHm] = useState(
    vitals.sleepBedtimeHm ?? "23:30",
  );
  const [wakeHm, setWakeHm] = useState(vitals.sleepWakeHm ?? "06:30");
  const [quality, setQuality] = useState<UnderstandingLevel>(
    vitals.sleepQuality ?? 4,
  );
  const [feeling, setFeeling] = useState<SleepFeeling>(
    vitals.sleepFeeling ?? "okay",
  );
  const [lateReason, setLateReason] = useState<SleepLateReason | null>(
    vitals.sleepLateReason ?? null,
  );

  useEffect(() => {
    if (!open) return;
    setBedtimeHm(vitals.sleepBedtimeHm ?? "23:30");
    setWakeHm(vitals.sleepWakeHm ?? "06:30");
    setQuality(vitals.sleepQuality ?? 4);
    setFeeling(vitals.sleepFeeling ?? "okay");
    setLateReason(vitals.sleepLateReason ?? null);
  }, [open, vitals]);

  const computedHours = computeSleepHoursFromHm(bedtimeHm, wakeHm);

  const handleSubmit = () => {
    haptics.success();
    onSaveSleep({
      sleepHours: computedHours,
      bedtimeHm,
      wakeHm,
      quality,
      feeling,
      lateReason,
    });
    onOpenChange(false);
  };

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Giấc ngủ & Chu kỳ 90 phút"
    >
      <div className="space-y-4 pb-2">
        {/* Tomorrow-class-aware Bedtime Recommendation */}
        <div className="rounded-2xl border border-border-glass bg-surface-subtle/60 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-text-muted">
              {tomorrowAdvice.earliestEventTitle
                ? `Sáng mai ${tomorrowAdvice.earliestEventHm} · ${tomorrowAdvice.earliestEventTitle}`
                : `Gợi ý tối nay (dậy ${tomorrowAdvice.targetWakeHm})`}
            </span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-surface-solid px-3 py-2">
              <p className="text-[11px] text-text-muted">Đủ 5 chu kỳ (7.5h)</p>
              <p className="tanage-tabular text-[16px] font-extrabold text-primary dark:text-accent-lime">
                {tomorrowAdvice.optimalBedtime5CyclesHm}
              </p>
            </div>
            <div className="rounded-xl bg-surface-solid px-3 py-2">
              <p className="text-[11px] text-text-muted">Tối thiểu 4 chu kỳ (6h)</p>
              <p className="tanage-tabular text-[16px] font-extrabold text-text-main">
                {tomorrowAdvice.fallbackBedtime4CyclesHm}
              </p>
            </div>
          </div>
        </div>

        {/* Bedtime & Wake Pickers */}
        <div className="grid grid-cols-2 gap-2.5">
          <label className="space-y-1">
            <span className="text-[12px] font-semibold text-text-muted">
              Giờ đi ngủ
            </span>
            <input
              type="time"
              value={bedtimeHm}
              onChange={(e) => setBedtimeHm(e.target.value)}
              className="tanage-tabular w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] font-bold text-text-main focus:border-accent-lime focus:outline-none"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[12px] font-semibold text-text-muted">
              Giờ thức dậy
            </span>
            <input
              type="time"
              value={wakeHm}
              onChange={(e) => setWakeHm(e.target.value)}
              className="tanage-tabular w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] font-bold text-text-main focus:border-accent-lime focus:outline-none"
            />
          </label>
        </div>

        {/* Computed Duration + Weekly Sleep Debt */}
        <div className="flex items-center justify-between rounded-xl bg-surface-subtle/50 px-3.5 py-2.5">
          <div>
            <p className="text-[11px] text-text-muted">Tổng giấc ngủ</p>
            <p className="tanage-tabular text-[17px] font-extrabold text-text-main">
              {computedHours.toFixed(1)} giờ{" "}
              <span className="text-[12px] font-medium text-text-muted">
                / {sleepGoalHours}h
              </span>
            </p>
          </div>
          {weeklySleepStats.loggedDays > 0 && (
            <div className="text-right">
              <p className="text-[11px] text-text-muted">Nợ ngủ 7 ngày</p>
              <p
                className={cn(
                  "tanage-tabular text-[14px] font-bold",
                  weeklySleepStats.sleepDebtHours >= 4
                    ? "text-alert-coral"
                    : "text-text-main",
                )}
              >
                {weeklySleepStats.sleepDebtHours > 0
                  ? `-${weeklySleepStats.sleepDebtHours.toFixed(1)}h`
                  : "Không nợ"}
              </p>
            </div>
          )}
        </div>

        {/* Sleep Quality (1-5 stars) */}
        <div className="space-y-1.5">
          <p className="text-[12px] font-semibold text-text-muted">
            Chất lượng giấc ngủ
          </p>
          <div className="flex items-center gap-2">
            {QUALITY_STARS.map((star) => (
              <button
                key={star}
                type="button"
                aria-label={`${star} sao`}
                onClick={() => {
                  haptics.tick();
                  setQuality(star);
                }}
                className={cn(
                  "tanage-chrome flex h-10 flex-1 items-center justify-center rounded-xl border active:scale-95",
                  star <= quality
                    ? "border-highlight-gold/50 bg-highlight-gold/15 text-highlight-gold"
                    : "border-border-glass bg-surface-subtle/50 text-text-muted",
                )}
              >
                <Star
                  className={cn("h-4 w-4", star <= quality && "fill-current")}
                />
              </button>
            ))}
          </div>
        </div>

        {/* Morning Feeling */}
        <div className="space-y-1.5">
          <p className="text-[12px] font-semibold text-text-muted">
            Cảm giác khi dậy
          </p>
          <div className="grid grid-cols-3 gap-2">
            {FEELING_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setFeeling(opt.id);
                }}
                className={cn(
                  "tanage-chrome min-h-[40px] rounded-xl border text-[12.5px] font-bold active:scale-95",
                  feeling === opt.id
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle/50 text-text-main",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Late Reason */}
        <div className="space-y-1.5">
          <p className="text-[12px] font-semibold text-text-muted">
            Lý do ngủ muộn (nếu có)
          </p>
          <div className="flex flex-wrap gap-1.5">
            {LATE_REASONS.map((reason) => (
              <button
                key={reason ?? "on-time"}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setLateReason(reason);
                }}
                className={cn(
                  "tanage-chrome min-h-[34px] rounded-full border px-3 text-[12px] font-semibold active:scale-95",
                  lateReason === reason
                    ? "border-primary bg-primary text-primary-foreground dark:border-accent-lime dark:bg-accent-lime dark:text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle/50 text-text-muted",
                )}
              >
                {reason === null ? "Đúng giờ" : SLEEP_LATE_REASON_LABELS[reason]}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          onClick={handleSubmit}
          className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14px] font-extrabold text-accent-lime-foreground active:scale-98"
        >
          <Moon className="h-4 w-4" />
          <span>Lưu giấc ngủ ({computedHours.toFixed(1)}h)</span>
        </button>
      </div>
    </MobileBottomSheet>
  );
}
