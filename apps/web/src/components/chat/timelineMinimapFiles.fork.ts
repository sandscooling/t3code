// Fork-owned: minimap ticks for the files and pages an agent presents.
import { chatMarkdownImageSource } from "@t3tools/shared/markdownHast";
import { classifyMarkdownImageSource, parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";
import { fileBasename } from "@t3tools/shared/path";
import type { Nodes } from "hast";

import { normalizeMarkdownLinkHrefKey } from "~/markdown-links";
import { renderCodexInlineDirectivesAsMarkdown } from "~/markdown/markdownText";
import { markdownTree } from "~/markdown/wordsHast";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import type { TimelineMinimapItem } from "./timelineMinimapItems";

// A link, a reference definition, an autolink or a raw tag. Anything else cannot name a file,
// and a match only means the text is worth parsing.
const MAY_LINK = /\]\(|\]:|<(?:a|img|file:)/i;

function linkedFilePath(node: Nodes): string | null {
  if (node.type !== "element") return null;
  if (node.tagName === "a" && typeof node.properties.href === "string") {
    return parseMarkdownFileLink(normalizeMarkdownLinkHrefKey(node.properties.href))?.path ?? null;
  }
  if (node.tagName === "img") {
    // Only the name is read here, so any root turns a project-relative path into a file.
    const image = classifyMarkdownImageSource(
      chatMarkdownImageSource(node.properties)?.classifiedSrc,
      "/",
    );
    return image._tag === "WorkspaceFile" ? image.path : null;
  }
  return null;
}

/** "report.html", or "report.html +2" when the text presents more files. */
function presentedFilesTitle(text: string): string | null {
  const markdown = renderCodexInlineDirectivesAsMarkdown(text);
  if (!MAY_LINK.test(markdown)) return null;
  const paths = new Set<string>();
  const visit = (node: Nodes) => {
    const path = linkedFilePath(node);
    if (path !== null) paths.add(path);
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(markdownTree(markdown));
  const [first] = paths;
  if (first === undefined) return null;
  return paths.size > 1 ? `${fileBasename(first)} +${paths.size - 1}` : fileBasename(first);
}

// Rows are read on every streaming update. The turn item outlives the message object, which a
// full timeline rebuild replaces.
const titles = new WeakMap<object, string | null>();

/** The tick of a row that presents a file or an HTML page, or null for any other row. */
export function timelineMinimapFileItem(
  row: MessagesTimelineRow | undefined,
  rowIndex: number,
): TimelineMinimapItem | null {
  if (row?.kind === "html-render") {
    const fileTitle = row.htmlRender.title;
    return { id: row.id, rowIndex, userText: null, assistantText: null, fileTitle };
  }
  if (row?.kind !== "message" || row.message.role !== "assistant" || row.message.streaming) {
    return null;
  }
  const key = row.projectedItem?.item ?? row.message;
  let fileTitle = titles.get(key);
  if (fileTitle === undefined) {
    fileTitle = presentedFilesTitle(row.message.text);
    titles.set(key, fileTitle);
  }
  return fileTitle === null
    ? null
    : { id: row.id, rowIndex, userText: null, assistantText: row.message.text, fileTitle };
}

/** The strip's colors when any item it stands for is a file, over the ones the user's own ticks use. */
export function timelineMinimapFileMarkClass(
  items: ReadonlyArray<TimelineMinimapItem>,
  active: boolean,
): string | undefined {
  if (!items.some((item) => item.fileTitle !== undefined)) return undefined;
  return active
    ? "bg-info-foreground after:bg-info-foreground"
    : "bg-info-foreground/75 after:bg-info-foreground";
}
