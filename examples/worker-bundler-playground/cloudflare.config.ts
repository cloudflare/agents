import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "worker-bundler-playground",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/preview/*"]
  },
  exports: {
    WorkerPlayground: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      WorkerPlayground: bindings.durableObject({
        worker,
        exportName: "WorkerPlayground"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      }),
      LOADER: bindings.workerLoader()
    }
  }
});
