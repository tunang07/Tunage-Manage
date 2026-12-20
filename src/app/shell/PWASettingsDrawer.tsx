import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { AnimatePresence, m } from "motion/react";
import {
  BellRing,
  Check,
  ChevronLeft,
  ChevronRight,
  FileDown,
  FileUp,
  HardDrive,
  Info,
  Laptop,
  Lock,
  Moon,
  Palette,
  RefreshCw,
  ShieldCheck,
  Sun,
  Vibrate,
} from "lucide-react";
import { toast } from "sonner";
import { grantFilePickerGrace } from "@/auth/appLock";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import {
  AdminDiamondBadge,
  AdminRolePill,
} from "@/features/auth-ui/AdminDiamondBadge";
import { useOptionalAppLock } from "@/features/auth-ui/AppLockGuard";
import { SecuritySettingsSheet } from "@/features/auth-ui/SecuritySettingsSheet";
import { AdminMembersPanel } from "@/features/profile/AdminMembersPanel";
import { ProfileSettingsPanel } from "@/features/profile/ProfileSettingsPanel";
import { NotificationSettingsPanel } from "@/features/push-ui/notification-settings-panel";
import { useOverlayBackBridge } from "@/hooks/use-overlay-back-bridge";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { getClientBuildSha } from "@/observability/client-telemetry";
import { usePushClientState } from "@/push/push-manager-client";
import { usePWALifecycle } from "@/pwa/PWALifecycleProvider";
import { useTheme } from "@/pwa/theme";
import type { ThemePreference } from "@/pwa/theme";
import { tanageQueryClient } from "@/queries/query-client";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import type { SettingsSectionId } from "@/stores/ui-shell-store";
import {
  exportVaultBackupFile,
  restoreVaultBackupFile,
} from "@/sync/vault-backup";

export interface PWASettingsDrawerProps {
  readonly open: boolean;
  readonly initialSection?: SettingsSectionId | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenIOSGuide: () => void;
}

const APP_VERSION_LABEL = "v2.0.0";

const THEME_OPTIONS: readonly {
  readonly id: ThemePreference;
  readonly label: string;
  readonly Icon: typeof Moon;
}[] = [
  { id: "dark", label: "Tối", Icon: Moon },
  { id: "light", label: "Sáng", Icon: Sun },
  { id: "system", label: "Tự động", Icon: Laptop },
] as const;

const SECTION_TITLES: Record<SettingsSectionId, string> = {
  profile: "Hồ sơ",
  members: "Duyệt thành viên",
  appearance: "Giao diện",
  notifications: "Thông báo",
  security: "Bảo mật",
  backup: "Sao lưu dữ liệu",
  version: "Phiên bản",
};

interface SettingsRowProps {
  readonly icon: React.ReactNode;
  readonly iconBgClass: string;
  readonly label: string;
  readonly value?: string;
  readonly valueTone?: "muted" | "accent";
  readonly onClick: () => void;
}

function SettingsRow({
  icon,
  iconBgClass,
  label,
  value,
  valueTone = "muted",
  onClick,
}: SettingsRowProps) {
  return (
    <button
      type="button"
      onClick={() => {
        haptics.tick();
        onClick();
      }}
      className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-surface-subtle/80"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-xl",
            iconBgClass,
          )}
        >
          {icon}
        </span>
        <span className="truncate text-[15px] font-semibold text-text-main">
          {label}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {value && (
          <span
            className={cn(
              "max-w-[110px] truncate text-[13px] font-medium",
              valueTone === "accent"
                ? "font-bold text-primary dark:text-accent-lime"
                : "text-text-muted",
            )}
          >
            {value}
          </span>
        )}
        <ChevronRight
          className="h-4 w-4 text-text-muted/65"
          aria-hidden="true"
        />
      </div>
    </button>
  );
}

