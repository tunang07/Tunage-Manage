import { z } from "zod";
import {
  CODE_TECH_TAGS,
  CodeTechTagSchema,
  DateKeySchema,
  DayOfWeekSchema,
  DeadlineKindSchema,
  DeadlinePrioritySchema,
  DeadlineStatusSchema,
  EntityIdSchema,
  HydrationDrinkTypeSchema,
  IsoDateTimeStringSchema,
  MonthKeySchema,
  NonNegativeIntSchema,
  NonNegativeMoneySchema,
  PillarTabIdSchema,
  PomodoroStatusSchema,
  ScoreTenSchema,
  SleepFeelingSchema,
  SleepLateReasonSchema,
  TimeBlockCategorySchema,
  TimeHmSchema,
  TutoringSessionModeSchema,
  TutoringSessionStatusSchema,
  UnderstandingLevelSchema,
  WorkoutActivityTypeSchema,
  WorkoutIntensitySchema,
} from "./primitives.schema";

/* ============================================================================
 * Tanage TA-Bot — Multimodal AI Chat Shared Contracts (Pure TS + Zod)
 * Full CRUD coverage across all 4 Tanage pillars + App Utilities + Hybrid Safety
 * ========================================================================== */

export const CHAT_HISTORY_MAX_MESSAGES = 14 as const;
export const CHAT_MESSAGE_MAX_CHARS = 8_000 as const;
export const CHAT_IMAGE_MAX_BASE64_CHARS = 1_500_000 as const;
export const CHAT_MAX_PROPOSED_ACTIONS = 50 as const;
export const CHAT_HYBRID_AUTO_MAX_ACTIONS = 5 as const;
export const CHAT_MAX_DEADLINE_SUBTASKS = 6 as const;
export const CHAT_MAX_FOLLOWUP_CHIPS = 4 as const;

export const CHAT_ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export const ChatImageMimeTypeSchema = z.enum(CHAT_ALLOWED_IMAGE_MIME_TYPES);
export type ChatImageMimeType = z.infer<typeof ChatImageMimeTypeSchema>;

export const CHAT_MOODS = [
  "idle",
  "listening",
  "thinking",
  "happy",
  "alert",
] as const;

export const ChatMoodSchema = z.enum(CHAT_MOODS);
export type ChatMood = z.infer<typeof ChatMoodSchema>;

export const CHAT_TIME_BLOCK_CATEGORIES = [
  "study",
  "code",
  "tutoring",
  "life",
] as const;

export const CHAT_SNIPPET_TECH_TAGS = CODE_TECH_TAGS;

export const ChatTutoringRecurringSlotSchema = z.object({
  dayOfWeek: DayOfWeekSchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(30).max(240).default(90),
  mode: TutoringSessionModeSchema.default("Offline"),
});
export type ChatTutoringRecurringSlot = z.infer<
  typeof ChatTutoringRecurringSlotSchema
>;

/* ============================================================================
 * SSOT Context Payload Sent from Client to /api/chat
 * ========================================================================== */

export const ChatFreeSlotSchema = z.object({
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(1440),
});

export const ChatScheduleConflictItemSchema = z.object({
  kind: z.enum(["time_block", "course", "tutoring_session"]),
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(200),
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
});

export const ChatScheduleConflictSchema = z.object({
  dateKey: DateKeySchema,
  first: ChatScheduleConflictItemSchema,
  second: ChatScheduleConflictItemSchema,
  overlapMin: z.number().int().min(1).max(1440),
});

export const ChatLessonLogSummarySchema = z.object({
  id: EntityIdSchema,
  dateKey: DateKeySchema,
  topic: z.string().trim().min(1).max(240),
  understanding: UnderstandingLevelSchema,
  homework: z.string().max(400).optional(),
});

export const ChatTutoringClassAllowlistItemSchema = z.object({
  id: EntityIdSchema,
  studentName: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(160),
  phone: z.string().max(40).optional(),
  feePerSession: NonNegativeMoneySchema,
  cycleLength: z.number().int().min(1).max(60),
  taughtInCycle: NonNegativeIntSchema,
  unpaidAmount: NonNegativeMoneySchema,
  mode: TutoringSessionModeSchema,
  understanding: UnderstandingLevelSchema.optional(),
  nextHomework: z.string().max(500).optional(),
  recurringSlots: z.array(ChatTutoringRecurringSlotSchema).max(14).optional(),
  recentLessonLogs: z.array(ChatLessonLogSummarySchema).max(8).optional(),
});

