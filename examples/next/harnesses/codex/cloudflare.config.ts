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

// `cf dev --mode stress` (the stress:dev script) runs the stress server in
// src/stress instead of the app.
const stressWorker = defineWorker({
  name: "codex-harness-stress",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint: "src/stress/worker.ts",
  exports: {
    StressCoder: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig((ctx) =>
  ctx.mode === "stress"
    ? // `as never` keeps the stress Worker out of the Env generated from this
      // file, which describes the app; src/stress/worker.ts types its own env.
      ({
        worker: {
          ...stressWorker,
          env: {
            STRESS: bindings.durableObject({
              worker: stressWorker,
              exportName: "StressCoder"
            })
          }
        }
      } as never)
    : {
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
      }
);
