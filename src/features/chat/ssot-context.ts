import {
  CHAT_SNIPPET_TECH_TAGS,
  CHAT_TIME_BLOCK_CATEGORIES,
} from "../../../shared/contracts";
import type {
  ChatSsotContext,
  PillarTabId,
  PomodoroStatus,
} from "../../../shared/contracts";
import type {
  AcademicDeadlineRecord,
  CourseScheduleRecord,
  DailyVitalsRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
} from "@/db/tanage-db";
import {
  addDaysToDateKey,
  formatMinutesToHm,
  getDayOfWeekFromDateKey,
  getMonthKeyFromDateKey,
  getTodayDateKeyVN,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { buildProjectedTutoringSessionsForDates } from "@/lib/tutoring-schedule";
import { academicsRepo } from "@/repositories/academics-repo";
import { codelabRepo } from "@/repositories/codelab-repo";
import { routineRepo } from "@/repositories/routine-repo";
import { tutoringRepo } from "@/repositories/tutoring-repo";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { usePomodoroStore } from "@/stores/pomodoro-store";
import { THEME_STORAGE_KEY } from "@/pwa/theme";

/* ============================================================================
 * Tanage TA-Bot — Live SSOT Context Builder & 14-Day Free Slot / Conflict Engine
 * ========================================================================== */

export interface LiveChatDataSnapshot {
  readonly todayDateKey: string;
  readonly currentMonthKey: string;
  readonly nowDate: Date;
  readonly timeBlocks: readonly TimeBlockRecord[];
  readonly vitalsToday: DailyVitalsRecord;
  readonly pomodoro: {
    readonly status: PomodoroStatus;
    readonly label: string;
    readonly remainingSec: number;
  };
  readonly courses: readonly CourseScheduleRecord[];
  readonly deadlines: readonly AcademicDeadlineRecord[];
  readonly gradePresets: readonly GradeSimPresetRecord[];
  readonly tutoringClasses: readonly TutoringClassRecord[];
  readonly tutoringSessions: readonly TutoringSessionRecord[];
  readonly flashcards: readonly FlashcardRecord[];
  readonly snippets: readonly SnippetBugRecord[];
  readonly skillTracks: readonly SkillTrackRecord[];
  readonly readingLinks: readonly ReadingLinkRecord[];
  readonly appSettings?: ChatSsotContext["appSettings"];
}

interface BusyInterval {
  readonly kind: "time_block" | "course" | "tutoring_session";
  readonly id: string;
  readonly title: string;
  readonly startMin: number;
  readonly endMin: number;
  readonly startTimeHm: string;
  readonly endTimeHm: string;
}

const DAY_START_MIN = 7 * 60; // 07:00
const DAY_END_MIN = 22 * 60 + 30; // 22:30
const MIN_FREE_SLOT_DURATION_MIN = 45;

export function computeFreeSlotsAndConflicts14d(input: {
  readonly todayDateKey: string;
  readonly courses: readonly CourseScheduleRecord[];
  readonly timeBlocks: readonly TimeBlockRecord[];
  readonly tutoringClasses: readonly TutoringClassRecord[];
  readonly tutoringSessions: readonly TutoringSessionRecord[];
  readonly daysCount?: number;
}): {
  readonly freeSlots14d: ChatSsotContext["freeSlots14d"];
  readonly scheduleConflicts: ChatSsotContext["scheduleConflicts"];
} {
  const days = Math.max(1, Math.min(14, input.daysCount ?? 14));
  const dateKeys = Array.from({ length: days }, (_, offset) =>
    addDaysToDateKey(input.todayDateKey, offset),
  );
  const classNameMap = new Map(
    input.tutoringClasses.map((c) => [c.id, `${c.studentName} (${c.subject})`]),
  );

  const activeClasses = input.tutoringClasses.filter((c) => c.deletedAt === null);
  const activeSessions = input.tutoringSessions.filter(
    (s) => s.deletedAt === null,
  );
  const projected = buildProjectedTutoringSessionsForDates(
    activeClasses,
    activeSessions,
    dateKeys,
    input.todayDateKey,
  );

  const freeSlots14d: ChatSsotContext["freeSlots14d"] = [];
  const scheduleConflicts: ChatSsotContext["scheduleConflicts"] = [];

  for (const dateKey of dateKeys) {
    const dow = getDayOfWeekFromDateKey(dateKey);
    const intervals: BusyInterval[] = [];

    // 1. University Courses on this weekday
    for (const course of input.courses) {
      if (course.deletedAt !== null || course.dayOfWeek !== dow) continue;
      const startMin = parseHmToMinutes(course.startTimeHm);
      const rawEnd = parseHmToMinutes(course.endTimeHm);
      const endMin = rawEnd > startMin ? rawEnd : Math.min(1440, startMin + 90);
      intervals.push({
        kind: "course",
        id: course.id,
        title: course.name,
        startMin,
        endMin,
        startTimeHm: course.startTimeHm,
        endTimeHm: formatMinutesToHm(endMin),
      });
    }

    // 2. TimeBlocks on this date
    for (const block of input.timeBlocks) {
      if (block.deletedAt !== null || block.dateKey !== dateKey) continue;
      const startMin = parseHmToMinutes(block.startTimeHm);
      const endMin = Math.min(1440, startMin + Math.max(15, block.durationMin));
      intervals.push({
        kind: "time_block",
        id: block.id,
        title: block.title,
        startMin,
        endMin,
        startTimeHm: block.startTimeHm,
        endTimeHm: formatMinutesToHm(endMin),
      });
    }

    // 3. Real Tutoring Sessions (scheduled & makeup_pending) on this date
    for (const ses of input.tutoringSessions) {
      if (
        ses.deletedAt !== null ||
        ses.dateKey !== dateKey ||
        ses.status === "completed"
      ) {
        continue;
      }
      const startMin = parseHmToMinutes(ses.startTimeHm);
      const endMin = Math.min(1440, startMin + Math.max(30, ses.durationMin));
      const label = classNameMap.get(ses.classId) ?? ses.topic;
      intervals.push({
        kind: "tutoring_session",
        id: ses.id,
        title: `Dạy ${label}`,
        startMin,
        endMin,
        startTimeHm: ses.startTimeHm,
        endTimeHm: formatMinutesToHm(endMin),
      });
    }

    // 4. Projected Recurring Tutoring Sessions (for days beyond current week)
    for (const proj of projected) {
      if (proj.dateKey !== dateKey) continue;
      const startMin = parseHmToMinutes(proj.startTimeHm);
      const endMin = Math.min(1440, startMin + Math.max(30, proj.durationMin));
      const label = classNameMap.get(proj.classId) ?? proj.topic;
      intervals.push({
        kind: "tutoring_session",
        id: proj.id,
        title: `Dạy định kỳ ${label}`,
        startMin,
        endMin,
        startTimeHm: proj.startTimeHm,
        endTimeHm: formatMinutesToHm(endMin),
      });
    }

    intervals.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);

    // Detect pairwise overlaps
    for (let i = 0; i < intervals.length; i += 1) {
      const a = intervals[i]!;
      for (let j = i + 1; j < intervals.length; j += 1) {
        const b = intervals[j]!;
        if (b.startMin >= a.endMin) break;
        const overlapMin = Math.min(a.endMin, b.endMin) - Math.max(a.startMin, b.startMin);
        if (overlapMin > 0 && scheduleConflicts.length < 40) {
          scheduleConflicts.push({
            dateKey,
            first: {
              kind: a.kind,
              id: a.id,
              title: a.title.slice(0, 200),
              startTimeHm: a.startTimeHm,
              endTimeHm: a.endTimeHm,
            },
            second: {
              kind: b.kind,
              id: b.id,
              title: b.title.slice(0, 200),
              startTimeHm: b.startTimeHm,
              endTimeHm: b.endTimeHm,
            },
            overlapMin,
          });
        }
      }
    }

    // Merge busy intervals within [DAY_START_MIN, DAY_END_MIN] to extract free gaps
    const merged: Array<{ start: number; end: number }> = [];
    for (const item of intervals) {
      const clampedStart = Math.max(DAY_START_MIN, item.startMin);
      const clampedEnd = Math.min(DAY_END_MIN, item.endMin);
      if (clampedEnd <= clampedStart) continue;
      const last = merged[merged.length - 1];
      if (!last || clampedStart > last.end) {
        merged.push({ start: clampedStart, end: clampedEnd });
      } else if (clampedEnd > last.end) {
        last.end = clampedEnd;
      }
    }

    let cursor = DAY_START_MIN;
    for (const busy of merged) {
      if (busy.start - cursor >= MIN_FREE_SLOT_DURATION_MIN && freeSlots14d.length < 80) {
        freeSlots14d.push({
          dateKey,
          startTimeHm: formatMinutesToHm(cursor),
          endTimeHm: formatMinutesToHm(busy.start),
          durationMin: busy.start - cursor,
        });
      }
      cursor = Math.max(cursor, busy.end);
    }

    if (DAY_END_MIN - cursor >= MIN_FREE_SLOT_DURATION_MIN && freeSlots14d.length < 80) {
      freeSlots14d.push({
        dateKey,
        startTimeHm: formatMinutesToHm(cursor),
        endTimeHm: formatMinutesToHm(DAY_END_MIN),
        durationMin: DAY_END_MIN - cursor,
      });
    }
  }

  return { freeSlots14d, scheduleConflicts };
}