export const ChatCourseAllowlistItemSchema = z.object({
  id: EntityIdSchema,
  code: z.string().max(32).optional(),
  name: z.string().trim().min(1).max(200),
  dayOfWeek: DayOfWeekSchema,
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
  periodLabel: z.string().max(60).optional(),
  room: z.string().max(80),
  lecturer: z.string().max(120),
  bringNote: z.string().max(500).optional(),
  credits: z.number().int().min(1).max(20).optional(),
  attendedCount: NonNegativeIntSchema.optional(),
  absentCount: NonNegativeIntSchema,
  maxAllowedAbsences: z.number().int().min(1).max(50),
});

export const ChatTimeBlockSummarySchema = z.object({
  id: EntityIdSchema,
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(1).max(1440),
  title: z.string().trim().min(1).max(240),
  category: TimeBlockCategorySchema,
  completed: z.boolean(),
  note: z.string().max(400).optional(),
  recurrenceDays: z.array(DayOfWeekSchema).max(7).optional(),
});

export const ChatHydrationLogSummarySchema = z.object({
  id: EntityIdSchema,
  timeHm: TimeHmSchema,
  drinkType: HydrationDrinkTypeSchema,
  volumeMl: z.number().int().min(30).max(2000),
});

export const ChatWorkoutLogSummarySchema = z.object({
  id: EntityIdSchema,
  activityType: WorkoutActivityTypeSchema,
  durationMin: z.number().int().min(5).max(360),
  intensity: WorkoutIntensitySchema,
  note: z.string().max(200).optional(),
});

export const ChatDailyVitalsSummarySchema = z.object({
  waterMl: z.number().int().min(0).max(10_000),
  caffeineMg: z.number().int().min(0).max(2_000).default(0),
  sleepHours: z.number().min(0).max(24),
  workoutDone: z.boolean(),
  focusMinutes: z.number().int().min(0).max(10_000),
  streakDays: z.number().int().min(0).max(36_500),
  recentDrinkLogs: z.array(ChatHydrationLogSummarySchema).max(20).optional(),
  recentWorkoutLogs: z.array(ChatWorkoutLogSummarySchema).max(10).optional(),
});

export const ChatPomodoroSummarySchema = z.object({
  status: PomodoroStatusSchema,
  label: z.string().max(160),
  remainingSec: z.number().int().min(0).max(86_400),
});

export const ChatDeadlineSummarySchema = z.object({
  id: EntityIdSchema,
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  kind: DeadlineKindSchema,
  title: z.string().trim().min(1).max(240),
  dueDateIso: IsoDateTimeStringSchema,
  priority: DeadlinePrioritySchema.optional(),
  status: z.enum(["pending", "completed"]),
  subtasksDone: NonNegativeIntSchema,
  subtasksTotal: NonNegativeIntSchema,
  subtasks: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(240),
        done: z.boolean(),
      }),
    )
    .max(20)
    .optional(),
});

export const ChatGradePresetSummarySchema = z.object({
  id: EntityIdSchema.optional(),
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  credits: z.number().int().min(1).max(20),
  weightAttendance: z.number().int().min(0).max(90),
  weightMidterm: z.number().int().min(0).max(90),
  weightFinal: z.number().int().min(10).max(100),
  scoreAttendance: z.number().min(0).max(10),
  scoreMidterm: z.number().min(0).max(10),
  scoreFinalMock: z.number().min(0).max(10),
});

export const ChatTutoringSessionSummarySchema = z.object({
  id: EntityIdSchema,
  classId: EntityIdSchema,
  studentName: z.string().trim().min(1).max(120),
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(480),
  mode: TutoringSessionModeSchema,
  status: TutoringSessionStatusSchema,
  topic: z.string().max(240),
  sessionNote: z.string().max(400).optional(),
});

export const ChatFlashcardDueBucketSchema = z.object({
  category: z.string().trim().min(1).max(80),
  dueCount: NonNegativeIntSchema,
});

export const ChatSkillTrackSummarySchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(100),
  doneUnits: NonNegativeIntSchema,
  totalUnits: z.number().int().min(1).max(10_000),
});

export const ChatSnippetSummarySchema = z.object({
  id: EntityIdSchema,
  techTag: CodeTechTagSchema,
  title: z.string().trim().min(1).max(240),
});

export const ChatReadingLinkSummarySchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(240),
  source: z.string().trim().min(1).max(120),
  read: z.boolean(),
});

