import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { FocusContextKind, PomodoroStatus } from "@/types/domain";
import { getTodayDateKeyVN } from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import { tanageQueryClient } from "@/queries/query-client";
import { tanageKeys } from "@/queries/query-keys";
import { routineRepo } from "@/repositories/routine-repo";
import { tanageRealtimeClient } from "@/sync/realtime-client";

export const POMODORO_STORAGE_KEY = "tanage:v3:pomodoro";
const POMO_CREDIT_LOCK_NAME = "tanage:pomo-credit";

export interface PomodoroFocusContext {
  readonly contextKind: FocusContextKind;
  readonly contextId?: string | null;
  readonly contextLabel: string;
}

export interface PomodoroPersistedState {
  readonly sessionId: string | null;
  readonly status: PomodoroStatus;
  readonly durationSec: number;
  readonly endAtEpochMs: number | null;
  readonly pausedRemainingSec: number;
  readonly focusLabel: string;
  readonly focusContextKind: FocusContextKind;
  readonly focusContextId: string | null;
  readonly startedDateKey: string | null;
  readonly lastCreditedSessionId: string | null;
}

export interface PomodoroCreditResult {
  readonly completed: boolean;
  readonly minutesCredited: number;
}

export interface PomodoroStore extends PomodoroPersistedState {
  readonly setFocusContext: (ctx: PomodoroFocusContext) => void;
  readonly startSession: (
    durationMin: number,
    focusLabel?: string,
    context?: PomodoroFocusContext,
  ) => void;
  readonly pauseSession: () => void;
  readonly resumeSession: () => void;
  readonly addMinutes: (deltaMin: number) => void;
  readonly resetSession: () => void;
  readonly resetForAccountPurge: () => void;
  readonly getRemainingSec: (nowMs?: number) => number;
  readonly reconcileAndCreditIfCompleted: (
    nowMs?: number,
  ) => Promise<PomodoroCreditResult>;
  readonly completeSessionEarly: (
    nowMs?: number,
  ) => Promise<PomodoroCreditResult>;
}

const DEFAULT_DURATION_SEC = 25 * 60;

const INITIAL_POMODORO_STATE: PomodoroPersistedState = {
  sessionId: null,
  status: "idle",
  durationSec: DEFAULT_DURATION_SEC,
  endAtEpochMs: null,
  pausedRemainingSec: DEFAULT_DURATION_SEC,
  focusLabel: "Tự học",
  focusContextKind: "free",
  focusContextId: null,
  startedDateKey: null,
  lastCreditedSessionId: null,
};

let ramCreditLock: Promise<unknown> = Promise.resolve();

async function runWithPomoCreditLock<T>(work: () => Promise<T>): Promise<T> {
  if (
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function"
  ) {
    return navigator.locks.request(POMO_CREDIT_LOCK_NAME, work);
  }

  const next = ramCreditLock.then(work, work);
  ramCreditLock = next.catch(() => undefined);
  return next;
}

/**
 * Registers or cancels the server-side Cloudflare Worker Cron alarm so a
 * lock-screen push notification fires even if the user closes Tanage completely.
 */
function syncServerPomodoroAlarm(
  state: Pick<
    PomodoroPersistedState,
    "status" | "sessionId" | "focusLabel" | "durationSec" | "endAtEpochMs"
  >,
): void {
  if (typeof fetch !== "function" || typeof window === "undefined") return;

  if (
    state.status === "running" &&
    state.sessionId &&
    state.endAtEpochMs &&
    state.endAtEpochMs > Date.now()
  ) {
    void fetch("/api/v1/pomodoro/alarm", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: state.sessionId,
        focusLabel: state.focusLabel || "Tập trung sâu",
        durationMin: Math.max(1, Math.round(state.durationSec / 60)),
        endAtEpochMs: state.endAtEpochMs,
      }),
    }).catch(() => undefined);
    return;
  }

  void fetch("/api/v1/pomodoro/alarm", {
    method: "DELETE",
    credentials: "include",
  }).catch(() => undefined);
}

function broadcastPomodoroStateSnapshot(
  state: Pick<
    PomodoroPersistedState,
    | "status"
    | "sessionId"
    | "focusLabel"
    | "durationSec"
    | "endAtEpochMs"
    | "pausedRemainingSec"
  >,
): void {
  syncServerPomodoroAlarm(state);

  if (state.status === "idle") {
    void tanageRealtimeClient.broadcastActiveFocus(null);
    return;
  }

  const nowMs = Date.now();
  const remainingSec =
    state.status === "running" && state.endAtEpochMs !== null
      ? Math.max(0, Math.ceil((state.endAtEpochMs - nowMs) / 1000))
      : Math.max(0, state.pausedRemainingSec);

  void tanageRealtimeClient.broadcastActiveFocus({
    focusLabel: state.focusLabel || "Tập trung sâu",
    status: state.status,
    endAtEpochMs: state.status === "running" ? state.endAtEpochMs : null,
    remainingSec,
    updatedAt: nowMs,
  });
}

