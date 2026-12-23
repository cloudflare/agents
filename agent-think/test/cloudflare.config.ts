import { bindings, defineConfig, exports } from "cf/config";

// Test-only config for the FAST Vitest pool suite.
//
// Deliberately a STRIPPED copy of the production ../cloudflare.config.ts: it
// keeps the DO + binding shape the worker imports need, but drops the two
// things miniflare can't run and that would otherwise fire in the background
// and crash tests with "Failed to start container":
//
//   - the container (Cloudflare Containers don't boot under miniflare)
//   - the cron trigger's warm-pool prime (its alarm tries to start a container)
//
// The container path is covered by the e2e suite (../tests-e2e), not here.
export default defineConfig({
  worker: {
    name: "agent-think",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: [
      "nodejs_compat",
      "enable_abortsignal_rpc",
      // The Vitest plugin needs these flags on top of nodejs_compat.
      "enable_nodejs_tty_module",
      "enable_nodejs_fs_module",
      "enable_nodejs_http_modules",
      "enable_nodejs_perf_hooks_module",
      "enable_nodejs_v8_module",
      "enable_nodejs_process_v2"
    ],
    entrypoint: "worker.ts",
    // The / and /thread/* routes read env.ASSETS; keep the binding so the
    // SPA-fallback routes are exercised. vitest.config.ts points it at a
    // committed fixture.
    assets: {
      runWorkerFirst: ["/thread/*", "/agents/*", "/api/*"]
    },
    env: {
      AI: bindings.ai(),
      LOADER: bindings.workerLoader(),
      ThinkAgent: bindings.durableObject({
        worker: "agent-think",
        exportName: "ThinkAgent"
      }),
      WorkspaceAgent: bindings.durableObject({
        worker: "agent-think",
        exportName: "WorkspaceAgent"
      }),
      Sandbox: bindings.durableObject({
        worker: "agent-think",
        exportName: "Sandbox"
      }),
      WarmPool: bindings.durableObject({
        worker: "agent-think",
        exportName: "WarmPool"
      }),
      // Singleton registry behind the command-center UI (threads + metrics).
      CommandCenter: bindings.durableObject({
        worker: "agent-think",
        exportName: "CommandCenterAgent"
      }),
      AgentThinkPromptTestAgent: bindings.durableObject({
        worker: "agent-think",
        exportName: "AgentThinkPromptTestAgent"
      }),
      R2_SKILLS: bindings.r2({ name: "agent-think-skills" }),
      ASSETS: bindings.assets(),
      PUBLIC_BASE_URL: bindings.text("https://agent-think.test")
    },
    exports: {
      ThinkAgent: exports.durableObject({ storage: "sqlite" }),
      WorkspaceAgent: exports.durableObject({ storage: "sqlite" }),
      Sandbox: exports.durableObject({ storage: "sqlite" }),
      WarmPool: exports.durableObject({ storage: "sqlite" }),
      CommandCenterAgent: exports.durableObject({ storage: "sqlite" }),
      AgentThinkPromptTestAgent: exports.durableObject({ storage: "sqlite" })
    }
  }
});