export const ChatAppSettingsSummarySchema = z.object({
  theme: z.enum(["dark", "light", "system"]).optional(),
  waterGoalMl: z.number().int().min(500).max(6000).optional(),
  sleepGoalHours: z.number().min(4).max(12).optional(),
  workoutGoalDays: z.number().int().min(1).max(7).optional(),
  weightKg: z.number().min(30).max(180).optional(),
  privacyMode: z.boolean().optional(),
  displayName: z.string().max(60).optional(),
});

export const ChatSsotContextSchema = z.object({
  nowIso: IsoDateTimeStringSchema,
  timezone: z.string().trim().min(1).max(64).default("Asia/Ho_Chi_Minh"),
  todayDateKey: DateKeySchema,
  currentMonthKey: MonthKeySchema,
  activeTab: PillarTabIdSchema,
  minimalMode: z.boolean().optional(),

  // Allowlists (real DB IDs — zero hallucination)
  tutoringClassesAllowlist: z
    .array(ChatTutoringClassAllowlistItemSchema)
    .max(80)
    .default([]),
  coursesAllowlist: z.array(ChatCourseAllowlistItemSchema).max(80).default([]),
  timeBlockCategoriesAllowlist: z
    .array(TimeBlockCategorySchema)
    .max(8)
    .default([...CHAT_TIME_BLOCK_CATEGORIES]),
  snippetTechTagsAllowlist: z
    .array(CodeTechTagSchema)
    .max(10)
    .default([...CHAT_SNIPPET_TECH_TAGS]),

  // Pre-computed schedule intelligence (14d)
  freeSlots14d: z.array(ChatFreeSlotSchema).max(80).default([]),
  scheduleConflicts: z.array(ChatScheduleConflictSchema).max(40).default([]),

  // App Settings snapshot
  appSettings: ChatAppSettingsSummarySchema.optional(),

  // Pillar 1: Routine & Schedule
  routine: z
    .object({
      timeBlocks7d: z.array(ChatTimeBlockSummarySchema).max(180).default([]),
      dailyVitals: ChatDailyVitalsSummarySchema.optional(),
      pomodoro: ChatPomodoroSummarySchema.optional(),
    })
    .optional(),

  // Pillar 2: Academics
  academics: z
    .object({
      absenceAlertCourseIds: z.array(EntityIdSchema).max(60).default([]),
      upcomingDeadlines: z.array(ChatDeadlineSummarySchema).max(60).default([]),
      gradeSimPresets: z.array(ChatGradePresetSummarySchema).max(50).default([]),
    })
    .optional(),

  // Pillar 3: Tutoring
  tutoring: z
    .object({
      sessions14d: z
        .array(ChatTutoringSessionSummarySchema)
        .max(160)
        .default([]),
      tuitionDueClassIds: z.array(EntityIdSchema).max(60).default([]),
      monthCollectedRevenue: NonNegativeMoneySchema.default(0),
      totalUnpaidTuition: NonNegativeMoneySchema.default(0),
    })
    .optional(),

  // Pillar 4: Code Lab (legacy / snippets)
  codelab: z
    .object({
      dueFlashcardsByTopic: z
        .array(ChatFlashcardDueBucketSchema)
        .max(30)
        .default([]),
      totalDueFlashcards: NonNegativeIntSchema.default(0),
      skillTracks: z.array(ChatSkillTrackSummarySchema).max(30).default([]),
      recentSnippets15: z.array(ChatSnippetSummarySchema).max(15).default([]),
      recentReadingLinks15: z
        .array(ChatReadingLinkSummarySchema)
        .max(15)
        .default([]),
    })
    .optional(),
});

export type ChatSsotContext = z.infer<typeof ChatSsotContextSchema>;

/* ============================================================================
 * Proposed Actions — Full CRUD + Utilities (30 Action Types across all Pillars)
 * ========================================================================== */

// --- A. Lịch trình (TimeBlocks) ---

export const CreateTimeBlockActionSchema = z.object({
  type: z.literal("create_time_block"),
  title: z.string().trim().min(1).max(240),
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(15).max(480),
  category: TimeBlockCategorySchema,
  note: z.string().trim().max(1000).optional(),
  recurrenceDays: z.array(DayOfWeekSchema).max(7).optional(),
});

