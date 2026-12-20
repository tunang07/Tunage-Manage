import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  AlertCircle,
  Clock3,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserPlus,
  UserX,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cloudAuth, useCloudAuth } from "@/auth/cloud-auth";
import type { CloudUserProfile } from "@/auth/cloud-auth";
import { dismissVirtualKeyboard } from "@/hooks/use-visual-viewport-keyboard";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";

type MemberFilterTab = "pending" | "approved" | "revoked";

function getInitials(name: string): string {
  const withoutParens = name.replace(/\([^)]*\)/g, " ").trim();
  const cleaned = (withoutParens || name)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "U";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

function formatVnTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return "";
  try {
    return new Intl.DateTimeFormat("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      hour: "2-digit",
      minute: "2-digit",
      day: "2-digit",
      month: "2-digit",
    }).format(new Date(epochMs));
  } catch {
    return "";
  }
}

export function AdminMembersPanel() {
  const auth = useCloudAuth();
  const user = auth.user;
  const isAdmin = user?.role === "admin";

  const [members, setMembers] = useState<readonly CloudUserProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<MemberFilterTab>("pending");
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Direct add member form state
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [creatingMember, setCreatingMember] = useState(false);

  const loadMembers = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await cloudAuth.fetchAdminUsers();
      if (res.ok && res.data) {
        setMembers(res.data);
      } else {
        setLoadError(res.message);
      }
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (isAdmin) {
      void loadMembers();
    }
  }, [isAdmin, loadMembers, auth.pendingUsersCount]);

  if (!isAdmin || !user) return null;

  const nonAdminMembers = members.filter(
    (m) => m.id !== user.id && m.role !== "admin",
  );
  const pendingMembers = nonAdminMembers.filter((m) => m.status === "pending");
  const approvedMembers = nonAdminMembers.filter((m) => m.status === "approved");
  const revokedMembers = nonAdminMembers.filter((m) => m.status === "revoked");

  const visibleMembers =
    activeTab === "pending"
      ? pendingMembers
      : activeTab === "approved"
        ? approvedMembers
        : revokedMembers;

  const handleApprove = async (target: CloudUserProfile) => {
    setBusyUserId(target.id);
    setConfirmDeleteId(null);
    try {
      const res = await cloudAuth.approveMember(target.id);
      if (res.ok) {
        haptics.success();
        toast.success(`Đã duyệt tài khoản ${target.displayName}`);
        await loadMembers();
      } else {
        haptics.warning();
        toast.error(res.message);
      }
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRevoke = async (target: CloudUserProfile, wasPending: boolean) => {
    setBusyUserId(target.id);
    setConfirmDeleteId(null);
    try {
      const res = await cloudAuth.revokeMember(target.id);
      if (res.ok) {
        haptics.tick();
        toast.info(
          wasPending
            ? `Đã từ chối yêu cầu của ${target.displayName}`
            : `Đã thu hồi quyền của ${target.displayName}`,
        );
        await loadMembers();
      } else {
        haptics.warning();
        toast.error(res.message);
      }
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDelete = async (target: CloudUserProfile) => {
    setBusyUserId(target.id);
    try {
      const res = await cloudAuth.deleteMember(target.id);
      if (res.ok) {
        haptics.threshold();
        toast.success(`Đã xóa tài khoản ${target.displayName}`);
        setConfirmDeleteId(null);
        await loadMembers();
      } else {
        haptics.warning();
        toast.error(res.message);
      }
    } finally {
      setBusyUserId(null);
    }
  };

  const handleCreateDirectMember = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (creatingMember) return;
    const cleanName = newName.trim();
    const cleanEmail = newEmail.trim().toLowerCase();

    if (cleanName.length < 2) {
      haptics.warning();
      toast.error("Vui lòng nhập tên hiển thị (tối thiểu 2 ký tự).");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      haptics.warning();
      toast.error("Email không hợp lệ.");
      return;
    }
    if (newPassword.length < 8) {
      haptics.warning();
      toast.error("Mật khẩu cần tối thiểu 8 ký tự.");
      return;
    }

    dismissVirtualKeyboard();
    setCreatingMember(true);
    try {
      const res = await cloudAuth.createAdminMember({
        displayName: cleanName,
        email: cleanEmail,
        password: newPassword,
      });
      if (res.ok) {
        haptics.success();
        toast.success(res.message);
        setNewName("");
        setNewEmail("");
        setNewPassword("");
        setAddFormOpen(false);
        setActiveTab("approved");
        await loadMembers();
      } else {
        haptics.warning();
        toast.error(res.message);
      }
    } finally {
      setCreatingMember(false);
    }
  };

  const inputCls =
    "w-full rounded-xl border border-border-glass bg-canvas px-3 py-2.5 text-[16px] text-text-main placeholder:text-text-muted/55 focus:border-accent-lime focus:outline-none";

  return (
    <div className="space-y-4 pb-6" data-testid="admin-members-panel">
      {/* Summary + Actions Header */}
      <section className="tanage-glass-card tanage-tint-teal rounded-2xl p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
              <ShieldCheck className="h-5 w-5" />
            </span>
            <div>
              <h3 className="text-[15px] font-extrabold text-text-main">
                Quản lý thành viên
              </h3>
              <p className="text-[12px] text-text-muted">
                {pendingMembers.length} chờ duyệt · {approvedMembers.length} đang dùng ·{" "}
                {revokedMembers.length} từ chối
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={loading}
            onClick={() => {
              haptics.tick();
              void loadMembers();
            }}
            aria-label="Làm mới danh sách thành viên"
            className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-solid text-text-muted active:scale-95 disabled:opacity-50"
          >
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            haptics.tick();
            setAddFormOpen((v) => !v);
          }}
          className={cn(
            "tanage-chrome mt-3 flex min-h-[42px] w-full items-center justify-center gap-2 rounded-xl border text-[13px] font-bold active:scale-98",
            addFormOpen
              ? "border-border-glass bg-surface-subtle text-text-main"
              : "border-accent-lime/40 bg-accent-lime/15 text-primary dark:text-accent-lime",
          )}
        >
          {addFormOpen ? (
            <>
              <X className="h-4 w-4" />
              <span>Đóng biểu mẫu thêm thành viên</span>
            </>
          ) : (
            <>
              <UserPlus className="h-4 w-4" />
              <span>Thêm thành viên trực tiếp (duyệt sẵn)</span>
            </>
          )}
        </button>

        {addFormOpen && (
          <form
            onSubmit={handleCreateDirectMember}
            className="mt-3 space-y-2.5 border-t border-border-glass/60 pt-3"
          >
            <p className="text-[11.5px] font-medium text-text-muted">
              Tạo tài khoản thành viên mới với trạng thái đã duyệt ngay — người dùng chỉ cần đăng nhập bằng email &amp; mật khẩu này.
            </p>
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Tên hiển thị (VD: Phương)"
              className={inputCls}
            />
            <input
              type="email"
              inputMode="email"
              required
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="Email thành viên"
              className={inputCls}
            />
            <div className="relative">
              <input
                type={showNewPassword ? "text" : "password"}
                required
                minLength={8}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Mật khẩu tạm (tối thiểu 8 ký tự)"
                className={`${inputCls} pr-11`}
              />
              <button
                type="button"
                aria-label={showNewPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                onClick={() => setShowNewPassword((v) => !v)}
                className="absolute top-1/2 right-2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted"
              >
                {showNewPassword ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
            <button
              type="submit"
              disabled={creatingMember}
              className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-accent-lime text-[13.5px] font-extrabold text-accent-lime-foreground active:scale-98 disabled:opacity-60"
            >
              {creatingMember ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <UserPlus className="h-4 w-4" />
              )}
              <span>Tạo &amp; duyệt ngay</span>
            </button>
          </form>
        )}
      </section>

      {/* Error State (never silently fake empty list) */}
      {loadError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-2xl border border-alert-coral/40 bg-alert-coral/10 px-3.5 py-3 text-[12.5px] text-alert-coral"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span className="font-medium">{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadMembers()}
            className="shrink-0 rounded-lg border border-alert-coral/40 px-2.5 py-1 text-[11.5px] font-bold"
          >
            Thử lại
          </button>
        </div>
      )}

      {/* 3-Tab Filter Switcher */}
      <div
        role="tablist"
        aria-label="Phân loại thành viên"
        className="grid grid-cols-3 gap-1 rounded-2xl border border-border-glass bg-surface-subtle p-1"
      >
        {(
          [
            {
              id: "pending" as const,
              label: "Chờ duyệt",
              count: pendingMembers.length,
              highlight: pendingMembers.length > 0,
            },
            {
              id: "approved" as const,
              label: "Đang dùng",
              count: approvedMembers.length,
              highlight: false,
            },
            {
              id: "revoked" as const,
              label: "Từ chối",
              count: revokedMembers.length,
              highlight: false,
            },
          ] as const
        ).map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => {
                haptics.tick();
                setActiveTab(tab.id);
                setConfirmDeleteId(null);
              }}
              className={cn(
                "tanage-chrome flex min-h-[38px] items-center justify-center gap-1 rounded-xl px-2 text-[12px] font-bold transition-colors",
                selected
                  ? "bg-surface-solid text-text-main shadow-sm"
                  : "text-text-muted",
              )}
            >
              <span className="truncate">{tab.label}</span>
              <span
                className={cn(
                  "tanage-tabular rounded-full px-1.5 py-0.2 text-[10.5px] font-extrabold",
                  tab.highlight
                    ? "bg-alert-coral text-white"
                    : selected
                      ? "bg-surface-subtle text-text-main"
                      : "bg-surface-solid/60 text-text-muted",
                )}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Member Cards List */}
      {loading && members.length === 0 ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-border-glass bg-surface-subtle/40 py-10 text-[13px] text-text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Đang tải danh sách thành viên...</span>
        </div>
      ) : visibleMembers.length === 0 ? (
        <div className="rounded-2xl border border-border-glass bg-surface-subtle/35 px-4 py-8 text-center">
          <p className="text-[13.5px] font-semibold text-text-main">
            {activeTab === "pending"
              ? "Không có yêu cầu chờ duyệt"
              : activeTab === "approved"
                ? "Chưa có thành viên nào đang hoạt động"
                : "Không có tài khoản bị từ chối / thu hồi"}
          </p>
          <p className="mt-1 text-[12px] text-text-muted">
            {activeTab === "pending"
              ? "Khi ai đó đăng ký tài khoản mới, yêu cầu sẽ hiển thị ngay tại đây."
              : activeTab === "approved"
                ? "Bạn có thể duyệt yêu cầu đang chờ hoặc bấm Thêm thành viên trực tiếp."
                : "Các tài khoản bị từ chối hoặc thu hồi quyền sẽ xuất hiện ở đây để duyệt lại hoặc xóa hẳn."}
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {visibleMembers.map((m) => {
            const isBusy = busyUserId === m.id;
            const confirmingDelete = confirmDeleteId === m.id;
            const createdLabel = formatVnTimestamp(m.createdAt);

            return (
              <div
                key={m.id}
                data-testid={`member-card-${m.email}`}
                className={cn(
                  "rounded-2xl border bg-surface-solid p-3.5 shadow-xs",
                  m.status === "pending"
                    ? "border-highlight-gold/45"
                    : m.status === "approved"
                      ? "border-border-glass"
                      : "border-alert-coral/30",
                )}
              >
                <div className="flex items-start gap-3">
                  <div
                    className={cn(
                      "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[13px] font-extrabold",
                      m.status === "pending"
                        ? "bg-highlight-gold/15 text-highlight-gold"
                        : m.status === "approved"
                          ? "bg-emerald-500/15 text-emerald-500"
                          : "bg-alert-coral/15 text-alert-coral",
                    )}
                  >
                    {getInitials(m.displayName)}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className="truncate text-[14.5px] font-extrabold text-text-main">
                        {m.displayName}
                      </p>
                      {m.status === "pending" && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-highlight-gold/15 px-1.5 py-0.5 text-[10px] font-bold text-highlight-gold">
                          <Clock3 className="h-2.5 w-2.5" />
                          Chờ duyệt
                        </span>
                      )}
                      {m.status === "approved" && (
                        <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-500">
                          Đang dùng
                        </span>
                      )}
                      {m.status === "revoked" && (
                        <span className="shrink-0 rounded-full bg-alert-coral/15 px-1.5 py-0.5 text-[10px] font-bold text-alert-coral">
                          Đã từ chối
                        </span>
                      )}
                    </div>
                    <p className="truncate text-[12px] text-text-muted">
                      {m.email}
                    </p>
                    {createdLabel && (
                      <p className="tanage-tabular mt-0.5 text-[11px] text-text-muted/80">
                        {m.status === "pending"
                          ? `Gửi yêu cầu: ${createdLabel}`
                          : `Tạo lúc: ${createdLabel}`}
                      </p>
                    )}
                  </div>
                </div>

                {/* Action Row */}
                <div className="mt-3 flex items-center gap-2 border-t border-border-glass/60 pt-2.5">
                  {confirmingDelete ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDelete(m)}
                        className="tanage-chrome flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-alert-coral px-3 text-[12.5px] font-extrabold text-white active:scale-96 disabled:opacity-50"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                        <span>Xác nhận xóa hẳn</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(null)}
                        className="tanage-chrome min-h-[38px] rounded-xl border border-border-glass bg-surface-subtle px-3 text-[12.5px] font-bold text-text-muted active:scale-96"
                      >
                        Hủy
                      </button>
                    </>
                  ) : m.status === "pending" ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleApprove(m)}
                        className="tanage-chrome flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent-lime px-3 text-[13px] font-extrabold text-accent-lime-foreground active:scale-96 disabled:opacity-50"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <UserCheck className="h-4 w-4" />
                        )}
                        <span>Duyệt vào dùng</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRevoke(m, true)}
                        className="tanage-chrome inline-flex min-h-[38px] items-center justify-center gap-1 rounded-xl border border-alert-coral/35 bg-alert-coral/10 px-3 text-[12.5px] font-bold text-alert-coral active:scale-96 disabled:opacity-50"
                      >
                        <UserX className="h-3.5 w-3.5" />
                        <span>Từ chối</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={`Xóa yêu cầu của ${m.displayName}`}
                        onClick={() => {
                          haptics.tick();
                          setConfirmDeleteId(m.id);
                        }}
                        className="tanage-chrome flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-xl border border-border-glass text-text-muted active:scale-95 disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </>
                  ) : m.status === "approved" ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRevoke(m, false)}
                        className="tanage-chrome flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-alert-coral/35 bg-alert-coral/10 px-3 text-[12.5px] font-bold text-alert-coral active:scale-96 disabled:opacity-50"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <UserX className="h-3.5 w-3.5" />
                        )}
                        <span>Thu hồi quyền</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-label={`Xóa tài khoản ${m.displayName}`}
                        onClick={() => {
                          haptics.tick();
                          setConfirmDeleteId(m.id);
                        }}
                        className="tanage-chrome flex h-[36px] w-[36px] shrink-0 items-center justify-center rounded-xl border border-border-glass text-text-muted active:scale-95 disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleApprove(m)}
                        className="tanage-chrome flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent-lime px-3 text-[12.5px] font-extrabold text-accent-lime-foreground active:scale-96 disabled:opacity-50"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" />
                        )}
                        <span>Duyệt lại</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          haptics.tick();
                          setConfirmDeleteId(m.id);
                        }}
                        className="tanage-chrome inline-flex min-h-[36px] items-center justify-center gap-1 rounded-xl border border-alert-coral/35 px-3 text-[12px] font-bold text-alert-coral active:scale-96 disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Xóa hẳn</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
