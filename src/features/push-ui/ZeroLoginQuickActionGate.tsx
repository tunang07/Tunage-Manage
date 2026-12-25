import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, Clock3, Droplets, Loader2, X } from "lucide-react";
import { haptics } from "@/lib/haptics";
import {
  QUICK_ACTION_OPEN_EVENT,
  QUICK_ACTION_SYNC_EVENT,
  QUICK_HYDRATION_VOLUMES_ML,
  type QuickActionOpenDetail,
  type QuickActionSyncDetail,
} from "@/features/push-ui/quick-action-events";
import type { SwPushQuickActionMessage } from "@/pwa/pwa-types";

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
  readonly alreadyHandled?: boolean;
  readonly handledLabel?: string;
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

interface QuickActionSession {
  readonly token: string;
  readonly autoAction?: string;
}

function readQuickActionFromUrl(search = typeof window !== "undefined" ? window.location.search : ""): QuickActionSession | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const raw = params.get("quickAction")?.trim();
  if (!raw || raw.length <= 10) return null;
  const autoAction = params.get("do")?.trim() || undefined;
  return { token: raw, autoAction };
}

function stripQuickActionFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("quickAction") && !url.searchParams.has("do")) return;
  url.searchParams.delete("quickAction");
  url.searchParams.delete("do");
  const cleanSearch = url.searchParams.toString();
  const nextUrl = `${url.pathname}${cleanSearch ? `?${cleanSearch}` : ""}${url.hash}`;
  window.history.replaceState(window.history.state, "", nextUrl);
}

function dispatchQuickActionSync(detail: QuickActionSyncDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<QuickActionSyncDetail>(QUICK_ACTION_SYNC_EVENT, { detail }),
  );
}

function resolveAutoActionPayload(
  autoAction: string,
  context: QuickContextState,
): {
  readonly body: Record<string, unknown>;
  readonly resolveLabel: (data: Record<string, unknown>) => string;
  readonly needsPull: boolean;
} | null {
  if (context.kind === "hydration" && autoAction.startsWith("water_")) {
    const vol = Number.parseInt(autoAction.slice("water_".length), 10);
    if (Number.isFinite(vol) && vol >= 30 && vol <= 2000) {
      return {
        body: { type: "water_log", volumeMl: vol, dateKey: context.dateKey },
        resolveLabel: (res) => {
          const rem = Math.max(0, Number(res.remainingMl ?? 0));
          return rem > 0 ? `Còn ${rem} ml` : "Đủ mục tiêu";
        },
        needsPull: true,
      };
    }
  }
  if (context.kind === "task_pre" && !context.alreadyHandled) {
    if (autoAction === "task_okie") {
      return {
        body: { type: "task_okie", reminderId: context.reminder.id },
        resolveLabel: () => "Okie",
        needsPull: false,
      };
    }
    if (autoAction === "task_snooze") {
      return {
        body: { type: "task_snooze", reminderId: context.reminder.id },
        resolveLabel: (res) => (res.dismissed ? "Đã bỏ qua" : "Hoãn 10p"),
        needsPull: false,
      };
    }
  }
  if (context.kind === "task_done" && !context.alreadyHandled) {
    if (autoAction === "task_confirm_done") {
      return {
        body: { type: "task_confirm_done", reminderId: context.reminder.id },
        resolveLabel: () => "Đã xong",
        needsPull: true,
      };
    }
    if (autoAction === "task_extend_15" || autoAction === "task_extend") {
      return {
        body: {
          type: "task_extend",
          reminderId: context.reminder.id,
          extraMinutes: 15,
        },
        resolveLabel: () => "+15 phút",
        needsPull: false,
      };
    }
  }
  return null;
}

/**
 * Mounts BEFORE `AppLockGuard` / `LoginUI` so tapping an OS push notification
 * (especially on iOS Safari PWA where lock-screen action buttons are blocked by Apple)
 * shows a minimal, zero-login 1-tap action card immediately without requiring sign-in or PIN.
 *
 * Performance invariant:
 * - On cold launch with `?quickAction=...`, skips mounting heavy `{children}` until `Mở app`.
 * - Once `{children}` has mounted, NEVER unmounts `{children}` — renders as a lightweight
 *   `fixed inset-0` overlay on top so dismissing returns in 0ms with zero app/Dexie reboot.
 */
