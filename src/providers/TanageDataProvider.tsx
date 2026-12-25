import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { AlertTriangle, Database, RefreshCw } from "lucide-react";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import {
  clearVaultToBlankSlate,
  initializeTanageVault,
  resetVaultBootstrapLock,
} from "@/db/seed";
import { getBoundUserId, setBoundUserId } from "@/db/tanage-db";
import { ensurePastDaysSealedAndWeeklyReportReady } from "@/lib/analytics-engine";
import { detectDisplayMode } from "@/pwa/environment";
import { useVietnamClock } from "@/pwa/useVietnamClock";
import { tanageQueryClient } from "@/queries/query-client";
import { tanageKeys } from "@/queries/query-keys";
import { academicsRepo } from "@/repositories/academics-repo";
import { routineRepo } from "@/repositories/routine-repo";
import { tutoringRepo } from "@/repositories/tutoring-repo";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { useNotificationCenterStore } from "@/stores/notification-center-store";
import {
  startPomodoroVisibilityBridge,
  usePomodoroStore,
} from "@/stores/pomodoro-store";
import { useUIShellStore } from "@/stores/ui-shell-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { networkController } from "@/sync/network-controller";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";

type VaultInitPhase = "booting" | "ready" | "error";

interface VaultDiagnosticError {
  readonly code: string;
  readonly headline: string;
  readonly detail: string;
}

function classifyVaultError(error: unknown): VaultDiagnosticError {
  if (isQuotaExceededError(error)) {
    return {
      code: "QuotaExceededError",
      headline: "Bộ nhớ thiết bị đã đầy",
      detail:
        "Trình duyệt không đủ dung lượng trống để mở bộ nhớ Tanage. Hãy giải phóng dung lượng rồi thử lại.",
    };
  }

  if (error instanceof Error) {
    return {
      code: error.name || "StorageError",
      headline: "Không thể mở bộ nhớ ngoại tuyến",
      detail:
        error.message ||
        "Trình duyệt đang chặn bộ nhớ cục bộ (IndexedDB). Hãy thoát chế độ ẩn danh rồi thử lại.",
    };
  }

  return {
    code: "UnknownStorageError",
    headline: "Không thể kết nối bộ nhớ Tanage",
    detail: "Đã xảy ra lỗi khi khởi tạo bộ nhớ ngoại tuyến.",
  };
}

export interface TanageDataProviderProps {
  readonly children: ReactNode;
}

