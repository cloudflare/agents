import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Lifecycle, LifecycleCapability } from "../../lifecycle";
import type {
  LifecycleJobContext,
  LifecycleJobOutcome,
  LifecycleJobPushOptions
} from "../../lifecycle";
import type { LongRunRoot } from "../agents/long-run";
import {
  AlarmMeter,
  describeWakes,
  measureTwoMinutes,
  SUB_AGENT_STARTS
} from "../helpers/alarm-meter";

/**
 * How often a root sets its one alarm (cloudflare/agents#4046). Cloudflare
 * warns about an object that re-arms its alarm more than 10 times in a
 * minute, and each `setAlarm()` is billed as a row written.
 */

/** Wakes, and writes, a minute that leave headroom under the warning's 10. */
const MOST_PER_MINUTE = 7;

/** Jobs whose dispatch is given by the test. */
class ScriptedJobs extends LifecycleCapability {
  constructor(
    private readonly script: (
      jobs: ScriptedJobs,
      context: LifecycleJobContext
    ) => Promise<LifecycleJobOutcome> | LifecycleJobOutcome
  ) {
    super("alarm-rearms-probe");
  }

  onJob(
    context: LifecycleJobContext
  ): Promise<LifecycleJobOutcome> | LifecycleJobOutcome {
    return this.script(this, context);
  }

  push(options: LifecycleJobPushOptions) {
    return this.lifecycle.jobs.push(options);
  }

  reschedule(id: string, time: number) {
    return this.lifecycle.jobs.reschedule(id, time);
  }

  cancel(id: string) {
    return this.lifecycle.jobs.cancel(id);
  }
}

/** Run `test` on a started Lifecycle whose alarm is metered. */
async function withWarmLifecycle(
  script: ConstructorParameters<typeof ScriptedJobs>[0],
  test: (jobs: ScriptedJobs, meter: AlarmMeter) => Promise<void>
): Promise<void> {
  const stub = env.CapabilityHarnessObject.getByName(crypto.randomUUID());
  await runInDurableObject(stub, async (instance, state) => {
    const jobs = new ScriptedJobs(script);
    const lifecycle = new Lifecycle(instance).use(jobs);
    const meter = new AlarmMeter(state.storage, () => lifecycle.alarm());
    try {
      await lifecycle.start();
      await test(jobs, meter);
    } finally {
      meter.restoreClock();
    }
  });
}

describe("one warm alarm pass", () => {
  it("writes the alarm once when its job reschedules itself", async () => {
    await withWarmLifecycle(
      () => ({ rescheduleAt: Date.now() + 10_000 }),
      async (jobs, meter) => {
        await jobs.push({ id: "poll", fn: "tick", time: Date.now() + 10_000 });
        meter.reset();
        await meter.pass(10_500);
        console.log(describeWakes("job that reschedules itself", meter));

        expect(meter.wakes).toHaveLength(1);
        expect(meter.alarmAt).toBeGreaterThanOrEqual(20_000 - 500);
        expect(meter.writes.length).toBeLessThanOrEqual(1);
      }
    );
  });

  it.each([5_000, 60_000])(
    "writes the alarm once when nothing is due and the next job is %i ms away",
    async (delayMs) => {
      await withWarmLifecycle(
        () => undefined,
        async (jobs, meter) => {
          await jobs.push({ id: "a", fn: "tick", time: Date.now() + delayMs });
          meter.reset();
          await meter.fire();
          console.log(describeWakes(`nothing due, next +${delayMs}`, meter));

          expect(meter.wakes[0].due).toEqual([]);
          expect(meter.alarmAt).not.toBeNull();
          expect(meter.writes.length).toBeLessThanOrEqual(1);
        }
      );
    }
  );

  it("writes the alarm once when its job changes other jobs", async () => {
    await withWarmLifecycle(
      async (jobs) => {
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
        return { rescheduleAt: Date.now() + 10_000 };
      },
      async (jobs, meter) => {
        await jobs.push({ id: "a", fn: "tick", time: Date.now() + 10_000 });
        meter.reset();
        await meter.pass(10_500);
        console.log(describeWakes("job that makes 4 queue changes", meter));

        expect(meter.wakes).toHaveLength(1);
        expect(meter.writes.length).toBeLessThanOrEqual(1);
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
        let measured: { wakes: number; writes: number };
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

        // Each run is still looked at every 10 s.
        expect(measured.wakes).toBeGreaterThanOrEqual(6);
        expect
          .soft(measured.wakes, "wakes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
        expect
          .soft(measured.writes, "alarm writes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
      });
    },
    30_000
  );
});
