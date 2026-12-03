import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "chat-sdk-messenger-tests",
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
      TestHostAgent: bindings.durableObject({
        worker: "chat-sdk-messenger-tests",
        exportName: "TestHostAgent"
      }),
      ChatIngressAgent: bindings.durableObject({
        worker: "chat-sdk-messenger-tests",
        exportName: "ChatIngressAgent"
      }),
      // Test-harness-only binding: production only needs to export this
      // facet class, but the Vitest plugin needs it here for ctx.exports.
      ConversationAgent: bindings.durableObject({
        worker: "chat-sdk-messenger-tests",
        exportName: "ConversationAgent"
      }),
      // Test-harness-only binding: production only needs to export this
      // facet class, but the Vitest plugin needs it here for ctx.exports.
      ChatSdkStateAgent: bindings.durableObject({
        worker: "chat-sdk-messenger-tests",
        exportName: "ChatSdkStateAgent"
      }),
      TestChatSdkStateAgent: bindings.durableObject({
        worker: "chat-sdk-messenger-tests",
        exportName: "TestChatSdkStateAgent"
      })
    },
    exports: {
      ConversationAgent: exports.durableObject({ storage: "sqlite" }),
      ChatSdkStateAgent: exports.durableObject({ storage: "sqlite" }),
      TestChatSdkStateAgent: exports.durableObject({ storage: "sqlite" }),
      TestHostAgent: exports.durableObject({
        storage: "sqlite"
      }),
      ChatIngressAgent: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
