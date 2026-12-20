import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  Clock3,
  Eye,
  EyeOff,
  Loader2,
  LogOut,
  RefreshCw,
  ScanFace,
  ShieldOff,
} from "lucide-react";
import { toast } from "sonner";
import {
  getRememberedIdentifier,
  setRememberedIdentifier,
} from "@/auth/appLock";
import {
  detectBiometricHardwareLabel,
  hasEnrolledFaceIdPasskey,
  verifyFaceIdPasskeyDetailed,
} from "@/auth/biometricService";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import type { CloudUserProfile } from "@/auth/cloud-auth";
import { InteractiveLamp } from "@/features/auth-ui/InteractiveLamp";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";

export interface LoginUIProps {
  readonly isReunlockMode?: boolean;
  readonly onUnlockSuccess: (user: CloudUserProfile) => void;
}

type AuthTab = "login" | "register";

export function LoginUI({
  isReunlockMode = false,
  onUnlockSuccess,
}: LoginUIProps) {
  const auth = useCloudAuth();
  const [tab, setTab] = useState<AuthTab>("login");
  const [isLampLit, setIsLampLit] = useState(true);

  const [email, setEmail] = useState<string>(
    () => auth.user?.email || getRememberedIdentifier() || "",
  );
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [biometricBusy, setBiometricBusy] = useState(false);

  const hardwareLabel = detectBiometricHardwareLabel();
  const canUseBiometricUnlock =
    isReunlockMode && hasEnrolledFaceIdPasskey();

  useEffect(() => {
    if (auth.user?.email && !email) {
      setEmail(auth.user.email);
    }
  }, [auth.user?.email, email]);

  // Auto-poll approval status every 5s (and on visibility return) while awaiting Admin approval
  useEffect(() => {
    if (auth.phase !== "pending_approval") return undefined;

    let stopped = false;
    const poll = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      const next = await cloudAuth.refreshSession();
      if (stopped) return;
      if (next.phase === "authenticated" && next.user) {
        haptics.success();
        toast.success("Tài khoản đã được Admin duyệt!");
        onUnlockSuccess(next.user);
      } else if (next.phase === "revoked") {
        haptics.warning();
        toast.error("Yêu cầu tạo tài khoản không được duyệt hoặc đã bị thu hồi.");
      }
    };

    const intervalId = window.setInterval(() => {
      void poll();
    }, 5_000);
    const onVisChange = () => {
      if (document.visibilityState === "visible") {
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisChange);

    return () => {
      stopped = true;
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, [auth.phase, onUnlockSuccess]);

  const handleToggleLamp = useCallback(() => {
    setIsLampLit((prev) => !prev);
  }, []);

  const handleBiometricUnlock = useCallback(async () => {
    if (!auth.user || biometricBusy) return;
    haptics.tick();
    setBiometricBusy(true);
    setErrorMessage(null);
    try {
      const outcome = await verifyFaceIdPasskeyDetailed();
      if (outcome.ok) {
        haptics.success();
        onUnlockSuccess(auth.user);
      } else if (!outcome.aborted) {
        haptics.warning();
        setErrorMessage(
          "Không thể xác thực sinh trắc học. Vui lòng nhập mật khẩu.",
        );
      }
    } finally {
      setBiometricBusy(false);
    }
  }, [auth.user, biometricBusy, onUnlockSuccess]);

  const handleLoginSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;

    const cleanEmail = (isReunlockMode && auth.user?.email
      ? auth.user.email
      : email
    )
      .trim()
      .toLowerCase();

    if (!cleanEmail || !password) {
      haptics.warning();
      setErrorMessage("Vui lòng nhập đầy đủ email và mật khẩu.");
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await cloudAuth.login(cleanEmail, password);
      if (!res.ok || !res.data) {
        haptics.warning();
        setErrorMessage(res.message);
        return;
      }

      setRememberedIdentifier(cleanEmail);
      setPassword("");
      haptics.success();

      if (res.data.status === "approved") {
        onUnlockSuccess(res.data);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegisterSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = displayName.trim();

    if (cleanName.length < 2) {
      haptics.warning();
      setErrorMessage("Vui lòng nhập họ tên hiển thị.");
      return;
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      haptics.warning();
      setErrorMessage("Email không hợp lệ.");
      return;
    }
    if (password.length < 8) {
      haptics.warning();
      setErrorMessage("Mật khẩu cần tối thiểu 8 ký tự.");
      return;
    }
    if (password !== confirmPassword) {
      haptics.warning();
      setErrorMessage("Mật khẩu xác nhận không khớp.");
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await cloudAuth.register({
        email: cleanEmail,
        password,
        displayName: cleanName,
      });
      if (!res.ok) {
        haptics.warning();
        setErrorMessage(res.message);
        return;
      }
      setRememberedIdentifier(cleanEmail);
      setPassword("");
      setConfirmPassword("");
      haptics.success();
      toast.success("Đã gửi yêu cầu đăng ký");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCheckApprovalStatus = async () => {
    if (checkingStatus) return;
    haptics.tick();
    setCheckingStatus(true);
    try {
      const next = await cloudAuth.refreshSession();
      if (next.phase === "authenticated" && next.user) {
        haptics.success();
        toast.success("Tài khoản đã được Admin duyệt!");
        onUnlockSuccess(next.user);
      } else if (next.phase === "pending_approval") {
        toast.info("Tài khoản vẫn đang chờ Admin duyệt");
      } else if (next.phase === "revoked") {
        haptics.warning();
        toast.error("Yêu cầu tạo tài khoản không được duyệt hoặc đã bị thu hồi.");
      }
    } finally {
      setCheckingStatus(false);
    }
  };

  const handleSignOut = async () => {
    haptics.tick();
    await cloudAuth.logout();
    setPassword("");
    setErrorMessage(null);
  };

  // Pending Approval State
  if (auth.phase === "pending_approval" && auth.user) {
    return (
      <div className="flex min-h-[100dvh] w-full justify-center overflow-y-auto bg-stage">
        <main className="tanage-safe-top tanage-safe-bottom flex min-h-[100dvh] w-full max-w-[430px] flex-col items-center justify-center bg-canvas px-6 py-8 text-text-main">
          <InteractiveLamp isLit={isLampLit} onToggle={handleToggleLamp} />

          <div className="mt-4 w-full space-y-4 rounded-[26px] border border-border-glass bg-surface-solid p-5 text-center shadow-xl">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-highlight-gold/15 text-highlight-gold">
              <Clock3 className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-[18px] font-extrabold text-text-main">
                Đang chờ Admin duyệt
              </h1>
              <p className="mt-1.5 text-[13px] leading-relaxed text-text-muted">
                Tài khoản <strong className="text-text-main">{auth.user.email}</strong> đã được tạo. Bạn có thể sử dụng ngay sau khi Admin phê duyệt.
              </p>
              <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-surface-subtle px-2.5 py-1 text-[11px] font-medium text-text-muted">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent-lime" />
                Tự động kiểm tra trạng thái duyệt...
              </p>
            </div>

            <div className="space-y-2 pt-1">
              <button
                type="button"
                disabled={checkingStatus}
                onClick={() => void handleCheckApprovalStatus()}
                className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14px] font-extrabold text-accent-lime-foreground active:scale-98 disabled:opacity-60"
              >
                {checkingStatus ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                <span>Kiểm tra trạng thái</span>
              </button>

              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle text-[13.5px] font-semibold text-text-muted active:scale-98"
              >
                <LogOut className="h-4 w-4" />
                <span>Đăng xuất</span>
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // Revoked State
  if (auth.phase === "revoked") {
    return (
      <div className="flex min-h-[100dvh] w-full justify-center overflow-y-auto bg-stage">
        <main className="tanage-safe-top tanage-safe-bottom flex min-h-[100dvh] w-full max-w-[430px] flex-col items-center justify-center bg-canvas px-6 py-8 text-text-main">
          <div className="w-full space-y-4 rounded-[26px] border border-alert-coral/35 bg-surface-solid p-5 text-center shadow-xl">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-alert-coral/15 text-alert-coral">
              <ShieldOff className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-[18px] font-extrabold text-text-main">
                Chưa được duyệt hoặc đã thu hồi
              </h1>
              <p className="mt-1.5 text-[13px] leading-relaxed text-text-muted">
                Yêu cầu tham gia chưa được phê duyệt hoặc tài khoản đã bị thu hồi quyền truy cập. Liên hệ Admin nếu bạn cần cấp lại quyền.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle text-[14px] font-bold text-text-main active:scale-98"
            >
              <LogOut className="h-4 w-4" />
              <span>Quay lại đăng nhập</span>
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="flex min-h-[100dvh] w-full justify-center overflow-y-auto bg-stage">
      <main className="tanage-safe-top tanage-safe-bottom flex min-h-[100dvh] w-full max-w-[430px] flex-col items-center justify-center bg-canvas px-6 py-8 text-text-main">
        {/* Signature Interactive Desk Lamp */}
        <InteractiveLamp isLit={isLampLit} onToggle={handleToggleLamp} />

        <div className="mt-2 text-center">
          <h1 className="text-[24px] font-extrabold tracking-tight text-text-main">
            Tanage
          </h1>
          {isReunlockMode && auth.user && (
            <p className="mt-0.5 text-[13px] font-semibold text-text-muted">
              {auth.user.displayName}
            </p>
          )}
        </div>

        <section className="mt-5 w-full rounded-[26px] border border-border-glass bg-surface-solid p-5 shadow-xl">
          {/* Login / Sign-up Switcher (hidden on device re-unlock) */}
          {!isReunlockMode && (
            <div className="mb-4 grid grid-cols-2 rounded-2xl bg-surface-subtle p-1">
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setTab("login");
                  setErrorMessage(null);
                }}
                className={cn(
                  "tanage-chrome min-h-[38px] rounded-xl text-[13px] font-bold transition-colors",
                  tab === "login"
                    ? "bg-surface-solid text-text-main shadow-sm"
                    : "text-text-muted",
                )}
              >
                Đăng nhập
              </button>
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setTab("register");
                  setErrorMessage(null);
                }}
                className={cn(
                  "tanage-chrome min-h-[38px] rounded-xl text-[13px] font-bold transition-colors",
                  tab === "register"
                    ? "bg-surface-solid text-text-main shadow-sm"
                    : "text-text-muted",
                )}
              >
                Tạo tài khoản
              </button>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="mb-3.5 rounded-2xl border border-alert-coral/35 bg-alert-coral/10 px-3.5 py-2.5 text-[12.5px] font-medium text-alert-coral"
            >
              {errorMessage}
            </div>
          )}

          {tab === "login" || isReunlockMode ? (
            <form onSubmit={handleLoginSubmit} className="space-y-3">
              {!isReunlockMode && (
                <div className="space-y-1">
                  <label
                    htmlFor="tanage-login-email"
                    className="block text-[12px] font-semibold text-text-muted"
                  >
                    Email
                  </label>
                  <input
                    id="tanage-login-email"
                    type="email"
                    autoComplete="username"
                    inputMode="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="w-full rounded-xl border border-border-glass bg-canvas px-3.5 py-2.5 text-[16px] text-text-main placeholder:text-text-muted/50 focus:border-accent-lime focus:outline-none"
                  />
                </div>
              )}

              <div className="space-y-1">
                <label
                  htmlFor="tanage-login-password"
                  className="block text-[12px] font-semibold text-text-muted"
                >
                  Mật khẩu
                </label>
                <div className="relative">
                  <input
                    id="tanage-login-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Nhập mật khẩu"
                    className="w-full rounded-xl border border-border-glass bg-canvas py-2.5 pr-11 pl-3.5 text-[16px] text-text-main placeholder:text-text-muted/50 focus:border-accent-lime focus:outline-none"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute top-1/2 right-2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={submitting}
                  className="tanage-chrome flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14.5px] font-extrabold text-accent-lime-foreground active:scale-98 disabled:opacity-60"
                >
                  {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                  <span>{isReunlockMode ? "Mở khóa" : "Đăng nhập"}</span>
                </button>

                {canUseBiometricUnlock && (
                  <button
                    type="button"
                    disabled={biometricBusy}
                    onClick={() => void handleBiometricUnlock()}
                    aria-label={`Mở khóa bằng ${hardwareLabel}`}
                    className="tanage-chrome flex h-[48px] w-[52px] shrink-0 items-center justify-center rounded-2xl border border-border-glass bg-surface-subtle text-primary dark:text-accent-lime active:scale-95"
                  >
                    {biometricBusy ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : (
                      <ScanFace className="h-5 w-5" />
                    )}
                  </button>
                )}
              </div>

              {isReunlockMode && (
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="mt-1 flex min-h-[38px] w-full items-center justify-center text-[12.5px] font-semibold text-text-muted"
                >
                  Đăng nhập tài khoản khác
                </button>
              )}
            </form>
          ) : (
            <form onSubmit={handleRegisterSubmit} className="space-y-3">
              <div className="space-y-1">
                <label
                  htmlFor="tanage-reg-name"
                  className="block text-[12px] font-semibold text-text-muted"
                >
                  Tên hiển thị
                </label>
                <input
                  id="tanage-reg-name"
                  type="text"
                  autoComplete="name"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Ví dụ: Minh Khôi"
                  className="w-full rounded-xl border border-border-glass bg-canvas px-3.5 py-2.5 text-[16px] text-text-main placeholder:text-text-muted/50 focus:border-accent-lime focus:outline-none"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="tanage-reg-email"
                  className="block text-[12px] font-semibold text-text-muted"
                >
                  Email
                </label>
                <input
                  id="tanage-reg-email"
                  type="email"
                  autoComplete="email"
                  inputMode="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  className="w-full rounded-xl border border-border-glass bg-canvas px-3.5 py-2.5 text-[16px] text-text-main placeholder:text-text-muted/50 focus:border-accent-lime focus:outline-none"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="tanage-reg-password"
                  className="block text-[12px] font-semibold text-text-muted"
                >
                  Mật khẩu (tối thiểu 8 ký tự)
                </label>
                <input
                  id="tanage-reg-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Tạo mật khẩu"
                  className="w-full rounded-xl border border-border-glass bg-canvas px-3.5 py-2.5 text-[16px] text-text-main placeholder:text-text-muted/50 focus:border-accent-lime focus:outline-none"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="tanage-reg-confirm"
                  className="block text-[12px] font-semibold text-text-muted"
                >
                  Xác nhận mật khẩu
                </label>
                <input
                  id="tanage-reg-confirm"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Nhập lại mật khẩu"
                  className="w-full rounded-xl border border-border-glass bg-canvas px-3.5 py-2.5 text-[16px] text-text-main placeholder:text-text-muted/50 focus:border-accent-lime focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="tanage-chrome mt-1 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl bg-accent-lime text-[14.5px] font-extrabold text-accent-lime-foreground active:scale-98 disabled:opacity-60"
              >
                {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>Gửi yêu cầu tạo tài khoản</span>
              </button>
            </form>
          )}
        </section>
      </main>
    </div>
  );
}
