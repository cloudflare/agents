import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-observability-pi-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts"
  }
});
