import { bindings, defineConfig, exports } from "cf/config";

const name = "codemode-e2e";

/**
 * The deterministic suite (`e2e/playwright.config.ts`) POSTs raw code to
 * /execute and /mcp/execute and never touches Workers AI, so the default mode
 * has no `AI` binding: a remote binding makes `cf dev` open a remote proxy
 * session at startup, which needs Cloudflare credentials. The Workers AI
 * suite (`e2e/playwright.llm.config.ts`) runs `cf dev --mode live`.
 */
export default defineConfig(({ mode }) => ({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      AI: mode === "live" && bindings.ai({ dev: { remote: true } }),
      CodemodeAgent: bindings.durableObject({
        worker: name,
        exportName: "CodemodeAgent"
      }),
      LOADER: bindings.workerLoader()
    },
    exports: { CodemodeAgent: exports.durableObject({ storage: "sqlite" }) }
  }
}));
