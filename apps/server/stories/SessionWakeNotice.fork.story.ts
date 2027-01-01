/**
 * Fork-owned: an undelivered session_wake is reported by SessionWakeFailureNotice.fork.ts alone,
 * which follows handoffs and spares settled senders. The orchestrator's own notice leaves it out.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { sessionWakeMessageId } from "../src/orchestration-v2/SessionWakeFailureNotice.fork.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";

/** Gives the command the message id session_wake sends with. */
const asWake = (builder: CommandBuilder): CommandBuilder => {
  if (builder.peerId !== undefined) return builder;
  return {
    ...builder,
    build: (ctx, threadId) =>
      builder
        .build(ctx, threadId)
        .pipe(
          Effect.map((command) =>
            command.type === "message.dispatch"
              ? { ...command, messageId: sessionWakeMessageId(command.commandId) }
              : command,
          ),
        ),
  };
};

describe("Fork: undelivered session_wake notices", () => {
  it.effect("sends no second notice for a wake refused over background work", () => {
    const target = Thread.ref("refused-wake-target");
    const sender = Thread.ref("refused-wake-sender");
    return Story.make({
      name: "session-wake-background-refusal",
      providers: { codex: { hasPendingBackgroundWork: Effect.succeed(true) } },
    })(
      Story.runningTurn(sender, "Wake the other session"),
      Story.runningTurn(target, "Start the build"),
      Story.emit(Provider.backgroundTasks(target, [{ taskId: "build", kind: "command" }])),
      Story.emit(Provider.turnCompleted(target)),
      Story.when(
        asWake(
          Thread.send(target, "PINEAPPLE-42", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: sender,
            deliveryIntent: "auto",
          }),
        ),
      ),
      Story.call(Provider.startTurn, { threadId: target, text: /PINEAPPLE-42/ }),
      Story.fail(
        Provider.startTurn,
        Provider.startError(new ClaudeBackgroundWorkBlocksQueryReplacementError()),
      ),
      Story.projection(target, (p) => {
        assert.equal(p.runs.at(-1)?.status, "failed");
      }),
      Story.projection(sender, (p) => {
        assert.lengthOf(p.messages, 1);
      }),
    );
  });

  it.effect("sends no second notice for a steered wake that Stop drops", () => {
    const target = Thread.ref("dropped-wake-target");
    const sender = Thread.ref("dropped-wake-sender");
    return Story.make({ name: "session-wake-dropped-steer" })(
      Story.when(Thread.create(sender)),
      Story.runningTurn(target, "busy work"),
      Story.when(
        asWake(
          Thread.steer(target, "Also check the tests", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: sender,
          }),
        ),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),
      Story.when(Thread.stop(target)),
      Story.call(Provider.interruptTurn, { threadId: target }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(target)),
      Story.projection(target, (p) => {
        assert.isTrue(
          p.turnItems.some(
            (item) =>
              item.type === "system_notice" && item.title === "Steer delivery not confirmed",
          ),
        );
      }),
      Story.projection(sender, (p) => {
        assert.lengthOf(p.messages, 0);
      }),
    );
  });
});
