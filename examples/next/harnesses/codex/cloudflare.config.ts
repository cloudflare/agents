import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "codex-harness-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    enabled: true,
    logs: {
      enabled: true,
      invocationLogs: true,
      headSamplingRate: 1
    }
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    Coder: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      Coder: bindings.durableObject({
        worker,
        exportName: "Coder"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      })
    }
  }
});
