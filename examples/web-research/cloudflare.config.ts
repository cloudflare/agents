import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "web-research-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    ResearchAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      ResearchAgent: bindings.durableObject({
        worker,
        exportName: "ResearchAgent"
      }),
      // One binding for both the model and web search. It has no local
      // implementation, so `vite dev` runs it against your Cloudflare account.
      AI: bindings.ai({
        dev: {
          remote: true
        }
      })
    }
  }
});
