import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isLiveWake,
  liveWakePhase,
  nextLiveWake
} from "../../lifecycle/live-wake";
import { LongRunRoot } from "../agents/long-run";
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

type HeldFiber = {
  root: LongRunRoot;
  meter: AlarmMeter;
  storage: DurableObjectStorage;
  phase: number;
};

/** For each Task run with a wake, whether the wake is a live wake. */
function taskWakesOnGrid({ storage, phase }: HeldFiber): boolean[] {
  return storage.sql
    .exec<{ time: number }>(
      "SELECT time FROM cf_agents_jobs WHERE id LIKE 'task:%'"
    )
    .toArray()
    .map(({ time }) => isLiveWake(phase, time));
}

/** Start a fiber on a root of its own, and give it back with its meter. */
async function withHeldFiber(
  options: { keepAliveIntervalMs?: number },
  test: (held: HeldFiber) => Promise<void>
): Promise<void> {
  LongRunRoot.options = options;
  const name = crypto.randomUUID();
  const stub = env.LongRunRoot.getByName(name);
  await runInDurableObject(stub, async (root: LongRunRoot, { storage }) => {
    const meter = new AlarmMeter(storage, () => root.alarm());
    const phase = liveWakePhase(`LongRunRoot:${name}`);
    try {
      // Midway between two live wakes: how the claim's end and the live wakes
      // fall together depends on it.
      meter.skip(nextLiveWake(phase, Date.now()) + 4_500 - Date.now());
      await root.startHeldFiber();
      await test({ root, meter, storage, phase });
    } finally {
      root.endRun();
      meter.restoreClock();
    }
  });
}

describe("a fiber that stays running for two minutes", () => {
  afterEach(() => {
    LongRunRoot.options = {};
  });

  // `keepAliveIntervalMs` is how long a fiber's claim lasts. One no longer
  // than the live wake interval is the fiber's only wake, at the rate asked
  // for; a longer one adds nothing to the live wakes.
  it.each([
    { keepAliveIntervalMs: 30_000, most: 7 },
    { keepAliveIntervalMs: 12_000, most: 7 },
    { keepAliveIntervalMs: 9_500, most: 7 },
    { keepAliveIntervalMs: 9_000, most: 7 },
    { keepAliveIntervalMs: 6_000, most: 10 },
    { keepAliveIntervalMs: 5_000, most: 12 }
  ])(
    "wakes its object at most $most times a minute with keepAliveIntervalMs $keepAliveIntervalMs",
    async ({ keepAliveIntervalMs, most }) => {
      await withHeldFiber({ keepAliveIntervalMs }, async (held) => {
        // Set at its start: the claim's end, off the grid, for a short one.
        expect(taskWakesOnGrid(held)).toEqual([keepAliveIntervalMs > 9_000]);
        const { meter } = held;
        const { wakes } = await measureTwoMinutes(
          `fiber, keepAliveIntervalMs ${keepAliveIntervalMs}`,
          meter,
          [],
          async () => {}
        );
        expect(wakes).toBeLessThanOrEqual(most);
        // No pass sets the alarm past the claim, or past the next live wake.
        const longest = Math.min(keepAliveIntervalMs, 9_000);
        const ahead = meter.wakes.map(({ writes }) => {
          const { at, to } = writes.at(-1)!;
          return to! - at;
        });
        expect(Math.max(...ahead)).toBeLessThanOrEqual(longest);
      });
    }
  );

  it("keeps its wake on the grid whenever in its claim it is joined", async () => {
    await withHeldFiber({}, async (held) => {
      const { root, meter } = held;
      const wakes = new Set<boolean>();
      // At each second of four claims, joining it sets the wake anew.
      for (let second = 0; second < 120; second++) {
        await meter.pass(1_000);
        await root.rejoinHeldFiber();
        for (const onGrid of taskWakesOnGrid(held)) wakes.add(onGrid);
      }
      expect([...wakes]).toEqual([true]);
    });
  });
});

describe("the backlog warning", () => {
  /** How often `run` made the driver warn about a backlog of due jobs. */
  async function backlogWarnings(run: () => Promise<void>): Promise<number> {
    const warn = vi.spyOn(console, "warn");
    try {
      await run();
      return warn.mock.calls.filter(([message]) =>
        String(message).includes("in a single alarm cycle")
      ).length;
    } finally {
      warn.mockRestore();
    }
  }

  it("is not given for 10 runs woken together", async () => {
    const stub = env.LongRunRoot.getByName(crypto.randomUUID());
    const warnings = await backlogWarnings(() =>
      runInDurableObject(stub, async (root: LongRunRoot, state) => {
        const meter = new AlarmMeter(state.storage, () => root.alarm());
        try {
          for (let i = 0; i < 10; i++) await root.startRun(`run-${i}`);
          await meter.pass(20_000);
          expect(meter.wakes.at(-1)?.due).toHaveLength(10);
        } finally {
          root.endRun();
          meter.restoreClock();
        }
      })
    );
    expect(warnings).toBe(0);
  });

  it("is given for 10 ordinary jobs due together", async () => {
    const warnings = await backlogWarnings(() =>
      withScriptedLifecycle(
        () => {},
        async ({ jobs, meter, phase }) => {
          const live = nextLiveWake(phase, Date.now() + 1_000);
          for (let i = 0; i < 10; i++) {
            await jobs.push({ id: `job-${i}`, fn: "tick", time: live + 1 });
          }
          await meter.pass(live + 1 - Date.now());
        }
      )
    );
    expect(warnings).toBe(1);
  });
});
