import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "basic-openai-cloudflare-agent",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  exports: {
    MyAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      MyAgent: bindings.durableObject({
        worker,
        exportName: "MyAgent"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      })
    }
  }
});
