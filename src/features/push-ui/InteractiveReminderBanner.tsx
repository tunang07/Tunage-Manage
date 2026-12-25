import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BellRing,
  Check,
  Clock3,
  Droplets,
  Loader2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useCloudAuth } from "@/auth/cloud-auth";
import { cn } from "@/lib/cn";
import { getTodayDateKeyVN } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  HYDRATION_QUICK_VOLUMES_ML,
  computeDynamicWaterTargetMl,
} from "@/lib/health-engine";
import {
  useLogHydrationMutation,
  useRoutineOverviewQuery,
} from "@/queries/use-routine-queries";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";

export interface PendingTaskReminderItem {
  readonly id: string;
  readonly entityKind: "timeBlock" | "course" | "tutoringSession";
  readonly entityId: string;
  readonly dateKey: string;
  readonly title: string;
  readonly subtitle: string;
  readonly startTimeHm: string;
  readonly durationMin: number;
  readonly startAtMs: number;
  readonly endAtMs: number;
  readonly status:
    | "pending_ack"
    | "snoozed"
    | "acknowledged"
    | "running"
    | "done_notified"
    | "confirmed"
    | "dismissed";
  readonly snoozeCount: number;
  readonly snoozeUntilMs: number | null;
}

interface PendingWaterStatus {
  readonly currentMl: number;
  readonly targetMl: number;
  readonly remainingMl: number;
  readonly withinWindow: boolean;
  readonly activeCheckpointHm: string | null;
}

interface PendingRemindersResponse {
  readonly ok?: boolean;
  readonly serverTime?: number;
  readonly dateKey?: string;
  readonly water?: PendingWaterStatus;
  readonly reminders?: readonly PendingTaskReminderItem[];
}

export interface InteractiveReminderPromptTrigger {
  readonly kind: "hydration" | "task";
  readonly reminderId?: string;
  readonly nonce: number;
}

export interface InteractiveReminderBannerProps {
  readonly externalPrompt: InteractiveReminderPromptTrigger | null;
  readonly onConsumeExternalPrompt: () => void;
}

export const REMINDERS_REFRESH_EVENT = "tanage:reminders-refresh";

const ENTITY_KIND_LABELS: Readonly<
  Record<PendingTaskReminderItem["entityKind"], string>
> = {
  timeBlock: "Lịch trình",
  course: "Lịch học",
  tutoringSession: "Ca dạy thêm",
};

