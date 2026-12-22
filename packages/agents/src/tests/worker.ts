import { McpAgent } from "../mcp/index.ts";
import {
  getAgentByName,
  routeAgentRequest,
  routeSubAgentRequest
} from "../index.ts";

// Capability test fixtures (harness Durable Objects); see
// tests/capabilities/AGENTS.md for the capability testing pattern.
// react-tests/setup.ts also boots this worker under wrangler's unstable_dev,
// outside the vitest pool, so nothing it imports may import cloudflare:test:
// a test driver that needs it goes in ./shared/, not ./capabilities/.
export { CapabilityHarnessObject } from "./capabilities/harness.ts";
import type { CapabilityHarnessObject } from "./capabilities/harness.ts";
export {
  AlarmStartFailureObject,
  ConcurrentStartObject,
  EvictableStartObject,
  FetchErrorObject,
  PlainLifecycleObject,
  RetryableStartObject,
  StatefulPlainObject
} from "./capabilities/lifecycle.ts";
import type {
  AlarmStartFailureObject,
  ConcurrentStartObject,
  EvictableStartObject,
  FetchErrorObject,
  PlainLifecycleObject,
  RetryableStartObject,
  StatefulPlainObject
} from "./capabilities/lifecycle.ts";
export { EventLogObject } from "./capabilities/event-log.ts";
import type { EventLogObject } from "./capabilities/event-log.ts";
export {
  ScheduledLifecycleObject,
  SchedulerHarnessObject,
  SchedulerStartupWarnObject
} from "./capabilities/scheduler.ts";
import type {
  ScheduledLifecycleObject,
  SchedulerHarnessObject,
  SchedulerStartupWarnObject
} from "./capabilities/scheduler.ts";
export { QueueHarnessObject } from "./capabilities/queue.ts";
import type { QueueHarnessObject } from "./capabilities/queue.ts";
export {
  TaskHarnessObject,
  TaskSchedulerCoexistObject
} from "./capabilities/tasks.ts";
export {
  CutoverHarnessObject,
  StreamHarnessObject,
  TaskStreamComposeObject
} from "./capabilities/streams.ts";
export { StreamBenchObject } from "./capabilities/streams-bench.ts";
export { ChatTurnHostObject } from "./capabilities/chat-turn.ts";
export { ThinkChannelsObject } from "./capabilities/think-channels.ts";
import type { ThinkChannelsObject } from "./capabilities/think-channels.ts";
export {
  ChannelsDeliveryObject,
  ChannelsHarnessObject
} from "./capabilities/channels.ts";
import type {
  ChannelsDeliveryObject,
  ChannelsHarnessObject
} from "./capabilities/channels.ts";
export { SqliteStrategiesBench } from "./capabilities/sqlite-strategies-bench.ts";
export {
  SessionBenchObject,
  SessionHarnessObject,
  SessionSearchHarnessObject
} from "./capabilities/sessions.ts";
import type {
  CutoverHarnessObject,
  StreamHarnessObject,
  TaskStreamComposeObject
} from "./capabilities/streams.ts";
import type { StreamBenchObject } from "./capabilities/streams-bench.ts";
import type { ChatTurnHostObject } from "./capabilities/chat-turn.ts";
import type { SqliteStrategiesBench } from "./capabilities/sqlite-strategies-bench.ts";
import type {
  SessionBenchObject,
  SessionHarnessObject,
  SessionSearchHarnessObject
} from "./capabilities/sessions.ts";
import type {
  TaskHarnessObject,
  TaskSchedulerCoexistObject
} from "./capabilities/tasks.ts";
export { PlainMcpClientObject } from "./capabilities/mcp-client.ts";
import type { PlainMcpClientObject } from "./capabilities/mcp-client.ts";
export {
  BrowserHarnessObject,
  InternalHostsDocsSite,
  InternalHostsNoMethodObject,
  InternalHostsPlainObject
} from "./capabilities/browser.ts";
import type {
  BrowserHarnessObject,
  InternalHostsNoMethodObject,
  InternalHostsPlainObject
} from "./capabilities/browser.ts";
export { TestBrowserAgent } from "./agents/browser.ts";
// The browser tool's codemode runtime runs as a facet of the host agent.
export { CodemodeRuntime } from "@cloudflare/codemode";
// Carries the browser's internal-hostname requests back to the agent.
export { InternalHostRouter } from "../browser/internal-hosts";
import type { TestBrowserAgent } from "./agents/browser.ts";

