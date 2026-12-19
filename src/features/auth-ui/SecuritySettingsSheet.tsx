import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  ChevronDown,
  KeyRound,
  Loader2,
  LogOut,
  ScanFace,
  Shield,
  Smartphone,
} from "lucide-react";
import { toast } from "sonner";
import { AUTO_LOCK_TIMEOUT_OPTIONS } from "@/auth/appLock";
import {
  detectBiometricHardwareLabel,
  detectCapability,
  hasEnrolledFaceIdPasskey,
  registerFaceIdPasskey,
  removeStoredPasskeys,
} from "@/auth/biometricService";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import type { CloudDeviceSession } from "@/auth/cloud-auth";
import { useOptionalAppLock } from "@/features/auth-ui/AppLockGuard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";

export interface SecuritySettingsSheetProps {
  readonly onCloseParentDrawer?: () => void;
}

function TogglePill({ checked }: { readonly checked: boolean }) {
  return (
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
  );
}

export function SecuritySettingsSheet({
  onCloseParentDrawer,
}: SecuritySettingsSheetProps) {
  const appLock = useOptionalAppLock();
  const auth = useCloudAuth();

  const [biometricSupported, setBiometricSupported] = useState(false);
  const [biometricEnrolled, setBiometricEnrolled] = useState(() =>
    hasEnrolledFaceIdPasskey(),
  );
  const [biometricBusy, setBiometricBusy] = useState(false);

  const [passwordOpen, setPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);

  const [sessions, setSessions] = useState<readonly CloudDeviceSession[]>([]);
  const [signingOut, setSigningOut] = useState(false);

  const hardwareLabel = detectBiometricHardwareLabel();

  useEffect(() => {
    void detectCapability()
      .then((cap) =>
        setBiometricSupported(
          cap.supported && cap.platformAuthenticatorAvailable,
        ),
      )
      .catch(() => setBiometricSupported(false));
    void cloudAuth
      .listDeviceSessions()
      .then((list) => setSessions(list))
      .catch(() => undefined);
  }, []);

  const handleToggleLock = () => {
    if (!appLock) return;
    haptics.tick();
    appLock.setLockEnabled(!appLock.lockConfig.enabled);
  };

  const handleToggleBiometric = async () => {
    if (biometricBusy || !auth.user) return;
    haptics.tick();
    setBiometricBusy(true);
    try {
      if (biometricEnrolled) {
        removeStoredPasskeys();
        setBiometricEnrolled(false);
        toast.info(`Đã tắt ${hardwareLabel}`);
      } else {
        const res = await registerFaceIdPasskey({
          accountId: auth.user.id,
          userName: auth.user.email,
          displayName: auth.user.displayName,
        });
        if (res.ok) {
          haptics.success();
          setBiometricEnrolled(true);
          toast.success(`Đã bật ${hardwareLabel}`);
        } else {
          toast.error(res.error ?? `Không thể bật ${hardwareLabel}`);
        }
      }
    } finally {
      setBiometricBusy(false);
    }
  };

  const handleChangePassword = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (passwordBusy) return;
    if (newPassword.length < 8) {
      haptics.warning();
      toast.error("Mật khẩu mới cần tối thiểu 8 ký tự");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      haptics.warning();
      toast.error("Mật khẩu xác nhận không khớp");
      return;
    }

    setPasswordBusy(true);
    try {
      const res = await cloudAuth.changePassword(currentPassword, newPassword);
      if (res.ok) {
        haptics.success();
        toast.success(res.message);
        setCurrentPassword("");
        setNewPassword("");
        setConfirmNewPassword("");
        setPasswordOpen(false);
      } else {
        haptics.warning();
        toast.error(res.message);
      }
    } finally {
      setPasswordBusy(false);
    }
  };

  const handleSignOut = async () => {
    if (signingOut) return;
    haptics.threshold();
    setSigningOut(true);
    try {
      onCloseParentDrawer?.();
      if (appLock) {
        await appLock.signOut();
      } else {
        await cloudAuth.logout();
      }
    } finally {
      setSigningOut(false);
    }
  };

  const lockEnabled = appLock?.lockConfig.enabled ?? false;
  const activeTimeout =
    appLock?.lockConfig.timeoutMin === 1 ||
    appLock?.lockConfig.timeoutMin === 5 ||
    appLock?.lockConfig.timeoutMin === 15
      ? appLock.lockConfig.timeoutMin
      : 5;

  return (
    <div className="space-y-4">
      {/* 1. App Lock & Timeout */}
      <section className="overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
        <button
          type="button"
          role="switch"
          aria-checked={lockEnabled}
          onClick={handleToggleLock}
          className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/12 text-primary dark:bg-accent-lime/15 dark:text-accent-lime">
              <Shield className="h-4 w-4" />
            </span>
            <span className="text-[14.5px] font-semibold text-text-main">
              Khóa ứng dụng
            </span>
          </div>
          <TogglePill checked={lockEnabled} />
        </button>

        {lockEnabled && (
          <div className="space-y-3 border-t border-border-glass/70 px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-medium text-text-muted">
                Tự khóa sau
              </span>
              <div className="grid grid-cols-3 gap-1.5">
                {AUTO_LOCK_TIMEOUT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      haptics.tick();
                      appLock?.setTimeoutMin(opt.value);
                    }}
                    className={cn(
                      "tanage-chrome tanage-tabular min-h-[32px] rounded-lg border px-2.5 text-[12px] font-bold active:scale-95",
                      activeTimeout === opt.value
                        ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                        : "border-border-glass bg-surface-solid text-text-muted",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {biometricSupported && (
              <button
                type="button"
                role="switch"
                aria-checked={biometricEnrolled}
                disabled={biometricBusy}
                onClick={() => void handleToggleBiometric()}
                className="flex min-h-[42px] w-full items-center justify-between gap-3 border-t border-border-glass/60 pt-2.5 text-left"
              >
                <div className="flex items-center gap-2.5">
                  <ScanFace className="h-4 w-4 text-primary dark:text-accent-lime" />
                  <span className="text-[13.5px] font-semibold text-text-main">
                    Mở khóa bằng {hardwareLabel}
                  </span>
                </div>
                <TogglePill checked={biometricEnrolled} />
              </button>
            )}
          </div>
        )}
      </section>

      {/* 2. Change Account Password */}
      <section className="overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
        <button
          type="button"
          onClick={() => {
            haptics.tick();
            setPasswordOpen((v) => !v);
          }}
          className="tanage-chrome flex min-h-[54px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-surface-solid text-text-main">
              <KeyRound className="h-4 w-4" />
            </span>
            <span className="text-[14.5px] font-semibold text-text-main">
              Đổi mật khẩu
            </span>
          </div>
          <ChevronDown
            className={cn(
              "h-4 w-4 text-text-muted transition-transform",
              passwordOpen && "rotate-180",
            )}
          />
        </button>

        {passwordOpen && (
          <form
            onSubmit={handleChangePassword}
            className="space-y-2.5 border-t border-border-glass/70 p-3.5"
          >
            <input
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder="Mật khẩu hiện tại"
              className="w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] text-text-main focus:border-accent-lime focus:outline-none"
            />
            <input
              type="password"
              required
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Mật khẩu mới (tối thiểu 8 ký tự)"
              className="w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] text-text-main focus:border-accent-lime focus:outline-none"
            />
            <input
              type="password"
              required
              autoComplete="new-password"
              value={confirmNewPassword}
              onChange={(e) => setConfirmNewPassword(e.target.value)}
              placeholder="Xác nhận mật khẩu mới"
              className="w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] text-text-main focus:border-accent-lime focus:outline-none"
            />
            <button
              type="submit"
              disabled={passwordBusy}
              className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-accent-lime text-[13.5px] font-extrabold text-accent-lime-foreground active:scale-98 disabled:opacity-60"
            >
              {passwordBusy && <Loader2 className="h-4 w-4 animate-spin" />}
              <span>Cập nhật mật khẩu</span>
            </button>
          </form>
        )}
      </section>

      {/* 3. Active Devices & Sign Out */}
      {sessions.length > 0 && (
        <section className="space-y-2">
          <p className="px-1 text-[11px] font-bold tracking-wider text-text-muted uppercase">
            Thiết bị đang đăng nhập ({sessions.length})
          </p>
          <div className="divide-y divide-border-glass/60 overflow-hidden rounded-2xl border border-border-glass bg-surface-subtle/45">
            {sessions.slice(0, 5).map((ses) => (
              <div
                key={ses.id}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Smartphone className="h-4 w-4 shrink-0 text-text-muted" />
                  <span className="truncate text-[13.5px] font-semibold text-text-main">
                    {ses.deviceLabel}
                  </span>
                </div>
                {ses.isCurrent && (
                  <span className="shrink-0 rounded-full bg-accent-lime/20 px-2 py-0.5 text-[10.5px] font-bold text-primary dark:text-accent-lime">
                    Thiết bị này
                  </span>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      <button
        type="button"
        disabled={signingOut}
        onClick={() => void handleSignOut()}
        className="tanage-chrome flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl border border-alert-coral/35 bg-alert-coral/10 text-[14px] font-bold text-alert-coral active:scale-98 disabled:opacity-60"
      >
        {signingOut ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <LogOut className="h-4 w-4" />
        )}
        <span>Đăng xuất</span>
      </button>
    </div>
  );
}
