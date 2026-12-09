import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "chess-app",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    logs: {
      enabled: false
    }
  },
  exports: {
    ChessGame: exports.durableObject({
      storage: "sqlite"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  CHESS: bindings.durableObject({
    worker,
    exportName: "ChessGame"
  }),
  ASSETS: bindings.assets()
};

export default defineConfig({
  worker: { ...worker, env }
});
