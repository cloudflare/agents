import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { exposeWorkerdGC } from "../../../../scripts/vitest/expose-workerd-gc";
import { stripNodeModulesSourceMapReferences } from "../../../../scripts/vitest/strip-node-modules-source-map-references";
import { defineConfig } from "vitest/config";

const testsDir = import.meta.dirname;

// Memory tests force a full GC to prove evicted objects are released.
exposeWorkerdGC();

export default defineConfig({
  resolve: {
    dedupe: ["vitest"]
  },
  plugins: [
    stripNodeModulesSourceMapReferences(),
    agents(),
    cloudflareTest({
      wrangler: {
        configPath: path.join(testsDir, "wrangler.jsonc")
      }
    })
  ],
  test: {
    name: "workers",
    retry: 0,
    // A test that reaches its end without one assertion fails: it proves
    // nothing, and reads as coverage.
    expect: { requireAssertions: true },
    include: [path.join(testsDir, "**/*.test.ts")],
    setupFiles: [path.join(testsDir, "setup.ts")],
    testTimeout: 10000,
    // Under the full parallel matrix, tearing down the workers-pool isolates can
    // overrun vitest's 10s default and surface as "Worker exited unexpectedly"
    // (an infra teardown race, not a test failure that `retry` can catch). Give
    // the pool room to terminate cleanly so a slow teardown can't red an
    // otherwise-green run.
    teardownTimeout: 60_000,
    deps: {
      optimizer: {
        ssr: {
          include: ["ajv"]
        }
      }
    }
  }
});
