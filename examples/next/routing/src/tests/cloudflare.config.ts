import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "routing-tests",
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
      UserHub: bindings.durableObject({
        worker: "routing-tests",
        exportName: "UserHub"
      }),
      ChatAgent: bindings.durableObject({
        worker: "routing-tests",
        exportName: "ChatAgent"
      })
    },
    exports: {
      UserHub: exports.durableObject({
        storage: "sqlite"
      }),
      ChatAgent: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
