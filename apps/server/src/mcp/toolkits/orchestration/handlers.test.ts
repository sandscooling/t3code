// oxlint-disable t3code/no-mock-soup-in-tests -- fork suite written before the mock ban; porting it to Story is a separate change.
// oxlint-disable effecttsgo/node-builtin-import -- builds real directories and git worktrees on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as CheckpointStore from "../../../checkpointing/CheckpointStore.ts";
import * as BackgroundCompactionService from "../../../orchestration-v2/BackgroundCompactionService.ts";
import * as DelegateLaunches from "../../../orchestration-v2/DelegateLaunches.ts"; // Fork
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts"; // Fork
import * as ServerConfig from "../../../config.ts";
import * as GitWorkflow from "../../../git/GitWorkflowService.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../../../orchestration-v2/ContextHandoffService.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import type { ProviderAdapter } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStart from "../../../orchestration-v2/ProviderTurnStartService.ts";
import * as RunExecutionService from "../../../orchestration-v2/RunExecutionService.ts";
import * as RuntimePolicy from "../../../orchestration-v2/RuntimePolicy.ts";
import * as TurnItemPositionStore from "../../../orchestration-v2/TurnItemPositionStore.ts";
import * as SessionIdleHandoff from "../../../orchestration-v2/SessionIdleHandoff.fork.ts";
import * as SessionWakeFailureNotice from "../../../orchestration-v2/SessionWakeFailureNotice.fork.ts";
import * as SessionWakeSteering from "../../../orchestration-v2/SessionWakeSteering.fork.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import { layerNoTaskFolders } from "../../../../testkit/ProviderTurnStartFixtures.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as WorktreeSetupTracker from "../../../project/WorktreeSetupTracker.ts";
import { ThreadWorktreeRestore } from "../../../workspace/restoreMissingWorktree.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationToolkitHandlersLive } from "./handlers.ts";
import * as SessionMcpService from "./SessionMcpService.ts";
import { OrchestrationToolkit } from "./tools.ts";

// Fork: the session_* tools, end to end through the MCP server, on a real v2
// orchestrator with an in-memory database. Provider processes never start, so
// a launched session stays in its first run, which is what "running" means here.

const projectId = ProjectId.make("project:t3code");
const otherProjectId = ProjectId.make("project:fleet");
const projectRoot = NodePath.join(NodeOS.tmpdir(), "t3-session-tools-root");
const projects = [
  { id: projectId, title: "t3code", workspaceRoot: projectRoot },
  { id: otherProjectId, title: "fleet", workspaceRoot: "/work/fleet" },
].map((project) => ({
  ...project,
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
}));

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const callerModel = { instanceId: claude, model: "claude-opus-5" };

const adapter = (instanceId: ProviderInstanceId) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(instanceId),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("provider processes never start in these tests"),
  }) as ProviderAdapter["Service"];

const effortOption = {
  id: "effort",
  label: "Effort",
  type: "select" as const,
  options: ["low", "medium", "high"].map((id) => ({
    id,
    label: id,
    ...(id === "medium" ? { isDefault: true } : {}),
  })),
};

const provider = (
  instanceId: string,
  models: ReadonlyArray<{ readonly slug: string; readonly isDefault?: boolean }>,
  enabled = true,
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(instanceId),
    enabled,
    installed: true,
    status: "ready",
    models: models.map((model) => ({
      slug: model.slug,
      name: model.slug,
      isCustom: false,
      ...(model.isDefault ? { isDefault: true } : {}),
      capabilities: { optionDescriptors: [effortOption] },
    })),
  }) as unknown as ServerProvider;

const providers = [
  provider("claudeAgent", [
    { slug: "claude-opus-5", isDefault: true },
    { slug: "claude-sonnet-5" },
  ]),
  provider("codex", [{ slug: "gpt-5.5" }, { slug: "gpt-5.6", isDefault: true }]),
  provider("cursor", [{ slug: "auto" }], false),
];

/** How a re-save of an existing scheduled task with that title goes wrong. */
type TaskSaveFault = "fail" | "die" | "deleted";

type ThreadDispatch = ThreadManagement.ThreadManagementService["Service"]["dispatch"];

/** A dispatch hook returns what to run instead of the command, or undefined to run it. */
interface SessionThreadFaults {
  readonly dispatch?: (
    command: OrchestrationV2ServerCommand,
    real: ThreadDispatch,
  ) => ReturnType<ThreadDispatch> | undefined;
  readonly refuseSend?: (input: ThreadManagement.ThreadManagementSendInput) => boolean;
}

const refusal = (command: OrchestrationV2ServerCommand) =>
  Effect.fail(
    new Orchestrator.OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "refused by the test",
    }),
  );

/**
 * `worktrees` is what listRefs reports; `setupRuns` collects setup-script directories. A launch
 * titled in `failLaunchOnce` fails once after its thread exists, a task re-save titled in
 * `taskSaveFaults` goes wrong that way, and `sessionFaults` intercepts the session tools' commands.
 */
function makeHarness(
  worktrees: ReadonlyArray<{ readonly branch: string; readonly path: string }>,
  setupRuns: Array<string> = [],
  failLaunchOnce: Set<string> = new Set(),
  taskSaveFaults: ReadonlyMap<string, TaskSaveFault> = new Map(),
  sessionFaults: SessionThreadFaults = {},
) {
  const database = SqlitePersistence.layerMemory;
  const orchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "session-tools" },
    ProviderAdapterRegistry.layerFromAdapters([adapter(claude), adapter(codex)]),
    { databaseLayer: database, runEffectWorker: false },
  );
  // Merged so a test can write provider events through the real event sink.
  const serverSettings = ServerSettings.layerTest();
  const receipts = CommandReceiptStore.layer.pipe(Layer.provide(database));
  const threadManagement = ThreadManagement.layer.pipe(
    Layer.provideMerge(orchestrator),
    Layer.provide(serverSettings),
    Layer.provide(receipts),
  );
  const external = Layer.mergeAll(
    WorktreeSetupTracker.layer,
    layerNoTaskFolders,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
      snapshot: Effect.succeed({ projects, updatedAt: "2026-10-01T00:00:00.000Z" }),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      listRefs: () =>
        Effect.succeed({
          refs: worktrees.map((worktree) => ({
            name: worktree.branch,
            current: false,
            isDefault: false,
            worktreePath: worktree.path,
          })),
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: worktrees.length,
        }),
      createWorktree: () => Effect.die("spawn never creates a worktree"),
      currentBranch: () => Effect.succeed(null),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: (input) =>
        Effect.sync(() => {
          setupRuns.push(input.worktreePath);
          return { status: "no-script" as const };
        }),
    }),
    Layer.mock(TextGeneration.TextGeneration)({}),
    serverSettings,
    ProviderRegistryMock.layer(providers),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      folderForThread: () => Effect.succeedNone,
      isScratchProject: () => Effect.succeed(false),
    }),
  );
  const realLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        external,
        threadManagement,
        receipts,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
        NodeServices.layer,
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
        }),
      ),
    ),
  );
  const launch = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.gen(function* () {
      const real = yield* ThreadLaunch.ThreadLaunchService;
      return ThreadLaunch.ThreadLaunchService.of({
        launch: (input) =>
          real.launch(input).pipe(
            Effect.filterOrFail(
              () => !failLaunchOnce.delete(input.title),
              (result) =>
                new ThreadLaunch.ThreadLaunchError({
                  operation: "dispatch-message",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: result.threadId,
                  cause: "failed by the test",
                }),
            ),
          ),
        checkWorktreeBase: real.checkWorktreeBase,
        isNonGitProject: real.isNonGitProject,
        retryPreparation: real.retryPreparation,
        prepareRun: real.prepareRun,
        resolveClientWorkspaceStrategy: real.resolveClientWorkspaceStrategy,
        childWorktreeRepositories: real.childWorktreeRepositories,
        admitChild: real.admitChild,
      });
    }),
  ).pipe(Layer.provide(realLaunch));
  // The idle handoff's sweep has its own tests; here only its settings matter.
  const idleHandoffs = SessionIdleHandoff.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        threadManagement,
        database,
        Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
      ),
    ),
  );
  // Real, so a handoff's task moves pass the service's own destination checks. Nothing runs here.
  const realScheduledTasks = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        threadManagement,
        launch,
        external,
        database,
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
      ),
    ),
  );
  const scheduledTasks = Layer.effect(
    ScheduledTaskService.ScheduledTaskService,
    Effect.gen(function* () {
      const real = yield* ScheduledTaskService.ScheduledTaskService;
      return ScheduledTaskService.ScheduledTaskService.of({
        ...real,
        upsert: (input) => {
          const fault = input.id === undefined ? undefined : taskSaveFaults.get(input.title);
          if (fault === "fail") {
            return Effect.fail(new ScheduledTaskError({ message: "refused by the test" }));
          }
          if (fault === "die") return Effect.die("crashed in the test");
          if (fault === "deleted" && input.id !== undefined) {
            return real.delete({ id: input.id }).pipe(Effect.andThen(real.upsert(input)));
          }
          return real.upsert(input);
        },
      });
    }),
  ).pipe(Layer.provide(realScheduledTasks));
  // The database is the orchestrator's own (layers memoize), so the session
  // service's held-queue query reads the runs the orchestrator writes.
  const services = Layer.mergeAll(
    threadManagement,
    launch,
    external,
    database,
    idleHandoffs,
    scheduledTasks,
    SessionWakeFailureNotice.layer.pipe(
      Layer.provide(Layer.merge(threadManagement, serverSettings)),
    ),
    NodeServices.layer,
    NodeCrypto.layer,
  );
  // Only the session tools' own calls are intercepted, so seeding and the other services still work.
  const sessionThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        dispatch: (command) =>
          sessionFaults.dispatch?.(command, real.dispatch) ?? real.dispatch(command),
        sendToThread: (input) =>
          sessionFaults.refuseSend?.(input) === true
            ? Effect.fail(
                new ThreadManagement.ThreadManagementThreadArchivedError({
                  threadId: input.threadId,
                }),
              )
            : real.sendToThread(input),
      });
    }),
  ).pipe(Layer.provide(threadManagement));
  return McpHttpServer.toolkitRegistration(
    OrchestrationToolkit,
    OrchestrationToolkitHandlersLive,
  ).pipe(
    Layer.provide(
      SessionMcpService.layer.pipe(Layer.provide(sessionThreads), Layer.provide(services)),
    ),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(services),
  );
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "session-tools-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "session-tools-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const callTool = (
  caller: ThreadId,
  name: string,
  args: Record<string, unknown>,
  capabilities: ReadonlyArray<"preview" | "orchestration"> = ["orchestration"],
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    // The access gate refuses a caller with no live run, and these callers are idle threads, so
    // the gate alone sees every caller mid-turn. Request services outrank the registration's.
    const liveCallers = ThreadManagement.ThreadManagementService.of({
      ...threads,
      getThreadShell: (threadId) =>
        threads
          .getThreadShell(threadId)
          .pipe(
            Effect.map((shell) =>
              shell === null || shell.activeRunId !== null
                ? shell
                : { ...shell, activeRunId: RunId.make(`run:${threadId}:mid-turn`) },
            ),
          ),
    });
    return yield* server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, liveCallers),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment-session-tools"),
        requestNamespace: "provider-session-session-tools",
        thread: {
          threadId: caller,
          providerSessionId: "provider-session-session-tools",
          providerInstanceId: claude,
        },
        client: undefined,
        capabilities: new Set(capabilities),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  });

/** The text parts of a tool result, where an error's reason and detail land. */
const contentText = (result: { readonly content: ReadonlyArray<unknown> }) =>
  result.content.map((part) => (part as { readonly text?: string }).text ?? "").join("\n");

/** A tool call that must succeed, returning its structured result. */
const ok = (caller: ThreadId, name: string, args: Record<string, unknown> = {}) =>
  callTool(caller, name, args).pipe(
    Effect.map((result) => {
      expect(result.isError, contentText(result)).toBe(false);
      return result.structuredContent as Record<string, any>;
    }),
  );

/** A tool call that must fail, returning its error text. */
const refused = (caller: ThreadId, name: string, args: Record<string, unknown>) =>
  callTool(caller, name, args).pipe(
    Effect.map((result) => {
      expect(result.isError).toBe(true);
      return contentText(result);
    }),
  );

let commandCount = 0;
const dispatch = (command: (commandId: CommandId) => OrchestrationV2ServerCommand) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    commandCount += 1;
    yield* threads.dispatch(command(CommandId.make(`test:${commandCount}`)));
  });

