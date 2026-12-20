import {
  CHAT_HYBRID_AUTO_MAX_ACTIONS,
  isConfirmationRequiredAction,
} from "../../../shared/contracts";
import type { ChatProposedAction } from "../../../shared/contracts";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  GradeSimPresetRecord,
  SnippetBugRecord,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
} from "@/db/tanage-db";
import { extractDateKeyFromIsoVN, parseHmToMinutes } from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";

/* ============================================================================
 * Tanage TA-Bot — Cross-Check Deduplication & Hybrid Auto-Execution Classifier
 *
 * - Cross-checks proposed actions against existing Dexie records.
 * - Suspected duplicates are flagged (`suspectedDuplicate: true`) and auto-unchecked.
 * - Hybrid Policy (`classifyHybridExecutionBatch`):
 *   - Batch > 5 items -> ALL require 1-tap review/approval.
 *   - Batch <= 5 items -> Safe Add/Edit/Utility (not duplicate, not delete/tuition)
 *     auto-execute immediately with 1-tap Undo; Delete, Tuition Collection, and
 *     suspected duplicates stay pending explicit user confirmation.
 * ========================================================================== */

export interface ChatActionDraft {
  readonly draftId: string;
  readonly action: ChatProposedAction;
  readonly selected: boolean;
  readonly suspectedDuplicate: boolean;
  readonly duplicateReason: string | null;
  readonly saved: boolean;
  readonly autoExecuted?: boolean;
  readonly requiresConfirmation?: boolean;
}

export interface DedupeReferenceData {
  readonly timeBlocks: readonly Pick<
    TimeBlockRecord,
    "id" | "dateKey" | "startTimeHm" | "durationMin" | "title" | "deletedAt"
  >[];
  readonly tutoringSessions: readonly Pick<
    TutoringSessionRecord,
    "id" | "classId" | "dateKey" | "startTimeHm" | "durationMin" | "deletedAt"
  >[];
  readonly deadlines: readonly Pick<
    AcademicDeadlineRecord,
    "id" | "courseId" | "title" | "dueDate" | "deletedAt"
  >[];
  readonly snippets: readonly Pick<
    SnippetBugRecord,
    "id" | "techTag" | "title" | "code" | "deletedAt"
  >[];
  readonly courses?: readonly Pick<
    CourseScheduleRecord,
    "id" | "code" | "name" | "dayOfWeek" | "startTimeHm" | "room" | "deletedAt"
  >[];
  readonly tutoringClasses?: readonly Pick<
    TutoringClassRecord,
    "id" | "studentName" | "subject" | "deletedAt"
  >[];
  readonly gradePresets?: readonly Pick<
    GradeSimPresetRecord,
    "id" | "courseId" | "courseName" | "deletedAt"
  >[];
}

function normalizeComparableText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function textsLookSimilar(a: string, b: string): boolean {
  const na = normalizeComparableText(a);
  const nb = normalizeComparableText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (
    na.length >= 4 &&
    nb.length >= 4 &&
    (na.includes(nb) || nb.includes(na))
  ) {
    return true;
  }
  const tokensA = new Set(na.split(" ").filter((t) => t.length >= 2));
  const tokensB = new Set(nb.split(" ").filter((t) => t.length >= 2));
  if (tokensA.size === 0 || tokensB.size === 0) return false;
  let shared = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) shared += 1;
  }
  const overlapRatio = shared / Math.min(tokensA.size, tokensB.size);
  return overlapRatio >= 0.7;
}

