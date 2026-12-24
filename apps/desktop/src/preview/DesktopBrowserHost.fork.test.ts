import { expect, it, vi } from "@effect/vitest";
import { DesktopBrowserEvent } from "@t3tools/contracts/desktopBrowser";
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

// Fork keys skip upstream's `send`, and Electron reports each as a press at the guest.
it.effect("keeps a late download with the agent after its key, until a person presses one", () =>
  Effect.gen(function* () {
    let time = 10_000;
    using _now = vi.spyOn(performance, "now").mockImplementation(() => time);
    const debuggee = Object.assign(new NodeEvents.EventEmitter(), {
      sendCommand: (method: string, params: Record<string, unknown> = {}) => {
        if (method === "Page.getFrameTree") {
          return Promise.resolve({ frameTree: { frame: { id: "MAIN" } } });
        }
        if (method === "Page.createIsolatedWorld") {
          return Promise.resolve({ executionContextId: 1 });
        }
        if (method === "Target.getTargetInfo") {
          return Promise.resolve({ targetInfo: { targetId: "GUEST" } });
        }
        if (method !== "Runtime.evaluate") return Promise.resolve({});
        const focusWalk = String(params["expression"]).includes("__t3KeyTarget = active");
        const value = focusWalk ? { frame: false, multiline: false } : null;
        return Promise.resolve({ result: { value } });
      },
    });
    const webContents = Object.assign(new NodeEvents.EventEmitter(), {
      getURL: () => "http://localhost/",
      getTitle: () => "Page",
      getUserAgent: () => "Electron",
      isLoadingMainFrame: () => false,
      isDestroyed: () => false,
      isCrashed: () => false,
      setIgnoreMenuShortcuts: () => undefined,
      // Electron emits both inside the call.
      sendInputEvent: (packet: { readonly type: string }) => {
        webContents.emit("before-input-event", {}, packet);
        webContents.emit("input-event", {}, packet);
      },
    });
    const guest = webContents as unknown as Electron.WebContents;
    const host = yield* DesktopBrowserHost.make;
    host.attach(key, { webContents: guest, debugger: debuggee as unknown as Electron.Debugger });
    const pressEnter = (id: number) =>
      Effect.gen(function* () {
        const reply = yield* host.events.pipe(
          Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
          Stream.filter((event) => event.type === "cdp" && decodeMessage(event.message).id === id),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const params = { type: "rawKeyDown", key: "Enter" };
        yield* host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Input.dispatchKeyEvent",
              params,
              sessionId: "t3-preview-page",
            }),
          }),
        );
        yield* Fiber.join(reply);
        time += 60_000;
      });

    yield* pressEnter(1);
    expect(host.humanStartedDownload(guest), "after the agent's key").toBe(false);
    webContents.emit("before-input-event", {}, { type: "keyDown" });
    expect(host.humanStartedDownload(guest), "after a person's key").toBe(true);
    yield* pressEnter(2);
    expect(host.humanStartedDownload(guest), "after the agent's next key").toBe(false);
  }),
);
