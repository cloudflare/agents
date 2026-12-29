import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "webmcp-starter",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/server.ts",
    assets: {
      notFoundHandling: "single-page-application"
    }
  }
});
