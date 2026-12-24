import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "next-models",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/index.ts",
    observability: {
      enabled: true
    },
    env: {
      AI: bindings.ai({ dev: { remote: true } })
    }
  }
});
