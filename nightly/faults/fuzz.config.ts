import path from "node:path";
import { defineConfig } from "vitest/config";

const minutes = Number(process.env.FUZZ_MINUTES ?? 6);

export default defineConfig({
  test: {
    name: "nightly-fuzz",
    include: [path.join(import.meta.dirname, "fuzz.test.ts")],
    globalSetup: [path.join(import.meta.dirname, "deploy.ts")],
    // No retries: a failure is a bug in the product or the driver.
    retry: 0,
    // Every test's name, with its seed, also on a green run.
    // Naming a reporter turns off vitest's own `github-actions` one, which
    // puts failed tests in the job's annotations.
    reporters: process.env.GITHUB_ACTIONS
      ? ["verbose", "github-actions"]
      : ["verbose"],
    // Every room runs at once (the night's four and the pinned ones): the
    // fuzz time, then up to 150 s to settle and a minute for the late tab
    // and the checks.
    maxConcurrency: 8,
    testTimeout: (minutes * 60 + 300) * 1000
  }
});
