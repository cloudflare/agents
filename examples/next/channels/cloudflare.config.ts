import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "channels",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/channels/*"]
  },
  exports: {
    AiSdkAgent: exports.durableObject({
      renamedTo: "ThinkAgent",
      state: "renamed"
    }),
    PiAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ThinkAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  ThinkAgent: bindings.durableObject({
    worker,
    exportName: "ThinkAgent"
  }),
  PiAgent: bindings.durableObject({
    worker,
    exportName: "PiAgent"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
