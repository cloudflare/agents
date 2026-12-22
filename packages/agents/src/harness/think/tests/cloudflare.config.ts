import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-harness-think-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      THINK_HARNESS_TEST: bindings.durableObject({
        worker: "agents-harness-think-tests",
        exportName: "ThinkHarnessTestObject"
      }),
      THINK_WITH_STREAMS: bindings.durableObject({
        worker: "agents-harness-think-tests",
        exportName: "ThinkWithStreamsObject"
      }),
      THINK_HARNESS_FACET_ROOT: bindings.durableObject({
        worker: "agents-harness-think-tests",
        exportName: "ThinkHarnessFacetRoot"
      }),
      THINK_HARNESS_FACET_CHILD: bindings.durableObject({
        worker: "agents-harness-think-tests",
        exportName: "ThinkHarnessFacetChild"
      }),
      THINK_CODEMODE: bindings.durableObject({
        worker: "agents-harness-think-tests",
        exportName: "ThinkCodemodeObject"
      }),
      CODEMODE_SANDBOX: bindings.durableObject({
        worker: "agents-harness-think-tests",
        exportName: "CodemodeSandbox"
      }),
      THINK_HARNESS_OPTIONS: bindings.durableObject({
        worker: "agents-harness-think-tests",
        exportName: "ThinkHarnessOptionsObject"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: {
      ThinkHarnessTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkWithStreamsObject: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkHarnessFacetRoot: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkHarnessFacetChild: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkCodemodeObject: exports.durableObject({
        storage: "sqlite"
      }),
      CodemodeSandbox: exports.durableObject({
        storage: "sqlite"
      }),
      ThinkHarnessOptionsObject: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
