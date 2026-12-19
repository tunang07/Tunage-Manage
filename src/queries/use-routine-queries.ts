import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import type { TimeBlockRecord } from "@/db/tanage-db";
import { createSafeId } from "@/lib/safe-id";
import { tanageKeys, tanageMutationKeys } from "@/queries/query-keys";
import {
  showOptimisticUndoToast,
  useUndoMutation,
} from "@/queries/use-undo-mutation";
import { routineRepo } from "@/repositories/routine-repo";
import type {
  AddTimeBlockInput,
  LogHydrationInput,
  LogSleepInput,
  LogWorkoutInput,
  RoutineOverviewData,
  UpdateTimeBlockPatch,
} from "@/repositories/routine-repo";

type OverviewSnapshot = readonly [QueryKey, RoutineOverviewData | undefined][];

interface RoutineMutationContext {
  readonly previousOverviews: OverviewSnapshot;
}

export function useRoutineOverviewQuery(dateKey: string) {
  return useQuery({
    queryKey: tanageKeys.routine.overview(dateKey),
    queryFn: () => routineRepo.readRoutineOverview(dateKey),
  });
}

export function useAllTimeBlocksQuery(enabled = true) {
  return useQuery({
    queryKey: tanageKeys.routine.allTimeBlocks(),
    queryFn: () => routineRepo.readAllTimeBlocks(),
    enabled,
  });
}

export function useAllDailyVitalsQuery(enabled = true) {
  return useQuery({
    queryKey: tanageKeys.routine.allVitals(),
    queryFn: () => routineRepo.readAllDailyVitals(),
    enabled,
  });
}

export function useDailyVitalsQuery(dateKey: string) {
  return useQuery({
    queryKey: tanageKeys.routine.vitals(dateKey),
    queryFn: () => routineRepo.readDailyVitals(dateKey),
  });
}

export function useDailySnapshotsQuery(enabled = true) {
  return useQuery({
    queryKey: tanageKeys.analytics.snapshots(),
    queryFn: () => routineRepo.readDailySnapshots(),
    enabled,
  });
}

export function useWeeklyReportsQuery(enabled = true) {
  return useQuery({
    queryKey: tanageKeys.analytics.weeklyReports(),
    queryFn: () => routineRepo.readWeeklyReports(),
    enabled,
  });
}

export function useMarkWeeklyReportReviewedMutation() {
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: async (weekKey) => {
      const reports = await routineRepo.readWeeklyReports();
      const target = reports.find((r) => r.weekKey === weekKey);
      if (!target || target.status === "reviewed") return;
      const now = Date.now();
      const {
        updatedAt: _updatedAt,
        syncStatus: _syncStatus,
        deletedAt: _deletedAt,
        hasEverSynced: _hasEverSynced,
        ...payload
      } = target;
      await routineRepo.upsertWeeklyReport({
        ...payload,
        status: "reviewed",
        reviewedAt: now,
      });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.analytics.all });
    },
  });
}

export function useLogHydrationMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.logHydrationDrink>>,
    Error,
    LogHydrationInput
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: (input) => routineRepo.logHydrationDrink(input),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      void queryClient.invalidateQueries({ queryKey: tanageKeys.analytics.all });
    },
  });
}

export function useRemoveHydrationLogMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.removeHydrationLog>>,
    Error,
    { readonly dateKey: string; readonly logId: string }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, logId }) =>
      routineRepo.removeHydrationLog(dateKey, logId),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useAddWaterMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.addWaterMl>>,
    Error,
    { readonly dateKey: string; readonly deltaMl: number }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, deltaMl }) =>
      routineRepo.addWaterMl(dateKey, deltaMl),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useLogSleepMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.logSleepRecord>>,
    Error,
    LogSleepInput
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: (input) => routineRepo.logSleepRecord(input),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      void queryClient.invalidateQueries({ queryKey: tanageKeys.analytics.all });
    },
  });
}

export function useLogWorkoutMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.logWorkoutSession>>,
    Error,
    LogWorkoutInput
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: (input) => routineRepo.logWorkoutSession(input),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
      void queryClient.invalidateQueries({ queryKey: tanageKeys.analytics.all });
    },
  });
}

export function useRemoveWorkoutLogMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.removeWorkoutLog>>,
    Error,
    { readonly dateKey: string; readonly workoutId: string }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, workoutId }) =>
      routineRepo.removeWorkoutLog(dateKey, workoutId),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useRolloverTasksMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    number,
    Error,
    { readonly blockIds: readonly string[]; readonly targetDateKey: string }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockIds, targetDateKey }) =>
      routineRepo.rolloverUnfinishedBlocksToDate(blockIds, targetDateKey),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useAddTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.addTimeBlock>>,
    Error,
    AddTimeBlockInput & { readonly silentToast?: boolean },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: (input) => routineRepo.addTimeBlock(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      const now = Date.now();
      queryClient.setQueryData<RoutineOverviewData>(
        tanageKeys.routine.overview(input.dateKey),
        (old) => {
          if (!old) return old;
          const maxOrder = old.timeBlocks.reduce(
            (acc, b) => Math.max(acc, b.order),
            -1,
          );
          const optimisticBlock: TimeBlockRecord = {
            id: createSafeId("opt_tb"),
            dateKey: input.dateKey,
            order: maxOrder + 1,
            startTimeHm: input.startTimeHm,
            durationMin: Math.max(15, Math.min(480, Math.round(input.durationMin))),
            title: input.title.trim(),
            category: input.category,
            completed: false,
            note: input.note?.trim() || undefined,
            recurrenceDays: input.recurrenceDays,
            updatedAt: now,
            syncStatus: "pending",
            deletedAt: null,
            hasEverSynced: false,
          };
          return {
            ...old,
            timeBlocks: [...old.timeBlocks, optimisticBlock],
            allTimeBlocks: [...old.allTimeBlocks, optimisticBlock],
          };
        },
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      }
    },
    onSuccess: (res, vars) => {
      if (!vars.silentToast) {
        showOptimisticUndoToast(
          `Đã thêm lịch: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useUpdateTimeBlockMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.updateTimeBlock>>,
    Error,
    { readonly blockId: string; readonly patch: UpdateTimeBlockPatch }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId, patch }) =>
      routineRepo.updateTimeBlock(blockId, patch),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useDeleteTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.deleteTimeBlock>>,
    Error,
    { readonly blockId: string; readonly silentToast?: boolean }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId }) => routineRepo.deleteTimeBlock(blockId),
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          `Đã xóa: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useToggleTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.toggleTimeBlockCompleted>>,
    Error,
    { readonly blockId: string; readonly silentToast?: boolean },
    RoutineMutationContext
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId }) => routineRepo.toggleTimeBlockCompleted(blockId),
    onMutate: async ({ blockId }) => {
      await queryClient.cancelQueries({ queryKey: tanageKeys.routine.all });
      const previousOverviews = queryClient.getQueriesData<RoutineOverviewData>({
        queryKey: ["tanage", "routine", "overview"],
      });

      queryClient.setQueriesData<RoutineOverviewData>(
        { queryKey: ["tanage", "routine", "overview"] },
        (old) =>
          old
            ? {
                ...old,
                timeBlocks: old.timeBlocks.map((b) =>
                  b.id === blockId ? { ...b, completed: !b.completed } : b,
                ),
                allTimeBlocks: old.allTimeBlocks.map((b) =>
                  b.id === blockId ? { ...b, completed: !b.completed } : b,
                ),
              }
            : old,
      );

      return { previousOverviews };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx) {
        for (const [key, data] of ctx.previousOverviews) {
          queryClient.setQueryData(key, data);
        }
      }
    },
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(
          res.data.completed
            ? `Hoàn thành: ${res.data.title}`
            : `Mở lại: ${res.data.title}`,
          res.undoId,
          (id) => undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useReorderTimeBlocksMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    Awaited<ReturnType<typeof routineRepo.reorderTimeBlocksForDate>>,
    Error,
    { readonly dateKey: string; readonly orderedIds: readonly string[] }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ dateKey, orderedIds }) =>
      routineRepo.reorderTimeBlocksForDate(dateKey, orderedIds),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}

export function useRescheduleTimeBlockMutation() {
  const queryClient = useQueryClient();
  const undoMutation = useUndoMutation();

  return useMutation<
    Awaited<ReturnType<typeof routineRepo.rescheduleTimeBlock>>,
    Error,
    {
      readonly blockId: string;
      readonly mode: "plus15" | "plus30" | "evening" | "tomorrow";
      readonly silentToast?: boolean;
    }
  >({
    mutationKey: tanageMutationKeys.routine,
    mutationFn: ({ blockId, mode }) =>
      routineRepo.rescheduleTimeBlock(blockId, mode),
    onSuccess: (res, vars) => {
      if (res && !vars.silentToast) {
        showOptimisticUndoToast(res.summary, res.undoId, (id) =>
          undoMutation.mutate(id),
        );
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: tanageKeys.routine.all });
    },
  });
}
