import { defineConfig } from "@playwright/test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cfDevWebServer } from "../../../scripts/e2e/cf-dev";

/**
 * Workers-AI codemode e2e suite — exercises the full LLM pipeline (user prompt →
 * model generates code → DynamicWorkerExecutor → sandboxed Worker → tool
 * dispatch → result) for codemode.spec.ts (/run) and llm-codemode.spec.ts
 * (/run-multi, /types/multi).
 *
 * Split out from the deterministic suite (playwright.config.ts) because it
 * requires the remote `AI` binding (`fixtures/e2e` in mode `live`) and a
 * healthy Workers AI edge connection. Real-model latency/flakiness is bounded by a hard
 * `globalTimeout` so this job can never silently run to a CI job's hard cancel.
 * Mirrors the ai-chat playwright.llm.config.ts.
 */
const PORT = 8799;
const e2eDir = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(e2eDir, "../fixtures/e2e");

export default defineConfig({
  testDir: e2eDir,
  testMatch: ["codemode.spec.ts", "llm-codemode.spec.ts"],
  // Real model turns are slower than the deterministic executor specs.
  timeout: 90_000,
  globalTimeout: 15 * 60_000,
  // No retries: a spec that fails because the model worded something
  // differently asserts on the wrong thing and is fixed, not retried.
  retries: 0,
  workers: 1,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`
  },
  webServer: {
    ...cfDevWebServer({ fixtureDir, port: PORT, mode: "live" }),
    // Wait for the worker to actually serve — i.e. once the remote `AI`
    // connection is established and `cf dev` is past "Establishing remote
    // connection...". A port-only check would race ahead and every spec would
    // fail before the remote binding is ready.
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000
  }
});
