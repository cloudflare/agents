import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "harnesses-pi-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      PI_HARNESS_TEST: bindings.durableObject({
        worker: "harnesses-pi-tests",
        exportName: "PiHarnessTestObject"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: {
      PiHarnessTestObject: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
