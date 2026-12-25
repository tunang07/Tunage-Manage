import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Check, Clock3, Droplets, Loader2, X } from "lucide-react";
import { haptics } from "@/lib/haptics";
import { HYDRATION_QUICK_VOLUMES_ML } from "@/lib/health-engine";
import { REMINDERS_REFRESH_EVENT } from "@/features/push-ui/InteractiveReminderBanner";
import type { SwPushQuickActionMessage } from "@/pwa/pwa-types";
import { foregroundSyncEngine } from "@/sync/foreground-sync";

interface QuickWaterContext {
  readonly kind: "hydration";
  readonly dateKey: string;
  readonly water: {
    readonly currentMl: number;
    readonly targetMl: number;
    readonly remainingMl: number;
  };
}

interface QuickTaskContext {
  readonly kind: "task_pre" | "task_done";
  readonly reminder: {
    readonly id: string;
    readonly entityKind: "timeBlock" | "course" | "tutoringSession";
    readonly title: string;
    readonly startTimeHm: string;
    readonly durationMin: number;
    readonly status: string;
    readonly snoozeCount: number;
  };
}

type QuickContextState = QuickWaterContext | QuickTaskContext;

function readQuickActionTokenFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("quickAction")?.trim();
  return raw && raw.length > 10 ? raw : null;
}

function stripQuickActionFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("quickAction")) return;
  url.searchParams.delete("quickAction");
  const cleanSearch = url.searchParams.toString();
  const nextUrl = `${url.pathname}${cleanSearch ? `?${cleanSearch}` : ""}${url.hash}`;
  window.history.replaceState(window.history.state, "", nextUrl);
}

/**
 * Mounts BEFORE `AppLockGuard` / `LoginUI` so tapping an OS push notification
 * (especially on iOS Safari PWA where lock-screen action buttons are blocked by Apple)
 * shows a minimal, zero-login 1-tap action card immediately without requiring sign-in or PIN.
 */
