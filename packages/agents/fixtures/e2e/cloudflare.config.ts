import { bindings, defineConfig, exports } from "cf/config";

const name = "fiber-e2e-test";

const agents = [
  "RunFiberTestAgent",
  "SubAgentFiberParent",
  "PoisonRowAgent",
  "ScanDeadlineAgent",
  "ConcurrentFiberAgent",
  "PoisonBackoffAgent",
  "FacetRecoveryParent",
  "TaskKillTestAgent",
  "StreamKillTestAgent",
  "CutoverKillAgent",
  "AbortingRecoveryHookAgent"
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
