import { useSyncExternalStore } from "react";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";

/* ============================================================================
 * Tanage Unified Cloud Auth & Profile Store (`src/auth/cloud-auth.ts`)
 * Backed by Cloudflare Workers + D1 (`/api/auth/*` & `/api/admin/users/*`).
 * - Offline-resilient: caches last approved user profile locally so the app
 *   opens cleanly offline and syncs immediately when connectivity returns.
 * - Strictly enforces server RBAC (`admin` vs `user`, `pending` vs `approved`).
 * ========================================================================== */

export type CloudUserRole = "admin" | "user";
export type CloudUserStatus = "pending" | "approved" | "revoked";

export interface CloudUserProfile {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: CloudUserRole;
  readonly status: CloudUserStatus;
  readonly school: string;
  readonly major: string;
  readonly cohort: string;
  readonly weightKg: number;
  readonly heightCm: number;
  readonly sleepGoalHours: number;
  readonly waterGoalMl: number;
  readonly workoutGoalDays: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CloudDeviceSession {
  readonly id: string;
  readonly deviceLabel: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly isCurrent: boolean;
}

export type CloudAuthPhase =
  | "booting"
  | "unauthenticated"
  | "pending_approval"
  | "revoked"
  | "authenticated";

export interface CloudAuthSnapshot {
  readonly phase: CloudAuthPhase;
  readonly user: CloudUserProfile | null;
  readonly pendingUsersCount: number;
  readonly offlineCached: boolean;
  readonly lastCheckedAt: number | null;
}

export interface CloudActionResult<T = undefined> {
  readonly ok: boolean;
  readonly message: string;
  readonly data?: T;
  readonly status?: number;
  readonly retryAfterSec?: number;
}

const CACHED_USER_KEY = "tanage:v4:cloud-user-profile";

function readCachedUser(): CloudUserProfile | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CACHED_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CloudUserProfile>;
    if (
      typeof parsed.id === "string" &&
      typeof parsed.email === "string" &&
      typeof parsed.displayName === "string" &&
      (parsed.role === "admin" || parsed.role === "user") &&
      (parsed.status === "pending" ||
        parsed.status === "approved" ||
        parsed.status === "revoked")
    ) {
      return {
        ...parsed,
        heightCm:
          typeof parsed.heightCm === "number" && Number.isFinite(parsed.heightCm)
            ? parsed.heightCm
            : 170,
      } as CloudUserProfile;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedUser(user: CloudUserProfile | null): void {
  if (typeof window === "undefined") return;
  try {
    if (user) {
      window.localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user));
    } else {
      window.localStorage.removeItem(CACHED_USER_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

function derivePhase(user: CloudUserProfile | null): CloudAuthPhase {
  if (!user) return "unauthenticated";
  if (user.status === "pending") return "pending_approval";
  if (user.status === "revoked") return "revoked";
  return "authenticated";
}

function areUserProfilesEqual(
  a: CloudUserProfile | null,
  b: CloudUserProfile | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.email === b.email &&
    a.displayName === b.displayName &&
    a.role === b.role &&
    a.status === b.status &&
    a.school === b.school &&
    a.major === b.major &&
    a.cohort === b.cohort &&
    a.weightKg === b.weightKg &&
    a.heightCm === b.heightCm &&
    a.sleepGoalHours === b.sleepGoalHours &&
    a.waterGoalMl === b.waterGoalMl &&
    a.workoutGoalDays === b.workoutGoalDays &&
    a.updatedAt === b.updatedAt
  );
}

function syncProfileToDeviceStore(user: CloudUserProfile | null): void {
  if (!user) return;
  useDeviceSettingsStore.getState().syncProfileFromCloud({
    displayName: user.displayName,
    school: user.school,
    major: user.major,
    cohort: user.cohort,
    weightKg: user.weightKg,
    heightCm:
      typeof user.heightCm === "number" && Number.isFinite(user.heightCm)
        ? user.heightCm
        : 170,
    sleepGoalHours: user.sleepGoalHours,
    waterGoalMl: user.waterGoalMl,
    workoutGoalDays: user.workoutGoalDays,
  });
}

class CloudAuthStore {
  private readonly listeners = new Set<() => void>();
  private bootstrapPromise: Promise<CloudAuthSnapshot> | null = null;
  private refreshInFlight: Promise<CloudAuthSnapshot> | null = null;
  private state: CloudAuthSnapshot;

  constructor() {
    const cached = readCachedUser();
    if (cached) {
      syncProfileToDeviceStore(cached);
    }
    this.state = {
      phase: cached ? derivePhase(cached) : "booting",
      user: cached,
      pendingUsersCount: 0,
      offlineCached: Boolean(cached),
      lastCheckedAt: null,
    };
  }

  getSnapshot = (): CloudAuthSnapshot => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(patch: Partial<CloudAuthSnapshot>): CloudAuthSnapshot {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
    return this.state;
  }

  private applyAuthenticatedUser(
    user: CloudUserProfile | null,
    pendingUsersCount = 0,
    offlineCached = false,
  ): CloudAuthSnapshot {
    const prevPhase = this.state.phase;
    const prevUser = this.state.user;
    const userUnchanged = areUserProfilesEqual(prevUser, user);
    const stableUser = userUnchanged ? prevUser : user;
    const nextPending = Math.max(0, pendingUsersCount);
    const phase = derivePhase(stableUser);

    if (!userUnchanged) {
      writeCachedUser(stableUser);
      syncProfileToDeviceStore(stableUser);
    }

    foregroundSyncEngine.setAuthPaused(phase !== "authenticated");
    // Only trigger an immediate flush when transitioning INTO authenticated (never on background polls)
    if (phase === "authenticated" && prevPhase !== "authenticated") {
      foregroundSyncEngine.scheduleFlush();
    }

    // Avoid emitting brand-new snapshots when nothing meaningful changed (prevents app-wide re-renders)
    if (
      prevPhase === phase &&
      userUnchanged &&
      this.state.pendingUsersCount === nextPending &&
      this.state.offlineCached === offlineCached
    ) {
      return this.state;
    }

    return this.emit({
      phase,
      user: stableUser,
      pendingUsersCount: nextPending,
      offlineCached,
      lastCheckedAt: Date.now(),
    });
  }

  async bootstrap(): Promise<CloudAuthSnapshot> {
    if (this.bootstrapPromise) return this.bootstrapPromise;
    this.bootstrapPromise = this.refreshSession().finally(() => {
      this.bootstrapPromise = null;
    });
    return this.bootstrapPromise;
  }

  async refreshSession(): Promise<CloudAuthSnapshot> {
    if (typeof fetch !== "function") {
      return this.state;
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const work = (async (): Promise<CloudAuthSnapshot> => {
      try {
        const res = await fetch("/api/auth/session", {
          method: "GET",
          credentials: "include",
          cache: "no-store",
        });

        if (!res.ok) {
          // Keep offline cached approved session if server is temporarily unreachable (5xx)
          if (res.status >= 500 && this.state.user?.status === "approved") {
            return this.emit({ offlineCached: true, lastCheckedAt: Date.now() });
          }
          return this.applyAuthenticatedUser(null, 0, false);
        }

        const data = (await res.json()) as {
          readonly ok?: boolean;
          readonly authenticated?: boolean;
          readonly revoked?: boolean;
          readonly user?: CloudUserProfile | null;
          readonly pendingUsersCount?: number;
        };

        if (data.revoked) {
          writeCachedUser(null);
          foregroundSyncEngine.setAuthPaused(true);
          return this.emit({
            phase: "revoked",
            user: null,
            pendingUsersCount: 0,
            offlineCached: false,
            lastCheckedAt: Date.now(),
          });
        }

        if (!data.authenticated || !data.user) {
          return this.applyAuthenticatedUser(null, 0, false);
        }

        return this.applyAuthenticatedUser(
          data.user,
          Number(data.pendingUsersCount ?? 0) || 0,
          false,
        );
      } catch {
        // Offline: preserve cached approved session seamlessly
        if (this.state.user?.status === "approved") {
          foregroundSyncEngine.setAuthPaused(false);
          return this.emit({
            phase: "authenticated",
            offlineCached: true,
            lastCheckedAt: Date.now(),
          });
        }
        return this.emit({
          phase: this.state.user ? derivePhase(this.state.user) : "unauthenticated",
          offlineCached: true,
          lastCheckedAt: Date.now(),
        });
      }
    })().finally(() => {
      this.refreshInFlight = null;
    });

    this.refreshInFlight = work;
    return work;
  }

  async login(
    email: string,
    password: string,
  ): Promise<CloudActionResult<CloudUserProfile>> {
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          password,
        }),
      });

      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly user?: CloudUserProfile;
        readonly pendingUsersCount?: number;
        readonly retryAfterSec?: number;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !body?.ok || !body.user) {
        return {
          ok: false,
          status: res.status,
          retryAfterSec: body?.retryAfterSec,
          message:
            body?.error?.message ?? "Email hoặc mật khẩu không chính xác.",
        };
      }

