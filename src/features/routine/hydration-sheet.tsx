import { useState } from "react";
import { Coffee, Droplets, Trash2 } from "lucide-react";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import type { DailyVitalsRecord } from "@/db/tanage-db";
import type { HydrationDrinkType } from "@/types/domain";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  DRINK_PRESETS,
  DRINK_PRESET_MAP,
  computeDrinkHydrationAndCaffeine,
  evaluateCaffeineStatus,
} from "@/lib/health-engine";

export interface HydrationSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly vitals: DailyVitalsRecord;
  readonly targetMl: number;
  readonly workoutBonusApplied: boolean;
  readonly onLogDrink: (input: {
    readonly drinkType: HydrationDrinkType;
    readonly volumeMl: number;
  }) => void;
  readonly onRemoveLog: (entryId: string) => void;
}

const VOLUME_PRESETS = [150, 250, 350, 500] as const;

export function HydrationSheet({
  open,
  onOpenChange,
  vitals,
  targetMl,
  workoutBonusApplied,
  onLogDrink,
  onRemoveLog,
}: HydrationSheetProps) {
  const [selectedKind, setSelectedKind] = useState<HydrationDrinkType>("water");
  const [volumeMl, setVolumeMl] = useState<number>(250);

  const preview = computeDrinkHydrationAndCaffeine(selectedKind, volumeMl);
  const caffeineStatus = evaluateCaffeineStatus(
    vitals.caffeineMg ?? 0,
    vitals.drinkLogs,
  );
  const logs = vitals.drinkLogs ?? [];
  const remainingMl = Math.max(0, targetMl - vitals.waterMl);
  const nextRemainingMl = Math.max(0, remainingMl - preview.effectiveMl);

  const handleSelectKind = (kind: HydrationDrinkType) => {
    haptics.tick();
    setSelectedKind(kind);
    const preset = DRINK_PRESET_MAP[kind];
    if (preset) {
      setVolumeMl(preset.defaultVolumeMl);
    }
  };

  const handleSubmit = () => {
    haptics.success();
    onLogDrink({
      drinkType: selectedKind,
      volumeMl,
    });
    onOpenChange(false);
  };

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Nước uống & Caffeine"
    >
      <div className="space-y-4 pb-2">
        {/* Compact Today Summary */}
        <div className="tanage-tint-sky flex items-center justify-between rounded-2xl border px-3.5 py-2.5">
          <div>
            <p className="tanage-tabular text-[16px] font-extrabold text-sky-600 dark:text-sky-400">
              {vitals.waterMl} / {targetMl} ml
            </p>
            <p className="tanage-tabular text-[11.5px] font-semibold text-sky-600 dark:text-sky-300">
              {remainingMl > 0
                ? `Còn lại ${remainingMl} ml · sau khi chọn còn ${nextRemainingMl} ml`
                : "Đã hoàn thành mục tiêu hôm nay"}
            </p>
            {workoutBonusApplied && (
              <p className="text-[11px] text-text-muted">
                Đã cộng +200 ml vận động (giữ trần tối đa 2000 ml)
              </p>
            )}
          </div>
          <div className="text-right">
            <p className="tanage-tabular flex items-center justify-end gap-1 text-[13px] font-bold text-text-main">
              <Coffee className="h-3.5 w-3.5 text-highlight-gold" />
              <span>{caffeineStatus.totalMg} mg</span>
            </p>
            <p className="text-[11px] text-text-muted">Caffeine</p>
          </div>
        </div>

        {caffeineStatus.message && (
          <p className="rounded-xl border border-highlight-gold/40 bg-highlight-gold/10 px-3 py-2 text-[12px] font-medium text-text-main">
            {caffeineStatus.message}
          </p>
        )}

        {/* Drink Type Selector */}
        <div className="space-y-2">
          <p className="text-[12px] font-semibold text-text-muted">
            Loại đồ uống
          </p>
          <div className="grid grid-cols-3 gap-2">
            {DRINK_PRESETS.map((preset) => {
              const active = selectedKind === preset.kind;
              return (
                <button
                  key={preset.kind}
                  type="button"
                  onClick={() => handleSelectKind(preset.kind)}
                  className={cn(
                    "tanage-chrome flex min-h-[50px] flex-col items-center justify-center rounded-xl border px-2 py-1.5 text-center active:scale-95",
                    active
                      ? "border-accent-lime bg-accent-lime/15 text-text-main"
                      : "border-border-glass bg-surface-subtle/50 text-text-muted",
                  )}
                >
                  <span className="text-[12.5px] font-bold">{preset.label}</span>
                  <span className="tanage-tabular text-[10.5px] opacity-80">
                    {Math.round(preset.hydrationFactor * 100)}%
                    {preset.caffeinePer250Ml > 0
                      ? ` · ${preset.caffeinePer250Ml}mg`
                      : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Volume Presets */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-[12px] font-semibold text-text-muted">
              Dung tích (ml)
            </p>
            <span className="tanage-tabular text-[12px] font-semibold text-sky-600 dark:text-sky-400">
              Bù nước: +{preview.effectiveMl} ml
              {preview.caffeineMg > 0 ? ` · +${preview.caffeineMg} mg` : ""}
            </span>
          </div>
          <div className="grid grid-cols-4 gap-2">
            {VOLUME_PRESETS.map((vol) => (
              <button
                key={vol}
                type="button"
                onClick={() => {
                  haptics.tick();
                  setVolumeMl(vol);
                }}
                className={cn(
                  "tanage-chrome tanage-tabular min-h-[40px] rounded-xl border text-[13px] font-bold active:scale-95",
                  volumeMl === vol
                    ? "border-sky-500 bg-sky-500/20 text-sky-600 dark:text-sky-300"
                    : "border-sky-500/25 bg-surface-subtle/50 text-sky-600 dark:text-sky-400",
                )}
              >
                {vol} ml
              </button>
            ))}
          </div>
          <input
            type="number"
            min={20}
            max={2000}
            step={25}
            inputMode="numeric"
            value={volumeMl}
            onChange={(e) => {
              const v = Number.parseInt(e.target.value, 10);
              if (Number.isFinite(v)) {
                setVolumeMl(Math.max(20, Math.min(2000, v)));
              }
            }}
            aria-label="Nhập dung tích ml"
            className="tanage-tabular w-full rounded-xl border border-border-glass bg-canvas px-3 py-2 text-[16px] font-semibold text-text-main focus:border-accent-lime focus:outline-none"
          />
        </div>

        <button
          type="button"
          onClick={handleSubmit}
          className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14px] font-extrabold text-accent-lime-foreground active:scale-98"
        >
          <Droplets className="h-4 w-4" />
          <span>Ghi +{preview.effectiveMl} ml</span>
        </button>

        {/* Today's Drink History */}
        {logs.length > 0 && (
          <div className="space-y-1.5 border-t border-border-glass pt-3">
            <p className="text-[12px] font-semibold text-text-muted">
              Lịch sử hôm nay ({logs.length})
            </p>
            <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
              {[...logs].reverse().map((entry) => {
                const info = DRINK_PRESET_MAP[entry.drinkType];
                return (
                  <div
                    key={entry.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-border-glass/70 bg-surface-subtle/40 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="tanage-tabular text-[12.5px] font-semibold text-text-main">
                        {entry.timeHm} · {info?.label ?? "Nước"} {entry.volumeMl} ml
                      </p>
                      <p className="tanage-tabular text-[11px] text-text-muted">
                        Bù nước {entry.effectiveMl} ml
                        {entry.caffeineMg > 0 ? ` · ${entry.caffeineMg} mg caffeine` : ""}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label="Xóa lần uống"
                      onClick={() => {
                        haptics.tick();
                        onRemoveLog(entry.id);
                      }}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted hover:text-alert-coral"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </MobileBottomSheet>
  );
}
