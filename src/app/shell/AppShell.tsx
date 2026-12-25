import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  BarChart3,
  BookOpen,
  CalendarClock,
  CalendarDays,
  ChevronDown,
  Download,
  GraduationCap,
  Plus,
  Search,
  SlidersHorizontal,
  WifiOff,
  X,
} from "lucide-react";
import { Toaster, toast } from "sonner";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import { InAppBrowserBanner } from "@/app/shell/InAppBrowserBanner";
import { ShellErrorBoundary } from "@/app/shell/ShellErrorBoundary";
import {
  ShellPortalProvider,
  useShellPortal,
} from "@/app/shell/shell-portal-context";
import {
  TABS,
  buildTabUrl,
  parseTabFromSearch,
  safeStartViewTransition,
} from "@/app/shell/tabs";
import type { TabId } from "@/app/shell/tabs";
import { UpdateToast } from "@/app/shell/UpdateToast";
import { TanageDynamicPill } from "@/components/ui/dynamic-live-pill";
import { ManualCopyFallbackSheet } from "@/components/ui/manual-copy-fallback-sheet";
import { QuickAddGridSheet } from "@/components/ui/quick-add-grid-sheet";
import { ShimmerSkeleton } from "@/components/ui/shimmer-skeleton";
import {
  MobileSpotlightSheet,
  usePullToSearch,
} from "@/components/ui/spotlight-search-sheet";
import type {
  SpotlightSearchResult,
  SpotlightSearchSheetHandle,
} from "@/components/ui/spotlight-search-sheet";
import { BotMascot } from "@/features/chat/BotMascot";
import {
  InteractiveReminderBanner,
  type InteractiveReminderPromptTrigger,
} from "@/features/push-ui/InteractiveReminderBanner";
import {
  QUICK_ACTION_OPEN_EVENT,
  QUICK_ACTION_SYNC_EVENT,
  REMINDERS_REFRESH_EVENT,
  type QuickActionOpenDetail,
  type QuickActionSyncDetail,
} from "@/features/push-ui/quick-action-events";
import {
  dismissVirtualKeyboard,
  useVisualViewportKeyboard,
} from "@/hooks/use-visual-viewport-keyboard";
import {
  cn,
  shellIconButtonVariants,
  tabItemVariants,
} from "@/lib/cn";
import { formatDateKeyWithWeekdayVN, getTodayDateKeyVN } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import {
  clearAppBadgeSafe,
  pushManagerClient,
} from "@/push/push-manager-client";
import { usePWALifecycle } from "@/pwa/PWALifecycleProvider";
import type {
  SwAdminPendingUpdateMessage,
  SwPushActionSyncMessage,
  SwPushNavigateMessage,
} from "@/pwa/pwa-types";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { useTheme } from "@/pwa/theme";
import { useWeeklyReportsQuery } from "@/queries/use-routine-queries";
import { useSyncTelemetry } from "@/queries/use-sync-telemetry";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { useUIShellStore } from "@/stores/ui-shell-store";
import type { SettingsSectionId } from "@/stores/ui-shell-store";
import type { QuickCaptureMode } from "@/types/domain";

const loadRoutineView = () =>
  import("@/features/routine/routine-view").then((m) => ({
    default: m.RoutineView,
  }));
const loadScheduleView = () =>
  import("@/features/schedule/schedule-view").then((m) => ({
    default: m.ScheduleView,
  }));
const loadAcademicsView = () =>
  import("@/features/academics/academics-view").then((m) => ({
    default: m.AcademicsView,
  }));
const loadTutoringView = () =>
  import("@/features/tutoring/tutoring-view").then((m) => ({
    default: m.TutoringView,
  }));
const loadQuickCaptureSheet = () =>
  import("@/features/capture/quick-capture-sheet").then((m) => ({
    default: m.QuickCaptureSheet,
  }));

const RoutineView = lazy(loadRoutineView);
const ScheduleView = lazy(loadScheduleView);
const AcademicsView = lazy(loadAcademicsView);
const TutoringView = lazy(loadTutoringView);

const PWASettingsDrawer = lazy(() =>
  import("@/app/shell/PWASettingsDrawer").then((m) => ({
    default: m.PWASettingsDrawer,
  })),
);
const WeeklyReviewDrawer = lazy(() =>
  import("@/features/analytics/WeeklyReviewDrawer").then((m) => ({
    default: m.WeeklyReviewDrawer,
  })),
);
const QuickCaptureSheet = lazy(loadQuickCaptureSheet);
const IOSInstallDrawer = lazy(() =>
  import("@/app/shell/IOSInstallDrawer").then((m) => ({
    default: m.IOSInstallDrawer,
  })),
);
const TAChatSheet = lazy(() =>
  import("@/features/chat/TAChatSheet").then((m) => ({
    default: m.TAChatSheet,
  })),
);

