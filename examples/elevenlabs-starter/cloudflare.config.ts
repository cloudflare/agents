import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "elevenlabs-starter",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    // Static assets — SPA with agent routes handled by the Worker
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    // Each tab has its own Durable Object agent
    VoiceChatAgent: exports.durableObject({
      storage: "sqlite"
    }),
    SoundscapeAgent: exports.durableObject({
      storage: "sqlite"
    }),
    CharacterAgent: exports.durableObject({
      storage: "sqlite"
    }),
    MusicAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  ELEVENLABS_API_KEY: bindings.secret(),
  AUDIO_BUCKET: bindings.r2({
    name: "elevenlabs-audio"
  }),
  VoiceChatAgent: bindings.durableObject({
    worker,
    exportName: "VoiceChatAgent"
  }),
  SoundscapeAgent: bindings.durableObject({
    worker,
    exportName: "SoundscapeAgent"
  }),
  CharacterAgent: bindings.durableObject({
    worker,
    exportName: "CharacterAgent"
  }),
  MusicAgent: bindings.durableObject({
    worker,
    exportName: "MusicAgent"
  }),
  // Bindings
  AI: bindings.ai({
    dev: {
      remote: true
    }
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
