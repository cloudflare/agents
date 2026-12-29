import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "codemode-runtime-tests",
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
      CodemodeTestHost: bindings.durableObject({
        worker: "codemode-runtime-tests",
        exportName: "CodemodeTestHost"
      }),
      // Facet-only class. The Vitest pool needs a binding so ctx.exports can
      // hand it out, and cf needs every bound class declared under exports
      // (as SQLite below); the host agent owns the store at runtime.
      CodemodeRuntime: bindings.durableObject({
        worker: "codemode-runtime-tests",
        exportName: "CodemodeRuntime"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: {
      CodemodeRuntime: exports.durableObject({ storage: "sqlite" }),
      CodemodeTestHost: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
