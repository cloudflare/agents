import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "mcp-elicitation-legacy-demo",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    logs: {
      enabled: true
    }
  },
  exports: {
    LegacyElicitationAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  LegacyElicitationAgent: bindings.durableObject({
    worker,
    exportName: "LegacyElicitationAgent"
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
