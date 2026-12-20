import Dexie from "dexie";
import type { ChatProposedAction } from "../../../shared/contracts";
import {
  cascadeSoftDeleteChildMediaInTx,
  enqueueOutboxOp,
  recordUndoEntry,
} from "@/db/journal-ops";
import { createDefaultDailyVitalsRecord } from "@/db/seed";
import { APP_META_KEYS, db, nowSynced, toPlainPayload } from "@/db/tanage-db";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  DailyVitalsRecord,
  EntityTableName,
  GradeSimPresetRecord,
  SnippetBugRecord,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
  UndoPatch,
} from "@/db/tanage-db";
import {
  formatDateKeyWithWeekdayVN,
  getDayOfWeekFromDateKey,
  getMonthKeyFromDateKey,
  getTodayDateKeyVN,
} from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import {
  getWeekBoundsVN,
  normalizeRecurringSlots,
} from "@/lib/tutoring-schedule";
import type { ThemePreference } from "@/pwa/theme";
import { tanageQueryClient } from "@/queries/query-client";
import { tableToDomainQueryKey } from "@/queries/query-keys";
import { DRINK_TYPE_META } from "@/repositories/routine-repo";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { usePomodoroStore } from "@/stores/pomodoro-store";
import { useUIShellStore } from "@/stores/ui-shell-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";
import type {
  HydrationLogEntry,
  LessonLogEntry,
  TuitionPaymentRecord,
  WorkoutLogEntry,
} from "@/types/domain";

/* ============================================================================
 * Tanage TA-Bot — Atomic Full-CRUD Executor + Single Compensating Undo Journal
 *
 * Executes any mix of the 30 TA-Bot actions (Create / Update / Delete across
 * Routine, Schedule, Academics, Tutoring, Health & App Utilities):
 * - All IndexedDB mutations run inside ONE atomic Dexie transaction with
 *   `syncOutbox` enqueueing and ONE combined `UndoJournalEntry` so 1 click on
 *   "Hoàn tác" rolls back the entire batch cleanly.
 * - Runtime utility actions (`control_pomodoro`, `update_app_settings`,
 *   `navigate_app`) execute cleanly via stores & optional UI hooks.
 * ========================================================================== */

export interface ChatActionRuntimeHooks {
  readonly onSetTheme?: (theme: ThemePreference) => void;
  readonly onNavigateTab?: (
    tab: "routine" | "schedule" | "academics" | "tutoring",
    options?: { readonly subTab?: string; readonly dateKey?: string },
  ) => void;
}

export interface BatchCommitResult {
  readonly committedCount: number;
  readonly skippedCount: number;
  readonly undoId: string | null;
  readonly affectedTables: readonly EntityTableName[];
  readonly summaryLabel: string;
}

function getCurrentTimeHmVN(nowMs = Date.now()): string {
  const vn = new Date(nowMs + 7 * 60 * 60 * 1000);
  return `${String(vn.getUTCHours()).padStart(2, "0")}:${String(vn.getUTCMinutes()).padStart(2, "0")}`;
}

