import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "push-notifications",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    enabled: true
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    ReminderAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  VAPID_PUBLIC_KEY: bindings.secret(),
  VAPID_PRIVATE_KEY: bindings.secret(),
  VAPID_SUBJECT: bindings.secret(),
  ReminderAgent: bindings.durableObject({
    worker,
    exportName: "ReminderAgent"
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
