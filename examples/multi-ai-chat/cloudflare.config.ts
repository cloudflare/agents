import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "multi-ai-chat-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    // Only `Inbox` is bound top-level. `Chat` is a facet of Inbox,
    // and `Researcher` is a nested facet of Chat; neither needs its
    // own top-level binding.
    Inbox: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      Inbox: bindings.durableObject({
        worker,
        exportName: "Inbox"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      })
    }
  }
});
