/**
 * E2E test: scan-deadline yield (fiberRecoveryScanDeadlineMs →
 * scan_deadline_exceeded).
 *
 * ScanDeadlineAgent starts MANY orphaned unmanaged fibers and sets a tiny
 * `fiberRecoveryScanDeadlineMs` (75ms). Each recovery hook does a little work
 * (~25ms), so a single alarm pass cannot drain the whole batch — the scan
 * yields partway (emitting `scan_deadline_exceeded`) and resumes on the next
 * alarm. Across passes every fiber is eventually recovered with no starvation.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";
import { callAgentByPath } from "./recovery-helpers";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18821
});

const AGENT_NAME = "scan-deadline-e2e";
const AGENT_PATH = `/agents/scan-deadline-agent/${AGENT_NAME}`;
const FIBER_COUNT = 20;

type ScanStatus = {
  runCount: number;
  hookCount: number;
  distinctRecovered: number;
  scanDeadlineExceededCount: number;
};

async function getStatus(): Promise<ScanStatus> {
  return (await callAgentByPath(
    server,
    AGENT_PATH,
    "getScanStatus"
  )) as ScanStatus;
}

describe("scan-deadline yield e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("yields partway through a large batch then eventually recovers every fiber", async () => {
    await server.start();

    // Start many long-running unmanaged fibers and let them checkpoint.
    await callAgentByPath(server, AGENT_PATH, "startManyFibers", [
      FIBER_COUNT,
      30
    ]);
    await sleep(3500);

    const before = await getStatus();
    expect(before.runCount).toBe(FIBER_COUNT);
    expect(before.hookCount).toBe(0);

    await server.restart();

    // Poll until every orphan is recovered. Track whether the scan ever
    // yielded (scan_deadline_exceeded) — proof that one pass did not drain
    // the whole batch.
    let sawDeadlineYield = false;
    let fullyRecovered = false;

    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      let status: ScanStatus;
      try {
        status = await getStatus();
      } catch {
        continue;
      }
      console.log(
        `[test] poll ${i + 1}: runCount=${status.runCount}, ` +
          `distinctRecovered=${status.distinctRecovered}, ` +
          `scanDeadlineExceeded=${status.scanDeadlineExceededCount}`
      );

      if (status.scanDeadlineExceededCount >= 1) {
        sawDeadlineYield = true;
      }

      if (status.runCount === 0 && status.distinctRecovered === FIBER_COUNT) {
        fullyRecovered = true;
        break;
      }
    }

    expect(sawDeadlineYield).toBe(true);
    expect(fullyRecovered).toBe(true);

    // Final state: no orphan rows, all fibers recovered exactly once (no
    // double-recovery, no starvation).
    const final = await getStatus();
    expect(final.runCount).toBe(0);
    expect(final.distinctRecovered).toBe(FIBER_COUNT);
    expect(final.hookCount).toBe(FIBER_COUNT);
    expect(final.scanDeadlineExceededCount).toBeGreaterThanOrEqual(1);
  });
});