/** A thread the user made, idle unless something sends it a message. */
const seed = (input: {
  readonly id: string;
  readonly title: string;
  readonly projectId?: ProjectId;
  readonly spawnedBy?: ThreadId;
  readonly group?: string;
  readonly worktree?: { readonly branch: string; readonly path: string };
  readonly pinKey?: string;
  readonly settled?: boolean;
}) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(input.id);
    yield* dispatch((commandId) => ({
      type: "thread.create",
      commandId,
      threadId,
      projectId: input.projectId ?? projectId,
      title: input.title,
      modelSelection: callerModel,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: input.worktree?.branch ?? null,
      worktreePath: input.worktree?.path ?? null,
      createdBy: "user",
      creationSource: "web",
    }));
    if (input.spawnedBy !== undefined || input.group !== undefined) {
      yield* dispatch((commandId) => ({
        type: "thread.metadata.update",
        commandId,
        threadId,
        ...(input.spawnedBy === undefined ? {} : { spawnedByThreadId: input.spawnedBy }),
        ...(input.group === undefined
          ? {}
          : { group: { id: input.group.replaceAll(".", "-"), name: input.group } }),
      }));
    }
    if (input.pinKey !== undefined) {
      yield* dispatch((commandId) => ({
        type: "thread.pin",
        commandId,
        threadId,
        orderKey: input.pinKey!,
      }));
    }
    if (input.settled === true) {
      yield* dispatch((commandId) => ({ type: "thread.settle", commandId, threadId }));
    }
    return threadId;
  });

const shellOf = (threadId: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
    expect(shell).not.toBeNull();
    return shell!;
  });

const projectionOf = (threadId: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return yield* threads.getThreadProjection(ThreadId.make(threadId));
  });

/**
 * Puts a steerable turn on an idle thread, as a provider mid-turn leaves it,
 * and optionally a question, or a command approval, it is waiting on. Returns the run.
 */
const runningTurn = (
  threadId: ThreadId,
  options: {
    readonly question?: boolean;
    readonly approval?: { readonly prompt?: string; readonly reason?: string };
    readonly driver?: string;
    readonly model?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const runId = RunId.make(`run:${threadId}`);
    const attemptId = RunAttemptId.make(`attempt:${threadId}`);
    const nodeId = NodeId.make(`node:${threadId}`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerTurnId = ProviderTurnId.make(`provider-turn:${threadId}`);
    const events: Array<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`${threadId}:provider-thread`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver: ProviderDriverKind.make(options.driver ?? claude),
          providerInstanceId: claude,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`${threadId}:run`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: claude,
          modelSelection: { ...callerModel, model: options.model ?? callerModel.model },
          providerThreadId,
          userMessageId: MessageId.make(`message:${threadId}`),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`${threadId}:attempt`),
        type: "run-attempt.created",
        threadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: claude,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
      {
        id: EventId.make(`${threadId}:turn`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ];
    const approval = options.approval;
    if (options.question === true || approval !== undefined) {
      events.push({
        id: EventId.make(`${threadId}:question`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`question:${threadId}`),
          nodeId: NodeId.make(`question-node:${threadId}`),
          providerTurnId,
          nativeRequestRef: null,
          kind: approval === undefined ? "user_input" : "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make(`session:${threadId}`),
          },
          createdAt: now,
          resolvedAt: null,
        },
      });
      events.push({
        id: EventId.make(`${threadId}:question-item`),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`question-item:${threadId}`),
          threadId,
          runId,
          nodeId: NodeId.make(`question-node:${threadId}`),
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          ...(approval === undefined
            ? {
                type: "user_input_request" as const,
                requestId: RuntimeRequestId.make(`question:${threadId}`),
                questions: [
                  {
                    id: "scope",
                    header: "Scope",
                    question: "  Should the fix\n  also cover mobile?  ",
                    options: [{ label: "Yes", description: "Cover mobile too." }],
                  },
                  {
                    id: "tests",
                    header: "Tests",
                    question: "Add a browser test?",
                    options: [{ label: "No", description: "Skip it." }],
                  },
                ],
              }
            : {
                type: "approval_request" as const,
                requestId: RuntimeRequestId.make(`question:${threadId}`),
                requestKind: "command" as const,
                ...approval,
              }),
        },
      });
    }
    yield* sink.write({ events });
    return runId;
  });

const tempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

const orchestratorId = ThreadId.make("thread:orchestrator");
const seedOrchestrator = seed({ id: orchestratorId, title: "Orchestrator" });
const fromOrchestrator = `[From session Orchestrator (${orchestratorId}), another agent, not the user]\n\n`;

it.effect("refuses every tool without the orchestration capability", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const result = yield* callTool(orchestratorId, "session_list", {}, ["preview"]);
    expect(result.isError).toBe(true);
    expect(contentText(result)).toContain("capability-unavailable");
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("hides the session tools from an MCP client signed in from outside a thread", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const server = yield* McpServer.McpServer;
    // A read and a change: neither is offered, so neither reaches the session service.
    for (const [name, args] of [
      ["session_list", {}],
      ["session_spawn", { name: "outsider", group: "outside", message: "Hi." }],
    ] as const) {
      const error = yield* server.callTool({ name, arguments: args }).pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment-session-tools"),
          requestNamespace: "client:session-1",
          thread: undefined,
          client: { sessionId: "session-1", label: "Claude Code", access: "full-access" },
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
      expect(error.message, name).toContain(`Tool '${name}' not found`);
    }
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect(
  "spawns a watched, grouped session sent by the caller, leaving the caller ungrouped",
  () =>
    Effect.gen(function* () {
      yield* seedOrchestrator;
      const spawned = yield* ok(orchestratorId, "session_spawn", {
        name: "L2-dev",
        group: "lane.L2",
        message: "Build the lane.",
      });
      expect(spawned).toMatchObject({
        name: "L2-dev",
        group: "lane.L2",
        projectId,
        instanceId: "claudeAgent",
        model: "claude-opus-5",
        adopted: [],
        branch: null,
        worktreePath: null,
      });

      const thread = yield* shellOf(spawned.threadId);
      expect(thread).toMatchObject({
        title: "L2-dev",
        // A lane is a thread group, written while Thread groups is off; ids allow no dots.
        group: { id: "lane-L2", name: "lane.L2" },
        spawnedByThreadId: orchestratorId,
        runtimeMode: "full-access",
        createdBy: "agent",
        creationSource: "mcp",
        lineage: { relationshipToParent: null },
      });
      expect(thread.pinnedAt == null).toBe(true);
      const projection = yield* projectionOf(spawned.threadId);
      expect(projection.messages[0]).toMatchObject({
        text: "Build the lane.",
        senderThreadId: orchestratorId,
        createdBy: "agent",
      });
      expect((yield* shellOf(orchestratorId)).group == null).toBe(true);
      const listed = yield* ok(orchestratorId, "session_list", { group: "lane.L2" });
      expect(listed.sessions).toMatchObject([{ name: "L2-dev", group: "lane.L2" }]);
    }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("refuses a name an open or settled session holds, an empty message, and a bad name", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    yield* seed({ id: "thread:open", title: "L2-dev" });
    yield* seed({ id: "thread:settled", title: "L2-review", settled: true });
    const before = (yield* ok(orchestratorId, "session_list", { project: "*" })).sessions.length;

    const open = yield* refused(orchestratorId, "session_spawn", {
      name: "L2-dev",
      group: "L2",
      message: "Again.",
    });
    expect(open).toContain("already-exists");
    expect(open).toContain("an open session named L2-dev (thread:open) already exists");
    expect(open).toContain("use session_wake");
    const settled = yield* refused(orchestratorId, "session_spawn", {
      name: "L2-review",
      group: "L2",
      message: "Again.",
    });
    expect(settled).toContain("a settled session named L2-review still holds that name");
    expect(
      yield* refused(orchestratorId, "session_spawn", { name: "L2-x", group: "L2", message: " " }),
    ).toContain("message must not be empty");
    // The MCP server rejects a malformed name before the tool runs.
    const badName = yield* callTool(orchestratorId, "session_spawn", {
      name: "has spaces",
      group: "L2",
      message: "Go.",
    }).pipe(Effect.flip);
    expect(badName).toBeInstanceOf(McpSchema.InvalidParams);

    // The same name is free in another project, checked against that project.
    const elsewhere = yield* ok(orchestratorId, "session_spawn", {
      name: "L2-dev",
      group: "L2",
      message: "Go.",
      project: "fleet",
    });
    expect(elsewhere.projectId).toBe(otherProjectId);
    expect((yield* ok(orchestratorId, "session_list", { project: "*" })).sessions.length).toBe(
      before + 1,
    );
  }).pipe(Effect.provide(makeHarness([]))),
);

/**
 * Settles once launch preparation releases the run, or fails it, as
 * ThreadLaunchService's tests wait. The setup script runs before the release.
 */
const prepared = (threadId: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId: ThreadId.make(threadId) }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
  });

it.effect(
  "never runs the project's setup script for a spawn, while upstream's launch still does",
  () =>
    Effect.gen(function* () {
      const lane = yield* tempDir("t3-setup-lane-");
      const setupRuns: Array<string> = [];
      yield* Effect.gen(function* () {
        yield* seedOrchestrator;
        for (const spawn of [
          { name: "S-main" },
          { name: "S-dev", worktree: { path: lane, branch: "lane/S" } },
          { name: "S-review", worktree: { sameAs: "S-dev" } },
        ]) {
          const spawned = yield* ok(orchestratorId, "session_spawn", {
            group: "S",
            message: "Go.",
            ...spawn,
          });
          yield* prepared(spawned.threadId);
        }
        expect(setupRuns).toEqual([]);

        // The same worktree launched the way the composer launches it runs setup.
        // A main-checkout launch would prove nothing: upstream never runs setup there.
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        yield* launches.launch({
          commandId: CommandId.make("test:user-launch"),
          threadId: ThreadId.make("thread:user-launch"),
          projectId,
          title: "User thread",
          modelSelection: callerModel,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "existing_worktree", worktreePath: lane, branch: "lane/S" },
          initialMessage: { text: "Go.", attachments: [] },
          createdBy: "user",
          creationSource: "web",
        });
        yield* prepared("thread:user-launch");
        expect(setupRuns).toEqual([lane]);
      }).pipe(Effect.provide(makeHarness([{ branch: "lane/S", path: lane }], setupRuns)));
    }).pipe(Effect.scoped),
);

it.effect("attaches a worktree git lists with that branch, and refuses anything else", () =>
  Effect.gen(function* () {
    const lane = yield* tempDir("t3-lane-");
    const unlisted = yield* tempDir("t3-unlisted-");
    yield* Effect.gen(function* () {
      yield* seedOrchestrator;
      const spawn = (name: string, worktree: Record<string, string>) =>
        callTool(orchestratorId, "session_spawn", {
          name,
          group: "L9",
          message: "Work the lane.",
          worktree,
        });

      const notListed = yield* spawn("L9-a", { path: unlisted, branch: "lane/L9" });
      expect(contentText(notListed)).toContain("invalid-worktree");
      expect(contentText(notListed)).toContain("does not list");
      const wrongBranch = yield* spawn("L9-b", { path: lane, branch: "lane/L8" });
      expect(contentText(wrongBranch)).toContain("has lane/L9 checked out, not lane/L8");
      expect((yield* ok(orchestratorId, "session_list", {})).sessions).toHaveLength(1);

      const attached = yield* ok(orchestratorId, "session_spawn", {
        name: "L9-dev",
        group: "L9",
        message: "Work the lane.",
        worktree: { path: lane, branch: "lane/L9" },
      });
      expect(attached).toMatchObject({ branch: "lane/L9", worktreePath: lane });
      expect(yield* shellOf(attached.threadId)).toMatchObject({
        branch: "lane/L9",
        worktreePath: lane,
      });

      // sameAs copies another session's worktree.
      const reviewer = yield* ok(orchestratorId, "session_spawn", {
        name: "L9-review",
        group: "L9",
        message: "Review the lane.",
        worktree: { sameAs: "L9-dev" },
      });
      expect(reviewer).toMatchObject({ branch: "lane/L9", worktreePath: lane });
    }).pipe(Effect.provide(makeHarness([{ branch: "lane/L9", path: lane }])));
  }).pipe(Effect.scoped),
);

