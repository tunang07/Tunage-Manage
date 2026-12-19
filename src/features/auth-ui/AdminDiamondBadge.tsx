import { cn } from "@/lib/cn";

export interface AdminDiamondBadgeProps {
  readonly className?: string;
  readonly size?: number;
}

/**
 * Subtle light-blue diamond icon displayed exclusively next to the Admin's name.
 */
export function AdminDiamondBadge({
  className,
  size = 15,
}: AdminDiamondBadgeProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-label="Quản trị viên"
      className={cn("inline-block shrink-0", className)}
    >
      <path
        d="M6.5 4H17.5L22 9.5L12 21L2 9.5L6.5 4Z"
        fill="#38BDF8"
        stroke="#0284C7"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M2.5 9.5H21.5M7.5 4.2L9.5 9.5L12 20.5M16.5 4.2L14.5 9.5L12 20.5"
        stroke="#E0F2FE"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
