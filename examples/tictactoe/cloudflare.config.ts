import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "tictactoe",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  exports: {
    TicTacToe: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      // Set in .env for local development (see .env.example).
      OPENAI_API_KEY: bindings.secret(),
      TicTacToe: bindings.durableObject({
        worker,
        exportName: "TicTacToe"
      })
    }
  }
});
