import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "mcp-elicitation-mrtr-demo",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/index.ts",
    observability: {
      logs: {
        enabled: true
      }
    }
  }
});
