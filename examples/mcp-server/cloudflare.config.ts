import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "mcp-server",
    compatibilityDate: "2026-06-11",
    entrypoint,
    observability: {
      logs: {
        enabled: true
      },
      traces: {
        enabled: true
      }
    }
  }
});
