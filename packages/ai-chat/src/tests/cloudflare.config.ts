import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "ai-chat-tests",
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
      TestChatAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "TestChatAgent"
      }),
      ReadonlyChatRequestAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ReadonlyChatRequestAgent"
      }),
      CustomSanitizeAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "CustomSanitizeAgent"
      }),
      AgentWithSuperCall: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "AgentWithSuperCall"
      }),
      AgentWithoutSuperCall: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "AgentWithoutSuperCall"
      }),
      LogOnlyOnErrorAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "LogOnlyOnErrorAgent"
      }),
      SlowStreamAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "SlowStreamAgent"
      }),
      ResponseAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ResponseAgent"
      }),
      ResponseContinuationAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ResponseContinuationAgent"
      }),
      ResponseThrowingAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ResponseThrowingAgent"
      }),
      ResponseSaveMessagesAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ResponseSaveMessagesAgent"
      }),
      LatestMessageConcurrencyAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "LatestMessageConcurrencyAgent"
      }),
      MergeMessageConcurrencyAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "MergeMessageConcurrencyAgent"
      }),
      DropMessageConcurrencyAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "DropMessageConcurrencyAgent"
      }),
      DebounceMessageConcurrencyAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "DebounceMessageConcurrencyAgent"
      }),
      InvalidDebounceMessageConcurrencyAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "InvalidDebounceMessageConcurrencyAgent"
      }),
      MissingDebounceMessageConcurrencyAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "MissingDebounceMessageConcurrencyAgent"
      }),
      WaitMcpTrueAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "WaitMcpTrueAgent"
      }),
      WaitMcpTimeoutAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "WaitMcpTimeoutAgent"
      }),
      WaitMcpFalseAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "WaitMcpFalseAgent"
      }),
      ContinueOverrideAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ContinueOverrideAgent"
      }),
      ChatRecoveryTestAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ChatRecoveryTestAgent"
      }),
      NonChatRecoveryTestAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "NonChatRecoveryTestAgent"
      }),
      RecoveryThrowingAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "RecoveryThrowingAgent"
      }),
      RecoverySlowStreamAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "RecoverySlowStreamAgent"
      }),
      AsyncStartAdmissionAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "AsyncStartAdmissionAgent"
      }),
      OnStartTurnAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "OnStartTurnAgent"
      }),
      LongTurnAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "LongTurnAgent"
      }),
      AIChatAgentToolParent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "AIChatAgentToolParent"
      }),
      // Test-harness-only binding: production only needs to export this
      // facet class, but the Vitest plugin needs it here for ctx.exports.
      AIChatAgentToolChild: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "AIChatAgentToolChild"
      }),
      StuckAgentToolChild: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "StuckAgentToolChild"
      }),
      ReadonlyTurnAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ReadonlyTurnAgent"
      }),
      ToolHistoryAgent: bindings.durableObject({
        worker: "ai-chat-tests",
        exportName: "ToolHistoryAgent"
      })
    },
    exports: {
      // Addressed as facets of `AIChatAgentToolParent` in the Worker; declared here only
      // because cf needs every bound class under exports. The host owns
      // the SQLite store at runtime.
      AIChatAgentToolChild: exports.durableObject({ storage: "sqlite" }),
      LongTurnAgent: exports.durableObject({ storage: "sqlite" }),
      LongTurnSubAgent: exports.durableObject({ storage: "sqlite" }),
      StuckAgentToolChild: exports.durableObject({ storage: "sqlite" }),
      TestChatAgent: exports.durableObject({
        storage: "sqlite"
      }),
      AgentWithSuperCall: exports.durableObject({
        storage: "sqlite"
      }),
      AgentWithoutSuperCall: exports.durableObject({
        storage: "sqlite"
      }),
      SlowStreamAgent: exports.durableObject({
        storage: "sqlite"
      }),
      LatestMessageConcurrencyAgent: exports.durableObject({
        storage: "sqlite"
      }),
      MergeMessageConcurrencyAgent: exports.durableObject({
        storage: "sqlite"
      }),
      DropMessageConcurrencyAgent: exports.durableObject({
        storage: "sqlite"
      }),
      DebounceMessageConcurrencyAgent: exports.durableObject({
        storage: "sqlite"
      }),
      InvalidDebounceMessageConcurrencyAgent: exports.durableObject({
        storage: "sqlite"
      }),
      WaitMcpTrueAgent: exports.durableObject({
        storage: "sqlite"
      }),
      WaitMcpTimeoutAgent: exports.durableObject({
        storage: "sqlite"
      }),
      WaitMcpFalseAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ResponseAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ResponseContinuationAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ResponseThrowingAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ResponseSaveMessagesAgent: exports.durableObject({
        storage: "sqlite"
      }),
      CustomSanitizeAgent: exports.durableObject({
        storage: "sqlite"
      }),
      MissingDebounceMessageConcurrencyAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ChatRecoveryTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      NonChatRecoveryTestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      RecoverySlowStreamAgent: exports.durableObject({
        storage: "sqlite"
      }),
      AsyncStartAdmissionAgent: exports.durableObject({
        storage: "sqlite"
      }),
      RecoveryThrowingAgent: exports.durableObject({
        storage: "sqlite"
      }),
      AIChatAgentToolParent: exports.durableObject({
        storage: "sqlite"
      }),
      LogOnlyOnErrorAgent: exports.durableObject({
        storage: "sqlite"
      }),
      OnStartTurnAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ContinueOverrideAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ReadonlyChatRequestAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ReadonlyTurnAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ToolHistoryAgent: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
