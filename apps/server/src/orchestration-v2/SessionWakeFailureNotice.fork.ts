/**
 * Fork-owned: a session_wake sender hears once when the run holding its wake fails, is held behind
 * a failed run, or (for a wake steered into it) is stopped or restarted, maybe before the agent
 * read it. A session_spawn's opening message counts as a wake.
 */
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SESSION_SUCCESSOR_MAX_HOPS } from "@t3tools/contracts/orchestrationTools";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as SessionWakeSteering from "./SessionWakeSteering.fork.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const WAKE_MESSAGE_PREFIX = "session-wake:";

/** The message id session_wake and session_spawn send with, marking a run's message as a wake. */
export const sessionWakeMessageId = (commandId: CommandId) =>
  MessageId.make(`${WAKE_MESSAGE_PREFIX}${commandId}`);

/** session_spawn names the thread after the command that marks its opening message. */
const opensSpawnedSession = (run: OrchestrationV2Run) =>
  run.userMessageId === sessionWakeMessageId(CommandId.make(run.threadId));

const MAX_SUMMARY_LENGTH = 300;

export class SessionWakeFailureNotice extends Context.Service<
  SessionWakeFailureNotice,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/SessionWakeFailureNotice.fork/SessionWakeFailureNotice") {}

const summarize = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_SUMMARY_LENGTH ? `${line.slice(0, MAX_SUMMARY_LENGTH - 3)}...` : line;
};

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;

  /**
   * Where the sender lives now: a handed-off session's successor holds its
   * place. A settled, archived, or deleted one is finished work, and waking it
   * would reopen it for a run it no longer tracks, so it gets nothing. The
   * walk never enters `stopBefore`.
   */
  const recipientFor = Effect.fn("SessionWakeFailureNotice.recipientFor")(function* (
    senderThreadId: ThreadId,
    stopBefore: ThreadId | null,
  ) {
    let shell = yield* threads.getThreadShell(senderThreadId);
    for (
      let hop = 0;
      hop < SESSION_SUCCESSOR_MAX_HOPS &&
      shell?.successorThreadId != null &&
      shell.successorThreadId !== stopBefore;
      hop += 1
    ) {
      shell = yield* threads.getThreadShell(shell.successorThreadId);
    }
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.settledOverride === "settled"
    ) {
      return null;
    }
    return shell;
  });

  /**
   * Who hears of a spawned session's failed first run. A handoff's successor is
   * the failed thread, so the walk stops short of it at the caller, and a caller
   * that settled after handing off leaves the failed thread's spawner to hear.
   */
  const spawnRecipientFor = Effect.fn("SessionWakeFailureNotice.spawnRecipientFor")(function* (
    senderThreadId: ThreadId,
    failedThreadId: ThreadId,
  ) {
    const recipient = yield* recipientFor(senderThreadId, failedThreadId);
    if (recipient !== null) return recipient;
    const failed = yield* threads.getThreadShell(failedThreadId);
    return failed?.spawnedByThreadId == null
      ? null
      : yield* recipientFor(failed.spawnedByThreadId, failedThreadId);
  });

  /** The senders of the session_wake messages in `messages`, the target itself excepted. */
  const wakeSenders = (
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    targetThreadId: ThreadId,
  ) => {
    // A notice carries no sender, so a failure delivering one never sends another.
    const senders = new Set<ThreadId>();
    for (const message of messages) {
      if (
        message.id.startsWith(WAKE_MESSAGE_PREFIX) &&
        message.senderThreadId !== undefined &&
        message.senderThreadId !== targetThreadId
      ) {
        senders.add(message.senderThreadId);
      }
    }
    return senders;
  };

  const describeFailure = (failure: OrchestrationV2ProviderFailure | null) =>
    failure === null ? "the run failed without a provider error" : summarize(failure.message);

  const notifyFailed = Effect.fn("SessionWakeFailureNotice.notifyFailed")(function* (
    run: OrchestrationV2Run,
  ) {
    const records = yield* threads.getThreadRecords(run.threadId, ["messages", "turnItems"], {
      messageRunIds: [run.id],
      messageRoles: ["user"],
      turnItemRunIds: [run.id],
      turnItemTypes: ["error"],
    });
    const failure = latestRootProviderFailure(run, records.turnItems);
    const senders = wakeSenders(records.messages, run.threadId);
    if (senders.size > 0) {
      yield* deliver({
        key: `server:session-wake-failure:${run.id}`,
        run,
        senders,
        text: opensSpawnedSession(run)
          ? `T3 Code: the session you spawned, ${records.thread.title} (${run.threadId}), failed on its first run: ${describeFailure(failure)}`
          : `T3 Code: your session_wake to ${records.thread.title} (${run.threadId}) failed: ${describeFailure(failure)}`,
      });
    }
    if (failure?.class === "usage_limit") {
      yield* notifyLimited(run, records.thread.title, failure);
    }
  });

  /**
   * A Stop, or a steering restart that supersedes the attempt, withdraws the steers the agent has
   * not read yet. Each attempt is told once, of the wakes steered into its own root node; the run
   * does not say which were read, so the notice says "may".
   */
  const notifyDropped = Effect.fn("SessionWakeFailureNotice.notifyDropped")(function* (input: {
    readonly run: OrchestrationV2Run;
    readonly attemptId: string;
    readonly rootNodeId: string;
    readonly ended: "stopped" | "restarted";
  }) {
    const { run } = input;
    const records = yield* threads.getThreadRecords(run.threadId, ["messages", "turnItems"], {
      messageRunIds: [run.id],
      messageRoles: ["user"],
      turnItemRunIds: [run.id],
      turnItemTypes: ["user_message"],
    });
    const steered = new Set(
      records.turnItems.flatMap((item) =>
        item.type === "user_message" &&
        item.nodeId === input.rootNodeId &&
        item.messageId !== run.userMessageId &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
          ? [item.messageId]
          : [],
      ),
    );
    const senders = wakeSenders(
      records.messages.filter((message) => steered.has(message.id)),
      run.threadId,
    );
    if (senders.size === 0) return;
    const how =
      input.ended === "stopped"
        ? "which was then stopped"
        : "which was then restarted to take a message that needed a fresh turn";
    yield* deliver({
      key: `server:session-wake-dropped:${input.attemptId}`,
      run,
      senders,
      text: `T3 Code: your session_wake to ${records.thread.title} (${run.threadId}) joined its running turn, ${how}; if the session had not read your message yet, it was dropped, so send it again if it still matters.`,
    });
  });

  /**
   * A usage limit leaves the queue behind it waiting, neither held nor failed, so
   * its wakes hear of it here. A run an earlier Stop held is skipped: it will not
   * resume on its own.
   */
  const notifyLimited = Effect.fn("SessionWakeFailureNotice.notifyLimited")(function* (
    failed: OrchestrationV2Run,
    title: string,
    failure: OrchestrationV2ProviderFailure,
  ) {
    const { runs } = yield* threads.getThreadRecords(failed.threadId, ["runs"]);
    const queued = runs.filter((run) => run.status === "queued" && run.queueHeld !== true);
    const messageIds = queued.flatMap((run) =>
      run.userMessageId === null ? [] : [run.userMessageId],
    );
    if (messageIds.length === 0) return;
    const { messages } = yield* threads.getThreadRecords(failed.threadId, ["messages"], {
      messageIds,
    });
    const resetAt = failure.resetAt ?? null;
    const autoResume = yield* settings.getSettings.pipe(
      Effect.map((current) => current.autoResumeLimitedThreads),
      Effect.orElseSucceed(() => false),
    );
    const text = `T3 Code: your session_wake to ${title} (${failed.threadId}) is waiting behind a usage limit${
      resetAt === null ? "" : ` that resets at ${resetAt}`
    }, ${
      autoResume && resetAt !== null
        ? "and should resume on its own after the reset"
        : "until the user resumes it in the app"
    } (t3_queue action cancel drops it): ${describeFailure(failure)}`;
    for (const run of queued) {
      const senders = wakeSenders(
        messages.filter((message) => message.id === run.userMessageId),
        failed.threadId,
      );
      if (senders.size === 0) continue;
      yield* deliver({ key: `server:session-wake-limited:${run.id}`, run, senders, text });
    }
  });

  /**
   * After a provider failure the orchestrator holds the queued runs behind it
   * instead of failing them, so a queued wake never fails on its own. A Stop or
   * a restart holds the queue too, after a run that did not fail; those send nothing.
   */
  const notifyHeld = Effect.fn("SessionWakeFailureNotice.notifyHeld")(function* (
    run: OrchestrationV2Run,
  ) {
    if (run.userMessageId === null) return;
    const { runs } = yield* threads.getThreadRecords(run.threadId, ["runs"]);
    const ahead = latestExecutedRun(runs);
    if (ahead?.status !== "failed") return;
    const records = yield* threads.getThreadRecords(run.threadId, ["messages", "turnItems"], {
      messageIds: [run.userMessageId],
      turnItemRunIds: [ahead.id],
      turnItemTypes: ["error"],
    });
    // Behind a usage limit a hold is a Stop's, or the queue gate missed the limit (a session
    // error hid its class); notifyLimited speaks for the limit, so neither sends a held notice.
    const failure = latestRootProviderFailure(ahead, records.turnItems);
    if (failure?.class === "usage_limit") return;
    const senders = wakeSenders(records.messages, run.threadId);
    if (senders.size === 0) return;
    yield* deliver({
      key: `server:session-wake-held:${run.id}`,
      run,
      senders,
      text: `T3 Code: your session_wake to ${records.thread.title} (${run.threadId}) is held behind a run that failed, until the user resumes the queue in the app (t3_queue action cancel drops it): ${describeFailure(failure)}`,
    });
  });

  const deliver = Effect.fn("SessionWakeFailureNotice.deliver")(function* (input: {
    readonly key: string;
    readonly run: OrchestrationV2Run;
    readonly senders: ReadonlySet<ThreadId>;
    readonly text: string;
  }) {
    const { run, text } = input;
    for (const sender of input.senders) {
      // Keyed by the original sender, so a later run.updated or a handoff never repeats it.
      const commandId = CommandId.make(`${input.key}:${sender}`);
      if (yield* threads.hasReceipt(commandId)) continue;
      const recipient = opensSpawnedSession(run)
        ? yield* spawnRecipientFor(sender, run.threadId)
        : yield* recipientFor(sender, null);
      if (recipient === null || recipient.id === run.threadId) continue;
      // Steers into a busy sender only as session_wake would, where that cancels no tools.
      yield* SessionWakeSteering.sendAgentMessage(threads, recipient, ({ mode, retry }) => {
        const sendId = retry ? CommandId.make(`${commandId}:queued`) : commandId;
        return Effect.succeed({
          projectId: recipient.projectId,
          commandId: sendId,
          threadId: recipient.id,
          messageId: MessageId.make(sendId),
          text,
          attachments: [],
          mode,
          createdBy: "system" as const,
          creationSource: "server" as const,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not tell a session_wake sender its run failed", {
            runId: run.id,
            senderThreadId: sender,
            cause,
          }),
        ),
      );
    }
  });

  // Runs for every domain event; all but a failed or held run return at once.
  const handle: SessionWakeFailureNotice["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run-attempt.updated" && event.payload.status === "superseded") {
        const attempt = event.payload;
        const { runs } = yield* threads.getThreadRecords(event.threadId, ["runs"], {
          runIds: [attempt.runId],
        });
        const run = runs.find((candidate) => candidate.id === attempt.runId);
        if (run === undefined) return;
        yield* notifyDropped({
          run,
          attemptId: attempt.id,
          rootNodeId: attempt.rootNodeId,
          ended: "restarted",
        });
        return;
      }
      if (event.type !== "run.updated") return;
      if (event.payload.status === "failed") {
        yield* notifyFailed(event.payload);
      } else if (event.payload.status === "interrupted" && event.payload.rootNodeId !== null) {
        yield* notifyDropped({
          run: event.payload,
          attemptId: event.payload.activeAttemptId ?? event.payload.id,
          rootNodeId: event.payload.rootNodeId,
          ended: "stopped",
        });
      } else if (event.payload.status === "queued" && event.payload.queueHeld === true) {
        yield* notifyHeld(event.payload);
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Session wake failure notice failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: SessionWakeFailureNotice["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Session wake failure notice event stream failed", { cause }),
        ),
      ),
    );

  return SessionWakeFailureNotice.of({ start, handle });
});

export const layer = Layer.effect(SessionWakeFailureNotice, make);

/** The reactor, listening from server start. */
export const layerStarted = Layer.effectDiscard(
  Effect.gen(function* () {
    const notices = yield* SessionWakeFailureNotice;
    yield* notices.start();
  }),
).pipe(Layer.provide(layer));
