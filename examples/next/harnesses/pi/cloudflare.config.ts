import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "pi-harness-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    enabled: true
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/api/*", "/agents/*"]
  },
  exports: {
    PiAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  PiAgent: bindings.durableObject({
    worker,
    exportName: "PiAgent"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  }),
  // `exec` runs JavaScript in Dynamic Workers minted through this.
  LOADER: bindings.workerLoader()
};

export default defineConfig({
  worker: { ...worker, env }
});