export const usePomodoroStore = create<PomodoroStore>()(
  persist(
    (set, get) => ({
      ...INITIAL_POMODORO_STATE,

      setFocusContext: (ctx) =>
        set({
          focusContextKind: ctx.contextKind,
          focusContextId: ctx.contextId ?? null,
          focusLabel: ctx.contextLabel.trim() || "Tự học",
        }),

      startSession: (durationMin, focusLabel, context) => {
        const safeMin = Math.max(1, Math.min(180, Math.round(durationMin)));
        const durationSec = safeMin * 60;
        const nowMs = Date.now();
        const startedDateKey = getTodayDateKeyVN(new Date(nowMs));
        const sessionId = createSafeId("pomo");
        const prev = get();
        const nextKind = context?.contextKind ?? prev.focusContextKind ?? "free";
        const nextId =
          context !== undefined ? (context.contextId ?? null) : prev.focusContextId;
        const nextLabel =
          (context?.contextLabel ?? focusLabel ?? prev.focusLabel).trim() ||
          "Tự học";

        set({
          sessionId,
          status: "running",
          durationSec,
          endAtEpochMs: nowMs + durationSec * 1000,
          pausedRemainingSec: durationSec,
          focusLabel: nextLabel,
          focusContextKind: nextKind,
          focusContextId: nextId,
          startedDateKey,
        });
        broadcastPomodoroStateSnapshot(get());
      },

      pauseSession: () => {
        const state = get();
        if (state.status !== "running" || state.endAtEpochMs === null) {
          return;
        }
        const remaining = Math.max(
          1,
          Math.ceil((state.endAtEpochMs - Date.now()) / 1000),
        );
        set({
          status: "paused",
          endAtEpochMs: null,
          pausedRemainingSec: remaining,
        });
        broadcastPomodoroStateSnapshot(get());
      },

      resumeSession: () => {
        const state = get();
        if (state.status !== "paused") return;
        const remaining = Math.max(1, state.pausedRemainingSec);
        set({
          status: "running",
          endAtEpochMs: Date.now() + remaining * 1000,
        });
        broadcastPomodoroStateSnapshot(get());
      },

      addMinutes: (deltaMin) => {
        const deltaSec = Math.round(deltaMin) * 60;
        const nowMs = Date.now();
        const state = get();

        if (state.status === "running" && state.endAtEpochMs !== null) {
          const nextDuration = Math.max(60, state.durationSec + deltaSec);
          const nextEnd = Math.max(
            nowMs + 60_000,
            state.endAtEpochMs + deltaSec * 1000,
          );
          set({
            durationSec: nextDuration,
            endAtEpochMs: nextEnd,
          });
          broadcastPomodoroStateSnapshot(get());
          return;
        }

        const nextDuration = Math.max(60, state.durationSec + deltaSec);
        const nextPaused = Math.max(60, state.pausedRemainingSec + deltaSec);
        set({
          durationSec: nextDuration,
          pausedRemainingSec: nextPaused,
        });
        if (state.status === "paused") {
          broadcastPomodoroStateSnapshot(get());
        }
      },

      resetSession: () => {
        const state = get();
        set({
          sessionId: null,
          status: "idle",
          endAtEpochMs: null,
          pausedRemainingSec: state.durationSec,
          startedDateKey: null,
        });
        broadcastPomodoroStateSnapshot(get());
      },

      resetForAccountPurge: () => {
        set({ ...INITIAL_POMODORO_STATE });
        if (typeof window !== "undefined") {
          try {
            window.localStorage.removeItem(POMODORO_STORAGE_KEY);
          } catch {
            // Ignore
          }
        }
      },

      getRemainingSec: (nowMs = Date.now()) => {
        const state = get();
        if (state.status === "running" && state.endAtEpochMs !== null) {
          return Math.max(0, Math.ceil((state.endAtEpochMs - nowMs) / 1000));
        }
        return Math.max(0, state.pausedRemainingSec);
      },

      reconcileAndCreditIfCompleted: async (nowMs = Date.now()) => {
        const initial = get();
        if (
          initial.status !== "running" ||
          initial.endAtEpochMs === null ||
          nowMs < initial.endAtEpochMs
        ) {
          return { completed: false, minutesCredited: 0 };
        }

        return runWithPomoCreditLock(async (): Promise<PomodoroCreditResult> => {
          const current = get();
          if (
            current.status !== "running" ||
            current.endAtEpochMs === null ||
            Date.now() < current.endAtEpochMs
          ) {
            return { completed: false, minutesCredited: 0 };
          }

          const targetSessionId = current.sessionId ?? createSafeId("pomo");
          const targetDateKey =
            current.startedDateKey ?? getTodayDateKeyVN(new Date());
          const creditMinutes = Math.max(
            1,
            Math.round(current.durationSec / 60),
          );

          let minutesAdded = 0;
          if (targetSessionId !== current.lastCreditedSessionId) {
            const creditOutcome = await routineRepo.creditCompletedFocusMinutes(
              targetDateKey,
              creditMinutes,
              targetSessionId,
              {
                contextKind: current.focusContextKind ?? "free",
                contextId: current.focusContextId ?? undefined,
                contextLabel: current.focusLabel || "Tự học",
              },
            );
            minutesAdded = creditOutcome.minutesAdded;
          }

          set({
            sessionId: null,
            status: "idle",
            endAtEpochMs: null,
            pausedRemainingSec: current.durationSec,
            startedDateKey: null,
            lastCreditedSessionId: targetSessionId,
          });
          broadcastPomodoroStateSnapshot(get());

          if (minutesAdded > 0) {
            await tanageQueryClient.invalidateQueries({
              queryKey: tanageKeys.routine.all,
            });
          }

          return {
            completed: true,
            minutesCredited: minutesAdded,
          };
        });
      },

      completeSessionEarly: async (nowMs = Date.now()) => {
        return runWithPomoCreditLock(async (): Promise<PomodoroCreditResult> => {
          const current = get();
          if (current.status === "idle") {
            return { completed: false, minutesCredited: 0 };
          }

          const remainingSec =
            current.status === "running" && current.endAtEpochMs !== null
              ? Math.max(0, Math.ceil((current.endAtEpochMs - nowMs) / 1000))
              : current.pausedRemainingSec;
          const elapsedSec = Math.max(60, current.durationSec - remainingSec);
          const creditMinutes = Math.max(1, Math.round(elapsedSec / 60));
          const targetSessionId = current.sessionId ?? createSafeId("pomo");
          const targetDateKey =
            current.startedDateKey ?? getTodayDateKeyVN(new Date(nowMs));

          let minutesAdded = 0;
          if (targetSessionId !== current.lastCreditedSessionId) {
            const creditOutcome = await routineRepo.creditCompletedFocusMinutes(
              targetDateKey,
              creditMinutes,
              targetSessionId,
              {
                contextKind: current.focusContextKind ?? "free",
                contextId: current.focusContextId ?? undefined,
                contextLabel: current.focusLabel || "Tự học",
              },
            );
            minutesAdded = creditOutcome.minutesAdded;
          }

          set({
            sessionId: null,
            status: "idle",
            endAtEpochMs: null,
            pausedRemainingSec: current.durationSec,
            startedDateKey: null,
            lastCreditedSessionId: targetSessionId,
          });
          broadcastPomodoroStateSnapshot(get());

          if (minutesAdded > 0) {
            await tanageQueryClient.invalidateQueries({
              queryKey: tanageKeys.routine.all,
            });
          }

          return {
            completed: true,
            minutesCredited: minutesAdded,
          };
        });
      },
    }),
    {
      name: POMODORO_STORAGE_KEY,
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state): PomodoroPersistedState => ({
        sessionId: state.sessionId,
        status: state.status,
        durationSec: state.durationSec,
        endAtEpochMs: state.endAtEpochMs,
        pausedRemainingSec: state.pausedRemainingSec,
        focusLabel: state.focusLabel,
        focusContextKind: state.focusContextKind,
        focusContextId: state.focusContextId,
        startedDateKey: state.startedDateKey,
        lastCreditedSessionId: state.lastCreditedSessionId,
      }),
    },
  ),
);

export function startPomodoroVisibilityBridge(
  onAutoCompleted?: (minutesCredited: number) => void,
): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }

  const triggerCheck = () => {
    void usePomodoroStore
      .getState()
      .reconcileAndCreditIfCompleted(Date.now())
      .then((res) => {
        if (res.completed && res.minutesCredited > 0) {
          onAutoCompleted?.(res.minutesCredited);
        }
      })
      .catch(() => undefined);
  };

  const onVisibility = () => {
    if (document.visibilityState === "visible") {
      triggerCheck();
    }
  };

  const onPageShow = () => {
    triggerCheck();
  };

  const unsubConnected = tanageRealtimeClient.onConnected(() => {
    const state = usePomodoroStore.getState();
    if (state.status !== "idle") {
      broadcastPomodoroStateSnapshot(state);
    }
  });

  triggerCheck();
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", onPageShow);

  return () => {
    unsubConnected();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onPageShow);
  };
}
