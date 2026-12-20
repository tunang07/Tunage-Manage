import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatProposedAction, ChatSsotContext } from "../shared/contracts";
import {
  buildProposalDraftsWithDedupe,
  classifyHybridExecutionBatch,
} from "../src/features/chat/action-dedupe";
import type { DedupeReferenceData } from "../src/features/chat/action-dedupe";
import {
  applyOfflineFastPathTurn,
  cancelPendingExitOrReset,
  confirmPendingExitOrReset,
  createInitialChatSessionState,
  hasUnsavedProposals,
  markAutoExecutedUndoneInMessages,
  markSelectedDraftsSavedInMessages,
  requestSessionExitOrReset,
  runOneTapBatchSaveWithUndo,
} from "../src/features/chat/chat-session-controller";
import {
  VAUL_SHEET_HANDOFF_DELAY_MS,
  handoffFromChatToGlobalSheet,
} from "../src/features/chat/chat-sheet-coordinator";
import {
  parseOfflineFastPath,
  shouldUseMinimalImageContext,
} from "../src/features/chat/offline-fast-path";
import { maskSensitiveChatText } from "../src/features/chat/privacy-mask";
import { buildProactiveBriefingCards } from "../src/features/chat/proactive-briefing";
import type { LiveChatDataSnapshot } from "../src/features/chat/ssot-context";

const SAMPLE_CONTEXT: Pick<
  ChatSsotContext,
  "todayDateKey" | "tutoringClassesAllowlist" | "coursesAllowlist"
> = {
  todayDateKey: "2026-12-19",
  tutoringClassesAllowlist: [
    {
      id: "cls_minh",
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
      id: "crs_os",
      name: "Hệ điều hành",
      dayOfWeek: 2,
      startTimeHm: "07:30",
      endTimeHm: "10:00",
      room: "B1-302",
      lecturer: "TS. A",
      absentCount: 2,
      maxAllowedAbsences: 3,
    },
  ],
};

const SAMPLE_DEDUPE_REF: DedupeReferenceData = {
  timeBlocks: [
    {
      id: "tb_1",
      dateKey: "2026-12-19",
      startTimeHm: "20:00",
      durationMin: 90,
      title: "Ôn giải tích",
      deletedAt: null,
    },
  ],
  tutoringSessions: [
    {
      id: "ses_1",
      classId: "cls_minh",
      dateKey: "2026-12-20",
      startTimeHm: "18:00",
      durationMin: 90,
      deletedAt: null,
    },
  ],
  deadlines: [],
  snippets: [],
};

