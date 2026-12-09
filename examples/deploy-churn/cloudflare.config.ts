import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "agents-deploy-churn",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    // Required so the deployed Worker's structured logs are queryable via the
    // dashboard / Workers Observability MCP server after a churn run.
    logs: {
      enabled: true
    }
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/probe/*", "/drive/*"]
  },
  exports: {
    DeployChurnAgent: exports.durableObject({
      storage: "sqlite"
    }),
    DeployChurnSubAgentChild: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  ANTHROPIC_API_KEY: bindings.secret(),
  DeployChurnAgent: bindings.durableObject({
    worker,
    exportName: "DeployChurnAgent"
  }),
  DeployChurnSubAgentChild: bindings.durableObject({
    worker,
    exportName: "DeployChurnSubAgentChild"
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
