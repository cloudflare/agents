/**
 * E2E test: a fiber recovery hook that kills the isolate before any I/O.
 *
 * The scan marks a managed fiber `interrupted` before running the hook. If
 * the hook resets the object before the mark is committed, the mark rolls
 * back, startup runs the hook again, and the agent fails every request.
 * The scan syncs storage before the hook so the mark sticks.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";
import { callAgentByPath } from "./recovery-helpers";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18826
});

const AGENT_PATH = "/agents/aborting-recovery-hook-agent/aborting-hook-e2e";
const PLAIN_AGENT_PATH =
  "/agents/aborting-recovery-hook-agent/aborting-plain-e2e";

describe("aborting recovery hook e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("marks the fiber interrupted once and keeps serving requests", async () => {
    await server.start();
    // The hook logs a line each time it runs; storage would roll back.
    // Count over the whole output, so a marker split across chunks counts.
    const hookRuns = () =>
      server.stdout().split("[aborting-hook] ran").length - 1;

    const fiberId = (await callAgentByPath(
      server,
      AGENT_PATH,
      "startAbortingFiber"
    )) as string;

    // The body aborts, the recovery wake fires, the hook aborts again.
    let status: string | null = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(1000);
      try {
        status = (await callAgentByPath(server, AGENT_PATH, "fiberStatus", [
          fiberId
        ])) as string | null;
      } catch {
        status = null;
      }
      if (status === "interrupted") break;
    }
    expect(status).toBe("interrupted");

    // The hook ran, and it is not run again on later startups: the count
    // stays put while requests keep being served.
    // stdout can trail the status reply, so wait for the marker.
    for (let attempt = 0; attempt < 20 && hookRuns() === 0; attempt++) {
      await sleep(250);
    }
    expect(hookRuns()).toBeGreaterThanOrEqual(1);
    const runs = hookRuns();
    await sleep(5000);
    expect(
      await callAgentByPath(server, AGENT_PATH, "fiberStatus", [fiberId])
    ).toBe("interrupted");
    expect(hookRuns()).toBe(runs);
  });

  it("gives up on a plain fiber whose recovery hook keeps killing the isolate", async () => {
    await server.start();
    const hookRuns = () =>
      server.stdout().split("[aborting-hook] ran").length - 1;

    await callAgentByPath(server, PLAIN_AGENT_PATH, "startAbortingPlainFiber");

    // Each wake runs the hook, which kills the isolate. After the crash
    // budget the row is dropped and requests are served again.
    let rows: number | null = null;
    for (let attempt = 0; attempt < 60; attempt++) {
      await sleep(1000);
      try {
        rows = (await callAgentByPath(
          server,
          PLAIN_AGENT_PATH,
          "runRowCount"
        )) as number;
      } catch {
        rows = null;
      }
      if (rows === 0 && hookRuns() > 0) break;
    }
    expect(rows).toBe(0);
    for (let attempt = 0; attempt < 20 && hookRuns() === 0; attempt++) {
      await sleep(250);
    }
    expect(hookRuns()).toBeGreaterThanOrEqual(1);
    // At most the crash budget (3); a log line can be lost with the
    // isolate, so fewer is possible. The exact budget is pinned by the
    // workers test "drops it after the third".
    expect(hookRuns()).toBeLessThanOrEqual(3);

    const runs = hookRuns();
    await sleep(5000);
    expect(await callAgentByPath(server, PLAIN_AGENT_PATH, "runRowCount")).toBe(
      0
    );
    expect(hookRuns()).toBe(runs);
  });
});
