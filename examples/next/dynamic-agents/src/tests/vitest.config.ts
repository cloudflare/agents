import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { stripNodeModulesSourceMapReferences } from "../../../../../scripts/vitest/strip-node-modules-source-map-references";
import { defineConfig } from "vitest/config";

const testsDir = import.meta.dirname;

export default defineConfig({
  plugins: [
    stripNodeModulesSourceMapReferences(),
    agents(),
    cloudflareTest({
      config: path.join(testsDir, "cloudflare.config.ts")
    })
  ],
  test: {
    name: "next-dynamic-agents-example",
    retry: 0,
    include: [path.join(testsDir, "**/*.test.ts")],
    setupFiles: [path.join(testsDir, "setup.ts")],
    testTimeout: 15_000
  }
});
