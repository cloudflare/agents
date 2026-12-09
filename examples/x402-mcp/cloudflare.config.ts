import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "x402-demo",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/mcp", "/agents/*"]
  },
  exports: {
    PayMCP: exports.durableObject({
      storage: "sqlite"
    }),
    PayAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  PayMCP: bindings.durableObject({
    worker,
    exportName: "PayMCP"
  }),
  PAY_AGENT: bindings.durableObject({
    worker,
    exportName: "PayAgent"
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
