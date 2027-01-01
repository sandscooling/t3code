import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import {
  deriveMessagesTimelineRows,
  isTimelineMinimapTurnVisible,
  type MessagesTimelineRow,
  resolveTimelineMinimapCurrentIndex,
} from "./MessagesTimeline.logic";
import { timelineMinimapFileMarkClass } from "./timelineMinimapFiles.fork";
import { deriveTimelineMinimapItems, resolveTimelineMinimapPreview } from "./timelineMinimapItems";

function messageRow(id: string, message: Partial<ChatMessage>): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt: "2026-10-25T00:00:00.000Z",
    durationStart: "2026-10-25T00:00:00.000Z",
    showAssistantMeta: false,
    showAssistantTimestamp: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
    message: {
      id: MessageId.make(id),
      role: "user",
      text: id,
      runId: null,
      streaming: false,
      createdAt: "2026-10-25T00:00:00.000Z",
      updatedAt: "2026-10-25T00:00:00.000Z",
      ...message,
    },
  } as MessagesTimelineRow;
}

const HTML_PAGE = { attachmentId: "page", title: "Q4 __draft__", height: 400 };

function htmlRow(id: string): MessagesTimelineRow {
  return {
    kind: "html-render",
    id,
    createdAt: "2026-10-25T00:00:00.000Z",
    htmlRender: HTML_PAGE,
  } as MessagesTimelineRow;
}

const replyTitles = (text: string, message: Partial<ChatMessage> = {}) =>
  deriveTimelineMinimapItems([messageRow("reply", { role: "assistant", text, ...message })]).map(
    (item) => item.fileTitle,
  );

