import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-harness-pi-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      PI_HARNESS_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiHarnessTestObject"
      }),
      PI_STORE_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiStoreTestObject"
      }),
      PI_NO_DEFAULTS_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiNoDefaultsTestObject"
      }),
      PI_FACTORY_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiFactoryTestObject"
      }),
      PI_FLAKY_FACTORY_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiFlakyFactoryTestObject"
      }),
      PI_BROWSER_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiBrowserTestObject"
      }),
      PI_WEB_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiWebTestObject"
      }),
      PI_WIRE_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiWireTestObject"
      }),
      PI_TRACING_TEST: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "PiTracingTestObject"
      }),
      // The browser tool's codemode runtime facet. The test pool needs a
      // binding for ctx.exports to hand it out, and cf needs every bound
      // class declared under exports (as SQLite below); the host owns the
      // store at runtime.
      CodemodeRuntime: bindings.durableObject({
        worker: "agents-harness-pi-tests",
        exportName: "CodemodeRuntime"
      }),
      // The browser tool runs model code in Dynamic Workers minted through this.
      LOADER: bindings.workerLoader()
    },
    exports: {
      CodemodeRuntime: exports.durableObject({ storage: "sqlite" }),
      PiHarnessTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiStoreTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiNoDefaultsTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiFactoryTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiFlakyFactoryTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiBrowserTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiWebTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiWireTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      PiTracingTestObject: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
