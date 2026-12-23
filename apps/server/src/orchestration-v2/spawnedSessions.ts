/**
 * Fork-owned: the sessions a thread spawned (`spawnedByThreadId`), and the
 * settle cascade that closes them with their spawner. Orchestrator.ts and
 * ProjectionStore.ts reach this through one marked hook each.
 */
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import type { KeyedLock } from "@t3tools/shared/KeyedLock";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

/** The live threads whose spawnedByThreadId is `threadId`, from the SQL projection. */
export const querySpawnedThreadIds = Effect.fn("ProjectionStore.getSpawnedThreadIds")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.spawnedByThreadId') = ${threadId}
        ELSE 0 END
    ORDER BY thread_id ASC
  `;
  return rows.map((row) => ThreadId.make(row.thread_id));
});

/** The in-memory twin of querySpawnedThreadIds. */
export const spawnedThreadIdsOf = (
  threads: Iterable<
    Pick<OrchestrationV2AppThread, "id" | "spawnedByThreadId" | "archivedAt" | "deletedAt">
  >,
  threadId: ThreadId,
): ReadonlyArray<ThreadId> =>
  [...threads]
    .filter(
      (thread) =>
        thread.spawnedByThreadId === threadId &&
        thread.archivedAt === null &&
        thread.deletedAt === null,
    )
    .map((thread) => thread.id)
    .toSorted((left, right) => left.localeCompare(right));

type SettleCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "thread.settle" }>;

interface SettleCascadeDeps<E> {
  readonly projectionStore: Pick<ProjectionStoreV2Shape, "getSpawnedThreadIds" | "getThread">;
  readonly threadDispatch: Pick<KeyedLock<ThreadId>, "withLock">;
  readonly dispatchWithReceipt: (command: SettleCommand) => Effect.Effect<unknown, E>;
}

/**
 * The cascade for a settle the thread's own agent asked for mid-turn, which upstream dispatches
 * from closeThreadIfUnchanged rather than through dispatchWithReceipt. That function also archives:
 * an archive settles no one, and neither does a superseded close.
 */
export const settleSpawnedThreadsIfSettled = <E>(
  deps: SettleCascadeDeps<E>,
  result: "applied" | "superseded",
  input: Pick<SettleCommand, "commandId" | "threadId" | "expectedLatestRunId"> & {
    readonly action: "settle" | "archive";
  },
): Effect.Effect<void> =>
  result === "applied" && input.action === "settle"
    ? settleSpawnedThreads(deps, { type: "thread.settle", ...input })
    : Effect.void;

/**
 * An explicit settle also settles this thread's spawned sessions, one level deep, each as its own
 * command under its own lock after the parent's commits, so a concurrent wake is ordered against it.
 * A refused child stays open, a retried parent replays receipts, and auto-settle never cascades.
 * Run it outside the parent's lock; it is uninterruptible and never fails (failures are logged).
 */
export const settleSpawnedThreads = <E>(
  deps: SettleCascadeDeps<E>,
  command: OrchestrationV2ServerCommand,
): Effect.Effect<void> =>
  command.type !== "thread.settle"
    ? Effect.void
    : Effect.uninterruptible(
        Effect.gen(function* () {
          const childIds = yield* deps.projectionStore.getSpawnedThreadIds(command.threadId);
          for (const childId of childIds) {
            yield* deps.threadDispatch
              .withLock(
                childId,
                Effect.gen(function* () {
                  const child = yield* deps.projectionStore.getThread(childId).pipe(Effect.option);
                  if (Option.isNone(child) || child.value.settledOverride === "settled") return;
                  yield* deps.dispatchWithReceipt({
                    type: "thread.settle",
                    commandId: CommandId.make(`${command.commandId}:spawned:${childId}`),
                    threadId: childId,
                    ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
                  });
                }),
              )
              .pipe(Effect.ignore);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to settle spawned sessions", {
              threadId: command.threadId,
              cause,
            }),
          ),
        ),
      );