export function InteractiveReminderBanner({
  externalPrompt,
  onConsumeExternalPrompt,
}: InteractiveReminderBannerProps) {
  const auth = useCloudAuth();
  const isAuthenticated = auth.phase === "authenticated";

  const today = getTodayDateKeyVN();
  const routineQuery = useRoutineOverviewQuery(today);
  const logDrinkMutation = useLogHydrationMutation();
  const weightKg = useDeviceSettingsStore((s) => s.weightKg);
  const heightCm = useDeviceSettingsStore((s) => s.heightCm);

  const [reminders, setReminders] = useState<readonly PendingTaskReminderItem[]>([]);
  const [serverWater, setServerWater] = useState<PendingWaterStatus | null>(null);
  const [forceHydrationOpen, setForceHydrationOpen] = useState(false);
  const [dismissedHydrationKey, setDismissedHydrationKey] = useState<string | null>(
    null,
  );
  const [customWaterOpen, setCustomWaterOpen] = useState(false);
  const [customWaterInput, setCustomWaterInput] = useState("200");
  const [busyId, setBusyId] = useState<string | null>(null);

  const notifiedDoneIdsRef = useRef<Set<string>>(new Set());
  const fetchInFlightRef = useRef(false);

  const fetchPending = useCallback(async () => {
    if (!isAuthenticated || fetchInFlightRef.current) return;
    fetchInFlightRef.current = true;
    try {
      const res = await fetch("/api/v1/reminders/pending", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as PendingRemindersResponse | null;
      if (!data?.ok) return;

      const nextReminders = Array.isArray(data.reminders) ? data.reminders : [];
      setReminders(nextReminders);
      if (data.water) {
        setServerWater(data.water);
      }

      // Gently haptic-notify once when a hidden countdown transitions to done_notified in foreground
      for (const item of nextReminders) {
        if (
          item.status === "done_notified" &&
          !notifiedDoneIdsRef.current.has(item.id)
        ) {
          notifiedDoneIdsRef.current.add(item.id);
          if (document.visibilityState === "visible") {
            haptics.success();
          }
        }
      }
    } catch {
      // Offline or transient network error — keep current UI calm
    } finally {
      fetchInFlightRef.current = false;
    }
  }, [isAuthenticated]);

  // Initial fetch + visibility + SW refresh event + gentle 45s poll while visible
  useEffect(() => {
    if (!isAuthenticated) {
      setReminders([]);
      setServerWater(null);
      return undefined;
    }

    void fetchPending();

    const onRefresh = () => {
      void fetchPending();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void fetchPending();
      }
    };

    const pollId = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchPending();
      }
    }, 45_000);

    window.addEventListener(REMINDERS_REFRESH_EVENT, onRefresh);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(pollId);
      window.removeEventListener(REMINDERS_REFRESH_EVENT, onRefresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchPending, isAuthenticated]);

  // Handle explicit deep-link prompts from tapping OS notification (iOS / Android body click)
  useEffect(() => {
    if (!externalPrompt || !isAuthenticated) return;
    if (externalPrompt.kind === "hydration") {
      setForceHydrationOpen(true);
      setDismissedHydrationKey(null);
    }
    void fetchPending();
    onConsumeExternalPrompt();
  }, [externalPrompt, fetchPending, isAuthenticated, onConsumeExternalPrompt]);

  // Completely hidden foreground countdown watcher: triggers exact-time completion prompt
  // the instant `Date.now() >= endAtMs` without showing any visible countdown UI.
  useEffect(() => {
    if (!isAuthenticated) return undefined;
    const activeHiddenTimers = reminders.filter(
      (r) => r.status === "acknowledged" || r.status === "running",
    );
    if (activeHiddenTimers.length === 0) return undefined;

    const watcherId = window.setInterval(() => {
      const nowMs = Date.now();
      const anyExpired = activeHiddenTimers.some((r) => nowMs >= r.endAtMs);
      if (anyExpired) {
        void fetchPending();
      }
    }, 10_000);

    return () => window.clearInterval(watcherId);
  }, [fetchPending, isAuthenticated, reminders]);

  // Compute live hydration numbers synced with Dexie (instant subtraction!)
  const localVitals = routineQuery.data?.vitals;
  const effectiveTargetMl = useMemo(() => {
    const workoutDone = localVitals?.workoutDone ?? false;
    return computeDynamicWaterTargetMl(weightKg, workoutDone, { heightCm });
  }, [heightCm, localVitals?.workoutDone, weightKg]);

  const liveWaterMl = localVitals
    ? Math.max(localVitals.waterMl, serverWater?.currentMl ?? 0)
    : (serverWater?.currentMl ?? 0);
  const liveRemainingMl = Math.max(0, effectiveTargetMl - liveWaterMl);

  const hydrationKey = serverWater?.activeCheckpointHm
    ? `${today}:${serverWater.activeCheckpointHm}`
    : null;
  const shouldShowHydrationCard =
    isAuthenticated &&
    liveRemainingMl > 0 &&
    (forceHydrationOpen ||
      (Boolean(serverWater?.withinWindow) &&
        Boolean(serverWater?.activeCheckpointHm) &&
        dismissedHydrationKey !== hydrationKey));

  const donePrompts = useMemo(
    () => reminders.filter((r) => r.status === "done_notified"),
    [reminders],
  );
  const preAckPrompts = useMemo(
    () => reminders.filter((r) => r.status === "pending_ack"),
    [reminders],
  );

  const handleLogWaterQuick = (volumeMl: number) => {
    const safeVol = Math.max(30, Math.min(2000, Math.round(volumeMl)));
    haptics.success();
    const nextRemaining = Math.max(0, liveRemainingMl - safeVol);

    logDrinkMutation.mutate(
      {
        dateKey: today,
        drinkType: "water",
        volumeMl: safeVol,
      },
      {
        onSuccess: () => {
          toast.success(
            nextRemaining > 0
              ? `💧 Đã cộng +${safeVol} ml · Còn lại ${nextRemaining} ml hôm nay`
              : `💧 Đã cộng +${safeVol} ml · Đạt đủ mục tiêu hôm nay!`,
          );
          if (hydrationKey) {
            setDismissedHydrationKey(hydrationKey);
          }
          setForceHydrationOpen(false);
          setCustomWaterOpen(false);
          setServerWater((prev) =>
            prev
              ? {
                  ...prev,
                  currentMl: liveWaterMl + safeVol,
                  remainingMl: nextRemaining,
                  activeCheckpointHm: null,
                }
              : prev,
          );
        },
      },
    );
  };

  const handleTaskAction = async (
    reminder: PendingTaskReminderItem,
    actionType:
      | "task_okie"
      | "task_snooze"
      | "task_confirm_done"
      | "task_extend"
      | "task_dismiss",
  ) => {
    if (busyId) return;
    setBusyId(reminder.id);
    try {
      const res = await fetch("/api/v1/push/action", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: actionType,
          reminderId: reminder.id,
          ...(actionType === "task_extend" ? { extraMinutes: 15 } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly dismissed?: boolean;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !data?.ok) {
        haptics.warning();
        toast.error(data?.error?.message ?? "Không thể gửi xác nhận lúc này.");
        return;
      }

      if (actionType === "task_okie") {
        haptics.success();
        toast.success(
          `Okie! Hệ thống sẽ tự đếm ngầm ${reminder.durationMin}p từ ${reminder.startTimeHm}.`,
        );
      } else if (actionType === "task_snooze") {
        haptics.tick();
        toast.info(
          data.dismissed
            ? `Đã bỏ qua đếm ngầm cho "${reminder.title}" hôm nay.`
            : `Đã hoãn "${reminder.title}" — sẽ nhắc lại sau 10 phút.`,
        );
      } else if (actionType === "task_confirm_done") {
        haptics.success();
        toast.success(`Đã hoàn thành & gạch ngang "${reminder.title}"!`);
        void foregroundSyncEngine.flushOutbox("sse-push");
      } else if (actionType === "task_extend") {
        haptics.tick();
        toast.info(`Đã kéo dài đếm ngầm thêm 15 phút cho "${reminder.title}".`);
      }

      await fetchPending();
    } catch {
      haptics.warning();
      toast.error("Mất kết nối máy chủ. Thử lại khi có mạng.");
    } finally {
      setBusyId(null);
    }
  };

  if (
    !shouldShowHydrationCard &&
    donePrompts.length === 0 &&
    preAckPrompts.length === 0
  ) {
    return null;
  }

  return (
    <div className="mb-3.5 space-y-2.5" data-testid="interactive-reminder-banner">
      {/* 1. Completed Hidden Countdown Confirmation Cards (Auto-Strikethrough) */}
      {donePrompts.map((item) => {
        const isBusy = busyId === item.id;
        return (
          <section
            key={item.id}
            className="tanage-glass-card rounded-[22px] border border-emerald-500/35 bg-emerald-500/10 p-3.5"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10.5px] font-extrabold text-emerald-700 dark:text-emerald-300">
                    <Check className="h-3 w-3" />
                    <span>Đã hết giờ · {ENTITY_KIND_LABELS[item.entityKind]}</span>
                  </span>
                  <span className="tanage-tabular font-mono text-[11px] font-bold text-text-muted">
                    {item.startTimeHm} ({item.durationMin}p)
                  </span>
                </div>
                <p className="mt-1.5 text-[14px] leading-snug font-extrabold text-text-main">
                  {item.title}
                </p>
                <p className="mt-0.5 text-[12px] text-text-muted">
                  Xác nhận đã kết thúc để tự động gạch ngang công việc này trong app.
                </p>
              </div>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleTaskAction(item, "task_dismiss")}
                aria-label="Đóng thông báo hoàn thành"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-muted hover:text-text-main"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleTaskAction(item, "task_confirm_done")}
                className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96 disabled:opacity-60"
              >
                {isBusy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
                <span>Xác nhận xong</span>
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleTaskAction(item, "task_extend")}
                className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-alert-coral px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96 disabled:opacity-60"
              >
                <Clock3 className="h-4 w-4" />
                <span>Thêm 15 phút</span>
              </button>
            </div>
          </section>
        );
      })}

      {/* 2. Upcoming Pre-Reminder ACK Cards (Green Okie / Red Hoãn) */}
      {preAckPrompts.map((item) => {
        const isBusy = busyId === item.id;
        return (
          <section
            key={item.id}
            className="tanage-glass-card rounded-[22px] border border-primary/30 bg-surface-solid/90 p-3.5"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[10.5px] font-extrabold text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                    <BellRing className="h-3 w-3" />
                    <span>Nhắc trước · {ENTITY_KIND_LABELS[item.entityKind]}</span>
                  </span>
                  <span className="tanage-tabular font-mono text-[11.5px] font-bold text-primary dark:text-accent-lime">
                    {item.startTimeHm} · {item.durationMin}p
                  </span>
                </div>
                <p className="mt-1.5 text-[14px] leading-snug font-extrabold text-text-main">
                  {item.title}
                </p>
                <p className="mt-0.5 text-[12px] text-text-muted">
                  Bấm <strong>Okie</strong> để xác nhận đã nhận & tự chạy đếm ngầm khi tới giờ.
                </p>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleTaskAction(item, "task_okie")}
                className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96 disabled:opacity-60"
              >
                {isBusy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
                <span>Okie</span>
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleTaskAction(item, "task_snooze")}
                className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-alert-coral px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96 disabled:opacity-60"
              >
                <Clock3 className="h-4 w-4" />
                <span>{item.snoozeCount >= 1 ? "Hoãn (Bỏ qua)" : "Hoãn"}</span>
              </button>
            </div>
          </section>
        );
      })}

      {/* 3. Hydration Quick-Select Card (Sky-Blue Text & Instant Remaining Subtraction) */}
      {shouldShowHydrationCard && (
        <section className="tanage-glass-card tanage-tint-sky rounded-[22px] border border-sky-500/35 p-3.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-1.5 text-[13px] font-extrabold text-sky-600 dark:text-sky-400">
                <Droplets className="h-4 w-4 shrink-0" />
                <span>
                  Nhắc uống nước
                  {serverWater?.activeCheckpointHm
                    ? ` · ${serverWater.activeCheckpointHm}`
                    : ""}
                </span>
              </p>
              <p className="tanage-tabular mt-1 text-[13px] font-bold text-sky-600 dark:text-sky-300">
                Còn cần uống: {liveRemainingMl} ml{" "}
                <span className="font-medium text-text-muted">
                  ({liveWaterMl}/{effectiveTargetMl} ml)
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                if (hydrationKey) setDismissedHydrationKey(hydrationKey);
                setForceHydrationOpen(false);
                setCustomWaterOpen(false);
              }}
              aria-label="Đóng nhắc uống nước"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-muted hover:text-text-main"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-2.5 grid grid-cols-4 gap-1.5">
            {HYDRATION_QUICK_VOLUMES_ML.map((ml) => (
              <button
                key={ml}
                type="button"
                disabled={logDrinkMutation.isPending}
                onClick={() => handleLogWaterQuick(ml)}
                className="tanage-chrome tanage-tabular min-h-[40px] rounded-xl border border-sky-500/35 bg-surface-solid text-[12.5px] font-extrabold text-sky-600 active:scale-95 disabled:opacity-60 dark:text-sky-400"
              >
                {ml} ml
              </button>
            ))}
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            {customWaterOpen ? (
              <div className="flex w-full items-center gap-2">
                <input
                  type="number"
                  min={30}
                  max={2000}
                  step={25}
                  inputMode="numeric"
                  value={customWaterInput}
                  onChange={(e) => setCustomWaterInput(e.target.value)}
                  aria-label="Nhập mức nước ml"
                  className="tanage-tabular w-full rounded-xl border border-sky-500/35 bg-canvas px-3 py-1.5 text-[14px] font-bold text-sky-600 focus:border-sky-500 focus:outline-none dark:text-sky-400"
                />
                <button
                  type="button"
                  disabled={logDrinkMutation.isPending}
                  onClick={() => {
                    const parsed = Number.parseInt(customWaterInput, 10);
                    if (Number.isFinite(parsed) && parsed >= 30) {
                      handleLogWaterQuick(parsed);
                    }
                  }}
                  className="tanage-chrome shrink-0 rounded-xl bg-sky-500 px-3.5 py-2 text-[12.5px] font-extrabold text-white active:scale-95"
                >
                  Ghi
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setCustomWaterOpen(true);
                }}
                className={cn(
                  "text-[12px] font-bold text-sky-600 underline-offset-2 hover:underline dark:text-sky-400",
                )}
              >
                Chọn mức ml khác...
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
