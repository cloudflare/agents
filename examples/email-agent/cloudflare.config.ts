import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "agents-email-agent",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/api/*"]
  },
  exports: {
    EmailServiceAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      // Set in .env for local development (see .env.example).
      EMAIL_SECRET: bindings.secret(),
      EMAIL_FROM: bindings.text("mailbox-7f3a@example.com"),
      EMAIL: bindings.sendEmail({
        dev: {
          remote: true
        }
      }),
      EmailServiceAgent: bindings.durableObject({
        worker,
        exportName: "EmailServiceAgent"
      })
    }
  }
});