describe("deriveTimelineMinimapItems", () => {
  it("ticks only messages the user typed", () => {
    const rows = [
      messageRow("typed", { createdBy: "user", creationSource: "web" }),
      messageRow("answer", { role: "assistant", text: "reply" }),
      messageRow("legacy", {}),
      messageRow("wake", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("mcp:session:worker"),
      }),
      messageRow("notice", { createdBy: "system", creationSource: "server" }),
      messageRow("scheduled", {
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:sync"),
      }),
      messageRow("relayed", { createdBy: "user", senderThreadId: ThreadId.make("thread:other") }),
    ];

    const items = deriveTimelineMinimapItems(rows);

    expect(items.map((item) => item.id)).toEqual(["typed", "legacy"]);
    expect(items[0]?.assistantText).toBe("reply");
  });

  it.each([
    ["a file link", "See [the report](/tmp/report.html).", "report.html"],
    ["a name Markdown would style", "[init](/src/__init__.py)", "__init__.py"],
    ["a path with spaces", "[r](</home/k/My Files/a_b_c.md>)", "a_b_c.md"],
    ["a line position", "[code](src/app.ts:12)", "app.ts"],
    ["a file: URL", "[r](file:///tmp/my%20page.html)", "my page.html"],
    ["a reference link", "[r][1]\n\n[1]: /tmp/notes.md", "notes.md"],
    ["an embedded image", "![shot](/tmp/shot.png)", "shot.png"],
    ["a project-relative image", "![shot](shots/rail.png)", "rail.png"],
    ["an embedded video", "![clip](</tmp/my clip.mp4>)", "my clip.mp4"],
    ["several files", "[a](/tmp/a.md) [b](/tmp/b.md) ![c](/tmp/c.png)", "a.md +2"],
    ["one file linked twice", "[a](/tmp/a.md) and [line 4](/tmp/a.md:4)", "a.md"],
  ])("ticks a reply holding %s", (_label, text, title) => {
    expect(replyTitles(text)).toEqual([title]);
  });

  it.each([
    ["a web link", "[docs](https://example.com/a.html)"],
    ["a web image", "![logo](https://example.com/logo.png)"],
    ["a thread link", "[worker](t3code://threads/env/thread-1)"],
    ["inline code", "Edited `src/app.ts` and `[a](/tmp/a.md)`."],
    ["a link in a code fence", "```md\n[a](/tmp/a.md)\n```"],
  ])("gives no tick for %s", (_label, text) => {
    expect(replyTitles(text)).toEqual([]);
  });

  it("gives an HTML page a tick with its title", () => {
    expect(deriveTimelineMinimapItems([htmlRow("page")])).toEqual([
      { id: "page", rowIndex: 0, userText: null, assistantText: null, fileTitle: "Q4 __draft__" },
    ]);
  });

  it("ticks a reply only once it has finished streaming", () => {
    const text = "[a](/tmp/a.md)";
    expect(replyTitles(text, { streaming: true })).toEqual([]);
    expect(replyTitles(text, { streaming: false })).toEqual(["a.md"]);
  });

  it("gives no tick to another agent's message that links a file", () => {
    const wake = messageRow("wake", {
      text: "[a](/tmp/a.md)",
      createdBy: "agent",
      senderThreadId: ThreadId.make("mcp:session:worker"),
    });
    expect(deriveTimelineMinimapItems([wake])).toEqual([]);
  });

  it("keeps the user's own ticks and reply preview when the turn presents files", () => {
    const items = deriveTimelineMinimapItems([
      messageRow("typed", { text: "Write [this](/tmp/mine.md) up" }),
      messageRow("update", { role: "assistant", text: "Draft: [a](/tmp/a_b_c.md)" }),
      htmlRow("page"),
      messageRow("answer", { role: "assistant", text: "All done" }),
    ]);

    expect(items.map((item) => [item.id, item.rowIndex])).toEqual([
      ["typed", 0],
      ["update", 1],
      ["page", 2],
    ]);
    expect(items[0]).toEqual({
      id: "typed",
      rowIndex: 0,
      userText: "Write [this](/tmp/mine.md) up",
      assistantText: "All done",
    });
    expect(resolveTimelineMinimapPreview(items[1]!)).toMatchObject({
      userText: null,
      assistantText: "Draft: a",
      fileTitle: "a_b_c.md",
    });
  });

  it("colors a shared strip as a file when any of its items is one", () => {
    const [typed, file] = deriveTimelineMinimapItems([messageRow("typed", {}), htmlRow("page")]);
    expect(timelineMinimapFileMarkClass([typed!], false)).toBeUndefined();
    expect(timelineMinimapFileMarkClass([typed!, file!], false)).toBeDefined();
  });

  it("splits a turn at its file ticks for the in-view and current marks", () => {
    // typed 0, work 1, file 2, work 3 and 4 to the end of the thread.
    const rowIndices = [0, 2];
    const inView = (start: number, end: number) =>
      rowIndices.map((row, index) =>
        isTimelineMinimapTurnVisible(row, rowIndices[index + 1], start, end),
      );
    const current = (visibleStart: number, visibleEnd: number) =>
      resolveTimelineMinimapCurrentIndex({ visibleStart, visibleEnd, rowIndices });

    expect(inView(0, 1)).toEqual([true, false]);
    expect(inView(1, 2)).toEqual([true, true]);
    expect(inView(3, 4)).toEqual([false, true]);
    expect([current(0, 2), current(1, 1), current(1, 2), current(3, 4)]).toEqual([0, 0, 1, 1]);
  });

  it("loses a folded turn's mid-turn file, but not its HTML page or final reply", () => {
    const runId = RunId.make("run-1");
    const createdAt = "2026-10-25T00:00:00.000Z";
    const reply = (id: string): TimelineEntry => {
      const row = messageRow(id, { role: "assistant", text: `[${id}](/tmp/${id}.md)`, runId });
      if (row.kind !== "message") throw new Error("expected a message row");
      return { id, kind: "message", createdAt, message: row.message };
    };
    const timelineEntries: TimelineEntry[] = [
      reply("mid"),
      { id: "page", kind: "html-render", createdAt, runId, htmlRender: HTML_PAGE },
      reply("final"),
    ];
    const ticks = (expanded: boolean) =>
      deriveTimelineMinimapItems(
        deriveMessagesTimelineRows({
          timelineEntries,
          expandedRunIds: new Set(expanded ? [runId] : []),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        }),
      ).map((item) => item.id);

    expect(ticks(false)).toEqual(["page", "final"]);
    expect(ticks(true)).toEqual(["mid", "page", "final"]);
  });
});
