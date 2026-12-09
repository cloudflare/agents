import { bindings, defineConfig, defineWorker, exports } from "cf/config";

// The entrypoint is a path, not a `cf-worker` import: the agent classes come
// from createAgent(), whose inferred return type depends on Env, and Env is
// inferred from this file, so importing the module here is circular.
const worker = defineWorker({
  name: "anthropic-agent-patterns",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint: "src/server.tsx",
  exports: {
    Sequential: exports.durableObject({
      storage: "sqlite"
    }),
    Routing: exports.durableObject({
      storage: "sqlite"
    }),
    Parallel: exports.durableObject({
      storage: "sqlite"
    }),
    Orchestrator: exports.durableObject({
      storage: "sqlite"
    }),
    Evaluator: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  AI_GATEWAY_ACCOUNT_ID: bindings.text("85d0c02b57ed75faf9b18f92d5c01602"),
  AI_GATEWAY_ID: bindings.text("anthropic-agent-patterns"),
  OPENAI_API_KEY: bindings.secret(),
  AI_GATEWAY_TOKEN: bindings.secret(),
  sequential: bindings.durableObject({
    worker,
    exportName: "Sequential"
  }),
  routing: bindings.durableObject({
    worker,
    exportName: "Routing"
  }),
  parallel: bindings.durableObject({
    worker,
    exportName: "Parallel"
  }),
  orchestrator: bindings.durableObject({
    worker,
    exportName: "Orchestrator"
  }),
  evaluator: bindings.durableObject({
    worker,
    exportName: "Evaluator"
  })
};

export default defineConfig({
  accountId: "85d0c02b57ed75faf9b18f92d5c01602",
  worker: { ...worker, env }
});