const LEFT_TABS = TABS.slice(0, 2);
const RIGHT_TABS = TABS.slice(2, 4);

const TAB_ICON_MAP: Record<TabId, typeof CalendarClock> = {
  routine: CalendarClock,
  schedule: CalendarDays,
  academics: BookOpen,
  tutoring: GraduationCap,
};

const HeaderOfflineStatusChip = memo(function HeaderOfflineStatusChip() {
  const { connectivity } = usePWALifecycle();
  const syncTelemetry = useSyncTelemetry();

  const showChip =
    connectivity !== "online" ||
    syncTelemetry.badgeTone === "error" ||
    syncTelemetry.badgeTone === "quarantined";

  if (!showChip) return null;

  const isErrorTone =
    syncTelemetry.badgeTone === "error" ||
    syncTelemetry.badgeTone === "quarantined";

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold",
        isErrorTone
          ? "bg-alert-coral/15 text-alert-coral"
          : "bg-highlight-gold/15 text-highlight-gold",
      )}
    >
      <WifiOff className="h-3 w-3" aria-hidden="true" />
      <span>{isErrorTone ? "Đồng bộ chậm" : "Offline"}</span>
    </span>
  );
});

/**
 * Replaces the old Header Bell icon with the Weekly Review & Analytics button.
 * Shows a subtle lime dot on Monday when an unreviewed WeeklyReport unseals.
 */
const HeaderAnalyticsButton = memo(function HeaderAnalyticsButton({
  onOpen,
}: {
  readonly onOpen: () => void;
}) {
  const weeklyReportsQuery = useWeeklyReportsQuery();
  const hasReadyWeeklyReport = (weeklyReportsQuery.data ?? []).some(
    (r) => r.status === "ready",
  );

  return (
    <button
      type="button"
      onClick={() => {
        haptics.tick();
        onOpen();
      }}
      aria-label="Tổng kết ngày và tuần"
      className={cn(
        shellIconButtonVariants({ tone: "glass" }),
        "relative min-h-[40px] min-w-[40px]",
      )}
    >
      <BarChart3 className="h-[18px] w-[18px]" aria-hidden="true" />
      {hasReadyWeeklyReport && (
        <span
          aria-hidden="true"
          className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-accent-lime ring-2 ring-canvas"
        />
      )}
    </button>
  );
});

interface AppShellInnerProps {
  readonly shellRootRef: React.RefObject<HTMLDivElement | null>;
}

