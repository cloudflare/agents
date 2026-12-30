import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { nextLiveWake } from "../../lifecycle/live-wake";
import type { LongRunRoot } from "../agents/long-run";
import { withScriptedLifecycle } from "../helpers/scripted-lifecycle";
import {
  AlarmMeter,
  describeWakes,
  measureTwoMinutes,
  SUB_AGENT_STARTS,
  type TwoMinutes
} from "../helpers/alarm-meter";

/**
 * How often a root sets its one alarm (cloudflare/agents#4046). Cloudflare
 * warns about an object that re-arms its alarm more than 10 times in a
 * minute, and each `setAlarm()` is billed as a row written.
 */

/** Wakes, and writes, a minute that leave headroom under the warning's 10. */
const MOST_PER_MINUTE = 7;

describe("one warm alarm pass", () => {
  it("writes the alarm once when it drives a live wake", async () => {
    await withScriptedLifecycle(
      ({ phase }) => ({
        rescheduleAt: nextLiveWake(phase, Date.now())
      }),
      async ({ jobs, meter, phase }) => {
        // Far enough ahead that setting up for it does not pass it.
        const time = nextLiveWake(phase, Date.now() + 1_000);
        await jobs.push({ id: "live", fn: "tick", time });
        meter.reset();
        await meter.pass(time - Date.now());
        console.log(describeWakes("live wake", meter));

        expect(meter.wakes).toHaveLength(1);
        expect(meter.alarmAt).toBe(meter.wakes[0].scheduled + 9_000);
        expect(meter.writes).toHaveLength(1);
      }
    );
  });

  it("writes the alarm twice when it drives an ordinary job", async () => {
    await withScriptedLifecycle(
      () => ({ rescheduleAt: Date.now() + 20_000 }),
      async ({ jobs, meter }) => {
        await jobs.push({ id: "poll", fn: "tick", time: Date.now() + 10_000 });
        meter.reset();
        await meter.pass(10_500);
        console.log(describeWakes("ordinary job", meter));

        expect(meter.wakes).toHaveLength(1);
        // Its fallback, then the job's next time.
        expect(meter.writes).toHaveLength(2);
        expect(meter.alarmAt).toBeGreaterThanOrEqual(29_500);
      }
    );
  });

  it.each([5_000, 60_000])(
    "writes the alarm once when nothing is due and the next job is %i ms away",
    async (delayMs) => {
      await withScriptedLifecycle(
        () => {},
        async ({ jobs, meter }) => {
          const time = Date.now() + delayMs;
          await jobs.push({ id: "a", fn: "tick", time });
          meter.reset();
          const armed = meter.alarmAt;
          await meter.fire();
          console.log(describeWakes(`nothing due, next +${delayMs}`, meter));

          expect(meter.wakes[0].due).toEqual([]);
          expect(meter.alarmAt).toBe(armed);
          expect(meter.wakes[0].writes).toHaveLength(1);
        }
      );
    }
  );

  it("adds no alarm write for the queue changes its job makes", async () => {
    await withScriptedLifecycle(
      async ({ jobs }) => {
        const later = Date.now() + 60_000;
        const changes = [
          () => jobs.push({ id: "b", fn: "tick", time: later }),
          () => jobs.push({ id: "c", fn: "tick", time: later + 1_000 }),
          () => jobs.reschedule("b", later + 2_000),
          () => jobs.cancel("c")
        ];
        for (const change of changes) {
          await change();
          // The clock moves on between changes, as it does for real work.
          await new Promise((resolve) => setTimeout(resolve, 3));
        }
        return { rescheduleAt: Date.now() + 20_000 };
      },
      async ({ jobs, meter }) => {
        await jobs.push({ id: "a", fn: "tick", time: Date.now() + 10_000 });
        meter.reset();
        await meter.pass(10_500);
        console.log(describeWakes("job that makes 4 queue changes", meter));

        expect(meter.wakes).toHaveLength(1);
        expect(meter.writes).toHaveLength(2);
      }
    );
  });
});

describe("a Task run that stays running for two minutes", () => {
  it.each(SUB_AGENT_STARTS)(
    "wakes the root at most 7 times a minute with $title",
    async ({ title, starts }) => {
      const stub = env.LongRunRoot.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (root: LongRunRoot, state) => {
        const meter = new AlarmMeter(state.storage, () => root.alarm());
        const names = starts.map((_, index) => `s${index + 1}`);
        let measured: TwoMinutes;
        try {
          await root.startRun();
          measured = await measureTwoMinutes(
            `Task run, ${title}`,
            meter,
            starts,
            (index) => root.startFacetRun(names[index])
          );
        } finally {
          root.endRun();
          for (const name of names) await root.endFacetRun(name);
          meter.restoreClock();
        }

        // One wake for every run there is, every 9 s.
        expect(measured.gaps).toEqual([9_000]);
        expect
          .soft(measured.wakes, "wakes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
        expect
          .soft(measured.writes, "alarm writes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
        expect
          .soft(
            measured.counted,
            "wakes Cloudflare counts in the busiest minute"
          )
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
      });
    },
    30_000
  );
});