export function detectDuplicateAction(
  action: ChatProposedAction,
  ref: DedupeReferenceData,
): {
  readonly suspectedDuplicate: boolean;
  readonly duplicateReason: string | null;
} {
  switch (action.type) {
    case "create_time_block": {
      const targetStart = parseHmToMinutes(action.startTimeHm);
      const found = ref.timeBlocks.find((tb) => {
        if (tb.deletedAt !== null) return false;
        if (tb.dateKey !== action.dateKey) return false;
        const existingStart = parseHmToMinutes(tb.startTimeHm);
        const closeInTime = Math.abs(existingStart - targetStart) <= 15;
        return closeInTime && textsLookSimilar(tb.title, action.title);
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Trùng khung giờ "${found.title}" lúc ${found.startTimeHm} ngày ${found.dateKey}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "schedule_tutoring_session": {
      const targetStart = parseHmToMinutes(action.startTimeHm);
      const found = ref.tutoringSessions.find((ses) => {
        if (ses.deletedAt !== null) return false;
        if (ses.classId !== action.classId || ses.dateKey !== action.dateKey) {
          return false;
        }
        const existingStart = parseHmToMinutes(ses.startTimeHm);
        return Math.abs(existingStart - targetStart) <= 30;
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Lớp này đã có ca dạy lúc ${found.startTimeHm} ngày ${found.dateKey}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "reschedule_schedule_item": {
      if (action.itemKind === "time_block") {
        const existing = ref.timeBlocks.find(
          (tb) => tb.deletedAt === null && tb.id === action.itemId,
        );
        if (
          existing &&
          existing.dateKey === action.toDateKey &&
          existing.startTimeHm === action.toStartTimeHm
        ) {
          return {
            suspectedDuplicate: true,
            duplicateReason: `Khung giờ đã ở sẵn mốc ${action.toStartTimeHm} ngày ${action.toDateKey}.`,
          };
        }
      } else {
        const existing = ref.tutoringSessions.find(
          (s) => s.deletedAt === null && s.id === action.itemId,
        );
        if (
          existing &&
          existing.dateKey === action.toDateKey &&
          existing.startTimeHm === action.toStartTimeHm
        ) {
          return {
            suspectedDuplicate: true,
            duplicateReason: `Ca dạy đã ở sẵn mốc ${action.toStartTimeHm} ngày ${action.toDateKey}.`,
          };
        }
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "create_academic_deadline": {
      const targetDay = extractDateKeyFromIsoVN(action.dueDateIso);
      const found = ref.deadlines.find((dl) => {
        if (dl.deletedAt !== null) return false;
        if (dl.courseId !== action.courseId) return false;
        const dlDay = extractDateKeyFromIsoVN(dl.dueDate);
        return dlDay === targetDay && textsLookSimilar(dl.title, action.title);
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có deadline "${found.title}" cùng môn vào ngày ${targetDay}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "save_codelab_snippet": {
      const trimmedCode = action.code.trim();
      const found = ref.snippets.find((sn) => {
        if (sn.deletedAt !== null) return false;
        if (
          sn.techTag === action.techTag &&
          textsLookSimilar(sn.title, action.title)
        ) {
          return true;
        }
        return trimmedCode.length >= 20 && sn.code.trim() === trimmedCode;
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có snippet "${found.title}" (${found.techTag}) trong Code Lab.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "upsert_academic_course": {
      if (action.courseId) {
        return { suspectedDuplicate: false, duplicateReason: null };
      }
      const targetStart = parseHmToMinutes(action.startTimeHm);
      const found = (ref.courses ?? []).find((crs) => {
        if (crs.deletedAt !== null) return false;
        if (crs.dayOfWeek !== action.dayOfWeek) return false;
        const existingStart = parseHmToMinutes(crs.startTimeHm);
        const closeInTime = Math.abs(existingStart - targetStart) <= 15;
        if (!closeInTime) return false;
        return (
          textsLookSimilar(crs.name, action.name) ||
          (crs.code.trim().toLowerCase() === action.code.trim().toLowerCase() &&
            crs.code.trim().length >= 3)
        );
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có môn "${found.name}" (${found.code}) lúc ${found.startTimeHm} ${found.dayOfWeek === 7 ? "Chủ nhật" : `Thứ ${found.dayOfWeek + 1}`}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "create_tutoring_class": {
      const found = (ref.tutoringClasses ?? []).find((cls) => {
        if (cls.deletedAt !== null) return false;
        return (
          textsLookSimilar(cls.studentName, action.studentName) &&
          textsLookSimilar(cls.subject, action.subject)
        );
      });
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có lớp gia sư ${found.studentName} · ${found.subject}.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    case "upsert_grade_preset": {
      if (action.presetId || action.courseId) {
        return { suspectedDuplicate: false, duplicateReason: null };
      }
      const found = (ref.gradePresets ?? []).find(
        (g) => g.deletedAt === null && textsLookSimilar(g.courseName, action.courseName),
      );
      if (found) {
        return {
          suspectedDuplicate: true,
          duplicateReason: `Đã có môn "${found.courseName}" trong Nhẩm GPA.`,
        };
      }
      return { suspectedDuplicate: false, duplicateReason: null };
    }

    // Explicit updates, deletes, check-ins, health logs & app utilities are intentional
    case "update_time_block":
    case "delete_time_block":
    case "delete_academic_course":
    case "record_course_attendance":
    case "update_academic_deadline":
    case "delete_academic_deadline":
    case "delete_grade_preset":
    case "update_tutoring_class":
    case "delete_tutoring_class":
    case "update_tutoring_session":
    case "complete_tutoring_session":
    case "delete_tutoring_session":
    case "collect_tutoring_tuition":
    case "save_tutoring_lesson_log":
    case "delete_tutoring_lesson_log":
    case "log_hydration":
    case "log_sleep":
    case "log_workout":
    case "delete_health_log":
    case "control_pomodoro":
    case "update_app_settings":
    case "navigate_app":
      return { suspectedDuplicate: false, duplicateReason: null };
  }
}

/**
 * Converts validated `ChatProposedAction[]` into UI draft cards with deduplication
 * & Hybrid confirmation annotations.
 */
export function buildProposalDraftsWithDedupe(
  actions: readonly ChatProposedAction[],
  ref: DedupeReferenceData,
): ChatActionDraft[] {
  return actions.map((action) => {
    const dedupe = detectDuplicateAction(action, ref);
    const requiresConfirmation = isConfirmationRequiredAction(action);
    return {
      draftId: createSafeId("draft"),
      action,
      selected: !dedupe.suspectedDuplicate,
      suspectedDuplicate: dedupe.suspectedDuplicate,
      duplicateReason: dedupe.duplicateReason,
      saved: false,
      autoExecuted: false,
      requiresConfirmation,
    };
  });
}

export interface HybridBatchClassification {
  readonly autoExecuteDrafts: readonly ChatActionDraft[];
  readonly confirmDrafts: readonly ChatActionDraft[];
  readonly heldForLargeBatch: boolean;
}

/**
 * Classifies drafts under the Hybrid Auto-Execution Policy:
 * - If total drafts > `CHAT_HYBRID_AUTO_MAX_ACTIONS` (5), hold ALL for 1-tap review.
 * - Otherwise, auto-execute safe non-duplicate Adds/Edits/Utilities immediately,
 *   and hold Deletes, Tuition Collections, and suspected duplicates for explicit confirmation.
 */
export function classifyHybridExecutionBatch(
  drafts: readonly ChatActionDraft[],
): HybridBatchClassification {
  if (drafts.length === 0) {
    return {
      autoExecuteDrafts: [],
      confirmDrafts: [],
      heldForLargeBatch: false,
    };
  }

  if (drafts.length > CHAT_HYBRID_AUTO_MAX_ACTIONS) {
    return {
      autoExecuteDrafts: [],
      confirmDrafts: drafts,
      heldForLargeBatch: true,
    };
  }

  const autoExecuteDrafts: ChatActionDraft[] = [];
  const confirmDrafts: ChatActionDraft[] = [];

  for (const draft of drafts) {
    const mustConfirm =
      draft.requiresConfirmation ?? isConfirmationRequiredAction(draft.action);
    if (mustConfirm || draft.suspectedDuplicate) {
      confirmDrafts.push(draft);
    } else {
      autoExecuteDrafts.push(draft);
    }
  }

  return {
    autoExecuteDrafts,
    confirmDrafts,
    heldForLargeBatch: false,
  };
}
