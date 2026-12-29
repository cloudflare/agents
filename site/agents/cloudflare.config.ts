import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/server/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "agents-site",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    assets: {
      runWorkerFirst: ["/agents/*", "/mcp"]
    },
    env: {
      DOCS_KV: bindings.kv({ id: "c438ca2bb9d84bbabb45ae5ca29dcce5" }),
      // Optional: avoids GitHub's rate limit. Declared so that `cf dev` passes
      // it on from .env. The deployed Worker keeps the secret it already has.
      GITHUB_TOKEN: mode === "development" && bindings.secret()
    }
  }
}));
