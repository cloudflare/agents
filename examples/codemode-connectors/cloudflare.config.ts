import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "codemode-connectors-demo",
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
    GitHubLikeMCP: exports.durableObject({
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
  GitHubLikeMCP: bindings.durableObject({
    worker,
    exportName: "GitHubLikeMCP"
  }),
  Chat: bindings.durableObject({
    worker,
    exportName: "Chat"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  }),
  BROWSER: bindings.browser({}),
  LOADER: bindings.workerLoader()
};

export default defineConfig({
  worker: { ...worker, env }
});
