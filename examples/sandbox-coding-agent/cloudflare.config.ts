import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports
} from "cf/config";

import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

const sandboxContainer = defineContainer({
  name: "sandbox-coding-agent-example-sandbox",
  image: { dockerfile: "./Dockerfile" },
  instanceType: "standard-1",
  maxInstances: 5
});

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "sandbox-coding-agent-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    CodingOrchestrator: exports.durableObject({
      storage: "sqlite"
    }),
    Sandbox: exports.durableObject({
      storage: "sqlite",
      container: sandboxContainer
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  GATEWAY_ID: bindings.text("default"),
  CodingOrchestrator: bindings.durableObject({
    worker,
    exportName: "CodingOrchestrator"
  }),
  Sandbox: bindings.durableObject({
    worker,
    exportName: "Sandbox"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  })
};

export default defineConfig({
  containers: [sandboxContainer],
  worker: { ...worker, env }
});
