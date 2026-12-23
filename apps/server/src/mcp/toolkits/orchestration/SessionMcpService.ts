/**
 * Fork-owned: the `session_*` MCP tools on Orchestrator v2. A session is a named top-level thread
 * the user can watch and talk to, filed under a group and linked to its spawner, so an orchestrator
 * can run a crew across projects. v2's `delegate_task` children are hidden subagents and its thread
 * tools stop at the caller's project; these reach any project by threadId.
 */
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult } from "@t3tools/contracts/git";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ALL_PROJECTS,
  OrchestrationToolError,
  SESSION_HANDOFF_PREDECESSORS_MAX,
  SESSION_SUCCESSOR_MAX_HOPS,
  type SessionIdleHandoffSetting,
  type SessionIdleHandoffInput,
  type SessionIdleHandoffResult,
  type SessionListInput,
  type SessionListResult,
  type SessionModelOption,
  type SessionModelsInput,
  type SessionModelsResult,
  type SessionPendingQuestion,
  type SessionProjectsInput,
  type SessionProjectsResult,
  type SessionReleaseInput,
  type SessionReleaseResult,
  type SessionRenameInput,
  type SessionRenameResult,
  type SessionSettleInput,
  type SessionSettleResult,
  type SessionSpawnInput,
  type SessionSpawnResult,
  type SessionStatus,
  type SessionWakeInput,
  type SessionWakeResult,
} from "@t3tools/contracts/orchestrationTools";
import {
  isListedThreadLineage,
  type ThreadGroup,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { scheduledTaskThreadMode } from "@t3tools/contracts/scheduledTask";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  createModelSelection,
  getProviderOptionCurrentValue,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { checkAttachedWorktree, type ListedWorktree } from "../../../git/attachedWorktrees.ts";
import * as GitWorkflow from "../../../git/GitWorkflowService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import * as SessionIdleHandoff from "../../../orchestration-v2/SessionIdleHandoff.fork.ts";
import * as SessionWakeFailureNotice from "../../../orchestration-v2/SessionWakeFailureNotice.fork.ts";
import * as SessionWakeSteering from "../../../orchestration-v2/SessionWakeSteering.fork.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";

type Result<A> = Effect.Effect<A, OrchestrationToolError>;

export class SessionMcpService extends Context.Service<
  SessionMcpService,
  {
    readonly spawn: (
      scope: McpInvocationScope,
      input: SessionSpawnInput,
    ) => Result<SessionSpawnResult>;
    readonly models: (
      scope: McpInvocationScope,
      input: SessionModelsInput,
    ) => Result<SessionModelsResult>;
    readonly projects: (
      scope: McpInvocationScope,
      input: SessionProjectsInput,
    ) => Result<SessionProjectsResult>;
    readonly list: (
      scope: McpInvocationScope,
      input: SessionListInput,
    ) => Result<SessionListResult>;
    readonly wake: (
      scope: McpInvocationScope,
      input: SessionWakeInput,
    ) => Result<SessionWakeResult>;
    readonly settle: (
      scope: McpInvocationScope,
      input: SessionSettleInput,
    ) => Result<SessionSettleResult>;
    readonly rename: (
      scope: McpInvocationScope,
      input: SessionRenameInput,
    ) => Result<SessionRenameResult>;
    readonly release: (
      scope: McpInvocationScope,
      input: SessionReleaseInput,
    ) => Result<SessionReleaseResult>;
    readonly idleHandoff: (
      scope: McpInvocationScope,
      input: SessionIdleHandoffInput,
    ) => Result<SessionIdleHandoffResult>;
  }
>()("t3/mcp/toolkits/orchestration/SessionMcpService") {}

const toolError = (reason: OrchestrationToolError["reason"], detail?: string) =>
  new OrchestrationToolError({ reason, ...(detail === undefined ? {} : { detail }) });

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const requireMessage = (message: string) =>
  message.trim().length === 0
    ? toolError("invalid-name", "message must not be empty")
    : Effect.void;

/**
 * Where a session stands, for an orchestrator deciding whether to wait. A run finishing up counts as
 * running; background work a finished turn left behind shows as monitoring. `held` means the server
 * paused its queue (Stop, restart, provider failure); the shell presents only the newest unheld run,
 * so without it a session with stuck messages reads as ready.
 */
const sessionStatus = (thread: OrchestrationV2ThreadShell, held: boolean): SessionStatus =>
  thread.activeRunId !== null || thread.activityRunStatus != null || thread.status === "queued"
    ? "running"
    : held
      ? "held"
      : (thread.pendingBackgroundTasks ?? []).length > 0
        ? "monitoring"
        : "ready";

// A lane is filed as an upstream thread group named after it. Group ids allow no dots.
const laneGroup = (lane: string): ThreadGroup => ({ id: lane.replaceAll(".", "-"), name: lane });

const PREVIEW_LIMIT = 160;

const snippet = (text: string | undefined) => {
  const flat = text?.replace(/\s+/g, " ").trim() ?? "";
  if (flat.length === 0) return null;
  const characters = Array.from(flat);
  return characters.length <= PREVIEW_LIMIT
    ? flat
    : `${characters
        .slice(0, PREVIEW_LIMIT - 1)
        .join("")
        .trimEnd()}\u2026`;
};

/** The first question's text for a user-input request, the prompt or reason for an approval. */
const requestPreview = (item: OrchestrationV2TurnItem | undefined) => {
  if (item?.type === "approval_request") return snippet(item.prompt ?? item.reason);
  if (item?.type !== "user_input_request") return null;
  const [first, ...rest] = item.questions;
  const text = snippet(first?.question);
  return text === null || rest.length === 0 ? text : `${text} (+${rest.length} more)`;
};

/** Finds a project by the projectId, name, or path session_projects reports. */
const resolveProject = Effect.fn("SessionMcpService.resolveProject")(function* (
  projects: ReadonlyArray<Project>,
  ref: string,
) {
  const byId = projects.find((project) => project.id === ref);
  const matches = byId
    ? [byId]
    : projects.filter((project) => project.title === ref || project.workspaceRoot === ref);
  const target = matches[0];
  if (target === undefined) {
    return yield* toolError(
      "project-not-found",
      `no project is named ${ref}; session_projects lists ${projects.map((project) => project.title).join(", ")}`,
    );
  }
  if (matches.length > 1) {
    return yield* toolError(
      "ambiguous-name",
      `${matches.length} projects are named ${ref}; pass the projectId from session_projects`,
    );
  }
  return target;
});

/**
 * Finds the one session a tool was pointed at. A threadId reaches any
 * project, and wins outright since it is unique; it is also the only handle
 * on a session whose prose title could never pass the name pattern. A name
 * only resolves in the caller's own project, where names are unique.
 */
const resolveSession = Effect.fn("SessionMcpService.resolveSession")(function* (
  sessions: ReadonlyArray<OrchestrationV2ThreadShell>,
  caller: OrchestrationV2ThreadShell,
  ref: string,
) {
  const byId = sessions.find((thread) => thread.id === ref);
  const matches = byId
    ? [byId]
    : sessions.filter((thread) => thread.projectId === caller.projectId && thread.title === ref);
  if (matches.length === 0) {
    return yield* toolError(
      "thread-not-found",
      `no open or settled session has the threadId ${ref}, and none in your project has that name`,
    );
  }
  const target = matches[0];
  if (matches.length > 1 || target === undefined) {
    return yield* toolError(
      "ambiguous-name",
      `${matches.length} open sessions are named ${ref}; rename all but one`,
    );
  }
  return target;
});

/** A message the user typed: not a wake, a scheduled task's post, or an idle compaction. */
const typedByUser = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.idleCompaction === undefined;

/**
 * Who reads a wake to a session that handed off: the live end of its successor links. The caller
 * on that chain (a successor questioning its predecessor) reaches the session it named, and a
 * session the user wrote in after its successor started keeps its wakes. A link to an archived,
 * deleted or missing session, or back into the chain, ends at the last session reached.
 */
const wakeDestination = Effect.fn("SessionMcpService.wakeDestination")(function* (
  sessions: ReadonlyArray<OrchestrationV2ThreadShell>,
  caller: OrchestrationV2ThreadShell,
  target: OrchestrationV2ThreadShell,
  userTypedSince: (threadId: ThreadId, since: DateTime.Utc) => Result<boolean>,
) {
  const chain = [target];
  for (let hop = 0; hop < SESSION_SUCCESSOR_MAX_HOPS; hop += 1) {
    const linked = chain[chain.length - 1]?.successorThreadId;
    const next = linked == null ? undefined : sessions.find((thread) => thread.id === linked);
    if (next === undefined || chain.includes(next)) break;
    chain.push(next);
  }
  if (chain.some((thread) => thread.id === caller.id)) return target;
  for (const [index, thread] of chain.entries()) {
    const successor = chain[index + 1];
    if (successor === undefined) return thread;
    // The shell's mark moves when a queued message starts (updatedAt), so only a hop it flags is
    // read, and the message's createdAt is what is compared.
    const marked = thread.latestUserAuthoredMessageAt;
    if (
      marked != null &&
      DateTime.isGreaterThan(marked, successor.createdAt) &&
      (yield* userTypedSince(thread.id, successor.createdAt))
    ) {
      return thread;
    }
  }
  return target;
});

const describeOption = (descriptor: ProviderOptionDescriptor): SessionModelOption => {
  const fallback = getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    label: descriptor.label,
    type: descriptor.type,
    ...(descriptor.type === "select"
      ? { choices: descriptor.options.map((choice) => choice.id) }
      : {}),
    ...(fallback === undefined ? {} : { default: fallback }),
  };
};

