import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { Loader2, Shield } from "lucide-react";
import { Toaster } from "sonner";
import {
  createAppLockLifecycleController,
  getAppLockConfig,
  lockScreenNow,
  markLiveSessionActive,
  setAppLockConfig,
  shouldLockScreenNow,
  subscribeAppLockConfig,
} from "@/auth/appLock";
import type {
  AppLockConfig,
  AppLockLifecycleController,
  AutoLockTimeoutMin,
} from "@/auth/appLock";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import type { CloudUserProfile } from "@/auth/cloud-auth";
import { LoginUI } from "@/features/auth-ui/LoginUI";
import { PostLoginWelcomeOverlay } from "@/features/auth-ui/PostLoginWelcomeOverlay";
import { unsubscribeCurrentDevicePush } from "@/push/push-manager-client";
import { useTheme } from "@/pwa/theme";

export interface AppLockContextValue {
  readonly appUnlocked: boolean;
  readonly user: CloudUserProfile | null;
  readonly lockConfig: AppLockConfig;
  readonly lockNow: () => void;
  readonly signOut: () => Promise<void>;
  readonly setLockEnabled: (enabled: boolean) => void;
  readonly setTimeoutMin: (timeoutMin: AutoLockTimeoutMin) => void;
  readonly grantFilePickerGrace: (durationMs?: number) => number;
}

const AppLockContext = createContext<AppLockContextValue | null>(null);

export function useAppLock(): AppLockContextValue {
  const ctx = useContext(AppLockContext);
  if (!ctx) {
    throw new Error("useAppLock must be used inside <AppLockGuard>");
  }
  return ctx;
}

export function useOptionalAppLock(): AppLockContextValue | null {
  return useContext(AppLockContext);
}

export interface AppLockGuardProps {
  readonly children: ReactNode;
  readonly preloadAppShell?: () => void;
}

