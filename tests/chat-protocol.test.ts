import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatSsotContext } from "../shared/contracts";
import {
  buildGroundedSystemPrompt,
  extractJsonObjectFromText,
  parseAndValidateChatOutput,
} from "../server/domain/chatProtocol";

function createSampleContext(): ChatSsotContext {
  return {
    nowIso: "2026-12-19T14:00:00+07:00",
    timezone: "Asia/Ho_Chi_Minh",
    todayDateKey: "2026-12-19",
    currentMonthKey: "2026-12",
    activeTab: "tutoring",
    tutoringClassesAllowlist: [
      {
        id: "cls_real_minh_01",
        studentName: "Minh Anh",
        subject: "Toán 12",
        feePerSession: 250_000,
        cycleLength: 8,
        taughtInCycle: 8,
        unpaidAmount: 2_000_000,
        mode: "Offline",
      },
    ],
    coursesAllowlist: [
      {
        id: "crs_real_os_01",
        name: "Hệ điều hành",
        dayOfWeek: 2,
        startTimeHm: "07:30",
        endTimeHm: "10:00",
        room: "B1-302",
        lecturer: "TS. Nguyễn Văn A",
        absentCount: 2,
        maxAllowedAbsences: 3,
      },
    ],
    timeBlockCategoriesAllowlist: ["study", "code", "tutoring", "life"],
    snippetTechTagsAllowlist: [
      "TypeScript",
      "React/PWA",
      "SQL/Backend",
      "Rust",
      "DSA",
    ],
    freeSlots14d: [
      {
        dateKey: "2026-12-20",
        startTimeHm: "14:00",
        endTimeHm: "17:00",
        durationMin: 180,
      },
    ],
    scheduleConflicts: [],
    routine: {
      timeBlocks7d: [
        {
          id: "tb_real_01",
          dateKey: "2026-12-19",
          startTimeHm: "20:00",
          durationMin: 90,
          title: "Ôn tập OS",
          category: "study",
          completed: false,
        },
      ],
    },
    tutoring: {
      sessions14d: [
        {
          id: "ses_real_01",
          classId: "cls_real_minh_01",
          studentName: "Minh Anh",
          dateKey: "2026-12-19",
          startTimeHm: "18:00",
          durationMin: 90,
          mode: "Offline",
          status: "makeup_pending",
          topic: "Tích phân",
        },
      ],
      tuitionDueClassIds: ["cls_real_minh_01"],
      monthCollectedRevenue: 4_000_000,
      totalUnpaidTuition: 2_000_000,
    },
  };
}