const modelOptionDescriptors = (model: ServerProvider["models"][number]) =>
  model.capabilities?.optionDescriptors ?? [];

/**
 * Turns spawn's optional provider, model, and options into the new thread's selection; nothing asked
 * for copies the caller's. It is checked against the provider registry here, because a bad slug
 * would otherwise fail inside the provider after the thread exists, with no reason given.
 */
const resolveSpawnModel = Effect.fn("SessionMcpService.resolveSpawnModel")(function* (
  providers: ReadonlyArray<ServerProvider>,
  inherited: ModelSelection,
  input: SessionSpawnInput,
) {
  if (input.instanceId === undefined && input.model === undefined && input.options === undefined) {
    return inherited;
  }
  const instanceId = input.instanceId ?? inherited.instanceId;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) {
    return yield* toolError(
      "invalid-model",
      `no usable provider ${instanceId}; session_models lists ${providers.map((candidate) => candidate.instanceId).join(", ")}`,
    );
  }

  const sameProvider = provider.instanceId === inherited.instanceId;
  const requested =
    input.model ??
    (sameProvider
      ? inherited.model
      : (provider.models.find((model) => model.isDefault) ?? provider.models[0])?.slug);
  const slug =
    requested === undefined
      ? null
      : resolveSelectableModel(provider.driver, requested, provider.models);
  const model = provider.models.find((candidate) => candidate.slug === slug);
  if (model === undefined) {
    return yield* toolError(
      "invalid-model",
      `${provider.instanceId} has no model ${requested ?? "(none listed)"}; call session_models with instanceId ${provider.instanceId} for its slugs`,
    );
  }

  if (input.options === undefined) {
    // The caller's options only mean something on the caller's own model.
    const keepOptions = sameProvider && model.slug === inherited.model;
    return createModelSelection(
      provider.instanceId,
      model.slug,
      keepOptions ? inherited.options : undefined,
    );
  }
  const descriptors = modelOptionDescriptors(model);
  for (const option of input.options) {
    const descriptor = descriptors.find((candidate) => candidate.id === option.id);
    const valid =
      descriptor?.type === "select"
        ? descriptor.options.some((choice) => choice.id === option.value)
        : descriptor?.type === "boolean" && typeof option.value === "boolean";
    if (!valid) {
      return yield* toolError(
        "invalid-model",
        `${model.slug} does not accept ${option.id}=${String(option.value)}; it takes ${
          descriptors
            .map((candidate) =>
              candidate.type === "select"
                ? `${candidate.id}=${candidate.options.map((choice) => choice.id).join("|")}`
                : `${candidate.id}=true|false`,
            )
            .join(", ") || "no options"
        }`,
      );
    }
  }
  return createModelSelection(provider.instanceId, model.slug, input.options);
});

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projectService = yield* ProjectService.ProjectService;
  const registry = yield* ProviderRegistry;
  const git = yield* GitWorkflow.GitWorkflowService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const idleHandoffs = yield* SessionIdleHandoff.SessionIdleHandoffService;
  const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;

  /**
   * Threads with a held queued run. Upstream holds a thread's queue after a
   * Stop, a server restart, or a provider failure, until a user resumes it,
   * and the thread shell never shows those runs, so the session tools read
   * them here, from the projection.
   */
  const heldQueueThreadIds = Effect.suspend(
    () => sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
      WHERE status = 'queued' AND json_extract(payload_json, '$.queueHeld') = 1
    `,
  ).pipe(
    Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
    Effect.mapError((error) => toolError("dispatch-failed", describe(error))),
  );
  const hasHeldQueue = (threadId: ThreadId) =>
    sql<{ readonly held: number }>`
      SELECT 1 AS held FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status = 'queued'
        AND json_extract(payload_json, '$.queueHeld') = 1
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError((error) => toolError("dispatch-failed", describe(error))),
    );
  /** Reads the one request's turn item; a preview it cannot read is null, never a failed call. */
  const pendingQuestion = Effect.fn("SessionMcpService.pendingQuestion")(function* (
    threadId: ThreadId,
    request: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>,
  ) {
    const preview = yield* threads
      .getThreadRecords(threadId, ["turnItems"], { turnItemRequestIds: [request.id] })
      .pipe(
        Effect.map(({ turnItems }) =>
          requestPreview(
            turnItems.find(
              (item) =>
                (item.type === "user_input_request" || item.type === "approval_request") &&
                item.requestId === request.id,
            ),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read a pending question's text", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
    return {
      askedAt: DateTime.formatIso(request.createdAt),
      kind: request.kind,
      preview,
    } satisfies SessionPendingQuestion;
  });

  const newCommandId = random.uuidV4().pipe(
    Effect.orDie,
    Effect.map((uuid) => CommandId.make(`mcp:session:${uuid}`)),
  );

  const dispatch = (command: Parameters<typeof threads.dispatch>[0]) =>
    threads
      .dispatch(command)
      .pipe(Effect.mapError((error) => toolError("dispatch-failed", describe(error))));

  /**
   * The calling session, which must hold the orchestration capability. The
   * session tools act as that thread, so an MCP client signed in from outside
   * T3 Code (no thread) is refused.
   */
  const loadCaller = Effect.fn("SessionMcpService.loadCaller")(function* (
    scope: McpInvocationScope,
  ) {
    if (!scope.capabilities.has("orchestration")) {
      return yield* toolError("capability-unavailable", "this credential cannot control threads");
    }
    if (scope.thread === undefined) {
      return yield* toolError(
        "thread-not-found",
        "the session tools act as the calling T3 thread; this MCP client is not running inside one",
      );
    }
    const caller = yield* threads
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.mapError((error) => toolError("thread-not-found", describe(error))));
    if (caller === null || caller.deletedAt !== null) {
      return yield* toolError("thread-not-found", "the calling session has no thread");
    }
    return caller;
  });

  const liveProjects = projectService.snapshot.pipe(
    Effect.map((snapshot) => snapshot.projects.filter((project) => project.deletedAt === null)),
    Effect.mapError((error) => toolError("dispatch-failed", describe(error))),
  );

  /**
   * Who is calling and what the tools can reach: every project on this server
   * and every top-level thread in them, settled ones included. Archived and
   * deleted threads are invisible, so archiving frees a name. Subagents that
   * delegate_task made are not sessions.
   */
  const loadScope = Effect.fn("SessionMcpService.loadScope")(function* (scope: McpInvocationScope) {
    const caller = yield* loadCaller(scope);
    const snapshot = yield* threads
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.mapError((error) => toolError("dispatch-failed", describe(error))));
    return {
      caller,
      sessions: snapshot.threads.filter(
        (thread) =>
          thread.archivedAt === null &&
          thread.deletedAt === null &&
          isListedThreadLineage(thread.lineage),
      ),
      projects: yield* liveProjects,
    };
  });

  /** Providers a spawned session can actually start on, the same bar the model picker uses. */
  const usableProviders = registry.getProviders.pipe(
    Effect.map((providers) =>
      providers.filter(
        (provider) => provider.enabled && provider.installed && isProviderAvailable(provider),
      ),
    ),
  );

  /** Every branch git reports checked out in a worktree of the project, paging through listRefs. */
  const listProjectWorktrees = Effect.fn("SessionMcpService.listProjectWorktrees")(
    function* (projectRoot: string) {
      const worktrees: Array<ListedWorktree> = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: VcsListRefsResult = yield* git.listRefs({
          cwd: projectRoot,
          refKind: "local",
          refresh: cursor === 0,
          cursor,
          limit: 200,
        });
        if (!page.isRepo) {
          return yield* toolError("invalid-worktree", `${projectRoot} is not a git repository`);
        }
        for (const ref of page.refs) {
          if (ref.worktreePath !== null) {
            worktrees.push({ branch: ref.name, path: ref.worktreePath });
          }
        }
        cursor = page.nextCursor;
      }
      return worktrees;
    },
    Effect.catchTags({
      GitCommandError: (error) =>
        toolError("invalid-worktree", `could not list git worktrees: ${error.message}`),
    }),
  );

  /**
   * Checks a worktree against what git lists for the project: it exists, is
   * not the main checkout, and git lists it, with `branch` checked out when
   * one is named.
   */
  const checkWorktree = Effect.fn("SessionMcpService.checkWorktree")(function* (
    project: Project,
    worktreePath: string,
    branch: string | null,
  ) {
    const checked = yield* checkAttachedWorktree({
      projectRoot: project.workspaceRoot,
      path: worktreePath,
      branch,
      worktrees: yield* listProjectWorktrees(project.workspaceRoot),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (!checked.ok) {
      return yield* toolError("invalid-worktree", checked.detail);
    }
    return checked;
  });

  /**
   * Where a spawned session runs: a worktree the caller created, another
   * session's worktree, the caller's own on a handoff, or the main checkout.
   * T3 only records the branch and path; it never creates the worktree, so an
   * inherited one is checked too, in case it was removed since.
   */
  const resolveSpawnWorktree = Effect.fn("SessionMcpService.resolveSpawnWorktree")(
    function* (input: {
      readonly spawn: SessionSpawnInput;
      readonly caller: OrchestrationV2ThreadShell;
      readonly sessions: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly project: Project;
    }) {
      const worktree = input.spawn.worktree;
      if (worktree !== undefined && !("sameAs" in worktree)) {
        const checked = yield* checkWorktree(input.project, worktree.path, worktree.branch);
        return { branch: checked.branch, worktreePath: checked.worktreePath };
      }
      // A worktree belongs to one repository, so it never follows a session
      // into another project.
      let inherited: { readonly branch: string | null; readonly worktreePath: string | null } = {
        branch: null,
        worktreePath: null,
      };
      if (worktree !== undefined) {
        const source = yield* resolveSession(input.sessions, input.caller, worktree.sameAs);
        if (source.projectId !== input.project.id && source.worktreePath !== null) {
          return yield* toolError(
            "invalid-worktree",
            `${source.title} runs in a worktree of another project; sameAs only shares a worktree within one project`,
          );
        }
        inherited = source;
      } else if (input.spawn.handoff === true && input.caller.projectId === input.project.id) {
        inherited = input.caller;
      }
      if (inherited.worktreePath !== null) {
        yield* checkWorktree(input.project, inherited.worktreePath, null);
      }
      return { branch: inherited.branch, worktreePath: inherited.worktreePath };
    },
  );

  /**
   * A handoff successor inherits the caller's spawner, so it is the caller's
   * sibling. A spawner deleted since would be refused by the metadata update,
   * so it is dropped instead.
   */
  const liveSpawner = (threadId: ThreadId | null | undefined) =>
    threadId == null
      ? Effect.succeed(null)
      : threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => (shell !== null && shell.deletedAt === null ? shell.id : null)),
          Effect.orElseSucceed(() => null),
        );

  /**
   * Rebinds every scheduled task bound to a replaced session onto its successor, through the
   * service so its destination checks run, and moves those tasks' runs still waiting in the
   * replaced session's queue, which would otherwise start a second orchestrator there. Anything
   * that will not move is reported, never failing a handoff whose successor already runs.
   */
  const moveScheduledTasks = Effect.fn("SessionMcpService.moveScheduledTasks")(function* (
    from: ThreadId,
    to: ThreadId,
    projectId: Project["id"],
  ) {
    const moved: Array<string> = [];
    const requeued: Array<string> = [];
    const failures: Array<string> = [];
    const failed = (what: string) => (cause: Cause.Cause<unknown>) => {
      failures.push(`${what}: ${describe(Cause.squash(cause))}`);
    };
    const tasks = yield* scheduledTasks.list().pipe(
      Effect.map((listed) => listed.tasks.filter((task) => task.threadId === from)),
      Effect.catchCause((cause) => {
        failed("could not list scheduled tasks")(cause);
        return Effect.succeed([]);
      }),
    );
    for (const task of tasks) {
      yield* scheduledTasks
        .upsert({
          id: task.id,
          // A task deleted since the list stays deleted.
          requireExisting: true,
          title: task.title,
          prompt: task.prompt,
          enabled: task.enabled,
          schedule: task.schedule,
          projectId,
          threadId: to,
          threadMode: scheduledTaskThreadMode(task),
          // A worktree belongs to one repository, so it never follows a task into another project.
          workspaceStrategy:
            task.projectId === projectId ? task.workspaceStrategy : { type: "root" },
          modelSelection: task.modelSelection,
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
          createdBy: task.createdBy,
          creationSource: task.creationSource,
        })
        .pipe(
          Effect.matchCauseEffect({
            onSuccess: () => Effect.sync(() => moved.push(task.id)),
            // Read again, so a task deleted since the list is not reported as still running.
            onFailure: (cause) =>
              scheduledTasks.list().pipe(
                Effect.map((listed) => listed.tasks.every((item) => item.id !== task.id)),
                Effect.orElseSucceed(() => false),
                Effect.map((gone) =>
                  gone
                    ? failures.push(`${task.title} (${task.id}) was deleted before it could move`)
                    : failed(`${task.title} (${task.id}) still runs in your thread`)(cause),
                ),
              ),
          }),
        );
    }

    // A run that already started is the caller's own turn and stays.
    const waiting = new Set<string>(moved);
    const queued =
      waiting.size === 0
        ? []
        : yield* threads
            .getThreadRecords(from, ["runs", "messages"], { messageRoles: ["user"] })
            .pipe(
              Effect.map((records) =>
                queuedRunsInDeliveryOrder(records).flatMap((run) => {
                  const message = records.messages.find((item) => item.id === run.userMessageId);
                  return message?.scheduledTaskId !== undefined &&
                    waiting.has(message.scheduledTaskId)
                    ? [{ run, message, scheduledTaskId: message.scheduledTaskId }]
                    : [];
                }),
              ),
              Effect.catchCause((cause) => {
                failed("could not read your queue for scheduled runs to move")(cause);
                return Effect.succeed([]);
              }),
            );
    for (const { run, message, scheduledTaskId } of queued) {
      // Cancelled first: a run sent twice would start the old session as a second orchestrator.
      const cancelled = yield* dispatch({
        type: "queued-run.cancel",
        commandId: yield* newCommandId,
        threadId: from,
        runId: run.id,
      }).pipe(Effect.exit);
      if (cancelled._tag === "Failure") {
        // Worded by where the run is now: it may have started or been cancelled meanwhile.
        const status = yield* threads.getThreadRecords(from, ["runs"], { runIds: [run.id] }).pipe(
          Effect.map(({ runs }) => runs.find((candidate) => candidate.id === run.id)?.status),
          Effect.orElseSucceed(() => undefined),
        );
        if (status === undefined || status === "queued") {
          failed(`the queued run of ${scheduledTaskId} still waits in your queue`)(cancelled.cause);
        } else {
          failures.push(
            `the run of ${scheduledTaskId} was no longer queued in your thread (it is ${status}), so it was not moved`,
          );
        }
        continue;
      }
      const commandId = yield* newCommandId;
      yield* threads
        .sendToThread({
          projectId,
          commandId,
          threadId: to,
          messageId: MessageId.make(`${message.id}:handoff:${commandId}`),
          scheduledTaskId,
          text: message.text,
          attachments: message.attachments,
          mode: "queue",
          ...(run.freshContext === true ? { freshContext: true } : {}),
          createdBy: message.createdBy,
          creationSource: message.creationSource,
        })
        .pipe(
          Effect.matchCause({
            onSuccess: () => {
              requeued.push(scheduledTaskId);
            },
            onFailure: failed(
              `the queued run of ${scheduledTaskId} was cancelled in your queue but not sent to the new session, so this firing is lost (run_scheduled_task_now ${scheduledTaskId} fires it again)`,
            ),
          }),
        );
    }
    return {
      movedScheduledTasks: moved,
      requeuedScheduledRuns: requeued,
      ...(failures.length === 0 ? {} : { scheduledTaskMoveError: failures.join("; ") }),
    };
  });

  const spawn = Effect.fn("SessionMcpService.spawn")(function* (
    scope: McpInvocationScope,
    input: SessionSpawnInput,
  ) {
    yield* requireMessage(input.message);
    // A handoff successor takes the caller's place under the caller's
    // spawner, and detaching it silently would hide it from that spawner,
    // which can session_release it instead.
    if (input.standalone === true && input.handoff === true) {
      return yield* toolError(
        "invalid-arguments",
        "standalone and handoff cannot be combined: a handoff successor keeps your spawner; have that spawner session_release it afterwards",
      );
    }
    const { caller, sessions, projects } = yield* loadScope(scope);
    const project = yield* resolveProject(projects, input.project ?? caller.projectId);
    const clash = sessions.find(
      (thread) => thread.projectId === project.id && thread.title === input.name,
    );
    if (clash !== undefined) {
      // A settled session keeps its name, so say which kind is holding it:
      // session_list no longer shows the settled one, and "already exists"
      // about an invisible session reads as a bug.
      return yield* toolError(
        "already-exists",
        clash.settledOverride === "settled"
          ? `a settled session named ${input.name} still holds that name; session_wake reopens it, or archive it to free the name`
          : `an open session named ${input.name} (${clash.id}) already exists; use session_wake`,
      );
    }
    const modelSelection = yield* resolveSpawnModel(
      yield* usableProviders,
      caller.modelSelection,
      input,
    );
    const { branch, worktreePath } = yield* resolveSpawnWorktree({
      spawn: input,
      caller,
      sessions,
      project,
    });

    // The caller stays out of the group (groups are lanes, not the driver) but is the spawner, so
    // settling it settles what it started. A handoff makes the new session the caller's sibling,
    // since settling the old orchestrator must not take its successor with it.
    const handoff = input.handoff === true;
    // A standalone session records no spawner at all, the way a thread the
    // user made has none, so nothing the caller does later reaches it.
    const spawnedByThreadId =
      input.standalone === true
        ? undefined
        : handoff
          ? yield* liveSpawner(caller.spawnedByThreadId)
          : caller.id;
    const commandId = yield* newCommandId;
    const threadId = ThreadId.make(commandId);
    // A spawn that fails once its thread exists archives that thread, so no
    // half-made session holds the name against a retry.
    const abandon = Effect.fn("SessionMcpService.abandonSpawn")(function* (detail: string) {
      const exists = yield* threads.getThreadShell(threadId).pipe(
        Effect.map((shell) => shell !== null && shell.deletedAt === null),
        Effect.orElseSucceed(() => false),
      );
      if (!exists) return yield* toolError("dispatch-failed", detail);
      const archived = yield* dispatch({
        type: "thread.archive",
        commandId: yield* newCommandId,
        threadId,
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      return yield* toolError(
        "dispatch-failed",
        archived
          ? `${detail}; the new session ${threadId} was archived, so the name ${input.name} is free`
          : `${detail}; the new session ${threadId} could not be archived and still holds the name ${input.name}`,
      );
    });
    yield* launches
      .launch({
        commandId,
        threadId,
        projectId: project.id,
        title: input.name,
        modelSelection,
        runtimeMode: caller.runtimeMode,
        interactionMode: caller.interactionMode,
        workspaceStrategy:
          worktreePath === null
            ? { type: "root", ...(branch === null ? {} : { branch }) }
            : { type: "existing_worktree", worktreePath, ...(branch === null ? {} : { branch }) },
        initialMessage: {
          messageId: SessionWakeFailureNotice.sessionWakeMessageId(commandId),
          senderThreadId: caller.id,
          text: input.message,
          attachments: [],
        },
        createdBy: "agent",
        creationSource: "mcp",
        // A setup script such as a dependency install would rewrite a
        // directory other sessions are working in, on every spawn.
        skipSetupScript: true,
      })
      .pipe(Effect.catch((error) => abandon(`${error.message} ${describe(error.cause)}`)));
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: yield* newCommandId,
      threadId,
      group: laneGroup(input.group),
      ...(spawnedByThreadId === undefined ? {} : { spawnedByThreadId }),
      // Fork: kept on the successor, so its servers panel still finds the servers a
      // predecessor started after the install prune deletes that predecessor's thread.
      ...(handoff
        ? {
            handoffPredecessorThreadIds: [
              caller.id,
              ...(caller.handoffPredecessorThreadIds ?? []),
            ].slice(0, SESSION_HANDOFF_PREDECESSORS_MAX),
          }
        : {}),
    }).pipe(
      Effect.catch((error) =>
        abandon(`its group and spawner were not recorded: ${error.detail ?? error.reason}`),
      ),
    );

    // The successor link forwards wakes to the new session and is what a client reading the
    // replaced thread follows, so it is written as soon as the successor exists, before
    // adoption can fail the spawn. A failure is reported, not fatal: the successor already runs.
    const successorLinkError = handoff
      ? yield* dispatch({
          type: "thread.metadata.update",
          commandId: yield* newCommandId,
          threadId: caller.id,
          successorThreadId: threadId,
        }).pipe(
          Effect.matchCause({
            onSuccess: () => undefined,
            onFailure: (cause) =>
              `your thread does not name ${input.name} (${threadId}) as its successor, so wakes to you are not forwarded: ${describe(Cause.squash(cause))}`,
          }),
        )
      : undefined;

    // A handoff successor takes over the caller's idle handoff, with any
    // field the spawn names changed, and the replaced caller stops getting
    // reminders. Done before adoption, which can fail the spawn, and never
    // failing a spawn whose session already exists.
    const idleHandoff = yield* (handoff ? idleHandoffs.get(caller.id) : Effect.succeed(null)).pipe(
      Effect.map((inherited) =>
        input.idleHandoff === undefined
          ? inherited
          : SessionIdleHandoff.withIdleHandoffDefaults(input.idleHandoff, inherited),
      ),
      Effect.tap((setting) =>
        setting === null ? Effect.void : idleHandoffs.set(threadId, setting),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not give a spawned session its idle handoff", {
          threadId,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );
    if (handoff) {
      yield* idleHandoffs.set(caller.id, null).pipe(Effect.ignoreCause({ log: true }));
    }
    // Before adoption too, since that can fail the spawn.
    const taskMoves: {
      readonly movedScheduledTasks: ReadonlyArray<string>;
      readonly requeuedScheduledRuns: ReadonlyArray<string>;
      readonly scheduledTaskMoveError?: string;
    } = handoff
      ? yield* moveScheduledTasks(caller.id, threadId, project.id)
      : { movedScheduledTasks: [], requeuedScheduledRuns: [] };
    const taskMoveSummary = [
      `moved scheduled tasks: ${taskMoves.movedScheduledTasks.join(", ") || "none"}`,
      `moved queued scheduled runs: ${taskMoves.requeuedScheduledRuns.join(", ") || "none"}`,
      ...(taskMoves.scheduledTaskMoveError === undefined
        ? []
        : [`scheduled task problems: ${taskMoves.scheduledTaskMoveError}`]),
      ...(successorLinkError === undefined ? [] : [successorLinkError]),
    ].join("; ");
    const holds = [
      ...(successorLinkError === undefined ? ["your wakes"] : []),
      ...(taskMoves.movedScheduledTasks.length === 0 ? [] : ["your scheduled tasks"]),
    ];
    // A retry to yet another session would leave these stranded on the first successor.
    const doNotRetry = `${input.name} already runs${
      holds.length === 0 ? "" : ` and receives ${holds.join(" and ")}`
    }, so do not hand off again`;

    // Only after the successor exists: a roster moved onto a thread that
    // never started would settle with nothing. A failure partway keeps the
    // running successor and says who moved.
    const adopted = handoff
      ? sessions.filter((thread) => thread.spawnedByThreadId === caller.id)
      : [];
    const moved: Array<string> = [];
    for (const child of adopted) {
      yield* dispatch({
        type: "thread.metadata.update",
        commandId: yield* newCommandId,
        threadId: child.id,
        spawnedByThreadId: threadId,
      }).pipe(
        Effect.mapError((error) =>
          toolError(
            "dispatch-failed",
            `handed off to ${input.name} (${threadId}), which moved ${moved.join(", ") || "no sessions"} but failed on ${child.title}: ${error.detail ?? error.reason}; the rest still name you as their spawner; ${doNotRetry}; ${taskMoveSummary}`,
          ),
        ),
      );
      moved.push(child.title);
    }

    if (handoff) {
      // A successor is pinned the way the user pins the one it replaces,
      // taking that one's slot when it had one. That is cosmetic, so it
      // never fails a handoff that already ran.
      yield* dispatch({
        type: "thread.pin",
        commandId: yield* newCommandId,
        threadId,
        ...(caller.pinnedAt != null && caller.pinOrderKey != null
          ? { orderKey: caller.pinOrderKey }
          : {}),
      }).pipe(Effect.ignoreCause({ log: true }));
    }

    return {
      threadId,
      name: input.name,
      group: input.group,
      projectId: project.id,
      instanceId: modelSelection.instanceId,
      model: modelSelection.model,
      options: modelSelection.options ?? [],
      adopted: adopted.map((child) => child.title),
      ...taskMoves,
      ...(successorLinkError === undefined ? {} : { successorLinkError }),
      branch,
      worktreePath,
      idleHandoff,
    };
  });

  const models = Effect.fn("SessionMcpService.models")(function* (
    scope: McpInvocationScope,
    input: SessionModelsInput,
  ) {
    const caller = yield* loadCaller(scope);
    const providers = yield* usableProviders;
    return {
      providers: providers
        .filter(
          (provider) => input.instanceId === undefined || provider.instanceId === input.instanceId,
        )
        .map((provider) => ({
          instanceId: provider.instanceId,
          driver: provider.driver,
          displayName: provider.displayName ?? provider.instanceId,
          status: provider.status,
          current: provider.instanceId === caller.modelSelection.instanceId,
          models: provider.models.map((model) => ({
            slug: model.slug,
            name: model.name,
            isDefault: model.isDefault === true,
            options: modelOptionDescriptors(model).map(describeOption),
          })),
        })),
    };
  });

  const listProjects = Effect.fn("SessionMcpService.projects")(function* (
    scope: McpInvocationScope,
    input: SessionProjectsInput,
  ) {
    const caller = yield* loadCaller(scope);
    const projects = yield* liveProjects;
    const match = input.match?.toLowerCase();
    return {
      projects: projects
        .filter(
          (project) =>
            match === undefined ||
            project.title.toLowerCase().includes(match) ||
            project.workspaceRoot.toLowerCase().includes(match),
        )
        .map((project) => ({
          projectId: project.id,
          name: project.title,
          path: project.workspaceRoot,
          current: project.id === caller.projectId,
        })),
    };
  });

  const list = Effect.fn("SessionMcpService.list")(function* (
    scope: McpInvocationScope,
    input: SessionListInput,
  ) {
    const { caller, sessions, projects } = yield* loadScope(scope);
    // Own project by default: an orchestrator polling its group should not
    // pay for every other project's roster unless it asks for one.
    const projectId =
      input.project === undefined
        ? caller.projectId
        : input.project === ALL_PROJECTS
          ? null
          : (yield* resolveProject(projects, input.project)).id;
    const projectNames = new Map(projects.map((project) => [project.id, project.title]));
    const held = yield* heldQueueThreadIds;
    // The roster matters more than one fork setting, so a broken settings
    // table lists every session without one.
    const idleHandoffSettings = yield* idleHandoffs.list.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read idle handoff settings for session_list", {
          cause,
        }).pipe(Effect.as(new Map<string, SessionIdleHandoffSetting>())),
      ),
    );
    const listed = sessions
      .filter((thread) => projectId === null || thread.projectId === projectId)
      // A settled session is finished work; listing it beside the open ones
      // reads as "still running". The caller's own row stays regardless,
      // since it is the only place a session reads its own threadId.
      .filter((thread) => thread.id === caller.id || thread.settledOverride !== "settled")
      .filter(
        (thread) => input.group === undefined || thread.group?.id === laneGroup(input.group).id,
      );
    const questions = new Map(
      yield* Effect.forEach(
        listed.flatMap((thread) =>
          thread.pendingRuntimeRequest === null
            ? []
            : [[thread.id, thread.pendingRuntimeRequest] as const],
        ),
        ([threadId, request]) =>
          Effect.map(
            pendingQuestion(threadId, request),
            (question) => [threadId, question] as const,
          ),
        { concurrency: "unbounded" },
      ),
    );
    return {
      sessions: listed.map((thread) => ({
        threadId: thread.id,
        name: thread.title,
        group: thread.group?.name ?? null,
        projectId: thread.projectId,
        project: projectNames.get(thread.projectId) ?? thread.projectId,
        status: sessionStatus(thread, held.has(thread.id)),
        self: thread.id === caller.id,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        idleHandoff: idleHandoffSettings.get(thread.id) ?? null,
        pendingQuestion: questions.get(thread.id) ?? null,
      })),
    };
  });

  const userTypedSince = (threadId: ThreadId, since: DateTime.Utc) =>
    threads.getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] }).pipe(
      Effect.map(({ messages }) =>
        messages.some(
          (message) => typedByUser(message) && DateTime.isGreaterThan(message.createdAt, since),
        ),
      ),
      Effect.mapError((error) => toolError("dispatch-failed", describe(error))),
    );

  const wake = Effect.fn("SessionMcpService.wake")(function* (
    scope: McpInvocationScope,
    input: SessionWakeInput,
  ) {
    yield* requireMessage(input.message);
    const { caller, sessions } = yield* loadScope(scope);
    const addressed = yield* resolveSession(sessions, caller, input.name);
    const target = yield* wakeDestination(sessions, caller, addressed, userTypedSince);
    const forwarded = target.id !== addressed.id;
    // A busy target takes the message inside its running turn only where its provider steers without
    // cancelling tools (SessionWakeSteering); otherwise it queues. A held queue is resumed first, so
    // this message joins its end. After a provider failure resuming would fail again, so that is
    // refused; latestExecutedRun skips a cancelled queued run that never started.
    const held = yield* hasHeldQueue(target.id);
    if (held) {
      const { runs } = yield* threads
        .getThreadRecords(target.id, ["runs"])
        .pipe(Effect.mapError((error) => toolError("dispatch-failed", describe(error))));
      if (latestExecutedRun(runs)?.status === "failed") {
        return yield* toolError(
          "queue-held",
          `session ${target.title} has messages held after its last turn failed in the provider; ask the user to resume the queue in the app once the provider works, or drop messages with t3_queue action cancel (t3_queue action list shows them)`,
        );
      }
      yield* dispatch({
        type: "queue.resume",
        commandId: yield* newCommandId,
        threadId: target.id,
      });
    }
    const message = Effect.fnUntraced(function* (send: { readonly mode: "auto" | "queue" }) {
      const commandId = yield* newCommandId;
      return {
        projectId: target.projectId,
        commandId,
        threadId: target.id,
        messageId: SessionWakeFailureNotice.sessionWakeMessageId(commandId),
        senderThreadId: caller.id,
        text: `[From session ${caller.title} (${caller.id}), another agent, not the user]\n${
          forwarded
            ? `[Addressed to ${addressed.title} (${addressed.id}), forwarded to you after its handoff]\n`
            : ""
        }\n${input.message}`,
        attachments: [],
        mode: send.mode,
        createdBy: "agent",
        creationSource: "mcp",
      } satisfies ThreadManagement.ThreadManagementSendInput;
    });
    const sent = yield* (
      held
        ? message({ mode: "queue" }).pipe(Effect.flatMap(threads.sendToThread))
        : SessionWakeSteering.sendAgentMessage(threads, target, message)
    ).pipe(Effect.mapError((error) => toolError("dispatch-failed", describe(error))));
    // Only mode "restart" restarts a turn, so "auto" and "queue" never report it.
    const delivery = sent.delivery as Exclude<typeof sent.delivery, "restarted">;
    const delivered = {
      threadId: target.id,
      name: target.title,
      delivery,
      ...(forwarded ? { forwardedFrom: addressed.id } : {}),
    };
    const request = target.pendingRuntimeRequest;
    if (delivery !== "queued" || request === null) return delivered;
    const { askedAt, preview } = yield* pendingQuestion(target.id, request);
    return { ...delivered, behindQuestion: { askedAt, preview } };
  });

  const settle = Effect.fn("SessionMcpService.settle")(function* (
    scope: McpInvocationScope,
    input: SessionSettleInput,
  ) {
    const { caller, sessions } = yield* loadScope(scope);
    const target = yield* resolveSession(sessions, caller, input.name);
    // The server owns settle eligibility, and an explicit settle cascades to the sessions the target
    // spawned before dispatch returns, so this only reports. A session settling itself is mid-turn, so
    // it settles, cascade included, once that turn completes.
    const result = yield* threads
      .closeThread({
        action: "settle",
        commandId: yield* newCommandId,
        threadId: target.id,
        byOwnAgent: target.id === caller.id,
      })
      .pipe(
        Effect.mapError((error) => {
          // The orchestrator's refusal reads "Thread <id> <what to clear> before settling."
          const blocker =
            error._tag === "OrchestratorDispatchError"
              ? /^Thread \S+ (.+ before settling\.)$/.exec(String(error.cause))
              : null;
          return blocker
            ? toolError("settle-blocked", `session ${target.title} ${blocker[1]}`)
            : toolError("dispatch-failed", describe(error));
        }),
      );
    if ("settlesWhenTurnEnds" in result) {
      return {
        threadId: target.id,
        name: target.title,
        settledWith: [],
        leftOpen: [],
        settlesWhenTurnEnds: true as const,
      };
    }
    const settledWith: Array<string> = [];
    const leftOpen: Array<string> = [];
    for (const child of sessions) {
      if (child.spawnedByThreadId !== target.id || child.settledOverride === "settled") continue;
      const now = yield* threads.getThreadShell(child.id).pipe(Effect.orElseSucceed(() => null));
      (now?.settledOverride === "settled" ? settledWith : leftOpen).push(child.title);
    }
    return { threadId: target.id, name: target.title, settledWith, leftOpen };
  });

  const rename = Effect.fn("SessionMcpService.rename")(function* (
    scope: McpInvocationScope,
    input: SessionRenameInput,
  ) {
    const { caller, sessions } = yield* loadScope(scope);
    const target = yield* resolveSession(sessions, caller, input.session);
    const previousName = target.title;
    if (previousName === input.name) {
      return { threadId: target.id, name: input.name, previousName };
    }
    // Names are addresses, so a rename keeps spawn's rule: unique in the
    // project, settled sessions included, since session_wake still reaches
    // those by name.
    const clash = sessions.find(
      (thread) =>
        thread.projectId === target.projectId &&
        thread.id !== target.id &&
        thread.title === input.name,
    );
    if (clash !== undefined) {
      return yield* toolError(
        "already-exists",
        clash.settledOverride === "settled"
          ? `a settled session named ${input.name} still holds that name; rename it first, by its threadId ${clash.id}, or archive it`
          : `an open session named ${input.name} (${clash.id}) already exists`,
      );
    }
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: yield* newCommandId,
      threadId: target.id,
      title: input.name,
    });
    return { threadId: target.id, name: input.name, previousName };
  });

  /**
   * The reverse of a spawn's parent link: the session keeps its group and
   * state, and only stops naming the caller as its spawner, so the caller's
   * settle and handoff no longer reach it.
   */
  const release = Effect.fn("SessionMcpService.release")(function* (
    scope: McpInvocationScope,
    input: SessionReleaseInput,
  ) {
    const { caller, sessions } = yield* loadScope(scope);
    const target = yield* resolveSession(sessions, caller, input.name);
    if (target.spawnedByThreadId !== caller.id) {
      const spawner =
        target.spawnedByThreadId == null
          ? null
          : (sessions.find((thread) => thread.id === target.spawnedByThreadId)?.title ??
            target.spawnedByThreadId);
      return yield* toolError(
        "not-spawner",
        spawner === null
          ? `session ${target.title} has no spawner, so there is nothing to release`
          : `session ${target.title} was spawned by ${spawner} (${target.spawnedByThreadId}), not you; only its spawner can release it`,
      );
    }
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: yield* newCommandId,
      threadId: target.id,
      spawnedByThreadId: null,
    });
    return { threadId: target.id, name: target.title };
  });

  /**
   * Only ever the caller's own: the reminder is about the caller's context,
   * which no other session can see.
   */
  const idleHandoff = Effect.fn("SessionMcpService.idleHandoff")(function* (
    scope: McpInvocationScope,
    input: SessionIdleHandoffInput,
  ) {
    const caller = yield* loadCaller(scope);
    const storeError = (error: SessionIdleHandoff.IdleHandoffStoreError) =>
      toolError("dispatch-failed", describe(error));
    // A field left out keeps its current value, so changing one never resets the other.
    const setting: SessionIdleHandoffSetting | null =
      input.enabled === false
        ? null
        : SessionIdleHandoff.withIdleHandoffDefaults(
            input,
            yield* idleHandoffs.get(caller.id).pipe(Effect.mapError(storeError)),
          );
    yield* idleHandoffs.set(caller.id, setting).pipe(Effect.mapError(storeError));
    return { threadId: caller.id, name: caller.title, idleHandoff: setting };
  });

  return SessionMcpService.of({
    spawn,
    models,
    projects: listProjects,
    list,
    wake,
    settle,
    rename,
    release,
    idleHandoff,
  });
});

export const layer = Layer.effect(SessionMcpService, make);
