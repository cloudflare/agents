import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "dynamic-agents-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: [
      "nodejs_compat",
      // The Vitest plugin needs these flags on top of nodejs_compat.
      "enable_nodejs_tty_module",
      "enable_nodejs_fs_module",
      "enable_nodejs_http_modules",
      "enable_nodejs_perf_hooks_module",
      "enable_nodejs_v8_module",
      "enable_nodejs_process_v2"
    ],
    entrypoint: "worker.ts",
    env: {
      Supervisor: bindings.durableObject({
        worker: "dynamic-agents-tests",
        exportName: "Supervisor"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: {
      Supervisor: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