it.effect("runs a spawn on another provider or model, and refuses an option the model lacks", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const onCodex = yield* ok(orchestratorId, "session_spawn", {
      name: "on-codex",
      group: "models",
      message: "Go.",
      instanceId: "codex",
    });
    expect(onCodex).toMatchObject({ instanceId: "codex", model: "gpt-5.6", options: [] });
    expect((yield* shellOf(onCodex.threadId)).modelSelection).toMatchObject({
      instanceId: "codex",
      model: "gpt-5.6",
    });

    const highEffort = yield* ok(orchestratorId, "session_spawn", {
      name: "on-sonnet",
      group: "models",
      message: "Go.",
      model: "claude-sonnet-5",
      options: [{ id: "effort", value: "high" }],
    });
    expect(highEffort).toMatchObject({
      instanceId: "claudeAgent",
      model: "claude-sonnet-5",
      options: [{ id: "effort", value: "high" }],
    });

    const badEffort = yield* refused(orchestratorId, "session_spawn", {
      name: "bad-effort",
      group: "models",
      message: "Go.",
      options: [{ id: "effort", value: "ultra" }],
    });
    expect(badEffort).toContain("invalid-model");
    expect(
      yield* refused(orchestratorId, "session_spawn", {
        name: "on-cursor",
        group: "models",
        message: "Go.",
        instanceId: "cursor",
      }),
    ).toContain("no usable provider cursor");
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect(
  "hands off: the successor is a pinned sibling that adopts the roster and the worktree",
  () =>
    Effect.gen(function* () {
      const lane = { branch: "lane/L5", path: yield* tempDir("t3-handoff-lane-") };
      yield* Effect.gen(function* () {
        const root = yield* seed({ id: "thread:root", title: "Root" });
        const caller = yield* seed({
          id: "thread:lead",
          title: "Lead",
          spawnedBy: root,
          worktree: lane,
          pinKey: "a5",
        });
        yield* seed({ id: "thread:worker-1", title: "L5-dev", spawnedBy: caller, group: "L5" });
        yield* seed({ id: "thread:worker-2", title: "L5-review", spawnedBy: caller, group: "L5" });
        yield* seed({ id: "thread:unrelated", title: "Other", spawnedBy: root });

        const successor = yield* ok(caller, "session_spawn", {
          name: "Lead-2",
          group: "leads",
          message: "Take over.",
          handoff: true,
        });
        expect(successor).toMatchObject({
          adopted: ["L5-dev", "L5-review"],
          branch: lane.branch,
          worktreePath: lane.path,
        });
        expect(successor.successorLinkError).toBeUndefined();

        // A wake to the replaced lead reaches its successor; the successor questioning its
        // predecessor still reaches the predecessor.
        expect(yield* ok(root, "session_wake", { name: caller, message: "Status?" })).toMatchObject(
          { threadId: successor.threadId, name: "Lead-2", forwardedFrom: caller },
        );
        const asked = yield* ok(ThreadId.make(successor.threadId), "session_wake", {
          name: caller,
          message: "Where did L5 stop?",
        });
        expect(asked).toMatchObject({ threadId: caller, name: "Lead" });
        expect(asked.forwardedFrom).toBeUndefined();
        const next = yield* shellOf(successor.threadId);
        expect(next).toMatchObject({
          spawnedByThreadId: root,
          pinOrderKey: "a5",
          worktreePath: lane.path,
        });
        expect(next.pinnedAt != null).toBe(true);
        expect((yield* shellOf("thread:worker-1")).spawnedByThreadId).toBe(successor.threadId);
        expect((yield* shellOf("thread:worker-2")).spawnedByThreadId).toBe(successor.threadId);
        expect((yield* shellOf("thread:unrelated")).spawnedByThreadId).toBe(root);
        expect((yield* shellOf(caller)).successorThreadId).toBe(successor.threadId);

        // A plain spawn is never pinned and runs on the main checkout.
        const plain = yield* ok(caller, "session_spawn", {
          name: "L5-tests",
          group: "L5",
          message: "Go.",
        });
        expect(plain).toMatchObject({ branch: null, worktreePath: null, movedScheduledTasks: [] });
        expect((yield* shellOf(plain.threadId)).pinnedAt == null).toBe(true);
      }).pipe(Effect.provide(makeHarness([lane])));
    }).pipe(Effect.scoped),
);

it.effect(
  "hands off the caller's scheduled tasks and their waiting runs, reporting what will not move",
  () =>
    Effect.gen(function* () {
      const lead = yield* seed({ id: "thread:lead", title: "Lead" });
      const other = yield* seed({ id: "thread:other", title: "Other" });
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (
        title: string,
        threadId: ThreadId,
        extra: Partial<Parameters<typeof tasks.upsert>[0]> = {},
      ) =>
        tasks
          .upsert({
            title,
            prompt: `${title}.`,
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId,
            threadId,
            workspaceStrategy: { type: "root" },
            modelSelection: callerModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            ...extra,
          })
          .pipe(Effect.map(({ task }) => task.id));
      const checkIn = yield* save("Check in", lead, {
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      const paused = yield* save("Paused sweep", lead, { enabled: false });
      const fresh = yield* save("Fresh sweep", lead, { threadMode: "fresh_session" });
      const hook = yield* save("Hook sweep", lead, {
        schedule: {
          type: "webhook",
          signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "", secret: "s" },
        },
      });
      const refusedTask = yield* save("Refused sweep", lead);
      const crashing = yield* save("Crashing sweep", lead);
      const deleted = yield* save("Deleted sweep", lead);
      const elsewhere = yield* save("Other sweep", other);
      // Runs that fire while the lead's handoff turn runs wait in its queue.
      yield* runningTurn(lead);
      for (const id of [checkIn, fresh, refusedTask]) yield* tasks.runNow({ id });
      const byId = Effect.map(tasks.list(), ({ tasks: listed }) =>
        Object.fromEntries(listed.map((task) => [task.id, task] as const)),
      );
      const before = yield* byId;
      const waitingIn = (threadId: string) =>
        Effect.map(projectionOf(threadId), (projection) =>
          queuedRunsInDeliveryOrder(projection).flatMap((run) => {
            const message = projection.messages.find((item) => item.id === run.userMessageId);
            return message?.scheduledTaskId === undefined
              ? []
              : [
                  {
                    task: message.scheduledTaskId,
                    createdBy: message.createdBy,
                    creationSource: message.creationSource,
                    run,
                  },
                ];
          }),
        );
      expect((yield* waitingIn(lead)).map(({ task }) => task)).toEqual([
        checkIn,
        fresh,
        refusedTask,
      ]);

      const successor = yield* ok(lead, "session_spawn", {
        name: "Lead-2",
        group: "leads",
        message: "Take over.",
        handoff: true,
      });
      expect(successor.movedScheduledTasks.toSorted()).toEqual(
        [checkIn, paused, fresh, hook].toSorted(),
      );
      expect(successor.requeuedScheduledRuns).toEqual([checkIn, fresh]);
      expect(successor.scheduledTaskMoveError).toContain(
        `Refused sweep (${refusedTask}) still runs in your thread: refused by the test`,
      );
      expect(successor.scheduledTaskMoveError).toContain(
        `Crashing sweep (${crashing}) still runs in your thread`,
      );
      expect(successor.scheduledTaskMoveError).toContain(
        `Deleted sweep (${deleted}) was deleted before it could move`,
      );
      expect(successor.scheduledTaskMoveError).not.toContain(
        `Deleted sweep (${deleted}) still runs`,
      );

      const after = yield* byId;
      expect(after[checkIn]).toMatchObject({
        threadId: successor.threadId,
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        nextRunAt: before[checkIn]?.nextRunAt,
      });
      expect(after[paused]).toMatchObject({ threadId: successor.threadId, enabled: false });
      expect(after[fresh]).toMatchObject({
        threadId: successor.threadId,
        threadMode: "fresh_session",
      });
      expect(after[hook]).toMatchObject({
        threadId: successor.threadId,
        schedule: { type: "webhook" },
        webhook: { path: before[hook]?.webhook?.path, hasSecret: true },
      });
      expect(after[refusedTask]?.threadId).toBe(lead);
      expect(after[crashing]?.threadId).toBe(lead);
      expect(after[deleted]).toBeUndefined();
      expect(after[elsewhere]?.threadId).toBe(other);
      // The refused task's run stays; the moved ones run in the successor, as the task posts them.
      expect((yield* waitingIn(lead)).map(({ task }) => task)).toEqual([refusedTask]);
      const moved = yield* waitingIn(successor.threadId);
      expect(
        moved.map(({ task, createdBy, creationSource }) => [task, createdBy, creationSource]),
      ).toEqual([
        [checkIn, "user", "web"],
        [fresh, "user", "web"],
      ]);
      expect(moved.map(({ run }) => run.freshContext === true)).toEqual([false, true]);
      expect((yield* projectionOf(lead)).runs.find((run) => run.status === "running")?.id).toBe(
        RunId.make(`run:${lead}`),
      );

      // Into another project, a task's worktree stays behind and it runs on the main checkout.
      const third = yield* ok(ThreadId.make(successor.threadId), "session_spawn", {
        name: "Lead-3",
        group: "leads",
        message: "Over to fleet.",
        handoff: true,
        project: "fleet",
      });
      expect(third.movedScheduledTasks).toContain(checkIn);
      expect((yield* byId)[checkIn]).toMatchObject({
        projectId: otherProjectId,
        threadId: third.threadId,
        workspaceStrategy: { type: "root" },
      });
    }).pipe(
      Effect.provide(
        makeHarness(
          [],
          [],
          new Set(),
          new Map([
            ["Refused sweep", "fail"],
            ["Crashing sweep", "die"],
            ["Deleted sweep", "deleted"],
          ]),
        ),
      ),
    ),
);

/**
 * Cancels arrive in delivery order: the first is refused, the second loses a race to another
 * cancel, the third lands, and then its send to the successor is refused.
 */
const cancelFaults = (): SessionThreadFaults => {
  let seen = 0;
  return {
    dispatch: (command, real) => {
      if (command.type !== "queued-run.cancel") return undefined;
      seen += 1;
      if (seen === 1) return refusal(command);
      if (seen === 2) return real(command).pipe(Effect.andThen(refusal(command)));
      return undefined;
    },
    refuseSend: (input) => input.text === "Dropped sweep.",
  };
};

it.effect("says why a waiting scheduled run did not move to a handoff successor", () =>
  Effect.gen(function* () {
    const lead = yield* seed({ id: "thread:lead", title: "Lead" });
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const save = (title: string) =>
      tasks
        .upsert({
          title,
          prompt: `${title}.`,
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: lead,
          workspaceStrategy: { type: "root" },
          modelSelection: callerModel,
          runtimeMode: "full-access",
          interactionMode: "default",
        })
        .pipe(Effect.map(({ task }) => task.id));
    const stuck = yield* save("Stuck sweep");
    const raced = yield* save("Raced sweep");
    const dropped = yield* save("Dropped sweep");
    yield* runningTurn(lead);
    for (const id of [stuck, raced, dropped]) yield* tasks.runNow({ id });

    const successor = yield* ok(lead, "session_spawn", {
      name: "Lead-2",
      group: "leads",
      message: "Take over.",
      handoff: true,
    });
    expect(successor.movedScheduledTasks.toSorted()).toEqual([stuck, raced, dropped].toSorted());
    expect(successor.requeuedScheduledRuns).toEqual([]);
    expect(successor.scheduledTaskMoveError).toContain(
      `the queued run of ${stuck} still waits in your queue: dispatch-failed`,
    );
    expect(successor.scheduledTaskMoveError).toContain(
      `the run of ${raced} was no longer queued in your thread (it is cancelled), so it was not moved`,
    );
    expect(successor.scheduledTaskMoveError).toContain(
      `the queued run of ${dropped} was cancelled in your queue but not sent to the new session, so this firing is lost (run_scheduled_task_now ${dropped} fires it again)`,
    );
    const queue = yield* projectionOf(lead);
    expect(
      queuedRunsInDeliveryOrder(queue).map(
        (run) => queue.messages.find((message) => message.id === run.userMessageId)?.text,
      ),
    ).toEqual(["Stuck sweep."]);
  }).pipe(Effect.provide(makeHarness([], [], new Set(), new Map(), cancelFaults()))),
);

it.effect("links the successor before adoption, and reports a link that could not be written", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const lead = yield* seed({ id: "thread:lead", title: "Lead" });
    yield* seed({ id: "thread:adoptee", title: "L8-dev", spawnedBy: lead, group: "L8" });
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const { task } = yield* tasks.upsert({
      title: "Check in",
      prompt: "Check in.",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId,
      threadId: lead,
      workspaceStrategy: { type: "root" },
      modelSelection: callerModel,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const failed = yield* refused(lead, "session_spawn", {
      name: "Lead-2",
      group: "leads",
      message: "Take over.",
      handoff: true,
    });
    expect(failed).toContain("failed on L8-dev");
    expect(failed).toContain(
      "Lead-2 already runs and receives your wakes and your scheduled tasks, so do not hand off again",
    );
    expect(failed).toContain(`moved scheduled tasks: ${task.id}`);
    const successor = (yield* ok(lead, "session_list", {})).sessions.find(
      (row: { readonly name: string }) => row.name === "Lead-2",
    );
    expect((yield* shellOf(lead)).successorThreadId).toBe(successor.threadId);
    expect(yield* ok(orchestratorId, "session_wake", { name: lead, message: "?" })).toMatchObject({
      threadId: successor.threadId,
      forwardedFrom: lead,
    });

    // A link the server refuses leaves wakes with the caller, and says so.
    const unlinked = yield* seed({ id: "thread:unlinked", title: "Unlinked" });
    const spawned = yield* ok(unlinked, "session_spawn", {
      name: "Unlinked-2",
      group: "leads",
      message: "Take over.",
      handoff: true,
    });
    expect(spawned.successorLinkError).toContain(
      `your thread does not name Unlinked-2 (${spawned.threadId}) as its successor`,
    );
    const stays = yield* ok(orchestratorId, "session_wake", { name: unlinked, message: "?" });
    expect(stays).toMatchObject({ threadId: unlinked });
    expect(stays.forwardedFrom).toBeUndefined();
  }).pipe(
    Effect.provide(
      makeHarness([], [], new Set(), new Map(), {
        dispatch: (command) =>
          command.type === "thread.metadata.update" &&
          (command.threadId === ThreadId.make("thread:adoptee") ||
            (command.threadId === ThreadId.make("thread:unlinked") &&
              command.successorThreadId != null))
            ? refusal(command)
            : undefined,
      }),
    ),
  ),
);

it.effect("lists open sessions in one project, a named one, or all, with status and self", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const lane = { branch: "lane/L1", path: NodePath.join(projectRoot, "lanes", "L1") };
    yield* seed({ id: "thread:idle", title: "L1-dev", group: "L1", worktree: lane });
    yield* seed({ id: "thread:done", title: "L1-old", group: "L1", settled: true });
    yield* seed({ id: "thread:fleet", title: "fleet-dev", projectId: otherProjectId });
    yield* seed({ id: "thread:archived", title: "L1-gone", group: "L1" });
    yield* dispatch((commandId) => ({
      type: "thread.archive",
      commandId,
      threadId: ThreadId.make("thread:archived"),
    }));
    // A side chat lives inside its parent's view, so it is not a session.
    yield* dispatch((commandId) => ({
      type: "thread.fork",
      commandId,
      sourceThreadId: orchestratorId,
      targetThreadId: ThreadId.make("thread:side-chat"),
      sourcePoint: { type: "latest_stable" },
      title: "side-chat",
      sideChat: true,
      createdBy: "user",
      creationSource: "web",
    }));
    const busy = yield* ok(orchestratorId, "session_spawn", {
      name: "L1-review",
      group: "L1",
      message: "Review.",
    });

    const own = yield* ok(orchestratorId, "session_list", {});
    const rows = Object.fromEntries(
      own.sessions.map((row: Record<string, unknown>) => [row.name, row]),
    );
    expect(Object.keys(rows).toSorted()).toEqual(["L1-dev", "L1-review", "Orchestrator"]);
    expect(rows["Orchestrator"]).toMatchObject({ self: true, group: null, project: "t3code" });
    expect(rows["L1-dev"]).toMatchObject({
      self: false,
      group: "L1",
      status: "ready",
      branch: lane.branch,
      worktreePath: lane.path,
      pendingQuestion: null,
    });
    expect(rows["L1-review"]).toMatchObject({ threadId: busy.threadId, status: "running" });

    const grouped = yield* ok(orchestratorId, "session_list", { group: "L1" });
    expect(grouped.sessions.map((row: Record<string, unknown>) => row.name).toSorted()).toEqual([
      "L1-dev",
      "L1-review",
    ]);
    const fleet = yield* ok(orchestratorId, "session_list", { project: "fleet" });
    expect(fleet.sessions).toMatchObject([{ name: "fleet-dev", project: "fleet" }]);
    const all = yield* ok(orchestratorId, "session_list", { project: "*" });
    expect(all.sessions).toHaveLength(4);
    expect(yield* refused(orchestratorId, "session_list", { project: "nowhere" })).toContain(
      "project-not-found",
    );

    // A settled caller still finds its own row.
    yield* dispatch((commandId) => ({
      type: "thread.settle",
      commandId,
      threadId: orchestratorId,
    }));
    const settledSelf = yield* ok(orchestratorId, "session_list", {});
    expect(
      settledSelf.sessions.find((row: Record<string, unknown>) => row.self === true),
    ).toBeDefined();
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("lists models and projects, marking the caller's", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const models = yield* ok(orchestratorId, "session_models", {});
    expect(models.providers.map((row: Record<string, unknown>) => row.instanceId)).toEqual([
      "claudeAgent",
      "codex",
    ]);
    expect(models.providers[0]).toMatchObject({
      current: true,
      models: [
        {
          slug: "claude-opus-5",
          isDefault: true,
          options: [{ id: "effort", choices: ["low", "medium", "high"], default: "medium" }],
        },
        { slug: "claude-sonnet-5", isDefault: false },
      ],
    });
    const codexOnly = yield* ok(orchestratorId, "session_models", { instanceId: "codex" });
    expect(codexOnly.providers).toMatchObject([{ instanceId: "codex", current: false }]);

    const listed = yield* ok(orchestratorId, "session_projects", {});
    expect(listed.projects).toEqual([
      { projectId, name: "t3code", path: projectRoot, current: true },
      { projectId: otherProjectId, name: "fleet", path: "/work/fleet", current: false },
    ]);
    const matched = yield* ok(orchestratorId, "session_projects", { match: "FLE" });
    expect(matched.projects).toMatchObject([{ name: "fleet" }]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect(
  "wakes by name or threadId: starts, reopens a settled session elsewhere, queues on a busy one",
  () =>
    Effect.gen(function* () {
      yield* seedOrchestrator;
      yield* seed({ id: "thread:idle", title: "L3-dev" });
      const remote = yield* seed({
        id: "thread:fleet-settled",
        title: "fleet-lead",
        projectId: otherProjectId,
        settled: true,
      });
      expect((yield* shellOf(remote)).settledOverride).toBe("settled");

      const started = yield* ok(orchestratorId, "session_wake", { name: "L3-dev", message: "Go." });
      expect(started).toEqual({ threadId: "thread:idle", name: "L3-dev", delivery: "started" });

      // A name never reaches another project; its threadId does, and the
      // message reopens the settled session there.
      expect(
        yield* refused(orchestratorId, "session_wake", { name: "fleet-lead", message: "Hi." }),
      ).toContain("thread-not-found");
      const reopened = yield* ok(orchestratorId, "session_wake", {
        name: remote,
        message: "Pause.",
      });
      expect(reopened).toMatchObject({ threadId: remote, name: "fleet-lead", delivery: "started" });
      expect((yield* shellOf(remote)).settledOverride).toBeNull();
      const projection: OrchestrationV2ThreadProjection = yield* projectionOf(remote);
      expect(projection.messages.at(-1)).toMatchObject({
        text: `${fromOrchestrator}Pause.`,
        senderThreadId: orchestratorId,
        createdBy: "agent",
        creationSource: "mcp",
      });

      // A session whose turn is in flight still gets the message, behind it.
      const busy = yield* ok(orchestratorId, "session_spawn", {
        name: "L3-review",
        group: "L3",
        message: "Review.",
      });
      const queued = yield* ok(orchestratorId, "session_wake", {
        name: busy.threadId,
        message: "Also check the tests.",
      });
      expect(queued.delivery).toBe("queued");
    }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("forwards a wake along handoffs, except to a caller on the chain or a reopened one", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const handOff = (from: ThreadId, to: ThreadId) =>
      dispatch((commandId) => ({
        type: "thread.metadata.update",
        commandId,
        threadId: from,
        successorThreadId: to,
      }));
    const first = yield* seed({ id: "thread:lead-1", title: "Lead-1" });
    yield* TestClock.adjust("1 second");
    const second = yield* seed({ id: "thread:lead-2", title: "Lead-2" });
    yield* TestClock.adjust("1 second");
    const third = yield* seed({ id: "thread:lead-3", title: "Lead-3" });
    yield* handOff(first, second);
    yield* handOff(second, third);

    expect(
      yield* ok(orchestratorId, "session_wake", { name: "Lead-1", message: "Status?" }),
    ).toEqual({ threadId: third, name: "Lead-3", delivery: "started", forwardedFrom: first });
    expect((yield* projectionOf(third)).messages.at(-1)?.text).toBe(
      `[From session Orchestrator (${orchestratorId}), another agent, not the user]\n[Addressed to Lead-1 (${first}), forwarded to you after its handoff]\n\nStatus?`,
    );
    // Anywhere on the chain, the caller reaches the session it named.
    const fromSuccessor = yield* ok(third, "session_wake", { name: first, message: "Why?" });
    expect(fromSuccessor).toEqual({ threadId: first, name: "Lead-1", delivery: "started" });

    // A task's post into Lead-2 is not the user reopening it, and it leaves the user mark unset.
    yield* TestClock.adjust("1 second");
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const { task } = yield* tasks.upsert({
      title: "Sweep",
      prompt: "Sweep.",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId,
      threadId: second,
      workspaceStrategy: { type: "root" },
      modelSelection: callerModel,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    yield* tasks.runNow({ id: task.id });
    expect((yield* shellOf(second)).latestUserAuthoredMessageAt).toBeNull();
    expect(
      yield* ok(orchestratorId, "session_wake", { name: "Lead-1", message: "Still there?" }),
    ).toMatchObject({ threadId: third, forwardedFrom: first });

    // The user writing in Lead-2 after Lead-3 took over reopens it: wakes stop there.
    yield* TestClock.adjust("1 second");
    yield* dispatch((commandId) => ({
      type: "message.dispatch",
      commandId,
      threadId: second,
      messageId: MessageId.make("message:user-reopens"),
      text: "Back to you for a moment.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }));
    const reopened = yield* ok(orchestratorId, "session_wake", { name: second, message: "Hi." });
    expect(reopened).toMatchObject({ threadId: second, name: "Lead-2" });
    expect(reopened.forwardedFrom).toBeUndefined();
    expect(
      yield* ok(orchestratorId, "session_wake", { name: "Lead-1", message: "Again?" }),
    ).toMatchObject({ threadId: second, forwardedFrom: first });

    // A link to an archived session, or back into the chain, ends at the last session reached.
    const stranded = yield* seed({ id: "thread:stranded", title: "Stranded" });
    const gone = yield* seed({ id: "thread:gone", title: "Gone" });
    yield* handOff(stranded, gone);
    yield* dispatch((commandId) => ({ type: "thread.archive", commandId, threadId: gone }));
    const toStranded = yield* ok(orchestratorId, "session_wake", { name: stranded, message: "?" });
    expect(toStranded).toMatchObject({ threadId: stranded });
    expect(toStranded.forwardedFrom).toBeUndefined();
    const loopA = yield* seed({ id: "thread:loop-a", title: "Loop-A" });
    const loopB = yield* seed({ id: "thread:loop-b", title: "Loop-B" });
    yield* handOff(loopA, loopB);
    yield* handOff(loopB, loopA);
    expect(yield* ok(orchestratorId, "session_wake", { name: loopA, message: "?" })).toMatchObject({
      threadId: loopB,
      forwardedFrom: loopA,
    });
  }).pipe(Effect.provide(makeHarness([]))),
);

const wakeModeOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return yield* SessionWakeSteering.agentMessageMode(threads, yield* shellOf(threadId));
  });

// A wake joins a running turn only where the provider's steer waits for the
// running tool instead of cancelling it (pingdotgg/t3code#15517).
it.effect.each([
  { driver: "claudeAgent", mode: "auto" },
  { driver: "codex", mode: "auto" },
  { driver: "kiro", mode: "auto" },
  { driver: "cursor", mode: "queue" },
  { driver: "acp", mode: "queue" },
  { driver: "pi", mode: "queue" },
  { driver: "opencode", mode: "queue" },
  { driver: "muse", mode: "queue" },
] as const)("wakes a running $driver session in mode $mode", ({ driver, mode }) =>
  Effect.gen(function* () {
    const target = yield* seed({ id: `thread:${driver}`, title: `${driver}-dev` });
    yield* runningTurn(target, { driver });
    expect(yield* wakeModeOf(target)).toBe(mode);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("queues a wake while a question is open, a message waits, or a Stop is landing", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const idle = yield* seed({ id: "thread:idle", title: "L5-idle" });
    expect(yield* wakeModeOf(idle)).toBe("queue");

    const asking = yield* seed({ id: "thread:asking", title: "L5-review" });
    yield* runningTurn(asking, { question: true });
    expect(yield* wakeModeOf(asking)).toBe("queue");
    const prompting = yield* seed({ id: "thread:prompting", title: "L5-approve" });
    yield* runningTurn(prompting, { approval: { prompt: "Run vp test run?", reason: "Tests." } });
    const reasoning = yield* seed({ id: "thread:reasoning", title: "L5-approve-why" });
    yield* runningTurn(reasoning, { approval: { reason: "Needs network access." } });
    const askedAt = DateTime.formatIso(yield* DateTime.now);
    const preview = "Should the fix also cover mobile? (+1 more)";
    const rows = (yield* ok(orchestratorId, "session_list", {})).sessions;
    expect(
      [prompting, reasoning].map(
        (threadId) =>
          rows.find((row: Record<string, unknown>) => row.threadId === threadId).pendingQuestion,
      ),
    ).toEqual([
      { askedAt, kind: "command", preview: "Run vp test run?" },
      { askedAt, kind: "command", preview: "Needs network access." },
    ]);
    expect(rows.find((row: Record<string, unknown>) => row.threadId === asking)).toMatchObject({
      status: "running",
      pendingQuestion: { askedAt, kind: "user_input", preview },
    });
    expect(
      rows.find((row: Record<string, unknown>) => row.threadId === idle).pendingQuestion,
    ).toBeNull();
    expect(yield* ok(orchestratorId, "session_wake", { name: asking, message: "Status?" })).toEqual(
      {
        threadId: asking,
        name: "L5-review",
        delivery: "queued",
        behindQuestion: { askedAt, preview },
      },
    );

    // No provider process runs here, so the steer is refused and the wake falls back to the
    // queue; that queued message then keeps a later wake from overtaking it.
    const working = yield* seed({ id: "thread:working", title: "L5-dev" });
    const workingRun = yield* runningTurn(working);
    expect(yield* wakeModeOf(working)).toBe("auto");
    const queued = yield* ok(orchestratorId, "session_wake", {
      name: working,
      message: "Also check the tests.",
    });
    expect(queued.delivery).toBe("queued");
    expect(queued).not.toHaveProperty("behindQuestion");
    const projection = yield* projectionOf(working);
    expect(projection.runs.map((run) => [run.id === workingRun, run.status])).toEqual([
      [true, "running"],
      [false, "queued"],
    ]);
    expect(projection.messages.at(-1)).toMatchObject({
      text: `${fromOrchestrator}Also check the tests.`,
      senderThreadId: orchestratorId,
    });
    expect(yield* wakeModeOf(working)).toBe("queue");

    // The thread moved to another model since the turn started: a steer would restart the turn.
    const switched = yield* seed({ id: "thread:switched", title: "L5-switched" });
    yield* runningTurn(switched, { model: "claude-sonnet-5" });
    expect(yield* wakeModeOf(switched)).toBe("queue");

    const stopping = yield* seed({ id: "thread:stopping", title: "L5-stopping" });
    const stoppingRun = yield* runningTurn(stopping);
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${stopping}:stop`),
          type: "turn-item.updated",
          threadId: stopping,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`stop:${stopping}`),
            threadId: stopping,
            runId: stoppingRun,
            nodeId: NodeId.make(`node:${stopping}`),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "run_interrupt_request",
            message: "Stop requested.",
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    expect(yield* wakeModeOf(stopping)).toBe("queue");
  }).pipe(Effect.provide(makeHarness([]))),
);

// Fleet's agents-diet-dev, 2026-10-07: a wake queued behind an open question,
// then the user pressed Stop. Stop holds the queue (upstream, by design) and
// nothing resumes it, so the wake never ran while session_list read `ready`.
// A server restart and a provider failure hold the queue the same way.

const statusOf = (threadId: ThreadId) =>
  ok(orchestratorId, "session_list", {}).pipe(
    Effect.map(
      (list) =>
        (list.sessions as ReadonlyArray<{ threadId: string; status: string }>).find(
          (session) => session.threadId === threadId,
        )?.status,
    ),
  );

/** Each run's message text, status, and whether it is held, in run order. */
const queueOf = (threadId: ThreadId) =>
  projectionOf(threadId).pipe(
    Effect.map((projection) =>
      projection.runs.map((run) => [
        projection.messages
          .find((message) => message.id === run.userMessageId)
          ?.text.replace(fromOrchestrator, ""),
        run.status,
        run.queueHeld === true,
      ]),
    ),
  );

/** A session whose turn asked a question, with `messages` woken into the queue behind it. */
const askingWithQueue = (id: string, title: string, messages: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const threadId = yield* seed({ id, title });
    const runId = yield* runningTurn(threadId, { question: true });
    for (const message of messages) {
      const woken = yield* ok(orchestratorId, "session_wake", { name: threadId, message });
      expect(woken.delivery).toBe("queued");
    }
    return { threadId, runId };
  });

/**
 * What each hold leaves: the turn ends `ended` (a Stop interrupts it, a server
 * restart cancels it, a provider failure fails it) and every queued run is
 * held, as holdStoppedThread, ProviderRuntimeRecoveryService, and
 * startNextQueuedRun write it. This turn has no root node to stop for real.
 */
const endTurnHoldingQueue = (
  threadId: ThreadId,
  runId: RunId,
  ended: "interrupted" | "cancelled" | "failed",
) =>
  Effect.gen(function* () {
    const before = yield* projectionOf(threadId);
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        ...before.runs
          .filter((run) => run.status === "queued")
          .map((run): OrchestrationV2DomainEvent => ({
            id: EventId.make(`${run.id}:held`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, queueHeld: true },
          })),
        ...before.runtimeRequests.map((request): OrchestrationV2DomainEvent => ({
          id: EventId.make(`${request.id}:cancelled`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: { ...request, status: "cancelled", resolvedAt: now },
        })),
        ...before.providerTurns.map((turn): OrchestrationV2DomainEvent => ({
          id: EventId.make(`${turn.id}:${ended}`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: { ...turn, status: ended, completedAt: now },
        })),
        {
          id: EventId.make(`${runId}:${ended}`),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...before.runs[0]!, status: ended, completedAt: now },
        },
      ],
    });
    expect(yield* statusOf(threadId)).toBe("held");
  });

it.effect(
  "reports a queue Stop held, and a wake resumes it in order instead of running ahead",
  () =>
    Effect.gen(function* () {
      const { threadId, runId } = yield* askingWithQueue("thread:stopped", "L6-dev", [
        "First.",
        "Then.",
      ]);
      yield* endTurnHoldingQueue(threadId, runId, "interrupted");
      expect(yield* queueOf(threadId)).toEqual([
        [undefined, "interrupted", false],
        ["First.", "queued", true],
        ["Then.", "queued", true],
      ]);

      // The wake resumes the queue: the first held message starts, and the new
      // one waits behind every held one rather than starting first.
      const last = yield* ok(orchestratorId, "session_wake", { name: threadId, message: "Last." });
      expect(last.delivery).toBe("queued");
      const resumed = yield* projectionOf(threadId);
      expect(yield* queueOf(threadId)).toEqual([
        [undefined, "interrupted", false],
        ["First.", "starting", false],
        ["Then.", "queued", false],
        ["Last.", "queued", false],
      ]);
      const positions = resumed.runs.slice(2).map((run) => run.queuePosition ?? 0);
      expect(positions[0]!).toBeLessThan(positions[1]!);
      expect(yield* statusOf(threadId)).toBe("running");
    }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("resumes a queue a server restart held", () =>
  Effect.gen(function* () {
    const { threadId, runId } = yield* askingWithQueue("thread:restarted", "L7-dev", ["First."]);
    yield* endTurnHoldingQueue(threadId, runId, "cancelled");

    const second = yield* ok(orchestratorId, "session_wake", {
      name: threadId,
      message: "Second.",
    });
    expect(second.delivery).toBe("queued");
    expect(yield* queueOf(threadId)).toEqual([
      [undefined, "cancelled", false],
      ["First.", "starting", false],
      ["Second.", "queued", false],
    ]);
  }).pipe(Effect.provide(makeHarness([]))),
);

// Resuming would hand the next message to the provider that just failed, which
// fails it and holds the queue again: each retried wake would spend a message.
it.effect("refuses a wake to a queue a provider failure held, leaving it held", () =>
  Effect.gen(function* () {
    const { threadId, runId } = yield* askingWithQueue("thread:failed", "L8-dev", ["First."]);
    yield* endTurnHoldingQueue(threadId, runId, "failed");

    const refusal = yield* refused(orchestratorId, "session_wake", {
      name: threadId,
      message: "Second.",
    });
    expect(refusal).toContain("queue-held");
    expect(refusal).toContain("t3_queue action cancel");
    expect(yield* queueOf(threadId)).toEqual([
      [undefined, "failed", false],
      ["First.", "queued", true],
    ]);
    expect(yield* statusOf(threadId)).toBe("held");
  }).pipe(Effect.provide(makeHarness([]))),
);

const providerError: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "API Error: 500 Internal server error.",
  code: "api_error_500",
  retryable: null,
};
const usageLimit: OrchestrationV2ProviderFailure = {
  class: "usage_limit",
  message: "You've hit your usage limit.",
  code: null,
  retryable: null,
  resetAt: "2026-10-25T12:00:00.000Z",
};

/**
 * Ends run `runId` (the thread's newest by default) `ended`, a failure with the
 * provider error item it leaves on the root node first, and returns the run.updated.
 */
const endRun = (
  threadId: ThreadId,
  ended: "completed" | "interrupted" | "failed",
  runId?: RunId,
  failure: OrchestrationV2ProviderFailure = providerError,
) =>
  Effect.gen(function* () {
    const before = yield* projectionOf(threadId);
    const run =
      before.runs.find((candidate) => candidate.id === runId) ??
      before.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0]!;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const runEnded: OrchestrationV2DomainEvent = {
      id: EventId.make(`${run.id}:${ended}`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: ended, completedAt: now },
    };
    const errorItem: OrchestrationV2DomainEvent = {
      id: EventId.make(`${run.id}:error`),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`error:${run.id}`),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1000,
        status: "failed",
        title: "Provider error",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure,
      },
    };
    yield* sink.write({ events: ended === "failed" ? [errorItem, runEnded] : [runEnded] });
    return runEnded;
  });

/** Every failure notice the thread was sent, by text. */
const noticesTo = (threadId: ThreadId) =>
  projectionOf(threadId).pipe(
    Effect.map((projection) =>
      projection.messages
        .filter((message) => /session_wake to|you spawned/.test(message.text))
        .map((message) => message.text),
    ),
  );

it.effect("tells the waker once when the run its wake started fails, across projects", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const target = yield* seed({
      id: "thread:fleet-browser",
      title: "browser-dev",
      projectId: otherProjectId,
    });
    const woken = yield* ok(orchestratorId, "session_wake", { name: target, message: "Go." });
    expect(woken.delivery).toBe("started");

    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    const failed = yield* endRun(target, "failed");
    // A failed run is updated again later (a checkpoint), each a run.updated.
    yield* notices.handle(failed);
    yield* notices.handle(failed);
    expect(yield* noticesTo(orchestratorId)).toEqual([
      "T3 Code: your session_wake to browser-dev (thread:fleet-browser) failed: API Error: 500 Internal server error.",
    ]);

    // The notice is no wake, so its own run failing tells nobody.
    yield* notices.handle(yield* endRun(orchestratorId, "failed"));
    expect(yield* noticesTo(orchestratorId)).toHaveLength(1);
    expect(yield* noticesTo(target)).toEqual([]);
  }).pipe(Effect.provide(makeHarness([]))),
);

/** Puts a session_wake from the orchestrator into run `runId` as a steer, as a delivered one is. */
const steeredWake = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const messageId = SessionWakeFailureNotice.sessionWakeMessageId(
      CommandId.make(`steer:${threadId}`),
    );
    const text = `${fromOrchestrator}Also check the tests.`;
    const nodeId = NodeId.make(`node:${threadId}`);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:steered-wake`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId,
            role: "user",
            text,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: orchestratorId,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`${threadId}:steered-wake-item`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`steer:${threadId}`),
            threadId,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: orchestratorId,
            messageId,
            inputIntent: "steer",
            text,
            attachments: [],
          },
        },
      ],
    });
  });

it.effect("tells the waker once when a turn its wake was steered into is stopped", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    // A wake that started its own run is held by a Stop, not dropped, so it hears nothing.
    const started = yield* seed({ id: "thread:started", title: "L5-started" });
    expect(
      (yield* ok(orchestratorId, "session_wake", { name: started, message: "Go." })).delivery,
    ).toBe("started");
    yield* notices.handle(yield* endRun(started, "interrupted"));
    expect(yield* noticesTo(orchestratorId)).toEqual([]);

    // Archiving a thread cancels its run; the sender is not told to resend to an archived thread.
    const archived = yield* seed({ id: "thread:archived", title: "L5-archived" });
    yield* steeredWake(archived, yield* runningTurn(archived));
    const run = (yield* projectionOf(archived)).runs[0]!;
    yield* notices.handle({
      id: EventId.make(`${run.id}:cancelled`),
      type: "run.updated",
      threadId: archived,
      runId: run.id,
      occurredAt: yield* DateTime.now,
      payload: { ...run, status: "cancelled" },
    });
    expect(yield* noticesTo(orchestratorId)).toEqual([]);

    const stopped = yield* seed({ id: "thread:stopped", title: "L5-dev" });
    yield* steeredWake(stopped, yield* runningTurn(stopped));
    const ended = yield* endRun(stopped, "interrupted");
    yield* notices.handle(ended);
    yield* notices.handle(ended);
    expect(yield* noticesTo(orchestratorId)).toEqual([
      "T3 Code: your session_wake to L5-dev (thread:stopped) joined its running turn, which was then stopped; if the session had not read your message yet, it was dropped, so send it again if it still matters.",
    ]);
  }).pipe(Effect.provide(makeHarness([]))),
);

// A steer onto another provider instance restarts the turn as a new attempt of the same run, so
// no run ends; the cut attempt is what tells the waker.
it.effect("tells the waker once when a steering restart cuts the turn its wake joined", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    const target = yield* seed({ id: "thread:restarted", title: "L5-dev" });
    yield* steeredWake(target, yield* runningTurn(target));
    const before = yield* projectionOf(target);
    const attempt = before.attempts[0]!;
    const superseded: OrchestrationV2DomainEvent = {
      id: EventId.make(`${attempt.id}:superseded`),
      type: "run-attempt.updated",
      threadId: target,
      runId: attempt.runId,
      occurredAt: yield* DateTime.now,
      payload: { ...attempt, status: "superseded" },
    };
    yield* notices.handle(superseded);
    yield* notices.handle(superseded);
    const told = [
      "T3 Code: your session_wake to L5-dev (thread:restarted) joined its running turn, which was then restarted to take a message that needed a fresh turn; if the session had not read your message yet, it was dropped, so send it again if it still matters.",
    ];
    expect(yield* noticesTo(orchestratorId)).toEqual(told);

    // A later Stop of the restarted attempt names only the wakes steered into that attempt.
    const run = before.runs[0]!;
    yield* notices.handle({
      id: EventId.make(`${run.id}:interrupted`),
      type: "run.updated",
      threadId: target,
      runId: run.id,
      occurredAt: yield* DateTime.now,
      payload: {
        ...run,
        status: "interrupted",
        activeAttemptId: RunAttemptId.make("attempt:restarted:2"),
        rootNodeId: NodeId.make("node:restarted:2"),
      },
    });
    expect(yield* noticesTo(orchestratorId)).toEqual(told);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("sends a failure notice to a busy sender as auto, which the orchestrator queues", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const busy = yield* runningTurn(orchestratorId);
    const target = yield* seed({ id: "thread:target", title: "L5-dev" });
    yield* ok(orchestratorId, "session_wake", { name: target, message: "Go." });
    expect(yield* wakeModeOf(orchestratorId)).toBe("auto");

    // No provider session runs here, so the orchestrator resolves the auto send to a queue
    // itself under the notice's own id; that id's receipt keeps a repeat from sending it twice.
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    const failed = yield* endRun(target, "failed");
    yield* notices.handle(failed);
    yield* notices.handle(failed);
    const projection = yield* projectionOf(orchestratorId);
    const notice = projection.messages.filter((message) => /session_wake to/.test(message.text));
    expect(notice.map((message) => message.id)).toEqual([
      `server:session-wake-failure:${failed.payload.id}:${orchestratorId}`,
    ]);
    expect(projection.runs.map((run) => [run.id === busy, run.status])).toEqual([
      [true, "running"],
      [false, "queued"],
    ]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("tells the spawner once when a spawned session's opening run fails", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    const spawned = yield* ok(orchestratorId, "session_spawn", {
      name: "L9-dev",
      group: "L9",
      message: "Go.",
    });
    const failed = yield* endRun(spawned.threadId, "failed");
    yield* notices.handle(failed);
    yield* notices.handle(failed);
    expect(yield* noticesTo(orchestratorId)).toEqual([
      `T3 Code: the session you spawned, L9-dev (${spawned.threadId}), failed on its first run: API Error: 500 Internal server error.`,
    ]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("tells a handing-off caller when its successor's opening run fails", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    const successor = yield* ok(orchestratorId, "session_spawn", {
      name: "Orchestrator-2",
      group: "leads",
      message: "Take over.",
      handoff: true,
    });
    yield* notices.handle(yield* endRun(successor.threadId, "failed"));
    const told = [
      `T3 Code: the session you spawned, Orchestrator-2 (${successor.threadId}), failed on its first run: API Error: 500 Internal server error.`,
    ];
    expect(yield* noticesTo(orchestratorId)).toEqual(told);

    // A later wake to the sender's own successor stays silent, as it was.
    yield* ok(orchestratorId, "session_wake", { name: successor.threadId, message: "Retry." });
    yield* notices.handle(yield* endRun(successor.threadId, "failed"));
    expect(yield* noticesTo(orchestratorId)).toEqual(told);
    expect(yield* noticesTo(successor.threadId)).toEqual([]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("tells the spawner when a settled caller's handoff successor fails its first run", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    const worker = yield* seed({
      id: "thread:worker",
      title: "L9-worker",
      spawnedBy: orchestratorId,
    });
    const other = yield* seed({ id: "thread:other", title: "L9-other", spawnedBy: orchestratorId });
    yield* ok(worker, "session_wake", { name: other, message: "Go." });
    const successor = yield* ok(worker, "session_spawn", {
      name: "L9-worker-2",
      group: "L9",
      message: "Take over.",
      handoff: true,
    });
    yield* dispatch((commandId) => ({ type: "thread.settle", commandId, threadId: worker }));

    yield* notices.handle(yield* endRun(successor.threadId, "failed"));
    // A wake's settled sender still gets nothing and passes nothing on to the spawner.
    yield* notices.handle(yield* endRun(other, "failed"));
    expect(yield* noticesTo(orchestratorId)).toEqual([
      `T3 Code: the session you spawned, L9-worker-2 (${successor.threadId}), failed on its first run: API Error: 500 Internal server error.`,
    ]);
    expect(yield* noticesTo(worker)).toEqual([]);

    // A settled caller with no spawner above it leaves nobody to tell.
    const root = yield* seed({ id: "thread:root", title: "Root" });
    const orphan = yield* ok(root, "session_spawn", {
      name: "Root-2",
      group: "roots",
      message: "Take over.",
      handoff: true,
    });
    yield* dispatch((commandId) => ({ type: "thread.settle", commandId, threadId: root }));
    yield* notices.handle(yield* endRun(orphan.threadId, "failed"));
    expect(yield* noticesTo(root)).toEqual([]);
    expect(yield* noticesTo(orchestratorId)).toHaveLength(1);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("sends no notice when the woken run completes or the user stops it", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    for (const ended of ["completed", "interrupted"] as const) {
      const target = yield* seed({ id: `thread:${ended}`, title: `L-${ended}` });
      yield* ok(orchestratorId, "session_wake", { name: target, message: "Go." });
      yield* notices.handle(yield* endRun(target, ended));
    }
    expect(yield* noticesTo(orchestratorId)).toEqual([]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("sends no notice for a failed run that no wake started", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const target = yield* seed({ id: "thread:sent", title: "L-sent" });
    // As t3_thread_send delivers: the same sender, but not a session_wake.
    yield* dispatch((commandId) => ({
      type: "message.dispatch",
      commandId,
      threadId: target,
      messageId: MessageId.make("message:thread-send"),
      senderThreadId: orchestratorId,
      text: "Go.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    }));
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    yield* notices.handle(yield* endRun(target, "failed"));
    expect(yield* noticesTo(orchestratorId)).toEqual([]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("tells a handed-off waker's successor, and a settled waker nothing", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const successor = yield* seed({ id: "thread:orchestrator-2", title: "Orchestrator-2" });
    const target = yield* seed({ id: "thread:busy", title: "L-busy" });
    const woken = yield* ok(orchestratorId, "session_wake", { name: target, message: "Also." });
    expect(woken.delivery).toBe("started");
    yield* dispatch((commandId) => ({
      type: "thread.metadata.update",
      commandId,
      threadId: orchestratorId,
      successorThreadId: successor,
    }));

    const settledWaker = yield* seed({ id: "thread:settled-waker", title: "L-waker" });
    const other = yield* seed({ id: "thread:other", title: "L-other" });
    yield* ok(settledWaker, "session_wake", { name: other, message: "Go." });
    yield* dispatch((commandId) => ({
      type: "thread.settle",
      commandId,
      threadId: settledWaker,
    }));

    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    yield* notices.handle(yield* endRun(target, "failed"));
    yield* notices.handle(yield* endRun(other, "failed"));
    expect(yield* noticesTo(successor)).toEqual([
      "T3 Code: your session_wake to L-busy (thread:busy) failed: API Error: 500 Internal server error.",
    ]);
    expect(yield* noticesTo(orchestratorId)).toEqual([]);
    expect(yield* noticesTo(settledWaker)).toEqual([]);
  }).pipe(Effect.provide(makeHarness([]))),
);

// As the orchestrator holds it: the run ahead fails, and startNextQueuedRun holds every
// queued run behind it instead of failing them, so the wake's own run never fails.
it.effect("tells the waker once when its queued wake is held behind a run that failed", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const target = yield* seed({
      id: "thread:held-behind",
      title: "L-held",
      projectId: otherProjectId,
    });
    const ahead = yield* runningTurn(target, { question: true });
    const queued = yield* ok(orchestratorId, "session_wake", { name: target, message: "Next." });
    expect(queued.delivery).toBe("queued");

    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    yield* notices.handle(yield* endRun(target, "failed", ahead));
    // The stored stream replays, so this awaits the hold whether or not it is written yet.
    const threads = yield* ThreadManagement.ThreadManagementService;
    const stored = yield* threads.streamStoredEventsFrom({ threadId: target }).pipe(
      Stream.filter(
        (candidate) =>
          candidate.event.type === "run.updated" &&
          candidate.event.payload.status === "queued" &&
          candidate.event.payload.queueHeld === true,
      ),
      Stream.runHead,
    );
    const hold = Option.getOrThrow(stored).event;
    yield* notices.handle(hold);
    yield* notices.handle(hold);
    expect(yield* noticesTo(orchestratorId)).toEqual([
      "T3 Code: your session_wake to L-held (thread:held-behind) is held behind a run that failed, until the user resumes the queue in the app (t3_queue action cancel drops it): API Error: 500 Internal server error.",
    ]);
  }).pipe(Effect.provide(makeHarness([]))),
);

/** Holds every queued run, as holdStoppedThread does on a Stop, and returns the hold events. */
const holdQueue = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const before = yield* projectionOf(threadId);
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const holds = before.runs
      .filter((run) => run.status === "queued")
      .map((run): OrchestrationV2DomainEvent => ({
        id: EventId.make(`${run.id}:stop-held`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, queueHeld: true },
      }));
    yield* sink.write({ events: holds });
    return holds;
  });

// startNextQueuedRun leaves a queue behind a usage limit unheld, so no hold event comes either.
it.effect("tells the waker once when its queued wake waits behind a usage limit", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const target = yield* seed({
      id: "thread:limited",
      title: "L-limited",
      projectId: otherProjectId,
    });
    const ahead = yield* runningTurn(target, { question: true });
    const queued = yield* ok(orchestratorId, "session_wake", { name: target, message: "Next." });
    expect(queued.delivery).toBe("queued");

    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    const failed = yield* endRun(target, "failed", ahead, usageLimit);
    yield* notices.handle(failed);
    yield* notices.handle(failed);
    // A Stop holding the same queued run later is the same wait.
    for (const hold of yield* holdQueue(target)) yield* notices.handle(hold);
    expect(yield* noticesTo(orchestratorId)).toEqual([
      "T3 Code: your session_wake to L-limited (thread:limited) is waiting behind a usage limit that resets at 2026-10-25T12:00:00.000Z, until the user resumes it in the app (t3_queue action cancel drops it): You've hit your usage limit.",
    ]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("still tells a limited waker when the run after the limit fails and holds it", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const target = yield* seed({ id: "thread:limit-then-fail", title: "L-retry" });
    const limited = yield* runningTurn(target, { question: true });
    yield* ok(orchestratorId, "session_wake", { name: target, message: "Next." });
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;
    yield* notices.handle(yield* endRun(target, "failed", limited, usageLimit));

    // As UsageLimitRecoveryWorker resumes after the reset; this run then fails in the provider.
    yield* dispatch((commandId) => ({
      type: "message.dispatch",
      commandId,
      threadId: target,
      messageId: MessageId.make("message:limit-resume"),
      text: "Continue where you left off.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    }));
    const resumed = (yield* projectionOf(target)).runs.find(
      (run) => run.userMessageId === MessageId.make("message:limit-resume"),
    )!;
    yield* notices.handle(yield* endRun(target, "failed", resumed.id));
    const threads = yield* ThreadManagement.ThreadManagementService;
    const stored = yield* threads.streamStoredEventsFrom({ threadId: target }).pipe(
      Stream.filter(
        (candidate) =>
          candidate.event.type === "run.updated" &&
          candidate.event.payload.status === "queued" &&
          candidate.event.payload.queueHeld === true,
      ),
      Stream.runHead,
    );
    yield* notices.handle(Option.getOrThrow(stored).event);
    expect(yield* noticesTo(orchestratorId)).toEqual([
      "T3 Code: your session_wake to L-retry (thread:limit-then-fail) is waiting behind a usage limit that resets at 2026-10-25T12:00:00.000Z, until the user resumes it in the app (t3_queue action cancel drops it): You've hit your usage limit.",
      "T3 Code: your session_wake to L-retry (thread:limit-then-fail) is held behind a run that failed, until the user resumes the queue in the app (t3_queue action cancel drops it): API Error: 500 Internal server error.",
    ]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("sends no held notice for a Stop hold, even behind a usage limit", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const notices = yield* SessionWakeFailureNotice.SessionWakeFailureNotice;

    const stopped = yield* seed({ id: "thread:stop-held", title: "L-stop" });
    const stoppedRun = yield* runningTurn(stopped, { question: true });
    yield* ok(orchestratorId, "session_wake", { name: stopped, message: "Next." });
    yield* endTurnHoldingQueue(stopped, stoppedRun, "interrupted");
    for (const run of (yield* projectionOf(stopped)).runs) {
      if (run.queueHeld === true) {
        yield* notices.handle({
          id: EventId.make(`${run.id}:held`),
          type: "run.updated",
          threadId: stopped,
          runId: run.id,
          occurredAt: yield* DateTime.now,
          payload: run,
        });
      }
    }

    // The limit's own notice never ran (the reactor lagged), and a Stop then held the queue.
    const limited = yield* seed({ id: "thread:limit-stop", title: "L-limit-stop" });
    const limitedRun = yield* runningTurn(limited, { question: true });
    yield* ok(orchestratorId, "session_wake", { name: limited, message: "Next." });
    yield* endRun(limited, "failed", limitedRun, usageLimit);
    for (const hold of yield* holdQueue(limited)) yield* notices.handle(hold);

    expect(yield* noticesTo(orchestratorId)).toEqual([]);
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect(
  "settles with the roster it spawned, leaving busy children open and refusing busy targets",
  () =>
    Effect.gen(function* () {
      yield* seedOrchestrator;
      const lead = yield* seed({ id: "thread:lead", title: "Lead", spawnedBy: orchestratorId });
      yield* seed({ id: "thread:child-idle", title: "L4-dev", spawnedBy: lead });
      yield* seed({ id: "thread:child-done", title: "L4-old", spawnedBy: lead, settled: true });
      yield* seed({
        id: "thread:grandchild",
        title: "L4-sub",
        spawnedBy: ThreadId.make("thread:child-idle"),
      });
      const busyChild = yield* ok(lead, "session_spawn", {
        name: "L4-review",
        group: "L4",
        message: "Go.",
      });

      const blocked = yield* refused(orchestratorId, "session_settle", {
        name: busyChild.threadId,
      });
      expect(blocked).toContain("settle-blocked");
      expect((yield* shellOf(busyChild.threadId)).settledOverride).toBeNull();

      const settled = yield* ok(orchestratorId, "session_settle", { name: lead });
      expect(settled).toEqual({
        threadId: lead,
        name: "Lead",
        settledWith: ["L4-dev"],
        leftOpen: ["L4-review"],
      });
      expect((yield* shellOf(lead)).settledOverride).toBe("settled");
      expect((yield* shellOf("thread:child-idle")).settledOverride).toBe("settled");
      expect((yield* shellOf("thread:grandchild")).settledOverride).toBeNull();
      expect((yield* shellOf(busyChild.threadId)).settledOverride).toBeNull();

      // Settling again is harmless.
      expect(yield* ok(orchestratorId, "session_settle", { name: lead })).toMatchObject({
        settledWith: [],
        leftOpen: ["L4-review"],
      });
    }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("settles itself, with the roster it spawned, once its own turn completes", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const lead = yield* seed({ id: "thread:self-lead", title: "Lead", spawnedBy: orchestratorId });
    yield* seed({ id: "thread:self-child", title: "L5-dev", spawnedBy: lead });
    const runId = yield* runningTurn(lead);
    const threads = yield* ThreadManagement.ThreadManagementService;
    // The child's settle commits after the lead's, so each is awaited.
    const settledEvents = yield* Effect.forEach([lead, ThreadId.make("thread:self-child")], (id) =>
      threads
        .streamStoredEventsFrom({ threadId: id, afterSequence: 0, eventType: "thread.settled" })
        .pipe(Stream.runHead, Effect.forkChild),
    );

    expect(yield* ok(lead, "session_settle", { name: "Lead" })).toEqual({
      threadId: lead,
      name: "Lead",
      settledWith: [],
      leftOpen: [],
      settlesWhenTurnEnds: true,
    });
    expect((yield* shellOf(lead)).settledOverride).toBeNull();
    expect((yield* shellOf("thread:self-child")).settledOverride).toBeNull();

    const before = yield* projectionOf(lead);
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        ...before.providerTurns.map((turn): OrchestrationV2DomainEvent => ({
          id: EventId.make(`${turn.id}:completed`),
          type: "provider-turn.updated",
          threadId: lead,
          occurredAt: now,
          payload: { ...turn, status: "completed", completedAt: now },
        })),
        {
          id: EventId.make(`${runId}:completed`),
          type: "run.updated",
          threadId: lead,
          runId,
          occurredAt: now,
          payload: { ...before.runs[0]!, status: "completed", completedAt: now },
        },
      ],
    });
    yield* Fiber.joinAll(settledEvents);

    expect((yield* shellOf(lead)).settledOverride).toBe("settled");
    expect((yield* shellOf("thread:self-child")).settledOverride).toBe("settled");
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("renames by name, by threadId across projects, and itself, keeping names unique", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    yield* seed({ id: "thread:dev", title: "L6-dev" });
    yield* seed({ id: "thread:old", title: "Orchestrator-old", settled: true });
    const remote = yield* seed({
      id: "thread:remote",
      title: "fleet-dev",
      projectId: otherProjectId,
    });

    expect(
      yield* ok(orchestratorId, "session_rename", { session: "L6-dev", name: "L6-dev-2" }),
    ).toEqual({ threadId: "thread:dev", name: "L6-dev-2", previousName: "L6-dev" });
    expect(
      yield* ok(orchestratorId, "session_rename", { session: remote, name: "fleet-dev-2" }),
    ).toMatchObject({ previousName: "fleet-dev" });
    expect((yield* shellOf(remote)).title).toBe("fleet-dev-2");

    expect(
      yield* refused(orchestratorId, "session_rename", {
        session: "Orchestrator",
        name: "L6-dev-2",
      }),
    ).toContain("an open session named L6-dev-2 (thread:dev) already exists");
    const clash = yield* refused(orchestratorId, "session_rename", {
      session: "Orchestrator",
      name: "Orchestrator-old",
    });
    expect(clash).toContain("a settled session named Orchestrator-old still holds that name");
    expect(
      yield* ok(orchestratorId, "session_rename", { session: "Orchestrator", name: "Lead" }),
    ).toMatchObject({ name: "Lead", previousName: "Orchestrator" });
    expect((yield* shellOf(orchestratorId)).title).toBe("Lead");
  }).pipe(Effect.provide(makeHarness([]))),
);

/**
 * Runs one provider turn start on `thread` with its worktree directory
 * missing, T3's own worktrees living under `worktreesDir`. Reports whether T3
 * recreated the worktree, and the error item it wrote if it failed the run
 * instead. A start that gets past the worktree check stops at a stub.
 */
const turnStartWithMissingWorktree = (
  thread: OrchestrationV2ThreadProjection["thread"],
  worktreesDir: string,
) =>
  Effect.gen(function* () {
    let recreated = false;
    const written: Array<OrchestrationV2DomainEvent> = [];
    const layer = Layer.fresh(ProviderTurnStart.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          BackgroundCompactionService.layer,
          DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
          Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
          Layer.mock(EventSink.EventSinkV2)({
            writeIfRunCurrent: (input) =>
              Effect.sync(() => {
                written.push(...input.events);
                return { committed: true, storedEvents: [] } as never;
              }),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          layerNoTaskFolders,
          // A recreated checkout exists, so the start that follows its setup carries on.
          Layer.succeed(FileSystem.FileSystem, {
            exists: () => Effect.sync(() => recreated),
            realPath: (target: string) => Effect.succeed(target),
          } as never),
          Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
            runForThread: () => Effect.succeed({ status: "no-script" as const }),
          }),
          Layer.mock(ThreadWorktreeRestore)({
            markSetupPending: () => Effect.void,
            pendingSetup: () => Effect.undefined,
            setupDone: () => Effect.void,
            runSetupOnce: (_worktreePath, setup) => setup,
          }),
          Layer.succeed(ServerConfig.ServerConfig, { worktreesDir } as never),
          ServerSettings.layerTest(),
          NodePathLayer.layer,
          Layer.mock(GitWorkflow.GitWorkflowService)({
            pruneWorktrees: () => Effect.void,
            findSavedWorktreeHead: () => Effect.succeed(null),
            // Upstream recreates from the thread's branch when it still exists.
            listLocalBranchNames: () =>
              Effect.succeed(thread.branch === null ? [] : [thread.branch]),
            createWorktree: () =>
              Effect.sync(() => {
                recreated = true;
                return {} as never;
              }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(projects[0] as never),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () => Effect.succeedSome(projects[0] as never),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            // Start reads the thread first to take its worktree's startup lease.
            getThreadRecords: () => Effect.succeed({ thread } as never),
            getTurnStartContext: () =>
              Effect.succeed({
                thread,
                runs: [
                  {
                    id: "run:guard",
                    status: "starting",
                    providerInstanceId: claude,
                    rootNodeId: "node:guard",
                    activeAttemptId: "attempt:guard",
                    providerThreadId: "provider-thread:guard",
                    userMessageId: "message:guard",
                    ordinal: 2,
                  },
                ],
                nodes: [{ id: "node:guard", checkpointScopeId: "scope:guard" }],
                attempts: [{ id: "attempt:guard" }],
                providerThreads: [
                  {
                    id: "provider-thread:guard",
                    providerSessionId: "provider-session:guard",
                    nativeThreadRef: null,
                  },
                ],
                messages: [{ id: "message:guard", role: "user", text: "Go.", attachments: [] }],
                checkpointScopes: [{ id: "scope:guard" }],
                contextHandoffs: [],
                contextTransfers: [],
                providerTurns: [],
                turnItems: [],
                hasConversation: true,
              } as never),
            getProviderWakeUpIds: () => Effect.succeed(new Set()),
            // Stops a start that got past the worktree check.
            getRuntimeRecoveryProjection: (threadId) =>
              Effect.fail(
                new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "stop" }),
              ),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
          Layer.mock(ProviderAuthService.ProviderAuthService)({
            tryHandlePromptCommand: () => Effect.succeed(false),
          }),
          Layer.mock(RunExecutionService.RunExecutionServiceV2)({}),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
          Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({ persisted: () => undefined }),
        ),
      ),
    );
    const exit = yield* Effect.gen(function* () {
      const turnStart = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
      return yield* turnStart.start({ threadId: thread.id, runId: "run:guard" as never });
    }).pipe(Effect.provide(layer), Effect.exit);
    const errorItem = written.flatMap((event) =>
      event.type === "turn-item.updated" && event.payload.type === "error" ? [event.payload] : [],
    )[0];
    const failedRun = written.some(
      (event) => event.type === "run.updated" && event.payload.status === "failed",
    );
    // A start that carried on past the check hit the stub, which settles the run as a failed
    // runtime recovery read.
    const carriedOn =
      Exit.isFailure(exit) ||
      errorItem?.id.endsWith(":signal:runtime-recovery-read-failure") === true;
    return { recreated, errorItem, failedRun, carriedOn };
  });

it.effect(
  "recreates only worktrees inside T3's own dir, and fails a turn in a missing attached one",
  () =>
    Effect.gen(function* () {
      const worktreesDir = yield* tempDir("t3-own-worktrees-");
      const attachedLane = yield* tempDir("t3-guard-lane-");
      const ownLane = NodePath.join(worktreesDir, "t3code", "L7-review");
      NodeFS.mkdirSync(ownLane, { recursive: true });
      const { attached, own, userMade } = yield* Effect.gen(function* () {
        const caller = yield* seed({
          id: "thread:guard-lead",
          title: "Lead",
          worktree: { branch: "lane/L7", path: attachedLane },
        });
        const attached = yield* ok(caller, "session_spawn", {
          name: "L7-dev",
          group: "L7",
          message: "Go.",
          worktree: { path: attachedLane, branch: "lane/L7" },
        });
        const own = yield* ok(caller, "session_spawn", {
          name: "L7-review",
          group: "L7",
          message: "Go.",
          worktree: { path: ownLane, branch: "lane/L7-review" },
        });
        return {
          attached: (yield* projectionOf(attached.threadId)).thread,
          own: (yield* projectionOf(own.threadId)).thread,
          userMade: (yield* projectionOf(caller)).thread,
        };
      }).pipe(
        Effect.provide(
          makeHarness([
            { branch: "lane/L7", path: attachedLane },
            { branch: "lane/L7-review", path: ownLane },
          ]),
        ),
      );

      // Outside T3's dir: not recreated, and the turn fails saying why, whether
      // or not the thread has a spawner.
      for (const thread of [attached, userMade]) {
        const outcome = yield* turnStartWithMissingWorktree(thread, worktreesDir);
        expect(outcome).toMatchObject({ recreated: false, failedRun: true, carriedOn: false });
        expect(outcome.errorItem?.failure.message).toContain(
          `Attached worktree ${attachedLane} no longer exists`,
        );
      }
      // Inside T3's dir: upstream's repair, even for a spawned session.
      const repaired = yield* turnStartWithMissingWorktree(own, worktreesDir);
      expect(repaired).toMatchObject({ recreated: true, carriedOn: true });
    }).pipe(Effect.scoped),
);

it.effect("refuses sameAs or a handoff onto a worktree that is gone", () =>
  Effect.gen(function* () {
    const lane = yield* tempDir("t3-gone-lane-");
    const gone = NodePath.join(lane, "removed");
    yield* Effect.gen(function* () {
      yield* seedOrchestrator;
      const dev = yield* seed({
        id: "thread:gone",
        title: "L8-dev",
        worktree: { branch: "lane/L8", path: gone },
      });
      const sameAs = yield* refused(orchestratorId, "session_spawn", {
        name: "L8-review",
        group: "L8",
        message: "Go.",
        worktree: { sameAs: "L8-dev" },
      });
      expect(sameAs).toContain("invalid-worktree");
      expect(sameAs).toContain(`${gone} does not exist`);
      const handoff = yield* refused(dev, "session_spawn", {
        name: "L8-dev-2",
        group: "L8",
        message: "Take over.",
        handoff: true,
      });
      expect(handoff).toContain(`${gone} does not exist`);
      expect((yield* ok(orchestratorId, "session_list", {})).sessions).toHaveLength(2);
    }).pipe(Effect.provide(makeHarness([{ branch: "lane/L8", path: gone }])));
  }).pipe(Effect.scoped),
);

it.effect("cascades every explicit settle to the spawned sessions, but not an automatic one", () =>
  Effect.gen(function* () {
    const lead = yield* seed({ id: "thread:lead", title: "Lead" });
    yield* seed({ id: "thread:idle", title: "L9-dev", spawnedBy: lead });
    yield* seed({ id: "thread:sub", title: "L9-sub", spawnedBy: ThreadId.make("thread:idle") });
    const busy = yield* ok(lead, "session_spawn", {
      name: "L9-review",
      group: "L9",
      message: "Go.",
    });

    // A plain thread.settle, as the sidebar sends it.
    yield* dispatch((commandId) => ({ type: "thread.settle", commandId, threadId: lead }));
    expect((yield* shellOf(lead)).settledOverride).toBe("settled");
    expect((yield* shellOf("thread:idle")).settledOverride).toBe("settled");
    expect((yield* shellOf("thread:sub")).settledOverride).toBeNull();
    expect((yield* shellOf(busy.threadId)).settledOverride).toBeNull();

    // Automatic settlement settles the thread alone.
    const quiet = yield* seed({ id: "thread:quiet", title: "Quiet" });
    yield* seed({ id: "thread:quiet-child", title: "Quiet-dev", spawnedBy: quiet });
    const snapshotAt = yield* DateTime.now;
    yield* dispatch((commandId) => ({
      type: "thread.auto-settle",
      commandId,
      threadId: quiet,
      snapshotAt,
    }));
    expect((yield* shellOf(quiet)).settledOverride).toBe("settled");
    expect((yield* shellOf("thread:quiet-child")).settledOverride).toBeNull();
  }).pipe(Effect.provide(makeHarness([]))),
);

it.effect("archives a session whose spawn failed after its thread existed, freeing the name", () =>
  Effect.gen(function* () {
    yield* seedOrchestrator;
    const failed = yield* refused(orchestratorId, "session_spawn", {
      name: "L10-dev",
      group: "L10",
      message: "Go.",
    });
    expect(failed).toContain("dispatch-failed");
    expect(failed).toContain("was archived, so the name L10-dev is free");
    const orphanId = /the new session (\S+) was archived/.exec(failed)?.[1];
    expect(orphanId).toBeDefined();
    expect((yield* shellOf(orphanId!)).archivedAt).not.toBeNull();
    expect((yield* ok(orchestratorId, "session_list", {})).sessions).toHaveLength(1);

    const retried = yield* ok(orchestratorId, "session_spawn", {
      name: "L10-dev",
      group: "L10",
      message: "Go.",
    });
    expect(retried.threadId).not.toBe(orphanId);
  }).pipe(Effect.provide(makeHarness([], [], new Set(["L10-dev"])))),
);

it.effect(
  "spawns a standalone session with no spawner, out of reach of the caller's settle and handoff",
  () =>
    Effect.gen(function* () {
      const root = yield* seed({ id: "thread:root", title: "Root" });
      const lead = yield* seed({ id: "thread:lead", title: "Lead", spawnedBy: root });
      const standalone = yield* ok(lead, "session_spawn", {
        name: "Fleet-orch",
        group: "orchestrator",
        project: "fleet",
        message: "Run this project.",
        standalone: true,
      });
      expect(standalone).toMatchObject({ projectId: otherProjectId, adopted: [] });
      expect(yield* shellOf(standalone.threadId)).toMatchObject({
        spawnedByThreadId: null,
        group: { id: "orchestrator", name: "orchestrator" },
        projectId: otherProjectId,
      });
      const child = yield* ok(lead, "session_spawn", {
        name: "L7-dev",
        group: "L7",
        message: "Go.",
      });

      expect(
        yield* refused(lead, "session_spawn", {
          name: "Lead-x",
          group: "leads",
          message: "Take over.",
          standalone: true,
          handoff: true,
        }),
      ).toContain("invalid-arguments");

      // Both spawned sessions are mid-turn, so a child would show as left open.
      expect(yield* ok(root, "session_settle", { name: lead })).toMatchObject({
        settledWith: [],
        leftOpen: ["L7-dev"],
      });
      expect((yield* shellOf(standalone.threadId)).settledOverride).toBeNull();

      const successor = yield* ok(lead, "session_spawn", {
        name: "Lead-2",
        group: "leads",
        message: "Take over.",
        handoff: true,
      });
      expect(successor.adopted).toEqual(["L7-dev"]);
      expect((yield* shellOf(successor.threadId)).spawnedByThreadId).toBe(root);
      expect((yield* shellOf(standalone.threadId)).spawnedByThreadId).toBeNull();

      // Only a handoff successor records predecessors, whose servers its panel lists. The list
      // lives on the successor, so it survives the install prune deleting the threads it names.
      expect((yield* shellOf(standalone.threadId)).handoffPredecessorThreadIds).toBeUndefined();
      expect((yield* shellOf(child.threadId)).handoffPredecessorThreadIds).toBeUndefined();
      expect((yield* shellOf(successor.threadId)).handoffPredecessorThreadIds).toEqual([lead]);
      const third = yield* ok(ThreadId.make(successor.threadId), "session_spawn", {
        name: "Lead-3",
        group: "leads",
        message: "Take over again.",
        handoff: true,
      });
      for (const gone of [lead, ThreadId.make(successor.threadId)]) {
        yield* dispatch((commandId) => ({ type: "thread.delete", commandId, threadId: gone }));
      }
      expect((yield* shellOf(third.threadId)).handoffPredecessorThreadIds).toEqual([
        successor.threadId,
        lead,
      ]);
    }).pipe(Effect.provide(makeHarness([]))),
);

it.effect(
  "releases only sessions the caller spawned, open or settled, so its settle no longer cascades",
  () =>
    Effect.gen(function* () {
      const lead = yield* seed({ id: "thread:lead", title: "Lead" });
      const other = yield* seed({ id: "thread:other", title: "Other" });
      yield* seed({ id: "thread:idle", title: "L8-dev", spawnedBy: lead, group: "L8" });
      yield* seed({
        id: "thread:done",
        title: "L8-old",
        projectId: otherProjectId,
        spawnedBy: lead,
        settled: true,
      });
      yield* seed({ id: "thread:foreign", title: "Foreign", spawnedBy: other });
      yield* seed({ id: "thread:loner", title: "Loner" });

      const foreign = yield* refused(lead, "session_release", { name: "Foreign" });
      expect(foreign).toContain("not-spawner");
      expect(foreign).toContain("spawned by Other (thread:other)");
      expect(yield* refused(lead, "session_release", { name: "Loner" })).toContain(
        "has no spawner",
      );
      expect((yield* shellOf("thread:foreign")).spawnedByThreadId).toBe(other);

      expect(yield* ok(lead, "session_release", { name: "L8-dev" })).toEqual({
        threadId: "thread:idle",
        name: "L8-dev",
      });
      expect(yield* shellOf("thread:idle")).toMatchObject({
        spawnedByThreadId: null,
        group: { id: "L8", name: "L8" },
        settledOverride: null,
      });
      // By threadId in another project, on a settled session, which stays settled.
      expect(yield* ok(lead, "session_release", { name: "thread:done" })).toMatchObject({
        name: "L8-old",
      });
      expect(yield* shellOf("thread:done")).toMatchObject({
        spawnedByThreadId: null,
        settledOverride: "settled",
      });
      expect(yield* refused(lead, "session_release", { name: "L8-dev" })).toContain(
        "has no spawner",
      );

      // A plain thread.settle, as the sidebar sends it, no longer reaches it.
      yield* dispatch((commandId) => ({ type: "thread.settle", commandId, threadId: lead }));
      expect((yield* shellOf(lead)).settledOverride).toBe("settled");
      expect((yield* shellOf("thread:idle")).settledOverride).toBeNull();
    }).pipe(Effect.provide(makeHarness([]))),
);

const selfRow = (caller: ThreadId) =>
  ok(caller, "session_list", {}).pipe(
    Effect.map((listed) =>
      (listed.sessions as ReadonlyArray<Record<string, any>>).find((row) => row.self),
    ),
  );

it.effect(
  "turns the caller's idle handoff on with defaults, changes it, shows it, and turns it off",
  () =>
    Effect.gen(function* () {
      yield* seedOrchestrator;
      expect((yield* selfRow(orchestratorId))?.idleHandoff).toBeNull();

      expect(yield* ok(orchestratorId, "session_idle_handoff", {})).toEqual({
        threadId: orchestratorId,
        name: "Orchestrator",
        idleHandoff: { afterMinutes: 50, minTokens: 200_000 },
      });
      yield* ok(orchestratorId, "session_idle_handoff", { afterMinutes: 30 });
      expect((yield* selfRow(orchestratorId))?.idleHandoff).toEqual({
        afterMinutes: 30,
        minTokens: 200_000,
      });
      // Changing one field keeps the other as set, not as the default.
      expect(
        (yield* ok(orchestratorId, "session_idle_handoff", { minTokens: 100_000 })).idleHandoff,
      ).toEqual({ afterMinutes: 30, minTokens: 100_000 });

      expect(
        (yield* ok(orchestratorId, "session_idle_handoff", { enabled: false, afterMinutes: 10 }))
          .idleHandoff,
      ).toBeNull();
      expect((yield* selfRow(orchestratorId))?.idleHandoff).toBeNull();
      // The schema refuses a zero window before the tool runs.
      const invalid = yield* Effect.flip(
        callTool(orchestratorId, "session_idle_handoff", { afterMinutes: 0 }),
      );
      expect(String(invalid)).toContain("afterMinutes");

      // A broken settings table costs the setting, never the roster.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE fork_session_idle_handoff`;
      expect((yield* selfRow(orchestratorId))?.idleHandoff).toBeNull();
    }).pipe(Effect.provide(makeHarness([]))),
);

it.effect(
  "gives a spawned session its own idle handoff, and moves the caller's to a handoff successor",
  () =>
    Effect.gen(function* () {
      yield* seedOrchestrator;
      const worker = yield* ok(orchestratorId, "session_spawn", {
        name: "L11-dev",
        group: "L11",
        message: "Go.",
        idleHandoff: { minTokens: 120_000 },
      });
      expect(worker.idleHandoff).toEqual({ afterMinutes: 50, minTokens: 120_000 });
      const plain = yield* ok(orchestratorId, "session_spawn", {
        name: "L11-review",
        group: "L11",
        message: "Go.",
      });
      expect(plain.idleHandoff).toBeNull();

      yield* ok(orchestratorId, "session_idle_handoff", { afterMinutes: 40 });
      const successor = yield* ok(orchestratorId, "session_spawn", {
        name: "Orchestrator-2",
        group: "orchestrator",
        message: "Take over.",
        handoff: true,
      });
      expect(successor.idleHandoff).toEqual({ afterMinutes: 40, minTokens: 200_000 });
      // The replaced orchestrator is done; reminding it would start a second handoff.
      expect((yield* selfRow(orchestratorId))?.idleHandoff).toBeNull();
      expect((yield* selfRow(ThreadId.make(successor.threadId)))?.idleHandoff).toEqual({
        afterMinutes: 40,
        minTokens: 200_000,
      });

      // A handoff that names one field changes only that one.
      const third = yield* ok(ThreadId.make(successor.threadId), "session_spawn", {
        name: "Orchestrator-3",
        group: "orchestrator",
        message: "Take over.",
        handoff: true,
        idleHandoff: { minTokens: 150_000 },
      });
      expect(third.idleHandoff).toEqual({ afterMinutes: 40, minTokens: 150_000 });
    }).pipe(Effect.provide(makeHarness([]))),
);
