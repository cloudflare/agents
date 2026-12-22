import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "dynamic-workers-example",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/server.ts",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"]
    },
    env: {
      LOADER: bindings.workerLoader()
    }
  }
});
