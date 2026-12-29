import { bindings, defineConfig, exports } from "cf/config";

const name = "agents-react-tests";

const agents = [
  "EventLogObject",
  "HookingSubAgentParent",
  "TestAgentToolReplayAgent",
  "TestCallableAgent",
  "TestResetAgent",
  "TestSlowConnectAgent",
  "TestStateAgent",
  "TestStateAgentNoInitial",
  "TestSubAgentParent"
];

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: Object.fromEntries(
      agents.map((exportName) => [
        exportName,
        bindings.durableObject({ worker: name, exportName })
      ])
    ),
    exports: Object.fromEntries(
      agents.map((exportName) => [
        exportName,
        exports.durableObject({ storage: "sqlite" })
      ])
    )
  }
});
