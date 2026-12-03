import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-as-tools-tests",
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
      Assistant: bindings.durableObject({
        worker: "agents-as-tools-tests",
        exportName: "Assistant"
      }),
      Researcher: bindings.durableObject({
        worker: "agents-as-tools-tests",
        exportName: "Researcher"
      }),
      Planner: bindings.durableObject({
        worker: "agents-as-tools-tests",
        exportName: "Planner"
      })
    },
    exports: {
      Researcher: exports.durableObject({ storage: "sqlite" }),
      Planner: exports.durableObject({ storage: "sqlite" }),
      Assistant: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
