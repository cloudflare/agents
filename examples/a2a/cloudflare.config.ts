import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "a2a-agent-demo",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/.well-known/*", "/a2a"]
  },
  exports: {
    MyA2A: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      MyA2A: bindings.durableObject({
        worker,
        exportName: "MyA2A"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      })
    }
  }
});
