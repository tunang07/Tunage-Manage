import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  BellRing,
  CalendarClock,
  Clock3,
  Download,
  HeartPulse,
  Loader2,
  MoonStar,
  Timer,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import {
  pushManagerClient,
  usePushClientState,
} from "@/push/push-manager-client";
import type {
  NotificationPreferences,
  PreClassLeadMinutes,
} from "../../../shared/contracts";

export interface NotificationSettingsPanelProps {
  readonly active?: boolean;
  readonly onOpenIOSGuide: () => void;
}

const LEAD_MINUTES_OPTIONS: readonly PreClassLeadMinutes[] = [10, 15, 30];

function SwitchRow({
  icon,
  title,
  checked,
  disabled = false,
  onToggle,
}: {
  readonly icon: React.ReactNode;
  readonly title: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "tanage-chrome flex min-h-[52px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-surface-subtle/70",
        disabled && "opacity-50",
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-surface-solid text-text-main">
          {icon}
        </span>
        <span className="truncate text-[14px] font-semibold text-text-main">
          {title}
        </span>
      </div>

      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex h-[26px] w-[46px] shrink-0 items-center rounded-full transition-colors",
          checked ? "bg-accent-lime" : "bg-text-muted/25",
        )}
      >
        <span
          className={cn(
            "inline-block h-[20px] w-[20px] rounded-full shadow-sm transition-transform",
            checked
              ? "translate-x-[23px] bg-accent-lime-foreground"
              : "translate-x-[3px] bg-white dark:bg-surface-solid",
          )}
        />
      </span>
    </button>
  );
}

