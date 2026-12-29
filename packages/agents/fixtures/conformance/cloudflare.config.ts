import { bindings, defineConfig, exports } from "cf/config";

const name = "agents-mcp-conformance-host";

const agents = [
  "ConformanceHost",
  "EverythingMcpAgent",
  "EverythingHandlerAgent"
];

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-01-28",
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
