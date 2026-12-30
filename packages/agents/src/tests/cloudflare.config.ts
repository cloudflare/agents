import { bindings, defineConfig, exports } from "cf/config";

const name = "agents-tests";

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: [
      "nodejs_compat",
      // adding these flags since the vitest runner needs them
      "enable_nodejs_tty_module",
      "enable_nodejs_fs_module",
      "enable_nodejs_http_modules",
      "enable_nodejs_perf_hooks_module",
      "enable_nodejs_v8_module",
      "enable_nodejs_process_v2"
    ],
    entrypoint: "worker.ts",
    env: {
      CapabilityHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "CapabilityHarnessObject"
      }),
      PlainLifecycleObject: bindings.durableObject({
        worker: name,
        exportName: "PlainLifecycleObject"
      }),
      StatefulPlainObject: bindings.durableObject({
        worker: name,
        exportName: "StatefulPlainObject"
      }),
      EventLogObject: bindings.durableObject({
        worker: name,
        exportName: "EventLogObject"
      }),
      RetryableStartObject: bindings.durableObject({
        worker: name,
        exportName: "RetryableStartObject"
      }),
      AlarmStartFailureObject: bindings.durableObject({
        worker: name,
        exportName: "AlarmStartFailureObject"
      }),
      ConcurrentStartObject: bindings.durableObject({
        worker: name,
        exportName: "ConcurrentStartObject"
      }),
      EvictableStartObject: bindings.durableObject({
        worker: name,
        exportName: "EvictableStartObject"
      }),
      FetchErrorObject: bindings.durableObject({
        worker: name,
        exportName: "FetchErrorObject"
      }),
      TestFetchErrorAgent: bindings.durableObject({
        worker: name,
        exportName: "TestFetchErrorAgent"
      }),
      ScheduledLifecycleObject: bindings.durableObject({
        worker: name,
        exportName: "ScheduledLifecycleObject"
      }),
      SchedulerHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "SchedulerHarnessObject"
      }),
      SchedulerStartupWarnObject: bindings.durableObject({
        worker: name,
        exportName: "SchedulerStartupWarnObject"
      }),
      QueueHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "QueueHarnessObject"
      }),
      BrowserHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "BrowserHarnessObject"
      }),
      InternalHostsPlainObject: bindings.durableObject({
        worker: name,
        exportName: "InternalHostsPlainObject"
      }),
      InternalHostsNoMethodObject: bindings.durableObject({
        worker: name,
        exportName: "InternalHostsNoMethodObject"
      }),
      TestBrowserAgent: bindings.durableObject({
        worker: name,
        exportName: "TestBrowserAgent"
      }),
      TaskHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "TaskHarnessObject"
      }),
      TaskSchedulerCoexistObject: bindings.durableObject({
        worker: name,
        exportName: "TaskSchedulerCoexistObject"
      }),
      StreamHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "StreamHarnessObject"
      }),
      ChannelsHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "ChannelsHarnessObject"
      }),
      ChannelsDeliveryObject: bindings.durableObject({
        worker: name,
        exportName: "ChannelsDeliveryObject"
      }),
      ThinkChannelsObject: bindings.durableObject({
        worker: name,
        exportName: "ThinkChannelsObject"
      }),
      CutoverHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "CutoverHarnessObject"
      }),
      SqliteStrategiesBench: bindings.durableObject({
        worker: name,
        exportName: "SqliteStrategiesBench"
      }),
      TaskStreamComposeObject: bindings.durableObject({
        worker: name,
        exportName: "TaskStreamComposeObject"
      }),
      ChatTurnHostObject: bindings.durableObject({
        worker: name,
        exportName: "ChatTurnHostObject"
      }),
      StreamBenchObject: bindings.durableObject({
        worker: name,
        exportName: "StreamBenchObject"
      }),
      SessionHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "SessionHarnessObject"
      }),
      SessionSearchHarnessObject: bindings.durableObject({
        worker: name,
        exportName: "SessionSearchHarnessObject"
      }),
      SessionBenchObject: bindings.durableObject({
        worker: name,
        exportName: "SessionBenchObject"
      }),
      PlainMcpClientObject: bindings.durableObject({
        worker: name,
        exportName: "PlainMcpClientObject"
      }),
      MCP_OBJECT: bindings.durableObject({
        worker: name,
        exportName: "TestMcpAgent"
      }),
      TestCodemodeMcpAgent: bindings.durableObject({
        worker: name,
        exportName: "TestCodemodeMcpAgent"
      }),
      EmailAgent: bindings.durableObject({
        worker: name,
        exportName: "TestEmailAgent"
      }),
      CaseSensitiveAgent: bindings.durableObject({
        worker: name,
        exportName: "TestCaseSensitiveAgent"
      }),
      UserNotificationAgent: bindings.durableObject({
        worker: name,
        exportName: "TestUserNotificationAgent"
      }),
      TAG_AGENT: bindings.durableObject({
        worker: name,
        exportName: "TestRaceAgent"
      }),
      TestOAuthAgent: bindings.durableObject({
        worker: name,
        exportName: "TestOAuthAgent"
      }),
      McpIntegrationAgent: bindings.durableObject({
        worker: name,
        exportName: "McpIntegrationAgent"
      }),
      TestCustomOAuthAgent: bindings.durableObject({
        worker: name,
        exportName: "TestCustomOAuthAgent"
      }),
      TEST_MCP_JURISDICTION: bindings.durableObject({
        worker: name,
        exportName: "TestMcpJurisdiction"
      }),
      TestAlarmInitAgent: bindings.durableObject({
        worker: name,
        exportName: "TestAlarmInitAgent"
      }),
      TestDestroyScheduleAgent: bindings.durableObject({
        worker: name,
        exportName: "TestDestroyScheduleAgent"
      }),
      TestReadonlyAgent: bindings.durableObject({
        worker: name,
        exportName: "TestReadonlyAgent"
      }),
      TestProtocolMessagesAgent: bindings.durableObject({
        worker: name,
        exportName: "TestProtocolMessagesAgent"
      }),
      TestScheduleAgent: bindings.durableObject({
        worker: name,
        exportName: "TestScheduleAgent"
      }),
      TestTaskAgent: bindings.durableObject({
        worker: name,
        exportName: "TestTaskAgent"
      }),
      TestOnStartScheduleWarnAgent: bindings.durableObject({
        worker: name,
        exportName: "TestOnStartScheduleWarnAgent"
      }),
      TestOnStartScheduleNoWarnAgent: bindings.durableObject({
        worker: name,
        exportName: "TestOnStartScheduleNoWarnAgent"
      }),
      TestOnStartScheduleExplicitFalseAgent: bindings.durableObject({
        worker: name,
        exportName: "TestOnStartScheduleExplicitFalseAgent"
      }),
      TestWorkflowAgent: bindings.durableObject({
        worker: name,
        exportName: "TestWorkflowAgent"
      }),
      TestAgentToolReplayAgent: bindings.durableObject({
        worker: name,
        exportName: "TestAgentToolReplayAgent"
      }),
      // Facet-only agent-tool child fixture. Drives deterministic live-vs-replay
      // dedupe.
      TestAgentToolStubChild: bindings.durableObject({
        worker: name,
        exportName: "TestAgentToolStubChild"
      }),
      TestAddMcpServerAgent: bindings.durableObject({
        worker: name,
        exportName: "TestAddMcpServerAgent"
      }),
      TestRpcMcpClientAgent: bindings.durableObject({
        worker: name,
        exportName: "TestRpcMcpClientAgent"
      }),
      TestHttpMcpDedupAgent: bindings.durableObject({
        worker: name,
        exportName: "TestHttpMcpDedupAgent"
      }),
      TestStateAgent: bindings.durableObject({
        worker: name,
        exportName: "TestStateAgent"
      }),
      TestStateAgentNoInitial: bindings.durableObject({
        worker: name,
        exportName: "TestStateAgentNoInitial"
      }),
      TestSlowConnectAgent: bindings.durableObject({
        worker: name,
        exportName: "TestSlowConnectAgent"
      }),
      TestResetAgent: bindings.durableObject({
        worker: name,
        exportName: "TestResetAgent"
      }),
      TestThrowingStateAgent: bindings.durableObject({
        worker: name,
        exportName: "TestThrowingStateAgent"
      }),
      TestPersistedStateAgent: bindings.durableObject({
        worker: name,
        exportName: "TestPersistedStateAgent"
      }),
      TestBothHooksAgent: bindings.durableObject({
        worker: name,
        exportName: "TestBothHooksAgent"
      }),
      TestNoIdentityAgent: bindings.durableObject({
        worker: name,
        exportName: "TestNoIdentityAgent"
      }),
      TestCallableAgent: bindings.durableObject({
        worker: name,
        exportName: "TestCallableAgent"
      }),
      TestChildAgent: bindings.durableObject({
        worker: name,
        exportName: "TestChildAgent"
      }),
      TestQueueAgent: bindings.durableObject({
        worker: name,
        exportName: "TestQueueAgent"
      }),
      TestChatSdkStateHostAgent: bindings.durableObject({
        worker: name,
        exportName: "TestChatSdkStateHostAgent"
      }),
      // The Vitest pool needs facet-only classes bound so that ctx.exports can
      // hand them out. A production Worker only needs to export them.
      ChatSdkStateAgent: bindings.durableObject({
        worker: name,
        exportName: "ChatSdkStateAgent"
      }),
      TestRetryAgent: bindings.durableObject({
        worker: name,
        exportName: "TestRetryAgent"
      }),
      TestRetryDefaultsAgent: bindings.durableObject({
        worker: name,
        exportName: "TestRetryDefaultsAgent"
      }),
      TestRunFiberAgent: bindings.durableObject({
        worker: name,
        exportName: "TestRunFiberAgent"
      }),
      TestKeepAliveAgent: bindings.durableObject({
        worker: name,
        exportName: "TestKeepAliveAgent"
      }),
      TestSessionAgent: bindings.durableObject({
        worker: name,
        exportName: "TestSessionAgent"
      }),
      TestWaitConnectionsAgent: bindings.durableObject({
        worker: name,
        exportName: "TestWaitConnectionsAgent"
      }),
      TestNativeRpcAgent: bindings.durableObject({
        worker: name,
        exportName: "TestNativeRpcAgent"
      }),
      RoutingOwnerAgent: bindings.durableObject({
        worker: name,
        exportName: "RoutingOwnerAgent"
      }),
      RoutedChatAgent: bindings.durableObject({
        worker: name,
        exportName: "RoutedChatAgent"
      }),
      TestSubAgentParent: bindings.durableObject({
        worker: name,
        exportName: "TestSubAgentParent"
      }),
      FacetWakeRoot: bindings.durableObject({
        worker: name,
        exportName: "FacetWakeRoot"
      }),
      FacetWakeMiddle: bindings.durableObject({
        worker: name,
        exportName: "FacetWakeMiddle"
      }),
      FacetWakeLeaf: bindings.durableObject({
        worker: name,
        exportName: "FacetWakeLeaf"
      }),
      LongRunRoot: bindings.durableObject({
        worker: name,
        exportName: "LongRunRoot"
      }),
      CUSTOM_BOUND_SUB_AGENT_PARENT: bindings.durableObject({
        worker: name,
        exportName: "CustomBoundSubAgentParent"
      }),
      // Facet-only sub-agent fixtures, the browser tool's codemode runtime first.
      CodemodeRuntime: bindings.durableObject({
        worker: name,
        exportName: "CodemodeRuntime"
      }),
      CounterSubAgent: bindings.durableObject({
        worker: name,
        exportName: "CounterSubAgent"
      }),
      OuterSubAgent: bindings.durableObject({
        worker: name,
        exportName: "OuterSubAgent"
      }),
      UnemptiableSubAgent: bindings.durableObject({
        worker: name,
        exportName: "UnemptiableSubAgent"
      }),
      DenyingSubAgent: bindings.durableObject({
        worker: name,
        exportName: "DenyingSubAgent"
      }),
      InnerSubAgent: bindings.durableObject({
        worker: name,
        exportName: "InnerSubAgent"
      }),
      LeafSubAgent: bindings.durableObject({
        worker: name,
        exportName: "LeafSubAgent"
      }),
      CallbackSubAgent: bindings.durableObject({
        worker: name,
        exportName: "CallbackSubAgent"
      }),
      BroadcastSubAgent: bindings.durableObject({
        worker: name,
        exportName: "BroadcastSubAgent"
      }),
      // An event log inside a facet (facet-only).
      EventLogSubAgent: bindings.durableObject({
        worker: name,
        exportName: "EventLogSubAgent"
      }),
      EventLogFacetParent: bindings.durableObject({
        worker: name,
        exportName: "EventLogFacetParent"
      }),
      // Request-body forwarding probes (issue #2015). The sub-agent is
      // facet-only; the root agent is the canonical control path.
      BodyProbeSubAgent: bindings.durableObject({
        worker: name,
        exportName: "BodyProbeSubAgent"
      }),
      BodyProbeRootAgent: bindings.durableObject({
        worker: name,
        exportName: "BodyProbeRootAgent"
      }),
      SlowReplySubAgent: bindings.durableObject({
        worker: name,
        exportName: "SlowReplySubAgent"
      }),
      TestMigrationAgent: bindings.durableObject({
        worker: name,
        exportName: "TestMigrationAgent"
      }),
      TestConnectionUriAgent: bindings.durableObject({
        worker: name,
        exportName: "TestConnectionUriAgent"
      }),
      SpikeSubParent: bindings.durableObject({
        worker: name,
        exportName: "SpikeSubParent"
      }),
      // Facet-only WebSocket sub-agent fixture.
      SpikeSubChild: bindings.durableObject({
        worker: name,
        exportName: "SpikeSubChild"
      }),
      HookingSubAgentParent: bindings.durableObject({
        worker: name,
        exportName: "HookingSubAgentParent"
      }),
      // Facet-only reserved-name guard fixtures.
      Sub: bindings.durableObject({
        worker: name,
        exportName: "Sub"
      }),
      SUB: bindings.durableObject({
        worker: name,
        exportName: "SUB"
      }),
      Sub_: bindings.durableObject({
        worker: name,
        exportName: "Sub_"
      }),
      ReservedClassParent: bindings.durableObject({
        worker: name,
        exportName: "ReservedClassParent"
      }),
      TestUnboundParentAgent: bindings.durableObject({
        worker: name,
        exportName: "TestUnboundParentAgent"
      }),
      TestMinifiedNameParentAgent: bindings.durableObject({
        worker: name,
        exportName: "TestMinifiedNameParentAgent"
      }),
      LOADER: bindings.workerLoader(),
      SKILLS_BUCKET: bindings.r2({ name: "skills-test" }),
      TEST_WORKFLOW: bindings.workflow({
        name: "test-processing-workflow",
        worker: name,
        exportName: "TestProcessingWorkflow"
      }),
      SIMPLE_WORKFLOW: bindings.workflow({
        name: "simple-test-workflow",
        worker: name,
        exportName: "SimpleTestWorkflow"
      }),
      FACET_ORIGIN_WORKFLOW: bindings.workflow({
        name: "facet-origin-workflow",
        worker: name,
        exportName: "FacetOriginWorkflow"
      }),
      FACET_APPROVAL_WORKFLOW: bindings.workflow({
        name: "facet-approval-workflow",
        worker: name,
        exportName: "FacetApprovalWorkflow"
      }),
      FACET_EVENT_STATE_WORKFLOW: bindings.workflow({
        name: "facet-event-state-workflow",
        worker: name,
        exportName: "FacetEventStateWorkflow"
      }),
      AGENT_RESET_WORKFLOW: bindings.workflow({
        name: "agent-reset-workflow",
        worker: name,
        exportName: "AgentResetWorkflow"
      }),
      HOOK_THROWS_WORKFLOW: bindings.workflow({
        name: "hook-throws-workflow",
        worker: name,
        exportName: "HookThrowsWorkflow"
      }),
      AGENT_RESET_BETWEEN_STEPS_WORKFLOW: bindings.workflow({
        name: "agent-reset-between-steps-workflow",
        worker: name,
        exportName: "AgentResetBetweenStepsWorkflow"
      }),
      THROW_IN_RUN_WORKFLOW: bindings.workflow({
        name: "throw-in-run-workflow",
        worker: name,
        exportName: "ThrowInRunWorkflow"
      }),
      REPORT_ERROR_THEN_THROW_WORKFLOW: bindings.workflow({
        name: "report-error-then-throw-workflow",
        worker: name,
        exportName: "ReportErrorThenThrowWorkflow"
      }),
      REPORT_ERROR_ONLY_WORKFLOW: bindings.workflow({
        name: "report-error-only-workflow",
        worker: name,
        exportName: "ReportErrorOnlyWorkflow"
      }),
      THROW_NON_ERROR_WORKFLOW: bindings.workflow({
        name: "throw-non-error-workflow",
        worker: name,
        exportName: "ThrowNonErrorWorkflow"
      })
    },
    exports: {
      CapabilityHarnessObject: exports.durableObject({ storage: "sqlite" }),
      PlainLifecycleObject: exports.durableObject({ storage: "sqlite" }),
      StatefulPlainObject: exports.durableObject({ storage: "sqlite" }),
      EventLogObject: exports.durableObject({ storage: "sqlite" }),
      EventLogFacetParent: exports.durableObject({ storage: "sqlite" }),
      RetryableStartObject: exports.durableObject({ storage: "sqlite" }),
      AlarmStartFailureObject: exports.durableObject({ storage: "sqlite" }),
      ConcurrentStartObject: exports.durableObject({ storage: "sqlite" }),
      EvictableStartObject: exports.durableObject({ storage: "sqlite" }),
      FetchErrorObject: exports.durableObject({ storage: "sqlite" }),
      TestFetchErrorAgent: exports.durableObject({ storage: "sqlite" }),
      ScheduledLifecycleObject: exports.durableObject({ storage: "sqlite" }),
      SchedulerHarnessObject: exports.durableObject({ storage: "sqlite" }),
      SchedulerStartupWarnObject: exports.durableObject({ storage: "sqlite" }),
      QueueHarnessObject: exports.durableObject({ storage: "sqlite" }),
      BrowserHarnessObject: exports.durableObject({ storage: "sqlite" }),
      InternalHostsPlainObject: exports.durableObject({ storage: "sqlite" }),
      InternalHostsNoMethodObject: exports.durableObject({ storage: "sqlite" }),
      TestBrowserAgent: exports.durableObject({ storage: "sqlite" }),
      TaskHarnessObject: exports.durableObject({ storage: "sqlite" }),
      TaskSchedulerCoexistObject: exports.durableObject({ storage: "sqlite" }),
      StreamHarnessObject: exports.durableObject({ storage: "sqlite" }),
      ChannelsHarnessObject: exports.durableObject({ storage: "sqlite" }),
      ChannelsDeliveryObject: exports.durableObject({ storage: "sqlite" }),
      ThinkChannelsObject: exports.durableObject({ storage: "sqlite" }),
      CutoverHarnessObject: exports.durableObject({ storage: "sqlite" }),
      SqliteStrategiesBench: exports.durableObject({ storage: "sqlite" }),
      TaskStreamComposeObject: exports.durableObject({ storage: "sqlite" }),
      ChatTurnHostObject: exports.durableObject({ storage: "sqlite" }),
      StreamBenchObject: exports.durableObject({ storage: "sqlite" }),
      SessionHarnessObject: exports.durableObject({ storage: "sqlite" }),
      SessionSearchHarnessObject: exports.durableObject({ storage: "sqlite" }),
      SessionBenchObject: exports.durableObject({ storage: "sqlite" }),
      PlainMcpClientObject: exports.durableObject({ storage: "sqlite" }),
      TestMcpAgent: exports.durableObject({ storage: "sqlite" }),
      TestCodemodeMcpAgent: exports.durableObject({ storage: "sqlite" }),
      TestEmailAgent: exports.durableObject({ storage: "sqlite" }),
      TestCaseSensitiveAgent: exports.durableObject({ storage: "sqlite" }),
      TestUserNotificationAgent: exports.durableObject({ storage: "sqlite" }),
      TestRaceAgent: exports.durableObject({ storage: "sqlite" }),
      TestOAuthAgent: exports.durableObject({ storage: "sqlite" }),
      McpIntegrationAgent: exports.durableObject({ storage: "sqlite" }),
      TestCustomOAuthAgent: exports.durableObject({ storage: "sqlite" }),
      TestMcpJurisdiction: exports.durableObject({ storage: "sqlite" }),
      TestAlarmInitAgent: exports.durableObject({ storage: "sqlite" }),
      TestDestroyScheduleAgent: exports.durableObject({ storage: "sqlite" }),
      TestReadonlyAgent: exports.durableObject({ storage: "sqlite" }),
      TestProtocolMessagesAgent: exports.durableObject({ storage: "sqlite" }),
      TestScheduleAgent: exports.durableObject({ storage: "sqlite" }),
      TestTaskAgent: exports.durableObject({ storage: "sqlite" }),
      TestOnStartScheduleWarnAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestOnStartScheduleNoWarnAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestOnStartScheduleExplicitFalseAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestWorkflowAgent: exports.durableObject({ storage: "sqlite" }),
      TestAgentToolReplayAgent: exports.durableObject({ storage: "sqlite" }),
      TestAddMcpServerAgent: exports.durableObject({ storage: "sqlite" }),
      TestRpcMcpClientAgent: exports.durableObject({ storage: "sqlite" }),
      TestHttpMcpDedupAgent: exports.durableObject({ storage: "sqlite" }),
      TestStateAgent: exports.durableObject({ storage: "sqlite" }),
      TestStateAgentNoInitial: exports.durableObject({ storage: "sqlite" }),
      TestSlowConnectAgent: exports.durableObject({ storage: "sqlite" }),
      TestResetAgent: exports.durableObject({ storage: "sqlite" }),
      TestThrowingStateAgent: exports.durableObject({ storage: "sqlite" }),
      TestPersistedStateAgent: exports.durableObject({ storage: "sqlite" }),
      TestBothHooksAgent: exports.durableObject({ storage: "sqlite" }),
      TestNoIdentityAgent: exports.durableObject({ storage: "sqlite" }),
      TestCallableAgent: exports.durableObject({ storage: "sqlite" }),
      TestChildAgent: exports.durableObject({ storage: "sqlite" }),
      TestQueueAgent: exports.durableObject({ storage: "sqlite" }),
      TestChatSdkStateHostAgent: exports.durableObject({ storage: "sqlite" }),
      TestRetryAgent: exports.durableObject({ storage: "sqlite" }),
      TestRetryDefaultsAgent: exports.durableObject({ storage: "sqlite" }),
      TestRunFiberAgent: exports.durableObject({ storage: "sqlite" }),
      TestKeepAliveAgent: exports.durableObject({ storage: "sqlite" }),
      TestSessionAgent: exports.durableObject({ storage: "sqlite" }),
      TestWaitConnectionsAgent: exports.durableObject({ storage: "sqlite" }),
      TestNativeRpcAgent: exports.durableObject({ storage: "sqlite" }),
      RoutingOwnerAgent: exports.durableObject({ storage: "sqlite" }),
      RoutedChatAgent: exports.durableObject({ storage: "sqlite" }),
      TestSubAgentParent: exports.durableObject({ storage: "sqlite" }),
      FacetWakeRoot: exports.durableObject({ storage: "sqlite" }),
      LongRunRoot: exports.durableObject({ storage: "sqlite" }),
      LongRunFacet: exports.durableObject({ storage: "sqlite" }),
      FacetWakeMiddle: exports.durableObject({ storage: "sqlite" }),
      FacetWakeLeaf: exports.durableObject({ storage: "sqlite" }),
      CustomBoundSubAgentParent: exports.durableObject({ storage: "sqlite" }),
      TestWorkflowSubAgent: exports.durableObject({ storage: "sqlite" }),
      TestWorkflowOnStartSubAgent: exports.durableObject({ storage: "sqlite" }),
      TestMigrationAgent: exports.durableObject({ storage: "sqlite" }),
      TestConnectionUriAgent: exports.durableObject({ storage: "sqlite" }),
      SpikeSubParent: exports.durableObject({ storage: "sqlite" }),
      HookingSubAgentParent: exports.durableObject({ storage: "sqlite" }),
      ReservedClassParent: exports.durableObject({ storage: "sqlite" }),
      TestUnboundParentAgent: exports.durableObject({ storage: "sqlite" }),
      TestMinifiedNameParentAgent: exports.durableObject({ storage: "sqlite" }),
      BodyProbeRootAgent: exports.durableObject({ storage: "sqlite" }),
      // Facet-only classes: each runs only inside another object. cf needs every
      // bound class declared here; the host object owns the store at runtime.
      TestAgentToolStubChild: exports.durableObject({ storage: "sqlite" }),
      ChatSdkStateAgent: exports.durableObject({ storage: "sqlite" }),
      CodemodeRuntime: exports.durableObject({ storage: "sqlite" }),
      CounterSubAgent: exports.durableObject({ storage: "sqlite" }),
      OuterSubAgent: exports.durableObject({ storage: "sqlite" }),
      UnemptiableSubAgent: exports.durableObject({ storage: "sqlite" }),
      DenyingSubAgent: exports.durableObject({ storage: "sqlite" }),
      InnerSubAgent: exports.durableObject({ storage: "sqlite" }),
      LeafSubAgent: exports.durableObject({ storage: "sqlite" }),
      CallbackSubAgent: exports.durableObject({ storage: "sqlite" }),
      BroadcastSubAgent: exports.durableObject({ storage: "sqlite" }),
      EventLogSubAgent: exports.durableObject({ storage: "sqlite" }),
      BodyProbeSubAgent: exports.durableObject({ storage: "sqlite" }),
      SlowReplySubAgent: exports.durableObject({ storage: "sqlite" }),
      SpikeSubChild: exports.durableObject({ storage: "sqlite" }),
      Sub: exports.durableObject({ storage: "sqlite" }),
      SUB: exports.durableObject({ storage: "sqlite" }),
      Sub_: exports.durableObject({ storage: "sqlite" }),
      TestProcessingWorkflow: exports.workflow({
        name: "test-processing-workflow"
      }),
      SimpleTestWorkflow: exports.workflow({ name: "simple-test-workflow" }),
      FacetOriginWorkflow: exports.workflow({ name: "facet-origin-workflow" }),
      FacetApprovalWorkflow: exports.workflow({
        name: "facet-approval-workflow"
      }),
      FacetEventStateWorkflow: exports.workflow({
        name: "facet-event-state-workflow"
      }),
      AgentResetWorkflow: exports.workflow({ name: "agent-reset-workflow" }),
      HookThrowsWorkflow: exports.workflow({ name: "hook-throws-workflow" }),
      AgentResetBetweenStepsWorkflow: exports.workflow({
        name: "agent-reset-between-steps-workflow"
      }),
      ThrowInRunWorkflow: exports.workflow({ name: "throw-in-run-workflow" }),
      ReportErrorThenThrowWorkflow: exports.workflow({
        name: "report-error-then-throw-workflow"
      }),
      ReportErrorOnlyWorkflow: exports.workflow({
        name: "report-error-only-workflow"
      }),
      ThrowNonErrorWorkflow: exports.workflow({
        name: "throw-non-error-workflow"
      })
    }
  }
});
