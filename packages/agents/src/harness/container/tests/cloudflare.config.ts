import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-harness-container-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      CONTAINER_HARNESS_TEST: bindings.durableObject({
        worker: "agents-harness-container-tests",
        exportName: "ContainerHarnessTestObject"
      }),
      CONTAINER_RETRY_TEST: bindings.durableObject({
        worker: "agents-harness-container-tests",
        exportName: "ContainerRetryTestObject"
      }),
      CONTAINER_MANAGED_TEST: bindings.durableObject({
        worker: "agents-harness-container-tests",
        exportName: "ContainerManagedTestObject"
      }),
      HARNESS_STORE_TEST: bindings.durableObject({
        worker: "agents-harness-container-tests",
        exportName: "HarnessStoreTestObject"
      })
    },
    exports: {
      ContainerHarnessTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      ContainerRetryTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      ContainerManagedTestObject: exports.durableObject({
        storage: "sqlite"
      }),
      HarnessStoreTestObject: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
