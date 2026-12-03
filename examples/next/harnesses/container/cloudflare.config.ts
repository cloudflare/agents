import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports
} from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// One container per agent object, started and stopped by the object
// through `ctx.container`. No image: the harness builds the container
// from cloudflare/debian-trixie at runtime.
const claudeCodeAgentContainer = defineContainer({
  name: "next-container-harness-claudecodeagent",
  schedulingPolicy: "durable-object"
});

const codexAgentContainer = defineContainer({
  name: "next-container-harness-codexagent",
  schedulingPolicy: "durable-object"
});

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "next-container-harness",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    enabled: true
  },
  exports: {
    ClaudeCodeAgent: exports.durableObject({
      storage: "sqlite",
      container: claudeCodeAgentContainer
    }),
    CodexAgent: exports.durableObject({
      storage: "sqlite",
      container: codexAgentContainer
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  // Your AI Gateway: https://gateway.ai.cloudflare.com/v1/<account>/<gateway>
  AI_GATEWAY_URL: bindings.text(
    "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>"
  ),
  // An AI Gateway token, set with `cf workers secrets update`
  // (or in .dev.vars). With Unified Billing it is the only credential.
  AI_GATEWAY_TOKEN: bindings.secret(),
  ClaudeCodeAgent: bindings.durableObject({
    worker,
    exportName: "ClaudeCodeAgent"
  }),
  CodexAgent: bindings.durableObject({
    worker,
    exportName: "CodexAgent"
  })
};

export default defineConfig({
  containers: [claudeCodeAgentContainer, codexAgentContainer],
  worker: { ...worker, env }
});
