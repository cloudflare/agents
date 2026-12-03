import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-as-tools-tests",
    // Same compat date as the production example so partyserver 0.5.x
    // can rely on `ctx.id.name` inside alarm handlers.
    compatibilityDate: "2026-06-11",
    compatibilityFlags: [
      "nodejs_compat",
      // The Vitest plugin needs these flags on top of nodejs_compat.
      "enable_nodejs_tty_module",
      "enable_nodejs_fs_module",
      "enable_nodejs_http_modules",
      "enable_nodejs_perf_hooks_module",
      "enable_nodejs_v8_module",
      "enable_nodejs_process_v2"
    ],
    entrypoint: "worker.ts",
    env: {
      // No AI binding declared. `Researcher.startAndStream` calls
      // Workers AI for the synthesis step, but tests either avoid that
      // path entirely (TestResearcher seeds events directly) or rely on
      // production startAndStream's error path firing once synthesize
      // throws — neither needs a real AI binding. Keeping AI unbound
      // means CI doesn't depend on a Cloudflare login or Workers AI quota.
      Assistant: bindings.durableObject({
        worker: "agents-as-tools-tests",
        exportName: "Assistant"
      }),
      // Test-harness-only bindings: production only needs to export these
      // facet classes, but the Vitest plugin needs them here for ctx.exports.
      Researcher: bindings.durableObject({
        worker: "agents-as-tools-tests",
        exportName: "Researcher"
      }),
      Planner: bindings.durableObject({
        worker: "agents-as-tools-tests",
        exportName: "Planner"
      })
    },
    exports: {
      // Addressed as facets of `Assistant` in the Worker; declared here only
      // because cf needs every bound class under exports. The host owns
      // the SQLite store at runtime.
      Researcher: exports.durableObject({ storage: "sqlite" }),
      Planner: exports.durableObject({ storage: "sqlite" }),
      Assistant: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