export const UpdateTimeBlockActionSchema = z.object({
  type: z.literal("update_time_block"),
  blockId: EntityIdSchema,
  currentTitle: z.string().trim().max(240).optional(),
  title: z.string().trim().min(1).max(240).optional(),
  dateKey: DateKeySchema.optional(),
  startTimeHm: TimeHmSchema.optional(),
  durationMin: z.number().int().min(15).max(480).optional(),
  category: TimeBlockCategorySchema.optional(),
  note: z.string().trim().max(1000).optional(),
  completed: z.boolean().optional(),
  recurrenceDays: z.array(DayOfWeekSchema).max(7).optional(),
});

export const DeleteTimeBlockActionSchema = z.object({
  type: z.literal("delete_time_block"),
  blockId: EntityIdSchema,
  title: z.string().trim().min(1).max(240),
  reason: z.string().trim().max(240).optional(),
});

export const RescheduleScheduleItemActionSchema = z
  .object({
    type: z.literal("reschedule_schedule_item"),
    itemKind: z.enum(["time_block", "tutoring_session"]),
    itemId: EntityIdSchema,
    itemLabel: z.string().trim().max(240).optional(),
    fromDateKey: DateKeySchema,
    fromStartTimeHm: TimeHmSchema,
    toDateKey: DateKeySchema,
    toStartTimeHm: TimeHmSchema,
  })
  .refine(
    (item) =>
      item.fromDateKey !== item.toDateKey ||
      item.fromStartTimeHm !== item.toStartTimeHm,
    {
      message: "Mốc thời gian nguồn và đích phải khác nhau.",
      path: ["toStartTimeHm"],
    },
  );

// --- B. Học vụ (Courses, Attendance, Deadlines, GPA) ---

export const UpsertAcademicCourseActionSchema = z.object({
  type: z.literal("upsert_academic_course"),
  courseId: EntityIdSchema.optional(),
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(200),
  dayOfWeek: DayOfWeekSchema,
  startTimeHm: TimeHmSchema,
  endTimeHm: TimeHmSchema,
  periodLabel: z.string().trim().max(60).default(""),
  room: z.string().trim().max(80).default(""),
  lecturer: z.string().trim().max(120).default(""),
  bringNote: z.string().trim().max(500).default(""),
  credits: z.number().int().min(1).max(20).default(3),
  maxAllowedAbsences: z.number().int().min(1).max(50).default(3),
});

export const DeleteAcademicCourseActionSchema = z.object({
  type: z.literal("delete_academic_course"),
  courseId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  reason: z.string().trim().max(240).optional(),
});

export const RecordCourseAttendanceActionSchema = z.object({
  type: z.literal("record_course_attendance"),
  courseId: EntityIdSchema,
  courseName: z.string().trim().max(200).optional(),
  status: z.enum(["attended", "absent"]),
  dateKey: DateKeySchema.optional(),
});

export const CreateAcademicDeadlineActionSchema = z.object({
  type: z.literal("create_academic_deadline"),
  courseId: EntityIdSchema,
  kind: DeadlineKindSchema,
  title: z.string().trim().min(1).max(240),
  dueDateIso: IsoDateTimeStringSchema,
  priority: DeadlinePrioritySchema.optional(),
  subtasks: z
    .array(z.string().trim().min(1).max(240))
    .max(CHAT_MAX_DEADLINE_SUBTASKS)
    .default([]),
});

export const UpdateAcademicDeadlineActionSchema = z.object({
  type: z.literal("update_academic_deadline"),
  deadlineId: EntityIdSchema,
  currentTitle: z.string().trim().max(240).optional(),
  courseId: EntityIdSchema.optional(),
  kind: DeadlineKindSchema.optional(),
  title: z.string().trim().min(1).max(240).optional(),
  dueDateIso: IsoDateTimeStringSchema.optional(),
  priority: DeadlinePrioritySchema.optional(),
  status: DeadlineStatusSchema.optional(),
  subtasks: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(240),
        done: z.boolean().default(false),
      }),
    )
    .max(20)
    .optional(),
});

export const DeleteAcademicDeadlineActionSchema = z.object({
  type: z.literal("delete_academic_deadline"),
  deadlineId: EntityIdSchema,
  title: z.string().trim().min(1).max(240),
  reason: z.string().trim().max(240).optional(),
});

