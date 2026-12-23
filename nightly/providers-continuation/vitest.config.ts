import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "nightly-providers-continuation",
    include: [path.join(import.meta.dirname, "continuation.test.ts")],
    globalSetup: [path.join(import.meta.dirname, "deploy.ts")],
    // No retries: a failure is a bug in the product or the suite.
    retry: 0,
    hookTimeout: 300_000,
    // Each case is one real-model reply, cut once and continued; one at a
    // time, so a fresh deployment is not asked for several sockets at once.
    maxConcurrency: 1,
    testTimeout: 600_000
  }
});
