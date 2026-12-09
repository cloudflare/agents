import { bindings, defineConfig, exports } from "cf/config";

const name = "hono-agents-tests";

export default defineConfig({
  worker: {
    name,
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
      TestHonoAgent: bindings.durableObject({
        worker: name,
        exportName: "TestHonoAgent"
      })
    },
    exports: {
      TestHonoAgent: exports.durableObject({ storage: "sqlite" })
    }
  }
});
