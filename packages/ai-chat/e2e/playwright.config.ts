import { defineConfig } from "@playwright/test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cfDevWebServer } from "../../../scripts/e2e/cf-dev";

/**
 * Deterministic ai-chat e2e suite — the gating, always-green signal.
 *
 * These specs drive only mock agents (no Workers AI), so they run against
 * `fixtures/playwright` without its `AI` binding, which boots offline and
 * instantly. The
 * Workers-AI specs (llm/client-tools/on-stream-end) live in
 * `playwright.llm.config.ts`, which keeps the real remote `ai` binding. Keeping
 * the two apart means a slow/flaky Workers-AI edge connection can never sink the
 * deterministic suite — the failure mode that was canceling the nightly job at
 * its 30-minute ceiling.
 */
const PORT = 8799;
const e2eDir = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(e2eDir, "../fixtures/playwright");

export default defineConfig({
  testDir: e2eDir,
  testMatch: [
    "chat.spec.ts",
    "data-parts.spec.ts",
    "error-recovery.spec.ts",
    "persistence-features.spec.ts",
    "resume-none.spec.ts"
  ],
  timeout: 30_000,
  // Hard wall-clock cap so a bad run fails WITH a report well before the CI job's
  // 30-minute hard cancel (which produces no actionable output). Deterministic
  // specs are fast, so 10 minutes is generous headroom.
  globalTimeout: 10 * 60_000,
  // No retries: a failure is a bug in the product or the test.
  retries: 0,
  workers: 1, // Sequential — single dev server
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`
  },
  webServer: {
    ...cfDevWebServer({ fixtureDir, port: PORT }),
    // Wait for the worker to actually serve, not just for the port to open.
    url: `http://localhost:${PORT}/__health`,
    reuseExistingServer: !process.env.CI,
    // Surface boot logs in CI so a startup failure is diagnosable.
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000
  }
});