export function ZeroLoginQuickActionGate({
  children,
}: {
  readonly children: ReactNode;
}) {
  const [token, setToken] = useState<string | null>(() =>
    readQuickActionTokenFromUrl(),
  );
  const [loading, setLoading] = useState(false);
  const [context, setContext] = useState<QuickContextState | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [doneLabel, setDoneLabel] = useState<string | null>(null);
  const [customMlOpen, setCustomMlOpen] = useState(false);
  const [customMl, setCustomMl] = useState("200");

  useEffect(() => {
    const onSwMessage = (event: MessageEvent<unknown>) => {
      const raw = event.data as Partial<SwPushQuickActionMessage> | null;
      if (
        raw?.type === "TANAGE_PUSH_QUICK_ACTION" &&
        typeof raw.actionToken === "string" &&
        raw.actionToken.length > 10
      ) {
        setDoneLabel(null);
        setErrorMsg(null);
        setCustomMlOpen(false);
        setToken(raw.actionToken);
      }
    };
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", onSwMessage);
      return () => {
        navigator.serviceWorker.removeEventListener("message", onSwMessage);
      };
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (!token) {
      setContext(null);
      setErrorMsg(null);
      setDoneLabel(null);
      return undefined;
    }

    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setDoneLabel(null);

    void fetch(`/api/v1/push/quick-context?token=${encodeURIComponent(token)}`, {
      method: "GET",
      cache: "no-store",
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as
          | ({ readonly ok?: boolean; readonly error?: { readonly message?: string } } & Partial<QuickContextState>)
          | null;
        if (cancelled) return;
        if (!res.ok || !data?.ok || !data.kind) {
          setErrorMsg(data?.error?.message ?? "Liên kết đã hết hạn");
          setContext(null);
          return;
        }
        setContext(data as QuickContextState);
      })
      .catch(() => {
        if (!cancelled) {
          setErrorMsg("Không có kết nối mạng");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleEnterApp = useCallback(() => {
    stripQuickActionFromUrl();
    setToken(null);
    setContext(null);
    setDoneLabel(null);
    setErrorMsg(null);
    window.dispatchEvent(new Event(REMINDERS_REFRESH_EVENT));
    void foregroundSyncEngine.flushOutbox("sse-push");
  }, []);

  const submitAction = useCallback(
    async (
      body: Record<string, unknown>,
      resolveLabel: (data: Record<string, unknown>) => string,
      needsPull = false,
    ) => {
      if (!token || busy) return;
      setBusy(true);
      try {
        const res = await fetch("/api/v1/push/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, actionToken: token }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok || !data.ok) {
          haptics.warning();
          setErrorMsg(
            (data.error as { readonly message?: string } | undefined)?.message ??
              "Thao tác thất bại",
          );
          return;
        }
        haptics.success();
        setDoneLabel(resolveLabel(data));
        window.dispatchEvent(new Event(REMINDERS_REFRESH_EVENT));
        if (needsPull) {
          void foregroundSyncEngine.flushOutbox("sse-push");
        }
      } catch {
        haptics.warning();
        setErrorMsg("Mất kết nối mạng");
      } finally {
        setBusy(false);
      }
    },
    [busy, token],
  );

  if (!token) {
    return <>{children}</>;
  }

  return (
    <div className="tanage-ambient-canvas flex min-h-dvh w-full items-center justify-center p-5">
      <div className="tanage-glass-card w-full max-w-[360px] rounded-[28px] border border-border-glass bg-surface-solid p-5 shadow-2xl">
        {loading ? (
          <div className="flex flex-col items-center justify-center gap-3 py-8">
            <Loader2 className="h-6 w-6 animate-spin text-primary dark:text-accent-lime" />
          </div>
        ) : doneLabel ? (
          <div className="space-y-4 py-2 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-500">
              <Check className="h-6 w-6" />
            </div>
            <p className="tanage-tabular text-[17px] font-extrabold text-text-main">
              {doneLabel}
            </p>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  stripQuickActionFromUrl();
                  window.close();
                  handleEnterApp();
                }}
                className="tanage-chrome min-h-[44px] rounded-2xl border border-border-glass bg-surface-subtle text-[13.5px] font-bold text-text-main active:scale-96"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  handleEnterApp();
                }}
                className="tanage-chrome min-h-[44px] rounded-2xl bg-accent-lime text-[13.5px] font-extrabold text-accent-lime-foreground active:scale-96"
              >
                Mở app
              </button>
            </div>
          </div>
        ) : errorMsg || !context ? (
          <div className="space-y-4 py-2 text-center">
            <p className="text-[14px] font-bold text-text-main">
              {errorMsg ?? "Không tìm thấy mục này"}
            </p>
            <button
              type="button"
              onClick={handleEnterApp}
              className="tanage-chrome min-h-[44px] w-full rounded-2xl bg-accent-lime text-[13.5px] font-extrabold text-accent-lime-foreground active:scale-96"
            >
              Mở app
            </button>
          </div>
        ) : context.kind === "hydration" ? (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="flex items-center gap-1.5 text-[14px] font-extrabold text-sky-600 dark:text-sky-400">
                  <Droplets className="h-4 w-4" />
                  <span>Uống nước</span>
                </p>
                <p className="tanage-tabular mt-1 text-[20px] font-extrabold text-sky-600 dark:text-sky-300">
                  {context.water.remainingMl > 0
                    ? `Còn ${context.water.remainingMl} ml`
                    : "Đủ mục tiêu"}
                </p>
                <p className="tanage-tabular text-[12px] font-medium text-text-muted">
                  {context.water.currentMl} / {context.water.targetMl} ml
                </p>
              </div>
              <button
                type="button"
                onClick={handleEnterApp}
                aria-label="Đóng"
                className="flex h-8 w-8 items-center justify-center rounded-xl text-text-muted hover:text-text-main"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {HYDRATION_QUICK_VOLUMES_ML.map((ml) => (
                <button
                  key={ml}
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void submitAction(
                      {
                        type: "water_log",
                        volumeMl: ml,
                        dateKey: context.dateKey,
                      },
                      (res) => {
                        const rem = Math.max(0, Number(res.remainingMl ?? 0));
                        return rem > 0 ? `Còn ${rem} ml` : "Đủ mục tiêu";
                      },
                      true,
                    )
                  }
                  className="tanage-chrome tanage-tabular min-h-[48px] rounded-2xl border border-sky-500/35 bg-sky-500/10 text-[15px] font-extrabold text-sky-600 active:scale-96 disabled:opacity-50 dark:text-sky-400"
                >
                  {ml} ml
                </button>
              ))}
            </div>

            {customMlOpen ? (
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={30}
                  max={2000}
                  step={25}
                  inputMode="numeric"
                  value={customMl}
                  onChange={(e) => setCustomMl(e.target.value)}
                  className="tanage-tabular w-full rounded-xl border border-sky-500/35 bg-canvas px-3 py-2 text-[15px] font-bold text-sky-600 focus:border-sky-500 focus:outline-none dark:text-sky-400"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const v = Number.parseInt(customMl, 10);
                    if (Number.isFinite(v) && v >= 30) {
                      void submitAction(
                        {
                          type: "water_log",
                          volumeMl: v,
                          dateKey: context.dateKey,
                        },
                        (res) => {
                          const rem = Math.max(0, Number(res.remainingMl ?? 0));
                          return rem > 0 ? `Còn ${rem} ml` : "Đủ mục tiêu";
                        },
                        true,
                      );
                    }
                  }}
                  className="tanage-chrome min-h-[42px] shrink-0 rounded-xl bg-sky-500 px-4 text-[13.5px] font-extrabold text-white active:scale-96"
                >
                  Ghi
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setCustomMlOpen(true)}
                className="w-full text-center text-[12.5px] font-bold text-sky-600 dark:text-sky-400"
              >
                Mức khác
              </button>
            )}
          </div>
        ) : context.kind === "task_done" ? (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <p className="tanage-tabular font-mono text-[12px] font-bold text-emerald-600 dark:text-emerald-400">
                  Hết giờ · {context.reminder.startTimeHm} ({context.reminder.durationMin}p)
                </p>
                <p className="mt-1 text-[17px] leading-snug font-extrabold text-text-main">
                  {context.reminder.title}
                </p>
              </div>
              <button
                type="button"
                onClick={handleEnterApp}
                aria-label="Đóng"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-text-muted hover:text-text-main"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void submitAction(
                    {
                      type: "task_confirm_done",
                      reminderId: context.reminder.id,
                    },
                    () => "Đã xong",
                    true,
                  )
                }
                className="tanage-chrome flex min-h-[48px] items-center justify-center gap-1.5 rounded-2xl bg-emerald-500 text-[14.5px] font-extrabold text-white active:scale-96 disabled:opacity-50"
              >
                <Check className="h-4 w-4" />
                <span>Xong</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void submitAction(
                    {
                      type: "task_extend",
                      reminderId: context.reminder.id,
                      extraMinutes: 15,
                    },
                    () => "+15 phút",
                  )
                }
                className="tanage-chrome flex min-h-[48px] items-center justify-center gap-1.5 rounded-2xl bg-alert-coral text-[14.5px] font-extrabold text-white active:scale-96 disabled:opacity-50"
              >
                <Clock3 className="h-4 w-4" />
                <span>+15p</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <p className="tanage-tabular font-mono text-[12.5px] font-bold text-primary dark:text-accent-lime">
                  {context.reminder.startTimeHm} · {context.reminder.durationMin}p
                </p>
                <p className="mt-1 text-[17px] leading-snug font-extrabold text-text-main">
                  {context.reminder.title}
                </p>
              </div>
              <button
                type="button"
                onClick={handleEnterApp}
                aria-label="Đóng"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-text-muted hover:text-text-main"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void submitAction(
                    {
                      type: "task_okie",
                      reminderId: context.reminder.id,
                    },
                    () => "Okie",
                  )
                }
                className="tanage-chrome flex min-h-[48px] items-center justify-center gap-1.5 rounded-2xl bg-emerald-500 text-[14.5px] font-extrabold text-white active:scale-96 disabled:opacity-50"
              >
                <Check className="h-4 w-4" />
                <span>Okie</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void submitAction(
                    {
                      type: "task_snooze",
                      reminderId: context.reminder.id,
                    },
                    (res) => (res.dismissed ? "Đã bỏ qua" : "Hoãn 10p"),
                  )
                }
                className="tanage-chrome flex min-h-[48px] items-center justify-center gap-1.5 rounded-2xl bg-alert-coral text-[14.5px] font-extrabold text-white active:scale-96 disabled:opacity-50"
              >
                <Clock3 className="h-4 w-4" />
                <span>Hoãn</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