export const UpsertGradePresetActionSchema = z.object({
  type: z.literal("upsert_grade_preset"),
  presetId: EntityIdSchema.optional(),
  courseId: EntityIdSchema.optional(),
  courseName: z.string().trim().min(1).max(200),
  credits: z.number().int().min(1).max(20).optional(),
  weightAttendance: z.number().int().min(0).max(80).optional(),
  weightMidterm: z.number().int().min(0).max(80).optional(),
  scoreAttendance: ScoreTenSchema.optional(),
  scoreMidterm: ScoreTenSchema.optional(),
  scoreFinalMock: ScoreTenSchema.optional(),
});

export const DeleteGradePresetActionSchema = z.object({
  type: z.literal("delete_grade_preset"),
  presetId: EntityIdSchema,
  courseName: z.string().trim().min(1).max(200),
  reason: z.string().trim().max(240).optional(),
});

// --- C. Dạy thêm (Tutoring Classes, Sessions, Tuition, Lesson Logs) ---

export const CreateTutoringClassActionSchema = z.object({
  type: z.literal("create_tutoring_class"),
  studentName: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(160),
  phone: z.string().trim().max(40).optional(),
  feePerSession: NonNegativeMoneySchema,
  cycleLength: z.number().int().min(1).max(60).default(8),
  mode: TutoringSessionModeSchema.default("Offline"),
  dayOfWeek: DayOfWeekSchema.optional(),
  startTimeHm: TimeHmSchema.optional(),
  durationMin: z.number().int().min(30).max(240).default(90),
  nextHomework: z.string().trim().max(1000).optional(),
  recurringSlots: z.array(ChatTutoringRecurringSlotSchema).max(14).optional(),
});

export const UpdateTutoringClassActionSchema = z.object({
  type: z.literal("update_tutoring_class"),
  classId: EntityIdSchema,
  currentLabel: z.string().trim().max(200).optional(),
  studentName: z.string().trim().min(1).max(120).optional(),
  subject: z.string().trim().min(1).max(160).optional(),
  phone: z.string().trim().max(40).optional(),
  feePerSession: NonNegativeMoneySchema.optional(),
  cycleLength: z.number().int().min(1).max(60).optional(),
  taughtInCycle: NonNegativeIntSchema.optional(),
  unpaidAmount: NonNegativeMoneySchema.optional(),
  nextHomework: z.string().trim().max(1000).optional(),
  understanding: UnderstandingLevelSchema.optional(),
  recurringSlots: z.array(ChatTutoringRecurringSlotSchema).max(14).optional(),
});

export const DeleteTutoringClassActionSchema = z.object({
  type: z.literal("delete_tutoring_class"),
  classId: EntityIdSchema,
  studentName: z.string().trim().min(1).max(120),
  subject: z.string().trim().max(160).optional(),
  reason: z.string().trim().max(240).optional(),
});

export const ScheduleTutoringSessionActionSchema = z.object({
  type: z.literal("schedule_tutoring_session"),
  classId: EntityIdSchema,
  dateKey: DateKeySchema,
  startTimeHm: TimeHmSchema,
  durationMin: z.number().int().min(30).max(240),
  mode: TutoringSessionModeSchema,
  status: z.enum(["scheduled", "makeup_pending"]),
  topic: z.string().trim().max(240).optional(),
  sessionNote: z.string().trim().max(2000).optional(),
});

export const UpdateTutoringSessionActionSchema = z.object({
  type: z.literal("update_tutoring_session"),
  sessionId: EntityIdSchema,
  currentLabel: z.string().trim().max(240).optional(),
  classId: EntityIdSchema.optional(),
  dateKey: DateKeySchema.optional(),
  startTimeHm: TimeHmSchema.optional(),
  durationMin: z.number().int().min(30).max(240).optional(),
  mode: TutoringSessionModeSchema.optional(),
  status: TutoringSessionStatusSchema.optional(),
  topic: z.string().trim().min(1).max(240).optional(),
  sessionNote: z.string().trim().max(2000).optional(),
});

export const CompleteTutoringSessionActionSchema = z.object({
  type: z.literal("complete_tutoring_session"),
  sessionId: EntityIdSchema,
  classId: EntityIdSchema.optional(),
  studentName: z.string().trim().max(120).optional(),
  topic: z.string().trim().max(240).optional(),
});

export const DeleteTutoringSessionActionSchema = z.object({
  type: z.literal("delete_tutoring_session"),
  sessionId: EntityIdSchema,
  label: z.string().trim().min(1).max(240),
  reason: z.string().trim().max(240).optional(),
});

