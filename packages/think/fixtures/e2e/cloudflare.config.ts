import { bindings, defineConfig, exports } from "cf/config";

const name = "think-e2e-test";

const agents = [
  "TestAssistant",
  "ThinkRecoveryE2EAgent",
  "ThinkRecoveryHelperParent",
  "ThinkToolRollbackE2EAgent",
  "ThinkPersistFalseE2EAgent",
  "ThinkStallRecoveryE2EAgent",
  "ThinkTaskParentE2EAgent",
  "ThinkAgentToolNaturalParentE2EAgent",
  "ThinkSlowChildE2EAgent",
  "ThinkSlowChildParentE2EAgent",
  "TestStructuredAgent",
  "ThinkContextOverflowE2EAgent",
  "ThinkSubmissionRecoveryE2EAgent",
  "ThinkMessengerRecoveryE2EAgent",
  "ThinkWorkflowRecoveryE2EAgent",
  "ThinkActionPauseRecoveryE2EAgent",
  "ThinkActionLedgerRecoveryE2EAgent"
];

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      AI: bindings.ai({ dev: { remote: true } }),
      R2: bindings.r2({ name: "think-e2e-test-workspace" }),
      STEP_PROMPT_WORKFLOW: bindings.workflow({
        name: "STEP_PROMPT_WORKFLOW",
        worker: name,
        exportName: "StepPromptWorkflow"
      }),
      ...Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          bindings.durableObject({ worker: name, exportName })
        ])
      )
    },
    exports: {
      StepPromptWorkflow: exports.workflow({ name: "STEP_PROMPT_WORKFLOW" }),
      ...Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          exports.durableObject({ storage: "sqlite" })
        ])
      )
    }
  }
});
