import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { stripNodeModulesSourceMapReferences } from "../../scripts/vitest/strip-node-modules-source-map-references";
import { defineConfig } from "vitest/config";

// Durable-runtime e2e tests: a real DO host spawns the CodemodeRuntime facet
// and runs code in a real sandbox. Kept in its own project because it needs a
// wrangler config with Durable Object bindings (the default src/tests config
// has none).
export default defineConfig({
  plugins: [
    stripNodeModulesSourceMapReferences(),
    cloudflareTest({
      config: "./src/runtime-tests/cloudflare.config.ts"
    })
  ],
  test: {
    name: "runtime",
    retry: 0,
    include: ["src/runtime-tests/**/*.test.ts"]
  }
});