export function buildChatSsotContextFromSnapshot(
  snapshot: LiveChatDataSnapshot,
  activeTab: PillarTabId,
  options: { readonly minimalMode?: boolean } = {},
): ChatSsotContext {
  const { todayDateKey, currentMonthKey, nowDate } = snapshot;
  const nowMs = nowDate.getTime();
  const minimalMode = Boolean(options.minimalMode);

  const datePast3d = addDaysToDateKey(todayDateKey, -3);
  const datePast7d = addDaysToDateKey(todayDateKey, -7);
  const date30dEnd = addDaysToDateKey(todayDateKey, 30);

  // Allowlists (real DB IDs — enriched for full Add/Edit/Delete precision)
  const tutoringClassesAllowlist = snapshot.tutoringClasses
    .filter((c) => c.deletedAt === null)
    .slice(0, 80)
    .map((cls) => ({
      id: cls.id,
      studentName: cls.studentName,
      subject: cls.subject,
      ...(cls.phone ? { phone: cls.phone } : {}),
      feePerSession: cls.feePerSession,
      cycleLength: cls.cycleLength,
      taughtInCycle: cls.taughtInCycle,
      unpaidAmount: cls.unpaidAmount,
      mode: cls.recurringSlots?.[0]?.mode ?? ("Offline" as const),
      understanding: cls.understanding,
      ...(cls.nextHomework ? { nextHomework: cls.nextHomework.slice(0, 500) } : {}),
      ...(cls.recurringSlots && cls.recurringSlots.length > 0
        ? {
            recurringSlots: cls.recurringSlots.slice(0, 14).map((slot) => ({
              dayOfWeek: slot.dayOfWeek,
              startTimeHm: slot.startTimeHm,
              durationMin: Math.max(30, Math.min(240, Math.round(slot.durationMin))),
              mode: slot.mode,
            })),
          }
        : {}),
      ...(cls.lessonLogs.length > 0
        ? {
            recentLessonLogs: cls.lessonLogs.slice(0, 6).map((log) => ({
              id: log.id,
              dateKey: log.dateKey,
              topic: log.topic.slice(0, 240),
              understanding: log.understanding,
              ...(log.homework ? { homework: log.homework.slice(0, 400) } : {}),
            })),
          }
        : {}),
    }));

  const coursesAllowlist = snapshot.courses
    .filter((c) => c.deletedAt === null)
    .slice(0, 80)
    .map((crs) => ({
      id: crs.id,
      code: crs.code,
      name: crs.name,
      dayOfWeek: crs.dayOfWeek,
      startTimeHm: crs.startTimeHm,
      endTimeHm: crs.endTimeHm,
      periodLabel: crs.periodLabel,
      room: crs.room,
      lecturer: crs.lecturer,
      ...(crs.bringNote ? { bringNote: crs.bringNote.slice(0, 500) } : {}),
      credits: crs.credits,
      attendedCount: crs.attendedCount,
      absentCount: crs.absentCount,
      maxAllowedAbsences: crs.maxAllowedAbsences,
    }));

  if (minimalMode) {
    return {
      nowIso: nowDate.toISOString(),
      timezone: "Asia/Ho_Chi_Minh",
      todayDateKey,
      currentMonthKey,
      activeTab,
      minimalMode: true,
      tutoringClassesAllowlist,
      coursesAllowlist,
      timeBlockCategoriesAllowlist: [...CHAT_TIME_BLOCK_CATEGORIES],
      snippetTechTagsAllowlist: [...CHAT_SNIPPET_TECH_TAGS],
      freeSlots14d: [],
      scheduleConflicts: [],
    };
  }

  const { freeSlots14d, scheduleConflicts } = computeFreeSlotsAndConflicts14d({
    todayDateKey,
    courses: snapshot.courses,
    timeBlocks: snapshot.timeBlocks,
    tutoringClasses: snapshot.tutoringClasses,
    tutoringSessions: snapshot.tutoringSessions,
  });

  // Pillar 1: Routine & Schedule (-3d .. +30d for full Add/Edit/Delete reach)
  const timeBlocks7d = snapshot.timeBlocks
    .filter(
      (b) =>
        b.deletedAt === null &&
        b.dateKey >= datePast3d &&
        b.dateKey <= date30dEnd,
    )
    .slice(0, 180)
    .map((b) => ({
      id: b.id,
      dateKey: b.dateKey,
      startTimeHm: b.startTimeHm,
      durationMin: b.durationMin,
      title: b.title,
      category: b.category,
      completed: b.completed,
      ...(b.note ? { note: b.note.slice(0, 400) } : {}),
      ...(b.recurrenceDays && b.recurrenceDays.length > 0
        ? { recurrenceDays: [...b.recurrenceDays] }
        : {}),
    }));

  // Pillar 2: Academics
  const absenceAlertCourseIds = snapshot.courses
    .filter(
      (c) =>
        c.deletedAt === null &&
        c.absentCount >= Math.max(0, c.maxAllowedAbsences - 1),
    )
    .map((c) => c.id);

  const upcomingDeadlines = snapshot.deadlines
    .filter((d) => d.deletedAt === null)
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
      return a.dueDate.localeCompare(b.dueDate);
    })
    .slice(0, 60)
    .map((d) => ({
      id: d.id,
      courseId: d.courseId,
      courseName: d.courseName,
      kind: d.kind,
      title: d.title,
      dueDateIso: d.dueDate,
      priority: d.priority,
      status: d.status,
      subtasksDone: d.subtasks.filter((st) => st.done).length,
      subtasksTotal: d.subtasks.length,
      ...(d.subtasks.length > 0
        ? {
            subtasks: d.subtasks.slice(0, 20).map((st) => ({
              title: st.title,
              done: st.done,
            })),
          }
        : {}),
    }));

  const gradeSimPresets = snapshot.gradePresets
    .filter((g) => g.deletedAt === null)
    .slice(0, 50)
    .map((g) => ({
      id: g.id,
      courseId: g.courseId,
      courseName: g.courseName,
      credits: g.credits,
      weightAttendance: g.weightAttendance,
      weightMidterm: g.weightMidterm,
      weightFinal: g.weightFinal,
      scoreAttendance: g.scoreAttendance,
      scoreMidterm: g.scoreMidterm,
      scoreFinalMock: g.scoreFinalMock,
    }));

  // Pillar 3: Tutoring (-7d .. +30d + any makeup_pending)
  const studentNameByClass = new Map(
    snapshot.tutoringClasses.map((c) => [c.id, c.studentName]),
  );

  const sessions14d = snapshot.tutoringSessions
    .filter(
      (s) =>
        s.deletedAt === null &&
        (s.status === "makeup_pending" ||
          (s.dateKey >= datePast7d && s.dateKey <= date30dEnd)),
    )
    .slice(0, 160)
    .map((s) => ({
      id: s.id,
      classId: s.classId,
      studentName: studentNameByClass.get(s.classId) ?? "Học viên",
      dateKey: s.dateKey,
      startTimeHm: s.startTimeHm,
      durationMin: s.durationMin,
      mode: s.mode,
      status: s.status,
      topic: s.topic,
      ...(s.sessionNote ? { sessionNote: s.sessionNote.slice(0, 400) } : {}),
    }));

  const tuitionDueClassIds: string[] = [];
  let monthCollectedRevenue = 0;
  let totalUnpaidTuition = 0;

  for (const cls of snapshot.tutoringClasses) {
    if (cls.deletedAt !== null) continue;
    monthCollectedRevenue += cls.collectedByMonth[currentMonthKey] ?? 0;
    totalUnpaidTuition += cls.unpaidAmount;
    if (cls.taughtInCycle >= cls.cycleLength || cls.unpaidAmount > 0) {
      tuitionDueClassIds.push(cls.id);
    }
  }

  // Pillar 4: Code Lab
  const dueByTopic = new Map<string, number>();
  let totalDueFlashcards = 0;
  for (const card of snapshot.flashcards) {
    if (card.deletedAt !== null) continue;
    if (card.status === "review" || card.nextReviewAt <= nowMs) {
      totalDueFlashcards += 1;
      dueByTopic.set(card.category, (dueByTopic.get(card.category) ?? 0) + 1);
    }
  }

  const dueFlashcardsByTopic = Array.from(dueByTopic.entries())
    .map(([category, dueCount]) => ({ category, dueCount }))
    .slice(0, 30);

  const skillTracks = snapshot.skillTracks
    .filter((s) => s.deletedAt === null)
    .slice(0, 30)
    .map((s) => ({
      id: s.id,
      title: s.title,
      category: s.category,
      doneUnits: s.doneUnits,
      totalUnits: s.totalUnits,
    }));

  const recentSnippets15 = snapshot.snippets
    .filter((s) => s.deletedAt === null)
    .slice(0, 15)
    .map((s) => ({
      id: s.id,
      techTag: s.techTag,
      title: s.title,
    }));

  const recentReadingLinks15 = snapshot.readingLinks
    .filter((r) => r.deletedAt === null)
    .slice(0, 15)
    .map((r) => ({
      id: r.id,
      title: r.title,
      source: r.source,
      read: r.read,
    }));

  return {
    nowIso: nowDate.toISOString(),
    timezone: "Asia/Ho_Chi_Minh",
    todayDateKey,
    currentMonthKey,
    activeTab,
    minimalMode: false,
    tutoringClassesAllowlist,
    coursesAllowlist,
    timeBlockCategoriesAllowlist: [...CHAT_TIME_BLOCK_CATEGORIES],
    snippetTechTagsAllowlist: [...CHAT_SNIPPET_TECH_TAGS],
    freeSlots14d,
    scheduleConflicts,
    ...(snapshot.appSettings ? { appSettings: snapshot.appSettings } : {}),
    routine: {
      timeBlocks7d,
      dailyVitals: {
        waterMl: snapshot.vitalsToday.waterMl,
        caffeineMg: snapshot.vitalsToday.caffeineMg ?? 0,
        sleepHours: snapshot.vitalsToday.sleepHours,
        workoutDone: snapshot.vitalsToday.workoutDone,
        focusMinutes: snapshot.vitalsToday.focusMinutes,
        streakDays: snapshot.vitalsToday.streakDays,
        ...(snapshot.vitalsToday.drinkLogs &&
        snapshot.vitalsToday.drinkLogs.length > 0
          ? {
              recentDrinkLogs: snapshot.vitalsToday.drinkLogs
                .slice(0, 15)
                .map((l) => ({
                  id: l.id,
                  timeHm: l.timeHm,
                  drinkType: l.drinkType,
                  volumeMl: l.volumeMl,
                })),
            }
          : {}),
        ...(snapshot.vitalsToday.workoutLogs &&
        snapshot.vitalsToday.workoutLogs.length > 0
          ? {
              recentWorkoutLogs: snapshot.vitalsToday.workoutLogs
                .slice(0, 10)
                .map((w) => ({
                  id: w.id,
                  activityType: w.activityType,
                  durationMin: w.durationMin,
                  intensity: w.intensity,
                  ...(w.note ? { note: w.note.slice(0, 200) } : {}),
                })),
            }
          : {}),
      },
      pomodoro: snapshot.pomodoro,
    },
    academics: {
      absenceAlertCourseIds,
      upcomingDeadlines,
      gradeSimPresets,
    },
    tutoring: {
      sessions14d,
      tuitionDueClassIds,
      monthCollectedRevenue,
      totalUnpaidTuition,
    },
    codelab: {
      dueFlashcardsByTopic,
      totalDueFlashcards,
      skillTracks,
      recentSnippets15,
      recentReadingLinks15,
    },
  };
}

