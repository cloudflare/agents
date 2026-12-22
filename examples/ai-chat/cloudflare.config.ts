import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "ai-chat-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    ChatAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      ChatAgent: bindings.durableObject({
        worker,
        exportName: "ChatAgent"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      }),
      BROWSER: bindings.browser({
        dev: {
          remote: true
        }
      }),
      LOADER: bindings.workerLoader()
    }
  }
});