export function TanageDataProvider({ children }: TanageDataProviderProps) {
  const [phase, setPhase] = useState<VaultInitPhase>("booting");
  const [diagnostic, setDiagnostic] = useState<VaultDiagnosticError | null>(
    null,
  );
  const [attempt, setAttempt] = useState(0);
  const [vaultBoundUserId, setVaultBoundUserId] = useState<string | null>(null);

  const auth = useCloudAuth();
  const { clock: vietnamClock } = useVietnamClock();
  const activeUserId = auth.phase === "authenticated" ? (auth.user?.id ?? null) : null;
  const isVaultBoundToActiveUser =
    activeUserId !== null && vaultBoundUserId === activeUserId;

  const handleRetryConnect = useCallback(() => {
    resetVaultBootstrapLock();
    setDiagnostic(null);
    setPhase("booting");
    setAttempt((c) => c + 1);
  }, []);

  useEffect(() => {
    let active = true;
    void initializeTanageVault()
      .then(() => {
        if (!active) return;
        setDiagnostic(null);
        setPhase("ready");
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (isQuotaExceededError(error)) {
          storageGuard.reportQuotaError(error);
        }
        setDiagnostic(classifyVaultError(error));
        setPhase("error");
      });

    return () => {
      active = false;
    };
  }, [attempt]);

  // Strictly bind local IndexedDB vault to the active cloud userId so switching accounts
  // on the same device never leaks records or pushes another user's outbox.
  useEffect(() => {
    if (phase !== "ready") return undefined;
    if (!activeUserId) {
      setVaultBoundUserId(null);
      foregroundSyncEngine.setAuthPaused(true);
      return undefined;
    }

    let cancelled = false;
    foregroundSyncEngine.setAuthPaused(true);

    void (async () => {
      const existingBound = await getBoundUserId();
      if (cancelled) return;

      if (existingBound !== null && existingBound !== activeUserId) {
        await clearVaultToBlankSlate();
        usePomodoroStore.getState().resetForAccountPurge();
        useUIShellStore.getState().resetForAccountPurge();
        useNotificationCenterStore.getState().resetForAccountPurge();
        foregroundSyncEngine.resetRuntimeState();
        await setBoundUserId(activeUserId);
        await tanageQueryClient.invalidateQueries();
      } else if (existingBound === null) {
        await setBoundUserId(activeUserId);
      }

      if (!cancelled) {
        setVaultBoundUserId(activeUserId);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [phase, activeUserId]);

  // Materialize recurring blocks/tutoring + seal past days & unseal Monday weekly reports
  useEffect(() => {
    if (phase !== "ready" || !isVaultBoundToActiveUser) return undefined;
    let active = true;

    void (async () => {
      const [tutRes, createdBlocks] = await Promise.all([
        tutoringRepo.syncCurrentWeekRecurringSessions().catch(() => null),
        routineRepo
          .materializeRecurringTimeBlocksForWeek(vietnamClock.isoDateKey)
          .catch(() => 0),
      ]);

      const [routineOverview, allVitals, academicsOverview, tutoringOverview] =
        await Promise.all([
          routineRepo.readRoutineOverview(vietnamClock.isoDateKey),
          routineRepo.readAllDailyVitals(),
          academicsRepo.readAcademicsOverview(),
          tutoringRepo.readTutoringOverview(),
        ]);

      const settings = useDeviceSettingsStore.getState();
      const sealRes = await ensurePastDaysSealedAndWeeklyReportReady(
        vietnamClock.isoDateKey,
        {
          timeBlocks: routineOverview.allTimeBlocks,
          vitals: allVitals,
          courses: academicsOverview.courses,
          tutoringSessions: tutoringOverview.tutoringSessions,
        },
        {
          weightKg: settings.weightKg,
          heightCm: settings.heightCm,
          waterGoalMl: settings.waterGoalMl,
          sleepGoalHours: settings.sleepGoalHours,
          workoutGoalDays: settings.workoutGoalDays,
        },
      ).catch(() => ({ sealedDaysCount: 0, generatedReportsCount: 0 }));

      if (!active) return;

      if (
        tutRes &&
        (tutRes.prunedFutureCount > 0 ||
          tutRes.inferredClassesCount > 0 ||
          tutRes.createdCurrentWeekCount > 0)
      ) {
        void tanageQueryClient.invalidateQueries({
          queryKey: tanageKeys.tutoring.all,
        });
      }
      if (
        (typeof createdBlocks === "number" && createdBlocks > 0) ||
        sealRes.sealedDaysCount > 0 ||
        sealRes.generatedReportsCount > 0
      ) {
        void tanageQueryClient.invalidateQueries({
          queryKey: tanageKeys.routine.all,
        });
      }
    })();

    return () => {
      active = false;
    };
  }, [phase, vietnamClock.isoDateKey, isVaultBoundToActiveUser]);

  // Always-on automatic Cloudflare D1 sync when authenticated & vault bound to current user
  useEffect(() => {
    if (phase !== "ready") return undefined;
    foregroundSyncEngine.setTransportMode("hono_rpc");
    const canSync = isVaultBoundToActiveUser;
    foregroundSyncEngine.setAuthPaused(!canSync);
    if (canSync) {
      foregroundSyncEngine.scheduleFlush();
    }
    return undefined;
  }, [phase, isVaultBoundToActiveUser]);

  useEffect(() => {
    if (phase !== "ready") return undefined;

    foregroundSyncEngine.setTransportMode("hono_rpc");
    foregroundSyncEngine.setAuthPaused(true);
    networkController.start();
    foregroundSyncEngine.start();
    const unsubUnauthorized = foregroundSyncEngine.onUnauthorized(() => {
      void cloudAuth.refreshSession();
    });
    const stopPomodoroBridge = startPomodoroVisibilityBridge();
    void storageGuard.inspect(detectDisplayMode() === "standalone");

    return () => {
      unsubUnauthorized();
      stopPomodoroBridge();
      foregroundSyncEngine.stop();
      networkController.stop();
    };
  }, [phase]);

  if (phase === "error" && diagnostic) {
    return (
      <div className="flex h-[100dvh] w-full justify-center overflow-hidden bg-stage">
        <div className="tanage-safe-top tanage-safe-bottom tanage-safe-x flex h-full w-full max-w-[430px] flex-col items-center justify-center bg-canvas px-6 text-center text-text-main">
          <div className="flex h-14 w-14 items-center justify-center rounded-3xl border border-alert-coral/40 bg-alert-coral/15 text-alert-coral shadow-lg">
            <AlertTriangle className="h-7 w-7" aria-hidden="true" />
          </div>
          <h1 className="mt-4 text-base font-bold tracking-tight text-text-main">
            {diagnostic.headline}
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-text-muted">
            {diagnostic.detail}
          </p>
          <button
            type="button"
            onClick={handleRetryConnect}
            className="tanage-chrome mt-6 inline-flex min-h-[48px] w-full max-w-[280px] items-center justify-center gap-2 rounded-2xl bg-accent-lime px-4 text-xs font-bold text-accent-lime-foreground shadow-md active:scale-95"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>Thử lại</span>
          </button>
        </div>
      </div>
    );
  }

  if (phase === "booting") {
    return (
      <div className="flex h-[100dvh] w-full justify-center overflow-hidden bg-stage">
        <div className="flex h-full w-full max-w-[430px] flex-col items-center justify-center gap-3 bg-canvas px-6 text-text-main">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-accent-lime/40 bg-primary text-accent-lime shadow-lg">
            <Database className="h-5 w-5 animate-pulse" aria-hidden="true" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <QueryClientProvider client={tanageQueryClient}>
      {children}
    </QueryClientProvider>
  );
}
