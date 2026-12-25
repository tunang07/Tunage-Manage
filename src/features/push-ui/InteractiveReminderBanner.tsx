import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BellRing, Check, Clock3, Droplets, X } from "lucide-react";
import { toast } from "sonner";
import { useCloudAuth } from "@/auth/cloud-auth";
import { REMINDERS_REFRESH_EVENT } from "@/features/push-ui/quick-action-events";
import { cn } from "@/lib/cn";
import { getTodayDateKeyVN } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  HYDRATION_QUICK_VOLUMES_ML,
  computeDynamicWaterTargetMl,
} from "@/lib/health-engine";
import {
  useDailyVitalsQuery,
  useLogHydrationMutation,
} from "@/queries/use-routine-queries";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";

export { REMINDERS_REFRESH_EVENT };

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

const DISMISSED_HYDRATION_STORAGE_KEY = "tanage:dismissed-hydration-cp";

const ENTITY_KIND_LABELS: Readonly<
  Record<PendingTaskReminderItem["entityKind"], string>
> = {
  timeBlock: "Lịch trình",
  course: "Lịch học",
  tutoringSession: "Ca dạy thêm",
};

function readDismissedHydrationKey(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(DISMISSED_HYDRATION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissedHydrationKey(key: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (key) {
      window.sessionStorage.setItem(DISMISSED_HYDRATION_STORAGE_KEY, key);
    } else {
      window.sessionStorage.removeItem(DISMISSED_HYDRATION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction
  }
}

function remindersSignature(items: readonly PendingTaskReminderItem[]): string {
  if (items.length === 0) return "";
  return items
    .map(
      (r) =>
        `${r.id}|${r.status}|${r.endAtMs}|${r.startTimeHm}|${r.durationMin}|${r.title}|${r.snoozeCount}`,
    )
    .join(";");
}

function waterSignature(w: PendingWaterStatus | null): string {
  if (!w) return "";
  return `${w.currentMl}|${w.targetMl}|${w.remainingMl}|${w.withinWindow ? 1 : 0}|${w.activeCheckpointHm ?? ""}`;
}

export const InteractiveReminderBanner = memo(function InteractiveReminderBanner({
  externalPrompt,
  onConsumeExternalPrompt,
}: InteractiveReminderBannerProps) {
  const auth = useCloudAuth();
  const isAuthenticated = auth.phase === "authenticated";

  const today = getTodayDateKeyVN();
  // Lightweight single-row Dexie query (never scans all timeBlocks or history)
  const vitalsQuery = useDailyVitalsQuery(today);
  const logDrinkMutation = useLogHydrationMutation();
  const weightKg = useDeviceSettingsStore((s) => s.weightKg);
  const heightCm = useDeviceSettingsStore((s) => s.heightCm);

  const [reminders, setReminders] = useState<readonly PendingTaskReminderItem[]>([]);
  const [serverWater, setServerWater] = useState<PendingWaterStatus | null>(null);
  const [forceHydrationOpen, setForceHydrationOpen] = useState(false);
  const [dismissedHydrationKey, setDismissedHydrationKey] = useState<string | null>(
    () => readDismissedHydrationKey(),
  );
  const [customWaterOpen, setCustomWaterOpen] = useState(false);
  const [customWaterInput, setCustomWaterInput] = useState("200");

  const notifiedDoneIdsRef = useRef<Set<string>>(new Set());
  const fetchInFlightRef = useRef(false);
  const lastRemindersSigRef = useRef("");
  const lastWaterSigRef = useRef("");
  const busyIdsRef = useRef<Set<string>>(new Set());

  const updateDismissedHydrationKey = useCallback((next: string | null) => {
    writeDismissedHydrationKey(next);
    setDismissedHydrationKey(next);
  }, []);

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
      const nextRemSig = remindersSignature(nextReminders);
      if (nextRemSig !== lastRemindersSigRef.current) {
        lastRemindersSigRef.current = nextRemSig;
        setReminders(nextReminders);
      }

      if (data.water) {
        const nextWaterSig = waterSignature(data.water);
        if (nextWaterSig !== lastWaterSigRef.current) {
          lastWaterSigRef.current = nextWaterSig;
          setServerWater(data.water);
        }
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

  // Initial fetch + visibility + SW refresh event + gentle 90s poll while visible
  useEffect(() => {
    if (!isAuthenticated) {
      if (lastRemindersSigRef.current !== "") {
        lastRemindersSigRef.current = "";
        setReminders([]);
      }
      if (lastWaterSigRef.current !== "") {
        lastWaterSigRef.current = "";
        setServerWater(null);
      }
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
    }, 90_000);

    window.addEventListener(REMINDERS_REFRESH_EVENT, onRefresh);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(pollId);
      window.removeEventListener(REMINDERS_REFRESH_EVENT, onRefresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchPending, isAuthenticated]);

  // Handle explicit deep-link prompts from tapping OS notification
  useEffect(() => {
    if (!externalPrompt || !isAuthenticated) return;
    if (externalPrompt.kind === "hydration") {
      setForceHydrationOpen(true);
      updateDismissedHydrationKey(null);
    }
    void fetchPending();
    onConsumeExternalPrompt();
  }, [
    externalPrompt,
    fetchPending,
    isAuthenticated,
    onConsumeExternalPrompt,
    updateDismissedHydrationKey,
  ]);

  // Completely hidden foreground countdown watcher:
  // Schedules ONE exact `setTimeout` for the earliest `endAtMs` instead of polling with `setInterval`.
  const nextHiddenEndAtMs = useMemo(() => {
    let earliest: number | null = null;
    for (const r of reminders) {
      if (r.status === "acknowledged" || r.status === "running") {
        if (earliest === null || r.endAtMs < earliest) {
          earliest = r.endAtMs;
        }
      }
    }
    return earliest;
  }, [reminders]);

  useEffect(() => {
    if (!isAuthenticated || nextHiddenEndAtMs === null) return undefined;
    const delayMs = Math.max(1_000, nextHiddenEndAtMs - Date.now() + 300);
    // Cap timer to 6h so browser 32-bit setTimeout never overflows
    const safeDelay = Math.min(delayMs, 6 * 3_600_000);
    const timerId = window.setTimeout(() => {
      if (document.visibilityState === "visible") {
        void fetchPending();
      }
    }, safeDelay);
    return () => window.clearTimeout(timerId);
  }, [fetchPending, isAuthenticated, nextHiddenEndAtMs]);

  // Compute live hydration numbers synced with Dexie (instant subtraction!)
  const localVitals = vitalsQuery.data;
  const effectiveTargetMl = useMemo(() => {
    const workoutDone = localVitals?.workoutDone ?? false;
    return computeDynamicWaterTargetMl(weightKg, workoutDone, { heightCm });
  }, [heightCm, localVitals?.workoutDone, weightKg]);

  const liveWaterMl = localVitals
    ? localVitals.waterMl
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

    if (hydrationKey) {
      updateDismissedHydrationKey(hydrationKey);
    }
    setForceHydrationOpen(false);
    setCustomWaterOpen(false);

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
              ? `💧 +${safeVol} ml · Còn ${nextRemaining} ml`
              : `💧 +${safeVol} ml · Đủ mục tiêu`,
          );
          setServerWater((prev) => {
            if (!prev) return prev;
            const updated: PendingWaterStatus = {
              ...prev,
              currentMl: liveWaterMl + safeVol,
              remainingMl: nextRemaining,
              activeCheckpointHm: null,
            };
            lastWaterSigRef.current = waterSignature(updated);
            return updated;
          });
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
    if (busyIdsRef.current.has(reminder.id)) return;
    busyIdsRef.current.add(reminder.id);

    // 100% optimistic instant UI update (0ms lag on tap!)
    const nowMs = Date.now();
    setReminders((curr) => {
      const optimisticNext =
        actionType === "task_okie"
          ? curr.map((item) =>
              item.id === reminder.id
                ? {
                    ...item,
                    status:
                      nowMs >= item.endAtMs
                        ? ("done_notified" as const)
                        : nowMs >= item.startAtMs
                          ? ("running" as const)
                          : ("acknowledged" as const),
                  }
                : item,
            )
          : actionType === "task_extend"
            ? curr.map((item) =>
                item.id === reminder.id
                  ? {
                      ...item,
                      status: "running" as const,
                      endAtMs: Math.max(nowMs, item.endAtMs) + 15 * 60_000,
                    }
                  : item,
              )
            : curr.filter((item) => item.id !== reminder.id);
      lastRemindersSigRef.current = remindersSignature(optimisticNext);
      return optimisticNext;
    });

    const restoreItem = () => {
      setReminders((curr) => {
        const exists = curr.some((item) => item.id === reminder.id);
        const restored = exists
          ? curr.map((item) => (item.id === reminder.id ? reminder : item))
          : [...curr, reminder].sort((a, b) => a.startAtMs - b.startAtMs);
        lastRemindersSigRef.current = remindersSignature(restored);
        return restored;
      });
    };

    if (actionType === "task_okie" || actionType === "task_confirm_done") {
      haptics.success();
    } else {
      haptics.tick();
    }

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
        readonly reminder?: PendingTaskReminderItem;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !data?.ok) {
        restoreItem();
        haptics.warning();
        toast.error(data?.error?.message ?? "Không thể gửi xác nhận lúc này.");
        return;
      }

      if (data.reminder) {
        setReminders((curr) => {
          const next =
            data.reminder!.status === "confirmed" ||
            data.reminder!.status === "dismissed"
              ? curr.filter((r) => r.id !== reminder.id)
              : curr.map((r) => (r.id === reminder.id ? data.reminder! : r));
          lastRemindersSigRef.current = remindersSignature(next);
          return next;
        });
      }

      if (actionType === "task_confirm_done") {
        void foregroundSyncEngine.flushOutbox("sse-push");
      }
    } catch {
      restoreItem();
      haptics.warning();
      toast.error("Mất kết nối máy chủ.");
    } finally {
      busyIdsRef.current.delete(reminder.id);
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
      {donePrompts.map((item) => (
        <section
          key={item.id}
          className="rounded-[22px] border border-emerald-500/35 bg-surface-solid p-3.5 shadow-sm"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10.5px] font-extrabold text-emerald-700 dark:text-emerald-300">
                  <Check className="h-3 w-3" />
                  <span>Hết giờ · {ENTITY_KIND_LABELS[item.entityKind]}</span>
                </span>
                <span className="tanage-tabular font-mono text-[11px] font-bold text-text-muted">
                  {item.startTimeHm} ({item.durationMin}p)
                </span>
              </div>
              <p className="mt-1.5 text-[14px] leading-snug font-extrabold text-text-main">
                {item.title}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleTaskAction(item, "task_dismiss")}
              aria-label="Đóng"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-muted hover:text-text-main"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void handleTaskAction(item, "task_confirm_done")}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96"
            >
              <Check className="h-4 w-4" />
              <span>Xong</span>
            </button>
            <button
              type="button"
              onClick={() => void handleTaskAction(item, "task_extend")}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-alert-coral px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96"
            >
              <Clock3 className="h-4 w-4" />
              <span>+15p</span>
            </button>
          </div>
        </section>
      ))}

      {/* 2. Upcoming Pre-Reminder ACK Cards (Green Okie / Red Hoãn) */}
      {preAckPrompts.map((item) => (
        <section
          key={item.id}
          className="rounded-[22px] border border-primary/30 bg-surface-solid p-3.5 shadow-sm"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[10.5px] font-extrabold text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
                  <BellRing className="h-3 w-3" />
                  <span>{ENTITY_KIND_LABELS[item.entityKind]}</span>
                </span>
                <span className="tanage-tabular font-mono text-[11.5px] font-bold text-primary dark:text-accent-lime">
                  {item.startTimeHm} · {item.durationMin}p
                </span>
              </div>
              <p className="mt-1.5 text-[14px] leading-snug font-extrabold text-text-main">
                {item.title}
              </p>
            </div>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void handleTaskAction(item, "task_okie")}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96"
            >
              <Check className="h-4 w-4" />
              <span>Okie</span>
            </button>
            <button
              type="button"
              onClick={() => void handleTaskAction(item, "task_snooze")}
              className="tanage-chrome flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl bg-alert-coral px-3 text-[13px] font-extrabold text-white shadow-xs active:scale-96"
            >
              <Clock3 className="h-4 w-4" />
              <span>Hoãn</span>
            </button>
          </div>
        </section>
      ))}

      {/* 3. Hydration Quick-Select Card (Sky-Blue Text & Instant Remaining Subtraction) */}
      {shouldShowHydrationCard && (
        <section className="rounded-[22px] border border-sky-500/35 bg-surface-solid p-3.5 shadow-sm">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-1.5 text-[13px] font-extrabold text-sky-600 dark:text-sky-400">
                <Droplets className="h-4 w-4 shrink-0" />
                <span>
                  Uống nước
                  {serverWater?.activeCheckpointHm
                    ? ` · ${serverWater.activeCheckpointHm}`
                    : ""}
                </span>
              </p>
              <p className="tanage-tabular mt-1 text-[13px] font-bold text-sky-600 dark:text-sky-300">
                Còn {liveRemainingMl} ml{" "}
                <span className="font-medium text-text-muted">
                  ({liveWaterMl}/{effectiveTargetMl} ml)
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                if (hydrationKey) updateDismissedHydrationKey(hydrationKey);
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
                className="tanage-chrome tanage-tabular min-h-[40px] rounded-xl border border-sky-500/35 bg-sky-500/10 text-[12.5px] font-extrabold text-sky-600 active:scale-95 disabled:opacity-60 dark:text-sky-400"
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
                Mức khác
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
});
