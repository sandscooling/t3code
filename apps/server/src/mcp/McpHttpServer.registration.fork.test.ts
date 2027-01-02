// oxlint-disable t3code/no-mock-soup-in-tests -- fork suite written before the mock ban; porting it to Story is a separate change.
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerConfig from "../config.ts";
import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient"; // Fork: held-queue reads

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SessionIdleHandoff from "../orchestration-v2/SessionIdleHandoff.fork.ts"; // Fork: idle handoff
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { AssetSigner } from "../assets/AssetSigner.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import { CaptainClaims } from "../peer/CaptainClaims.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { IssueService } from "../issue/IssueService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { MilestoneHub } from "../milestones/MilestoneHub.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { HomeWidgetService } from "../homeWidgets.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { WorkspaceFolders } from "../workspace/WorkspaceFolders.ts";
import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";

const layerStubServices = Layer.mergeAll(
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  // The auth middleware reads the thread's forge; unknown keeps every tool listed.
  Layer.mock(ProjectionStore.ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  ServerSettings.layerTest({}),
  Layer.mock(GitManager.GitManager)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(CaptainClaims)({}),
  Layer.mock(LaunchNotices.LaunchNotices)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(FeedbackStore)({}),
  Layer.mock(AnalyticsService)({}),
  Layer.mock(MilestoneHub)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(HomeWidgetService)({}),
  // Fork: the session_* tools' service reads held queues and keeps idle
  // handoff settings.
  Layer.succeed(SqlClient.SqlClient, {} as never),
  Layer.mock(SessionIdleHandoff.SessionIdleHandoffService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(ThreadImportService)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(McpSignIn)({}),
  ThreadViewers.layer,
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
  McpProviderSessions.layer,
);

const ToolsListPayload = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          inputSchema: Schema.Struct({ type: Schema.optional(Schema.String) }),
          annotations: Schema.optional(
            Schema.Struct({
              readOnlyHint: Schema.optional(Schema.Boolean),
              destructiveHint: Schema.optional(Schema.Boolean),
              openWorldHint: Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      ),
    }),
  }),
);
const decodeToolsListPayload = Schema.decodeUnknownEffect(ToolsListPayload);

// Fork: upstream deleted its production-layer listing test. This keeps the one check that the
// session_* toolkit is still registered in McpHttpServer.ts, which a merge can drop silently.
it.effect("production mcp layer lists the session tools beside upstream's over http", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const layerServerEnvironment = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed("environment-scratch" as never),
      });
      // The routes and the test share one registry, so the credential it issues authenticates.
      const sessions = Context.get(
        yield* Layer.build(McpSessionRegistry.layer.pipe(Layer.provide(layerServerEnvironment))),
        McpSessionRegistry.McpSessionRegistry,
      );
      const layerRoutes = McpHttpServer.layer.pipe(
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, sessions)),
      );
      yield* HttpRouter.serve(layerRoutes, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(layerServerEnvironment),
        Layer.provide(PreviewAutomationBroker.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(layerStubServices),
        Layer.build,
      );

      const credential = yield* sessions.issue({
        threadId: ThreadId.make("thread-scratch"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      });

      const httpClient = yield* HttpClient.HttpClient;
      const auth = credential.config.authorizationHeader;
      const initResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: auth,
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"scratch","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initResponse.status).toBe(200);
      const sessionId = initResponse.headers["mcp-session-id"];

      const listResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: auth,
          "mcp-protocol-version": "2025-06-18",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
          "application/json",
        ),
      });
      const bodyText = yield* listResponse.text;
      const payload = yield* decodeToolsListPayload(bodyText.match(/\{.*\}/s)![0]);
      const tools = payload.result.tools;
      const toolNames = tools.map((tool) => tool.name);
      expect(toolNames).toContain("t3_worktree_status");
      expect(toolNames).toContain("delegate_task");
      expect(toolNames).toEqual(
        expect.arrayContaining([
          "session_idle_handoff",
          "session_list",
          "session_models",
          "session_projects",
          "session_release",
          "session_rename",
          "session_settle",
          "session_spawn",
          "session_wake",
        ]),
      );

      // MCP requires every tool input schema to be a top-level object schema.
      // A non-object schema (e.g. the anyOf produced by an empty
      // Schema.Struct({})) makes clients reject the entire server.
      for (const tool of tools) {
        expect(tool.inputSchema.type, `inputSchema.type of ${tool.name}`).toBe("object");
      }
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-mcp-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(AssetSigner)({}),
      ),
    ),
  ),
);