describe("4. Frontend TA-Bot: Unsaved Close Guard, Auto-Uncheck Duplicate Cards, 0ms Offline Fast-Path, 1-Tap Save + Undo, Briefing & Privacy", () => {
  it("prevents accidental close or new-chat when unsaved proposal cards exist, and allows close once saved or confirmed", () => {
    const initial = createInitialChatSessionState();
    assert.equal(hasUnsavedProposals(initial.messages), false);

    // No unsaved proposals -> immediate close allowed
    const cleanClose = requestSessionExitOrReset(initial, "close");
    assert.equal(cleanClose.allowedImmediately, true);

    // Run 0ms Offline Fast-Path to populate unsaved proposal cards
    const { nextState: withDrafts, draftsCreated } = applyOfflineFastPathTurn(
      initial,
      "21:00 60p luyện DSA hôm nay",
      SAMPLE_CONTEXT,
      SAMPLE_DEDUPE_REF,
    );
    assert.equal(draftsCreated.length, 1);
    assert.equal(hasUnsavedProposals(withDrafts.messages), true);

    // Attempting to close MUST be blocked & open alertdialog (`pendingConfirmIntent = 'close'`)
    const blockedClose = requestSessionExitOrReset(withDrafts, "close");
    assert.equal(blockedClose.allowedImmediately, false);
    assert.equal(blockedClose.nextState.pendingConfirmIntent, "close");

    // Cancelling dialog keeps session & drafts intact
    const cancelled = cancelPendingExitOrReset(blockedClose.nextState);
    assert.equal(cancelled.pendingConfirmIntent, null);
    assert.equal(hasUnsavedProposals(cancelled.messages), true);

    // Attempting "Cuộc trò chuyện mới" is also blocked & opens alertdialog
    const blockedNew = requestSessionExitOrReset(cancelled, "new_chat");
    assert.equal(blockedNew.allowedImmediately, false);
    assert.equal(blockedNew.nextState.pendingConfirmIntent, "new_chat");

    // Confirming "new_chat" resets conversation cleanly
    const confirmedNew = confirmPendingExitOrReset(blockedNew.nextState);
    assert.equal(confirmedNew.confirmedIntent, "new_chat");
    assert.equal(confirmedNew.nextState.messages.length, 0);

    // Once all drafts in a message are marked saved -> immediate close allowed!
    const botMsg = withDrafts.messages.find((m) => m.role === "assistant")!;
    const savedMessages = markSelectedDraftsSavedInMessages(
      withDrafts.messages,
      botMsg.id,
      new Set(draftsCreated.map((d) => d.draftId)),
    );
    const afterSaveClose = requestSessionExitOrReset(
      { messages: savedMessages, pendingConfirmIntent: null },
      "close",
    );
    assert.equal(afterSaveClose.allowedImmediately, true);
  });

  it("cross-checks duplicates against DB records, flags 'Nghi trùng' and automatically unchecks suspected duplicates", () => {
    const proposals: ChatProposedAction[] = [
      // Duplicate of tb_1 (Ôn giải tích 20:00 today)
      {
        type: "create_time_block",
        title: "Ôn giải tích",
        dateKey: "2026-12-19",
        startTimeHm: "20:00",
        durationMin: 90,
        category: "study",
      },
      // Unique time block
      {
        type: "create_time_block",
        title: "Chạy bộ công viên",
        dateKey: "2026-12-19",
        startTimeHm: "17:00",
        durationMin: 45,
        category: "life",
      },
      // Duplicate of ses_1 (cls_minh 2026-12-20 18:00)
      {
        type: "schedule_tutoring_session",
        classId: "cls_minh",
        dateKey: "2026-12-20",
        startTimeHm: "18:00",
        durationMin: 90,
        mode: "Offline",
        status: "scheduled",
      },
    ];

    const drafts = buildProposalDraftsWithDedupe(proposals, SAMPLE_DEDUPE_REF);
    assert.equal(drafts.length, 3);

    // Draft 0: suspected duplicate -> auto-unchecked!
    assert.equal(drafts[0]?.suspectedDuplicate, true);
    assert.equal(drafts[0]?.selected, false);
    assert.ok(drafts[0]?.duplicateReason);

    // Draft 1: unique -> checked by default!
    assert.equal(drafts[1]?.suspectedDuplicate, false);
    assert.equal(drafts[1]?.selected, true);

    // Draft 2: duplicate tutoring session -> auto-unchecked!
    assert.equal(drafts[2]?.suspectedDuplicate, true);
    assert.equal(drafts[2]?.selected, false);
  });

  it("runs Offline Fast-Path in 0ms without network for time blocks, tutoring sessions & deadlines", () => {
    const t0 = performance.now();
    const parsed = parseOfflineFastPath(
      [
        "19:30 90p ôn tập hệ điều hành ngày mai",
        "dạy bù Minh 18:00 90p online ngày mai",
      ].join("\n"),
      SAMPLE_CONTEXT,
    );
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 50, `Expected near-0ms local parse, took ${elapsedMs}ms`);
    assert.equal(parsed.length, 2);

    assert.equal(parsed[0]?.type, "create_time_block");
    if (parsed[0]?.type === "create_time_block") {
      assert.equal(parsed[0].dateKey, "2026-12-20");
      assert.equal(parsed[0].startTimeHm, "19:30");
      assert.equal(parsed[0].durationMin, 90);
    }

    assert.equal(parsed[1]?.type, "schedule_tutoring_session");
    if (parsed[1]?.type === "schedule_tutoring_session") {
      assert.equal(parsed[1].classId, "cls_minh");
      assert.equal(parsed[1].mode, "Online");
      assert.equal(parsed[1].status, "makeup_pending");
    }

    // Minimal image context helper check
    assert.equal(shouldUseMinimalImageContext("", true), true);
    assert.equal(shouldUseMinimalImageContext("Nhập TKB này", true), true);
    assert.equal(
      shouldUseMinimalImageContext("Phân tích lịch trùng tuần này so với ảnh?", true),
      false,
    );
    assert.equal(shouldUseMinimalImageContext("Nhập TKB", false), false);
  });

  it("commits selected proposals via 1-tap Save and triggers Undo callback reverting the committed batch", async () => {
    const dbRecords: ChatProposedAction[] = [];
    const undoLog: string[] = [];
    let capturedUndoCallback: ((id: string) => void) | null = null;
    let capturedToastMessage = "";
    let capturedUndoId: string | null = null;

    const actionsToSave: ChatProposedAction[] = [
      {
        type: "create_time_block",
        title: "Chạy bộ",
        dateKey: "2026-12-19",
        startTimeHm: "17:00",
        durationMin: 45,
        category: "life",
      },
      {
        type: "create_time_block",
        title: "Code TA-Bot",
        dateKey: "2026-12-19",
        startTimeHm: "21:00",
        durationMin: 60,
        category: "code",
      },
    ];

    const res = await runOneTapBatchSaveWithUndo(actionsToSave, {
      commitBatch: async (items) => {
        dbRecords.push(...items);
        return {
          committedCount: items.length,
          skippedCount: 0,
          undoId: "undo_batch_001",
          affectedTables: ["timeBlocks"],
          summaryLabel: `Đã lưu ${items.length} đề xuất từ TA-Bot`,
        };
      },
      executeUndo: async (undoId) => {
        undoLog.push(undoId);
        dbRecords.length = 0;
        return { ok: true, message: "Đã hoàn tác batch" };
      },
      showUndoToast: (msg, undoId, onUndo) => {
        capturedToastMessage = msg;
        capturedUndoId = undoId;
        capturedUndoCallback = onUndo;
      },
    });

    assert.equal(res.committedCount, 2);
    assert.equal(dbRecords.length, 2);
    assert.equal(capturedUndoId, "undo_batch_001");
    assert.match(capturedToastMessage, /Đã lưu 2 đề xuất/);
    assert.ok(capturedUndoCallback);

    // User clicks "Hoàn tác" on Toast -> batch rolls back cleanly
    capturedUndoCallback!("undo_batch_001");
    assert.deepEqual(undoLog, ["undo_batch_001"]);
    assert.equal(dbRecords.length, 0);
  });

  it("derives 0ms Proactive Briefing cards across all 4 urgent domains, masks sensitive text in Privacy Mode, and delays global sheet handoff by 160ms", async () => {
    const nowDate = new Date("2026-12-19T17:30:00+07:00");
    const snapshot: LiveChatDataSnapshot = {
      todayDateKey: "2026-12-19",
      currentMonthKey: "2026-12",
      nowDate,
      timeBlocks: [],
      vitalsToday: {
        id: "2026-12-19",
        dateKey: "2026-12-19",
        waterMl: 600, // < 1000ml at 17:30 -> triggers health hydration reminder
        caffeineMg: 0,
        sleepHours: 7,
        workoutDone: false,
        focusMinutes: 45,
        streakDays: 5,
        updatedAt: nowDate.getTime(),
        syncStatus: "synced",
        deletedAt: null,
      },
      pomodoro: { status: "idle", label: "", remainingSec: 1500 },
      courses: [
        {
          id: "crs_os",
          code: "IT3070",
          name: "Hệ điều hành",
          dayOfWeek: 2,
          startTimeHm: "07:30",
          endTimeHm: "10:00",
          periodLabel: "Tiết 1-3",
          room: "B1",
          lecturer: "TS. A",
          bringNote: "",
          credits: 3,
          syllabusNote: "",
          attendedCount: 8,
          lastCheckInDateKey: null,
          absentCount: 2,
          maxAllowedAbsences: 3, // 2 >= 3 - 1 -> Absence Guard triggered!
          updatedAt: nowDate.getTime(),
          syncStatus: "synced",
          deletedAt: null,
        },
      ],
      deadlines: [],
      gradePresets: [],
      tutoringClasses: [
        {
          id: "cls_minh",
          studentName: "Minh Anh",
          subject: "Toán 12",
          phone: "0912345678",
          feePerSession: 250_000,
          cycleLength: 8,
          taughtInCycle: 8,
          unpaidAmount: 2_000_000,
          collectedByMonth: {},
          cycleEpoch: 1,
          paymentHistory: [],
          lessonLogs: [],
          understanding: 4,
          nextHomework: "",
          updatedAt: nowDate.getTime(),
          syncStatus: "synced",
          deletedAt: null,
        },
      ],
      tutoringSessions: [
        {
          id: "ses_soon",
          classId: "cls_minh",
          dateKey: "2026-12-19",
          startTimeHm: "18:00", // 30 minutes from 17:30!
          durationMin: 90,
          mode: "Offline",
          status: "scheduled",
          makeupDateTimeLabel: null,
          rescheduledFromDateKey: null,
          topic: "Tích phân",
          sessionNote: "",
          updatedAt: nowDate.getTime(),
          syncStatus: "synced",
          deletedAt: null,
        },
      ],
      flashcards: [],
      snippets: [],
      skillTracks: [],
      readingLinks: [],
    };

    const cards = buildProactiveBriefingCards({
      snapshot,
      pendingSyncCount: 0,
      quarantinedSyncCount: 0,
    });
    assert.equal(cards.length, 4);
    assert.ok(cards.some((c) => c.category === "tutoring_upcoming"));
    assert.ok(cards.some((c) => c.category === "tutoring_tuition"));
    assert.ok(cards.some((c) => c.category === "academics_urgent"));
    assert.ok(cards.some((c) => c.category === "health_data_safety"));

    // Privacy mode masking
    const masked = maskSensitiveChatText(
      "Thu 2.000.000đ từ SĐT 0912345678, ăn trưa 45k",
      true,
    );
    assert.ok(!masked.includes("2.000.000"));
    assert.ok(!masked.includes("0912345678"));
    assert.ok(!masked.includes("45k"));

    // 160ms Anti-Vaul-Deadlock handoff verification
    const order: string[] = [];
    const start = Date.now();
    await new Promise<void>((resolve) => {
      handoffFromChatToGlobalSheet(
        () => order.push("close_chat"),
        () => {
          order.push("open_target");
          resolve();
        },
      );
    });
    const delayElapsed = Date.now() - start;
    assert.deepEqual(order, ["close_chat", "open_target"]);
    assert.ok(
      delayElapsed >= VAUL_SHEET_HANDOFF_DELAY_MS - 20,
      `Expected >= ~${VAUL_SHEET_HANDOFF_DELAY_MS}ms delay, got ${delayElapsed}ms`,
    );
  });

  it("enforces Hybrid Auto-Execution policy: auto-runs safe <=5 adds/edits/utilities, holds deletes/tuition/duplicates, and holds >5 bulk batches for 1-tap review", () => {
    // Case 1: Safe small batch (<= 5) -> all auto-execute
    const safeDrafts = buildProposalDraftsWithDedupe(
      [
        {
          type: "log_hydration",
          drinkType: "water",
          volumeMl: 300,
        },
        {
          type: "update_time_block",
          blockId: "tb_1",
          completed: true,
        },
        {
          type: "control_pomodoro",
          command: "start",
          durationMin: 25,
        },
      ],
      SAMPLE_DEDUPE_REF,
    );
    const safeSplit = classifyHybridExecutionBatch(safeDrafts);
    assert.equal(safeSplit.heldForLargeBatch, false);
    assert.equal(safeSplit.autoExecuteDrafts.length, 3);
    assert.equal(safeSplit.confirmDrafts.length, 0);

    // Case 2: Mixed small batch (<= 5) -> safe actions auto-run, delete + tuition + duplicate stay pending
    const mixedDrafts = buildProposalDraftsWithDedupe(
      [
        {
          type: "log_workout",
          activityType: "run",
          durationMin: 30,
          intensity: "moderate",
        },
        {
          type: "delete_time_block",
          blockId: "tb_1",
          title: "Ôn giải tích",
        },
        {
          type: "collect_tutoring_tuition",
          classId: "cls_minh",
          studentName: "Minh Anh",
          amountPreview: 2_000_000,
        },
        // Suspected duplicate of tb_1 (Ôn giải tích 20:00 2026-12-19)
        {
          type: "create_time_block",
          title: "Ôn giải tích",
          dateKey: "2026-12-19",
          startTimeHm: "20:00",
          durationMin: 90,
          category: "study",
        },
      ],
      SAMPLE_DEDUPE_REF,
    );
    const mixedSplit = classifyHybridExecutionBatch(mixedDrafts);
    assert.equal(mixedSplit.heldForLargeBatch, false);
    assert.equal(mixedSplit.autoExecuteDrafts.length, 1);
    assert.equal(mixedSplit.autoExecuteDrafts[0]?.action.type, "log_workout");
    assert.equal(mixedSplit.confirmDrafts.length, 3);
    assert.deepEqual(
      mixedSplit.confirmDrafts.map((d) => d.action.type),
      ["delete_time_block", "collect_tutoring_tuition", "create_time_block"],
    );

    // Case 3: Large batch (> 5 actions) -> ALL held for 1-tap review (`heldForLargeBatch: true`)
    const largeDrafts = buildProposalDraftsWithDedupe(
      Array.from({ length: 6 }, (_, i) => ({
        type: "create_time_block" as const,
        title: `Ôn tập chương ${i + 1}`,
        dateKey: "2026-12-21",
        startTimeHm: `${String(8 + i).padStart(2, "0")}:00`,
        durationMin: 45,
        category: "study" as const,
      })),
      SAMPLE_DEDUPE_REF,
    );
    const largeSplit = classifyHybridExecutionBatch(largeDrafts);
    assert.equal(largeSplit.heldForLargeBatch, true);
    assert.equal(largeSplit.autoExecuteDrafts.length, 0);
    assert.equal(largeSplit.confirmDrafts.length, 6);

    // Case 4: markAutoExecutedUndoneInMessages updates only the targeted message
    const msgs = markAutoExecutedUndoneInMessages(
      [
        {
          id: "msg_bot_1",
          role: "assistant",
          content: "Đã ghi nhận 300ml nước.",
          createdAt: Date.now(),
          autoExecutedUndoId: "undo_auto_1",
          autoExecutedUndone: false,
          drafts: safeDrafts.map((d) => ({ ...d, saved: true, autoExecuted: true })),
        },
      ],
      "msg_bot_1",
    );
    assert.equal(msgs[0]?.autoExecutedUndone, true);
  });
});
