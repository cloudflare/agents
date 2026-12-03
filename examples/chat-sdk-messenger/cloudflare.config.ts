import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "chat-sdk-messenger",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    logs: {
      enabled: true
    }
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/setup/*", "/webhooks/*"]
  },
  exports: {
    ChatIngressAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  // Set in .env for local development (see .env.example).
  TELEGRAM_BOT_TOKEN: bindings.secret(),
  TELEGRAM_WEBHOOK_SECRET_TOKEN: bindings.secret(),
  TELEGRAM_BOT_USERNAME: bindings.secret(),
  ChatIngressAgent: bindings.durableObject({
    worker,
    exportName: "ChatIngressAgent"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
