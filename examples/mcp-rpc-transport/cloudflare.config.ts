import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "mcp-rpc-transport-demo",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    enabled: true
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/mcp*"]
  },
  exports: {
    MyMCP: exports.durableObject({
      storage: "sqlite"
    }),
    Chat: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  MyMCP: bindings.durableObject({
    worker,
    exportName: "MyMCP"
  }),
  Chat: bindings.durableObject({
    worker,
    exportName: "Chat"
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
