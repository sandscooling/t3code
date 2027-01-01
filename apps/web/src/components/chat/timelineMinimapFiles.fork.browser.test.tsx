// Fork-owned: the real timeline draws and jumps to file ticks.
import type { LegendListRef } from "@legendapp/list/react";
import { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

const CREATED_AT = "2026-03-17T19:12:28.000Z";

type Entry = ComponentProps<typeof MessagesTimeline>["timelineEntries"][number];

function message(id: string, role: "user" | "assistant", text: string): Entry {
  return {
    id,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  };
}

it("draws a distinct tick for a reply that links a file and jumps to that reply", async () => {
  const filler = "A long paragraph of reply text.\n\n".repeat(20);
  const entries = Array.from({ length: 8 }, (_, index) => [
    message(`user-${index}`, "user", `Question ${index}`),
    message(
      `reply-${index}`,
      "assistant",
      index === 2 ? `The page is [ready](/tmp/__init__.py).\n\n${filler}` : filler,
    ),
  ]).flat();
  const container = document.createElement("div");
  container.style.cssText = "height: 800px; width: 1000px; display: flex; flex-direction: column;";
  await using screen = await render(
    <MessagesTimeline
      isWorking={false}
      listRef={createRef<LegendListRef | null>()}
      latestRun={null}
      turnDiffSummaries={[]}
      runs={[]}
      routeThreadKey="environment-local:thread-minimap-files"
      onOpenThread={() => {}}
      onForkFromRun={async () => {}}
      supportsConversationRollback={false}
      onRevertToTurnCount={() => {}}
      isRevertingCheckpoint={false}
      onImageExpand={() => {}}
      activeThreadEnvironmentId={EnvironmentId.make("environment-local")}
      markdownCwd={undefined}
      resolvedTheme="light"
      timestampFormat="locale"
      workspaceRoot={undefined}
      anchorMessageId={null}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      contentInsetEndAdjustment={0}
      emptyPlaceholderInset={0}
      liveFollowEnabled
      onIsAtEndChange={() => {}}
      timelineEntries={entries}
    />,
    { container },
  );
  const strips = () => [...container.querySelectorAll<HTMLElement>("[data-minimap-strip]")];
  await vi.waitFor(() => expect(strips()).toHaveLength(9));
  // user-0, user-1, user-2, reply-2, user-3, ...
  const colors = strips().map((strip) => getComputedStyle(strip).backgroundColor);
  expect(new Set(colors.filter((_, index) => index !== 3)).size).toBe(1);
  expect(colors[3]).not.toBe(colors[0]);

  const viewport = container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  const offsetOf = (text: string) => {
    const element = [...viewport.querySelectorAll("p, a, div")].findLast((node) =>
      node.textContent?.startsWith(text),
    );
    return element
      ? element.getBoundingClientRect().top - viewport.getBoundingClientRect().top
      : Number.NaN;
  };
  const rail = screen.getByRole("button", { name: /^Jump to message/ });
  rail.element().focus();
  await userEvent.keyboard("{Home}{ArrowDown}{ArrowDown}{ArrowDown}");
  await expect
    .element(screen.getByRole("button", { name: "Jump to message: __init__.py" }))
    .toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  const expectAtTop = (text: string) =>
    vi.waitFor(() => {
      expect(offsetOf(text)).toBeGreaterThanOrEqual(0);
      expect(offsetOf(text)).toBeLessThan(80);
    });
  await expectAtTop("The page is");

  await userEvent.click(screen.getByRole("button", { name: "Previous turn" }));
  await expectAtTop("Question 2");
  await userEvent.click(screen.getByRole("button", { name: "Next turn" }));
  await expectAtTop("The page is");
});
