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
    // Top-level Durable Objects:
    // - CodingOrchestrator: the Think agent the user chats with (planning loop)
    // - Sandbox: the @cloudflare/sandbox container DO the coding agents run in
    // ClaudeCodeAgent needs no binding — the orchestrator spawns it as a facet
    // (sub-agent), but it must still be exported from the Worker entry (server.ts).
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
  // The AI Gateway id to route Claude Code through. The binding authenticates
  // via your account, so this is a plaintext name — NOT a secret. Provider
  // billing is handled by the gateway (Unified Billing or a stored key).
  GATEWAY_ID: bindings.text("default"),
  CodingOrchestrator: bindings.durableObject({
    worker,
    exportName: "CodingOrchestrator"
  }),
  Sandbox: bindings.durableObject({
    worker,
    exportName: "Sandbox"
  }),
  // The orchestrator's planning loop uses Workers AI, and the Sandbox routes
  // Claude Code's Anthropic egress through this same binding's AI Gateway.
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