export async function loadLiveChatDataSnapshot(
  nowDate = new Date(),
): Promise<LiveChatDataSnapshot> {
  const todayDateKey = getTodayDateKeyVN(nowDate);
  const currentMonthKey = getMonthKeyFromDateKey(todayDateKey);
  const [routineData, academicsData, tutoringData, codelabData] =
    await Promise.all([
      routineRepo.readRoutineOverview(todayDateKey),
      academicsRepo.readAcademicsOverview(),
      tutoringRepo.readTutoringOverview(),
      codelabRepo.readCodelabOverview(),
    ]);

  const pomo = usePomodoroStore.getState();
  const dev = useDeviceSettingsStore.getState();
  let storedTheme: "dark" | "light" | "system" = "dark";
  try {
    const rawTheme =
      typeof window !== "undefined"
        ? window.localStorage.getItem(THEME_STORAGE_KEY)
        : null;
    if (rawTheme === "dark" || rawTheme === "light" || rawTheme === "system") {
      storedTheme = rawTheme;
    }
  } catch {
    // ignore
  }

  return {
    todayDateKey,
    currentMonthKey,
    nowDate,
    timeBlocks: routineData.allTimeBlocks,
    vitalsToday: routineData.vitals,
    pomodoro: {
      status: pomo.status,
      label: pomo.focusLabel,
      remainingSec: pomo.getRemainingSec(nowDate.getTime()),
    },
    courses: academicsData.courses,
    deadlines: academicsData.deadlines,
    gradePresets: academicsData.gradePresets,
    tutoringClasses: tutoringData.tutoringClasses,
    tutoringSessions: tutoringData.tutoringSessions,
    flashcards: codelabData.flashcards,
    snippets: codelabData.snippets,
    skillTracks: codelabData.skillTracks,
    readingLinks: codelabData.readingLinks,
    appSettings: {
      theme: storedTheme,
      waterGoalMl: dev.waterGoalMl,
      sleepGoalHours: dev.sleepGoalHours,
      workoutGoalDays: dev.workoutGoalDays,
      weightKg: dev.weightKg,
      privacyMode: dev.privacyMode,
      displayName: dev.displayName,
    },
  };
}
