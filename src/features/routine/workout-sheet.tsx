import { useState } from "react";
import { Dumbbell, Trash2 } from "lucide-react";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import type { DailyVitalsRecord } from "@/db/tanage-db";
import type { WorkoutActivityType, WorkoutIntensity } from "@/types/domain";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  WORKOUT_ACTIVITY_LABELS,
  WORKOUT_ACTIVITY_OPTIONS,
  WORKOUT_INTENSITY_LABELS,
} from "@/lib/health-engine";

export interface WorkoutSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly vitals: DailyVitalsRecord;
  readonly weekWorkoutDays: number;
  readonly workoutGoalDays: number;
  readonly onLogWorkout: (input: {
    readonly activityType: WorkoutActivityType;
    readonly durationMin: number;
    readonly intensity: WorkoutIntensity;
    readonly note?: string;
  }) => void;
  readonly onRemoveWorkout: (entryId: string) => void;
}

function formatEpochToHmVN(ms: number): string {
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  return `${String(vn.getUTCHours()).padStart(2, "0")}:${String(vn.getUTCMinutes()).padStart(2, "0")}`;
}

const DURATION_PRESETS = [20, 30, 45, 60, 90] as const;
const INTENSITIES: readonly WorkoutIntensity[] = [
  "light",
  "moderate",
  "intense",
];

export function WorkoutSheet({
  open,
  onOpenChange,
  vitals,
  weekWorkoutDays,
  workoutGoalDays,
  onLogWorkout,
  onRemoveWorkout,
}: WorkoutSheetProps) {
  const [activity, setActivity] = useState<WorkoutActivityType>("gym");
  const [durationMin, setDurationMin] = useState<number>(45);
  const [intensity, setIntensity] = useState<WorkoutIntensity>("moderate");
  const [note, setNote] = useState("");

  const logs = vitals.workoutLogs ?? [];

  const handleSubmit = () => {
    haptics.success();
    onLogWorkout({
      activityType: activity,
      durationMin,
      intensity,
      note: note.trim() || undefined,
    });
    setNote("");
    onOpenChange(false);
  };

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Vận động thể chất"
    >
      <div className="space-y-4 pb-2">
        {/* Weekly Cadence */}
        <div className="flex items-center justify-between rounded-2xl border border-border-glass bg-surface-subtle/60 px-3.5 py-2.5">
          <div>
            <p className="text-[11px] text-text-muted">7 ngày gần nhất</p>
            <p className="tanage-tabular text-[15px] font-extrabold text-text-main">
              {weekWorkoutDays} / {workoutGoalDays} buổi
            </p>
          </div>
          <span className="rounded-full bg-surface-solid px-2.5 py-1 text-[11px] font-semibold text-text-muted">
            Tự cộng +400 ml nước
          </span>
        </div>

        {/* Activity Selector */}
        <div className="space-y-1.5">
          <p className="text-[12px] font-semibold text-text-muted">Bộ môn</p>
          <div className="flex flex-wrap gap-1.5">
            {WORKOUT_ACTIVITY_OPTIONS.map((opt) => (
              <button
                key={opt.kind}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setActivity(opt.kind);
                  setDurationMin(opt.defaultMinutes);
                }}
                className={cn(
                  "tanage-chrome min-h-[38px] rounded-xl border px-3 text-[12.5px] font-bold active:scale-95",
                  activity === opt.kind
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle/50 text-text-main",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Duration */}
        <div className="space-y-1.5">
          <p className="text-[12px] font-semibold text-text-muted">
            Thời lượng (phút)
          </p>
          <div className="grid grid-cols-5 gap-1.5">
            {DURATION_PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setDurationMin(m);
                }}
                className={cn(
                  "tanage-chrome tanage-tabular min-h-[40px] rounded-xl border text-[13px] font-bold active:scale-95",
                  durationMin === m
                    ? "border-primary bg-primary text-primary-foreground dark:border-accent-lime dark:bg-accent-lime dark:text-accent-lime-foreground"
                    : "border-border-glass bg-surface-subtle/50 text-text-main",
                )}
              >
                {m}p
              </button>
            ))}
          </div>
        </div>

        {/* Intensity */}
        <div className="space-y-1.5">
          <p className="text-[12px] font-semibold text-text-muted">Cường độ</p>
          <div className="grid grid-cols-3 gap-2">
            {INTENSITIES.map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setIntensity(lvl);
                }}
                className={cn(
                  "tanage-chrome min-h-[40px] rounded-xl border text-[12.5px] font-bold active:scale-95",
                  intensity === lvl
                    ? "border-accent-lime bg-accent-lime/20 text-text-main"
                    : "border-border-glass bg-surface-subtle/50 text-text-muted",
                )}
              >
                {WORKOUT_INTENSITY_LABELS[lvl]}
              </button>
            ))}
          </div>
        </div>

        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Ghi chú buổi tập (tùy chọn)..."
          className="w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
        />

        <button
          type="button"
          onClick={handleSubmit}
          className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14px] font-extrabold text-accent-lime-foreground active:scale-98"
        >
          <Dumbbell className="h-4 w-4" />
          <span>
            Ghi {WORKOUT_ACTIVITY_LABELS[activity]} · {durationMin} phút
          </span>
        </button>

        {/* Today's Workouts */}
        {logs.length > 0 && (
          <div className="space-y-1.5 border-t border-border-glass pt-3">
            <p className="text-[12px] font-semibold text-text-muted">
              Đã tập hôm nay ({logs.length})
            </p>
            <div className="space-y-1.5">
              {logs.map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border-glass/70 bg-surface-subtle/40 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="tanage-tabular text-[12.5px] font-semibold text-text-main">
                      {formatEpochToHmVN(entry.loggedAt)} ·{" "}
                      {WORKOUT_ACTIVITY_LABELS[entry.activityType]} (
                      {entry.durationMin}p)
                    </p>
                    <p className="text-[11px] text-text-muted">
                      {WORKOUT_INTENSITY_LABELS[entry.intensity]}
                      {entry.note ? ` · ${entry.note}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="Xóa buổi tập"
                    onClick={() => {
                      haptics.tick();
                      onRemoveWorkout(entry.id);
                    }}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted hover:text-alert-coral"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </MobileBottomSheet>
  );
}
