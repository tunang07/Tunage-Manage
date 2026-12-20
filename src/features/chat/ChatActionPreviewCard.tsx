import { useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  BookOpen,
  Calculator,
  CalendarClock,
  Check,
  CheckCircle2,
  Code2,
  Compass,
  Droplets,
  Dumbbell,
  GraduationCap,
  Moon,
  NotebookPen,
  Pencil,
  Plus,
  ShieldAlert,
  SlidersHorizontal,
  Timer,
  Trash2,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import {
  CHAT_MAX_DEADLINE_SUBTASKS,
  CHAT_SNIPPET_TECH_TAGS,
  CHAT_TIME_BLOCK_CATEGORIES,
  isDestructiveDeleteAction,
} from "../../../shared/contracts";
import type {
  ChatProposedAction,
  ChatSsotContext,
  CodeTechTag,
  DayOfWeek,
  HydrationDrinkType,
  TimeBlockCategory,
  WorkoutActivityType,
  WorkoutIntensity,
} from "../../../shared/contracts";
import { cn } from "@/lib/cn";
import { formatDateKeyWithWeekdayVN, formatVnd } from "@/lib/date-vn";
import { haptics } from "@/lib/haptics";
import type { ChatActionDraft } from "./action-dedupe";
import { maskSensitiveAmount, maskSensitiveChatText } from "./privacy-mask";

/* ============================================================================
 * Tanage TA-Bot — Full-CRUD Action Preview & Auto-Executed Receipt Card
 * - Renders all 30 TA-Bot actions with semantic soft tints & clear badges
 * - Auto-executed receipts (`autoExecuted: true`) vs Pending confirmation cards
 * - Suspected duplicate warning banner (auto-unchecked)
 * - Direct inline editing on pending cards
 * ========================================================================== */

export interface ChatActionPreviewCardProps {
  readonly draft: ChatActionDraft;
  readonly context: Pick<
    ChatSsotContext,
    "tutoringClassesAllowlist" | "coursesAllowlist"
  >;
  readonly privacyMode?: boolean;
  readonly onToggleSelect: (draftId: string) => void;
  readonly onUpdateAction: (
    draftId: string,
    nextAction: ChatProposedAction,
  ) => void;
  readonly onRemove: (draftId: string) => void;
}

const TIME_BLOCK_CATEGORY_LABELS: Readonly<Record<TimeBlockCategory, string>> =
  {
    study: "Học tập",
    code: "Code Lab",
    tutoring: "Dạy thêm",
    life: "Sinh hoạt",
  };

const DAY_OF_WEEK_LABELS: Readonly<Record<DayOfWeek, string>> = {
  1: "Thứ 2",
  2: "Thứ 3",
  3: "Thứ 4",
  4: "Thứ 5",
  5: "Thứ 6",
  6: "Thứ 7",
  7: "Chủ nhật",
};

const DRINK_LABELS: Readonly<Record<HydrationDrinkType, string>> = {
  water: "Nước lọc",
  electrolyte: "Điện giải",
  milk: "Sữa",
  tea: "Trà",
  coffee: "Cà phê",
};

const WORKOUT_LABELS: Readonly<Record<WorkoutActivityType, string>> = {
  gym: "Gym",
  run: "Chạy bộ",
  calisthenics: "Calisthenics",
  football: "Bóng đá",
  walk: "Đi bộ",
  badminton: "Cầu lông",
  other: "Vận động",
};

const INTENSITY_LABELS: Readonly<Record<WorkoutIntensity, string>> = {
  light: "Nhẹ",
  moderate: "Vừa",
  intense: "Mạnh",
};

const TAB_LABELS: Readonly<Record<string, string>> = {
  routine: "Nhịp sống",
  schedule: "Lịch trình",
  academics: "Học vụ",
  tutoring: "Dạy thêm",
};

const DAY_OF_WEEK_OPTIONS: readonly DayOfWeek[] = [1, 2, 3, 4, 5, 6, 7];

function getActionMeta(action: ChatProposedAction): {
  readonly label: string;
  readonly Icon: typeof CalendarClock;
  readonly badgeClass: string;
} {
  switch (action.type) {
    case "create_time_block":
      return {
        label: "Thêm lịch trình",
        Icon: CalendarClock,
        badgeClass:
          "bg-primary/15 text-primary dark:bg-accent-lime/15 dark:text-accent-lime",
      };
    case "update_time_block":
      return {
        label: "Sửa lịch trình",
        Icon: CalendarClock,
        badgeClass: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "delete_time_block":
      return {
        label: "Xóa lịch trình",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "reschedule_schedule_item":
      return {
        label: "Dời lịch",
        Icon: ArrowRightLeft,
        badgeClass: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "upsert_academic_course":
      return {
        label: action.courseId ? "Cập nhật TKB" : "Thêm môn TKB",
        Icon: BookOpen,
        badgeClass: "bg-blue-500/15 text-blue-700 dark:text-blue-300",
      };
    case "delete_academic_course":
      return {
        label: "Xóa môn TKB",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "record_course_attendance":
      return {
        label: action.status === "absent" ? "Ghi nhận nghỉ học" : "Điểm danh có mặt",
        Icon: CheckCircle2,
        badgeClass:
          action.status === "absent"
            ? "bg-alert-coral/15 text-alert-coral"
            : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "create_academic_deadline":
      return {
        label: action.kind === "exam" ? "Thêm lịch thi" : "Thêm deadline",
        Icon: BookOpen,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "update_academic_deadline":
      return {
        label: "Sửa deadline",
        Icon: BookOpen,
        badgeClass: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      };
    case "delete_academic_deadline":
      return {
        label: "Xóa deadline",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "upsert_grade_preset":
      return {
        label: action.presetId ? "Cập nhật GPA" : "Thêm môn GPA",
        Icon: Calculator,
        badgeClass: "bg-highlight-gold/20 text-highlight-gold",
      };
    case "delete_grade_preset":
      return {
        label: "Xóa môn GPA",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "create_tutoring_class":
      return {
        label: "Tạo lớp dạy thêm",
        Icon: GraduationCap,
        badgeClass: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "update_tutoring_class":
      return {
        label: "Sửa lớp dạy thêm",
        Icon: GraduationCap,
        badgeClass: "bg-teal-500/15 text-teal-700 dark:text-teal-300",
      };
    case "delete_tutoring_class":
      return {
        label: "Xóa lớp dạy thêm",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "schedule_tutoring_session":
      return {
        label:
          action.status === "makeup_pending" ? "Thêm ca dạy bù" : "Thêm ca dạy",
        Icon: GraduationCap,
        badgeClass: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "update_tutoring_session":
      return {
        label: "Sửa ca dạy",
        Icon: GraduationCap,
        badgeClass: "bg-teal-500/15 text-teal-700 dark:text-teal-300",
      };
    case "complete_tutoring_session":
      return {
        label: "Chốt ca đã dạy",
        Icon: CheckCircle2,
        badgeClass: "bg-emerald-500/18 text-emerald-700 dark:text-emerald-300",
      };
    case "delete_tutoring_session":
      return {
        label: "Xóa ca dạy",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "collect_tutoring_tuition":
      return {
        label: "Thu học phí / Gạch nợ",
        Icon: Wallet,
        badgeClass: "bg-highlight-gold/20 text-highlight-gold",
      };
    case "save_tutoring_lesson_log":
      return {
        label: "Ghi nhật ký giáo án",
        Icon: NotebookPen,
        badgeClass: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
      };
    case "delete_tutoring_lesson_log":
      return {
        label: "Xóa nhật ký giáo án",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "log_hydration":
      return {
        label: "Ghi đồ uống",
        Icon: Droplets,
        badgeClass: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "log_sleep":
      return {
        label: "Ghi giấc ngủ",
        Icon: Moon,
        badgeClass: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
      };
    case "log_workout":
      return {
        label: "Ghi vận động",
        Icon: Dumbbell,
        badgeClass: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "delete_health_log":
      return {
        label: "Xóa nhật ký sức khỏe",
        Icon: Trash2,
        badgeClass: "bg-alert-coral/15 text-alert-coral",
      };
    case "control_pomodoro":
      return {
        label: "Pomodoro",
        Icon: Timer,
        badgeClass: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      };
    case "update_app_settings":
      return {
        label: "Cập nhật cài đặt",
        Icon: SlidersHorizontal,
        badgeClass: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
    case "navigate_app":
      return {
        label: "Điều hướng",
        Icon: Compass,
        badgeClass: "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300",
      };
    case "save_codelab_snippet":
      return {
        label: "Snippet Code Lab",
        Icon: Code2,
        badgeClass: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
  }
}

function isEditableAction(action: ChatProposedAction): boolean {
  switch (action.type) {
    case "create_time_block":
    case "update_time_block":
    case "reschedule_schedule_item":
    case "upsert_academic_course":
    case "create_academic_deadline":
    case "update_academic_deadline":
    case "upsert_grade_preset":
    case "create_tutoring_class":
    case "update_tutoring_class":
    case "schedule_tutoring_session":
    case "update_tutoring_session":
    case "save_tutoring_lesson_log":
    case "log_hydration":
    case "log_sleep":
    case "log_workout":
    case "save_codelab_snippet":
      return true;
    default:
      return false;
  }
}

export function ChatActionPreviewCard({
  draft,
  context,
  privacyMode = false,
  onToggleSelect,
  onUpdateAction,
  onRemove,
}: ChatActionPreviewCardProps) {
  const [editing, setEditing] = useState(false);
  const [newSubtaskText, setNewSubtaskText] = useState("");
  const { action } = draft;
  const meta = getActionMeta(action);
  const Icon = meta.Icon;
  const isDestructive = isDestructiveDeleteAction(action);
  const isTuitionCollect = action.type === "collect_tutoring_tuition";

  const classLabelById = new Map(
    context.tutoringClassesAllowlist.map((c) => [
      c.id,
      `${c.studentName} · ${c.subject}`,
    ]),
  );
  const courseLabelById = new Map(
    context.coursesAllowlist.map((c) => [c.id, c.name]),
  );

  const renderSummary = () => {
    switch (action.type) {
      case "create_time_block":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {maskSensitiveChatText(action.title, privacyMode)}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {formatDateKeyWithWeekdayVN(action.dateKey)} ·{" "}
              {action.startTimeHm} ({action.durationMin}p) ·{" "}
              {TIME_BLOCK_CATEGORY_LABELS[action.category]}
            </p>
            {action.recurrenceDays && action.recurrenceDays.length > 0 && (
              <p className="text-[11px] text-text-muted">
                Lặp: {action.recurrenceDays.map((d) => DAY_OF_WEEK_LABELS[d]).join(", ")}
              </p>
            )}
          </div>
        );

      case "update_time_block": {
        const changes: string[] = [];
        if (action.title) changes.push(`Tên → ${action.title}`);
        if (action.dateKey) changes.push(`Ngày → ${formatDateKeyWithWeekdayVN(action.dateKey)}`);
        if (action.startTimeHm) changes.push(`Giờ → ${action.startTimeHm}`);
        if (action.durationMin) changes.push(`${action.durationMin}p`);
        if (action.category) changes.push(TIME_BLOCK_CATEGORY_LABELS[action.category]);
        if (action.completed !== undefined) {
          changes.push(action.completed ? "Đánh dấu hoàn thành" : "Mở lại chưa xong");
        }
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {maskSensitiveChatText(
                action.title ?? action.currentTitle ?? action.blockId,
                privacyMode,
              )}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {changes.join(" · ") || "Cập nhật thông tin khung giờ"}
            </p>
          </div>
        );
      }

      case "delete_time_block":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa khung giờ: {maskSensitiveChatText(action.title, privacyMode)}
            </p>
            {action.reason && (
              <p className="text-[11.5px] text-text-muted">{action.reason}</p>
            )}
          </div>
        );

      case "reschedule_schedule_item":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              Dời{" "}
              {action.itemLabel ??
                (action.itemKind === "tutoring_session"
                  ? `ca dạy (${action.itemId})`
                  : `khung giờ (${action.itemId})`)}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {formatDateKeyWithWeekdayVN(action.fromDateKey)}{" "}
              {action.fromStartTimeHm} →{" "}
              <strong className="text-text-main">
                {formatDateKeyWithWeekdayVN(action.toDateKey)}{" "}
                {action.toStartTimeHm}
              </strong>
            </p>
          </div>
        );

      case "upsert_academic_course":
        return (
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <span className="rounded-md bg-surface-subtle px-1.5 py-0.5 font-mono text-[10.5px] font-extrabold text-primary dark:text-accent-lime">
                {action.code}
              </span>
              <p className="truncate text-[13px] font-bold text-text-main">
                {action.name}
              </p>
            </div>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {DAY_OF_WEEK_LABELS[action.dayOfWeek]} · {action.startTimeHm}–
              {action.endTimeHm}
              {action.periodLabel ? ` (${action.periodLabel})` : ""} ·{" "}
              {action.credits} TC
            </p>
            {(action.room || action.lecturer || action.bringNote) && (
              <p className="text-[11.5px] text-text-muted">
                {[
                  action.room ? `Phòng ${action.room}` : "",
                  action.lecturer ? `GV: ${action.lecturer}` : "",
                  action.bringNote || "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          </div>
        );

      case "delete_academic_course":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa môn: {action.courseName}
            </p>
            {action.reason && (
              <p className="text-[11.5px] text-text-muted">{action.reason}</p>
            )}
          </div>
        );

      case "record_course_attendance":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.courseName ??
                courseLabelById.get(action.courseId) ??
                action.courseId}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {action.status === "absent"
                ? "Ghi nhận +1 buổi nghỉ"
                : "Điểm danh có mặt (+1 buổi)"}
              {action.dateKey ? ` · ${formatDateKeyWithWeekdayVN(action.dateKey)}` : ""}
            </p>
          </div>
        );

      case "create_academic_deadline":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.title}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {courseLabelById.get(action.courseId) ?? action.courseId} · Hạn:{" "}
              {action.dueDateIso.slice(0, 16).replace("T", " ")}
            </p>
            {action.subtasks.length > 0 && (
              <ul className="mt-1 list-disc space-y-0.5 pl-3 text-[11px] text-text-muted">
                {action.subtasks.map((st, idx) => (
                  <li key={idx}>{st}</li>
                ))}
              </ul>
            )}
          </div>
        );

      case "update_academic_deadline": {
        const changes: string[] = [];
        if (action.status === "completed") changes.push("Đánh dấu hoàn thành");
        if (action.status === "pending") changes.push("Mở lại chưa xong");
        if (action.dueDateIso) {
          changes.push(`Hạn → ${action.dueDateIso.slice(0, 16).replace("T", " ")}`);
        }
        if (action.priority) changes.push(`Ưu tiên: ${action.priority}`);
        if (action.subtasks) {
          const doneCount = action.subtasks.filter((s) => s.done).length;
          changes.push(`Subtasks ${doneCount}/${action.subtasks.length}`);
        }
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.title ?? action.currentTitle ?? action.deadlineId}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {changes.join(" · ") || "Cập nhật thông tin deadline"}
            </p>
          </div>
        );
      }

      case "delete_academic_deadline":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa deadline: {action.title}
            </p>
            {action.reason && (
              <p className="text-[11.5px] text-text-muted">{action.reason}</p>
            )}
          </div>
        );

      case "upsert_grade_preset": {
        const parts: string[] = [];
        if (action.credits !== undefined) parts.push(`${action.credits} TC`);
        if (action.scoreAttendance !== undefined)
          parts.push(`CC: ${action.scoreAttendance}`);
        if (action.scoreMidterm !== undefined)
          parts.push(`GK: ${action.scoreMidterm}`);
        if (action.scoreFinalMock !== undefined)
          parts.push(`CK: ${action.scoreFinalMock}`);
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.courseName}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {parts.join(" · ") || "Lưu cấu hình điểm Nhẩm GPA"}
            </p>
          </div>
        );
      }

      case "delete_grade_preset":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa môn GPA: {action.courseName}
            </p>
            {action.reason && (
              <p className="text-[11.5px] text-text-muted">{action.reason}</p>
            )}
          </div>
        );

      case "create_tutoring_class":
        return (
          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-[13px] font-bold text-text-main">
                {action.studentName} · {action.subject}
              </p>
              <span className="tanage-tabular shrink-0 font-mono text-[12px] font-extrabold text-highlight-gold">
                {maskSensitiveAmount(
                  formatVnd(action.feePerSession),
                  privacyMode,
                )}
                /buổi
              </span>
            </div>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              Chu kỳ {action.cycleLength} buổi · {action.mode}
              {action.recurringSlots && action.recurringSlots.length > 0
                ? ` · ${action.recurringSlots
                    .map((s) => `${DAY_OF_WEEK_LABELS[s.dayOfWeek]} ${s.startTimeHm}`)
                    .join(", ")}`
                : action.dayOfWeek && action.startTimeHm
                  ? ` · ${DAY_OF_WEEK_LABELS[action.dayOfWeek]} ${action.startTimeHm} (${action.durationMin}p)`
                  : ""}
            </p>
          </div>
        );

      case "update_tutoring_class": {
        const changes: string[] = [];
        if (action.studentName) changes.push(`HS → ${action.studentName}`);
        if (action.subject) changes.push(`Môn → ${action.subject}`);
        if (action.feePerSession !== undefined) {
          changes.push(
            `Học phí → ${maskSensitiveAmount(formatVnd(action.feePerSession), privacyMode)}/buổi`,
          );
        }
        if (action.cycleLength !== undefined)
          changes.push(`Chu kỳ → ${action.cycleLength} buổi`);
        if (action.phone !== undefined) changes.push(`SĐT → ${action.phone || "(xóa)"}`);
        if (action.nextHomework !== undefined)
          changes.push(`BTVN → ${action.nextHomework.slice(0, 60)}`);
        if (action.recurringSlots !== undefined) {
          changes.push(
            action.recurringSlots.length > 0
              ? `Lịch tuần: ${action.recurringSlots
                  .map((s) => `${DAY_OF_WEEK_LABELS[s.dayOfWeek]} ${s.startTimeHm}`)
                  .join(", ")}`
              : "Xóa lịch cố định tuần",
          );
        }
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.currentLabel ??
                classLabelById.get(action.classId) ??
                action.classId}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {changes.join(" · ") || "Cập nhật thông tin lớp dạy thêm"}
            </p>
          </div>
        );
      }

      case "delete_tutoring_class":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa lớp: {action.studentName}
              {action.subject ? ` · ${action.subject}` : ""}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {action.reason || "Sẽ xóa lớp và các ca dạy sắp tới chưa hoàn thành (có Hoàn tác)."}
            </p>
          </div>
        );

      case "schedule_tutoring_session":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {classLabelById.get(action.classId) ?? action.classId}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {formatDateKeyWithWeekdayVN(action.dateKey)} ·{" "}
              {action.startTimeHm} ({action.durationMin}p) · {action.mode}
            </p>
            {action.topic && (
              <p className="text-[11.5px] text-text-muted">
                Chủ đề: {action.topic}
              </p>
            )}
          </div>
        );

      case "update_tutoring_session": {
        const changes: string[] = [];
        if (action.dateKey) changes.push(formatDateKeyWithWeekdayVN(action.dateKey));
        if (action.startTimeHm) changes.push(action.startTimeHm);
        if (action.durationMin) changes.push(`${action.durationMin}p`);
        if (action.mode) changes.push(action.mode);
        if (action.topic) changes.push(`Chủ đề: ${action.topic}`);
        if (action.status) changes.push(`Trạng thái: ${action.status}`);
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.currentLabel ?? action.sessionId}
            </p>
            <p className="tanage-tabular text-[11.5px] text-text-muted">
              {changes.join(" · ") || "Cập nhật thông tin ca dạy"}
            </p>
          </div>
        );
      }

      case "complete_tutoring_session":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              Chốt ca dạy:{" "}
              {action.studentName ??
                (action.classId ? classLabelById.get(action.classId) : null) ??
                action.sessionId}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {action.topic
                ? `${action.topic} · +1 buổi vào chu kỳ & cộng học phí chờ thu`
                : "+1 buổi vào chu kỳ & cộng học phí chờ thu"}
            </p>
          </div>
        );

      case "delete_tutoring_session":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa ca dạy: {action.label}
            </p>
            {action.reason && (
              <p className="text-[11.5px] text-text-muted">{action.reason}</p>
            )}
          </div>
        );

      case "collect_tutoring_tuition":
        return (
          <div className="space-y-1">
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-[13px] font-bold text-text-main">
                Gạch nợ học phí:{" "}
                {action.studentName ??
                  classLabelById.get(action.classId) ??
                  action.classId}
              </p>
              {action.amountPreview !== undefined && action.amountPreview > 0 && (
                <span className="tanage-tabular shrink-0 font-mono text-[12px] font-extrabold text-highlight-gold">
                  {maskSensitiveAmount(
                    formatVnd(action.amountPreview),
                    privacyMode,
                  )}
                </span>
              )}
            </div>
            <p className="text-[11.5px] text-text-muted">
              {action.note || "Xác nhận đã thu đủ học phí chu kỳ và đặt lại công nợ về 0đ."}
            </p>
          </div>
        );

      case "save_tutoring_lesson_log":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-text-main">
              {action.studentName ??
                classLabelById.get(action.classId) ??
                action.classId}{" "}
              · {action.topic}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {formatDateKeyWithWeekdayVN(action.dateKey)} · Hiểu bài{" "}
              {action.understanding}/5
              {action.homework ? ` · BTVN: ${action.homework}` : ""}
            </p>
          </div>
        );

      case "delete_tutoring_lesson_log":
        return (
          <div className="space-y-1">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa nhật ký giáo án: {action.topic ?? action.logId}
            </p>
          </div>
        );

      case "log_hydration":
        return (
          <div className="space-y-0.5">
            <p className="tanage-tabular text-[13px] font-bold text-text-main">
              +{action.volumeMl} ml {DRINK_LABELS[action.drinkType]}
            </p>
            {action.dateKey && (
              <p className="text-[11.5px] text-text-muted">
                {formatDateKeyWithWeekdayVN(action.dateKey)}
              </p>
            )}
          </div>
        );

      case "log_sleep":
        return (
          <div className="space-y-0.5">
            <p className="tanage-tabular text-[13px] font-bold text-text-main">
              Ngủ {action.sleepHours.toFixed(1)} giờ
              {action.bedtimeHm && action.wakeHm
                ? ` (${action.bedtimeHm} – ${action.wakeHm})`
                : ""}
            </p>
            <p className="text-[11.5px] text-text-muted">
              {[
                action.quality ? `Chất lượng ${action.quality}/5` : "",
                action.feeling ? `Cảm giác: ${action.feeling}` : "",
                action.dateKey ? formatDateKeyWithWeekdayVN(action.dateKey) : "Hôm nay",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        );

      case "log_workout":
        return (
          <div className="space-y-0.5">
            <p className="tanage-tabular text-[13px] font-bold text-text-main">
              {WORKOUT_LABELS[action.activityType]} · {action.durationMin} phút (
              {INTENSITY_LABELS[action.intensity]})
            </p>
            {action.note && (
              <p className="text-[11.5px] text-text-muted">{action.note}</p>
            )}
          </div>
        );

      case "delete_health_log":
        return (
          <div className="space-y-0.5">
            <p className="text-[13px] font-bold text-alert-coral">
              Xóa log {action.logKind === "hydration" ? "đồ uống" : "vận động"}:{" "}
              {action.label ?? action.logId}
            </p>
          </div>
        );

      case "control_pomodoro": {
        const cmdLabels: Record<typeof action.command, string> = {
          start: `Bắt đầu Pomodoro ${action.durationMin ?? 25} phút`,
          pause: "Tạm dừng Pomodoro",
          resume: "Tiếp tục Pomodoro",
          reset: "Đặt lại bộ đếm Pomodoro",
          complete_early: "Kết thúc sớm & cộng phút tập trung",
          add_minutes: `Thêm +${action.durationMin ?? 5} phút Pomodoro`,
        };
        return (
          <div className="space-y-0.5">
            <p className="text-[13px] font-bold text-text-main">
              {cmdLabels[action.command]}
            </p>
            {action.focusLabel && (
              <p className="text-[11.5px] text-text-muted">
                Nhãn: {action.focusLabel}
              </p>
            )}
          </div>
        );
      }

      case "update_app_settings": {
        const parts: string[] = [];
        if (action.theme) parts.push(`Giao diện: ${action.theme}`);
        if (action.waterGoalMl) parts.push(`Mục tiêu nước: ${action.waterGoalMl}ml`);
        if (action.sleepGoalHours)
          parts.push(`Mục tiêu ngủ: ${action.sleepGoalHours}h`);
        if (action.workoutGoalDays)
          parts.push(`Tập: ${action.workoutGoalDays} buổi/tuần`);
        if (action.weightKg) parts.push(`Cân nặng: ${action.weightKg}kg`);
        if (action.privacyMode !== undefined) {
          parts.push(action.privacyMode ? "Bật chế độ riêng tư" : "Tắt chế độ riêng tư");
        }
        if (action.displayName) parts.push(`Tên: ${action.displayName}`);
        return (
          <div className="space-y-0.5">
            <p className="text-[13px] font-bold text-text-main">
              Cập nhật thiết lập Tanage
            </p>
            <p className="text-[11.5px] text-text-muted">{parts.join(" · ")}</p>
          </div>
        );
      }

      case "navigate_app":
        return (
          <div className="space-y-0.5">
            <p className="text-[13px] font-bold text-text-main">
              Mở mục {TAB_LABELS[action.tab] ?? action.tab}
              {action.dateKey ? ` · ${formatDateKeyWithWeekdayVN(action.dateKey)}` : ""}
            </p>
          </div>
        );

      case "save_codelab_snippet":
        return (
          <div className="space-y-1">
            <div className="flex items-center gap-1.5">
              <span className="rounded-md bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] font-bold text-primary dark:text-accent-lime">
                {action.techTag}
              </span>
              <p className="truncate text-[13px] font-bold text-text-main">
                {action.title}
              </p>
            </div>
            {action.solution && (
              <p className="line-clamp-2 text-[11.5px] text-text-muted">
                {action.solution}
              </p>
            )}
            {action.code.trim().length > 0 && (
              <pre className="max-h-20 overflow-x-auto rounded-xl bg-canvas p-2 font-mono text-[10.5px] text-text-main">
                {action.code}
              </pre>
            )}
          </div>
        );
    }
  };

  const renderInlineEditor = () => {
    const inputCls =
      "w-full rounded-xl border border-border-glass bg-canvas px-2.5 py-1.5 text-[16px] leading-snug text-text-main focus:border-accent-lime focus:outline-none";

    switch (action.type) {
      case "create_time_block":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <input
              type="text"
              aria-label="Tiêu đề khung giờ"
              value={action.title}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  title: e.target.value,
                })
              }
              className={inputCls}
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày"
                value={action.dateKey}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dateKey: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ bắt đầu"
                value={action.startTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={15}
                max={480}
                step={15}
                aria-label="Thời lượng (phút)"
                value={action.durationMin}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      durationMin: Math.max(15, Math.min(480, val)),
                    });
                  }
                }}
                className={inputCls}
              />
              <select
                aria-label="Nhóm khung giờ"
                value={action.category}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    category: e.target.value as TimeBlockCategory,
                  })
                }
                className={inputCls}
              >
                {CHAT_TIME_BLOCK_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {TIME_BLOCK_CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </select>
            </div>
          </div>
        );

      case "update_time_block":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <input
              type="text"
              aria-label="Tiêu đề mới"
              placeholder="Tiêu đề khung giờ..."
              value={action.title ?? action.currentTitle ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  title: e.target.value,
                })
              }
              className={inputCls}
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày mới"
                value={action.dateKey ?? ""}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dateKey: e.target.value || undefined,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ mới"
                value={action.startTimeHm ?? ""}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value || undefined,
                  })
                }
                className={inputCls}
              />
            </div>
          </div>
        );

      case "schedule_tutoring_session":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <select
              aria-label="Chọn lớp dạy thêm"
              value={action.classId}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  classId: e.target.value,
                })
              }
              className={inputCls}
            >
              {context.tutoringClassesAllowlist.map((cls) => (
                <option key={cls.id} value={cls.id}>
                  {cls.studentName} · {cls.subject}
                </option>
              ))}
            </select>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày dạy"
                value={action.dateKey}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dateKey: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ dạy"
                value={action.startTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              <input
                type="number"
                min={30}
                max={240}
                step={15}
                aria-label="Thời lượng dạy (phút)"
                value={action.durationMin}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      durationMin: Math.max(30, Math.min(240, val)),
                    });
                  }
                }}
                className={inputCls}
              />
              <select
                aria-label="Hình thức dạy"
                value={action.mode}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    mode: e.target.value === "Online" ? "Online" : "Offline",
                  })
                }
                className={inputCls}
              >
                <option value="Offline">Offline</option>
                <option value="Online">Online</option>
              </select>
              <select
                aria-label="Trạng thái ca dạy"
                value={action.status}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    status:
                      e.target.value === "makeup_pending"
                        ? "makeup_pending"
                        : "scheduled",
                  })
                }
                className={inputCls}
              >
                <option value="scheduled">Định kỳ</option>
                <option value="makeup_pending">Dạy bù</option>
              </select>
            </div>
            <input
              type="text"
              aria-label="Chủ đề buổi dạy"
              placeholder="Chủ đề buổi học..."
              value={action.topic ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  topic: e.target.value,
                })
              }
              className={inputCls}
            />
          </div>
        );

      case "update_tutoring_session":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày dạy mới"
                value={action.dateKey ?? ""}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dateKey: e.target.value || undefined,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ dạy mới"
                value={action.startTimeHm ?? ""}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value || undefined,
                  })
                }
                className={inputCls}
              />
            </div>
            <input
              type="text"
              aria-label="Chủ đề"
              placeholder="Chủ đề buổi học..."
              value={action.topic ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  topic: e.target.value || undefined,
                })
              }
              className={inputCls}
            />
          </div>
        );

      case "reschedule_schedule_item":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <p className="text-[11px] font-semibold text-text-muted">
              Mốc đích mới (khác {action.fromDateKey} {action.fromStartTimeHm}):
            </p>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="date"
                aria-label="Ngày đích"
                value={action.toDateKey}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    toDateKey: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ đích"
                value={action.toStartTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    toStartTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
          </div>
        );

      case "create_academic_deadline":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="Môn học"
                value={action.courseId}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    courseId: e.target.value,
                  })
                }
                className={inputCls}
              >
                {context.coursesAllowlist.map((crs) => (
                  <option key={crs.id} value={crs.id}>
                    {crs.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Loại học vụ"
                value={action.kind}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    kind: e.target.value === "exam" ? "exam" : "assignment",
                  })
                }
                className={inputCls}
              >
                <option value="assignment">Bài tập / Đồ án</option>
                <option value="exam">Kỳ thi</option>
              </select>
            </div>
            <input
              type="text"
              aria-label="Tiêu đề deadline"
              value={action.title}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  title: e.target.value,
                })
              }
              className={inputCls}
            />
            <input
              type="date"
              aria-label="Ngày đến hạn"
              value={action.dueDateIso.slice(0, 10)}
              onChange={(e) => {
                const suffix = action.dueDateIso.slice(10) || "T23:59:00+07:00";
                onUpdateAction(draft.draftId, {
                  ...action,
                  dueDateIso: `${e.target.value}${suffix}`,
                });
              }}
              className={inputCls}
            />
            <div className="space-y-1">
              {action.subtasks.map((st, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={st}
                    onChange={(e) => {
                      const next = [...action.subtasks];
                      next[idx] = e.target.value;
                      onUpdateAction(draft.draftId, {
                        ...action,
                        subtasks: next,
                      });
                    }}
                    className={inputCls}
                  />
                  <button
                    type="button"
                    aria-label="Xóa bước con"
                    onClick={() =>
                      onUpdateAction(draft.draftId, {
                        ...action,
                        subtasks: action.subtasks.filter((_, i) => i !== idx),
                      })
                    }
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-text-muted hover:text-alert-coral"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              {action.subtasks.length < CHAT_MAX_DEADLINE_SUBTASKS && (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    placeholder="Thêm bước con..."
                    value={newSubtaskText}
                    onChange={(e) => setNewSubtaskText(e.target.value)}
                    className={inputCls}
                  />
                  <button
                    type="button"
                    aria-label="Thêm bước con"
                    onClick={() => {
                      const clean = newSubtaskText.trim();
                      if (!clean) return;
                      onUpdateAction(draft.draftId, {
                        ...action,
                        subtasks: [...action.subtasks, clean],
                      });
                      setNewSubtaskText("");
                    }}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-lime text-accent-lime-foreground"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        );

      case "update_academic_deadline":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <input
              type="text"
              aria-label="Tiêu đề deadline"
              value={action.title ?? action.currentTitle ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  title: e.target.value,
                })
              }
              className={inputCls}
            />
            <select
              aria-label="Trạng thái deadline"
              value={action.status ?? "pending"}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  status: e.target.value === "completed" ? "completed" : "pending",
                })
              }
              className={inputCls}
            >
              <option value="pending">Chưa hoàn thành</option>
              <option value="completed">Đã hoàn thành</option>
            </select>
          </div>
        );

      case "upsert_academic_course":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-3 gap-2">
              <input
                type="text"
                aria-label="Mã học phần"
                placeholder="Mã môn"
                value={action.code}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    code: e.target.value,
                  })
                }
                className={cn(inputCls, "font-mono")}
              />
              <input
                type="text"
                aria-label="Tên môn học"
                placeholder="Tên môn học"
                value={action.name}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    name: e.target.value,
                  })
                }
                className={cn(inputCls, "col-span-2")}
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <select
                aria-label="Thứ trong tuần"
                value={action.dayOfWeek}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    dayOfWeek: Number.parseInt(e.target.value, 10) as DayOfWeek,
                  })
                }
                className={inputCls}
              >
                {DAY_OF_WEEK_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {DAY_OF_WEEK_LABELS[d]}
                  </option>
                ))}
              </select>
              <input
                type="time"
                aria-label="Giờ bắt đầu"
                value={action.startTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    startTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="time"
                aria-label="Giờ kết thúc"
                value={action.endTimeHm}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    endTimeHm: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                aria-label="Phòng học"
                placeholder="Phòng học (VD 302-G2)"
                value={action.room}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    room: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="text"
                aria-label="Giảng viên"
                placeholder="Giảng viên"
                value={action.lecturer}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    lecturer: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
          </div>
        );

      case "upsert_grade_preset":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <input
              type="text"
              aria-label="Tên môn GPA"
              value={action.courseName}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  courseName: e.target.value,
                })
              }
              className={inputCls}
            />
            <div className="grid grid-cols-3 gap-2">
              <input
                type="number"
                step={0.5}
                min={0}
                max={10}
                aria-label="Điểm chuyên cần"
                placeholder="CC"
                value={action.scoreAttendance ?? ""}
                onChange={(e) => {
                  const val = Number.parseFloat(e.target.value);
                  onUpdateAction(draft.draftId, {
                    ...action,
                    scoreAttendance: Number.isFinite(val)
                      ? Math.max(0, Math.min(10, val))
                      : undefined,
                  });
                }}
                className={inputCls}
              />
              <input
                type="number"
                step={0.5}
                min={0}
                max={10}
                aria-label="Điểm giữa kỳ"
                placeholder="GK"
                value={action.scoreMidterm ?? ""}
                onChange={(e) => {
                  const val = Number.parseFloat(e.target.value);
                  onUpdateAction(draft.draftId, {
                    ...action,
                    scoreMidterm: Number.isFinite(val)
                      ? Math.max(0, Math.min(10, val))
                      : undefined,
                  });
                }}
                className={inputCls}
              />
              <input
                type="number"
                step={0.5}
                min={0}
                max={10}
                aria-label="Điểm cuối kỳ"
                placeholder="CK"
                value={action.scoreFinalMock ?? ""}
                onChange={(e) => {
                  const val = Number.parseFloat(e.target.value);
                  onUpdateAction(draft.draftId, {
                    ...action,
                    scoreFinalMock: Number.isFinite(val)
                      ? Math.max(0, Math.min(10, val))
                      : undefined,
                  });
                }}
                className={inputCls}
              />
            </div>
          </div>
        );

      case "create_tutoring_class":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                aria-label="Tên học sinh"
                value={action.studentName}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    studentName: e.target.value,
                  })
                }
                className={inputCls}
              />
              <input
                type="text"
                aria-label="Môn dạy"
                value={action.subject}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    subject: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input
                type="number"
                min={0}
                step={10000}
                aria-label="Học phí/buổi"
                value={action.feePerSession}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val) && val >= 0) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      feePerSession: val,
                    });
                  }
                }}
                className={inputCls}
              />
              <input
                type="number"
                min={1}
                max={60}
                aria-label="Chu kỳ buổi"
                value={action.cycleLength}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val)) {
                    onUpdateAction(draft.draftId, {
                      ...action,
                      cycleLength: Math.max(1, Math.min(60, val)),
                    });
                  }
                }}
                className={inputCls}
              />
              <select
                aria-label="Hình thức dạy"
                value={action.mode}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    mode: e.target.value === "Online" ? "Online" : "Offline",
                  })
                }
                className={inputCls}
              >
                <option value="Offline">Offline</option>
                <option value="Online">Online</option>
              </select>
            </div>
          </div>
        );

      case "update_tutoring_class":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={0}
                step={10000}
                aria-label="Học phí/buổi"
                placeholder="Học phí mới (VNĐ)"
                value={action.feePerSession ?? ""}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  onUpdateAction(draft.draftId, {
                    ...action,
                    feePerSession:
                      Number.isFinite(val) && val >= 0 ? val : undefined,
                  });
                }}
                className={inputCls}
              />
              <input
                type="text"
                aria-label="Số điện thoại"
                placeholder="SĐT phụ huynh"
                value={action.phone ?? ""}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    phone: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <input
              type="text"
              aria-label="Bài tập về nhà"
              placeholder="BTVN giao học viên..."
              value={action.nextHomework ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  nextHomework: e.target.value,
                })
              }
              className={inputCls}
            />
          </div>
        );

      case "save_tutoring_lesson_log":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <input
              type="text"
              aria-label="Chủ đề bài học"
              value={action.topic}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  topic: e.target.value,
                })
              }
              className={inputCls}
            />
            <input
              type="text"
              aria-label="Bài tập về nhà"
              placeholder="BTVN..."
              value={action.homework}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  homework: e.target.value,
                })
              }
              className={inputCls}
            />
          </div>
        );

      case "log_hydration":
        return (
          <div className="mt-2 grid grid-cols-2 gap-2 border-t border-border-glass/70 pt-2">
            <select
              aria-label="Loại đồ uống"
              value={action.drinkType}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  drinkType: e.target.value as HydrationDrinkType,
                })
              }
              className={inputCls}
            >
              {(Object.keys(DRINK_LABELS) as HydrationDrinkType[]).map((k) => (
                <option key={k} value={k}>
                  {DRINK_LABELS[k]}
                </option>
              ))}
            </select>
            <input
              type="number"
              min={30}
              max={2000}
              step={50}
              aria-label="Dung tích ml"
              value={action.volumeMl}
              onChange={(e) => {
                const val = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(val)) {
                  onUpdateAction(draft.draftId, {
                    ...action,
                    volumeMl: Math.max(30, Math.min(2000, val)),
                  });
                }
              }}
              className={inputCls}
            />
          </div>
        );

      case "log_sleep":
        return (
          <div className="mt-2 grid grid-cols-3 gap-2 border-t border-border-glass/70 pt-2">
            <input
              type="number"
              step={0.5}
              min={0.5}
              max={24}
              aria-label="Số giờ ngủ"
              value={action.sleepHours}
              onChange={(e) => {
                const val = Number.parseFloat(e.target.value);
                if (Number.isFinite(val)) {
                  onUpdateAction(draft.draftId, {
                    ...action,
                    sleepHours: Math.max(0.5, Math.min(24, val)),
                  });
                }
              }}
              className={inputCls}
            />
            <input
              type="time"
              aria-label="Giờ đi ngủ"
              value={action.bedtimeHm ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  bedtimeHm: e.target.value || undefined,
                })
              }
              className={inputCls}
            />
            <input
              type="time"
              aria-label="Giờ thức dậy"
              value={action.wakeHm ?? ""}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  wakeHm: e.target.value || undefined,
                })
              }
              className={inputCls}
            />
          </div>
        );

      case "log_workout":
        return (
          <div className="mt-2 grid grid-cols-2 gap-2 border-t border-border-glass/70 pt-2">
            <select
              aria-label="Bộ môn"
              value={action.activityType}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  activityType: e.target.value as WorkoutActivityType,
                })
              }
              className={inputCls}
            >
              {(Object.keys(WORKOUT_LABELS) as WorkoutActivityType[]).map(
                (k) => (
                  <option key={k} value={k}>
                    {WORKOUT_LABELS[k]}
                  </option>
                ),
              )}
            </select>
            <input
              type="number"
              min={5}
              max={360}
              step={5}
              aria-label="Thời lượng phút"
              value={action.durationMin}
              onChange={(e) => {
                const val = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(val)) {
                  onUpdateAction(draft.draftId, {
                    ...action,
                    durationMin: Math.max(5, Math.min(360, val)),
                  });
                }
              }}
              className={inputCls}
            />
          </div>
        );

      case "save_codelab_snippet":
        return (
          <div className="mt-2 space-y-2 border-t border-border-glass/70 pt-2">
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="Ngôn ngữ / Tech tag"
                value={action.techTag}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    techTag: e.target.value as CodeTechTag,
                  })
                }
                className={inputCls}
              >
                {CHAT_SNIPPET_TECH_TAGS.map((tag) => (
                  <option key={tag} value={tag}>
                    {tag}
                  </option>
                ))}
              </select>
              <input
                type="text"
                aria-label="Tiêu đề snippet"
                value={action.title}
                onChange={(e) =>
                  onUpdateAction(draft.draftId, {
                    ...action,
                    title: e.target.value,
                  })
                }
                className={inputCls}
              />
            </div>
            <textarea
              rows={3}
              aria-label="Đoạn mã"
              value={action.code}
              onChange={(e) =>
                onUpdateAction(draft.draftId, {
                  ...action,
                  code: e.target.value,
                })
              }
              className={cn(inputCls, "font-mono text-[14px]")}
            />
          </div>
        );

      default:
        return null;
    }
  };

  return (
    <div
      data-draft-id={draft.draftId}
      data-suspected-duplicate={draft.suspectedDuplicate ? "true" : "false"}
      className={cn(
        "rounded-2xl border p-3 transition-colors",
        draft.saved
          ? "border-emerald-500/35 bg-emerald-500/10 dark:border-accent-lime/35 dark:bg-accent-lime/8"
          : isDestructive
            ? "border-alert-coral/45 bg-alert-coral/8"
            : isTuitionCollect
              ? "border-highlight-gold/50 bg-highlight-gold/10"
              : draft.suspectedDuplicate
                ? "border-highlight-gold/55 bg-highlight-gold/10"
                : draft.selected
                  ? "border-accent-lime/45 bg-surface-solid"
                  : "border-border-glass bg-surface-solid/65 opacity-75",
      )}
    >
      {/* Top Bar: Checkbox + Type Badge + Status/Warning + Edit/Remove */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            role="checkbox"
            aria-checked={draft.selected}
            aria-label={draft.selected ? "Bỏ chọn mục này" : "Chọn mục này"}
            disabled={draft.saved}
            onClick={() => {
              haptics.tick();
              onToggleSelect(draft.draftId);
            }}
            className={cn(
              "tanage-chrome flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors",
              draft.saved
                ? "border-emerald-600 bg-emerald-600 text-white dark:border-accent-lime dark:bg-accent-lime dark:text-accent-lime-foreground"
                : isDestructive && draft.selected
                  ? "border-alert-coral bg-alert-coral text-white"
                  : draft.selected
                    ? "border-accent-lime bg-accent-lime text-accent-lime-foreground"
                    : "border-text-muted/45 bg-canvas",
            )}
          >
            {(draft.selected || draft.saved) && (
              <Check className="h-3.5 w-3.5 stroke-[3]" aria-hidden="true" />
            )}
          </button>

          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-extrabold",
              meta.badgeClass,
            )}
          >
            <Icon className="h-3 w-3" aria-hidden="true" />
            <span>{meta.label}</span>
          </span>

          {!draft.saved && (isDestructive || isTuitionCollect) && (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-extrabold",
                isDestructive
                  ? "bg-alert-coral/18 text-alert-coral"
                  : "bg-highlight-gold/22 text-highlight-gold",
              )}
            >
              <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              <span>Cần duyệt</span>
            </span>
          )}

          {draft.suspectedDuplicate && !draft.saved && (
            <span className="inline-flex items-center gap-1 rounded-full bg-alert-coral/15 px-2 py-0.5 text-[10px] font-extrabold text-alert-coral">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              <span>Nghi trùng</span>
            </span>
          )}

          {draft.saved && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/18 px-2 py-0.5 text-[10px] font-extrabold text-emerald-700 dark:bg-accent-lime/20 dark:text-accent-lime">
              {draft.autoExecuted ? (
                <>
                  <Zap className="h-3 w-3" aria-hidden="true" />
                  <span>Đã tự chạy</span>
                </>
              ) : (
                <>
                  <Check className="h-3 w-3" aria-hidden="true" />
                  <span>Đã lưu</span>
                </>
              )}
            </span>
          )}
        </div>

        {!draft.saved && (
          <div className="flex shrink-0 items-center gap-1">
            {isEditableAction(action) && (
              <button
                type="button"
                onClick={() => {
                  haptics.tick();
                  setEditing((v) => !v);
                }}
                aria-label={editing ? "Xong chỉnh sửa" : "Chỉnh sửa thẻ nháp"}
                className="tanage-chrome flex h-7 w-7 items-center justify-center rounded-lg text-text-muted hover:bg-surface-subtle hover:text-text-main"
              >
                {editing ? (
                  <Check className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
                ) : (
                  <Pencil className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                haptics.tick();
                onRemove(draft.draftId);
              }}
              aria-label="Xóa thẻ nháp"
              className="tanage-chrome flex h-7 w-7 items-center justify-center rounded-lg text-text-muted hover:bg-alert-coral/15 hover:text-alert-coral"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Suspected Duplicate Reason Banner */}
      {draft.suspectedDuplicate && draft.duplicateReason && !draft.saved && (
        <p className="mt-1.5 rounded-xl bg-alert-coral/10 px-2.5 py-1.5 text-[11px] font-medium text-alert-coral">
          {maskSensitiveChatText(draft.duplicateReason, privacyMode)} (Đã tự bỏ
          chọn để tránh ghi đúp — bạn có thể tick lại nếu vẫn muốn lưu.)
        </p>
      )}

      {/* Main Summary */}
      <div className="mt-2">{renderSummary()}</div>

      {/* Inline Editor */}
      {editing && !draft.saved && renderInlineEditor()}
    </div>
  );
}