export const CollectTutoringTuitionActionSchema = z.object({
  type: z.literal("collect_tutoring_tuition"),
  classId: EntityIdSchema,
  studentName: z.string().trim().max(120).optional(),
  amountPreview: NonNegativeMoneySchema.optional(),
  monthKey: MonthKeySchema.optional(),
  note: z.string().trim().max(500).optional(),
});

export const SaveTutoringLessonLogActionSchema = z.object({
  type: z.literal("save_tutoring_lesson_log"),
  classId: EntityIdSchema,
  studentName: z.string().trim().max(120).optional(),
  dateKey: DateKeySchema,
  topic: z.string().trim().min(1).max(240),
  understanding: UnderstandingLevelSchema.default(4),
  homework: z.string().trim().max(1000).default(""),
});

export const DeleteTutoringLessonLogActionSchema = z.object({
  type: z.literal("delete_tutoring_lesson_log"),
  classId: EntityIdSchema,
  logId: EntityIdSchema,
  topic: z.string().trim().max(240).optional(),
});

// --- D. Nhịp sống & Sức khỏe (Hydration, Sleep, Workout) ---

export const LogHydrationActionSchema = z.object({
  type: z.literal("log_hydration"),
  dateKey: DateKeySchema.optional(),
  drinkType: HydrationDrinkTypeSchema.default("water"),
  volumeMl: z.number().int().min(30).max(2000),
});

export const LogSleepActionSchema = z.object({
  type: z.literal("log_sleep"),
  dateKey: DateKeySchema.optional(),
  sleepHours: z.number().min(0.5).max(24),
  bedtimeHm: TimeHmSchema.optional(),
  wakeHm: TimeHmSchema.optional(),
  quality: UnderstandingLevelSchema.optional(),
  feeling: SleepFeelingSchema.optional(),
  lateReason: SleepLateReasonSchema.nullable().optional(),
});

export const LogWorkoutActionSchema = z.object({
  type: z.literal("log_workout"),
  dateKey: DateKeySchema.optional(),
  activityType: WorkoutActivityTypeSchema.default("gym"),
  durationMin: z.number().int().min(5).max(360),
  intensity: WorkoutIntensitySchema.default("moderate"),
  note: z.string().trim().max(300).optional(),
});

export const DeleteHealthLogActionSchema = z.object({
  type: z.literal("delete_health_log"),
  dateKey: DateKeySchema.optional(),
  logKind: z.enum(["hydration", "workout"]),
  logId: EntityIdSchema,
  label: z.string().trim().max(200).optional(),
});

// --- E. Tiện ích hệ thống & Code Lab ---

export const ControlPomodoroActionSchema = z.object({
  type: z.literal("control_pomodoro"),
  command: z.enum([
    "start",
    "pause",
    "resume",
    "reset",
    "complete_early",
    "add_minutes",
  ]),
  durationMin: z.number().int().min(1).max(180).optional(),
  focusLabel: z.string().trim().max(160).optional(),
});

export const UpdateAppSettingsActionSchema = z.object({
  type: z.literal("update_app_settings"),
  theme: z.enum(["dark", "light", "system"]).optional(),
  waterGoalMl: z.number().int().min(500).max(6000).optional(),
  sleepGoalHours: z.number().min(4).max(12).optional(),
  workoutGoalDays: z.number().int().min(1).max(7).optional(),
  weightKg: z.number().min(30).max(180).optional(),
  privacyMode: z.boolean().optional(),
  hapticsEnabled: z.boolean().optional(),
  gpuSaverMode: z.boolean().optional(),
  displayName: z.string().trim().min(1).max(60).optional(),
});

export const NavigateAppActionSchema = z.object({
  type: z.literal("navigate_app"),
  tab: z.enum(["routine", "schedule", "academics", "tutoring"]),
  subTab: z.string().trim().max(40).optional(),
  dateKey: DateKeySchema.optional(),
});

export const SaveCodelabSnippetActionSchema = z.object({
  type: z.literal("save_codelab_snippet"),
  techTag: CodeTechTagSchema,
  title: z.string().trim().min(1).max(240),
  solution: z.string().trim().max(4000),
  code: z.string().max(20_000),
});

