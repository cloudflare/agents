import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "self-modifying-harness-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    SelfModifyingHarnessObject: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  SELF_MODIFYING_HARNESS: bindings.durableObject({
    worker,
    exportName: "SelfModifyingHarnessObject"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  }),
  LOADER: bindings.workerLoader()
};

export default defineConfig({
  worker: { ...worker, env }
});
