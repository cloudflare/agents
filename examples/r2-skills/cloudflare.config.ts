import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "r2-skills-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    SkillsAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      SKILLS_BUCKET: bindings.r2({
        name: "agent-skills"
      }),
      SkillsAgent: bindings.durableObject({
        worker,
        exportName: "SkillsAgent"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      }),
      LOADER: bindings.workerLoader()
    }
  }
});
