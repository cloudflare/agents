import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "worker-bundler-tests",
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
    // test-main.ts re-exports the real index.ts and additionally exports
    // Durable Object classes that are only needed as test fixtures.
    entrypoint: "test-main.ts",
    env: {
      // Minimal DO fixture used by DurableObjectKVFileSystem tests to obtain
      // a real DurableObjectStorage instance via runInDurableObject().
      FS_TEST: bindings.durableObject({
        worker: "worker-bundler-tests",
        exportName: "FsTestDO"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: {
      // FsTestDO needs SQLite storage because storage.kv is backed by SQLite.
      FsTestDO: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
