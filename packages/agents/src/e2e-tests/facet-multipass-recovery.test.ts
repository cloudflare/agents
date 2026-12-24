/**
 * E2E test: multi-pass fiber recovery for a sub-agent (facet).
 *
 * A facet has no alarm of its own: the root holds one wake job for the facet
 * and drives the facet's due jobs from its alarm, pass after pass, while the
 * child still has fibers to recover. A tiny child scan deadline forces
 * several passes. Covers the gap that the root-DO recovery
 * tests don't exercise the facet recovery path under multi-pass churn.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";
import { callAgentByPath } from "./recovery-helpers";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18824
});

const PARENT_NAME = "facet-multipass-e2e";
const PARENT_PATH = `/agents/facet-recovery-parent/${PARENT_NAME}`;
const CHILD_NAME = "facet-child";
const FIBER_COUNT = 20;

type ChildScanStatus = {
  runCount: number;
  hookCount: number;
  distinctRecovered: number;
  scanDeadlineExceededCount: number;
};

async function getChildStatus(): Promise<ChildScanStatus> {
  return (await callAgentByPath(server, PARENT_PATH, "getChildScanStatus", [
    CHILD_NAME
  ])) as ChildScanStatus;
}

describe("facet multi-pass recovery e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("recovers every facet-child fiber across multiple parent-driven passes", async () => {
    await server.start();

    await callAgentByPath(server, PARENT_PATH, "startChildManyFibers", [
      CHILD_NAME,
      FIBER_COUNT,
      30
    ]);
    await sleep(3500);

    const before = await getChildStatus();
    expect(before.runCount).toBe(FIBER_COUNT);
    expect(before.hookCount).toBe(0);

    // SIGKILL the whole isolate (parent + facet) and restart against the same
    // persist dir. The parent alarm re-drives the child's recovery.
    await server.restart();

    let sawDeadlineYield = false;
    let fullyRecovered = false;
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      let status: ChildScanStatus;
      try {
        status = await getChildStatus();
      } catch {
        continue;
      }
      console.log(
        `[test] poll ${i + 1}: child runCount=${status.runCount}, ` +
          `distinctRecovered=${status.distinctRecovered}, ` +
          `scanDeadlineExceeded=${status.scanDeadlineExceededCount}`
      );
      if (status.scanDeadlineExceededCount >= 1) sawDeadlineYield = true;
      if (status.runCount === 0 && status.distinctRecovered === FIBER_COUNT) {
        fullyRecovered = true;
        break;
      }
    }

    // The child scan yielded at least once (proof it took multiple passes) and
    // the parent-driven recovery eventually drained every child fiber.
    expect(sawDeadlineYield).toBe(true);
    expect(fullyRecovered).toBe(true);

    const final = await getChildStatus();
    expect(final.runCount).toBe(0);
    expect(final.distinctRecovered).toBe(FIBER_COUNT);
    expect(final.hookCount).toBe(FIBER_COUNT);
  });
});