export function NotificationSettingsPanel({
  active = true,
  onOpenIOSGuide,
}: NotificationSettingsPanelProps) {
  const pushState = usePushClientState();
  const [togglingMaster, setTogglingMaster] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);

  useEffect(() => {
    if (!active) return;
    void pushManagerClient.prefetchPrerequisites();
  }, [active]);

  const handleToggleMaster = useCallback(async () => {
    haptics.threshold();
    setTogglingMaster(true);
    try {
      if (pushState.isSubscribedOnThisDevice) {
        const res = await pushManagerClient.disablePushOnCurrentDevice();
        toast.info(res.message);
      } else {
        const res = await pushManagerClient.enablePushOnCurrentDevice(
          pushState.preferences,
        );
        if (res.ok) {
          haptics.success();
          toast.success("Đã bật thông báo màn hình khóa");
        } else {
          toast.error(res.message);
        }
      }
    } finally {
      setTogglingMaster(false);
    }
  }, [pushState.isSubscribedOnThisDevice, pushState.preferences]);

  const handleUpdatePrefs = useCallback(
    async (patch: Partial<NotificationPreferences>) => {
      haptics.tick();
      setSavingPrefs(true);
      try {
        const next: NotificationPreferences = {
          ...pushState.preferences,
          ...patch,
          quietHours: {
            ...pushState.preferences.quietHours,
            ...(patch.quietHours ?? {}),
          },
        };
        const res = await pushManagerClient.updatePreferences(next);
        if (!res.ok) {
          toast.error(res.message);
        }
      } finally {
        setSavingPrefs(false);
      }
    },
    [pushState.preferences],
  );

  const prefs = pushState.preferences;
  const isSubscribed = pushState.isSubscribedOnThisDevice;
  const controlsDisabled = !isSubscribed || savingPrefs || togglingMaster;

  return (
    <div className="space-y-4">
      {/* Master Push Control */}
      <section className="overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
        {pushState.isPrefetching && pushState.capability === "checking" ? (
          <div className="flex items-center gap-2.5 px-4 py-3.5 text-[13px] text-text-muted">
            <Loader2 className="h-4 w-4 animate-spin text-primary dark:text-accent-lime" />
            <span>Đang kiểm tra trạng thái thiết bị...</span>
          </div>
        ) : pushState.capability === "ios_install_required" ? (
          <div className="space-y-2.5 p-3.5">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-highlight-gold" />
              <p className="text-[13px] leading-snug text-text-main">
                Cài Tanage ra <strong>Màn hình chính</strong> để nhận thông báo khi đóng ứng dụng.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                onOpenIOSGuide();
              }}
              className="tanage-chrome flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl bg-accent-lime text-[13px] font-bold text-accent-lime-foreground active:scale-96"
            >
              <Download className="h-4 w-4" />
              <span>Xem hướng dẫn cài đặt</span>
            </button>
          </div>
        ) : pushState.capability === "permission_denied" ? (
          <div className="flex items-start gap-2.5 p-3.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-alert-coral" />
            <p className="text-[13px] leading-snug text-text-main">
              Quyền thông báo đang bị chặn. Hãy bật lại trong Cài đặt thiết bị.
            </p>
          </div>
        ) : pushState.capability !== "ready" ? (
          <div className="flex items-start gap-2.5 p-3.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-text-muted" />
            <p className="text-[13px] leading-snug text-text-muted">
              {pushState.capabilityMessage ??
                "Thiết bị hiện chưa hỗ trợ Web Push."}
            </p>
          </div>
        ) : (
          <SwitchRow
            icon={
              <BellRing className="h-4 w-4 text-primary dark:text-accent-lime" />
            }
            title="Thông báo màn hình khóa"
            checked={isSubscribed}
            disabled={togglingMaster}
            onToggle={() => void handleToggleMaster()}
          />
        )}
      </section>

      {/* Pre-event Lead Time */}
      <section className="rounded-2xl border border-border-glass bg-surface-subtle/45 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-2 text-[13.5px] font-semibold text-text-main">
            <Clock3 className="h-4 w-4 text-text-muted" />
            <span>Nhắc trước giờ bắt đầu</span>
          </span>
          <div className="grid grid-cols-3 gap-1.5">
            {LEAD_MINUTES_OPTIONS.map((mins) => (
              <button
                key={mins}
                type="button"
                disabled={controlsDisabled}
                onClick={() =>
                  void handleUpdatePrefs({ preClassLeadMinutes: mins })
                }
                className={cn(
                  "tanage-chrome tanage-tabular min-h-[32px] rounded-lg border px-2.5 text-[12px] font-bold active:scale-95 disabled:opacity-50",
                  prefs.preClassLeadMinutes === mins
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-solid text-text-muted",
                )}
              >
                {mins}p
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Notification Categories */}
      <section className="divide-y divide-border-glass/60 overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
        <SwitchRow
          icon={<CalendarClock className="h-4 w-4" />}
          title="Lịch học, lịch trình & dạy thêm"
          checked={prefs.enabled}
          disabled={controlsDisabled}
          onToggle={() => void handleUpdatePrefs({ enabled: !prefs.enabled })}
        />
        <SwitchRow
          icon={<AlertCircle className="h-4 w-4" />}
          title="Deadline & Kỳ thi"
          checked={prefs.deadlineAndTuitionAlerts}
          disabled={controlsDisabled}
          onToggle={() =>
            void handleUpdatePrefs({
              deadlineAndTuitionAlerts: !prefs.deadlineAndTuitionAlerts,
            })
          }
        />
        <SwitchRow
          icon={<Timer className="h-4 w-4" />}
          title="Hết giờ Pomodoro"
          checked={prefs.pomodoroPushEnabled}
          disabled={controlsDisabled}
          onToggle={() =>
            void handleUpdatePrefs({
              pomodoroPushEnabled: !prefs.pomodoroPushEnabled,
            })
          }
        />
        <SwitchRow
          icon={<HeartPulse className="h-4 w-4" />}
          title="Sức khỏe & Tổng kết tuần"
          checked={
            (prefs.healthNudgesEnabled ?? true) && prefs.weeklySundayDigest
          }
          disabled={controlsDisabled}
          onToggle={() => {
            const nextVal = !(
              (prefs.healthNudgesEnabled ?? true) && prefs.weeklySundayDigest
            );
            void handleUpdatePrefs({
              healthNudgesEnabled: nextVal,
              weeklySundayDigest: nextVal,
            });
          }}
        />
      </section>

      {/* Quiet Hours */}
      <section className="overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
        <SwitchRow
          icon={<MoonStar className="h-4 w-4" />}
          title="Giờ yên tĩnh"
          checked={prefs.quietHours.enabled}
          disabled={controlsDisabled}
          onToggle={() =>
            void handleUpdatePrefs({
              quietHours: {
                ...prefs.quietHours,
                enabled: !prefs.quietHours.enabled,
              },
            })
          }
        />
        {prefs.quietHours.enabled && (
          <div className="grid grid-cols-2 gap-2.5 border-t border-border-glass/60 p-3.5">
            <label className="space-y-1">
              <span className="text-[11.5px] font-semibold text-text-muted">
                Từ
              </span>
              <input
                type="time"
                disabled={controlsDisabled}
                value={prefs.quietHours.startHm}
                onChange={(e) =>
                  void handleUpdatePrefs({
                    quietHours: {
                      ...prefs.quietHours,
                      startHm: e.target.value,
                    },
                  })
                }
                className="tanage-tabular w-full rounded-xl border border-border-glass bg-canvas px-3 py-2 text-[15px] font-bold text-text-main focus:border-accent-lime focus:outline-none disabled:opacity-50"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11.5px] font-semibold text-text-muted">
                Đến
              </span>
              <input
                type="time"
                disabled={controlsDisabled}
                value={prefs.quietHours.endHm}
                onChange={(e) =>
                  void handleUpdatePrefs({
                    quietHours: {
                      ...prefs.quietHours,
                      endHm: e.target.value,
                    },
                  })
                }
                className="tanage-tabular w-full rounded-xl border border-border-glass bg-canvas px-3 py-2 text-[15px] font-bold text-text-main focus:border-accent-lime focus:outline-none disabled:opacity-50"
              />
            </label>
          </div>
        )}
      </section>
    </div>
  );
}