export const ChatProposedActionSchema = z.discriminatedUnion("type", [
  CreateTimeBlockActionSchema,
  UpdateTimeBlockActionSchema,
  DeleteTimeBlockActionSchema,
  RescheduleScheduleItemActionSchema,
  UpsertAcademicCourseActionSchema,
  DeleteAcademicCourseActionSchema,
  RecordCourseAttendanceActionSchema,
  CreateAcademicDeadlineActionSchema,
  UpdateAcademicDeadlineActionSchema,
  DeleteAcademicDeadlineActionSchema,
  UpsertGradePresetActionSchema,
  DeleteGradePresetActionSchema,
  CreateTutoringClassActionSchema,
  UpdateTutoringClassActionSchema,
  DeleteTutoringClassActionSchema,
  ScheduleTutoringSessionActionSchema,
  UpdateTutoringSessionActionSchema,
  CompleteTutoringSessionActionSchema,
  DeleteTutoringSessionActionSchema,
  CollectTutoringTuitionActionSchema,
  SaveTutoringLessonLogActionSchema,
  DeleteTutoringLessonLogActionSchema,
  LogHydrationActionSchema,
  LogSleepActionSchema,
  LogWorkoutActionSchema,
  DeleteHealthLogActionSchema,
  ControlPomodoroActionSchema,
  UpdateAppSettingsActionSchema,
  NavigateAppActionSchema,
  SaveCodelabSnippetActionSchema,
]);

export type CreateTimeBlockAction = z.infer<typeof CreateTimeBlockActionSchema>;
export type UpdateTimeBlockAction = z.infer<typeof UpdateTimeBlockActionSchema>;
export type DeleteTimeBlockAction = z.infer<typeof DeleteTimeBlockActionSchema>;
export type RescheduleScheduleItemAction = z.infer<
  typeof RescheduleScheduleItemActionSchema
>;
export type UpsertAcademicCourseAction = z.infer<
  typeof UpsertAcademicCourseActionSchema
>;
export type DeleteAcademicCourseAction = z.infer<
  typeof DeleteAcademicCourseActionSchema
>;
export type RecordCourseAttendanceAction = z.infer<
  typeof RecordCourseAttendanceActionSchema
>;
export type CreateAcademicDeadlineAction = z.infer<
  typeof CreateAcademicDeadlineActionSchema
>;
export type UpdateAcademicDeadlineAction = z.infer<
  typeof UpdateAcademicDeadlineActionSchema
>;
export type DeleteAcademicDeadlineAction = z.infer<
  typeof DeleteAcademicDeadlineActionSchema
>;
export type UpsertGradePresetAction = z.infer<
  typeof UpsertGradePresetActionSchema
>;
export type DeleteGradePresetAction = z.infer<
  typeof DeleteGradePresetActionSchema
>;
export type CreateTutoringClassAction = z.infer<
  typeof CreateTutoringClassActionSchema
>;
export type UpdateTutoringClassAction = z.infer<
  typeof UpdateTutoringClassActionSchema
>;
export type DeleteTutoringClassAction = z.infer<
  typeof DeleteTutoringClassActionSchema
>;
export type ScheduleTutoringSessionAction = z.infer<
  typeof ScheduleTutoringSessionActionSchema
>;
export type UpdateTutoringSessionAction = z.infer<
  typeof UpdateTutoringSessionActionSchema
>;
export type CompleteTutoringSessionAction = z.infer<
  typeof CompleteTutoringSessionActionSchema
>;
export type DeleteTutoringSessionAction = z.infer<
  typeof DeleteTutoringSessionActionSchema
>;
export type CollectTutoringTuitionAction = z.infer<
  typeof CollectTutoringTuitionActionSchema
>;
export type SaveTutoringLessonLogAction = z.infer<
  typeof SaveTutoringLessonLogActionSchema
>;
export type DeleteTutoringLessonLogAction = z.infer<
  typeof DeleteTutoringLessonLogActionSchema
>;
export type LogHydrationAction = z.infer<typeof LogHydrationActionSchema>;
export type LogSleepAction = z.infer<typeof LogSleepActionSchema>;
export type LogWorkoutAction = z.infer<typeof LogWorkoutActionSchema>;
export type DeleteHealthLogAction = z.infer<typeof DeleteHealthLogActionSchema>;
export type ControlPomodoroAction = z.infer<typeof ControlPomodoroActionSchema>;
export type UpdateAppSettingsAction = z.infer<
  typeof UpdateAppSettingsActionSchema
>;
export type NavigateAppAction = z.infer<typeof NavigateAppActionSchema>;
export type SaveCodelabSnippetAction = z.infer<
  typeof SaveCodelabSnippetActionSchema
>;
export type ChatProposedAction = z.infer<typeof ChatProposedActionSchema>;