      this.applyAuthenticatedUser(
        body.user,
        Number(body.pendingUsersCount ?? 0) || 0,
        false,
      );

      return {
        ok: true,
        status: res.status,
        data: body.user,
        message: "Đăng nhập thành công.",
      };
    } catch {
      return {
        ok: false,
        message: "Không thể kết nối máy chủ. Kiểm tra lại mạng của bạn.",
      };
    }
  }

  async register(input: {
    readonly email: string;
    readonly password: string;
    readonly displayName: string;
  }): Promise<CloudActionResult<CloudUserProfile>> {
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: input.email.trim().toLowerCase(),
          password: input.password,
          displayName: input.displayName.trim(),
        }),
      });

      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly user?: CloudUserProfile;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !body?.ok || !body.user) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message ?? "Không thể tạo tài khoản lúc này.",
        };
      }

      this.applyAuthenticatedUser(body.user, 0, false);

      return {
        ok: true,
        status: res.status,
        data: body.user,
        message: "Đã gửi yêu cầu đăng ký. Chờ Admin phê duyệt.",
      };
    } catch {
      return {
        ok: false,
        message: "Không thể kết nối máy chủ. Kiểm tra lại mạng của bạn.",
      };
    }
  }

  async logout(): Promise<void> {
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch {
      // Clear local state regardless of network
    }
    this.applyAuthenticatedUser(null, 0, false);
  }

  async changePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<CloudActionResult> {
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly message?: string;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !body?.ok) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message ?? "Đổi mật khẩu thất bại.",
        };
      }
      return {
        ok: true,
        status: res.status,
        message: body.message ?? "Đã đổi mật khẩu thành công.",
      };
    } catch {
      return {
        ok: false,
        message: "Mất kết nối máy chủ. Vui lòng thử lại khi có mạng.",
      };
    }
  }

  async updateProfile(patch: {
    readonly displayName?: string;
    readonly school?: string;
    readonly major?: string;
    readonly cohort?: string;
    readonly weightKg?: number;
    readonly heightCm?: number;
    readonly sleepGoalHours?: number;
    readonly waterGoalMl?: number;
    readonly workoutGoalDays?: number;
  }): Promise<CloudActionResult<CloudUserProfile>> {
    try {
      const res = await fetch("/api/auth/profile", {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly user?: CloudUserProfile;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !body?.ok || !body.user) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message ?? "Không thể lưu hồ sơ.",
        };
      }

      this.applyAuthenticatedUser(
        body.user,
        this.state.pendingUsersCount,
        false,
      );
      return {
        ok: true,
        status: res.status,
        data: body.user,
        message: "Đã cập nhật hồ sơ.",
      };
    } catch {
      return {
        ok: false,
        message: "Không thể kết nối máy chủ để lưu hồ sơ.",
      };
    }
  }

  async listDeviceSessions(): Promise<readonly CloudDeviceSession[]> {
    try {
      const res = await fetch("/api/auth/sessions", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) return [];
      const body = (await res.json()) as {
        readonly sessions?: readonly CloudDeviceSession[];
      };
      return Array.isArray(body.sessions) ? body.sessions : [];
    } catch {
      return [];
    }
  }

  async fetchAdminUsers(): Promise<
    CloudActionResult<readonly CloudUserProfile[]>
  > {
    try {
      const res = await fetch("/api/admin/users", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });
      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly users?: readonly CloudUserProfile[];
        readonly pendingUsersCount?: number;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !body?.ok) {
        return {
          ok: false,
          status: res.status,
          message:
            body?.error?.message ??
            (res.status === 403
              ? "Phiên Admin đã hết hạn hoặc không có quyền truy cập."
              : "Không thể tải danh sách thành viên."),
        };
      }

      const users = Array.isArray(body.users) ? body.users : [];
      const pending =
        typeof body.pendingUsersCount === "number"
          ? body.pendingUsersCount
          : users.filter((u) => u.status === "pending").length;
      if (pending !== this.state.pendingUsersCount) {
        this.emit({ pendingUsersCount: Math.max(0, pending) });
      }
      return {
        ok: true,
        status: res.status,
        data: users,
        message: "Đã cập nhật danh sách thành viên.",
      };
    } catch {
      return {
        ok: false,
        message: "Mất kết nối máy chủ. Kiểm tra lại mạng rồi thử làm mới.",
      };
    }
  }

  async listAdminUsers(): Promise<readonly CloudUserProfile[]> {
    const res = await this.fetchAdminUsers();
    return res.ok && res.data ? res.data : [];
  }

  async createAdminMember(input: {
    readonly displayName: string;
    readonly email: string;
    readonly password: string;
  }): Promise<CloudActionResult<CloudUserProfile>> {
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          displayName: input.displayName.trim(),
          email: input.email.trim().toLowerCase(),
          password: input.password,
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly user?: CloudUserProfile;
        readonly pendingUsersCount?: number;
        readonly error?: { readonly message?: string };
      } | null;

      if (!res.ok || !body?.ok || !body.user) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message ?? "Không thể thêm thành viên lúc này.",
        };
      }
      if (typeof body.pendingUsersCount === "number") {
        this.emit({ pendingUsersCount: Math.max(0, body.pendingUsersCount) });
      }
      return {
        ok: true,
        status: res.status,
        data: body.user,
        message: `Đã tạo và duyệt ngay tài khoản ${body.user.displayName}.`,
      };
    } catch {
      return { ok: false, message: "Mất kết nối máy chủ." };
    }
  }

  async approveMember(userId: string): Promise<CloudActionResult<CloudUserProfile>> {
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/approve`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly user?: CloudUserProfile;
        readonly pendingUsersCount?: number;
        readonly error?: { readonly message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message ?? "Không thể duyệt thành viên.",
        };
      }
      this.emit({
        pendingUsersCount:
          typeof body.pendingUsersCount === "number"
            ? Math.max(0, body.pendingUsersCount)
            : Math.max(0, this.state.pendingUsersCount - 1),
      });
      return {
        ok: true,
        status: res.status,
        data: body.user,
        message: "Đã duyệt thành viên.",
      };
    } catch {
      return { ok: false, message: "Mất kết nối máy chủ." };
    }
  }

  async revokeMember(userId: string): Promise<CloudActionResult> {
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/revoke`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly pendingUsersCount?: number;
        readonly error?: { readonly message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message ?? "Không thể thu hồi quyền.",
        };
      }
      if (typeof body.pendingUsersCount === "number") {
        this.emit({ pendingUsersCount: Math.max(0, body.pendingUsersCount) });
      }
      return { ok: true, status: res.status, message: "Đã từ chối / thu hồi quyền truy cập." };
    } catch {
      return { ok: false, message: "Mất kết nối máy chủ." };
    }
  }

  async deleteMember(userId: string): Promise<CloudActionResult> {
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
        method: "DELETE",
        credentials: "include",
      });
      const body = (await res.json().catch(() => null)) as {
        readonly ok?: boolean;
        readonly pendingUsersCount?: number;
        readonly error?: { readonly message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message ?? "Không thể xóa tài khoản thành viên.",
        };
      }
      if (typeof body.pendingUsersCount === "number") {
        this.emit({ pendingUsersCount: Math.max(0, body.pendingUsersCount) });
      }
      return { ok: true, status: res.status, message: "Đã xóa hoàn toàn tài khoản thành viên." };
    } catch {
      return { ok: false, message: "Mất kết nối máy chủ." };
    }
  }
}

export const cloudAuth = new CloudAuthStore();

export function useCloudAuth(): CloudAuthSnapshot {
  return useSyncExternalStore(
    cloudAuth.subscribe,
    cloudAuth.getSnapshot,
    cloudAuth.getSnapshot,
  );
}
