import { CalendarDays, GraduationCap, Users } from "lucide-react";
import { MobileBottomSheet } from "@/components/ui/mobile-bottom-sheet";
import { haptics } from "@/lib/haptics";
import type { QuickCaptureMode } from "@/types/domain";

export interface QuickAddGridSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelectMode: (mode: QuickCaptureMode) => void;
}

const GRID_ITEMS: readonly {
  readonly mode: QuickCaptureMode;
  readonly title: string;
  readonly subtitle: string;
  readonly icon: typeof CalendarDays;
  readonly accentClass: string;
  readonly tintClass: string;
}[] = [
  {
    mode: "schedule",
    title: "Lịch trình",
    subtitle: "Thêm khung giờ mới",
    icon: CalendarDays,
    accentClass: "bg-sky-500/20 text-sky-700 dark:text-sky-300",
    tintClass: "tanage-tint-sky",
  },
  {
    mode: "academic",
    title: "Học vụ",
    subtitle: "Deadline hoặc lịch thi",
    icon: GraduationCap,
    accentClass: "bg-amber-500/20 text-amber-700 dark:text-amber-300",
    tintClass: "tanage-tint-amber",
  },
  {
    mode: "tutoring",
    title: "Ca dạy",
    subtitle: "Xếp buổi dạy thêm",
    icon: Users,
    accentClass: "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300",
    tintClass: "tanage-tint-emerald",
  },
] as const;

export function QuickAddGridSheet({
  open,
  onOpenChange,
  onSelectMode,
}: QuickAddGridSheetProps) {
  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Thêm mới"
    >
      <div className="grid grid-cols-3 gap-2.5 pb-2">
        {GRID_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.mode}
              type="button"
              onClick={() => {
                haptics.tick();
                onOpenChange(false);
                onSelectMode(item.mode);
              }}
              className={`tanage-chrome tanage-glass-card ${item.tintClass} flex min-h-[112px] flex-col items-start justify-between rounded-3xl p-3.5 text-left transition-transform active:scale-97`}
            >
              <span
                className={`flex h-10 w-10 items-center justify-center rounded-2xl ${item.accentClass}`}
              >
                <Icon className="h-5 w-5" aria-hidden="true" />
              </span>
              <div className="mt-3">
                <p className="text-[14px] font-bold text-text-main">
                  {item.title}
                </p>
                <p className="mt-0.5 text-[11px] leading-snug text-text-muted">
                  {item.subtitle}
                </p>
              </div>
            </button>
          );
        })}
      </div>
    </MobileBottomSheet>
  );
}
