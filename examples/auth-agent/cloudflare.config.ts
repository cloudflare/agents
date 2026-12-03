import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "auth-agent",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    // OAuth and custom agent routes are handled by the Worker
    runWorkerFirst: ["/auth/*", "/chat", "/chat/*"]
  },
  exports: {
    ChatAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  GITHUB_CLIENT_ID: bindings.secret(),
  GITHUB_CLIENT_SECRET: bindings.secret(),
  ChatAgent: bindings.durableObject({
    worker,
    exportName: "ChatAgent"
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