function AppShellInner({ shellRootRef }: AppShellInnerProps) {
  const { resolvedTheme } = useTheme();
  const auth = useCloudAuth();
  const {
    env,
    needRefresh,
    applyUpdate,
    dismissUpdateToast,
    shouldShowInstallBanner,
    shouldShowIOSInstallPrompt,
    promptNativeInstall,
    snoozeInstallPrompt,
  } = usePWALifecycle();

  const { isOverlayOpen, isKeyboardOpen } = useShellPortal();
  const effectiveGpuSaver = useDeviceSettingsStore((s) => s.gpuSaverMode);

  const quickAddGridOpen = useUIShellStore((s) => s.quickAddGridOpen);
  const setQuickAddGridOpen = useUIShellStore((s) => s.setQuickAddGridOpen);
  const quickCaptureState = useUIShellStore((s) => s.quickCaptureState);
  const openQuickCaptureStore = useUIShellStore((s) => s.openQuickCapture);
  const setQuickCaptureOpen = useUIShellStore((s) => s.setQuickCaptureOpen);
  const triggerDeepLink = useUIShellStore((s) => s.triggerDeepLink);
  const settingsOpen = useUIShellStore((s) => s.settingsDrawerOpen);
  const settingsInitialSection = useUIShellStore(
    (s) => s.settingsInitialSection,
  );
  const setSettingsOpen = useUIShellStore((s) => s.setSettingsDrawerOpen);
  const weeklyReviewOpen = useUIShellStore((s) => s.weeklyReviewOpen);
  const setWeeklyReviewOpen = useUIShellStore((s) => s.setWeeklyReviewOpen);
  const iosGuideOpen = useUIShellStore((s) => s.iosGuideOpen);
  const setIosGuideOpen = useUIShellStore((s) => s.setIosGuideOpen);
  const chatSheetOpen = useUIShellStore((s) => s.chatSheetOpen);
  const setChatSheetOpen = useUIShellStore((s) => s.setChatSheetOpen);
  const spotlightOpen = useUIShellStore((s) => s.spotlightOpen);
  const setSpotlightOpen = useUIShellStore((s) => s.setSpotlightOpen);
  const createClassSignal = useUIShellStore((s) => s.createClassSignal);
  const triggerCreateClassSignal = useUIShellStore(
    (s) => s.triggerCreateClassSignal,
  );

  const [activeTab, setActiveTab] = useState<TabId>(() =>
    parseTabFromSearch(window.location.search),
  );
  const [visitedTabs, setVisitedTabs] = useState<Record<TabId, boolean>>(() => {
    const initial = parseTabFromSearch(window.location.search);
    return {
      routine: initial === "routine",
      schedule: initial === "schedule",
      academics: initial === "academics",
      tutoring: initial === "tutoring",
    };
  });

  const [mountedOverlays, setMountedOverlays] = useState({
    quickAdd: false,
    quickCapture: false,
    settings: false,
    weeklyReview: false,
    iosGuide: false,
    chatSheet: false,
  });

  useEffect(() => {
    setMountedOverlays((prev) => {
      const nextQuickAdd = prev.quickAdd || quickAddGridOpen;
      const nextQuickCapture = prev.quickCapture || quickCaptureState.open;
      const nextSettings = prev.settings || settingsOpen;
      const nextWeeklyReview = prev.weeklyReview || weeklyReviewOpen;
      const nextIosGuide = prev.iosGuide || iosGuideOpen;
      const nextChatSheet = prev.chatSheet || chatSheetOpen;
      if (
        nextQuickAdd === prev.quickAdd &&
        nextQuickCapture === prev.quickCapture &&
        nextSettings === prev.settings &&
        nextWeeklyReview === prev.weeklyReview &&
        nextIosGuide === prev.iosGuide &&
        nextChatSheet === prev.chatSheet
      ) {
        return prev;
      }
      return {
        quickAdd: nextQuickAdd,
        quickCapture: nextQuickCapture,
        settings: nextSettings,
        weeklyReview: nextWeeklyReview,
        iosGuide: nextIosGuide,
        chatSheet: nextChatSheet,
      };
    });
  }, [
    chatSheetOpen,
    iosGuideOpen,
    quickAddGridOpen,
    quickCaptureState.open,
    settingsOpen,
    weeklyReviewOpen,
  ]);

  useEffect(() => {
    const preload = () => {
      void loadRoutineView();
      void loadScheduleView();
      void loadAcademicsView();
      void loadTutoringView();
      void loadQuickCaptureSheet();
    };
    const w = window as Window & {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const idleId = w.requestIdleCallback(preload, { timeout: 1800 });
      return () => w.cancelIdleCallback?.(idleId);
    }
    const timerId = window.setTimeout(preload, 900);
    return () => window.clearTimeout(timerId);
  }, []);

  const mainScrollRef = useRef<HTMLElement | null>(null);
  const spotlightRef = useRef<SpotlightSearchSheetHandle | null>(null);
  const scrollTopMapRef = useRef<Record<TabId, number>>({
    routine: 0,
    schedule: 0,
    academics: 0,
    tutoring: 0,
  });

  useEffect(() => {
    const node = shellRootRef.current;
    if (!node) return;
    node.dataset.overlayOpen = isOverlayOpen ? "true" : "false";
    node.dataset.gpuSaver = effectiveGpuSaver ? "true" : "false";
  }, [effectiveGpuSaver, isOverlayOpen, shellRootRef]);

  useEffect(() => {
    if (auth.phase === "authenticated") {
      void pushManagerClient.prefetchPrerequisites();
    }
  }, [auth.phase]);

  // Keep Admin's pending member count fresh whenever the PWA is visible or polled gently
  useEffect(() => {
    if (auth.phase !== "authenticated" || auth.user?.role !== "admin") {
      return undefined;
    }

    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") {
        void cloudAuth.refreshSession();
      }
    };

    const intervalId = window.setInterval(refreshIfVisible, 60_000);
    document.addEventListener("visibilitychange", refreshIfVisible);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [auth.phase, auth.user?.role]);

  const [externalReminderPrompt, setExternalReminderPrompt] =
    useState<InteractiveReminderPromptTrigger | null>(null);
  const consumeExternalReminderPrompt = useCallback(() => {
    setExternalReminderPrompt(null);
  }, []);

  const applyDeepLinkFromSearch = useCallback(
    (rawSearch: string) => {
      const params = new URLSearchParams(rawSearch);
      const openTarget = params.get("open");
      if (openTarget === "weekly-review") {
        setWeeklyReviewOpen(true);
      } else if (openTarget === "members") {
        if (cloudAuth.getSnapshot().user?.role === "admin") {
          setSettingsOpen(true, "members");
        }
      } else if (openTarget === "profile") {
        setSettingsOpen(true, "profile");
      }

      const promptTarget = params.get("prompt");
      if (promptTarget === "hydration") {
        setExternalReminderPrompt({ kind: "hydration", nonce: Date.now() });
      } else if (promptTarget === "task") {
        setExternalReminderPrompt({
          kind: "task",
          reminderId: params.get("rid") ?? undefined,
          nonce: Date.now(),
        });
      }
    },
    [setSettingsOpen, setWeeklyReviewOpen],
  );

  useEffect(() => {
    const normalized = parseTabFromSearch(window.location.search);
    applyDeepLinkFromSearch(window.location.search);
    const params = new URLSearchParams(window.location.search);
    if (
      params.get("tab") !== normalized ||
      params.has("open") ||
      params.has("prompt") ||
      params.has("rid")
    ) {
      window.history.replaceState(
        window.history.state,
        "",
        buildTabUrl(normalized),
      );
    }
    setActiveTab(normalized);
    void clearAppBadgeSafe();
  }, [applyDeepLinkFromSearch]);

  useEffect(() => {
    const applyTabFromSearch = (rawSearch: string, syncHistory: boolean) => {
      const next = parseTabFromSearch(rawSearch);
      applyDeepLinkFromSearch(rawSearch);
      if (syncHistory) {
        const nextUrl = buildTabUrl(next);
        if (window.location.search !== `?tab=${next}`) {
          window.history.replaceState(window.history.state, "", nextUrl);
        }
      }
      setVisitedTabs((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
      setActiveTab((prev) => {
        if (prev === next) return prev;
        if (mainScrollRef.current) {
          scrollTopMapRef.current[prev] = mainScrollRef.current.scrollTop;
          mainScrollRef.current.scrollTop = scrollTopMapRef.current[next] ?? 0;
        }
        return next;
      });
    };

    const syncFromCurrentUrl = () => {
      applyTabFromSearch(window.location.search, false);
      void clearAppBadgeSafe();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncFromCurrentUrl();
      }
    };

    const handleSwMessage = (event: MessageEvent<unknown>) => {
      const raw = event.data as
        | Partial<SwPushNavigateMessage>
        | Partial<SwAdminPendingUpdateMessage>
        | Partial<SwPushActionSyncMessage>
        | null;
      if (!raw || typeof raw.type !== "string") return;

      if (raw.type === "TANAGE_ADMIN_PENDING_UPDATE") {
        if (cloudAuth.getSnapshot().user?.role === "admin") {
          void cloudAuth.refreshSession();
        }
        return;
      }

      if (raw.type === "TANAGE_PUSH_ACTION_SYNC") {
        if (raw.needsPull) {
          void foregroundSyncEngine.flushOutbox("sse-push");
        }
        if (raw.refreshReminders) {
          window.dispatchEvent(new Event(REMINDERS_REFRESH_EVENT));
        }
        if (typeof raw.toastMessage === "string" && raw.toastMessage.trim()) {
          toast.success(raw.toastMessage);
        }
        return;
      }

      if (raw.type !== "TANAGE_PUSH_NAVIGATE") return;
      if (typeof raw.targetPath !== "string") return;
      try {
        const parsed = new URL(raw.targetPath, window.location.origin);
        applyTabFromSearch(parsed.search, true);
      } catch {
        applyTabFromSearch(raw.targetPath, true);
      }
      void clearAppBadgeSafe();
    };

    const handleQuickActionSync = (event: Event) => {
      const detail = (event as CustomEvent<QuickActionSyncDetail>).detail;
      if (
        detail?.needsPull &&
        cloudAuth.getSnapshot().phase === "authenticated"
      ) {
        void foregroundSyncEngine.flushOutbox("sse-push");
      }
      if (detail?.refreshReminders) {
        window.dispatchEvent(new Event(REMINDERS_REFRESH_EVENT));
      }
    };

    window.addEventListener("popstate", syncFromCurrentUrl);
    window.addEventListener("pageshow", syncFromCurrentUrl);
    window.addEventListener(QUICK_ACTION_SYNC_EVENT, handleQuickActionSync);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", handleSwMessage);
    }

    if (typeof window.launchQueue?.setConsumer === "function") {
      try {
        window.launchQueue.setConsumer((launchParams) => {
          if (typeof launchParams.targetURL === "string") {
            try {
              const parsed = new URL(launchParams.targetURL);
              const qaToken = parsed.searchParams.get("quickAction")?.trim();
              if (qaToken && qaToken.length > 10) {
                window.dispatchEvent(
                  new CustomEvent<QuickActionOpenDetail>(
                    QUICK_ACTION_OPEN_EVENT,
                    {
                      detail: {
                        token: qaToken,
                        autoAction:
                          parsed.searchParams.get("do")?.trim() || undefined,
                      },
                    },
                  ),
                );
                void clearAppBadgeSafe();
                return;
              }
              applyTabFromSearch(parsed.search, true);
            } catch {
              // Ignore
            }
          }
          void clearAppBadgeSafe();
        });
      } catch {
        // Ignore
      }
    }

    return () => {
      window.removeEventListener("popstate", syncFromCurrentUrl);
      window.removeEventListener("pageshow", syncFromCurrentUrl);
      window.removeEventListener(QUICK_ACTION_SYNC_EVENT, handleQuickActionSync);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", handleSwMessage);
      }
    };
  }, [applyDeepLinkFromSearch]);

  const handleSelectTab = useCallback(
    (nextTab: TabId) => {
      if (nextTab === activeTab) {
        mainScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      haptics.tick();
      window.history.replaceState(
        window.history.state,
        "",
        buildTabUrl(nextTab),
      );

      setVisitedTabs((prev) =>
        prev[nextTab] ? prev : { ...prev, [nextTab]: true },
      );

      safeStartViewTransition({
        scrollContainer: mainScrollRef.current,
        scrollTopMap: scrollTopMapRef.current,
        fromTab: activeTab,
        toTab: nextTab,
        commitTabChange: () => setActiveTab(nextTab),
      });
    },
    [activeTab],
  );

  const handleOpenQuickCapture = useCallback(
    (mode: QuickCaptureMode) => {
      openQuickCaptureStore(mode);
    },
    [openQuickCaptureStore],
  );

  const handleTriggerSyncSpotlight = useCallback(() => {
    spotlightRef.current?.openWithSyncFocus();
  }, []);

  const { isPulling, isPullReady, pullIndicatorRef, pullHandlers } =
    usePullToSearch(
      mainScrollRef,
      handleTriggerSyncSpotlight,
      isOverlayOpen || spotlightOpen,
    );

  const handleSpotlightNavigate = useCallback(
    (result: SpotlightSearchResult) => {
      triggerDeepLink({
        tab: result.tab,
        subTab: result.subTab,
        dateKey: result.dateKey,
        dayOfWeek: result.dayOfWeek,
        entityKind: result.entityKind,
        entityId: result.entityId,
      });
      handleSelectTab(result.tab);
    },
    [handleSelectTab, triggerDeepLink],
  );

  const handleRequestCreateTutoringClass = useCallback(() => {
    handleSelectTab("tutoring");
    triggerCreateClassSignal();
  }, [handleSelectTab, triggerCreateClassSignal]);

  const handleOpenScheduleTab = useCallback(
    () => handleSelectTab("schedule"),
    [handleSelectTab],
  );
  const handleOpenAcademicsTab = useCallback(
    () => handleSelectTab("academics"),
    [handleSelectTab],
  );
  const handleOpenTutoringTab = useCallback(
    () => handleSelectTab("tutoring"),
    [handleSelectTab],
  );
  const handleOpenSettingsSectionFromChat = useCallback(
    (section: SettingsSectionId) => setSettingsOpen(true, section),
    [setSettingsOpen],
  );
  const handleOpenWeeklyReview = useCallback(
    () => setWeeklyReviewOpen(true),
    [setWeeklyReviewOpen],
  );
  const handleOpenIosGuide = useCallback(
    () => setIosGuideOpen(true),
    [setIosGuideOpen],
  );
  const handleSettingsOpenChange = useCallback(
    (next: boolean) => setSettingsOpen(next),
    [setSettingsOpen],
  );

  const activeTabDef = TABS.find((t) => t.id === activeTab) ?? TABS[0]!;
  const shortTodayLabel = formatDateKeyWithWeekdayVN(getTodayDateKeyVN());
  const adminPendingCount =
    auth.user?.role === "admin" ? auth.pendingUsersCount : 0;
  const hasSettingsUpdateDot = needRefresh && adminPendingCount === 0;

  return (
    <>
      <div
        id="tanage-app-canvas"
        data-active-tab={activeTab}
        inert={isOverlayOpen}
        className="tanage-ambient-canvas flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div
          aria-hidden="true"
          className="tanage-safe-top w-full shrink-0 bg-transparent"
        />

        {/* 1. Compact Top Header */}
        <header className="tanage-glass-chrome tanage-chrome tanage-safe-x z-30 shrink-0 border-b border-border-glass py-2">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-2.5 w-2.5 shrink-0 rounded-full shadow-xs",
                    activeTab === "routine" && "bg-sky-400",
                    activeTab === "schedule" && "bg-accent-lime",
                    activeTab === "academics" && "bg-blue-400",
                    activeTab === "tutoring" && "bg-emerald-400",
                  )}
                />
                <h1 className="truncate text-[17px] leading-tight font-extrabold tracking-tight text-text-main">
                  {activeTabDef.label}
                </h1>
                <HeaderOfflineStatusChip />
              </div>
              <p className="tanage-tabular mt-0.5 truncate text-[12px] font-medium text-text-muted">
                {shortTodayLabel}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <TanageDynamicPill />

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  handleTriggerSyncSpotlight();
                }}
                aria-label="Tìm kiếm"
                className={cn(
                  shellIconButtonVariants({ tone: "glass" }),
                  "min-h-[40px] min-w-[40px]",
                )}
              >
                <Search className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>

              {/* Replaces Bell: Weekly Summary & Today Rhythm */}
              <HeaderAnalyticsButton onOpen={handleOpenWeeklyReview} />

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setChatSheetOpen(true);
                }}
                aria-label="Mở TA-Bot"
                className="tanage-chrome relative flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-2xl p-0 transition-transform duration-200 hover:scale-105 active:scale-94"
              >
                <BotMascot
                  variant="header"
                  mood={chatSheetOpen ? "listening" : "idle"}
                  size={38}
                />
              </button>

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setSettingsOpen(true);
                }}
                aria-label="Cài đặt"
                className={cn(
                  shellIconButtonVariants({ tone: "glass" }),
                  "relative min-h-[40px] min-w-[40px]",
                )}
              >
                <SlidersHorizontal
                  className="h-[18px] w-[18px]"
                  aria-hidden="true"
                />
                {adminPendingCount > 0 ? (
                  <span
                    data-testid="admin-pending-header-badge"
                    aria-label={`${adminPendingCount} yêu cầu chờ duyệt`}
                    className="tanage-tabular absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-alert-coral px-1 text-[10px] leading-none font-extrabold text-white ring-2 ring-canvas"
                  >
                    {adminPendingCount > 9 ? "9+" : adminPendingCount}
                  </span>
                ) : hasSettingsUpdateDot ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-accent-lime ring-2 ring-canvas"
                  />
                ) : null}
              </button>
            </div>
          </div>
        </header>

        {env.isInAppBrowser && env.inAppBrowserName && (
          <div className="shrink-0">
            <InAppBrowserBanner appName={env.inAppBrowserName} />
          </div>
        )}

        {!env.isInAppBrowser &&
          (shouldShowInstallBanner || shouldShowIOSInstallPrompt) && (
            <div className="tanage-chrome tanage-glass-card tanage-tint-emerald mx-4 mt-2 shrink-0 rounded-2xl px-3.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (shouldShowInstallBanner) {
                      void promptNativeInstall();
                    } else {
                      setIosGuideOpen(true);
                    }
                  }}
                  className="tanage-chrome flex min-h-[38px] min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-lime text-accent-lime-foreground">
                    <Download className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <p className="truncate text-[13px] font-semibold text-text-main">
                    Cài Tanage ra màn hình chính
                  </p>
                </button>
                <button
                  type="button"
                  onClick={snoozeInstallPrompt}
                  aria-label="Đóng lời nhắc cài đặt"
                  className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-text-muted"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

        {/* 2. Main Scrollable Viewport */}
        <main
          ref={mainScrollRef}
          data-main-scroll="true"
          {...pullHandlers}
          className="tanage-scroll-region tanage-safe-x relative min-h-0 flex-1 overflow-y-auto pt-3 pb-8"
        >
          <div
            ref={pullIndicatorRef}
            style={{ height: "0px" }}
            aria-hidden={!isPulling}
            className={cn(
              "flex items-center justify-center overflow-hidden",
              isPulling && "mb-2",
            )}
          >
            {isPulling && (
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-bold transition-colors",
                  isPullReady
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-border-glass bg-surface-solid text-text-muted",
                )}
              >
                <Search className="h-3.5 w-3.5" />
                <span>{isPullReady ? "Thả để tìm kiếm" : "Kéo để tìm..."}</span>
              </span>
            )}
          </div>

          <InteractiveReminderBanner
            externalPrompt={externalReminderPrompt}
            onConsumeExternalPrompt={consumeExternalReminderPrompt}
          />

          <div className="tanage-tab-transition-surface">
            <ShellErrorBoundary resetKey={activeTab}>
              <Suspense fallback={<ShimmerSkeleton rows={4} />}>
                {visitedTabs.routine && (
                  <div
                    className={activeTab === "routine" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "routine"}
                  >
                    <RoutineView
                      onOpenQuickCapture={handleOpenQuickCapture}
                      onOpenScheduleTab={handleOpenScheduleTab}
                    />
                  </div>
                )}
                {visitedTabs.schedule && (
                  <div
                    className={activeTab === "schedule" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "schedule"}
                  >
                    <ScheduleView
                      onOpenAcademicsTab={handleOpenAcademicsTab}
                      onOpenTutoringTab={handleOpenTutoringTab}
                    />
                  </div>
                )}
                {visitedTabs.academics && (
                  <div
                    className={activeTab === "academics" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "academics"}
                  >
                    <AcademicsView />
                  </div>
                )}
                {visitedTabs.tutoring && (
                  <div
                    className={activeTab === "tutoring" ? "block" : "hidden"}
                    aria-hidden={activeTab !== "tutoring"}
                  >
                    <TutoringView openCreateClassSignal={createClassSignal} />
                  </div>
                )}
              </Suspense>
            </ShellErrorBoundary>
          </div>
        </main>

        <UpdateToast
          visible={needRefresh && !isKeyboardOpen}
          onApply={applyUpdate}
          onDismiss={dismissUpdateToast}
        />

        {/* 3. Symmetric Bottom Navigation */}
        {isKeyboardOpen ? (
          !isOverlayOpen && (
            <div
              style={{ bottom: "var(--kb-inset-bottom, 0px)" }}
              className="tanage-chrome absolute inset-x-0 z-40 flex items-center justify-between border-t border-border-glass bg-surface-solid/95 px-4 py-2 backdrop-blur-md"
            >
              <span className="text-[12px] font-medium text-text-muted">
                Chạm &ldquo;Xong&rdquo; để ẩn bàn phím
              </span>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  dismissVirtualKeyboard();
                }}
                aria-label="Hạ bàn phím"
                className="inline-flex min-h-[36px] items-center gap-1 rounded-xl bg-accent-lime px-3.5 text-[13px] font-bold text-accent-lime-foreground active:scale-95"
              >
                <ChevronDown className="h-4 w-4" />
                <span>Xong</span>
              </button>
            </div>
          )
        ) : (
          <nav
            aria-label="Điều hướng chính"
            className="tanage-glass-chrome tanage-chrome tanage-safe-bottom z-30 shrink-0 border-t border-border-glass"
          >
            <div
              role="tablist"
              aria-label="Các mục chính"
              className="tanage-safe-x flex items-center justify-between gap-1 pt-1.5 pb-2"
            >
              {LEFT_TABS.map((tab) => {
                const Icon = TAB_ICON_MAP[tab.id];
                const isSelected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-label={tab.ariaLabel}
                    onClick={() => handleSelectTab(tab.id)}
                    className={tabItemVariants({ active: isSelected })}
                  >
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="absolute top-0 h-0.5 w-7 rounded-full bg-primary dark:bg-accent-lime"
                      />
                    )}
                    <Icon className="h-[20px] w-[20px]" aria-hidden="true" />
                    <span className="truncate text-[11px]">{tab.shortLabel}</span>
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setQuickAddGridOpen(true);
                }}
                aria-label="Thêm mới"
                className="tanage-chrome -mt-3 flex h-[50px] w-[50px] shrink-0 items-center justify-center rounded-2xl bg-accent-lime text-accent-lime-foreground shadow-[var(--tanage-shadow-fab)] transition-transform active:scale-92"
              >
                <Plus className="h-6 w-6 stroke-[2.5]" aria-hidden="true" />
              </button>

              {RIGHT_TABS.map((tab) => {
                const Icon = TAB_ICON_MAP[tab.id];
                const isSelected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-label={tab.ariaLabel}
                    onClick={() => handleSelectTab(tab.id)}
                    className={tabItemVariants({ active: isSelected })}
                  >
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="absolute top-0 h-0.5 w-7 rounded-full bg-primary dark:bg-accent-lime"
                      />
                    )}
                    <Icon className="h-[20px] w-[20px]" aria-hidden="true" />
                    <span className="truncate text-[11px]">{tab.shortLabel}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        )}
      </div>

      {(mountedOverlays.quickAdd || quickAddGridOpen) && (
        <QuickAddGridSheet
          open={quickAddGridOpen}
          onOpenChange={setQuickAddGridOpen}
          onSelectMode={handleOpenQuickCapture}
        />
      )}

      <Suspense fallback={null}>
        {(mountedOverlays.quickCapture || quickCaptureState.open) && (
          <QuickCaptureSheet
            open={quickCaptureState.open}
            onOpenChange={setQuickCaptureOpen}
            initialMode={quickCaptureState.mode}
            onRequestCreateTutoringClass={handleRequestCreateTutoringClass}
          />
        )}

        {(mountedOverlays.settings || settingsOpen) && (
          <PWASettingsDrawer
            open={settingsOpen}
            initialSection={settingsInitialSection}
            onOpenChange={handleSettingsOpenChange}
            onOpenIOSGuide={handleOpenIosGuide}
          />
        )}

        {(mountedOverlays.weeklyReview || weeklyReviewOpen) && (
          <WeeklyReviewDrawer
            open={weeklyReviewOpen}
            onOpenChange={setWeeklyReviewOpen}
          />
        )}

        {(mountedOverlays.iosGuide || iosGuideOpen) && (
          <IOSInstallDrawer
            open={iosGuideOpen}
            onOpenChange={setIosGuideOpen}
            onSnooze={snoozeInstallPrompt}
          />
        )}

        {(mountedOverlays.chatSheet || chatSheetOpen) && (
          <TAChatSheet
            open={chatSheetOpen}
            activeTab={activeTab}
            onOpenChange={setChatSheetOpen}
            onOpenSettingsSection={handleOpenSettingsSectionFromChat}
            onNavigateTab={handleSelectTab}
          />
        )}
      </Suspense>

      <ManualCopyFallbackSheet />

      <MobileSpotlightSheet
        ref={spotlightRef}
        open={spotlightOpen}
        onOpenChange={setSpotlightOpen}
        onNavigateResult={handleSpotlightNavigate}
      />

      <Toaster
        theme={resolvedTheme}
        position="top-center"
        offset="calc(env(safe-area-inset-top, 0px) + 10px)"
        mobileOffset="calc(env(safe-area-inset-top, 0px) + 10px)"
        toastOptions={{
          className:
            "rounded-2xl border border-border-glass bg-surface-solid text-text-main shadow-xl",
          actionButtonStyle: {
            backgroundColor: "var(--tanage-accent-lime)",
            color: "var(--tanage-accent-lime-foreground)",
            fontWeight: 700,
            borderRadius: "12px",
          },
        }}
      />
    </>
  );
}

export function AppShell() {
  const shellRootRef = useRef<HTMLDivElement | null>(null);
  const { isKeyboardOpen } = useVisualViewportKeyboard();

  return (
    <div className="flex h-full w-full justify-center overflow-hidden bg-stage">
      <div
        id="tanage-shell-root"
        ref={shellRootRef}
        data-overlay-open="false"
        data-gpu-saver="false"
        data-keyboard-open={isKeyboardOpen ? "true" : "false"}
        className="relative mx-auto flex h-[100dvh] w-full min-w-0 max-w-[430px] flex-col overflow-hidden bg-canvas text-text-main"
      >
        <ShellPortalProvider
          portalContainer={shellRootRef}
          isKeyboardOpen={isKeyboardOpen}
        >
          <AppShellInner shellRootRef={shellRootRef} />
        </ShellPortalProvider>
      </div>
    </div>
  );
}