// Re-export all test agents so existing imports (e.g. `import { type Env } from "./worker"`)
// and wrangler bindings continue to work.
export {
  TestCodemodeMcpAgent,
  TestMcpAgent,
  TestMcpJurisdiction,
  TestAddMcpServerAgent,
  TestRpcMcpClientAgent,
  TestHttpMcpDedupAgent,
  TestEmailAgent,
  TestCaseSensitiveAgent,
  TestUserNotificationAgent,
  TestStateAgent,
  TestFetchErrorAgent,
  TestStateAgentNoInitial,
  TestSlowConnectAgent,
  TestResetAgent,
  TestThrowingStateAgent,
  TestPersistedStateAgent,
  TestBothHooksAgent,
  TestNoIdentityAgent,
  TestAlarmInitAgent,
  TestDestroyScheduleAgent,
  TestOnStartScheduleWarnAgent,
  TestOnStartScheduleNoWarnAgent,
  TestOnStartScheduleExplicitFalseAgent,
  TestScheduleAgent,
  TestTaskAgent,
  TestWorkflowAgent,
  TestWorkflowOnStartSubAgent,
  TestWorkflowSubAgent,
  TestAgentToolReplayAgent,
  TestAgentToolStubChild,
  TestOAuthAgent,
  TestCustomOAuthAgent,
  McpIntegrationAgent,
  TestReadonlyAgent,
  TestProtocolMessagesAgent,
  TestCallableAgent,
  TestParentAgent,
  TestChildAgent,
  TestChatSdkStateHostAgent,
  TestQueueAgent,
  TestRaceAgent,
  TestRetryAgent,
  TestRetryDefaultsAgent,
  TestKeepAliveAgent,
  TestMigrationAgent,
  TestSessionAgent,
  TestWaitConnectionsAgent,
  TestNativeRpcAgent,
  RoutingOwnerAgent,
  RoutedChatAgent,
  TestSubAgentParent,
  FacetWakeRoot,
  FacetWakeMiddle,
  FacetWakeLeaf,
  CustomBoundSubAgentParent,
  CounterSubAgent,
  UnemptiableSubAgent,
  OuterSubAgent,
  InnerSubAgent,
  DenyingSubAgent,
  LeafSubAgent,
  CallbackSubAgent,
  BroadcastSubAgent,
  EventLogSubAgent,
  EventLogFacetParent,
  SlowReplySubAgent,
  TestConnectionUriAgent,
  SpikeSubParent,
  SpikeSubChild,
  HookingSubAgentParent,
  Sub,
  SUB,
  Sub_,
  ReservedClassParent,
  TestUnboundParentAgent,
  TestMinifiedNameParentAgent,
  BodyProbeSubAgent,
  BodyProbeRootAgent
} from "./agents";
export { ChatSdkStateAgent } from "./agents";
export { TestRunFiberAgent } from "./agents/run-fiber";
import type { TestRunFiberAgent } from "./agents/run-fiber";

export type { TestState } from "./agents";

// Re-export test workflows for wrangler
export {
  TestProcessingWorkflow,
  SimpleTestWorkflow,
  ThrowInRunWorkflow,
  AgentResetWorkflow,
  AgentResetBetweenStepsWorkflow,
  HookThrowsWorkflow,
  ReportErrorThenThrowWorkflow,
  ReportErrorOnlyWorkflow,
  ThrowNonErrorWorkflow,
  FacetOriginWorkflow,
  FacetApprovalWorkflow,
  FacetEventStateWorkflow
} from "./test-workflow";

// ── Env type ─────────────────────────────────────────────────────────
// Uses import-type to reference agent classes without creating runtime
// circular dependencies.

