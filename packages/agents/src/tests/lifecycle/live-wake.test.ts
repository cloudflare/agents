import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  isLiveWake,
  LIVE_WAKE_MS,
  liveWakePhase,
  nextLiveWake
} from "../../lifecycle/live-wake";
import type { LongRunRoot } from "../agents/long-run";

describe("the live wake grid", () => {
  it("puts the next live wake after now, at most one interval away", () => {
    const start = 1_798_600_000_000;
    for (const phase of [0, 1, 4_321, LIVE_WAKE_MS - 1]) {
      const point = nextLiveWake(phase, start);
      expect(isLiveWake(phase, point)).toBe(true);
      // Every offset from a point: on it, just after it, just before the next.
      for (const offset of [0, 1, 4_500, LIVE_WAKE_MS - 1]) {
        expect(nextLiveWake(phase, point + offset)).toBe(point + LIVE_WAKE_MS);
      }
      expect(isLiveWake(phase, point + 1)).toBe(false);
    }
  });

  it("gives trees with different roots different phases", () => {
    const phases = Array.from({ length: 100 }, (_, i) =>
      liveWakePhase(`ChatAgent:user-${i}`)
    );
    for (const phase of phases) {
      expect(phase).toBeGreaterThanOrEqual(0);
      expect(phase).toBeLessThan(LIVE_WAKE_MS);
    }
    // Similar names spread over the interval instead of bunching up.
    expect(new Set(phases).size).toBeGreaterThan(90);
    const byThird = [0, 1, 2].map(
      (third) =>
        phases.filter((p) => Math.floor((3 * p) / LIVE_WAKE_MS) === third)
          .length
    );
    expect(Math.min(...byThird)).toBeGreaterThan(15);
  });

  it("puts a root's run and its sub-agent's run on one grid", async () => {
    const name = crypto.randomUUID();
    const stub = env.LongRunRoot.getByName(name);
    await runInDurableObject(stub, async (root: LongRunRoot, state) => {
      await root.startRun();
      await root.startFacetRun("s1");
      const wakes = state.storage.sql
        .exec<{ id: string; time: number }>(
          "SELECT id, time FROM cf_agents_jobs ORDER BY id"
        )
        .toArray();
      root.endRun();
      await root.endFacetRun("s1");

      expect(wakes.map(({ id }) => id.replace(/:.*/, ""))).toEqual([
        "facet",
        "task"
      ]);
      const phase = liveWakePhase(`LongRunRoot:${name}`);
      for (const { time } of wakes) expect(isLiveWake(phase, time)).toBe(true);
    });
  });
});
