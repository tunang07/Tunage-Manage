import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  Check,
  Loader2,
  LogOut,
  RefreshCw,
  UserCheck,
  UserX,
} from "lucide-react";
import { toast } from "sonner";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import type { CloudUserProfile } from "@/auth/cloud-auth";
import { AdminDiamondBadge } from "@/features/auth-ui/AdminDiamondBadge";
import { useOptionalAppLock } from "@/features/auth-ui/AppLockGuard";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { haptics } from "@/lib/haptics";

export interface ProfileSettingsPanelProps {
  readonly onCloseParentDrawer?: () => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "T";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export function ProfileSettingsPanel({
  onCloseParentDrawer,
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
    setSleepGoalHours(String(user.sleepGoalHours));
    setWorkoutGoalDays(String(user.workoutGoalDays));
  }, [user]);

  const loadMembers = useCallback(async () => {
    if (!isAdmin) return;
    setLoadingMembers(true);
    try {
      const list = await cloudAuth.listAdminUsers();
      setMembers(list);
    } finally {
      setLoadingMembers(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (isAdmin) {
      void loadMembers();
    }
  }, [isAdmin, loadMembers]);

  const parsedWeight = Math.max(
    30,
    Math.min(180, Number.parseFloat(weightKg) || 60),
  );
  const derivedWaterMl = Math.max(
    1200,
    Math.round((parsedWeight * 35) / 50) * 50,
  );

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
    <div className="space-y-4">
      {/* Identity Card */}
      <section className="flex items-center gap-3.5 rounded-2xl border border-border-glass bg-surface-subtle/50 p-4">
        <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-primary text-[18px] font-extrabold text-primary-foreground">
          {getInitials(user.displayName)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-[17px] font-extrabold text-text-main">
              {user.displayName}
            </h2>
            {isAdmin && <AdminDiamondBadge size={16} />}
          </div>
          <p className="truncate text-[12.5px] text-text-muted">{user.email}</p>
        </div>
      </section>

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
          <div className="mb-2.5 flex items-center justify-between">
            <p className="text-[11px] font-bold tracking-wider text-text-muted uppercase">
              Mục tiêu sức khỏe
            </p>
            <span className="tanage-tabular text-[11.5px] font-semibold text-primary dark:text-accent-lime">
              Nước: {derivedWaterMl} ml/ngày
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2">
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

      {/* Admin-only Member Approval Section */}
      {isAdmin && (
        <section className="space-y-2.5 rounded-2xl border border-border-glass bg-surface-subtle/45 p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] font-bold tracking-wider text-text-muted uppercase">
              Duyệt thành viên ({pendingMembers.length} chờ)
            </p>
            <button
              type="button"
              disabled={loadingMembers}
              onClick={() => void loadMembers()}
              aria-label="Làm mới danh sách"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted hover:text-text-main"
            >
              <RefreshCw
                className={
                  loadingMembers ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"
                }
              />
            </button>
          </div>

          {pendingMembers.length === 0 && activeMembers.length === 0 ? (
            <p className="text-[12.5px] text-text-muted">
              Chưa có yêu cầu đăng ký nào.
            </p>
          ) : (
            <div className="space-y-2">
              {pendingMembers.map((m) => (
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
                      aria-label="Từ chối"
                      className="tanage-chrome flex h-[34px] w-[34px] items-center justify-center rounded-lg border border-border-glass text-alert-coral active:scale-95 disabled:opacity-50"
                    >
                      <UserX className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}

              {activeMembers.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border-glass/70 bg-surface-solid px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-semibold text-text-main">
                      {m.displayName}
                    </p>
                    <p className="truncate text-[11.5px] text-text-muted">
                      {m.email}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busyUserId === m.id}
                    onClick={() => void handleRevoke(m.id)}
                    className="tanage-chrome min-h-[32px] shrink-0 rounded-lg border border-alert-coral/35 px-2.5 text-[11.5px] font-semibold text-alert-coral active:scale-95 disabled:opacity-50"
                  >
                    Thu hồi
                  </button>
                </div>
              ))}
            </div>
          )}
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