describe("2. ChatProtocol: Anti-Injection Prompt, 3-Layer JSON Extraction, Dynamic Allowlist Fallback & Nullish Soft Handling", () => {
  it("injects Prompt Injection defense and real SSOT allowlists into System Prompt", () => {
    const ctx = createSampleContext();
    const prompt = buildGroundedSystemPrompt(ctx);
    assert.ok(prompt.includes("DỮ LIỆU THÔ KHÔNG ĐÁNG TIN CẬY"));
    assert.ok(prompt.includes("cls_real_minh_01"));
    assert.ok(prompt.includes("crs_real_os_01"));
    assert.ok(prompt.includes("freeSlots14d"));
  });

  it("extracts JSON across all 3 layers: direct JSON, markdown fenced ```json, and outer prose with strings containing braces & escaped quotes", () => {
    // Layer 1: Direct JSON
    const layer1 = extractJsonObjectFromText('{"reply":"Trực tiếp","mood":"idle"}');
    assert.equal(layer1?.reply, "Trực tiếp");

    // Layer 2: Markdown fence
    const layer2 = extractJsonObjectFromText(
      'Dưới đây là kết quả:\n```json\n{"reply":"Trong fence","mood":"happy","proposedActions":[]}\n```\nChúc bạn học tốt!',
    );
    assert.equal(layer2?.reply, "Trong fence");

    // Layer 3: Balanced `{ ... }` scanner with nested braces & escaped quotes inside strings
    const trickyProse =
      'Lời mở đầu không phải JSON...\n{"reply":"Code mẫu: \\"{ a: { b: 1 } }\\" đã sẵn sàng!","mood":"happy","proposedActions":[{"type":"create_time_block","title":"Ôn \\"DSA\\"","dateKey":"2026-12-19","startTimeHm":"19:00","durationMin":60,"category":"code"}]} phần đuôi dư thừa.';
    const layer3 = extractJsonObjectFromText(trickyProse);
    assert.ok(layer3);
    assert.match(String(layer3.reply), /\{ a: \{ b: 1 \} \}/);
    assert.equal((layer3.proposedActions as unknown[]).length, 1);
  });

  it("dynamically falls back hallucinated allowlist IDs to valid context IDs (0 hardcoded IDs) and drops actions when allowlist is empty", () => {
    const ctx = createSampleContext();
    const llmRaw = JSON.stringify({
      reply: "Mình đã xếp lịch cho bạn!",
      mood: "happy",
      proposedActions: [
        {
          type: "schedule_tutoring_session",
          classId: "HALLUCINATED_CLASS_999",
          dateKey: "2026-12-20",
          startTimeHm: "15:00",
          durationMin: 90,
          mode: "Online",
          status: "makeup_pending",
          topic: "Ôn đề",
        },
        {
          type: "create_academic_deadline",
          courseId: "HALLUCINATED_COURSE_888",
          kind: "exam",
          title: "Thi cuối kỳ OS",
          dueDateIso: "2026-12-25T08:00:00+07:00",
          subtasks: ["B1", "B2", "B3", "B4", "B5", "B6", "B7_SHOULD_TRIM"],
        },
      ],
      followUpChips: ["Xem lịch ngày mai"],
    });

    const parsed = parseAndValidateChatOutput(llmRaw, ctx);
    assert.equal(parsed.proposedActions.length, 2);

    const tutoringAction = parsed.proposedActions[0];
    assert.equal(tutoringAction?.type, "schedule_tutoring_session");
    if (tutoringAction?.type === "schedule_tutoring_session") {
      assert.equal(tutoringAction.classId, "cls_real_minh_01");
    }

    const deadlineAction = parsed.proposedActions[1];
    assert.equal(deadlineAction?.type, "create_academic_deadline");
    if (deadlineAction?.type === "create_academic_deadline") {
      assert.equal(deadlineAction.courseId, "crs_real_os_01");
      assert.equal(deadlineAction.subtasks.length, 6);
    }

    // Empty allowlist -> drops actions cleanly without inventing hardcoded IDs
    const emptyCtx: ChatSsotContext = {
      ...ctx,
      tutoringClassesAllowlist: [],
      coursesAllowlist: [],
    };
    const parsedEmpty = parseAndValidateChatOutput(llmRaw, emptyCtx);
    assert.equal(parsedEmpty.proposedActions.length, 0);
  });

  it("handles nullish optional fields from LLM without dropping valid proposedActions and enforces business invariants", () => {
    const ctx = createSampleContext();
    const llmWithNulls = JSON.stringify({
      reply: null,
      mood: null,
      followUpChips: null,
      proposedActions: [
        // Valid time block
        {
          type: "create_time_block",
          title: "Ôn giải thuật",
          dateKey: "2026-12-19",
          startTimeHm: "19:30",
          durationMin: 90,
          category: "code",
        },
        // Invalid time block (missing startTimeHm) -> dropped
        {
          type: "create_time_block",
          title: "Lỗi giờ",
          dateKey: "2026-12-19",
          startTimeHm: "99:99",
          durationMin: 60,
          category: "study",
        },
        // Invalid reschedule (source === destination) -> dropped
        {
          type: "reschedule_schedule_item",
          itemKind: "time_block",
          itemId: "tb_real_01",
          fromDateKey: "2026-12-19",
          fromStartTimeHm: "20:00",
          toDateKey: "2026-12-19",
          toStartTimeHm: "20:00",
        },
        // Valid reschedule (different destination)
        {
          type: "reschedule_schedule_item",
          itemKind: "time_block",
          itemId: "tb_real_01",
          fromDateKey: "2026-12-19",
          fromStartTimeHm: "20:00",
          toDateKey: "2026-12-20",
          toStartTimeHm: "14:30",
        },
      ],
    });

    const parsed = parseAndValidateChatOutput(llmWithNulls, ctx);
    assert.ok(parsed.reply.length > 0);
    assert.equal(parsed.proposedActions.length, 2);
    assert.equal(parsed.proposedActions[0]?.type, "create_time_block");
    if (parsed.proposedActions[0]?.type === "create_time_block") {
      assert.equal(parsed.proposedActions[0].category, "code");
    }
    assert.equal(parsed.proposedActions[1]?.type, "reschedule_schedule_item");

    // Plain non-JSON response -> graceful fallback (never throws)
    const plainFallback = parseAndValidateChatOutput(
      "Hôm nay bạn đã uống 1.500 ml nước và tập trung 90 phút.",
      ctx,
    );
    assert.equal(
      plainFallback.reply,
      "Hôm nay bạn đã uống 1.500 ml nước và tập trung 90 phút.",
    );
    assert.deepEqual(plainFallback.proposedActions, []);
  });

  it("parses and validates full official university timetable actions (upsert_academic_course, delete_academic_course, create_tutoring_class)", () => {
    const ctx = createSampleContext();
    const llmTimetable = JSON.stringify({
      reply: "Mình đã nhập toàn bộ thời khóa biểu chính thức cho bạn!",
      mood: "happy",
      proposedActions: [
        {
          type: "upsert_academic_course",
          code: "INT2204",
          name: "Lập trình hướng đối tượng",
          dayOfWeek: "Thứ 2",
          startTimeHm: "07:00",
          endTimeHm: "09:40",
          periodLabel: "Tiết 1–3",
          room: "302-G2",
          lecturer: "TS. Nguyễn Văn A",
          bringNote: "Lớp K68-CNTT1",
          credits: 3,
          maxAllowedAbsences: 3,
        },
        {
          type: "upsert_academic_course",
          courseId: "crs_real_os_01",
          code: "INT2203",
          name: "Cấu trúc dữ liệu & Giải thuật",
          dayOfWeek: 3,
          startTimeHm: "09:50",
          endTimeHm: "11:35",
          periodLabel: "Tiết 4–5",
          room: "405-E3",
          lecturer: "PGS. Lê B",
          bringNote: "Cập nhật phòng mới",
          credits: 4,
          maxAllowedAbsences: 3,
        },
        {
          type: "delete_academic_course",
          courseId: "crs_real_os_01",
          courseName: "Hệ điều hành",
          reason: "Thay TKB mới",
        },
        {
          type: "delete_academic_course",
          courseId: "crs_fake_999",
          courseName: "Môn bịa",
        },
        {
          type: "create_tutoring_class",
          studentName: "Bảo An",
          subject: "Toán 10",
          feePerSession: 220000,
          cycleLength: 8,
          mode: "Online",
          dayOfWeek: "Thứ 5",
          startTimeHm: "19:30",
          durationMin: 90,
        },
      ],
      followUpChips: ["Kiểm tra trùng lịch"],
    });

    const parsed = parseAndValidateChatOutput(llmTimetable, ctx);
    // Fake delete dropped -> 4 valid actions remain
    assert.equal(parsed.proposedActions.length, 4);

    const a0 = parsed.proposedActions[0];
    assert.equal(a0?.type, "upsert_academic_course");
    if (a0?.type === "upsert_academic_course") {
      assert.equal(a0.courseId, undefined);
      assert.equal(a0.code, "INT2204");
      assert.equal(a0.dayOfWeek, 1); // Thứ 2 -> ISO 1
      assert.equal(a0.room, "302-G2");
      assert.equal(a0.lecturer, "TS. Nguyễn Văn A");
    }

    const a1 = parsed.proposedActions[1];
    assert.equal(a1?.type, "upsert_academic_course");
    if (a1?.type === "upsert_academic_course") {
      assert.equal(a1.courseId, "crs_real_os_01");
      assert.equal(a1.dayOfWeek, 3);
      assert.equal(a1.room, "405-E3");
    }

    const a2 = parsed.proposedActions[2];
    assert.equal(a2?.type, "delete_academic_course");
    if (a2?.type === "delete_academic_course") {
      assert.equal(a2.courseId, "crs_real_os_01");
    }

    const a3 = parsed.proposedActions[3];
    assert.equal(a3?.type, "create_tutoring_class");
    if (a3?.type === "create_tutoring_class") {
      assert.equal(a3.studentName, "Bảo An");
      assert.equal(a3.dayOfWeek, 4); // Thứ 5 -> ISO 4
      assert.equal(a3.feePerSession, 220000);
    }
  });

  it("parses and strictly validates Full-CRUD & utility actions across all 4 pillars while rejecting hallucinated target IDs", () => {
    const baseCtx = createSampleContext();
    const richCtx: ChatSsotContext = {
      ...baseCtx,
      tutoringClassesAllowlist: [
        {
          ...baseCtx.tutoringClassesAllowlist[0]!,
          recentLessonLogs: [
            {
              id: "log_real_01",
              dateKey: "2026-12-18",
              topic: "Nguyên hàm",
              understanding: 4,
            },
          ],
        },
      ],
      routine: {
        ...baseCtx.routine,
        timeBlocks7d: baseCtx.routine!.timeBlocks7d,
        dailyVitals: {
          waterMl: 1200,
          caffeineMg: 95,
          sleepHours: 7,
          workoutDone: true,
          focusMinutes: 50,
          streakDays: 4,
          recentDrinkLogs: [
            {
              id: "hyd_real_01",
              timeHm: "08:30",
              drinkType: "coffee",
              volumeMl: 250,
            },
          ],
          recentWorkoutLogs: [
            {
              id: "wk_real_01",
              activityType: "run",
              durationMin: 30,
              intensity: "moderate",
            },
          ],
        },
      },
      academics: {
        absenceAlertCourseIds: ["crs_real_os_01"],
        upcomingDeadlines: [
          {
            id: "dl_real_01",
            courseId: "crs_real_os_01",
            courseName: "Hệ điều hành",
            kind: "assignment",
            title: "Lab 3 Scheduler",
            dueDateIso: "2026-12-22T23:59:00+07:00",
            priority: "high",
            status: "pending",
            subtasksDone: 0,
            subtasksTotal: 1,
          },
        ],
        gradeSimPresets: [
          {
            id: "gpa_real_01",
            courseId: "crs_real_os_01",
            courseName: "Hệ điều hành",
            credits: 3,
            weightAttendance: 10,
            weightMidterm: 30,
            weightFinal: 60,
            scoreAttendance: 9,
            scoreMidterm: 8,
            scoreFinalMock: 8.5,
          },
        ],
      },
    };

    const prompt = buildGroundedSystemPrompt(richCtx);
    assert.ok(prompt.includes("CÓ TOÀN QUYỀN thực thi **THÊM + SỬA + XÓA**"));
    assert.ok(prompt.includes("dl_real_01"));
    assert.ok(prompt.includes("gpa_real_01"));

    const llmFullCrud = JSON.stringify({
      reply: "Mình đã thực thi đủ các thao tác thêm, sửa, xóa và tiện ích!",
      mood: "happy",
      proposedActions: [
        // 1. Valid update_time_block
        {
          type: "update_time_block",
          blockId: "tb_real_01",
          title: "Ôn OS chuyên sâu",
          startTimeHm: "19h30",
          completed: true,
        },
        // Fake update_time_block -> MUST drop
        {
          type: "update_time_block",
          blockId: "tb_FAKE_999",
          title: "Không được chạy",
        },
        // 2. Valid delete_time_block
        {
          type: "delete_time_block",
          blockId: "tb_real_01",
          title: "Ôn tập OS",
          reason: "Đổi kế hoạch",
        },
        // 3. Valid record_course_attendance
        {
          type: "record_course_attendance",
          courseId: "crs_real_os_01",
          status: "attended",
        },
        // 4. Valid update_academic_deadline
        {
          type: "update_academic_deadline",
          deadlineId: "dl_real_01",
          status: "completed",
          priority: "high",
        },
        // 5. Valid delete_academic_deadline
        {
          type: "delete_academic_deadline",
          deadlineId: "dl_real_01",
          title: "Lab 3 Scheduler",
        },
        // Fake delete_academic_deadline -> MUST drop
        {
          type: "delete_academic_deadline",
          deadlineId: "dl_FAKE_999",
          title: "Deadline bịa",
        },
        // 6. Valid upsert_grade_preset
        {
          type: "upsert_grade_preset",
          presetId: "gpa_real_01",
          courseId: "crs_real_os_01",
          courseName: "Hệ điều hành",
          scoreMidterm: 9.0,
        },
        // 7. Valid delete_grade_preset
        {
          type: "delete_grade_preset",
          presetId: "gpa_real_01",
          courseName: "Hệ điều hành",
        },
        // 8. Valid update_tutoring_class (Vietnamese money coercion "300k")
        {
          type: "update_tutoring_class",
          classId: "cls_real_minh_01",
          feePerSession: "300k",
          nextHomework: "Làm đề 5",
        },
        // 9. Valid delete_tutoring_class
        {
          type: "delete_tutoring_class",
          classId: "cls_real_minh_01",
          studentName: "Minh Anh",
        },
        // 10. Valid update_tutoring_session
        {
          type: "update_tutoring_session",
          sessionId: "ses_real_01",
          mode: "Online",
          topic: "Tích phân từng phần",
        },
        // 11. Valid complete_tutoring_session
        {
          type: "complete_tutoring_session",
          sessionId: "ses_real_01",
        },
        // 12. Valid delete_tutoring_session
        {
          type: "delete_tutoring_session",
          sessionId: "ses_real_01",
          label: "Minh Anh 18:00",
        },
        // 13. Valid collect_tutoring_tuition
        {
          type: "collect_tutoring_tuition",
          classId: "cls_real_minh_01",
          amountPreview: "2tr",
          note: "Chuyển khoản mẹ bé",
        },
        // 14. Valid save_tutoring_lesson_log
        {
          type: "save_tutoring_lesson_log",
          classId: "cls_real_minh_01",
          dateKey: "2026-12-19",
          topic: "Tích phân",
          understanding: 5,
          homework: "5 bài trang 42",
        },
        // 15. Valid delete_tutoring_lesson_log
        {
          type: "delete_tutoring_lesson_log",
          classId: "cls_real_minh_01",
          logId: "log_real_01",
        },
        // Fake lesson log delete -> MUST drop
        {
          type: "delete_tutoring_lesson_log",
          classId: "cls_real_minh_01",
          logId: "log_FAKE_999",
        },
        // 16. Valid log_hydration
        {
          type: "log_hydration",
          drinkType: "cà phê",
          volumeMl: 250,
        },
        // 17. Valid log_sleep
        {
          type: "log_sleep",
          sleepHours: 7.5,
          bedtimeHm: "23:30",
          wakeHm: "07:00",
        },
        // 18. Valid log_workout
        {
          type: "log_workout",
          activityType: "chạy bộ",
          durationMin: 40,
          intensity: "intense",
        },
        // 19. Valid delete_health_log
        {
          type: "delete_health_log",
          logKind: "hydration",
          logId: "hyd_real_01",
        },
        // Fake health log delete -> MUST drop
        {
          type: "delete_health_log",
          logKind: "workout",
          logId: "wk_FAKE_999",
        },
        // 20. Valid control_pomodoro
        {
          type: "control_pomodoro",
          command: "start",
          durationMin: 45,
          focusLabel: "Deep work Tanage",
        },
        // 21. Valid update_app_settings
        {
          type: "update_app_settings",
          theme: "light",
          waterGoalMl: 2800,
          privacyMode: true,
        },
        // 22. Valid navigate_app
        {
          type: "navigate_app",
          tab: "tutoring",
          subTab: "classes",
        },
      ],
    });

    const parsed = parseAndValidateChatOutput(llmFullCrud, richCtx);
    assert.equal(parsed.proposedActions.length, 22);

    const byType = new Map(parsed.proposedActions.map((a) => [a.type, a]));
    const updTb = byType.get("update_time_block");
    assert.ok(updTb && updTb.type === "update_time_block");
    assert.equal(updTb.startTimeHm, "19:30");
    assert.equal(updTb.completed, true);

    const updCls = byType.get("update_tutoring_class");
    assert.ok(updCls && updCls.type === "update_tutoring_class");
    assert.equal(updCls.feePerSession, 300_000);

    const collect = byType.get("collect_tutoring_tuition");
    assert.ok(collect && collect.type === "collect_tutoring_tuition");
    assert.equal(collect.amountPreview, 2_000_000);

    const hyd = byType.get("log_hydration");
    assert.ok(hyd && hyd.type === "log_hydration");
    assert.equal(hyd.drinkType, "coffee");

    const wk = byType.get("log_workout");
    assert.ok(wk && wk.type === "log_workout");
    assert.equal(wk.activityType, "run");

    const pomo = byType.get("control_pomodoro");
    assert.ok(pomo && pomo.type === "control_pomodoro");
    assert.equal(pomo.durationMin, 45);

    const nav = byType.get("navigate_app");
    assert.ok(nav && nav.type === "navigate_app");
    assert.equal(nav.tab, "tutoring");
  });

  it("allows up to 50 proposed actions in a single bulk timetable/schedule batch", () => {
    const ctx = createSampleContext();
    const bulkActions = Array.from({ length: 55 }, (_, i) => ({
      type: "create_time_block",
      title: `Task ${i + 1}`,
      dateKey: "2026-12-20",
      startTimeHm: `${String(6 + (i % 16)).padStart(2, "0")}:00`,
      durationMin: 30,
      category: "study",
    }));

    const parsed = parseAndValidateChatOutput(
      JSON.stringify({
        reply: "Nhập lịch hàng loạt",
        mood: "happy",
        proposedActions: bulkActions,
      }),
      ctx,
    );
    assert.equal(parsed.proposedActions.length, 50);
  });
});
