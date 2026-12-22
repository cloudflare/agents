import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "github-webhook",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  exports: {
    RepoAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      // Set in .env for local development (see .env.example).
      GITHUB_WEBHOOK_SECRET: bindings.secret(),
      RepoAgent: bindings.durableObject({
        worker,
        exportName: "RepoAgent"
      })
    }
  }
});
