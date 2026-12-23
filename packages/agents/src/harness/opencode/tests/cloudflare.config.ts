import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-harness-opencode-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      OPENCODE_HARNESS_TEST: bindings.durableObject({
        worker: "agents-harness-opencode-tests",
        exportName: "OpenCodeHarnessTestObject"
      }),
      TABLE_PREFIX_TEST: bindings.durableObject({
        worker: "agents-harness-opencode-tests",
        exportName: "TablePrefixTestObject"
      })
    },
    exports: {
      OpenCodeHarnessTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      TablePrefixTestObject: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
