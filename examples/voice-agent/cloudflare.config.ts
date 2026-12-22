import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "voice-agent",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/sfu/*"]
  },
  exports: {
    MyVoiceAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// cf passes a .env key to the Worker only if it is declared here, but requires
// every declared secret on deploy, so declare these optional ones only in dev.
export default defineConfig((ctx) => ({
  worker: {
    ...worker,
    env: {
      MyVoiceAgent: bindings.durableObject({
        worker,
        exportName: "MyVoiceAgent"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      }),
      ...(ctx.mode === "development" && {
        ASSEMBLYAI_API_KEY: bindings.secret(),
        TELNYX_API_KEY: bindings.secret(),
        ELEVENLABS_API_KEY: bindings.secret(),
        CLOUDFLARE_REALTIME_SFU_APP_ID: bindings.secret(),
        CLOUDFLARE_REALTIME_SFU_API_TOKEN: bindings.secret()
      })
    }
  }
}));
