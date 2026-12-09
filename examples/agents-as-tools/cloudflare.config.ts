import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "agents-as-tools-example",
  // Date is after the 2026-03-15 Cloudflare runtime change that
  // populates `ctx.id.name` inside alarm handlers. Pre-this date,
  // alarms fire without name propagation, which trips PartyServer's
  // `this.name` getter when a wake path goes through alarm() instead
  // of fetch() with idFromName(). Symptom is
  // "Error in Assistant:<unnamed> fetch: … this.ctx.id.name is not set".
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    // Only `Assistant` is bound top-level.
    Assistant: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  Assistant: bindings.durableObject({
    worker,
    exportName: "Assistant"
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