function getDisplayInitials(name: string): string {
  const withoutParens = name.replace(/\([^)]*\)/g, " ").trim();
  const cleaned = (withoutParens || name)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "T";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export function PWASettingsDrawer({
  open,
  initialSection = null,
  onOpenChange,
  onOpenIOSGuide,
}: PWASettingsDrawerProps) {
  const overlayId = useId();
  const { registerOverlay, unregisterOverlay } = useShellPortal();
  const { preference, setPreference } = useTheme();
  const auth = useCloudAuth();
  const appLock = useOptionalAppLock();
  const pushState = usePushClientState();

  const hapticsEnabled = useDeviceSettingsStore((s) => s.hapticsEnabled);
  const setHapticsEnabled = useDeviceSettingsStore((s) => s.setHapticsEnabled);
  const fallbackName = useDeviceSettingsStore((s) => s.displayName);

  const { needRefresh, isCheckingUpdate, applyUpdate, checkForUpdateNow } =
    usePWALifecycle();

  const [activeSection, setActiveSection] = useState<SettingsSectionId | null>(
    null,
  );
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [isRestoringBackup, setIsRestoringBackup] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const user = auth.user;
  const shownName = user?.displayName || fallbackName || "Tuấn Anh";
  const isAdmin = user?.role === "admin";
  const effectiveSection =
    activeSection === "members" && !isAdmin ? null : activeSection;

  useEffect(() => {
    if (open) {
      registerOverlay(overlayId);
      const safeInitial =
        initialSection === "members" && !isAdmin ? null : (initialSection ?? null);
      setActiveSection(safeInitial);
      if (isAdmin) {
        void cloudAuth.refreshSession();
      }
      return () => {
        unregisterOverlay(overlayId);
      };
    }
    unregisterOverlay(overlayId);
    return undefined;
  }, [initialSection, isAdmin, open, overlayId, registerOverlay, unregisterOverlay]);

  useEffect(() => {
    scrollContainerRef.current?.scrollTo({ top: 0 });
    dismissVirtualKeyboard();
  }, [activeSection]);

  const handleCloseAll = useCallback(() => {
    dismissVirtualKeyboard();
    setActiveSection(null);
    onOpenChange(false);
  }, [onOpenChange]);

  const handleBackAction = useCallback(() => {
    haptics.tick();
    dismissVirtualKeyboard();
    if (activeSection !== null) {
      setActiveSection(null);
      return;
    }
    onOpenChange(false);
  }, [activeSection, onOpenChange]);

  useOverlayBackBridge(open, handleBackAction);

  const handleExportBackup = async () => {
    if (isExportingBackup) return;
    haptics.tick();
    setIsExportingBackup(true);
    try {
      const res = await exportVaultBackupFile();
      haptics.success();
      toast.success(`Đã xuất ${res.recordCount} bản ghi (${res.fileName})`);
    } catch {
      haptics.warning();
      toast.error("Xuất tệp sao lưu thất bại");
    } finally {
      setIsExportingBackup(false);
    }
  };

  const handlePickRestoreFile = () => {
    haptics.tick();
    if (appLock) {
      appLock.grantFilePickerGrace(90_000);
    } else {
      grantFilePickerGrace(Date.now(), 90_000);
    }
    fileInputRef.current?.click();
  };

  const handleRestoreFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || isRestoringBackup) return;
    setIsRestoringBackup(true);
    try {
      const res = await restoreVaultBackupFile(file);
      if (res.ok) {
        haptics.success();
        await tanageQueryClient.invalidateQueries();
        toast.success(res.message);
      } else {
        haptics.warning();
        toast.error(res.message);
      }
    } catch {
      haptics.warning();
      toast.error("Khôi phục thất bại");
    } finally {
      setIsRestoringBackup(false);
    }
  };

  const themeLabel =
    THEME_OPTIONS.find((t) => t.id === preference)?.label ?? "Tự động";
  const buildSha = getClientBuildSha();

  return (
    <AnimatePresence>
      {open && (
        <m.div
          key="settings-drawer-root"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-70 flex justify-center bg-black/50"
        >
          <m.div
            initial={{ y: 24, opacity: 0.96 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 24, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            role="dialog"
            aria-modal="true"
            aria-label={
              effectiveSection ? SECTION_TITLES[effectiveSection] : "Cài đặt"
            }
            className="tanage-ambient-canvas flex h-[100dvh] w-full max-w-[430px] flex-col overflow-hidden text-text-main shadow-2xl"
          >
            <div className="tanage-safe-top shrink-0 bg-transparent" />

            {/* Sticky Top Bar */}
            <header className="tanage-glass-chrome tanage-chrome flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border-glass px-3">
              <div className="flex min-w-0 flex-1 items-center">
                {effectiveSection !== null ? (
                  <button
                    type="button"
                    onClick={handleBackAction}
                    className="tanage-chrome inline-flex min-h-[40px] items-center gap-0.5 rounded-xl px-1.5 text-[14px] font-semibold text-primary dark:text-accent-lime active:scale-96"
                  >
                    <ChevronLeft className="h-5 w-5" />
                    <span>Cài đặt</span>
                  </button>
                ) : (
                  <span className="px-2 text-[17px] font-extrabold tracking-tight text-text-main">
                    Cài đặt
                  </span>
                )}
              </div>

              {effectiveSection !== null && (
                <h2 className="truncate text-[15px] font-extrabold text-text-main">
                  {SECTION_TITLES[effectiveSection]}
                </h2>
              )}

              <div className="flex flex-1 justify-end">
                <button
                  type="button"
                  onClick={handleCloseAll}
                  className="tanage-chrome inline-flex min-h-[38px] items-center rounded-xl px-2.5 text-[14px] font-bold text-primary dark:text-accent-lime active:scale-96"
                >
                  Xong
                </button>
              </div>
            </header>

            {/* Hidden File Input for JSON Restore */}
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={(e) => void handleRestoreFileChange(e)}
              className="hidden"
            />

            {/* Main Scroll Area */}
            <div
              ref={scrollContainerRef}
              className="tanage-scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4"
            >
              {effectiveSection === null ? (
                <div className="space-y-5 pb-6">
                  {/* Top Profile Card -> Profile Sub-page */}
                  <button
                    type="button"
                    data-testid="settings-profile-card"
                    onClick={() => {
                      haptics.tick();
                      setActiveSection("profile");
                    }}
                    className="tanage-chrome tanage-glass-card tanage-tint-teal flex w-full items-center gap-3.5 rounded-2xl p-3.5 text-left active:scale-99"
                  >
                    <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary text-[16px] font-extrabold text-primary-foreground">
                      {getDisplayInitials(shownName)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="truncate text-[16px] font-extrabold text-text-main">
                          {shownName}
                        </p>
                        {isAdmin && <AdminDiamondBadge size={16} />}
                      </div>
                      <p className="truncate text-[12.5px] text-text-muted">
                        {user?.email ?? "Hồ sơ cá nhân"}
                      </p>
                      {isAdmin && <AdminRolePill className="mt-1" />}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {isAdmin && auth.pendingUsersCount > 0 && (
                        <span className="tanage-tabular rounded-full bg-alert-coral px-2 py-0.5 text-[11px] font-extrabold text-white">
                          {auth.pendingUsersCount}
                        </span>
                      )}
                      <ChevronRight className="h-4 w-4 text-text-muted/65" />
                    </div>
                  </button>

                  {/* Admin-only Governance Section */}
                  {isAdmin && (
                    <div className="space-y-1.5" data-testid="settings-admin-section">
                      <p className="px-1.5 text-[11px] font-bold tracking-wider text-text-muted uppercase">
                        Quản trị
                      </p>
                      <div className="tanage-glass-card tanage-tint-teal overflow-hidden rounded-2xl">
                        <button
                          type="button"
                          data-testid="settings-admin-members-row"
                          onClick={() => {
                            haptics.tick();
                            setActiveSection("members");
                          }}
                          className="tanage-chrome flex min-h-[56px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-surface-subtle/80"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-3">
                            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
                              <ShieldCheck className="h-4 w-4" />
                            </span>
                            <div className="min-w-0">
                              <span className="block truncate text-[15px] font-semibold text-text-main">
                                Duyệt thành viên
                              </span>
                              <span className="block truncate text-[11.5px] text-text-muted">
                                Phê duyệt, thu hồi &amp; thêm mới
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {auth.pendingUsersCount > 0 ? (
                              <span
                                data-testid="settings-admin-pending-badge"
                                className="tanage-tabular rounded-full bg-alert-coral px-2.5 py-0.5 text-[11.5px] font-extrabold text-white shadow-xs"
                              >
                                {auth.pendingUsersCount} chờ
                              </span>
                            ) : (
                              <span className="text-[12.5px] font-medium text-text-muted">
                                Quản lý
                              </span>
                            )}
                            <ChevronRight
                              className="h-4 w-4 text-text-muted/65"
                              aria-hidden="true"
                            />
                          </div>
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Group 1: Experience */}
                  <div className="space-y-1.5">
                    <p className="px-1.5 text-[11px] font-bold tracking-wider text-text-muted uppercase">
                      Trải nghiệm
                    </p>
                    <div className="tanage-glass-card tanage-tint-indigo divide-y divide-border-glass/60 overflow-hidden rounded-2xl">
                      <SettingsRow
                        icon={<Palette className="h-4 w-4" />}
                        iconBgClass="bg-indigo-500/15 text-indigo-500"
                        label="Giao diện"
                        value={themeLabel}
                        onClick={() => setActiveSection("appearance")}
                      />
                      <SettingsRow
                        icon={<BellRing className="h-4 w-4" />}
                        iconBgClass="bg-alert-coral/15 text-alert-coral"
                        label="Thông báo"
                        value={
                          pushState.isSubscribedOnThisDevice ? "Đang bật" : "Tắt"
                        }
                        valueTone={
                          pushState.isSubscribedOnThisDevice
                            ? "accent"
                            : "muted"
                        }
                        onClick={() => setActiveSection("notifications")}
                      />
                    </div>
                  </div>

                  {/* Group 2: System */}
                  <div className="space-y-1.5">
                    <p className="px-1.5 text-[11px] font-bold tracking-wider text-text-muted uppercase">
                      Hệ thống
                    </p>
                    <div className="tanage-glass-card tanage-tint-emerald divide-y divide-border-glass/60 overflow-hidden rounded-2xl">
                      <SettingsRow
                        icon={<Lock className="h-4 w-4" />}
                        iconBgClass="bg-emerald-500/15 text-emerald-500"
                        label="Bảo mật"
                        value={appLock?.lockConfig.enabled ? "Đã bật" : "Tắt"}
                        onClick={() => setActiveSection("security")}
                      />
                      <SettingsRow
                        icon={<HardDrive className="h-4 w-4" />}
                        iconBgClass="bg-sky-500/15 text-sky-500"
                        label="Sao lưu dữ liệu"
                        onClick={() => setActiveSection("backup")}
                      />
                      <SettingsRow
                        icon={<Info className="h-4 w-4" />}
                        iconBgClass="bg-surface-subtle text-text-main"
                        label="Phiên bản"
                        value={needRefresh ? "Có bản mới" : APP_VERSION_LABEL}
                        valueTone={needRefresh ? "accent" : "muted"}
                        onClick={() => setActiveSection("version")}
                      />
                    </div>
                  </div>
                </div>
              ) : effectiveSection === "profile" ? (
                <ProfileSettingsPanel
                  onCloseParentDrawer={handleCloseAll}
                  onOpenMembersManager={
                    isAdmin ? () => setActiveSection("members") : undefined
                  }
                />
              ) : effectiveSection === "members" ? (
                <AdminMembersPanel />
              ) : effectiveSection === "appearance" ? (
                <div className="space-y-4">
                  <div className="grid grid-cols-3 gap-2">
                    {THEME_OPTIONS.map(({ id, label, Icon }) => {
                      const active = preference === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => {
                            haptics.tick();
                            setPreference(id);
                          }}
                          className={cn(
                            "tanage-chrome flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-2xl border active:scale-96",
                            active
                              ? "border-accent-lime bg-accent-lime/15 text-text-main"
                              : "border-border-glass bg-surface-solid text-text-muted",
                          )}
                        >
                          <Icon className="h-5 w-5" />
                          <span className="text-[13px] font-bold">{label}</span>
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={hapticsEnabled}
                    onClick={() => {
                      setHapticsEnabled(!hapticsEnabled);
                      haptics.tick();
                    }}
                    className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 rounded-2xl border border-border-glass bg-surface-solid px-4"
                  >
                    <div className="flex items-center gap-3">
                      <Vibrate className="h-4 w-4 text-text-muted" />
                      <span className="text-[14.5px] font-semibold text-text-main">
                        Rung phản hồi
                      </span>
                    </div>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "relative inline-flex h-[26px] w-[46px] items-center rounded-full transition-colors",
                        hapticsEnabled ? "bg-accent-lime" : "bg-text-muted/25",
                      )}
                    >
                      <span
                        className={cn(
                          "inline-block h-[20px] w-[20px] rounded-full shadow-sm transition-transform",
                          hapticsEnabled
                            ? "translate-x-[23px] bg-accent-lime-foreground"
                            : "translate-x-[3px] bg-white dark:bg-surface-solid",
                        )}
                      />
                    </span>
                  </button>
                </div>
              ) : effectiveSection === "notifications" ? (
                <NotificationSettingsPanel
                  active={open && effectiveSection === "notifications"}
                  onOpenIOSGuide={onOpenIOSGuide}
                />
              ) : effectiveSection === "security" ? (
                <SecuritySettingsSheet onCloseParentDrawer={handleCloseAll} />
              ) : effectiveSection === "backup" ? (
                <div className="space-y-3">
                  <button
                    type="button"
                    disabled={isExportingBackup}
                    onClick={() => void handleExportBackup()}
                    className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 rounded-2xl border border-border-glass bg-surface-solid px-4 text-left active:scale-99 disabled:opacity-60"
                  >
                    <div className="flex items-center gap-3">
                      <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent-lime/20 text-primary dark:text-accent-lime">
                        <FileDown className="h-4.5 w-4.5" />
                      </span>
                      <span className="text-[14.5px] font-bold text-text-main">
                        {isExportingBackup
                          ? "Đang xuất tệp..."
                          : "Xuất bản sao lưu JSON"}
                      </span>
                    </div>
                  </button>

                  <button
                    type="button"
                    disabled={isRestoringBackup}
                    onClick={handlePickRestoreFile}
                    className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 rounded-2xl border border-border-glass bg-surface-solid px-4 text-left active:scale-99 disabled:opacity-60"
                  >
                    <div className="flex items-center gap-3">
                      <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-500/15 text-sky-500">
                        <FileUp className="h-4.5 w-4.5" />
                      </span>
                      <span className="text-[14.5px] font-bold text-text-main">
                        {isRestoringBackup
                          ? "Đang khôi phục..."
                          : "Khôi phục từ tệp JSON"}
                      </span>
                    </div>
                  </button>
                </div>
              ) : (
                /* Phiên bản — strictly version & update status only */
                <div className="space-y-4">
                  <div className="rounded-2xl border border-border-glass bg-surface-solid p-5 text-center">
                    <p className="text-[18px] font-extrabold text-text-main">
                      Tanage {APP_VERSION_LABEL}
                    </p>
                    <p className="tanage-tabular mt-1 font-mono text-[12px] text-text-muted">
                      Bản dựng {buildSha}
                    </p>
                    <div className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-surface-subtle px-3 py-1 text-[12px] font-semibold text-text-main">
                      {needRefresh ? (
                        <span className="text-primary dark:text-accent-lime">
                          Đã có bản cập nhật mới
                        </span>
                      ) : (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                          <span>Đang ở phiên bản mới nhất</span>
                        </>
                      )}
                    </div>
                  </div>

                  {needRefresh ? (
                    <button
                      type="button"
                      onClick={() => {
                        haptics.success();
                        void applyUpdate();
                      }}
                      className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14px] font-extrabold text-accent-lime-foreground active:scale-98"
                    >
                      <RefreshCw className="h-4 w-4" />
                      <span>Cập nhật ngay</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isCheckingUpdate}
                      onClick={() => {
                        haptics.tick();
                        void checkForUpdateNow().then(() => {
                          toast.info("Đã kiểm tra phiên bản mới nhất");
                        });
                      }}
                      className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-solid text-[14px] font-bold text-text-main active:scale-98 disabled:opacity-60"
                    >
                      <RefreshCw
                        className={
                          isCheckingUpdate
                            ? "h-4 w-4 animate-spin"
                            : "h-4 w-4"
                        }
                      />
                      <span>
                        {isCheckingUpdate
                          ? "Đang kiểm tra..."
                          : "Kiểm tra cập nhật"}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="tanage-safe-bottom shrink-0 bg-canvas" />
          </m.div>
        </m.div>
      )}
    </AnimatePresence>
  );
}
