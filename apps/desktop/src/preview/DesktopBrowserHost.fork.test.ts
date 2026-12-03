// @effect-diagnostics nodeBuiltinImport:off - Stands in for an Electron debugger.
import { expect, it } from "@effect/vitest";
import { DesktopBrowserEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeEvents from "node:events";

import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.optional(Schema.Number), method: Schema.optional(Schema.String) }),
  ),
);
const key = { threadId: "thread-1", tabId: "tab-1" };

// The fork's routing must pass on upstream's `received`; it is optional, so dropping it compiles.
it.effect("holds page events after the frame tree until its reply on the fork's routed path", () =>
  Effect.gen(function* () {
    let answerFrameTree = () => {};
    const debuggee = Object.assign(new NodeEvents.EventEmitter(), {
      sendCommand: (method: string) =>
        new Promise((resolve) => {
          if (method === "Page.getFrameTree") answerFrameTree = () => resolve({ frameTree: {} });
          else resolve({ targetInfo: { targetId: "GUEST" } });
        }),
    });
    const webContents = Object.assign(new NodeEvents.EventEmitter(), {
      getURL: () => "http://localhost/",
      getTitle: () => "Page",
      getUserAgent: () => "Electron",
      isLoadingMainFrame: () => false,
      isDestroyed: () => false,
      setIgnoreMenuShortcuts: () => undefined,
    });
    const host = yield* DesktopBrowserHost.make;
    host.attach(key, {
      webContents: webContents as unknown as Electron.WebContents,
      debugger: debuggee as unknown as Electron.Debugger,
    });
    const reader = yield* host.events.pipe(
      Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
      Stream.flatMap((event) =>
        event.type === "cdp" ? Stream.make(decodeMessage(event.message)) : Stream.empty,
      ),
      Stream.filter(({ id, method }) => id === 2 || method === "Page.frameNavigated"),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    const send = (message: Record<string, unknown>) =>
      host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
    const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    yield* send({ id: 1, method: "Target.setAutoAttach", params: {} });
    yield* settle;
    yield* send({ id: 2, method: "Page.getFrameTree", sessionId: "t3-preview-page" });
    yield* settle;

    yield* Effect.promise(async () => {
      answerFrameTree();
      // Past the debugger's answer, before the relay's own reply.
      await Promise.resolve();
      debuggee.emit("message", {}, "Page.frameNavigated", { frame: { id: "F" } }, "");
    });
    const messages = yield* Fiber.join(reader);
    expect(messages.map(({ id, method }) => id ?? method)).toEqual([2, "Page.frameNavigated"]);
  }),
);
