import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "browser-live-view",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    LiveViewAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  LiveViewAgent: bindings.durableObject({
    worker,
    exportName: "LiveViewAgent"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  }),
  // Live View URLs are minted by the real Browser Run service, so the browser
  // binding runs in remote mode even during local `vite dev`.
  BROWSER: bindings.browser({
    dev: {
      remote: true
    }
  }),
  LOADER: bindings.workerLoader()
};

export default defineConfig({
  worker: { ...worker, env }
});
