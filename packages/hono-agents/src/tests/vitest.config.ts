import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { stripNodeModulesSourceMapReferences } from "../../../../scripts/vitest/strip-node-modules-source-map-references";
import { defineConfig } from "vitest/config";

const testsDir = import.meta.dirname;

export default defineConfig({
  plugins: [
    stripNodeModulesSourceMapReferences(),
    cloudflareTest({
      config: path.join(testsDir, "cloudflare.config.ts")
    })
  ],
  test: {
    name: "hono-agents-workers",
    include: [path.join(testsDir, "**/*.test.ts")]
  }
});
