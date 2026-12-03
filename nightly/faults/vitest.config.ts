import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The hook test mounts React: one copy for it and for the packages' hooks.
  resolve: { dedupe: ["react", "react-dom"] },
  test: {
    name: "nightly-faults",
    include: [
      path.join(import.meta.dirname, "faults.test.ts"),
      // The real hook in jsdom against the same deployment.
      path.join(import.meta.dirname, "hook.test.ts")
    ],
    globalSetup: [path.join(import.meta.dirname, "deploy.ts")],
    // No retries: a failure is a bug in the product or the scenario.
    retry: 0,
    // Scenarios wait out stalls, backoffs and recoveries on a live Worker.
    testTimeout: 240_000,
    // Scenarios run against the deployment at once, each in its own room.
    maxConcurrency: 8
  }
});
