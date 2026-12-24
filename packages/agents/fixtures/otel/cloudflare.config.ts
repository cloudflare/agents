import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-otel-runtime-test",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: { KV: bindings.kv() },
    observability: { traces: { enabled: true, headSamplingRate: 1 } }
  }
});