function readMaterializedWeekMap(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

export async function commitChatProposalsBatch(
  actions: readonly ChatProposedAction[],
  options?: {
    readonly runtimeHooks?: ChatActionRuntimeHooks;
    readonly modeLabel?: "auto" | "manual";
  },
): Promise<BatchCommitResult> {
  if (actions.length === 0) {
    return {
      committedCount: 0,
      skippedCount: 0,
      undoId: null,
      affectedTables: [],
      summaryLabel: "Không có mục nào được chọn để thực hiện.",
    };
  }

  const dbActions: ChatProposedAction[] = [];
  const runtimeActions: ChatProposedAction[] = [];

  for (const action of actions) {
    if (
      action.type === "control_pomodoro" ||
      action.type === "update_app_settings" ||
      action.type === "navigate_app"
    ) {
      runtimeActions.push(action);
    } else {
      dbActions.push(action);
    }
  }

  try {
    const now = nowSynced();
    const todayDateKey = getTodayDateKeyVN(new Date(now));
    const currentMonthKey = getMonthKeyFromDateKey(todayDateKey);

    let dbCommitted = 0;
    let dbSkipped = 0;
    let undoId: string | null = null;
    let affectedTables: EntityTableName[] = [];

    if (dbActions.length > 0) {
      const txOutcome = await db.transaction(
        "rw",
        [
          db.timeBlocks,
          db.dailyVitals,
          db.courses,
          db.deadlines,
          db.gradeSimPresets,
          db.snippets,
          db.tutoringClasses,
          db.tutoringSessions,
          db.mediaAttachments,
          db.pendingBlobs,
          db.syncOutbox,
          db.undoJournal,
          db.appMeta,
        ],
        async () => {
          const undoPatches: UndoPatch[] = [];
          const touchedTables = new Set<EntityTableName>();
          let committedCount = 0;
          let skippedCount = 0;

          for (const action of dbActions) {
            switch (action.type) {
              /* ==============================================================
               * A. Lịch trình (TimeBlocks)
               * ============================================================ */
              case "create_time_block": {
                const blockId = createSafeId("tb");
                const sameDay = await db.timeBlocks
                  .where("[dateKey+order]")
                  .between(
                    [action.dateKey, Dexie.minKey],
                    [action.dateKey, Dexie.maxKey],
                  )
                  .filter((b) => b.deletedAt === null)
                  .toArray();
                const maxOrder = sameDay.reduce(
                  (acc, b) => Math.max(acc, b.order),
                  -1,
                );
                const cleanRecurrence =
                  action.recurrenceDays && action.recurrenceDays.length > 0
                    ? [...new Set(action.recurrenceDays)].sort((a, b) => a - b)
                    : undefined;

                const record: TimeBlockRecord = {
                  id: blockId,
                  dateKey: action.dateKey,
                  order: maxOrder + 1,
                  startTimeHm: action.startTimeHm,
                  durationMin: Math.max(
                    15,
                    Math.min(480, Math.round(action.durationMin)),
                  ),
                  title: action.title.trim(),
                  category: action.category,
                  completed: false,
                  ...(action.note?.trim() ? { note: action.note.trim() } : {}),
                  ...(cleanRecurrence
                    ? { recurrenceDays: cleanRecurrence }
                    : {}),
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                  hasEverSynced: false,
                };

                await db.timeBlocks.put(record);
                await enqueueOutboxOp({
                  entityTable: "timeBlocks",
                  entityId: blockId,
                  operation: "CREATE",
                  payload: toPlainPayload(record),
                  baseUpdatedAt: null,
                  baseSnapshot: null,
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "create_inverse",
                  table: "timeBlocks",
                  entityId: blockId,
                });
                touchedTables.add("timeBlocks");
                committedCount += 1;
                break;
              }

              case "update_time_block": {
                const target = await db.timeBlocks.get(action.blockId);
                if (!target || target.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const nextDateKey = action.dateKey ?? target.dateKey;
                let nextOrder = target.order;
                if (nextDateKey !== target.dateKey) {
                  const targetDay = await db.timeBlocks
                    .where("[dateKey+order]")
                    .between(
                      [nextDateKey, Dexie.minKey],
                      [nextDateKey, Dexie.maxKey],
                    )
                    .filter((b) => b.deletedAt === null && b.id !== target.id)
                    .toArray();
                  nextOrder =
                    targetDay.reduce((acc, b) => Math.max(acc, b.order), -1) +
                    1;
                }
                const nextRecurrence =
                  action.recurrenceDays !== undefined
                    ? action.recurrenceDays.length > 0
                      ? [...new Set(action.recurrenceDays)].sort(
                          (a, b) => a - b,
                        )
                      : undefined
                    : target.recurrenceDays;

                const next: TimeBlockRecord = {
                  ...target,
                  dateKey: nextDateKey,
                  order: nextOrder,
                  startTimeHm: action.startTimeHm ?? target.startTimeHm,
                  durationMin:
                    action.durationMin !== undefined
                      ? Math.max(
                          15,
                          Math.min(480, Math.round(action.durationMin)),
                        )
                      : target.durationMin,
                  title:
                    action.title !== undefined && action.title.trim()
                      ? action.title.trim()
                      : target.title,
                  category: action.category ?? target.category,
                  completed: action.completed ?? target.completed,
                  note:
                    action.note !== undefined
                      ? action.note.trim() || undefined
                      : target.note,
                  recurrenceDays: nextRecurrence,
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.timeBlocks.put(next);
                await enqueueOutboxOp({
                  entityTable: "timeBlocks",
                  entityId: target.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: target.updatedAt,
                  baseSnapshot: toPlainPayload(target),
                  changedFields: [
                    "dateKey",
                    "order",
                    "startTimeHm",
                    "durationMin",
                    "title",
                    "category",
                    "completed",
                    "note",
                    "recurrenceDays",
                  ],
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "timeBlocks",
                  entityId: target.id,
                  previousFields: {
                    dateKey: target.dateKey,
                    order: target.order,
                    startTimeHm: target.startTimeHm,
                    durationMin: target.durationMin,
                    title: target.title,
                    category: target.category,
                    completed: target.completed,
                    note: target.note,
                    recurrenceDays: target.recurrenceDays,
                  },
                });
                touchedTables.add("timeBlocks");
                committedCount += 1;
                break;
              }

              case "delete_time_block": {
                const target = await db.timeBlocks.get(action.blockId);
                if (!target || target.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const outboxRes = await enqueueOutboxOp({
                  entityTable: "timeBlocks",
                  entityId: target.id,
                  operation: "DELETE",
                  payload: { id: target.id, deletedAt: now, updatedAt: now },
                  baseUpdatedAt: target.updatedAt,
                  baseSnapshot: toPlainPayload(target),
                  changedFields: ["deletedAt"],
                  clientTimestamp: now,
                });
                const softDeleted: TimeBlockRecord = {
                  ...target,
                  deletedAt: now,
                  updatedAt: now,
                  syncStatus:
                    outboxRes.action === "annihilated" ? "synced" : "pending",
                };
                await db.timeBlocks.put(softDeleted);
                undoPatches.push({
                  kind: "field_patch",
                  table: "timeBlocks",
                  entityId: target.id,
                  previousFields: { deletedAt: null },
                });
                touchedTables.add("timeBlocks");
                committedCount += 1;
                break;
              }

              case "reschedule_schedule_item": {
                if (action.itemKind === "time_block") {
                  const target = await db.timeBlocks.get(action.itemId);
                  if (!target || target.deletedAt !== null) {
                    skippedCount += 1;
                    break;
                  }

                  let nextOrder = target.order;
                  if (action.toDateKey !== target.dateKey) {
                    const targetDay = await db.timeBlocks
                      .where("[dateKey+order]")
                      .between(
                        [action.toDateKey, Dexie.minKey],
                        [action.toDateKey, Dexie.maxKey],
                      )
                      .filter((b) => b.deletedAt === null && b.id !== target.id)
                      .toArray();
                    nextOrder =
                      targetDay.reduce((acc, b) => Math.max(acc, b.order), -1) +
                      1;
                  }

                  const next: TimeBlockRecord = {
                    ...target,
                    dateKey: action.toDateKey,
                    startTimeHm: action.toStartTimeHm,
                    order: nextOrder,
                    updatedAt: now,
                    syncStatus: "pending",
                  };

                  await db.timeBlocks.put(next);
                  await enqueueOutboxOp({
                    entityTable: "timeBlocks",
                    entityId: target.id,
                    operation: "UPDATE",
                    payload: toPlainPayload(next),
                    baseUpdatedAt: target.updatedAt,
                    baseSnapshot: toPlainPayload(target),
                    changedFields: ["dateKey", "startTimeHm", "order"],
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "field_patch",
                    table: "timeBlocks",
                    entityId: target.id,
                    previousFields: {
                      dateKey: target.dateKey,
                      startTimeHm: target.startTimeHm,
                      order: target.order,
                    },
                  });
                  touchedTables.add("timeBlocks");
                  committedCount += 1;
                } else {
                  const session = await db.tutoringSessions.get(action.itemId);
                  if (
                    !session ||
                    session.deletedAt !== null ||
                    session.status === "completed"
                  ) {
                    skippedCount += 1;
                    break;
                  }

                  const makeupLabel = `${action.toStartTimeHm} ${formatDateKeyWithWeekdayVN(action.toDateKey)}`;
                  const next: TutoringSessionRecord = {
                    ...session,
                    rescheduledFromDateKey:
                      session.rescheduledFromDateKey ?? session.dateKey,
                    dateKey: action.toDateKey,
                    startTimeHm: action.toStartTimeHm,
                    status: "makeup_pending",
                    makeupDateTimeLabel: makeupLabel,
                    updatedAt: now,
                    syncStatus: "pending",
                  };

                  await db.tutoringSessions.put(next);
                  await enqueueOutboxOp({
                    entityTable: "tutoringSessions",
                    entityId: session.id,
                    operation: "UPDATE",
                    payload: toPlainPayload(next),
                    baseUpdatedAt: session.updatedAt,
                    baseSnapshot: toPlainPayload(session),
                    changedFields: [
                      "rescheduledFromDateKey",
                      "dateKey",
                      "startTimeHm",
                      "status",
                      "makeupDateTimeLabel",
                    ],
                    parentRef: {
                      table: "tutoringClasses",
                      id: session.classId,
                    },
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "field_patch",
                    table: "tutoringSessions",
                    entityId: session.id,
                    previousFields: {
                      dateKey: session.dateKey,
                      startTimeHm: session.startTimeHm,
                      status: session.status,
                      makeupDateTimeLabel: session.makeupDateTimeLabel,
                      rescheduledFromDateKey: session.rescheduledFromDateKey,
                    },
                  });
                  touchedTables.add("tutoringSessions");
                  committedCount += 1;
                }
                break;
              }

              /* ==============================================================
               * B. Học vụ (Courses, Attendance, Deadlines, GPA)
               * ============================================================ */
              case "upsert_academic_course": {
                const existing = action.courseId
                  ? await db.courses.get(action.courseId)
                  : undefined;

                if (existing && existing.deletedAt === null) {
                  const next: CourseScheduleRecord = {
                    ...existing,
                    code: action.code.trim().toUpperCase() || existing.code,
                    name: action.name.trim() || existing.name,
                    dayOfWeek: action.dayOfWeek,
                    startTimeHm: action.startTimeHm,
                    endTimeHm: action.endTimeHm,
                    periodLabel: action.periodLabel.trim(),
                    room: action.room.trim(),
                    lecturer: action.lecturer.trim(),
                    bringNote: action.bringNote.trim(),
                    credits: Math.max(
                      1,
                      Math.min(20, Math.round(action.credits)),
                    ),
                    maxAllowedAbsences: Math.max(
                      1,
                      Math.min(50, Math.round(action.maxAllowedAbsences)),
                    ),
                    updatedAt: now,
                    syncStatus: "pending",
                  };

                  await db.courses.put(next);
                  await enqueueOutboxOp({
                    entityTable: "courses",
                    entityId: existing.id,
                    operation: "UPDATE",
                    payload: toPlainPayload(next),
                    baseUpdatedAt: existing.updatedAt,
                    baseSnapshot: toPlainPayload(existing),
                    changedFields: [
                      "code",
                      "name",
                      "dayOfWeek",
                      "startTimeHm",
                      "endTimeHm",
                      "periodLabel",
                      "room",
                      "lecturer",
                      "bringNote",
                      "credits",
                      "maxAllowedAbsences",
                    ],
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "field_patch",
                    table: "courses",
                    entityId: existing.id,
                    previousFields: {
                      code: existing.code,
                      name: existing.name,
                      dayOfWeek: existing.dayOfWeek,
                      startTimeHm: existing.startTimeHm,
                      endTimeHm: existing.endTimeHm,
                      periodLabel: existing.periodLabel,
                      room: existing.room,
                      lecturer: existing.lecturer,
                      bringNote: existing.bringNote,
                      credits: existing.credits,
                      maxAllowedAbsences: existing.maxAllowedAbsences,
                    },
                  });

                  // Keep linked GradeSimPreset in sync
                  if (
                    next.name !== existing.name ||
                    next.credits !== existing.credits
                  ) {
                    const linkedPreset =
                      (await db.gradeSimPresets.get(existing.id)) ??
                      (await db.gradeSimPresets
                        .where("courseId")
                        .equals(existing.id)
                        .filter((p) => p.deletedAt === null)
                        .first());
                    if (linkedPreset && linkedPreset.deletedAt === null) {
                      const nextPreset: GradeSimPresetRecord = {
                        ...linkedPreset,
                        courseName: next.name,
                        credits: next.credits,
                        updatedAt: now,
                        syncStatus: "pending",
                      };
                      await db.gradeSimPresets.put(nextPreset);
                      await enqueueOutboxOp({
                        entityTable: "gradeSimPresets",
                        entityId: linkedPreset.id,
                        operation: "UPDATE",
                        payload: toPlainPayload(nextPreset),
                        baseUpdatedAt: linkedPreset.updatedAt,
                        baseSnapshot: toPlainPayload(linkedPreset),
                        changedFields: ["courseName", "credits"],
                        parentRef: { table: "courses", id: existing.id },
                        clientTimestamp: now,
                      });
                      undoPatches.push({
                        kind: "field_patch",
                        table: "gradeSimPresets",
                        entityId: linkedPreset.id,
                        previousFields: {
                          courseName: linkedPreset.courseName,
                          credits: linkedPreset.credits,
                        },
                      });
                      touchedTables.add("gradeSimPresets");
                    }
                  }

                  touchedTables.add("courses");
                  committedCount += 1;
                } else {
                  const courseId = createSafeId("crs");
                  const safeCredits = Math.max(
                    1,
                    Math.min(20, Math.round(action.credits)),
                  );
                  const record: CourseScheduleRecord = {
                    id: courseId,
                    code: action.code.trim().toUpperCase(),
                    name: action.name.trim(),
                    dayOfWeek: action.dayOfWeek,
                    startTimeHm: action.startTimeHm,
                    endTimeHm: action.endTimeHm,
                    periodLabel: action.periodLabel.trim(),
                    room: action.room.trim(),
                    lecturer: action.lecturer.trim(),
                    bringNote: action.bringNote.trim(),
                    credits: safeCredits,
                    syllabusNote: "",
                    attendedCount: 0,
                    lastCheckInDateKey: null,
                    absentCount: 0,
                    maxAllowedAbsences: Math.max(
                      1,
                      Math.min(50, Math.round(action.maxAllowedAbsences)),
                    ),
                    updatedAt: now,
                    syncStatus: "pending",
                    deletedAt: null,
                    hasEverSynced: false,
                  };

                  await db.courses.put(record);
                  await enqueueOutboxOp({
                    entityTable: "courses",
                    entityId: courseId,
                    operation: "CREATE",
                    payload: toPlainPayload(record),
                    baseUpdatedAt: null,
                    baseSnapshot: null,
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "create_inverse",
                    table: "courses",
                    entityId: courseId,
                  });

                  // Auto-create linked GradeSimPreset for new course
                  const presetRecord: GradeSimPresetRecord = {
                    id: courseId,
                    courseId,
                    courseName: record.name,
                    credits: safeCredits,
                    weightAttendance: 20,
                    weightMidterm: 30,
                    weightFinal: 50,
                    scoreAttendance: 8.5,
                    scoreMidterm: 7.5,
                    scoreFinalMock: 8.0,
                    updatedAt: now,
                    syncStatus: "pending",
                    deletedAt: null,
                    hasEverSynced: false,
                  };
                  await db.gradeSimPresets.put(presetRecord);
                  await enqueueOutboxOp({
                    entityTable: "gradeSimPresets",
                    entityId: presetRecord.id,
                    operation: "CREATE",
                    payload: toPlainPayload(presetRecord),
                    baseUpdatedAt: null,
                    baseSnapshot: null,
                    parentRef: { table: "courses", id: courseId },
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "create_inverse",
                    table: "gradeSimPresets",
                    entityId: presetRecord.id,
                  });

                  touchedTables.add("courses");
                  touchedTables.add("gradeSimPresets");
                  committedCount += 1;
                }
                break;
              }

              case "delete_academic_course": {
                const target = await db.courses.get(action.courseId);
                if (!target || target.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const outboxRes = await enqueueOutboxOp({
                  entityTable: "courses",
                  entityId: target.id,
                  operation: "DELETE",
                  payload: { id: target.id, deletedAt: now, updatedAt: now },
                  baseUpdatedAt: target.updatedAt,
                  baseSnapshot: toPlainPayload(target),
                  changedFields: ["deletedAt"],
                  clientTimestamp: now,
                });
                const next: CourseScheduleRecord = {
                  ...target,
                  deletedAt: now,
                  updatedAt: now,
                  syncStatus:
                    outboxRes.action === "annihilated" ? "synced" : "pending",
                };
                await db.courses.put(next);
                undoPatches.push({
                  kind: "field_patch",
                  table: "courses",
                  entityId: target.id,
                  previousFields: {
                    deletedAt: target.deletedAt,
                  },
                });
                touchedTables.add("courses");
                committedCount += 1;
                break;
              }

              case "record_course_attendance": {
                const course = await db.courses.get(action.courseId);
                if (!course || course.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const checkDateKey = action.dateKey ?? todayDateKey;
                const isAbsent = action.status === "absent";
                const updated: CourseScheduleRecord = {
                  ...course,
                  attendedCount: isAbsent
                    ? course.attendedCount
                    : course.attendedCount + 1,
                  absentCount: isAbsent
                    ? course.absentCount + 1
                    : course.absentCount,
                  lastCheckInDateKey: checkDateKey,
                  updatedAt: now,
                  syncStatus: "pending",
                };
                await db.courses.put(updated);
                await enqueueOutboxOp({
                  entityTable: "courses",
                  entityId: course.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(updated),
                  baseUpdatedAt: course.updatedAt,
                  baseSnapshot: toPlainPayload(course),
                  changedFields: [
                    isAbsent ? "absentCount" : "attendedCount",
                    "lastCheckInDateKey",
                  ],
                  numericDeltas: isAbsent
                    ? { absentCount: 1 }
                    : { attendedCount: 1 },
                  clientTimestamp: now,
                });
                undoPatches.push(
                  {
                    kind: "numeric_delta",
                    table: "courses",
                    entityId: course.id,
                    deltas: isAbsent
                      ? { absentCount: 1 }
                      : { attendedCount: 1 },
                    minZeroFields: [isAbsent ? "absentCount" : "attendedCount"],
                  },
                  {
                    kind: "field_patch",
                    table: "courses",
                    entityId: course.id,
                    previousFields: {
                      lastCheckInDateKey: course.lastCheckInDateKey,
                    },
                  },
                );
                touchedTables.add("courses");
                committedCount += 1;
                break;
              }

              case "create_academic_deadline": {
                const course = await db.courses.get(action.courseId);
                if (!course || course.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const deadlineId = createSafeId("dl");
                const record: AcademicDeadlineRecord = {
                  id: deadlineId,
                  kind: action.kind,
                  courseId: course.id,
                  courseName: course.name,
                  title: action.title.trim(),
                  dueDate: action.dueDateIso,
                  priority:
                    action.priority ??
                    (action.kind === "exam" ? "high" : "medium"),
                  status: "pending",
                  subtasks: action.subtasks
                    .slice(0, 8)
                    .map((st) => ({
                      id: createSafeId("st"),
                      title: st.trim(),
                      done: false,
                    }))
                    .filter((st) => st.title.length > 0),
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                  hasEverSynced: false,
                };

                await db.deadlines.put(record);
                await enqueueOutboxOp({
                  entityTable: "deadlines",
                  entityId: deadlineId,
                  operation: "CREATE",
                  payload: toPlainPayload(record),
                  baseUpdatedAt: null,
                  baseSnapshot: null,
                  parentRef: { table: "courses", id: course.id },
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "create_inverse",
                  table: "deadlines",
                  entityId: deadlineId,
                });
                touchedTables.add("deadlines");
                committedCount += 1;
                break;
              }

              case "update_academic_deadline": {
                const target = await db.deadlines.get(action.deadlineId);
                if (!target || target.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                let nextCourseId = target.courseId;
                let nextCourseName = target.courseName;
                if (action.courseId && action.courseId !== target.courseId) {
                  const crs = await db.courses.get(action.courseId);
                  if (crs && crs.deletedAt === null) {
                    nextCourseId = crs.id;
                    nextCourseName = crs.name;
                  }
                }
                const nextSubtasks =
                  action.subtasks !== undefined
                    ? action.subtasks.map((st, idx) => ({
                        id: target.subtasks[idx]?.id ?? createSafeId("st"),
                        title: st.title.trim(),
                        done: Boolean(st.done),
                      }))
                    : action.status === "completed"
                      ? target.subtasks.map((st) => ({ ...st, done: true }))
                      : target.subtasks;

                const next: AcademicDeadlineRecord = {
                  ...target,
                  courseId: nextCourseId,
                  courseName: nextCourseName,
                  kind: action.kind ?? target.kind,
                  title:
                    action.title !== undefined && action.title.trim()
                      ? action.title.trim()
                      : target.title,
                  dueDate: action.dueDateIso ?? target.dueDate,
                  priority: action.priority ?? target.priority,
                  status: action.status ?? target.status,
                  subtasks: nextSubtasks,
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.deadlines.put(next);
                await enqueueOutboxOp({
                  entityTable: "deadlines",
                  entityId: target.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: target.updatedAt,
                  baseSnapshot: toPlainPayload(target),
                  changedFields: [
                    "courseId",
                    "courseName",
                    "kind",
                    "title",
                    "dueDate",
                    "priority",
                    "status",
                    "subtasks",
                  ],
                  parentRef: { table: "courses", id: next.courseId },
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "deadlines",
                  entityId: target.id,
                  previousFields: {
                    courseId: target.courseId,
                    courseName: target.courseName,
                    kind: target.kind,
                    title: target.title,
                    dueDate: target.dueDate,
                    priority: target.priority,
                    status: target.status,
                    subtasks: target.subtasks,
                  },
                });
                touchedTables.add("deadlines");
                committedCount += 1;
                break;
              }

              case "delete_academic_deadline": {
                const target = await db.deadlines.get(action.deadlineId);
                if (!target || target.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const outboxRes = await enqueueOutboxOp({
                  entityTable: "deadlines",
                  entityId: target.id,
                  operation: "DELETE",
                  payload: { id: target.id, deletedAt: now, updatedAt: now },
                  baseUpdatedAt: target.updatedAt,
                  baseSnapshot: toPlainPayload(target),
                  changedFields: ["deletedAt"],
                  clientTimestamp: now,
                });
                const softDeleted: AcademicDeadlineRecord = {
                  ...target,
                  deletedAt: now,
                  updatedAt: now,
                  syncStatus:
                    outboxRes.action === "annihilated" ? "synced" : "pending",
                };
                await db.deadlines.put(softDeleted);
                const mediaCascade = await cascadeSoftDeleteChildMediaInTx(
                  "deadlines",
                  target.id,
                  now,
                  { enqueueReadyDelete: outboxRes.action === "annihilated" },
                );
                undoPatches.push(...mediaCascade.undoPatches, {
                  kind: "field_patch",
                  table: "deadlines",
                  entityId: target.id,
                  previousFields: { deletedAt: null },
                });
                touchedTables.add("deadlines");
                committedCount += 1;
                break;
              }

              case "upsert_grade_preset": {
                const lookupKey = action.presetId ?? action.courseId;
                const existing = lookupKey
                  ? (await db.gradeSimPresets.get(lookupKey)) ??
                    (await db.gradeSimPresets
                      .where("courseId")
                      .equals(lookupKey)
                      .filter((p) => p.deletedAt === null)
                      .first())
                  : undefined;

                const clampScore = (v: number) =>
                  Math.max(0, Math.min(10, Math.round(v * 10) / 10));

                if (existing && existing.deletedAt === null) {
                  let wCc = Math.max(
                    0,
                    Math.min(
                      80,
                      Math.round(
                        action.weightAttendance ?? existing.weightAttendance,
                      ),
                    ),
                  );
                  let wGk = Math.max(
                    0,
                    Math.min(
                      80,
                      Math.round(
                        action.weightMidterm ?? existing.weightMidterm,
                      ),
                    ),
                  );
                  if (wCc + wGk > 90) {
                    if (action.weightAttendance !== undefined) {
                      wGk = Math.max(0, 90 - wCc);
                    } else {
                      wCc = Math.max(0, 90 - wGk);
                    }
                  }
                  const wCk = Math.max(10, 100 - wCc - wGk);

                  const next: GradeSimPresetRecord = {
                    ...existing,
                    courseName:
                      action.courseName.trim() || existing.courseName,
                    credits:
                      action.credits !== undefined
                        ? Math.max(1, Math.min(20, Math.round(action.credits)))
                        : existing.credits,
                    weightAttendance: wCc,
                    weightMidterm: wGk,
                    weightFinal: wCk,
                    scoreAttendance: clampScore(
                      action.scoreAttendance ?? existing.scoreAttendance,
                    ),
                    scoreMidterm: clampScore(
                      action.scoreMidterm ?? existing.scoreMidterm,
                    ),
                    scoreFinalMock: clampScore(
                      action.scoreFinalMock ?? existing.scoreFinalMock,
                    ),
                    updatedAt: now,
                    syncStatus: "pending",
                  };

                  await db.gradeSimPresets.put(next);
                  await enqueueOutboxOp({
                    entityTable: "gradeSimPresets",
                    entityId: existing.id,
                    operation: "UPDATE",
                    payload: toPlainPayload(next),
                    baseUpdatedAt: existing.updatedAt,
                    baseSnapshot: toPlainPayload(existing),
                    changedFields: [
                      "courseName",
                      "credits",
                      "weightAttendance",
                      "weightMidterm",
                      "weightFinal",
                      "scoreAttendance",
                      "scoreMidterm",
                      "scoreFinalMock",
                    ],
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "field_patch",
                    table: "gradeSimPresets",
                    entityId: existing.id,
                    previousFields: {
                      courseName: existing.courseName,
                      credits: existing.credits,
                      weightAttendance: existing.weightAttendance,
                      weightMidterm: existing.weightMidterm,
                      weightFinal: existing.weightFinal,
                      scoreAttendance: existing.scoreAttendance,
                      scoreMidterm: existing.scoreMidterm,
                      scoreFinalMock: existing.scoreFinalMock,
                    },
                  });
                  touchedTables.add("gradeSimPresets");
                  committedCount += 1;
                } else {
                  const id = action.courseId?.trim() || createSafeId("gpa");
                  const wCc = Math.max(
                    0,
                    Math.min(80, Math.round(action.weightAttendance ?? 20)),
                  );
                  const wGk = Math.max(
                    0,
                    Math.min(
                      Math.max(0, 90 - wCc),
                      Math.round(action.weightMidterm ?? 30),
                    ),
                  );
                  const wCk = Math.max(10, 100 - wCc - wGk);
                  const record: GradeSimPresetRecord = {
                    id,
                    courseId: id,
                    courseName: action.courseName.trim(),
                    credits: Math.max(
                      1,
                      Math.min(20, Math.round(action.credits ?? 3)),
                    ),
                    weightAttendance: wCc,
                    weightMidterm: wGk,
                    weightFinal: wCk,
                    scoreAttendance: clampScore(action.scoreAttendance ?? 8.5),
                    scoreMidterm: clampScore(action.scoreMidterm ?? 7.5),
                    scoreFinalMock: clampScore(action.scoreFinalMock ?? 8.0),
                    updatedAt: now,
                    syncStatus: "pending",
                    deletedAt: null,
                    hasEverSynced: false,
                  };
                  await db.gradeSimPresets.put(record);
                  await enqueueOutboxOp({
                    entityTable: "gradeSimPresets",
                    entityId: record.id,
                    operation: "CREATE",
                    payload: toPlainPayload(record),
                    baseUpdatedAt: null,
                    baseSnapshot: null,
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "create_inverse",
                    table: "gradeSimPresets",
                    entityId: record.id,
                  });
                  touchedTables.add("gradeSimPresets");
                  committedCount += 1;
                }
                break;
              }

              case "delete_grade_preset": {
                const target =
                  (await db.gradeSimPresets.get(action.presetId)) ??
                  (await db.gradeSimPresets
                    .where("courseId")
                    .equals(action.presetId)
                    .filter((p) => p.deletedAt === null)
                    .first());
                if (!target || target.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const outboxRes = await enqueueOutboxOp({
                  entityTable: "gradeSimPresets",
                  entityId: target.id,
                  operation: "DELETE",
                  payload: { id: target.id, deletedAt: now, updatedAt: now },
                  baseUpdatedAt: target.updatedAt,
                  baseSnapshot: toPlainPayload(target),
                  changedFields: ["deletedAt"],
                  clientTimestamp: now,
                });
                const softDeleted: GradeSimPresetRecord = {
                  ...target,
                  deletedAt: now,
                  updatedAt: now,
                  syncStatus:
                    outboxRes.action === "annihilated" ? "synced" : "pending",
                };
                await db.gradeSimPresets.put(softDeleted);
                undoPatches.push({
                  kind: "field_patch",
                  table: "gradeSimPresets",
                  entityId: target.id,
                  previousFields: { deletedAt: null },
                });
                touchedTables.add("gradeSimPresets");
                committedCount += 1;
                break;
              }

              /* ==============================================================
               * C. Dạy thêm (Tutoring Classes, Sessions, Tuition, Lesson Logs)
               * ============================================================ */
              case "create_tutoring_class": {
                const classId = createSafeId("cls");
                const rawSlots =
                  action.recurringSlots && action.recurringSlots.length > 0
                    ? action.recurringSlots
                    : action.dayOfWeek && action.startTimeHm
                      ? [
                          {
                            dayOfWeek: action.dayOfWeek,
                            startTimeHm: action.startTimeHm,
                            durationMin: Math.max(
                              30,
                              Math.min(240, Math.round(action.durationMin)),
                            ),
                            mode: action.mode,
                          },
                        ]
                      : [];
                const recurringSlots = normalizeRecurringSlots(rawSlots);

                const record: TutoringClassRecord = {
                  id: classId,
                  studentName: action.studentName.trim(),
                  subject: action.subject.trim(),
                  phone: action.phone?.trim() ?? "",
                  feePerSession: Math.max(0, Math.round(action.feePerSession)),
                  cycleLength: Math.max(
                    1,
                    Math.min(60, Math.round(action.cycleLength)),
                  ),
                  taughtInCycle: 0,
                  unpaidAmount: 0,
                  collectedByMonth: {},
                  cycleEpoch: 0,
                  paymentHistory: [],
                  lessonLogs: [],
                  understanding: 4,
                  nextHomework: action.nextHomework?.trim() ?? "",
                  recurringSlots,
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                  hasEverSynced: false,
                };

                await db.tutoringClasses.put(record);
                await enqueueOutboxOp({
                  entityTable: "tutoringClasses",
                  entityId: classId,
                  operation: "CREATE",
                  payload: toPlainPayload(record),
                  baseUpdatedAt: null,
                  baseSnapshot: null,
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "create_inverse",
                  table: "tutoringClasses",
                  entityId: classId,
                });
                touchedTables.add("tutoringClasses");

                // Materialize remaining sessions in current week when recurringSlots provided
                if (recurringSlots.length > 0) {
                  const { weekDateKeys, mondayKey } =
                    getWeekBoundsVN(todayDateKey);
                  for (const dateKey of weekDateKeys) {
                    if (dateKey < todayDateKey) continue;
                    const dow = getDayOfWeekFromDateKey(dateKey);
                    for (const slot of recurringSlots) {
                      if (slot.dayOfWeek !== dow) continue;
                      const sesId = createSafeId("ses");
                      const ses: TutoringSessionRecord = {
                        id: sesId,
                        classId,
                        dateKey,
                        startTimeHm: slot.startTimeHm,
                        durationMin: slot.durationMin,
                        mode: slot.mode,
                        status: "scheduled",
                        makeupDateTimeLabel: null,
                        rescheduledFromDateKey: null,
                        topic: `Buổi học ${record.subject}`,
                        sessionNote: "",
                        updatedAt: now,
                        syncStatus: "pending",
                        deletedAt: null,
                        hasEverSynced: false,
                      };
                      await db.tutoringSessions.put(ses);
                      await enqueueOutboxOp({
                        entityTable: "tutoringSessions",
                        entityId: sesId,
                        operation: "CREATE",
                        payload: toPlainPayload(ses),
                        baseUpdatedAt: null,
                        baseSnapshot: null,
                        parentRef: { table: "tutoringClasses", id: classId },
                        clientTimestamp: now,
                      });
                      undoPatches.push({
                        kind: "create_inverse",
                        table: "tutoringSessions",
                        entityId: sesId,
                      });
                      touchedTables.add("tutoringSessions");
                    }
                  }
                  const metaRow = await db.appMeta.get(
                    APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK,
                  );
                  const weekMap = readMaterializedWeekMap(metaRow?.value);
                  weekMap[classId] = mondayKey;
                  await db.appMeta.put({
                    key: APP_META_KEYS.TUTORING_LAST_MATERIALIZED_WEEK,
                    value: weekMap,
                  });
                }

                committedCount += 1;
                break;
              }

              case "update_tutoring_class": {
                const cls = await db.tutoringClasses.get(action.classId);
                if (!cls || cls.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const nextRecurringSlots =
                  action.recurringSlots !== undefined
                    ? normalizeRecurringSlots(action.recurringSlots)
                    : cls.recurringSlots;

                const next: TutoringClassRecord = {
                  ...cls,
                  studentName:
                    action.studentName !== undefined &&
                    action.studentName.trim()
                      ? action.studentName.trim()
                      : cls.studentName,
                  subject:
                    action.subject !== undefined && action.subject.trim()
                      ? action.subject.trim()
                      : cls.subject,
                  phone:
                    action.phone !== undefined
                      ? action.phone.trim()
                      : cls.phone,
                  feePerSession:
                    action.feePerSession !== undefined
                      ? Math.max(0, Math.round(action.feePerSession))
                      : cls.feePerSession,
                  cycleLength:
                    action.cycleLength !== undefined
                      ? Math.max(
                          1,
                          Math.min(60, Math.round(action.cycleLength)),
                        )
                      : cls.cycleLength,
                  taughtInCycle:
                    action.taughtInCycle !== undefined
                      ? Math.max(0, Math.round(action.taughtInCycle))
                      : cls.taughtInCycle,
                  unpaidAmount:
                    action.unpaidAmount !== undefined
                      ? Math.max(0, Math.round(action.unpaidAmount))
                      : cls.unpaidAmount,
                  nextHomework:
                    action.nextHomework !== undefined
                      ? action.nextHomework.trim()
                      : cls.nextHomework,
                  understanding: action.understanding ?? cls.understanding,
                  recurringSlots: nextRecurringSlots,
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.tutoringClasses.put(next);
                await enqueueOutboxOp({
                  entityTable: "tutoringClasses",
                  entityId: cls.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: cls.updatedAt,
                  baseSnapshot: toPlainPayload(cls),
                  changedFields: [
                    "studentName",
                    "subject",
                    "phone",
                    "feePerSession",
                    "cycleLength",
                    "taughtInCycle",
                    "unpaidAmount",
                    "nextHomework",
                    "understanding",
                    "recurringSlots",
                  ],
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringClasses",
                  entityId: cls.id,
                  previousFields: {
                    studentName: cls.studentName,
                    subject: cls.subject,
                    phone: cls.phone,
                    feePerSession: cls.feePerSession,
                    cycleLength: cls.cycleLength,
                    taughtInCycle: cls.taughtInCycle,
                    unpaidAmount: cls.unpaidAmount,
                    nextHomework: cls.nextHomework,
                    understanding: cls.understanding,
                    recurringSlots: cls.recurringSlots,
                  },
                });
                touchedTables.add("tutoringClasses");
                committedCount += 1;
                break;
              }

              case "delete_tutoring_class": {
                const cls = await db.tutoringClasses.get(action.classId);
                if (!cls || cls.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const outboxRes = await enqueueOutboxOp({
                  entityTable: "tutoringClasses",
                  entityId: cls.id,
                  operation: "DELETE",
                  payload: { id: cls.id, deletedAt: now, updatedAt: now },
                  baseUpdatedAt: cls.updatedAt,
                  baseSnapshot: toPlainPayload(cls),
                  changedFields: ["deletedAt"],
                  clientTimestamp: now,
                });
                await db.tutoringClasses.put({
                  ...cls,
                  deletedAt: now,
                  updatedAt: now,
                  syncStatus:
                    outboxRes.action === "annihilated" ? "synced" : "pending",
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringClasses",
                  entityId: cls.id,
                  previousFields: { deletedAt: null },
                });

                const childSessions = await db.tutoringSessions
                  .where("[classId+dateKey]")
                  .between([cls.id, Dexie.minKey], [cls.id, Dexie.maxKey])
                  .filter(
                    (s) => s.deletedAt === null && s.status !== "completed",
                  )
                  .toArray();
                for (const ses of childSessions) {
                  const sOut = await enqueueOutboxOp({
                    entityTable: "tutoringSessions",
                    entityId: ses.id,
                    operation: "DELETE",
                    payload: { id: ses.id, deletedAt: now, updatedAt: now },
                    baseUpdatedAt: ses.updatedAt,
                    baseSnapshot: toPlainPayload(ses),
                    changedFields: ["deletedAt"],
                    parentRef: { table: "tutoringClasses", id: cls.id },
                    clientTimestamp: now,
                  });
                  await db.tutoringSessions.put({
                    ...ses,
                    deletedAt: now,
                    updatedAt: now,
                    syncStatus:
                      sOut.action === "annihilated" ? "synced" : "pending",
                  });
                  undoPatches.push({
                    kind: "field_patch",
                    table: "tutoringSessions",
                    entityId: ses.id,
                    previousFields: { deletedAt: null },
                  });
                  touchedTables.add("tutoringSessions");
                }

                const mediaCascade = await cascadeSoftDeleteChildMediaInTx(
                  "tutoringClasses",
                  cls.id,
                  now,
                  { enqueueReadyDelete: outboxRes.action === "annihilated" },
                );
                undoPatches.push(...mediaCascade.undoPatches);
                touchedTables.add("tutoringClasses");
                committedCount += 1;
                break;
              }

              case "schedule_tutoring_session": {
                const cls = await db.tutoringClasses.get(action.classId);
                if (!cls || cls.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }

                const sessionId = createSafeId("ses");
                const makeupLabel =
                  action.status === "makeup_pending"
                    ? `${action.startTimeHm} ${formatDateKeyWithWeekdayVN(action.dateKey)}`
                    : null;

                const record: TutoringSessionRecord = {
                  id: sessionId,
                  classId: action.classId,
                  dateKey: action.dateKey,
                  startTimeHm: action.startTimeHm,
                  durationMin: Math.max(
                    30,
                    Math.min(240, Math.round(action.durationMin)),
                  ),
                  mode: action.mode,
                  status: action.status,
                  makeupDateTimeLabel: makeupLabel,
                  rescheduledFromDateKey: null,
                  topic:
                    action.topic?.trim() ||
                    (action.status === "makeup_pending"
                      ? `Dạy bù ${cls.subject}`
                      : `Buổi học ${cls.subject}`),
                  sessionNote: action.sessionNote?.trim() ?? "",
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                  hasEverSynced: false,
                };

                await db.tutoringSessions.put(record);
                await enqueueOutboxOp({
                  entityTable: "tutoringSessions",
                  entityId: sessionId,
                  operation: "CREATE",
                  payload: toPlainPayload(record),
                  baseUpdatedAt: null,
                  baseSnapshot: null,
                  parentRef: { table: "tutoringClasses", id: cls.id },
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "create_inverse",
                  table: "tutoringSessions",
                  entityId: sessionId,
                });
                touchedTables.add("tutoringSessions");
                committedCount += 1;
                break;
              }

              case "update_tutoring_session": {
                const session = await db.tutoringSessions.get(action.sessionId);
                if (!session || session.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const next: TutoringSessionRecord = {
                  ...session,
                  classId: action.classId ?? session.classId,
                  dateKey: action.dateKey ?? session.dateKey,
                  startTimeHm: action.startTimeHm ?? session.startTimeHm,
                  durationMin:
                    action.durationMin !== undefined
                      ? Math.max(
                          30,
                          Math.min(240, Math.round(action.durationMin)),
                        )
                      : session.durationMin,
                  mode: action.mode ?? session.mode,
                  status: action.status ?? session.status,
                  topic:
                    action.topic !== undefined && action.topic.trim()
                      ? action.topic.trim()
                      : session.topic,
                  sessionNote:
                    action.sessionNote !== undefined
                      ? action.sessionNote.trim()
                      : session.sessionNote,
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.tutoringSessions.put(next);
                await enqueueOutboxOp({
                  entityTable: "tutoringSessions",
                  entityId: session.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: session.updatedAt,
                  baseSnapshot: toPlainPayload(session),
                  changedFields: [
                    "classId",
                    "dateKey",
                    "startTimeHm",
                    "durationMin",
                    "mode",
                    "status",
                    "topic",
                    "sessionNote",
                  ],
                  parentRef: { table: "tutoringClasses", id: next.classId },
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringSessions",
                  entityId: session.id,
                  previousFields: {
                    classId: session.classId,
                    dateKey: session.dateKey,
                    startTimeHm: session.startTimeHm,
                    durationMin: session.durationMin,
                    mode: session.mode,
                    status: session.status,
                    topic: session.topic,
                    sessionNote: session.sessionNote,
                  },
                });
                touchedTables.add("tutoringSessions");
                committedCount += 1;
                break;
              }

              case "complete_tutoring_session": {
                const session = await db.tutoringSessions.get(action.sessionId);
                if (
                  !session ||
                  session.deletedAt !== null ||
                  session.status === "completed"
                ) {
                  skippedCount += 1;
                  break;
                }
                const cls = await db.tutoringClasses.get(session.classId);
                if (!cls || cls.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const feeDelta = cls.feePerSession;
                const nextSession: TutoringSessionRecord = {
                  ...session,
                  status: "completed",
                  updatedAt: now,
                  syncStatus: "pending",
                };
                const nextClass: TutoringClassRecord = {
                  ...cls,
                  taughtInCycle: cls.taughtInCycle + 1,
                  unpaidAmount: cls.unpaidAmount + feeDelta,
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.tutoringSessions.put(nextSession);
                await db.tutoringClasses.put(nextClass);
                await enqueueOutboxOp({
                  entityTable: "tutoringSessions",
                  entityId: session.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(nextSession),
                  baseUpdatedAt: session.updatedAt,
                  baseSnapshot: toPlainPayload(session),
                  changedFields: ["status"],
                  parentRef: { table: "tutoringClasses", id: cls.id },
                  clientTimestamp: now,
                });
                await enqueueOutboxOp({
                  entityTable: "tutoringClasses",
                  entityId: cls.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(nextClass),
                  baseUpdatedAt: cls.updatedAt,
                  baseSnapshot: toPlainPayload(cls),
                  changedFields: ["taughtInCycle", "unpaidAmount"],
                  numericDeltas: { taughtInCycle: 1, unpaidAmount: feeDelta },
                  clientTimestamp: now,
                });
                undoPatches.push(
                  {
                    kind: "field_patch",
                    table: "tutoringSessions",
                    entityId: session.id,
                    previousFields: { status: session.status },
                  },
                  {
                    kind: "numeric_delta",
                    table: "tutoringClasses",
                    entityId: cls.id,
                    deltas: { taughtInCycle: 1, unpaidAmount: feeDelta },
                    minZeroFields: ["taughtInCycle", "unpaidAmount"],
                  },
                );
                touchedTables.add("tutoringSessions");
                touchedTables.add("tutoringClasses");
                committedCount += 1;
                break;
              }

              case "delete_tutoring_session": {
                const session = await db.tutoringSessions.get(action.sessionId);
                if (!session || session.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const outboxRes = await enqueueOutboxOp({
                  entityTable: "tutoringSessions",
                  entityId: session.id,
                  operation: "DELETE",
                  payload: { id: session.id, deletedAt: now, updatedAt: now },
                  baseUpdatedAt: session.updatedAt,
                  baseSnapshot: toPlainPayload(session),
                  changedFields: ["deletedAt"],
                  parentRef: { table: "tutoringClasses", id: session.classId },
                  clientTimestamp: now,
                });
                await db.tutoringSessions.put({
                  ...session,
                  deletedAt: now,
                  updatedAt: now,
                  syncStatus:
                    outboxRes.action === "annihilated" ? "synced" : "pending",
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringSessions",
                  entityId: session.id,
                  previousFields: { deletedAt: null },
                });
                touchedTables.add("tutoringSessions");
                committedCount += 1;
                break;
              }

              case "collect_tutoring_tuition": {
                const cls = await db.tutoringClasses.get(action.classId);
                if (!cls || cls.deletedAt !== null || cls.unpaidAmount <= 0) {
                  skippedCount += 1;
                  break;
                }
                const targetMonthKey = action.monthKey ?? currentMonthKey;
                const paymentId = createSafeId("pay");
                const paidAmount = cls.unpaidAmount;
                const sessionsCovered =
                  cls.feePerSession > 0
                    ? Math.round(paidAmount / cls.feePerSession)
                    : cls.taughtInCycle;
                const nextCycleEpoch = cls.cycleEpoch + 1;

                const paymentRecord: TuitionPaymentRecord = {
                  id: paymentId,
                  paidAt: now,
                  monthKey: targetMonthKey,
                  amount: paidAmount,
                  sessionsCovered,
                  cycleEpoch: nextCycleEpoch,
                  note: action.note?.trim() || "Gạch nợ học phí qua TA-Bot",
                };

                const prevCollected = cls.collectedByMonth[targetMonthKey] ?? 0;
                const next: TutoringClassRecord = {
                  ...cls,
                  unpaidAmount: 0,
                  taughtInCycle: 0,
                  cycleEpoch: nextCycleEpoch,
                  collectedByMonth: {
                    ...cls.collectedByMonth,
                    [targetMonthKey]: prevCollected + paidAmount,
                  },
                  paymentHistory: [paymentRecord, ...cls.paymentHistory],
                  updatedAt: now,
                  syncStatus: "pending",
                };

                await db.tutoringClasses.put(next);
                await enqueueOutboxOp({
                  entityTable: "tutoringClasses",
                  entityId: cls.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: cls.updatedAt,
                  baseSnapshot: toPlainPayload(cls),
                  changedFields: [
                    "unpaidAmount",
                    "taughtInCycle",
                    "cycleEpoch",
                    "collectedByMonth",
                    "paymentHistory",
                  ],
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringClasses",
                  entityId: cls.id,
                  previousFields: {
                    unpaidAmount: cls.unpaidAmount,
                    taughtInCycle: cls.taughtInCycle,
                    cycleEpoch: cls.cycleEpoch,
                    collectedByMonth: cls.collectedByMonth,
                    paymentHistory: cls.paymentHistory,
                  },
                });
                touchedTables.add("tutoringClasses");
                committedCount += 1;
                break;
              }

              case "save_tutoring_lesson_log": {
                const cls = await db.tutoringClasses.get(action.classId);
                if (!cls || cls.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const trimmedHw = action.homework.trim();
                const entry: LessonLogEntry = {
                  id: createSafeId("log"),
                  dateKey: action.dateKey,
                  topic: action.topic.trim() || "Tổng hợp kiến thức buổi học",
                  understanding: action.understanding,
                  homework: trimmedHw,
                  createdAt: now,
                };
                const next: TutoringClassRecord = {
                  ...cls,
                  understanding: action.understanding,
                  nextHomework: trimmedHw || cls.nextHomework,
                  lessonLogs: [entry, ...cls.lessonLogs],
                  updatedAt: now,
                  syncStatus: "pending",
                };
                await db.tutoringClasses.put(next);
                await enqueueOutboxOp({
                  entityTable: "tutoringClasses",
                  entityId: cls.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: cls.updatedAt,
                  baseSnapshot: toPlainPayload(cls),
                  changedFields:
                    trimmedHw.length > 0
                      ? ["understanding", "nextHomework", "lessonLogs"]
                      : ["understanding", "lessonLogs"],
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringClasses",
                  entityId: cls.id,
                  previousFields: {
                    understanding: cls.understanding,
                    nextHomework: cls.nextHomework,
                    lessonLogs: cls.lessonLogs,
                  },
                });
                touchedTables.add("tutoringClasses");
                committedCount += 1;
                break;
              }

              case "delete_tutoring_lesson_log": {
                const cls = await db.tutoringClasses.get(action.classId);
                if (!cls || cls.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const nextLogs = cls.lessonLogs.filter(
                  (l) => l.id !== action.logId,
                );
                if (nextLogs.length === cls.lessonLogs.length) {
                  skippedCount += 1;
                  break;
                }
                const next: TutoringClassRecord = {
                  ...cls,
                  lessonLogs: nextLogs,
                  updatedAt: now,
                  syncStatus: "pending",
                };
                await db.tutoringClasses.put(next);
                await enqueueOutboxOp({
                  entityTable: "tutoringClasses",
                  entityId: cls.id,
                  operation: "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: cls.updatedAt,
                  baseSnapshot: toPlainPayload(cls),
                  changedFields: ["lessonLogs"],
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "field_patch",
                  table: "tutoringClasses",
                  entityId: cls.id,
                  previousFields: { lessonLogs: cls.lessonLogs },
                });
                touchedTables.add("tutoringClasses");
                committedCount += 1;
                break;
              }

              /* ==============================================================
               * D. Nhịp sống & Sức khỏe (Hydration, Sleep, Workout)
               * ============================================================ */
              case "log_hydration": {
                const dateKey = action.dateKey ?? todayDateKey;
                const meta = DRINK_TYPE_META[action.drinkType];
                const volumeMl = Math.max(
                  30,
                  Math.min(2000, Math.round(action.volumeMl)),
                );
                const effectiveMl = Math.round(volumeMl * meta.hydrationFactor);
                const caffeineMg = Math.round(
                  (volumeMl / 100) * meta.caffeinePer100ml,
                );
                const entry: HydrationLogEntry = {
                  id: createSafeId("hyd"),
                  loggedAt: now,
                  timeHm: getCurrentTimeHmVN(now),
                  drinkType: action.drinkType,
                  volumeMl,
                  hydrationFactor: meta.hydrationFactor,
                  effectiveMl,
                  caffeineMg,
                };
                const existing = await db.dailyVitals.get(dateKey);
                const isNew = !existing;
                const base =
                  existing && existing.deletedAt === null
                    ? {
                        ...createDefaultDailyVitalsRecord(dateKey, now),
                        ...existing,
                      }
                    : createDefaultDailyVitalsRecord(dateKey, now);
                const next: DailyVitalsRecord = {
                  ...base,
                  id: dateKey,
                  dateKey,
                  waterMl: Math.min(10_000, base.waterMl + effectiveMl),
                  caffeineMg: Math.min(
                    2_000,
                    (base.caffeineMg ?? 0) + caffeineMg,
                  ),
                  drinkLogs: [entry, ...(base.drinkLogs ?? [])].slice(0, 60),
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                };
                await db.dailyVitals.put(next);
                await enqueueOutboxOp({
                  entityTable: "dailyVitals",
                  entityId: dateKey,
                  operation: isNew ? "CREATE" : "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: isNew ? null : existing.updatedAt,
                  baseSnapshot: isNew ? null : toPlainPayload(existing),
                  changedFields: isNew
                    ? undefined
                    : ["waterMl", "caffeineMg", "drinkLogs", "deletedAt"],
                  clientTimestamp: now,
                });
                undoPatches.push(
                  isNew
                    ? {
                        kind: "create_inverse",
                        table: "dailyVitals",
                        entityId: dateKey,
                      }
                    : {
                        kind: "field_patch",
                        table: "dailyVitals",
                        entityId: dateKey,
                        previousFields: {
                          waterMl: base.waterMl,
                          caffeineMg: base.caffeineMg ?? 0,
                          drinkLogs: base.drinkLogs ?? [],
                        },
                      },
                );
                touchedTables.add("dailyVitals");
                committedCount += 1;
                break;
              }

              case "log_sleep": {
                const dateKey = action.dateKey ?? todayDateKey;
                const safeHours = Math.max(
                  0.5,
                  Math.min(24, Math.round(action.sleepHours * 10) / 10),
                );
                const existing = await db.dailyVitals.get(dateKey);
                const isNew = !existing;
                const base =
                  existing && existing.deletedAt === null
                    ? {
                        ...createDefaultDailyVitalsRecord(dateKey, now),
                        ...existing,
                      }
                    : createDefaultDailyVitalsRecord(dateKey, now);
                const next: DailyVitalsRecord = {
                  ...base,
                  id: dateKey,
                  dateKey,
                  sleepHours: safeHours,
                  sleepBedtimeHm: action.bedtimeHm ?? base.sleepBedtimeHm,
                  sleepWakeHm: action.wakeHm ?? base.sleepWakeHm,
                  sleepQuality: action.quality ?? base.sleepQuality,
                  sleepFeeling: action.feeling ?? base.sleepFeeling,
                  sleepLateReason:
                    action.lateReason !== undefined
                      ? action.lateReason
                      : base.sleepLateReason,
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                };
                await db.dailyVitals.put(next);
                await enqueueOutboxOp({
                  entityTable: "dailyVitals",
                  entityId: dateKey,
                  operation: isNew ? "CREATE" : "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: isNew ? null : existing.updatedAt,
                  baseSnapshot: isNew ? null : toPlainPayload(existing),
                  changedFields: isNew
                    ? undefined
                    : [
                        "sleepHours",
                        "sleepBedtimeHm",
                        "sleepWakeHm",
                        "sleepQuality",
                        "sleepFeeling",
                        "sleepLateReason",
                        "deletedAt",
                      ],
                  clientTimestamp: now,
                });
                undoPatches.push(
                  isNew
                    ? {
                        kind: "create_inverse",
                        table: "dailyVitals",
                        entityId: dateKey,
                      }
                    : {
                        kind: "field_patch",
                        table: "dailyVitals",
                        entityId: dateKey,
                        previousFields: {
                          sleepHours: base.sleepHours,
                          sleepBedtimeHm: base.sleepBedtimeHm,
                          sleepWakeHm: base.sleepWakeHm,
                          sleepQuality: base.sleepQuality,
                          sleepFeeling: base.sleepFeeling,
                          sleepLateReason: base.sleepLateReason,
                        },
                      },
                );
                touchedTables.add("dailyVitals");
                committedCount += 1;
                break;
              }

              case "log_workout": {
                const dateKey = action.dateKey ?? todayDateKey;
                const entry: WorkoutLogEntry = {
                  id: createSafeId("wk"),
                  loggedAt: now,
                  activityType: action.activityType,
                  durationMin: Math.max(
                    5,
                    Math.min(360, Math.round(action.durationMin)),
                  ),
                  intensity: action.intensity,
                  ...(action.note?.trim()
                    ? { note: action.note.trim().slice(0, 300) }
                    : {}),
                };
                const existing = await db.dailyVitals.get(dateKey);
                const isNew = !existing;
                const base =
                  existing && existing.deletedAt === null
                    ? {
                        ...createDefaultDailyVitalsRecord(dateKey, now),
                        ...existing,
                      }
                    : createDefaultDailyVitalsRecord(dateKey, now);
                const wasDone = base.workoutDone;
                const next: DailyVitalsRecord = {
                  ...base,
                  id: dateKey,
                  dateKey,
                  workoutDone: true,
                  workoutLogs: [entry, ...(base.workoutLogs ?? [])].slice(
                    0,
                    20,
                  ),
                  streakDays: wasDone ? base.streakDays : base.streakDays + 1,
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                };
                await db.dailyVitals.put(next);
                await enqueueOutboxOp({
                  entityTable: "dailyVitals",
                  entityId: dateKey,
                  operation: isNew ? "CREATE" : "UPDATE",
                  payload: toPlainPayload(next),
                  baseUpdatedAt: isNew ? null : existing.updatedAt,
                  baseSnapshot: isNew ? null : toPlainPayload(existing),
                  changedFields: isNew
                    ? undefined
                    : ["workoutDone", "workoutLogs", "streakDays", "deletedAt"],
                  clientTimestamp: now,
                });
                undoPatches.push(
                  isNew
                    ? {
                        kind: "create_inverse",
                        table: "dailyVitals",
                        entityId: dateKey,
                      }
                    : {
                        kind: "field_patch",
                        table: "dailyVitals",
                        entityId: dateKey,
                        previousFields: {
                          workoutDone: base.workoutDone,
                          workoutLogs: base.workoutLogs ?? [],
                          streakDays: base.streakDays,
                        },
                      },
                );
                touchedTables.add("dailyVitals");
                committedCount += 1;
                break;
              }

              case "delete_health_log": {
                const dateKey = action.dateKey ?? todayDateKey;
                const existing = await db.dailyVitals.get(dateKey);
                if (!existing || existing.deletedAt !== null) {
                  skippedCount += 1;
                  break;
                }
                const base = {
                  ...createDefaultDailyVitalsRecord(dateKey, now),
                  ...existing,
                };
                if (action.logKind === "hydration") {
                  const targetLog = (base.drinkLogs ?? []).find(
                    (l) => l.id === action.logId,
                  );
                  if (!targetLog) {
                    skippedCount += 1;
                    break;
                  }
                  const next: DailyVitalsRecord = {
                    ...base,
                    waterMl: Math.max(0, base.waterMl - targetLog.effectiveMl),
                    caffeineMg: Math.max(
                      0,
                      (base.caffeineMg ?? 0) - targetLog.caffeineMg,
                    ),
                    drinkLogs: (base.drinkLogs ?? []).filter(
                      (l) => l.id !== action.logId,
                    ),
                    updatedAt: now,
                    syncStatus: "pending",
                  };
                  await db.dailyVitals.put(next);
                  await enqueueOutboxOp({
                    entityTable: "dailyVitals",
                    entityId: dateKey,
                    operation: "UPDATE",
                    payload: toPlainPayload(next),
                    baseUpdatedAt: existing.updatedAt,
                    baseSnapshot: toPlainPayload(existing),
                    changedFields: ["waterMl", "caffeineMg", "drinkLogs"],
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "field_patch",
                    table: "dailyVitals",
                    entityId: dateKey,
                    previousFields: {
                      waterMl: base.waterMl,
                      caffeineMg: base.caffeineMg ?? 0,
                      drinkLogs: base.drinkLogs ?? [],
                    },
                  });
                } else {
                  const targetLog = (base.workoutLogs ?? []).find(
                    (w) => w.id === action.logId,
                  );
                  if (!targetLog) {
                    skippedCount += 1;
                    break;
                  }
                  const nextLogs = (base.workoutLogs ?? []).filter(
                    (w) => w.id !== action.logId,
                  );
                  const nextDone = nextLogs.length > 0;
                  const next: DailyVitalsRecord = {
                    ...base,
                    workoutLogs: nextLogs,
                    workoutDone: nextDone,
                    streakDays:
                      !nextDone && base.workoutDone
                        ? Math.max(0, base.streakDays - 1)
                        : base.streakDays,
                    updatedAt: now,
                    syncStatus: "pending",
                  };
                  await db.dailyVitals.put(next);
                  await enqueueOutboxOp({
                    entityTable: "dailyVitals",
                    entityId: dateKey,
                    operation: "UPDATE",
                    payload: toPlainPayload(next),
                    baseUpdatedAt: existing.updatedAt,
                    baseSnapshot: toPlainPayload(existing),
                    changedFields: ["workoutDone", "workoutLogs", "streakDays"],
                    clientTimestamp: now,
                  });
                  undoPatches.push({
                    kind: "field_patch",
                    table: "dailyVitals",
                    entityId: dateKey,
                    previousFields: {
                      workoutDone: base.workoutDone,
                      workoutLogs: base.workoutLogs ?? [],
                      streakDays: base.streakDays,
                    },
                  });
                }
                touchedTables.add("dailyVitals");
                committedCount += 1;
                break;
              }

              /* ==============================================================
               * E. Code Lab Snippet
               * ============================================================ */
              case "save_codelab_snippet": {
                const snippetId = createSafeId("sn");
                const record: SnippetBugRecord = {
                  id: snippetId,
                  techTag: action.techTag,
                  title: action.title.trim(),
                  resolution: action.solution.trim(),
                  code: action.code,
                  starred: false,
                  createdAt: now,
                  updatedAt: now,
                  syncStatus: "pending",
                  deletedAt: null,
                  hasEverSynced: false,
                };

                await db.snippets.put(record);
                await enqueueOutboxOp({
                  entityTable: "snippets",
                  entityId: snippetId,
                  operation: "CREATE",
                  payload: toPlainPayload(record),
                  baseUpdatedAt: null,
                  baseSnapshot: null,
                  clientTimestamp: now,
                });
                undoPatches.push({
                  kind: "create_inverse",
                  table: "snippets",
                  entityId: snippetId,
                });
                touchedTables.add("snippets");
                committedCount += 1;
                break;
              }
            }
          }

          const prefix =
            options?.modeLabel === "auto"
              ? "TA-Bot đã tự động thực hiện"
              : "Đã lưu";
          const label =
            committedCount === 1
              ? `${prefix} 1 thao tác`
              : `${prefix} ${committedCount} thao tác`;

          const recordedUndoId =
            undoPatches.length > 0
              ? await recordUndoEntry({
                  label,
                  patches: undoPatches,
                })
              : null;

          return {
            committedCount,
            skippedCount,
            undoId: recordedUndoId,
            affectedTables: [...touchedTables],
          };
        },
      );

      dbCommitted = txOutcome.committedCount;
      dbSkipped = txOutcome.skippedCount;
      undoId = txOutcome.undoId;
      affectedTables = txOutcome.affectedTables;
    }

    // Execute runtime utility actions (Pomodoro, Settings, Navigation)
    let runtimeCommitted = 0;
    for (const action of runtimeActions) {
      if (action.type === "control_pomodoro") {
        const pomo = usePomodoroStore.getState();
        switch (action.command) {
          case "start":
            pomo.startSession(action.durationMin ?? 25, action.focusLabel);
            break;
          case "pause":
            pomo.pauseSession();
            break;
          case "resume":
            pomo.resumeSession();
            break;
          case "reset":
            pomo.resetSession();
            break;
          case "add_minutes":
            pomo.addMinutes(action.durationMin ?? 5);
            break;
          case "complete_early":
            await pomo.completeSessionEarly();
            break;
        }
        runtimeCommitted += 1;
      } else if (action.type === "update_app_settings") {
        const dev = useDeviceSettingsStore.getState();
        if (
          action.displayName !== undefined ||
          action.waterGoalMl !== undefined ||
          action.sleepGoalHours !== undefined ||
          action.workoutGoalDays !== undefined ||
          action.weightKg !== undefined
        ) {
          dev.updateHealthGoals({
            displayName: action.displayName,
            waterGoalMl: action.waterGoalMl,
            sleepGoalHours: action.sleepGoalHours,
            workoutGoalDays: action.workoutGoalDays,
            weightKg: action.weightKg,
          });
        }
        if (action.privacyMode !== undefined) {
          dev.setPrivacyMode(action.privacyMode);
        }
        if (action.hapticsEnabled !== undefined) {
          dev.setHapticsEnabled(action.hapticsEnabled);
        }
        if (action.gpuSaverMode !== undefined) {
          dev.setGpuSaverMode(action.gpuSaverMode);
        }
        if (action.theme !== undefined) {
          options?.runtimeHooks?.onSetTheme?.(action.theme);
        }
        runtimeCommitted += 1;
      } else if (action.type === "navigate_app") {
        const ui = useUIShellStore.getState();
        if (action.dateKey) {
          ui.setSelectedRoutineDateKey(action.dateKey);
        }
        if (action.subTab) {
          ui.setSubTab(action.tab, action.subTab);
        }
        options?.runtimeHooks?.onNavigateTab?.(action.tab, {
          subTab: action.subTab,
          dateKey: action.dateKey,
        });
        runtimeCommitted += 1;
      }
    }

    const totalCommitted = dbCommitted + runtimeCommitted;

    if (dbCommitted > 0) {
      foregroundSyncEngine.scheduleFlush();
      const seenDomains = new Set<string>();
      await Promise.all(
        affectedTables.map((table) => {
          const domainKey = tableToDomainQueryKey(table);
          const serialized = domainKey.join(":");
          if (seenDomains.has(serialized)) return Promise.resolve();
          seenDomains.add(serialized);
          return tanageQueryClient.invalidateQueries({ queryKey: domainKey });
        }),
      );
    }

    const prefix =
      options?.modeLabel === "auto"
        ? "TA-Bot đã tự động thực hiện"
        : "Đã thực hiện";
    const summaryLabel =
      totalCommitted === 1
        ? `${prefix} 1 thao tác`
        : `${prefix} ${totalCommitted} thao tác`;

    return {
      committedCount: totalCommitted,
      skippedCount: dbSkipped,
      undoId,
      affectedTables,
      summaryLabel,
    };
  } catch (error) {
    if (isQuotaExceededError(error)) {
      storageGuard.reportQuotaError(error);
    }
    throw error;
  }
}

/* ============================================================================
 * Pure Headless Batch Save & Undo Coordinator (Testable without DOM/IndexedDB)
 * ========================================================================== */

export interface ChatProposalCommitControllerDeps {
  readonly commitBatch: (
    actions: readonly ChatProposedAction[],
  ) => Promise<BatchCommitResult>;
  readonly executeUndo: (undoId: string) => Promise<{
    readonly ok: boolean;
    readonly message: string;
  }>;
  readonly showUndoToast: (
    message: string,
    undoId: string | null,
    onUndo: (id: string) => void,
  ) => void;
}

export async function runOneTapBatchSaveWithUndo(
  selectedActions: readonly ChatProposedAction[],
  deps: ChatProposalCommitControllerDeps,
): Promise<BatchCommitResult> {
  const result = await deps.commitBatch(selectedActions);
  if (result.committedCount > 0) {
    deps.showUndoToast(result.summaryLabel, result.undoId, (id) => {
      void deps.executeUndo(id);
    });
  }
  return result;
}
