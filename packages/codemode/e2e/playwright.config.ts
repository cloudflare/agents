import { defineConfig } from "@playwright/test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cfDevWebServer } from "../../../scripts/e2e/cf-dev";

/**
 * Deterministic codemode e2e suite. Drives only `executor.spec.ts`, which POSTs
 * raw code to /execute and /mcp/execute and never touches Workers AI, against
 * `fixtures/e2e` without its `AI` binding. It boots offline/instantly and needs
 * no Cloudflare credentials. The Workers-AI specs (codemode.spec.ts via /run and
 * llm-codemode.spec.ts via /run-multi) run in playwright.llm.config.ts. Mirrors
 * the ai-chat e2e split.
 */
const PORT = 8798;
const e2eDir = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(e2eDir, "../fixtures/e2e");

export default defineConfig({
  testDir: e2eDir,
  testMatch: "executor.spec.ts",
  timeout: 60_000,
  // Hard wall-clock cap so a hang fails WITH a Playwright report instead of being
  // silently killed by a CI job's hard cancel, which produces no actionable
  // output. Mirrors the ai-chat e2e config.
  globalTimeout: 15 * 60_000,
  // No retries: a failure is a bug in the product or the test.
  retries: 0,
  workers: 1,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`
  },
  webServer: {
    ...cfDevWebServer({ fixtureDir, port: PORT }),
    timeout: 30_000
  }
});
