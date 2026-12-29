import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { bindings } from "cf/config";
import { defineConfig } from "vite";

// The production Worker (../cloudflare.config.ts) with the test entrypoint, so
// the two can't drift. ./harness.ts runs it from the package root. The Worker
// keeps its name, because its own Durable Object bindings refer to it.
export default defineConfig({
  plugins: [
    agents(),
    react(),
    cloudflare({
      config: ({ worker, ...config }) => {
        const { GITHUB_AUTH: _, ...env } = worker.env ?? {};
        return {
          ...config,
          worker: {
            ...worker,
            entrypoint: "tests-e2e/worker.ts",
            assets: {
              runWorkerFirst: ["/thread/*", "/agents/*", "/api/*", "/__test/*"]
            },
            env: {
              ...env,
              LOCAL_DEV: bindings.text("1"),
              PUBLIC_BASE_URL: bindings.text("http://127.0.0.1:8799")
            }
          }
        };
      },
      // The harness seeds the R2 bucket in the same directory.
      persistState: { path: "tests-e2e/.cloudflare/state" },
      remoteBindings: false,
      inspectorPort: false,
      types: { generate: false }
    })
  ]
});
