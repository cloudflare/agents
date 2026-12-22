import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "voice-input-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    VoiceInputAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      VoiceInputAgent: bindings.durableObject({
        worker,
        exportName: "VoiceInputAgent"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      })
    }
  }
});
