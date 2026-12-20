import { memo, useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  Pause,
  Play,
  RotateCcw,
  Timer,
} from "lucide-react";
import { toast } from "sonner";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  TimeBlockRecord,
} from "@/db/tanage-db";
import type { FocusContextKind, FocusSessionEntry } from "@/types/domain";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { usePomodoroStore } from "@/stores/pomodoro-store";

export interface PomodoroCardProps {
  readonly focusMinutes: number;
  readonly focusSessions: readonly FocusSessionEntry[];
  readonly courses: readonly CourseScheduleRecord[];
  readonly pendingDeadlines: readonly AcademicDeadlineRecord[];
  readonly todayBlocks: readonly TimeBlockRecord[];
}

interface ContextOption {
  readonly kind: FocusContextKind;
  readonly id: string | null;
  readonly label: string;
  readonly group: string;
}

const PRESET_MINUTES = [25, 50, 90] as const;

export const RoutinePomodoroCard = memo(function RoutinePomodoroCard({
  focusMinutes,
  focusSessions,
  courses,
  pendingDeadlines,
  todayBlocks,
}: PomodoroCardProps) {
  const pomoStatus = usePomodoroStore((s) => s.status);
  const focusLabel = usePomodoroStore((s) => s.focusLabel);
  const focusContextKind = usePomodoroStore((s) => s.focusContextKind);
  const focusContextId = usePomodoroStore((s) => s.focusContextId);
  const setFocusContext = usePomodoroStore((s) => s.setFocusContext);
  const startPomo = usePomodoroStore((s) => s.startSession);
  const pausePomo = usePomodoroStore((s) => s.pauseSession);
  const resumePomo = usePomodoroStore((s) => s.resumeSession);
  const resetPomo = usePomodoroStore((s) => s.resetSession);
  const completePomoEarly = usePomodoroStore((s) => s.completeSessionEarly);
  const getRemainingSec = usePomodoroStore((s) => s.getRemainingSec);

  const [selectedPreset, setSelectedPreset] = useState<number>(25);
  const [contextPickerOpen, setContextPickerOpen] = useState(false);
  const [pomoRemainingSec, setPomoRemainingSec] = useState<number>(() =>
    pomoStatus === "idle" ? selectedPreset * 60 : getRemainingSec(),
  );

  useEffect(() => {
    if (pomoStatus === "idle") {
      setPomoRemainingSec(selectedPreset * 60);
      return undefined;
    }
    const tick = () => {
      const next = getRemainingSec();
      setPomoRemainingSec((prev) => (prev === next ? prev : next));
    };
    tick();
    if (pomoStatus !== "running") return undefined;
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [getRemainingSec, pomoStatus, selectedPreset]);

  const contextOptions = useMemo<readonly ContextOption[]>(() => {
    const opts: ContextOption[] = [
      { kind: "free", id: null, label: "Tự học", group: "Chung" },
    ];
    for (const d of pendingDeadlines.slice(0, 6)) {
      opts.push({
        kind: "deadline",
        id: d.id,
        label: d.title,
        group: "Deadline sắp tới",
      });
    }
    for (const b of todayBlocks.filter((x) => !x.completed).slice(0, 6)) {
      opts.push({
        kind: "timeBlock",
        id: b.id,
        label: b.title,
        group: "Lịch hôm nay",
      });
    }
    const seenCourse = new Set<string>();
    for (const c of courses) {
      if (seenCourse.has(c.code)) continue;
      seenCourse.add(c.code);
      opts.push({
        kind: "course",
        id: c.id,
        label: `${c.code} · ${c.name}`,
        group: "Môn học UET",
      });
    }
    return opts;
  }, [courses, pendingDeadlines, todayBlocks]);

  const pomoMin = Math.floor(pomoRemainingSec / 60);
  const pomoSec = pomoRemainingSec % 60;

  return (
    <>
      <div className="tanage-tint-amber space-y-3 rounded-2xl border p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1.5 text-[13px] font-bold text-text-main">
              <Timer className="h-4 w-4 shrink-0 text-amber-500 dark:text-amber-300" />
              <span>Tập trung</span>
            </p>
            <p className="tanage-tabular mt-0.5 text-[12px] text-text-muted">
              Hôm nay:{" "}
              <strong className="text-text-main">{focusMinutes}</strong> phút
              {focusSessions.length > 0 ? ` · ${focusSessions.length} phiên` : ""}
            </p>
          </div>
          <span className="tanage-tabular rounded-xl border border-amber-400/25 bg-amber-500/12 px-3 py-1 font-mono text-[20px] font-extrabold text-amber-700 dark:text-amber-300">
            {String(pomoMin).padStart(2, "0")}:
            {String(pomoSec).padStart(2, "0")}
          </span>
        </div>

        {/* Context Selector Pill */}
        <button
          type="button"
          disabled={pomoStatus !== "idle"}
          onClick={() => {
            haptics.tick();
            setContextPickerOpen(true);
          }}
          className="tanage-chrome flex min-h-[38px] w-full items-center justify-between gap-2 rounded-xl border border-border-glass bg-surface-solid px-3 text-left text-[12.5px] font-semibold text-text-main disabled:opacity-75"
        >
          <span className="truncate">Mục tiêu: {focusLabel || "Tự học"}</span>
          <ChevronDown className="h-4 w-4 shrink-0 text-text-muted" />
        </button>

        {pomoStatus === "idle" ? (
          <div className="space-y-2">
            <div className="grid grid-cols-3 gap-1.5">
              {PRESET_MINUTES.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => {
                    haptics.tick();
                    setSelectedPreset(mins);
                  }}
                  className={cn(
                    "tanage-chrome tanage-tabular min-h-[36px] rounded-xl border text-[12.5px] font-bold active:scale-95",
                    selectedPreset === mins
                      ? "border-primary bg-primary/12 text-primary dark:border-accent-lime dark:bg-accent-lime/15 dark:text-accent-lime"
                      : "border-border-glass bg-surface-solid text-text-muted",
                  )}
                >
                  {mins} phút
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => {
                haptics.success();
                startPomo(selectedPreset, focusLabel || "Tự học", {
                  contextKind: focusContextKind,
                  contextId: focusContextId,
                  contextLabel: focusLabel || "Tự học",
                });
              }}
              className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl bg-accent-lime text-[13.5px] font-extrabold text-accent-lime-foreground active:scale-98"
            >
              <Play className="h-4 w-4 fill-current" />
              <span>Bắt đầu {selectedPreset} phút</span>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                if (pomoStatus === "running") pausePomo();
                else resumePomo();
              }}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1 rounded-xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground active:scale-95"
            >
              {pomoStatus === "running" ? (
                <>
                  <Pause className="h-4 w-4" />
                  <span>Dừng</span>
                </>
              ) : (
                <>
                  <Play className="h-4 w-4 fill-current" />
                  <span>Tiếp</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                haptics.success();
                void completePomoEarly().then((res) => {
                  toast.success(
                    res.minutesCredited > 0
                      ? `Đã cộng +${res.minutesCredited} phút (${focusLabel})`
                      : "Đã chốt phiên tập trung",
                  );
                });
              }}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1 rounded-xl bg-primary text-[13px] font-bold text-primary-foreground active:scale-95"
            >
              <Check className="h-4 w-4" />
              <span>Xong</span>
            </button>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                resetPomo();
              }}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1 rounded-xl border border-border-glass bg-surface-solid text-[13px] font-semibold text-text-muted active:scale-95"
            >
              <RotateCcw className="h-4 w-4" />
              <span>Hủy</span>
            </button>
          </div>
        )}
      </div>

      {/* Focus Context Picker Sheet */}
      <MobileBottomSheet
        open={contextPickerOpen}
        onOpenChange={setContextPickerOpen}
        title="Chọn môn hoặc công việc"
      >
        <div className="max-h-[60vh] space-y-1.5 overflow-y-auto pb-2">
          {contextOptions.map((opt) => {
            const active =
              opt.kind === focusContextKind &&
              (opt.id ?? null) === (focusContextId ?? null) &&
              opt.label === focusLabel;
            return (
              <button
                key={`${opt.kind}:${opt.id ?? opt.label}`}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setFocusContext({
                    contextKind: opt.kind,
                    contextId: opt.id,
                    contextLabel: opt.label,
                  });
                  setContextPickerOpen(false);
                }}
                className={cn(
                  "tanage-chrome flex min-h-[46px] w-full items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-left active:scale-98",
                  active
                    ? "border-accent-lime bg-accent-lime/15 text-text-main"
                    : "border-border-glass bg-surface-subtle/50 text-text-main",
                )}
              >
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-bold">{opt.label}</p>
                  <p className="text-[11px] text-text-muted">{opt.group}</p>
                </div>
                {active && (
                  <Check className="h-4 w-4 shrink-0 text-primary dark:text-accent-lime" />
                )}
              </button>
            );
          })}
        </div>
      </MobileBottomSheet>
    </>
  );
});
