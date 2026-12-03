import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "workflows-demo",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    TaskAgent: exports.durableObject({
      storage: "sqlite"
    }),
    TaskProcessingWorkflow: exports.workflow({
      name: "task-processing-workflow"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  TaskAgent: bindings.durableObject({
    worker,
    exportName: "TaskAgent"
  }),
  TASK_WORKFLOW: bindings.workflow({
    name: "task-processing-workflow",
    worker,
    exportName: "TaskProcessingWorkflow"
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
