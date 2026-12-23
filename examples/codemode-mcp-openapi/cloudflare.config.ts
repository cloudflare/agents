import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "codemode-mcp-openapi",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/server.ts",
    env: {
      LOADER: bindings.workerLoader()
    }
  }
});