import type {
  TestCodemodeMcpAgent,
  TestRpcMcpClientAgent,
  TestEmailAgent,
  TestCaseSensitiveAgent,
  TestUserNotificationAgent,
  TestOAuthAgent,
  TestCustomOAuthAgent,
  McpIntegrationAgent,
  TestMcpJurisdiction,
  TestAlarmInitAgent,
  TestDestroyScheduleAgent,
  TestOnStartScheduleWarnAgent,
  TestOnStartScheduleNoWarnAgent,
  TestOnStartScheduleExplicitFalseAgent,
  TestReadonlyAgent,
  TestProtocolMessagesAgent,
  TestScheduleAgent,
  TestTaskAgent,
  TestWorkflowAgent,
  TestAgentToolReplayAgent,
  TestAddMcpServerAgent,
  TestHttpMcpDedupAgent,
  TestStateAgent,
  TestFetchErrorAgent,
  TestStateAgentNoInitial,
  TestSlowConnectAgent,
  TestResetAgent,
  TestThrowingStateAgent,
  TestPersistedStateAgent,
  TestBothHooksAgent,
  TestNoIdentityAgent,
  TestCallableAgent,
  TestChildAgent,
  TestChatSdkStateHostAgent,
  TestQueueAgent,
  TestRetryAgent,
  TestRetryDefaultsAgent,
  TestKeepAliveAgent,
  TestMigrationAgent,
  TestSessionAgent,
  TestWaitConnectionsAgent,
  TestNativeRpcAgent,
  RoutingOwnerAgent,
  RoutedChatAgent,
  TestSubAgentParent,
  EventLogFacetParent,
  FacetWakeRoot,
  CustomBoundSubAgentParent,
  TestConnectionUriAgent,
  SpikeSubParent,
  HookingSubAgentParent,
  ReservedClassParent,
  TestUnboundParentAgent,
  TestMinifiedNameParentAgent,
  BodyProbeRootAgent
} from "./agents";

