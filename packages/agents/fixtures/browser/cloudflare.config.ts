import { bindings, defineConfig, exports } from "cf/config";

const name = "browser-e2e-test";

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      BROWSER: bindings.browser(),
      LOADER: bindings.workerLoader(),
      BrowserTestAgent: bindings.durableObject({
        worker: name,
        exportName: "BrowserTestAgent"
      })
    },
    exports: { BrowserTestAgent: exports.durableObject({ storage: "sqlite" }) }
  }
});