export function ZeroLoginQuickActionGate({
  children,
}: {
  readonly children: ReactNode;
}) {
  const [session, setSession] = useState<QuickActionSession | null>(() =>
    readQuickActionFromUrl(),
  );
  // True once normal app children have ever mounted (prevents expensive unmount/remount lag)
  const [childrenMounted, setChildrenMounted] = useState<boolean>(
    () => readQuickActionFromUrl() === null,
  );
  const [loading, setLoading] = useState(false);
  const [context, setContext] = useState<QuickContextState | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [doneLabel, setDoneLabel] = useState<string | null>(null);
  const [customMlOpen, setCustomMlOpen] = useState(false);
  const [customMl, setCustomMl] = useState("200");

  const autoDismissTimerRef = useRef<number | null>(null);
  const autoExecutedTokenRef = useRef<string | null>(null);

  const clearAutoDismiss = useCallback(() => {
    if (autoDismissTimerRef.current !== null) {
      window.clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = null;
    }
  }, []);

  const openSession = useCallback(
    (next: QuickActionSession) => {
      clearAutoDismiss();
      autoExecutedTokenRef.current = null;
      setDoneLabel(null);
      setErrorMsg(null);
      setCustomMlOpen(false);
      setSession(next);
    },
    [clearAutoDismiss],
  );

  // Listen for SW postMessage, AppShell launchQueue bridge, and URL popstate
  useEffect(() => {
    const onSwMessage = (event: MessageEvent<unknown>) => {
      const raw = event.data as Partial<SwPushQuickActionMessage> | null;
      if (
        raw?.type === "TANAGE_PUSH_QUICK_ACTION" &&
        typeof raw.actionToken === "string" &&
        raw.actionToken.length > 10
      ) {
        openSession({
          token: raw.actionToken,
          autoAction:
            typeof raw.autoAction === "string" ? raw.autoAction : undefined,
        });
      }
    };

    const onCustomOpen = (event: Event) => {
      const detail = (event as CustomEvent<QuickActionOpenDetail>).detail;
      if (detail?.token && detail.token.length > 10) {
        openSession({ token: detail.token, autoAction: detail.autoAction });
      }
    };

    const onUrlChange = () => {
      const fromUrl = readQuickActionFromUrl();
      if (fromUrl) {
        openSession(fromUrl);
      }
    };

    window.addEventListener(QUICK_ACTION_OPEN_EVENT, onCustomOpen);
    window.addEventListener("popstate", onUrlChange);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", onSwMessage);
    }
    return () => {
      clearAutoDismiss();
      window.removeEventListener(QUICK_ACTION_OPEN_EVENT, onCustomOpen);
      window.removeEventListener("popstate", onUrlChange);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", onSwMessage);
      }
    };
  }, [clearAutoDismiss, openSession]);

  const dismissOverlay = useCallback(
    (enterAppIfCold: boolean) => {
      clearAutoDismiss();
      stripQuickActionFromUrl();
      setSession(null);
      setContext(null);
      setDoneLabel(null);
      setErrorMsg(null);
      if (enterAppIfCold && !childrenMounted) {
        setChildrenMounted(true);
      }
      if (childrenMounted) {
        dispatchQuickActionSync({ refreshReminders: true });
      }
    },
    [childrenMounted, clearAutoDismiss],
  );

  const submitAction = useCallback(
    async (
      tokenToUse: string,
      body: Record<string, unknown>,
      resolveLabel: (data: Record<string, unknown>) => string,
      needsPull = false,
    ) => {
      if (!tokenToUse || busy) return;
      setBusy(true);
      try {
        const res = await fetch("/api/v1/push/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, actionToken: tokenToUse }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        if (!res.ok || !data.ok) {
          haptics.warning();
          setErrorMsg(
            (data.error as { readonly message?: string } | undefined)
              ?.message ?? "Thao tác thất bại",
          );
          return;
        }
        // Immediately clean URL so swiping home on iOS never traps the user on this card
        stripQuickActionFromUrl();
        haptics.success();
        setDoneLabel(resolveLabel(data));

        if (childrenMounted) {
          dispatchQuickActionSync({
            needsPull,
            refreshReminders: true,
          });
          clearAutoDismiss();
          autoDismissTimerRef.current = window.setTimeout(() => {
            autoDismissTimerRef.current = null;
            setSession(null);
            setContext(null);
            setDoneLabel(null);
            setErrorMsg(null);
          }, 850);
        }
      } catch {
        haptics.warning();
        setErrorMsg("Mất kết nối mạng");
      } finally {
        setBusy(false);
      }
    },
    [busy, childrenMounted, clearAutoDismiss],
  );

  // Fetch zero-login quick context whenever session changes
  useEffect(() => {
    if (!session) {
      setContext(null);
      setErrorMsg(null);
      setDoneLabel(null);
      return undefined;
    }

    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setDoneLabel(null);

    void fetch(
      `/api/v1/push/quick-context?token=${encodeURIComponent(session.token)}`,
      {
        method: "GET",
        cache: "no-store",
      },
    )
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as
          | ({
              readonly ok?: boolean;
              readonly error?: { readonly message?: string };
            } & Partial<QuickContextState>)
          | null;
        if (cancelled) return;
        if (!res.ok || !data?.ok || !data.kind) {
          stripQuickActionFromUrl();
          setErrorMsg(data?.error?.message ?? "Liên kết đã hết hạn");
          setContext(null);
          return;
        }

        const loaded = data as QuickContextState;
        setContext(loaded);

        if (loaded.kind !== "hydration" && loaded.alreadyHandled) {
          stripQuickActionFromUrl();
          setDoneLabel(loaded.handledLabel ?? "Đã xác nhận");
          return;
        }

        if (
          session.autoAction &&
          autoExecutedTokenRef.current !== `${session.token}:${session.autoAction}`
        ) {
          const spec = resolveAutoActionPayload(session.autoAction, loaded);
          if (spec) {
            autoExecutedTokenRef.current = `${session.token}:${session.autoAction}`;
            void submitAction(
              session.token,
              spec.body,
              spec.resolveLabel,
              spec.needsPull,
            );
          }
        }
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
  }, [session, submitAction]);

  const cardBody = session ? (
    <div
      role="dialog"
      aria-modal="true"
      className="w-full max-w-[360px] rounded-[28px] border border-border-glass bg-surface-solid p-5 shadow-2xl"
    >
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
          {childrenMounted ? (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                dismissOverlay(false);
              }}
              className="tanage-chrome min-h-[44px] w-full rounded-2xl border border-border-glass bg-surface-subtle text-[13.5px] font-bold text-text-main active:scale-96"
            >
              Đóng
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                dismissOverlay(true);
              }}
              className="tanage-chrome min-h-[44px] w-full rounded-2xl bg-accent-lime text-[13.5px] font-extrabold text-accent-lime-foreground active:scale-96"
            >
              Mở app
            </button>
          )}
        </div>
      ) : errorMsg || !context ? (
        <div className="space-y-4 py-2 text-center">
          <p className="text-[14px] font-bold text-text-main">
            {errorMsg ?? "Không tìm thấy mục này"}
          </p>
          <button
            type="button"
            onClick={() => dismissOverlay(true)}
            className="tanage-chrome min-h-[44px] w-full rounded-2xl bg-accent-lime text-[13.5px] font-extrabold text-accent-lime-foreground active:scale-96"
          >
            {childrenMounted ? "Đóng" : "Mở app"}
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
              onClick={() => dismissOverlay(true)}
              aria-label="Đóng"
              className="flex h-8 w-8 items-center justify-center rounded-xl text-text-muted hover:text-text-main"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {QUICK_HYDRATION_VOLUMES_ML.map((ml) => (
              <button
                key={ml}
                type="button"
                disabled={busy}
                onClick={() =>
                  void submitAction(
                    session.token,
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
                      session.token,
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
                Hết giờ · {context.reminder.startTimeHm} (
                {context.reminder.durationMin}p)
              </p>
              <p className="mt-1 text-[17px] leading-snug font-extrabold text-text-main">
                {context.reminder.title}
              </p>
            </div>
            <button
              type="button"
              onClick={() => dismissOverlay(true)}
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
                  session.token,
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
                  session.token,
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
              onClick={() => dismissOverlay(true)}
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
                  session.token,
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
                  session.token,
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
  ) : null;

  return (
    <>
      {childrenMounted ? children : null}
      {session && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget && childrenMounted && !busy) {
              dismissOverlay(false);
            }
          }}
          className={
            childrenMounted
              ? "fixed inset-0 z-[100] flex items-center justify-center bg-black/55 p-5"
              : "tanage-ambient-canvas fixed inset-0 z-[100] flex min-h-dvh w-full items-center justify-center p-5"
          }
        >
          {cardBody}
        </div>
      )}
    </>
  );
}
