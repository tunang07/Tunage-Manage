import Dexie from "dexie";
import { enqueueOutboxOp, recordUndoEntry } from "@/db/journal-ops";
import { createDefaultDailyVitalsRecord } from "@/db/seed";
import { APP_META_KEYS, db, nowSynced, toPlainPayload } from "@/db/tanage-db";
import type {
  DailySnapshotRecord,
  DailyVitalsRecord,
  TimeBlockRecord,
  WeeklyReportRecord,
} from "@/db/tanage-db";
import {
  addDaysToDateKey,
  formatMinutesToHm,
  getCurrentTimeMinutesVN,
  getDayOfWeekFromDateKey,
  getMondayWeekDateKeys,
  getMonthKeyFromDateKey,
  getTodayDateKeyVN,
  parseHmToMinutes,
} from "@/lib/date-vn";
import { createSafeId } from "@/lib/safe-id";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { isQuotaExceededError, storageGuard } from "@/sync/storage-guard";
import type {
  DayOfWeek,
  FocusContextKind,
  FocusSessionEntry,
  HydrationDrinkType,
  HydrationLogEntry,
  SleepFeeling,
  SleepLateReason,
  TimeBlockCategory,
  UnderstandingLevel,
  WorkoutActivityType,
  WorkoutIntensity,
  WorkoutLogEntry,
} from "@/types/domain";

export interface RoutineOverviewData {
  readonly dateKey: string;
  readonly monthKey: string;
  readonly timeBlocks: readonly TimeBlockRecord[];
  readonly allTimeBlocks: readonly TimeBlockRecord[];
  readonly vitals: DailyVitalsRecord;
  readonly recentVitals: readonly DailyVitalsRecord[];
}

export interface AddTimeBlockInput {
  readonly dateKey: string;
  readonly startTimeHm: string;
  readonly durationMin: number;
  readonly title: string;
  readonly category: TimeBlockCategory;
  readonly note?: string;
  readonly recurrenceDays?: readonly DayOfWeek[];
  readonly recurringTemplateId?: string;
}

export interface UpdateTimeBlockPatch {
  readonly dateKey?: string;
  readonly startTimeHm?: string;
  readonly durationMin?: number;
  readonly title?: string;
  readonly category?: TimeBlockCategory;
  readonly note?: string;
  readonly completed?: boolean;
  readonly recurrenceDays?: readonly DayOfWeek[];
}

export interface LogHydrationInput {
  readonly dateKey: string;
  readonly drinkType: HydrationDrinkType;
  readonly volumeMl: number;
}

export interface LogSleepInput {
  readonly dateKey: string;
  readonly sleepHours: number;
  readonly bedtimeHm?: string;
  readonly wakeHm?: string;
  readonly quality?: UnderstandingLevel;
  readonly feeling?: SleepFeeling;
  readonly lateReason?: SleepLateReason | null;
}

export interface LogWorkoutInput {
  readonly dateKey: string;
  readonly activityType: WorkoutActivityType;
  readonly durationMin: number;
  readonly intensity: WorkoutIntensity;
  readonly note?: string;
}

export interface FocusCreditContext {
  readonly contextKind: FocusContextKind;
  readonly contextId?: string;
  readonly contextLabel: string;
}

export interface RepoMutationResult<T> {
  readonly data: T;
  readonly undoId: string | null;
}

export const DRINK_TYPE_META: Readonly<
  Record<
    HydrationDrinkType,
    {
      readonly label: string;
      readonly hydrationFactor: number;
      readonly caffeinePer100ml: number;
    }
  >
> = {
  water: { label: "Nước lọc", hydrationFactor: 1.0, caffeinePer100ml: 0 },
  electrolyte: { label: "Điện giải", hydrationFactor: 1.1, caffeinePer100ml: 0 },
  milk: { label: "Sữa", hydrationFactor: 1.05, caffeinePer100ml: 0 },
  tea: { label: "Trà", hydrationFactor: 0.9, caffeinePer100ml: 20 },
  coffee: { label: "Cà phê", hydrationFactor: 0.8, caffeinePer100ml: 60 },
};

function handleWriteError(error: unknown): never {
  if (isQuotaExceededError(error)) {
    storageGuard.reportQuotaError(error);
  }
  throw error;
}

