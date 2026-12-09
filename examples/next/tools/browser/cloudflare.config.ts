import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports
} from "cf/config";

import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// One container per agent, started by the agent itself through
// `ctx.container`. It runs computerd, the Computer workspace daemon, plus
// Node.js for npm and the dev server.
const browserAgentContainer = defineContainer({
  name: "browser-tools-example-browseragent",
  schedulingPolicy: "durable-object",
  images: { app: { dockerfile: "./Dockerfile" } }
});

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "browser-tools-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    enabled: true
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/api/*", "/agents/*"]
  },
  exports: {
    BrowserAgent: exports.durableObject({
      storage: "sqlite",
      container: browserAgentContainer
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  BrowserAgent: bindings.durableObject({
    worker,
    exportName: "BrowserAgent"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  }),
  // Live View URLs and internal hostnames come from the real Browser Run
  // service, so the browser binding runs remotely even in `vite dev`.
  BROWSER: bindings.browser({
    dev: {
      remote: true
    }
  }),
  // The browser tool runs the model's CDP code in a Dynamic Worker.
  LOADER: bindings.workerLoader()
};

export default defineConfig({
  containers: [browserAgentContainer],
  worker: { ...worker, env }
});
