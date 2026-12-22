import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "mcp-worker",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/server.ts",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/mcp"]
    }
  }
});