export function AppLockGuard({
  children,
  preloadAppShell,
}: AppLockGuardProps) {
  const { resolvedTheme } = useTheme();
  const auth = useCloudAuth();

  const [lockConfig, setLockConfigState] = useState<AppLockConfig>(() =>
    getAppLockConfig(),
  );
  const [deviceLocked, setDeviceLocked] = useState<boolean>(() => {
    const cfg = getAppLockConfig();
    if (!cfg.enabled) return false;
    return shouldLockScreenNow(cfg.timeoutMin);
  });
  const [veilActive, setVeilActive] = useState<boolean>(false);
  const [welcomeState, setWelcomeState] = useState<{
    readonly visible: boolean;
    readonly displayName: string;
  }>({ visible: false, displayName: "" });

  const hasEverUnlockedRef = useRef<boolean>(false);
  const preloadedRef = useRef<boolean>(false);

  const isAuthenticatedAndUnlocked =
    auth.phase === "authenticated" && !deviceLocked;

  const isUnlockedRef = useRef(isAuthenticatedAndUnlocked);
  isUnlockedRef.current = isAuthenticatedAndUnlocked;

  const lockConfigRef = useRef(lockConfig);
  lockConfigRef.current = lockConfig;

  // Bootstrap Cloudflare D1 session on mount
  useEffect(() => {
    void cloudAuth.bootstrap();
  }, []);

  useEffect(() => {
    if (isAuthenticatedAndUnlocked) {
      hasEverUnlockedRef.current = true;
      markLiveSessionActive();
      if (!preloadedRef.current) {
        preloadedRef.current = true;
        preloadAppShell?.();
      }
    }
  }, [isAuthenticatedAndUnlocked, preloadAppShell]);

  useEffect(() => {
    return subscribeAppLockConfig(() => {
      setLockConfigState(getAppLockConfig());
    });
  }, []);

  // Privacy Veil & Auto-Lock Lifecycle Controller (NEVER listens to `window.blur`)
  const lifecycleRef = useRef<AppLockLifecycleController | null>(null);
  if (lifecycleRef.current === null) {
    lifecycleRef.current = createAppLockLifecycleController({
      isUnlocked: () => isUnlockedRef.current,
      getConfig: () => lockConfigRef.current,
      onVeilChange: (active) => {
        if (lockConfigRef.current.enabled) {
          setVeilActive(active);
        }
      },
      onLockRequired: () => {
        setDeviceLocked(true);
        setVeilActive(false);
      },
    });
  }

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return undefined;
    }
    return lifecycleRef.current!.attach(window, document);
  }, []);

  const handleUnlockSuccess = useCallback(
    (user: CloudUserProfile) => {
      markLiveSessionActive();
      hasEverUnlockedRef.current = true;
      if (!preloadedRef.current) {
        preloadedRef.current = true;
        preloadAppShell?.();
      }
      setDeviceLocked(false);
      setVeilActive(false);
      setWelcomeState({
        visible: true,
        displayName: user.displayName,
      });
    },
    [preloadAppShell],
  );

  const lockNow = useCallback(() => {
    lockScreenNow();
    setVeilActive(false);
    setDeviceLocked(true);
  }, []);

  const signOut = useCallback(async () => {
    // Unsubscribe current device Web Push BEFORE clearing session cookie
    await unsubscribeCurrentDevicePush({ timeoutMs: 3_000 }).catch(
      () => undefined,
    );
    await cloudAuth.logout();
    hasEverUnlockedRef.current = false;
    setDeviceLocked(false);
    setVeilActive(false);
    setWelcomeState({ visible: false, displayName: "" });
  }, []);

  const setLockEnabled = useCallback((enabled: boolean) => {
    const updated = setAppLockConfig({ enabled });
    setLockConfigState(updated);
    if (!enabled) {
      setDeviceLocked(false);
    }
  }, []);

  const setTimeoutMin = useCallback((timeoutMin: AutoLockTimeoutMin) => {
    const updated = setAppLockConfig({ timeoutMin });
    setLockConfigState(updated);
  }, []);

  const grantFilePickerGrace = useCallback((durationMs?: number) => {
    return lifecycleRef.current!.grantFilePickerGrace(durationMs);
  }, []);

  const handleWelcomeComplete = useCallback(() => {
    setWelcomeState((prev) =>
      prev.visible ? { ...prev, visible: false } : prev,
    );
  }, []);

  const contextValue = useMemo<AppLockContextValue>(
    () => ({
      appUnlocked: isAuthenticatedAndUnlocked,
      user: auth.user,
      lockConfig,
      lockNow,
      signOut,
      setLockEnabled,
      setTimeoutMin,
      grantFilePickerGrace,
    }),
    [
      auth.user,
      grantFilePickerGrace,
      isAuthenticatedAndUnlocked,
      lockConfig,
      lockNow,
      setLockEnabled,
      setTimeoutMin,
      signOut,
    ],
  );

  const shouldMountApp =
    auth.phase === "authenticated" &&
    (isAuthenticatedAndUnlocked || hasEverUnlockedRef.current);

  const showAuthScreen =
    auth.phase === "unauthenticated" ||
    auth.phase === "pending_approval" ||
    auth.phase === "revoked" ||
    (auth.phase === "authenticated" && deviceLocked);

  const isBackgroundInert = showAuthScreen || veilActive;

  return (
    <AppLockContext.Provider value={contextValue}>
      {auth.phase === "booting" && !shouldMountApp && (
        <div className="flex h-[100dvh] w-full justify-center bg-stage">
          <div className="flex h-full w-full max-w-[430px] flex-col items-center justify-center gap-3 bg-canvas text-text-main">
            <Loader2 className="h-6 w-6 animate-spin text-primary dark:text-accent-lime" />
          </div>
        </div>
      )}

      {shouldMountApp && (
        <div
          id="tanage-protected-app-root"
          aria-hidden={isBackgroundInert || undefined}
          inert={isBackgroundInert}
          className="h-full w-full"
        >
          {children}
        </div>
      )}

      {showAuthScreen && (
        <div className="fixed inset-0 z-80 h-full w-full">
          <LoginUI
            isReunlockMode={auth.phase === "authenticated" && deviceLocked}
            onUnlockSuccess={handleUnlockSuccess}
          />
        </div>
      )}

      {veilActive && isAuthenticatedAndUnlocked && (
        <div
          role="presentation"
          className="fixed inset-0 z-85 flex flex-col items-center justify-center bg-canvas/94 backdrop-blur-2xl"
        >
          <div className="flex h-14 w-14 items-center justify-center rounded-[20px] border border-accent-lime/55 bg-primary text-accent-lime shadow-xl">
            <Shield className="h-7 w-7" aria-hidden="true" />
          </div>
          <p className="mt-3 text-sm font-extrabold text-text-main">Tanage</p>
        </div>
      )}

      <PostLoginWelcomeOverlay
        visible={welcomeState.visible}
        displayName={welcomeState.displayName}
        onComplete={handleWelcomeComplete}
      />

      {!shouldMountApp && (
        <Toaster
          theme={resolvedTheme}
          position="top-center"
          offset="calc(env(safe-area-inset-top, 0px) + 10px)"
          mobileOffset="calc(env(safe-area-inset-top, 0px) + 10px)"
          toastOptions={{
            className:
              "rounded-2xl border border-border-glass bg-surface-solid text-text-main shadow-xl",
          }}
        />
      )}
    </AppLockContext.Provider>
  );
}
