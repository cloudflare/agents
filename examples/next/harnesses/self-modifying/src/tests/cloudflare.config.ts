import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "harnesses-self-modifying-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      SELF_MODIFYING_HARNESS_TEST: bindings.durableObject({
        worker: "harnesses-self-modifying-tests",
        exportName: "TestSelfModifyingHarnessObject"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: {
      TestSelfModifyingHarnessObject: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
