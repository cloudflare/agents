import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "think-workflows-example",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  exports: {
    ReportAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ReportWorkflow: exports.workflow({
      name: "report-workflow"
    })
  }
});

// Built outside defineConfig: inside it, contextual typing widens each
// exportName to the union of all exports.
const env = {
  ReportAgent: bindings.durableObject({
    worker,
    exportName: "ReportAgent"
  }),
  REPORT_WORKFLOW: bindings.workflow({
    name: "report-workflow",
    worker,
    exportName: "ReportWorkflow"
  }),
  AI: bindings.ai({
    dev: {
      remote: true
    }
  })
};

export default defineConfig({
  worker: { ...worker, env }
});
