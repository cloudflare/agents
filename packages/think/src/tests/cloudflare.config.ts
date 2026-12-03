import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "think-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: [
      "nodejs_compat",
      "enable_nodejs_tty_module",
      "enable_nodejs_fs_module",
      "enable_nodejs_http_modules",
      "enable_nodejs_perf_hooks_module",
      "enable_nodejs_v8_module",
      "enable_nodejs_process_v2"
    ],
    entrypoint: "worker.ts",
    env: {
      ConnectionStateParent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ConnectionStateParent"
      }),
      ConnectionStateThink: bindings.durableObject({
        worker: "think-tests",
        exportName: "ConnectionStateThink"
      }),
      ThinkWorkspaceToolsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkWorkspaceToolsAgent"
      }),
      TestAssistantAgentAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "TestAssistantAgentAgent"
      }),
      BareAssistantAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "BareAssistantAgent"
      }),
      LoopTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "LoopTestAgent"
      }),
      LoopToolTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "LoopToolTestAgent"
      }),
      OverflowRecoveryTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "OverflowRecoveryTestAgent"
      }),
      OverflowReminderTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "OverflowReminderTestAgent"
      }),
      ThinkTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkTestAgent"
      }),
      ThinkContinueOverrideTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkContinueOverrideTestAgent"
      }),
      ThinkPropsTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkPropsTestAgent"
      }),
      ThinkToolsTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkToolsTestAgent"
      }),
      ThinkRewriteContextTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkRewriteContextTestAgent"
      }),
      ThinkFiberTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkFiberTestAgent"
      }),
      ThinkClientToolsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkClientToolsAgent"
      }),
      ThinkSessionTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkSessionTestAgent"
      }),
      ThinkSystemPromptSkillsWarningAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkSystemPromptSkillsWarningAgent"
      }),
      ThinkDefaultSystemPromptSkillsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkDefaultSystemPromptSkillsAgent"
      }),
      ThinkInheritedSystemPromptSkillsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkInheritedSystemPromptSkillsAgent"
      }),
      ThinkSystemPromptFieldSkillsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkSystemPromptFieldSkillsAgent"
      }),
      ThinkWorkspaceSkillsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkWorkspaceSkillsAgent"
      }),
      ThinkMissingClassifierWarningAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkMissingClassifierWarningAgent"
      }),
      ThinkClassifierMethodAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkClassifierMethodAgent"
      }),
      ThinkInheritedClassifierAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkInheritedClassifierAgent"
      }),
      ThinkClassifierFieldAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkClassifierFieldAgent"
      }),
      ThinkAsyncConfigSessionAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkAsyncConfigSessionAgent"
      }),
      ThinkConfigTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkConfigTestAgent"
      }),
      ThinkLegacyConfigMigrationAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkLegacyConfigMigrationAgent"
      }),
      ThinkConfigInSessionAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkConfigInSessionAgent"
      }),
      ThinkProgrammaticTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkProgrammaticTestAgent"
      }),
      ThinkScheduledTasksTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkScheduledTasksTestAgent"
      }),
      ThinkAsyncHookTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkAsyncHookTestAgent"
      }),
      ThinkRecoveryTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkRecoveryTestAgent"
      }),
      ThinkStableToolsTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkStableToolsTestAgent"
      }),
      ThinkAdmissionTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkAdmissionTestAgent"
      }),
      ThinkLatestAdmissionTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkLatestAdmissionTestAgent"
      }),
      ThinkNonRecoveryTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkNonRecoveryTestAgent"
      }),
      ThinkAgentToolParent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkAgentToolParent"
      }),
      ThinkNestedMiddleAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkNestedMiddleAgent"
      }),
      StuckThinkAgentToolChild: bindings.durableObject({
        worker: "think-tests",
        exportName: "StuckThinkAgentToolChild"
      }),
      ThinkExtensionHookAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExtensionHookAgent"
      }),
      ThinkExtensionRuntimeAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExtensionRuntimeAgent"
      }),
      ThinkExtensionRuntimeParent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExtensionRuntimeParent"
      }),
      ThinkExtensionNetworkAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExtensionNetworkAgent"
      }),
      ThinkExtensionTurnAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExtensionTurnAgent"
      }),
      ThinkExtensionTurnParent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExtensionTurnParent"
      }),
      ThinkPrefixChangedAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkPrefixChangedAgent"
      }),
      ThinkHarnessActionsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkHarnessActionsAgent"
      }),
      ThinkActionsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkActionsAgent"
      }),
      ThinkExtensionBeforeTurnModelAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExtensionBeforeTurnModelAgent"
      }),
      ThinkMessengerDeliveryTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkMessengerDeliveryTestAgent"
      }),
      ThinkMessengerRouteTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkMessengerRouteTestAgent"
      }),
      ThinkMcpToolMaterializationAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkMcpToolMaterializationAgent"
      }),
      ThinkExecuteToolAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExecuteToolAgent"
      }),
      ThinkExecuteHitlAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExecuteHitlAgent"
      }),
      ThinkExecuteDescribeAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkExecuteDescribeAgent"
      }),
      ThinkFetchToolsTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkFetchToolsTestAgent"
      }),
      ThinkSkillsToolsTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkSkillsToolsTestAgent"
      }),
      ThinkOnStartReconcileFailureAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkOnStartReconcileFailureAgent"
      }),
      ThinkOnStartHydrationFailureAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkOnStartHydrationFailureAgent"
      }),
      ThinkWindowedHydrationAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkWindowedHydrationAgent"
      }),
      ThinkMediaEvictionAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkMediaEvictionAgent"
      }),
      ThinkPromptCacheTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkPromptCacheTestAgent"
      }),
      ThinkUpgradeTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkUpgradeTestAgent"
      }),
      ThinkUpgradeCustomStoreTestAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkUpgradeCustomStoreTestAgent"
      }),
      ThinkUpgradeResponseHookAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkUpgradeResponseHookAgent"
      }),
      ModelReplyPlacement: bindings.durableObject({
        worker: "think-tests",
        exportName: "ModelReplyPlacement"
      }),
      ModelAdmission: bindings.durableObject({
        worker: "think-tests",
        exportName: "ModelAdmission"
      }),
      ThinkProgressChild: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkProgressChild"
      }),
      ThinkProgressParent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkProgressParent"
      }),
      ThinkUpgradeChatTurnAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkUpgradeChatTurnAgent"
      }),
      ThinkUpgradeSubmissionsAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkUpgradeSubmissionsAgent"
      }),
      ThinkUpgradeFrozenPromptAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkUpgradeFrozenPromptAgent"
      }),
      ThinkUpgradeRecoveryIncidentAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkUpgradeRecoveryIncidentAgent"
      }),
      ThinkMediaEvictionAutoAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkMediaEvictionAutoAgent"
      }),
      ThinkPointerHydrationAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkPointerHydrationAgent"
      }),
      ThinkLegacySessionApiAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkLegacySessionApiAgent"
      }),
      ThinkConfigStoreProbe: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkConfigStoreProbe"
      }),
      BrowserToolsHost: bindings.durableObject({
        worker: "think-tests",
        exportName: "BrowserToolsHost"
      }),
      // Facet-only class. The Vitest pool needs a binding so ctx.exports can
      // hand it out, and cf needs every bound class declared under exports
      // (as SQLite below); the host agent owns the store at runtime.
      CodemodeRuntime: bindings.durableObject({
        worker: "think-tests",
        exportName: "CodemodeRuntime"
      }),
      ThinkMessengerStateAgent: bindings.durableObject({
        worker: "think-tests",
        exportName: "ThinkMessengerStateAgent"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: {
      CodemodeRuntime: exports.durableObject({ storage: "sqlite" }),
      ThinkMessengerStateAgent: exports.durableObject({ storage: "sqlite" }),
      ConnectionStateParent: exports.durableObject({
        storage: "sqlite"
      }),
      ConnectionStateThink: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkWorkspaceToolsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestAssistantAgentAgent: exports.durableObject({
        storage: "sqlite"
      }),
      BareAssistantAgent: exports.durableObject({
        storage: "sqlite"
      }),
      LoopTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      LoopToolTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      OverflowRecoveryTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      OverflowReminderTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkContinueOverrideTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkPropsTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkToolsTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkFiberTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkClientToolsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkSessionTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkSystemPromptSkillsWarningAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkDefaultSystemPromptSkillsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkInheritedSystemPromptSkillsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkSystemPromptFieldSkillsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkWorkspaceSkillsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkMissingClassifierWarningAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkClassifierMethodAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkInheritedClassifierAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkClassifierFieldAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkAsyncConfigSessionAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkConfigTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkLegacyConfigMigrationAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkConfigInSessionAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkProgrammaticTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkScheduledTasksTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkAsyncHookTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkRecoveryTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkStableToolsTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkAdmissionTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkLatestAdmissionTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkNonRecoveryTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkAgentToolParent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkNestedMiddleAgent: exports.durableObject({
        storage: "sqlite"
      }),
      StuckThinkAgentToolChild: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExtensionHookAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExtensionRuntimeAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExtensionRuntimeParent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExtensionNetworkAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExtensionTurnAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExtensionTurnParent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkPrefixChangedAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkHarnessActionsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkActionsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExtensionBeforeTurnModelAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkMessengerDeliveryTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkMessengerRouteTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkThreadWithoutMessengersTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkMcpToolMaterializationAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExecuteToolAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExecuteHitlAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkExecuteDescribeAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkFetchToolsTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkSkillsToolsTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkOnStartReconcileFailureAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkOnStartHydrationFailureAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkWindowedHydrationAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkMediaEvictionAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkPromptCacheTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkUpgradeTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkUpgradeCustomStoreTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkUpgradeResponseHookAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ModelReplyPlacement: exports.durableObject({
        storage: "sqlite"
      }),
      ModelAdmission: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkProgressChild: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkProgressParent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkUpgradeChatTurnAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkUpgradeSubmissionsAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkUpgradeFrozenPromptAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkUpgradeRecoveryIncidentAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkMediaEvictionAutoAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkPointerHydrationAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkLegacySessionApiAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkConfigStoreProbe: exports.durableObject({
        storage: "sqlite"
      }),
      BrowserToolsHost: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkRewriteContextTestAgent: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
