import { cn } from "@/lib/cn";

export interface AdminDiamondBadgeProps {
  readonly className?: string;
  readonly size?: number;
}

/**
 * Faceted sky-blue diamond emblem with a soft aura, displayed exclusively
 * inside the Admin's profile identity card.
 */
export function AdminDiamondBadge({
  className,
  size = 16,
}: AdminDiamondBadgeProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-label="Quản trị viên"
      data-testid="admin-diamond-badge"
      className={cn(
        "inline-block shrink-0 drop-shadow-[0_0_6px_rgba(56,189,248,0.55)]",
        className,
      )}
    >
      <defs>
        <linearGradient
          id="tanage-admin-diamond-grad"
          x1="3"
          y1="4"
          x2="21"
          y2="21"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#7DD3FC" />
          <stop offset="48%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#0284C7" />
        </linearGradient>
      </defs>
      <path
        d="M6.5 3.75H17.5L22 9.5L12 21L2 9.5L6.5 3.75Z"
        fill="url(#tanage-admin-diamond-grad)"
        stroke="#0369A1"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <path
        d="M2.6 9.5H21.4M7.4 4L9.5 9.5L12 20.4M16.6 4L14.5 9.5L12 20.4"
        stroke="#E0F2FE"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7.6 4.4L9.4 9.1H14.6L16.4 4.4H7.6Z"
        fill="#E0F2FE"
        fillOpacity="0.28"
      />
    </svg>
  );
}

export interface AdminRolePillProps {
  readonly className?: string;
}

/**
 * Compact "Quản trị viên" identity badge shown exclusively under Admin's profile email.
 */
export function AdminRolePill({ className }: AdminRolePillProps) {
  return (
    <span
      data-testid="admin-role-pill"
      className={cn(
        "inline-flex items-center gap-1 rounded-full border border-sky-400/35 bg-sky-500/12 px-2 py-0.5 text-[10.5px] font-bold tracking-wide text-sky-600 dark:text-sky-300",
        className,
      )}
    >
      <AdminDiamondBadge size={11} />
      <span>Quản trị viên</span>
    </span>
  );
}