export type Env = {
  LOADER: WorkerLoader;
  SKILLS_BUCKET: R2Bucket;
  CapabilityHarnessObject: DurableObjectNamespace<CapabilityHarnessObject>;
  PlainLifecycleObject: DurableObjectNamespace<PlainLifecycleObject>;
  RetryableStartObject: DurableObjectNamespace<RetryableStartObject>;
  AlarmStartFailureObject: DurableObjectNamespace<AlarmStartFailureObject>;
  ConcurrentStartObject: DurableObjectNamespace<ConcurrentStartObject>;
  EvictableStartObject: DurableObjectNamespace<EvictableStartObject>;
  FetchErrorObject: DurableObjectNamespace<FetchErrorObject>;
  StatefulPlainObject: DurableObjectNamespace<StatefulPlainObject>;
  EventLogObject: DurableObjectNamespace<EventLogObject>;
  ScheduledLifecycleObject: DurableObjectNamespace<ScheduledLifecycleObject>;
  SchedulerHarnessObject: DurableObjectNamespace<SchedulerHarnessObject>;
  SchedulerStartupWarnObject: DurableObjectNamespace<SchedulerStartupWarnObject>;
  QueueHarnessObject: DurableObjectNamespace<QueueHarnessObject>;
  TaskHarnessObject: DurableObjectNamespace<TaskHarnessObject>;
  TaskSchedulerCoexistObject: DurableObjectNamespace<TaskSchedulerCoexistObject>;
  StreamHarnessObject: DurableObjectNamespace<StreamHarnessObject>;
  ChannelsHarnessObject: DurableObjectNamespace<ChannelsHarnessObject>;
  ChannelsDeliveryObject: DurableObjectNamespace<ChannelsDeliveryObject>;
  ThinkChannelsObject: DurableObjectNamespace<ThinkChannelsObject>;
  CutoverHarnessObject: DurableObjectNamespace<CutoverHarnessObject>;
  SqliteStrategiesBench: DurableObjectNamespace<SqliteStrategiesBench>;
  STREAMS_R2: R2Bucket;
  TaskStreamComposeObject: DurableObjectNamespace<TaskStreamComposeObject>;
  StreamBenchObject: DurableObjectNamespace<StreamBenchObject>;
  ChatTurnHostObject: DurableObjectNamespace<ChatTurnHostObject>;
  SessionHarnessObject: DurableObjectNamespace<SessionHarnessObject>;
  SessionSearchHarnessObject: DurableObjectNamespace<SessionSearchHarnessObject>;
  SessionBenchObject: DurableObjectNamespace<SessionBenchObject>;
  PlainMcpClientObject: DurableObjectNamespace<PlainMcpClientObject>;
  BrowserHarnessObject: DurableObjectNamespace<BrowserHarnessObject>;
  InternalHostsPlainObject: DurableObjectNamespace<InternalHostsPlainObject>;
  InternalHostsNoMethodObject: DurableObjectNamespace<InternalHostsNoMethodObject>;
  TestBrowserAgent: DurableObjectNamespace<TestBrowserAgent>;
  MCP_OBJECT: DurableObjectNamespace<McpAgent>;
  TestCodemodeMcpAgent: DurableObjectNamespace<TestCodemodeMcpAgent>;
  EmailAgent: DurableObjectNamespace<TestEmailAgent>;
  CaseSensitiveAgent: DurableObjectNamespace<TestCaseSensitiveAgent>;
  UserNotificationAgent: DurableObjectNamespace<TestUserNotificationAgent>;
  TestOAuthAgent: DurableObjectNamespace<TestOAuthAgent>;
  TestCustomOAuthAgent: DurableObjectNamespace<TestCustomOAuthAgent>;
  McpIntegrationAgent: DurableObjectNamespace<McpIntegrationAgent>;
  TEST_MCP_JURISDICTION: DurableObjectNamespace<TestMcpJurisdiction>;
  TestAlarmInitAgent: DurableObjectNamespace<TestAlarmInitAgent>;
  TestDestroyScheduleAgent: DurableObjectNamespace<TestDestroyScheduleAgent>;
  TestOnStartScheduleWarnAgent: DurableObjectNamespace<TestOnStartScheduleWarnAgent>;
  TestOnStartScheduleNoWarnAgent: DurableObjectNamespace<TestOnStartScheduleNoWarnAgent>;
  TestOnStartScheduleExplicitFalseAgent: DurableObjectNamespace<TestOnStartScheduleExplicitFalseAgent>;
  TestReadonlyAgent: DurableObjectNamespace<TestReadonlyAgent>;
  TestProtocolMessagesAgent: DurableObjectNamespace<TestProtocolMessagesAgent>;
  TestScheduleAgent: DurableObjectNamespace<TestScheduleAgent>;
  TestTaskAgent: DurableObjectNamespace<TestTaskAgent>;
  TestWorkflowAgent: DurableObjectNamespace<TestWorkflowAgent>;
  TestAgentToolReplayAgent: DurableObjectNamespace<TestAgentToolReplayAgent>;
  TestAddMcpServerAgent: DurableObjectNamespace<TestAddMcpServerAgent>;
  TestRpcMcpClientAgent: DurableObjectNamespace<TestRpcMcpClientAgent>;
  TestHttpMcpDedupAgent: DurableObjectNamespace<TestHttpMcpDedupAgent>;
  TestStateAgent: DurableObjectNamespace<TestStateAgent>;
  TestFetchErrorAgent: DurableObjectNamespace<TestFetchErrorAgent>;
  TestStateAgentNoInitial: DurableObjectNamespace<TestStateAgentNoInitial>;
  TestSlowConnectAgent: DurableObjectNamespace<TestSlowConnectAgent>;
  TestResetAgent: DurableObjectNamespace<TestResetAgent>;
  TestThrowingStateAgent: DurableObjectNamespace<TestThrowingStateAgent>;
  TestPersistedStateAgent: DurableObjectNamespace<TestPersistedStateAgent>;
  TestBothHooksAgent: DurableObjectNamespace<TestBothHooksAgent>;
  TestNoIdentityAgent: DurableObjectNamespace<TestNoIdentityAgent>;
  TestCallableAgent: DurableObjectNamespace<TestCallableAgent>;
  TestChildAgent: DurableObjectNamespace<TestChildAgent>;
  TestChatSdkStateHostAgent: DurableObjectNamespace<TestChatSdkStateHostAgent>;
  TestQueueAgent: DurableObjectNamespace<TestQueueAgent>;
  TestRetryAgent: DurableObjectNamespace<TestRetryAgent>;
  TestRetryDefaultsAgent: DurableObjectNamespace<TestRetryDefaultsAgent>;
  TestRunFiberAgent: DurableObjectNamespace<TestRunFiberAgent>;
  TestKeepAliveAgent: DurableObjectNamespace<TestKeepAliveAgent>;
  TestMigrationAgent: DurableObjectNamespace<TestMigrationAgent>;
  TestSessionAgent: DurableObjectNamespace<TestSessionAgent>;
  TestWaitConnectionsAgent: DurableObjectNamespace<TestWaitConnectionsAgent>;
  TestNativeRpcAgent: DurableObjectNamespace<TestNativeRpcAgent>;
  RoutingOwnerAgent: DurableObjectNamespace<RoutingOwnerAgent>;
  RoutedChatAgent: DurableObjectNamespace<RoutedChatAgent>;
  TestSubAgentParent: DurableObjectNamespace<TestSubAgentParent>;
  EventLogFacetParent: DurableObjectNamespace<EventLogFacetParent>;
  FacetWakeRoot: DurableObjectNamespace<FacetWakeRoot>;
  CUSTOM_BOUND_SUB_AGENT_PARENT: DurableObjectNamespace<CustomBoundSubAgentParent>;
  TestUnboundParentAgent: DurableObjectNamespace<TestUnboundParentAgent>;
  TestMinifiedNameParentAgent: DurableObjectNamespace<TestMinifiedNameParentAgent>;
  SpikeSubParent: DurableObjectNamespace<SpikeSubParent>;
  HookingSubAgentParent: DurableObjectNamespace<HookingSubAgentParent>;
  ReservedClassParent: DurableObjectNamespace<ReservedClassParent>;
  TestConnectionUriAgent: DurableObjectNamespace<TestConnectionUriAgent>;
  BodyProbeRootAgent: DurableObjectNamespace<BodyProbeRootAgent>;
  // SubAgent classes (CounterSubAgent, OuterSubAgent, InnerSubAgent) are
  // accessed via ctx.exports as facet classes — no standalone bindings needed.
  // Workflow bindings for integration testing
  TEST_WORKFLOW: Workflow;
  SIMPLE_WORKFLOW: Workflow;
  FACET_ORIGIN_WORKFLOW: Workflow;
  FACET_APPROVAL_WORKFLOW: Workflow;
  FACET_EVENT_STATE_WORKFLOW: Workflow;
  THROW_IN_RUN_WORKFLOW: Workflow;
  AGENT_RESET_WORKFLOW: Workflow;
  AGENT_RESET_BETWEEN_STEPS_WORKFLOW: Workflow;
  HOOK_THROWS_WORKFLOW: Workflow;
  REPORT_ERROR_THEN_THROW_WORKFLOW: Workflow;
  REPORT_ERROR_ONLY_WORKFLOW: Workflow;
  THROW_NON_ERROR_WORKFLOW: Workflow;
};