function getCurrentTimeHmVN(nowMs = Date.now()): string {
  const vn = new Date(nowMs + 7 * 60 * 60 * 1000);
  return `${String(vn.getUTCHours()).padStart(2, "0")}:${String(vn.getUTCMinutes()).padStart(2, "0")}`;
}

export const routineRepo = {
  async readTimeBlocksByDate(dateKey: string): Promise<TimeBlockRecord[]> {
    return db.timeBlocks
      .where("[dateKey+order]")
      .between([dateKey, Dexie.minKey], [dateKey, Dexie.maxKey])
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readAllTimeBlocks(): Promise<TimeBlockRecord[]> {
    return db.timeBlocks
      .orderBy("[dateKey+order]")
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async readDailyVitals(dateKey: string): Promise<DailyVitalsRecord> {
    const found = await db.dailyVitals.get(dateKey);
    if (!found || found.deletedAt !== null) {
      return createDefaultDailyVitalsRecord(dateKey);
    }
    return {
      ...createDefaultDailyVitalsRecord(dateKey, found.updatedAt),
      ...found,
      caffeineMg: found.caffeineMg ?? 0,
      drinkLogs: found.drinkLogs ?? [],
      workoutLogs: found.workoutLogs ?? [],
      focusSessions: found.focusSessions ?? [],
    };
  },

  async readAllDailyVitals(): Promise<DailyVitalsRecord[]> {
    const rows = await db.dailyVitals
      .orderBy("dateKey")
      .filter((r) => r.deletedAt === null)
      .toArray();
    return rows.map((row) => ({
      ...createDefaultDailyVitalsRecord(row.dateKey, row.updatedAt),
      ...row,
      caffeineMg: row.caffeineMg ?? 0,
      drinkLogs: row.drinkLogs ?? [],
      workoutLogs: row.workoutLogs ?? [],
      focusSessions: row.focusSessions ?? [],
    }));
  },

  async readRoutineOverview(dateKey: string): Promise<RoutineOverviewData> {
    const monthKey = getMonthKeyFromDateKey(dateKey);
    const [timeBlocks, allTimeBlocks, vitals, allVitals] = await Promise.all([
      this.readTimeBlocksByDate(dateKey),
      this.readAllTimeBlocks(),
      this.readDailyVitals(dateKey),
      this.readAllDailyVitals(),
    ]);
    const recentVitals = allVitals.slice(-14);
    return {
      dateKey,
      monthKey,
      timeBlocks,
      allTimeBlocks,
      vitals,
      recentVitals,
    };
  },

  async addTimeBlock(
    input: AddTimeBlockInput,
  ): Promise<RepoMutationResult<TimeBlockRecord>> {
    try {
      const now = nowSynced();
      const blockId = createSafeId("tb");
      const cleanRecurrence =
        input.recurrenceDays && input.recurrenceDays.length > 0
          ? [...new Set(input.recurrenceDays)].sort((a, b) => a - b)
          : undefined;

      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const sameDayBlocks = await db.timeBlocks
            .where("[dateKey+order]")
            .between(
              [input.dateKey, Dexie.minKey],
              [input.dateKey, Dexie.maxKey],
            )
            .filter((b) => b.deletedAt === null)
            .toArray();

          const maxOrder = sameDayBlocks.reduce(
            (acc, item) => Math.max(acc, item.order),
            -1,
          );

          const record: TimeBlockRecord = {
            id: blockId,
            dateKey: input.dateKey,
            order: maxOrder + 1,
            startTimeHm: input.startTimeHm,
            durationMin: Math.max(
              15,
              Math.min(480, Math.round(input.durationMin)),
            ),
            title: input.title.trim(),
            category: input.category,
            completed: false,
            note: input.note?.trim() || undefined,
            ...(cleanRecurrence ? { recurrenceDays: cleanRecurrence } : {}),
            ...(input.recurringTemplateId
              ? { recurringTemplateId: input.recurringTemplateId }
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
          const undoId = await recordUndoEntry({
            label: `Thêm khung giờ: ${record.title}`,
            patches: [
              {
                kind: "create_inverse",
                table: "timeBlocks",
                entityId: blockId,
              },
            ],
          });

          return { data: record, undoId };
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  /**
   * Materializes weekly recurring personal timeBlocks into the current ISO week
   * without duplicating existing instances (idempotent per Monday week key).
   */
  async materializeRecurringTimeBlocksForWeek(
    referenceDateKey = getTodayDateKeyVN(),
  ): Promise<number> {
    try {
      const weekDates = getMondayWeekDateKeys(referenceDateKey);
      const mondayKey = weekDates[0] ?? referenceDateKey;
      const metaRow = await db.appMeta.get(
        APP_META_KEYS.TIMEBLOCK_LAST_MATERIALIZED_WEEK,
      );
      const allBlocks = await this.readAllTimeBlocks();
      const templates = allBlocks.filter(
        (b) =>
          b.recurrenceDays &&
          b.recurrenceDays.length > 0 &&
          !b.recurringTemplateId,
      );

      if (templates.length === 0) {
        if (metaRow?.value !== mondayKey) {
          await db.appMeta.put({
            key: APP_META_KEYS.TIMEBLOCK_LAST_MATERIALIZED_WEEK,
            value: mondayKey,
          });
        }
        return 0;
      }

      const now = nowSynced();
      let created = 0;

      await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.appMeta],
        async () => {
          for (const tmpl of templates) {
            const days = tmpl.recurrenceDays ?? [];
            for (const dateKey of weekDates) {
              const dow = getDayOfWeekFromDateKey(dateKey);
              if (!days.includes(dow)) continue;
              if (dateKey === tmpl.dateKey) continue;

              const exists = allBlocks.some(
                (b) =>
                  b.dateKey === dateKey &&
                  (b.recurringTemplateId === tmpl.id ||
                    (b.title === tmpl.title && b.startTimeHm === tmpl.startTimeHm)),
              );
              if (exists) continue;

              const instanceId = createSafeId("tbr");
              const instance: TimeBlockRecord = {
                id: instanceId,
                dateKey,
                order: tmpl.order,
                startTimeHm: tmpl.startTimeHm,
                durationMin: tmpl.durationMin,
                title: tmpl.title,
                category: tmpl.category,
                completed: false,
                note: tmpl.note,
                recurringTemplateId: tmpl.id,
                updatedAt: now,
                syncStatus: "pending",
                deletedAt: null,
                hasEverSynced: false,
              };
              await db.timeBlocks.put(instance);
              await enqueueOutboxOp({
                entityTable: "timeBlocks",
                entityId: instanceId,
                operation: "CREATE",
                payload: toPlainPayload(instance),
                baseUpdatedAt: null,
                baseSnapshot: null,
                clientTimestamp: now,
              });
              created += 1;
            }
          }

          await db.appMeta.put({
            key: APP_META_KEYS.TIMEBLOCK_LAST_MATERIALIZED_WEEK,
            value: mondayKey,
          });
        },
      );

      if (created > 0) foregroundSyncEngine.scheduleFlush();
      return created;
    } catch {
      return 0;
    }
  },

  async rolloverUnfinishedBlocksToDate(
    blockIds: readonly string[],
    targetDateKey: string,
  ): Promise<number> {
    if (blockIds.length === 0) return 0;
    const now = nowSynced();
    let moved = 0;

    await db.transaction("rw", [db.timeBlocks, db.syncOutbox], async () => {
      for (const id of blockIds) {
        const src = await db.timeBlocks.get(id);
        if (!src || src.deletedAt !== null || src.completed) continue;
        const newId = createSafeId("tb");
        const cloned: TimeBlockRecord = {
          id: newId,
          dateKey: targetDateKey,
          order: src.order,
          startTimeHm: src.startTimeHm,
          durationMin: src.durationMin,
          title: src.title,
          category: src.category,
          completed: false,
          note: src.note,
          updatedAt: now,
          syncStatus: "pending",
          deletedAt: null,
          hasEverSynced: false,
        };
        await db.timeBlocks.put(cloned);
        await enqueueOutboxOp({
          entityTable: "timeBlocks",
          entityId: newId,
          operation: "CREATE",
          payload: toPlainPayload(cloned),
          baseUpdatedAt: null,
          baseSnapshot: null,
          clientTimestamp: now,
        });
        moved += 1;
      }
    });

    if (moved > 0) foregroundSyncEngine.scheduleFlush();
    return moved;
  },

  async toggleTimeBlockCompleted(
    blockId: string,
  ): Promise<RepoMutationResult<TimeBlockRecord> | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          const prevCompleted = target.completed;
          const updated: TimeBlockRecord = {
            ...target,
            completed: !prevCompleted,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.timeBlocks.put(updated);
          await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
            operation: "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["completed"],
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: prevCompleted ? "Mở lại khung giờ" : "Hoàn thành khung giờ",
            patches: [
              {
                kind: "field_patch",
                table: "timeBlocks",
                entityId: blockId,
                previousFields: { completed: prevCompleted },
              },
            ],
          });

          return { data: updated, undoId };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async reorderTimeBlocksForDate(
    dateKey: string,
    orderedIds: readonly string[],
  ): Promise<RepoMutationResult<readonly TimeBlockRecord[]>> {
    try {
      const now = nowSynced();
      const orderMap = new Map<string, number>();
      orderedIds.forEach((id, idx) => orderMap.set(id, idx));

      const updatedBlocks = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox],
        async () => {
          const existing = await db.timeBlocks
            .where("[dateKey+order]")
            .between([dateKey, Dexie.minKey], [dateKey, Dexie.maxKey])
            .filter((b) => b.deletedAt === null)
            .toArray();

          for (const block of existing) {
            const nextOrder = orderMap.get(block.id);
            if (nextOrder === undefined || nextOrder === block.order) continue;
            const nextBlock: TimeBlockRecord = {
              ...block,
              order: nextOrder,
              updatedAt: now,
              syncStatus: "pending",
            };
            await db.timeBlocks.put(nextBlock);
            await enqueueOutboxOp({
              entityTable: "timeBlocks",
              entityId: nextBlock.id,
              operation: "UPDATE",
              payload: toPlainPayload(nextBlock),
              baseUpdatedAt: block.updatedAt,
              baseSnapshot: toPlainPayload(block),
              changedFields: ["order"],
              clientTimestamp: now,
            });
          }

          return existing
            .map((b) => {
              const nextOrder = orderMap.get(b.id);
              return nextOrder !== undefined ? { ...b, order: nextOrder } : b;
            })
            .sort((a, b) => a.order - b.order);
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: updatedBlocks, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async rescheduleTimeBlock(
    blockId: string,
    mode: "plus15" | "plus30" | "evening" | "tomorrow",
  ): Promise<
    (RepoMutationResult<TimeBlockRecord> & { readonly summary: string }) | null
  > {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          let nextDateKey = target.dateKey;
          let nextStartTimeHm = target.startTimeHm;
          let needsTailOrder = false;

          if (mode === "plus15" || mode === "plus30") {
            const delta = mode === "plus15" ? 15 : 30;
            const newStartMin = parseHmToMinutes(target.startTimeHm) + delta;
            if (newStartMin >= 1440) {
              nextDateKey = addDaysToDateKey(target.dateKey, 1);
              nextStartTimeHm = formatMinutesToHm(newStartMin % 1440);
              needsTailOrder = true;
            } else {
              nextStartTimeHm = formatMinutesToHm(newStartMin);
            }
          } else if (mode === "evening") {
            const nowMin = getCurrentTimeMinutesVN();
            if (nowMin < 19 * 60 + 30) {
              nextStartTimeHm = "19:30";
            } else if (nowMin < 21 * 60) {
              nextStartTimeHm = "21:00";
            } else {
              nextDateKey = addDaysToDateKey(target.dateKey, 1);
              nextStartTimeHm = "08:00";
              needsTailOrder = true;
            }
          } else {
            nextDateKey = addDaysToDateKey(target.dateKey, 1);
            nextStartTimeHm = target.startTimeHm;
            needsTailOrder = true;
          }

          let nextOrder = target.order;
          if (needsTailOrder) {
            const targetDayBlocks = await db.timeBlocks
              .where("[dateKey+order]")
              .between([nextDateKey, Dexie.minKey], [nextDateKey, Dexie.maxKey])
              .filter((b) => b.deletedAt === null && b.id !== blockId)
              .toArray();
            nextOrder =
              targetDayBlocks.reduce((acc, b) => Math.max(acc, b.order), -1) + 1;
          }

          const updated: TimeBlockRecord = {
            ...target,
            dateKey: nextDateKey,
            startTimeHm: nextStartTimeHm,
            order: nextOrder,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.timeBlocks.put(updated);
          await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
            operation: "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["dateKey", "startTimeHm", "order"],
            clientTimestamp: now,
          });
          const undoId = await recordUndoEntry({
            label: `Dời lịch: ${target.title}`,
            patches: [
              {
                kind: "field_patch",
                table: "timeBlocks",
                entityId: blockId,
                previousFields: {
                  dateKey: target.dateKey,
                  startTimeHm: target.startTimeHm,
                  order: target.order,
                },
              },
            ],
          });

          const summary =
            nextDateKey !== target.dateKey
              ? `Đã dời sang ${nextStartTimeHm} ngày mai`
              : `Đã dời sang ${nextStartTimeHm}`;

          return { data: updated, undoId, summary };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  async updateTimeBlock(
    blockId: string,
    patch: UpdateTimeBlockPatch,
  ): Promise<RepoMutationResult<TimeBlockRecord> | null> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          const nextDateKey = patch.dateKey ?? target.dateKey;
          let nextOrder = target.order;
          if (nextDateKey !== target.dateKey) {
            const targetDayBlocks = await db.timeBlocks
              .where("[dateKey+order]")
              .between([nextDateKey, Dexie.minKey], [nextDateKey, Dexie.maxKey])
              .filter((b) => b.deletedAt === null && b.id !== blockId)
              .toArray();
            nextOrder =
              targetDayBlocks.reduce((acc, b) => Math.max(acc, b.order), -1) + 1;
          }

          const nextRecurrence =
            patch.recurrenceDays !== undefined
              ? patch.recurrenceDays.length > 0
                ? [...new Set(patch.recurrenceDays)].sort((a, b) => a - b)
                : undefined
              : target.recurrenceDays;

          const next: TimeBlockRecord = {
            ...target,
            dateKey: nextDateKey,
            order: nextOrder,
            startTimeHm: patch.startTimeHm ?? target.startTimeHm,
            durationMin:
              patch.durationMin !== undefined
                ? Math.max(15, Math.min(720, Math.round(patch.durationMin)))
                : target.durationMin,
            title:
              patch.title !== undefined && patch.title.trim().length > 0
                ? patch.title.trim()
                : target.title,
            category: patch.category ?? target.category,
            completed: patch.completed ?? target.completed,
            note:
              patch.note !== undefined
                ? patch.note.trim() || undefined
                : target.note,
            recurrenceDays: nextRecurrence,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.timeBlocks.put(next);
          await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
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
          return next;
        },
      );

      if (!updated) return null;
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async deleteTimeBlock(
    blockId: string,
  ): Promise<RepoMutationResult<TimeBlockRecord> | null> {
    try {
      const now = nowSynced();
      const result = await db.transaction(
        "rw",
        [db.timeBlocks, db.syncOutbox, db.undoJournal],
        async () => {
          const target = await db.timeBlocks.get(blockId);
          if (!target || target.deletedAt !== null) return null;

          const outboxRes = await enqueueOutboxOp({
            entityTable: "timeBlocks",
            entityId: blockId,
            operation: "DELETE",
            payload: { id: blockId, deletedAt: now, updatedAt: now },
            baseUpdatedAt: target.updatedAt,
            baseSnapshot: toPlainPayload(target),
            changedFields: ["deletedAt"],
            clientTimestamp: now,
          });

          const softDeleted: TimeBlockRecord = {
            ...target,
            deletedAt: now,
            updatedAt: now,
            syncStatus: outboxRes.action === "annihilated" ? "synced" : "pending",
          };

          await db.timeBlocks.put(softDeleted);
          const undoId = await recordUndoEntry({
            label: `Đã xóa khung giờ: ${target.title}`,
            patches: [
              {
                kind: "field_patch",
                table: "timeBlocks",
                entityId: blockId,
                previousFields: { deletedAt: null },
              },
            ],
          });

          return { data: softDeleted, undoId };
        },
      );

      if (result) foregroundSyncEngine.scheduleFlush();
      return result;
    } catch (error) {
      handleWriteError(error);
    }
  },

  /* ==========================================================================
   * Deep Health Vitals: Hydration (+Caffeine & Drink Factor), Sleep, Workout
   * ======================================================================== */

  async logHydrationDrink(
    input: LogHydrationInput,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const meta = DRINK_TYPE_META[input.drinkType];
      const volumeMl = Math.max(30, Math.min(2000, Math.round(input.volumeMl)));
      const effectiveMl = Math.round(volumeMl * meta.hydrationFactor);
      const caffeineMg = Math.round((volumeMl / 100) * meta.caffeinePer100ml);

      const entry: HydrationLogEntry = {
        id: createSafeId("hyd"),
        loggedAt: now,
        timeHm: getCurrentTimeHmVN(now),
        drinkType: input.drinkType,
        volumeMl,
        hydrationFactor: meta.hydrationFactor,
        effectiveMl,
        caffeineMg,
      };

      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(input.dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? {
                  ...createDefaultDailyVitalsRecord(input.dateKey, now),
                  ...existing,
                }
              : createDefaultDailyVitalsRecord(input.dateKey, now);

          const nextLogs = [entry, ...(base.drinkLogs ?? [])].slice(0, 60);
          const next: DailyVitalsRecord = {
            ...base,
            id: input.dateKey,
            dateKey: input.dateKey,
            waterMl: Math.min(10_000, base.waterMl + effectiveMl),
            caffeineMg: Math.min(2_000, (base.caffeineMg ?? 0) + caffeineMg),
            drinkLogs: nextLogs,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: input.dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : ["waterMl", "caffeineMg", "drinkLogs", "deletedAt"],
            clientTimestamp: now,
          });
          return next;
        },
      );

      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async removeHydrationLog(
    dateKey: string,
    logId: string,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(dateKey);
          const base =
            existing && existing.deletedAt === null
              ? { ...createDefaultDailyVitalsRecord(dateKey, now), ...existing }
              : createDefaultDailyVitalsRecord(dateKey, now);

          const target = (base.drinkLogs ?? []).find((l) => l.id === logId);
          const nextLogs = (base.drinkLogs ?? []).filter((l) => l.id !== logId);
          const next: DailyVitalsRecord = {
            ...base,
            waterMl: Math.max(0, base.waterMl - (target?.effectiveMl ?? 0)),
            caffeineMg: Math.max(
              0,
              (base.caffeineMg ?? 0) - (target?.caffeineMg ?? 0),
            ),
            drinkLogs: nextLogs,
            updatedAt: now,
            syncStatus: "pending",
          };

          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: existing ? "UPDATE" : "CREATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: existing?.updatedAt ?? null,
            baseSnapshot: existing ? toPlainPayload(existing) : null,
            changedFields: ["waterMl", "caffeineMg", "drinkLogs"],
            clientTimestamp: now,
          });
          return next;
        },
      );
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async addWaterMl(
    dateKey: string,
    deltaMl: number,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    if (deltaMl > 0) {
      return this.logHydrationDrink({
        dateKey,
        drinkType: "water",
        volumeMl: deltaMl,
      });
    }
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(dateKey);
          const base =
            existing && existing.deletedAt === null
              ? { ...createDefaultDailyVitalsRecord(dateKey, now), ...existing }
              : createDefaultDailyVitalsRecord(dateKey, now);
          const next: DailyVitalsRecord = {
            ...base,
            waterMl: Math.max(0, Math.min(10_000, base.waterMl + deltaMl)),
            updatedAt: now,
            syncStatus: "pending",
          };
          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: existing ? "UPDATE" : "CREATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: existing?.updatedAt ?? null,
            baseSnapshot: existing ? toPlainPayload(existing) : null,
            changedFields: ["waterMl"],
            clientTimestamp: now,
          });
          return next;
        },
      );
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async logSleepRecord(
    input: LogSleepInput,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const safeHours = Math.max(
        0,
        Math.min(24, Math.round(input.sleepHours * 10) / 10),
      );
      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(input.dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? {
                  ...createDefaultDailyVitalsRecord(input.dateKey, now),
                  ...existing,
                }
              : createDefaultDailyVitalsRecord(input.dateKey, now);

          const next: DailyVitalsRecord = {
            ...base,
            id: input.dateKey,
            dateKey: input.dateKey,
            sleepHours: safeHours,
            sleepBedtimeHm: input.bedtimeHm ?? base.sleepBedtimeHm,
            sleepWakeHm: input.wakeHm ?? base.sleepWakeHm,
            sleepQuality: input.quality ?? base.sleepQuality,
            sleepFeeling: input.feeling ?? base.sleepFeeling,
            sleepLateReason:
              input.lateReason !== undefined
                ? input.lateReason
                : base.sleepLateReason,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: input.dateKey,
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
          return next;
        },
      );
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async logWorkoutSession(
    input: LogWorkoutInput,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const entry: WorkoutLogEntry = {
        id: createSafeId("wk"),
        loggedAt: now,
        activityType: input.activityType,
        durationMin: Math.max(5, Math.min(360, Math.round(input.durationMin))),
        intensity: input.intensity,
        ...(input.note?.trim() ? { note: input.note.trim().slice(0, 300) } : {}),
      };

      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(input.dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? {
                  ...createDefaultDailyVitalsRecord(input.dateKey, now),
                  ...existing,
                }
              : createDefaultDailyVitalsRecord(input.dateKey, now);

          const nextLogs = [entry, ...(base.workoutLogs ?? [])].slice(0, 20);
          const wasDone = base.workoutDone;
          const next: DailyVitalsRecord = {
            ...base,
            id: input.dateKey,
            dateKey: input.dateKey,
            workoutDone: true,
            workoutLogs: nextLogs,
            streakDays: wasDone ? base.streakDays : base.streakDays + 1,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(next);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: input.dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : ["workoutDone", "workoutLogs", "streakDays", "deletedAt"],
            clientTimestamp: now,
          });
          return next;
        },
      );
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async removeWorkoutLog(
    dateKey: string,
    workoutId: string,
  ): Promise<RepoMutationResult<DailyVitalsRecord>> {
    try {
      const now = nowSynced();
      const updated = await db.transaction(
        "rw",
        [db.dailyVitals, db.syncOutbox],
        async () => {
          const existing = await db.dailyVitals.get(dateKey);
          const base =
            existing && existing.deletedAt === null
              ? { ...createDefaultDailyVitalsRecord(dateKey, now), ...existing }
              : createDefaultDailyVitalsRecord(dateKey, now);

          const nextLogs = (base.workoutLogs ?? []).filter(
            (w) => w.id !== workoutId,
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
            operation: existing ? "UPDATE" : "CREATE",
            payload: toPlainPayload(next),
            baseUpdatedAt: existing?.updatedAt ?? null,
            baseSnapshot: existing ? toPlainPayload(existing) : null,
            changedFields: ["workoutDone", "workoutLogs", "streakDays"],
            clientTimestamp: now,
          });
          return next;
        },
      );
      foregroundSyncEngine.scheduleFlush();
      return { data: updated, undoId: null };
    } catch (error) {
      handleWriteError(error);
    }
  },

  async creditCompletedFocusMinutes(
    dateKey: string,
    minutes: number,
    sessionId: string,
    context?: FocusCreditContext,
  ): Promise<{
    readonly credited: boolean;
    readonly minutesAdded: number;
    readonly data: DailyVitalsRecord | null;
  }> {
    const safeMinutes = Math.max(1, Math.round(minutes));
    const creditKey = `credited_pomo:${sessionId}`;

    try {
      const now = nowSynced();
      const outcome = await db.transaction(
        "rw",
        [db.appMeta, db.dailyVitals, db.syncOutbox],
        async () => {
          const alreadyCredited = await db.appMeta.get(creditKey);
          if (alreadyCredited) {
            return { credited: false, minutesAdded: 0, data: null };
          }

          await db.appMeta.put({ key: creditKey, value: now });

          const existing = await db.dailyVitals.get(dateKey);
          const isNew = !existing;
          const base =
            existing && existing.deletedAt === null
              ? {
                  ...createDefaultDailyVitalsRecord(dateKey, now),
                  ...existing,
                }
              : createDefaultDailyVitalsRecord(dateKey, now);

          const sessionEntry: FocusSessionEntry = {
            id: sessionId,
            completedAt: now,
            durationMin: safeMinutes,
            contextKind: context?.contextKind ?? "free",
            ...(context?.contextId ? { contextId: context.contextId } : {}),
            contextLabel: (context?.contextLabel || "Tập trung tự do").slice(
              0,
              200,
            ),
          };

          const updated: DailyVitalsRecord = {
            ...base,
            id: dateKey,
            dateKey,
            focusMinutes: base.focusMinutes + safeMinutes,
            focusSessions: [sessionEntry, ...(base.focusSessions ?? [])].slice(
              0,
              60,
            ),
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
          };

          await db.dailyVitals.put(updated);
          await enqueueOutboxOp({
            entityTable: "dailyVitals",
            entityId: dateKey,
            operation: isNew ? "CREATE" : "UPDATE",
            payload: toPlainPayload(updated),
            baseUpdatedAt: isNew ? null : existing.updatedAt,
            baseSnapshot: isNew ? null : toPlainPayload(existing),
            changedFields: isNew
              ? undefined
              : ["focusMinutes", "focusSessions", "deletedAt"],
            clientTimestamp: now,
          });

          return { credited: true, minutesAdded: safeMinutes, data: updated };
        },
      );

      if (outcome.credited) {
        foregroundSyncEngine.scheduleFlush();
      }
      return outcome;
    } catch (error) {
      handleWriteError(error);
    }
  },

  /* ==========================================================================
   * Daily Snapshots & Weekly Reports (Synced Offline-First Store)
   * ======================================================================== */

  async readDailySnapshots(): Promise<DailySnapshotRecord[]> {
    return db.dailySnapshots
      .orderBy("dateKey")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async upsertDailySnapshot(
    snapshot: Omit<DailySnapshotRecord, "updatedAt" | "syncStatus" | "deletedAt" | "hasEverSynced">,
  ): Promise<DailySnapshotRecord> {
    const now = nowSynced();
    const record: DailySnapshotRecord = {
      ...snapshot,
      updatedAt: now,
      syncStatus: "pending",
      deletedAt: null,
      hasEverSynced: false,
    };
    await db.transaction("rw", [db.dailySnapshots, db.syncOutbox], async () => {
      const existing = await db.dailySnapshots.get(record.id);
      await db.dailySnapshots.put(record);
      await enqueueOutboxOp({
        entityTable: "dailySnapshots",
        entityId: record.id,
        operation: existing ? "UPDATE" : "CREATE",
        payload: toPlainPayload(record),
        baseUpdatedAt: existing?.updatedAt ?? null,
        baseSnapshot: existing ? toPlainPayload(existing) : null,
        clientTimestamp: now,
      });
    });
    foregroundSyncEngine.scheduleFlush();
    return record;
  },

  async readWeeklyReports(): Promise<WeeklyReportRecord[]> {
    return db.weeklyReports
      .orderBy("weekKey")
      .reverse()
      .filter((r) => r.deletedAt === null)
      .toArray();
  },

  async upsertWeeklyReport(
    report: Omit<WeeklyReportRecord, "updatedAt" | "syncStatus" | "deletedAt" | "hasEverSynced">,
  ): Promise<WeeklyReportRecord> {
    const now = nowSynced();
    const record: WeeklyReportRecord = {
      ...report,
      updatedAt: now,
      syncStatus: "pending",
      deletedAt: null,
      hasEverSynced: false,
    };
    await db.transaction("rw", [db.weeklyReports, db.syncOutbox], async () => {
      const existing = await db.weeklyReports.get(record.id);
      await db.weeklyReports.put(record);
      await enqueueOutboxOp({
        entityTable: "weeklyReports",
        entityId: record.id,
        operation: existing ? "UPDATE" : "CREATE",
        payload: toPlainPayload(record),
        baseUpdatedAt: existing?.updatedAt ?? null,
        baseSnapshot: existing ? toPlainPayload(existing) : null,
        clientTimestamp: now,
      });
    });
    foregroundSyncEngine.scheduleFlush();
    return record;
  },
};
