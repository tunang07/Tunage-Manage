import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  AlertCircle,
  Check,
  ChevronRight,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  UserCheck,
  UserX,
} from "lucide-react";
import { toast } from "sonner";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import type { CloudUserProfile } from "@/auth/cloud-auth";
import {
  AdminDiamondBadge,
  AdminRolePill,
} from "@/features/auth-ui/AdminDiamondBadge";
import { useOptionalAppLock } from "@/features/auth-ui/AppLockGuard";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { haptics } from "@/lib/haptics";
import {
  DEFAULT_HEIGHT_CM,
  evaluateBodyMetrics,
  sanitizeHeightCm,
  sanitizeWeightKg,
} from "@/lib/health-engine";

export interface ProfileSettingsPanelProps {
  readonly onCloseParentDrawer?: () => void;
  readonly onOpenMembersManager?: () => void;
}

function getInitials(name: string): string {
  const withoutParens = name.replace(/\([^)]*\)/g, " ").trim();
  const cleaned = (withoutParens || name)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "T";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export function ProfileSettingsPanel({
  onCloseParentDrawer,
  onOpenMembersManager,
}: ProfileSettingsPanelProps) {
  const auth = useCloudAuth();
  const appLock = useOptionalAppLock();
  const user = auth.user;

  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [school, setSchool] = useState(
    user?.school ?? "ĐH Công nghệ - ĐHQGHN (UET)",
  );
  const [major, setMajor] = useState(user?.major ?? "Công nghệ thông tin");
  const [cohort, setCohort] = useState(user?.cohort ?? "Sinh viên năm 2");
  const [weightKg, setWeightKg] = useState(String(user?.weightKg ?? 60));
  const [heightCm, setHeightCm] = useState(
    String(user?.heightCm ?? DEFAULT_HEIGHT_CM),
  );
  const [sleepGoalHours, setSleepGoalHours] = useState(
    String(user?.sleepGoalHours ?? 7.5),
  );
  const [workoutGoalDays, setWorkoutGoalDays] = useState(
    String(user?.workoutGoalDays ?? 4),
  );
  const [saving, setSaving] = useState(false);

  // Admin-only member management state
  const [members, setMembers] = useState<readonly CloudUserProfile[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [membersLoadError, setMembersLoadError] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const isAdmin = user?.role === "admin";

  useEffect(() => {
    if (!user) return;
    setDisplayName(user.displayName);
    setSchool(user.school);
    setMajor(user.major);
    setCohort(user.cohort);
    setWeightKg(String(user.weightKg));
    setHeightCm(String(user.heightCm ?? DEFAULT_HEIGHT_CM));
    setSleepGoalHours(String(user.sleepGoalHours));
    setWorkoutGoalDays(String(user.workoutGoalDays));
  }, [user]);

  const loadMembers = useCallback(async () => {
    if (!isAdmin) return;
    setLoadingMembers(true);
    setMembersLoadError(null);
    try {
      const res = await cloudAuth.fetchAdminUsers();
      if (res.ok && res.data) {
        setMembers(res.data);
      } else {
        setMembersLoadError(res.message);
      }
    } finally {
      setLoadingMembers(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (isAdmin) {
      void loadMembers();
    }
  }, [isAdmin, loadMembers, auth.pendingUsersCount]);

  const parsedWeight = sanitizeWeightKg(Number.parseFloat(weightKg));
  const parsedHeight = sanitizeHeightCm(Number.parseFloat(heightCm));
  const bodyMetrics = evaluateBodyMetrics(parsedWeight, parsedHeight);
  const derivedWaterMl = bodyMetrics.baseWaterTargetMl;

  const handleSaveProfile = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saving) return;
    dismissVirtualKeyboard();
    setSaving(true);
    try {
      const res = await cloudAuth.updateProfile({
        displayName: displayName.trim() || user?.displayName || "Tuấn Anh",
        school: school.trim(),
        major: major.trim(),
        cohort: cohort.trim(),
        weightKg: parsedWeight,
        heightCm: parsedHeight,
        sleepGoalHours: Math.max(
          5,
          Math.min(11, Number.parseFloat(sleepGoalHours) || 7.5),
        ),
        waterGoalMl: derivedWaterMl,
        workoutGoalDays: Math.max(
          1,
          Math.min(7, Number.parseInt(workoutGoalDays, 10) || 4),
        ),
      });
      if (res.ok) {
        haptics.success();
        toast.success("Đã lưu hồ sơ");
      } else {
        haptics.warning();
        toast.error(res.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleApprove = async (targetId: string) => {
    setBusyUserId(targetId);
    try {
      const res = await cloudAuth.approveMember(targetId);
      if (res.ok) {
        haptics.success();
        toast.success(res.message);
        await loadMembers();
      } else {
        toast.error(res.message);
      }
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRevoke = async (targetId: string) => {
    setBusyUserId(targetId);
    try {
      const res = await cloudAuth.revokeMember(targetId);
      if (res.ok) {
        haptics.tick();
        toast.info(res.message);
        await loadMembers();
      } else {
        toast.error(res.message);
      }
    } finally {
      setBusyUserId(null);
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

  if (!user) return null;

  const pendingMembers = members.filter((m) => m.status === "pending");
  const activeMembers = members.filter(
    (m) => m.status === "approved" && m.id !== user.id,
  );

  const inputCls =
    "w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] text-text-main focus:border-accent-lime focus:outline-none";

  return (
    <div className="space-y-4 pb-6">
      {/* Identity Card */}
      <section
        data-testid="profile-identity-card"
        className="flex items-center gap-3.5 rounded-2xl border border-border-glass bg-surface-subtle/50 p-4"
      >
        <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-primary text-[18px] font-extrabold text-primary-foreground">
          {getInitials(user.displayName)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-[17px] font-extrabold text-text-main">
              {user.displayName}
            </h2>
            {isAdmin && <AdminDiamondBadge size={17} />}
          </div>
          <p className="truncate text-[12.5px] text-text-muted">{user.email}</p>
          {isAdmin && <AdminRolePill className="mt-1.5" />}
        </div>
      </section>

      {/* Admin-only Quick Approval Banner right at the top of Profile */}
      {isAdmin && (
        <section
          data-testid="profile-admin-approval-card"
          className={
            pendingMembers.length > 0
              ? "space-y-3 rounded-2xl border border-highlight-gold/45 bg-highlight-gold/10 p-4"
              : "space-y-2.5 rounded-2xl border border-border-glass bg-surface-subtle/45 p-3.5"
          }
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
                <ShieldCheck className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <p className="truncate text-[13.5px] font-extrabold text-text-main">
                    Duyệt thành viên
                  </p>
                  {pendingMembers.length > 0 && (
                    <span className="tanage-tabular rounded-full bg-alert-coral px-2 py-0.5 text-[10.5px] font-extrabold text-white">
                      {pendingMembers.length} chờ
                    </span>
                  )}
                </div>
                <p className="truncate text-[11.5px] text-text-muted">
                  {pendingMembers.length > 0
                    ? "Có yêu cầu mới đang chờ phê duyệt"
                    : `${activeMembers.length} thành viên đang hoạt động`}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={loadingMembers}
              onClick={() => {
                haptics.tick();
                void loadMembers();
              }}
              aria-label="Làm mới yêu cầu duyệt"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted hover:text-text-main"
            >
              <RefreshCw
                className={
                  loadingMembers ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"
                }
              />
            </button>
          </div>

          {membersLoadError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl border border-alert-coral/35 bg-alert-coral/10 px-3 py-2 text-[12px] text-alert-coral"
            >
              <span className="flex items-center gap-1.5 font-medium">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                {membersLoadError}
              </span>
              <button
                type="button"
                onClick={() => void loadMembers()}
                className="shrink-0 font-bold underline"
              >
                Thử lại
              </button>
            </div>
          )}

          {pendingMembers.length > 0 && (
            <div className="space-y-2">
              {pendingMembers.slice(0, 3).map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-highlight-gold/35 bg-surface-solid p-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13.5px] font-bold text-text-main">
                      {m.displayName}
                    </p>
                    <p className="truncate text-[11.5px] text-text-muted">
                      {m.email}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyUserId === m.id}
                      onClick={() => void handleApprove(m.id)}
                      className="tanage-chrome inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-accent-lime px-2.5 text-[12px] font-bold text-accent-lime-foreground active:scale-95 disabled:opacity-50"
                    >
                      <UserCheck className="h-3.5 w-3.5" />
                      <span>Duyệt</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyUserId === m.id}
                      onClick={() => void handleRevoke(m.id)}
                      aria-label={`Từ chối ${m.displayName}`}
                      className="tanage-chrome flex h-[34px] w-[34px] items-center justify-center rounded-lg border border-border-glass text-alert-coral active:scale-95 disabled:opacity-50"
                    >
                      <UserX className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {onOpenMembersManager && (
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                onOpenMembersManager();
              }}
              className="tanage-chrome flex min-h-[40px] w-full items-center justify-between rounded-xl border border-border-glass bg-surface-solid px-3 text-[12.5px] font-bold text-text-main active:scale-98"
            >
              <span>
                {pendingMembers.length > 3
                  ? `Xem tất cả ${pendingMembers.length} yêu cầu & quản lý thành viên`
                  : "Quản lý toàn bộ thành viên & thêm mới"}
              </span>
              <ChevronRight className="h-4 w-4 text-text-muted" />
            </button>
          )}
        </section>
      )}

      {/* Student Profile & Health Goals Form */}
      <form
        onSubmit={handleSaveProfile}
        className="space-y-3.5 rounded-2xl border border-border-glass bg-surface-subtle/45 p-4"
      >
        <p className="text-[11px] font-bold tracking-wider text-text-muted uppercase">
          Thông tin sinh viên
        </p>

        <div className="space-y-2.5">
          <label className="block space-y-1">
            <span className="text-[12px] font-semibold text-text-muted">
              Tên hiển thị
            </span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className={inputCls}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-semibold text-text-muted">
              Trường
            </span>
            <input
              type="text"
              value={school}
              onChange={(e) => setSchool(e.target.value)}
              className={inputCls}
            />
          </label>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className="text-[12px] font-semibold text-text-muted">
                Ngành học
              </span>
              <input
                type="text"
                value={major}
                onChange={(e) => setMajor(e.target.value)}
                className={inputCls}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[12px] font-semibold text-text-muted">
                Khóa / Năm
              </span>
              <input
                type="text"
                value={cohort}
                onChange={(e) => setCohort(e.target.value)}
                className={inputCls}
              />
            </label>
          </div>
        </div>

        <div className="border-t border-border-glass/60 pt-3">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-1.5">
            <p className="text-[11px] font-bold tracking-wider text-text-muted uppercase">
              Mục tiêu sức khỏe
            </p>
            <span className="tanage-tabular text-[11.5px] font-bold text-sky-600 dark:text-sky-400">
              Nước: {derivedWaterMl} ml/ngày (tối đa 2000 ml)
            </span>
          </div>

          <div className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-[12px]">
            <span className="font-semibold text-text-muted">
              BMI:{" "}
              <strong className="tanage-tabular text-text-main">
                {bodyMetrics.bmi.toFixed(1)}
              </strong>{" "}
              · {bodyMetrics.label}
            </span>
            <span className="tanage-tabular font-semibold text-sky-600 dark:text-sky-300">
              BSA {bodyMetrics.bsaM2.toFixed(2)} m²
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className="text-[11.5px] font-semibold text-text-muted">
                Chiều cao (cm)
              </span>
              <input
                type="number"
                min={120}
                max={230}
                step={0.5}
                inputMode="decimal"
                value={heightCm}
                onChange={(e) => setHeightCm(e.target.value)}
                className={`${inputCls} tanage-tabular`}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11.5px] font-semibold text-text-muted">
                Cân nặng (kg)
              </span>
              <input
                type="number"
                min={30}
                max={180}
                step={0.5}
                inputMode="decimal"
                value={weightKg}
                onChange={(e) => setWeightKg(e.target.value)}
                className={`${inputCls} tanage-tabular`}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11.5px] font-semibold text-text-muted">
                Ngủ (giờ)
              </span>
              <input
                type="number"
                min={5}
                max={11}
                step={0.5}
                inputMode="decimal"
                value={sleepGoalHours}
                onChange={(e) => setSleepGoalHours(e.target.value)}
                className={`${inputCls} tanage-tabular`}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11.5px] font-semibold text-text-muted">
                Tập / tuần
              </span>
              <input
                type="number"
                min={1}
                max={7}
                step={1}
                inputMode="numeric"
                value={workoutGoalDays}
                onChange={(e) => setWorkoutGoalDays(e.target.value)}
                className={`${inputCls} tanage-tabular`}
              />
            </label>
          </div>
        </div>

        <button
          type="submit"
          disabled={saving}
          className="tanage-chrome flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-accent-lime text-[14px] font-extrabold text-accent-lime-foreground active:scale-98 disabled:opacity-60"
        >
          {saving ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Check className="h-4 w-4" />
          )}
          <span>Lưu hồ sơ</span>
        </button>
      </form>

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