// ── Fetch handler ────────────────────────────────────────────────────

import {
  TestCodemodeMcpAgent as CodemodeMcpAgentImpl,
  TestMcpAgent as McpAgentImpl
} from "./agents";

/** The history `/get-messages` returns, for a chat socket at the site root. */
const SITE_ROOT_MESSAGES = [
  {
    id: "site-root-message",
    role: "user",
    parts: [{ type: "text", text: "hello from the site root" }]
  }
];

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    // set some props that should be passed init
    // @ts-expect-error - this is fine for now
    ctx.props = {
      testValue: "123"
    };

    if (url.pathname === "/sse" || url.pathname === "/sse/message") {
      return McpAgentImpl.serveSSE("/sse").fetch(request, env, ctx);
    }

    if (url.pathname === "/mcp") {
      return McpAgentImpl.serve("/mcp").fetch(request, env, ctx);
    }

    if (url.pathname === "/codemode-mcp") {
      return CodemodeMcpAgentImpl.serve("/codemode-mcp", {
        binding: "TestCodemodeMcpAgent"
      }).fetch(request, env, ctx);
    }

    if (url.pathname === "/auto" || url.pathname === "/auto/message") {
      return McpAgentImpl.serve("/auto", { transport: "auto" }).fetch(
        request,
        env,
        ctx
      );
    }

    if (url.pathname === "/500") {
      return new Response("Internal Server Error", { status: 500 });
    }

    if (url.pathname.startsWith("/api/agents/")) {
      return (
        (await routeAgentRequest(request, env, { prefix: "api/agents" })) ??
        new Response("Not found", { status: 404 })
      );
    }

    // Custom routing exercising `routeSubAgentRequest` directly —
    // URL shape: /custom-sub/{parent}/sub/{child-class-kebab}/{child-name}
    // The test worker parses the outer shape itself and delegates
    // to `routeSubAgentRequest` for the sub-agent hop.
    if (url.pathname.startsWith("/custom-sub/")) {
      const match = url.pathname.match(/^\/custom-sub\/([^/]+)(\/.*)$/);
      if (!match) return new Response("Bad custom-sub path", { status: 400 });
      const [, parentName, rest] = match;
      const parent = await getAgentByName(
        env.HookingSubAgentParent,
        parentName
      );
      return routeSubAgentRequest(request, parent, { fromPath: rest });
    }

    // Workflow facet routing exercising `routeSubAgentRequest` directly.
    // URL shape: /wf-sub/{parent}/sub/{child-class-kebab}/{child-name}[/...]
    // Proves the documented HTTP escape hatch reaches a workflow facet.
    if (url.pathname.startsWith("/wf-sub/")) {
      const match = url.pathname.match(/^\/wf-sub\/([^/]+)(\/.*)$/);
      if (!match) return new Response("Bad wf-sub path", { status: 400 });
      const [, parentName, rest] = match;
      const parent = await getAgentByName(env.TestWorkflowAgent, parentName);
      return routeSubAgentRequest(request, parent, { fromPath: rest });
    }

    // Spike: sub-agent routing through parent DO.
    // URL shape: /spike-sub/{parent}/sub/{child-class}/{child-name}[/...]
    // Forwards the request to the parent DO, which in turn forwards
    // into the facet. Purpose is to confirm WS upgrade + HTTP work
    // through the two-hop `fetch()` chain.
    if (url.pathname.startsWith("/spike-sub/")) {
      const match = url.pathname.match(/^\/spike-sub\/([^/]+)(\/.*)$/);
      if (!match) return new Response("Bad spike path", { status: 400 });
      const [, parentName, rest] = match;
      const parent = await getAgentByName(env.SpikeSubParent, parentName);
      const rewritten = new URL(request.url);
      rewritten.pathname = rest;
      return parent.fetch(new Request(rewritten, request));
    }

    // Custom basePath routing for testing - routes /custom-state/{name} to TestStateAgent
    if (url.pathname.startsWith("/custom-state/")) {
      const instanceName = url.pathname.replace("/custom-state/", "");
      const agent = await getAgentByName(env.TestStateAgent, instanceName);
      return agent.fetch(request);
    }

    // Custom basePath routing with simulated auth - routes /user to TestStateAgent with "auth-user" instance
    if (url.pathname === "/user" || url.pathname.startsWith("/user?")) {
      // Simulate server-side auth that determines the instance name
      const simulatedUserId = "auth-user";
      const agent = await getAgentByName(env.TestStateAgent, simulatedUserId);
      return agent.fetch(request);
    }

    // The site root, for clients whose basePath is "/". A WebSocket goes to
    // the "site-root" TestStateAgent; any other request gets its path back.
    if (url.pathname === "/") {
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        const agent = await getAgentByName(env.TestStateAgent, "site-root");
        return agent.fetch(request);
      }
      return Response.json(
        { pathname: url.pathname },
        { headers: { "Access-Control-Allow-Origin": "*" } }
      );
    }

    // The chat history for a socket at the site root: useAgentChat's default
    // loader adds /get-messages to the socket's path.
    if (url.pathname === "/get-messages") {
      return Response.json(SITE_ROOT_MESSAGES, {
        headers: { "Access-Control-Allow-Origin": "*" }
      });
    }

    return (
      (await routeAgentRequest(request, env, { cors: true })) ||
      new Response("Not found", { status: 404 })
    );
  },

  async email(
    _message: ForwardableEmailMessage,
    _env: Env,
    _ctx: ExecutionContext
  ) {
    // Bring this in when we write tests for the complete email handler flow
  }
};
