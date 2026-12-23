import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.E2E_WORKER_NAME ?? "chat-recovery-e2e-test";

const agents = [
  "ChatRecoveryTestAgent",
  "ChatNoProgressExhaustAgent",
  "ChatAbortedExhaustAgent",
  "ChatWorkBudgetExhaustAgent",
  "ChatNoContinueAgent",
  "ChatNoPersistNoContinueAgent",
  "ChatBufferCleanupAgent",
  "ChatHangingRecoveryAgent",
  "ChatRecoveryHelperChild",
  "ChatRecoveryHelperParent"
];

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      ...Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          bindings.durableObject({ worker: name, exportName })
        ])
      )
    },
    exports: {
      ...Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          exports.durableObject({ storage: "sqlite" })
        ])
      )
    }
  }
});