/**
 * Hybrid Execution Policy (Pure Shared Helper):
 * Destructive deletes & financial tuition settlements ALWAYS require explicit
 * user confirmation before committing. All safe Add/Edit/Utility actions can
 * auto-execute immediately (when batch size <= CHAT_HYBRID_AUTO_MAX_ACTIONS
 * and not flagged as suspected duplicate).
 */
export function isConfirmationRequiredAction(
  action: ChatProposedAction,
): boolean {
  switch (action.type) {
    case "delete_time_block":
    case "delete_academic_course":
    case "delete_academic_deadline":
    case "delete_grade_preset":
    case "delete_tutoring_class":
    case "delete_tutoring_session":
    case "delete_tutoring_lesson_log":
    case "delete_health_log":
    case "collect_tutoring_tuition":
      return true;
    default:
      return false;
  }
}

export function isDestructiveDeleteAction(
  action: ChatProposedAction,
): boolean {
  return action.type.startsWith("delete_");
}

/* ============================================================================
 * Chat HTTP Request & Response Contracts (`/api/chat`)
 * ========================================================================== */

export const ChatHistoryMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1).max(CHAT_MESSAGE_MAX_CHARS),
});

export const ChatImageAttachmentSchema = z.object({
  mimeType: ChatImageMimeTypeSchema,
  base64Data: z
    .string()
    .trim()
    .min(16, "Dữ liệu ảnh quá ngắn")
    .max(
      CHAT_IMAGE_MAX_BASE64_CHARS,
      "Ảnh đính kèm vượt quá giới hạn tối đa ~1.1MB (1.500.000 ký tự base64).",
    )
    .refine(
      (val) => /^[A-Za-z0-9+/=\s]+$/.test(val),
      "Dữ liệu ảnh base64 không hợp lệ.",
    ),
});

export type ChatImageAttachment = z.infer<typeof ChatImageAttachmentSchema>;

export const ChatPingRequestSchema = z.object({
  action: z.literal("ping"),
});

export const ChatTurnRequestSchema = z
  .object({
    action: z.literal("chat").optional(),
    message: z.string().max(CHAT_MESSAGE_MAX_CHARS).default(""),
    history: z
      .array(ChatHistoryMessageSchema)
      .max(CHAT_HISTORY_MAX_MESSAGES)
      .default([]),
    image: ChatImageAttachmentSchema.nullable().optional(),
    minimalMode: z.boolean().optional(),
    context: ChatSsotContextSchema,
  })
  .refine(
    (payload) => payload.message.trim().length > 0 || Boolean(payload.image),
    {
      message: "Cần nhập nội dung tin nhắn hoặc đính kèm ít nhất 1 ảnh.",
      path: ["message"],
    },
  );

export type ChatTurnRequest = z.infer<typeof ChatTurnRequestSchema>;

export const ChatPostBodySchema = z.union([
  ChatPingRequestSchema,
  ChatTurnRequestSchema,
]);

export const CHAT_PROVIDER_PING_CODES = [
  "OK",
  "INVALID_KEY_401",
  "RATE_LIMITED_429",
  "TIMEOUT",
  "UPSTREAM_5XX",
  "NETWORK_ERROR",
] as const;

export const ChatProviderPingCodeSchema = z.enum(CHAT_PROVIDER_PING_CODES);
export type ChatProviderPingCode = z.infer<typeof ChatProviderPingCodeSchema>;

export interface ChatProviderPingResult {
  readonly name: string;
  readonly type: "gemini" | "openai";
  readonly model: string;
  readonly supportsVision: boolean;
  readonly status: ChatProviderPingCode;
  readonly latencyMs: number;
}

export interface ChatStatusResponse {
  readonly ok: true;
  readonly aiConfigured: boolean;
  readonly authenticated: boolean;
  readonly providerCount: number;
  readonly primaryProvider: string | null;
}

export interface ChatPingResponse {
  readonly ok: true;
  readonly action: "ping";
  readonly providers: readonly ChatProviderPingResult[];
  readonly healthyCount: number;
}

export interface ChatAssistantOutput {
  readonly reply: string;
  readonly mood: ChatMood;
  readonly proposedActions: readonly ChatProposedAction[];
  readonly followUpChips: readonly string[];
}

export interface ChatTurnResponse extends ChatAssistantOutput {
  readonly ok: true;
  readonly providerUsed: string;
  readonly modelUsed: string;
  readonly latencyMs: number;
  readonly attemptsUsed: number;
}
