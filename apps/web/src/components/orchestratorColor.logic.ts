import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { SidebarOrchestratorColor } from "@t3tools/contracts/settings";
import { msg, mSource, type Msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

/**
 * Fork: orchestrator card swatches, spelled out so Tailwind generates them (500 light, 400 dark).
 * `light-dark()` rather than `dark:` keeps one class's specificity, so a lifted row's `shadow-lg`
 * still wins. The bar is an inset shadow so it follows the rounded corners and moves nothing.
 */
const ORCHESTRATOR_COLORS: ReadonlyArray<{
  readonly id: SidebarOrchestratorColor;
  /** A `msg()` message. */
  readonly label: string | Msg;
  readonly className: string;
}> = [
  {
    id: "red",
    label: msg({ context: "color" })`Red`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-red-500),var(--color-red-400))]",
  },
  {
    id: "orange",
    label: msg({ context: "color" })`Orange`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-orange-500),var(--color-orange-400))]",
  },
  {
    id: "amber",
    label: msg({ context: "color" })`Amber`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-amber-500),var(--color-amber-400))]",
  },
  {
    id: "green",
    label: msg({ context: "color" })`Green`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-green-500),var(--color-green-400))]",
  },
  {
    id: "teal",
    label: msg({ context: "color" })`Teal`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-teal-500),var(--color-teal-400))]",
  },
  {
    id: "blue",
    label: msg({ context: "color" })`Blue`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-blue-500),var(--color-blue-400))]",
  },
  {
    id: "violet",
    label: msg({ context: "color" })`Violet`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-violet-500),var(--color-violet-400))]",
  },
  {
    id: "pink",
    label: msg({ context: "color" })`Pink`,
    className: "shadow-[inset_4px_0_0_light-dark(var(--color-pink-500),var(--color-pink-400))]",
  },
];

export function orchestratorColorClassName(color: SidebarOrchestratorColor): string {
  return ORCHESTRATOR_COLORS.find((entry) => entry.id === color)?.className ?? "";
}

export type OrchestratorColorMenuId =
  | "orchestrator-color"
  | "orchestrator-color:none"
  | `orchestrator-color:${SidebarOrchestratorColor}`;

/** The "Orchestrator color" submenu, with the project's current tint checked. */
export function buildOrchestratorColorMenuItem(
  current: SidebarOrchestratorColor | null,
  resolve: MessageResolver = mSource,
): ContextMenuItem<OrchestratorColorMenuId> {
  return {
    id: "orchestrator-color",
    label: resolve(msg("Orchestrator color")),
    children: [
      {
        id: "orchestrator-color:none",
        label: resolve(msg({ context: "no color" })`None`),
        checked: current === null,
      },
      ...ORCHESTRATOR_COLORS.map((entry, index) => ({
        id: `orchestrator-color:${entry.id}` as const,
        label: resolve(entry.label),
        checked: current === entry.id,
        separatorBefore: index === 0,
      })),
    ],
  };
}

/**
 * The tint a clicked menu id picks: a color, `null` for None, or `undefined`
 * when the id is not one of this submenu's.
 */
export function parseOrchestratorColorMenuId(
  id: string | null | undefined,
): SidebarOrchestratorColor | null | undefined {
  if (id === "orchestrator-color:none") return null;
  return ORCHESTRATOR_COLORS.find((entry) => id === `orchestrator-color:${entry.id}`)?.id;
}

/**
 * Orchestrators are top-level threads titled exactly "Orchestrator" (spawning does not count:
 * chained crews release each successor to top level). A spawned thread is crew only when its
 * spawner is listed and in the same project; otherwise it is top-level in its own project.
 */
export function orchestratorThreadIds(
  threads: ReadonlyArray<{
    readonly id: string;
    readonly environmentId?: string | undefined;
    readonly projectId?: string | undefined;
    readonly title?: string | undefined;
    readonly spawnedByThreadId?: string | null | undefined;
  }>,
): ReadonlySet<string> {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const orchestrators = new Set<string>();
  for (const thread of threads) {
    if (thread.title !== "Orchestrator") continue;
    const spawner = thread.spawnedByThreadId != null ? byId.get(thread.spawnedByThreadId) : null;
    const isCrew =
      spawner != null &&
      spawner.environmentId === thread.environmentId &&
      spawner.projectId === thread.projectId;
    if (!isCrew) orchestrators.add(thread.id);
  }
  return orchestrators;
}

/** Writes one tint for every given project key; `null` clears it. */
export function withOrchestratorColor(
  colors: Readonly<Record<string, SidebarOrchestratorColor>>,
  projectKeys: ReadonlyArray<string>,
  color: SidebarOrchestratorColor | null,
): Record<string, SidebarOrchestratorColor> {
  const next = { ...colors };
  for (const key of projectKeys) {
    if (color === null) delete next[key];
    else next[key] = color;
  }
  return next;
}
