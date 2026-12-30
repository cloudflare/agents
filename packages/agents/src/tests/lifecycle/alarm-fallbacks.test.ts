import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "../../index";
import {
  LIVE_WAKE_MS,
  liveWakePhase,
  nextLiveWake
} from "../../lifecycle/live-wake";
import { withScriptedLifecycle } from "../helpers/scripted-lifecycle";

/**
 * What wakes an object whose alarm pass does not reach its end. The platform
 * clears the alarm when it fires, so an alarm set early in the pass is what
 * is left when the isolate dies or the pass throws. What these alarms cost
 * in writes is counted in `alarm-rearms.test.ts`.
 */

/** The error of a call on an isolate that a deploy has replaced. */
function resetError(): Error {
  return new Error("Durable Object reset because its code was updated.");
}

function memoryLimitError(): Error {
  return new Error(
    "Durable Object's isolate exceeded its memory limit and was reset."
  );
}

/** A live wake far enough ahead that setting up for it does not pass it. */
function comfortablyAheadLiveWake(phase: number): number {
  return nextLiveWake(phase, Date.now() + 1_000);
}

/** Real milliseconds a pass may take between two reads of the clock. */
const SLACK_MS = 200;

/** Expect `ms` to be `about`, up to the time the code itself took. */
function expectAbout(ms: number, about: number): void {
  expect(ms).toBeGreaterThan(about - SLACK_MS);
  expect(ms).toBeLessThan(about + SLACK_MS);
}

describe("the alarm while jobs are driven", () => {
  it("is 5 s out for an ordinary job", async () => {
    let during = Number.NaN;
    await withScriptedLifecycle(
      ({ meter }) => {
        during = meter.alarmAt!;
      },
      async ({ jobs, meter }) => {
        await jobs.push({ id: "a", fn: "tick", time: Date.now() + 1_000 });
        await meter.pass(1_000);
        expectAbout(during - meter.wakes[0].at, 5_000);
      }
    );
  });

  it("is the next live wake when a live wake is driven, whatever else is due", async () => {
    const during: number[] = [];
    await withScriptedLifecycle(
      ({ meter }) => {
        during.push(meter.alarmAt!);
      },
      async ({ jobs, meter, phase }) => {
        const live = comfortablyAheadLiveWake(phase);
        await jobs.push({ id: "plain", fn: "tick", time: live - 1 });
        await jobs.push({ id: "live", fn: "tick", time: live });
        meter.skip(live - Date.now());
        await meter.fire();
        expect(meter.wakes[0].due.map(({ id }) => id)).toEqual([
          "plain",
          "live"
        ]);
        // The wake was set for the ordinary job, a millisecond earlier.
        const next = meter.wakes[0].scheduled + 1 + LIVE_WAKE_MS;
        expect(during).toEqual([next, next]);
      }
    );
  });

  it("is at least 5 s out when a live wake is driven late", async () => {
    let during = Number.NaN;
    await withScriptedLifecycle(
      ({ meter }) => {
        during = meter.alarmAt!;
      },
      async ({ jobs, meter, phase }) => {
        const live = comfortablyAheadLiveWake(phase);
        await jobs.push({ id: "live", fn: "tick", time: live });
        // The next live wake is 2 s away by then.
        meter.skip(live + 7_000 - Date.now());
        await meter.fire();
        expectAbout(during - meter.wakes[0].at, 5_000);
      }
    );
  });

  it("is 5 s out for an ordinary job beside the live wake of a held owner", async () => {
    let during = Number.NaN;
    let read!: () => number;
    await withScriptedLifecycle(
      () => {
        // What a call to an object that is restarting throws: the owner is
        // held back for 30 s, its job kept where it is.
        throw Object.assign(new Error("restarting"), { retryable: true });
      },
      async ({ jobs, lifecycle, meter, phase }) => {
        read = () => meter.alarmAt!;
        const live = comfortablyAheadLiveWake(phase);
        await jobs.push({
          id: "live",
          fn: "tick",
          time: live,
          retry: { maxAttempts: 1 }
        });
        // A second after a live wake, so the next one is 8 s away.
        const time = live + LIVE_WAKE_MS + 1_000;
        await lifecycle.jobs.push({ id: "host", fn: "tick", time });
        meter.skip(live - Date.now());
        await expect(meter.fire()).rejects.toThrow("restarting");

        meter.skip(time - Date.now());
        await meter.fire();
        const pass = meter.wakes[1];
        expect(pass.due.map(({ id }) => id)).toEqual(["live", "host"]);
        expectAbout(during - pass.at, 5_000);
      },
      {
        onJob: async () => {
          during = read();
        }
      }
    );
  });

  // The platform clears the alarm as it fires: a re-arm that reads it then,
  // before the drive has set its fallback, finds none.
  it.each([
    { found: "the fallback", clearedWhenRead: false },
    { found: "no alarm", clearedWhenRead: true }
  ])(
    "is not replaced by a re-arm that began before the pass and found $found",
    async ({ clearedWhenRead }) => {
      let during = Number.NaN;
      let letRead!: () => void;
      const mayRead = new Promise<void>((resolve) => (letRead = resolve));
      let rearmed: Promise<unknown> | undefined;
      await withScriptedLifecycle(
        async ({ meter }) => {
          // The re-arm goes on only now that the drive's fallback is set.
          letRead();
          await rearmed;
          during = meter.alarmAt!;
        },
        async ({ jobs, meter, storage }) => {
          await jobs.push({ id: "a", fn: "tick", time: Date.now() + 1_000 });
          meter.skip(1_000);

          const getAlarm = storage.getAlarm;
          const reading = new Promise<void>((resolve) => {
            storage.getAlarm = async () => {
              storage.getAlarm = getAlarm;
              resolve();
              await mayRead;
              return clearedWhenRead ? null : getAlarm();
            };
          });
          rearmed = jobs.push({
            id: "b",
            fn: "tick",
            time: Date.now() + 60_000
          });
          await reading;
          await meter.fire();

          expectAbout(during - meter.wakes[0].at, 5_000);
        }
      );
    }
  );
});

describe("the alarm left by a pass that failed", () => {
  it("is the drive's fallback, which runs a job pushed before the drive threw", async () => {
    const ran: string[] = [];
    await withScriptedLifecycle(
      async ({ jobs }, job) => {
        ran.push(job.id);
        if (ran.length > 1) return;
        await jobs.push({ id: "pushed", fn: "tick", time: Date.now() });
        throw resetError();
      },
      async ({ jobs, meter }) => {
        await jobs.push({ id: "dies", fn: "tick", time: Date.now() + 1_000 });
        await expect(meter.pass(1_000)).rejects.toThrow("code was updated");

        expect(meter.wakes[0].writes).toHaveLength(1);
        expectAbout(meter.alarmAt! - meter.wakes[0].at, 5_000);

        await meter.pass(5_000);
        expect(ran).toEqual(["dies", "dies", "pushed"]);
        expect(jobs.ids()).toEqual([]);
        expect(meter.alarmAt).toBeNull();
      }
    );
  });

  it("is the memory-limit back-off when a job hits the limit mid-drive", async () => {
    await withScriptedLifecycle(
      async ({ jobs }) => {
        await jobs.push({ id: "later", fn: "tick", time: Date.now() + 90_000 });
        throw memoryLimitError();
      },
      async ({ jobs, meter }) => {
        await jobs.push({ id: "big", fn: "tick", time: Date.now() + 1_000 });
        await meter.pass(1_000);

        expect(jobs.ids().sort()).toEqual(["big", "later"]);
        // One strike backs the job off by 30 s.
        expectAbout(meter.alarmAt! - meter.wakes[0].at, 30_000);
      }
    );
  });

  it("is the queue's next wake when nothing was due and onAlarm throws", async () => {
    await withScriptedLifecycle(
      () => {},
      async ({ jobs, meter }) => {
        await jobs.push({ id: "a", fn: "tick", time: Date.now() + 60_000 });
        const armed = meter.alarmAt;
        await expect(meter.fire()).rejects.toThrow("onAlarm failed");
        expect(meter.alarmAt).toBe(armed);
      },
      {
        onAlarm: async () => {
          throw new Error("onAlarm failed");
        }
      }
    );
  });

  it("is the wake of a job onAlarm pushed before it threw", async () => {
    let push!: () => Promise<unknown>;
    await withScriptedLifecycle(
      () => {},
      async ({ jobs, meter }) => {
        push = () =>
          jobs.push({ id: "soon", fn: "tick", time: Date.now() + 2_000 });
        await jobs.push({ id: "a", fn: "tick", time: Date.now() + 1_000 });
        await expect(meter.pass(1_000)).rejects.toThrow("onAlarm failed");
        // Sooner than the 5 s fallback of the drive that had ended.
        expectAbout(meter.alarmAt! - meter.wakes[0].at, 2_000);
      },
      {
        onAlarm: async () => {
          await push();
          throw new Error("onAlarm failed");
        }
      }
    );
  });

  it("is the startup fallback when the pass joined a startup that failed", async () => {
    let starts = 0;
    await withScriptedLifecycle(
      () => {},
      async ({ jobs, meter }, restart) => {
        await jobs.push({ id: "a", fn: "tick", time: Date.now() + 1_000 });
        meter.skip(1_000);

        const { lifecycle } = restart();
        const startup = expect(lifecycle.start()).rejects.toThrow("no start");
        await expect(meter.fire()).rejects.toThrow("no start");
        await startup;
        expect(starts).toBe(2);
        expectAbout(meter.alarmAt! - meter.wakes[0].at, 30_000);
      },
      {
        onStart: async () => {
          starts += 1;
          if (starts > 1) throw new Error("no start");
        }
      }
    );
  });
});

/**
 * The platform runs one alarm at a time. Only a direct call of `alarm()`
 * overlaps another, as here, where a drive is still running.
 */
describe("the alarm when a second pass overlaps a drive", () => {
  /**
   * A job "slow" due in 1 s that moves its own wake a minute out, as a Task
   * run does when its attempt starts, and then runs until `finish`.
   */
  function slowJob(end: () => void) {
    let finish!: () => void;
    let onRunning!: () => void;
    const mayFinish = new Promise<void>((resolve) => (finish = resolve));
    const running = new Promise<void>((resolve) => (onRunning = resolve));
    const script: Parameters<typeof withScriptedLifecycle>[0] = async (
      { jobs },
      job
    ) => {
      if (job.id !== "slow") return;
      await jobs.reschedule("slow", Date.now() + 60_000);
      onRunning();
      await mayFinish;
      end();
    };
    return { script, running, finish };
  }

  it("is set again after the drive's fallback fired, even if the drive then throws", async () => {
    const { script, running, finish } = slowJob(() => {
      throw resetError();
    });
    await withScriptedLifecycle(script, async ({ jobs, meter }) => {
      await jobs.push({ id: "slow", fn: "tick", time: Date.now() + 1_000 });
      meter.skip(1_000);
      const drive = expect(meter.fire()).rejects.toThrow("code was updated");
      await running;

      // The fallback fires. Nothing is due, so this pass only re-arms.
      meter.skip(5_000);
      await meter.fire();
      finish();
      await drive;

      expect(jobs.ids()).toEqual(["slow"]);
      expectAbout(meter.alarmAt! - meter.wakes[0].at, 60_000);
    });
  });

  it("follows a job pushed after the drive's fallback fired, even if the drive then throws", async () => {
    const { script, running, finish } = slowJob(() => {
      throw resetError();
    });
    await withScriptedLifecycle(script, async ({ jobs, meter }) => {
      await jobs.push({ id: "slow", fn: "tick", time: Date.now() + 1_000 });
      meter.skip(1_000);
      const drive = expect(meter.fire()).rejects.toThrow("code was updated");
      await running;
      // This pass re-arms for "slow", a minute after it moved its wake.
      meter.skip(5_000);
      await meter.fire();

      const pushedAt = meter.now;
      await jobs.push({ id: "soon", fn: "tick", time: Date.now() + 1_000 });
      finish();
      await drive;

      expectAbout(meter.alarmAt! - pushedAt, 1_000);
    });
  });

  it("is the second drive's fallback when that drive began during a re-arm's read", async () => {
    let letRead!: () => void;
    const mayRead = new Promise<void>((resolve) => (letRead = resolve));
    let rearmed: Promise<unknown> | undefined;
    let during = Number.NaN;
    const { script, running, finish } = slowJob(() => {});
    await withScriptedLifecycle(
      async (scripted, job) => {
        if (job.id !== "second") return script(scripted, job);
        letRead();
        await rearmed;
        during = scripted.meter.alarmAt!;
      },
      async ({ jobs, meter, storage }) => {
        await jobs.push({ id: "slow", fn: "tick", time: Date.now() + 1_000 });
        await jobs.push({ id: "second", fn: "tick", time: Date.now() + 6_000 });
        meter.skip(1_000);
        const drive = meter.fire();
        await running;

        // The first fallback has just fired when the re-arm reads the alarm.
        meter.skip(5_000);
        const getAlarm = storage.getAlarm;
        const reading = new Promise<void>((resolve) => {
          storage.getAlarm = async () => {
            storage.getAlarm = getAlarm;
            resolve();
            await mayRead;
            return null;
          };
        });
        rearmed = jobs.push({ id: "c", fn: "tick", time: Date.now() + 90_000 });
        await reading;
        await meter.fire();
        expectAbout(during - meter.wakes[1].at, 5_000);

        finish();
        await drive;
      }
    );
  });

  it("is left alone by a second drive that ends first", async () => {
    const { script, running, finish } = slowJob(() => {});
    await withScriptedLifecycle(script, async ({ jobs, meter }) => {
      await jobs.push({ id: "slow", fn: "tick", time: Date.now() + 1_000 });
      await jobs.push({ id: "quick", fn: "tick", time: Date.now() + 3_000 });
      meter.skip(1_000);
      const drive = meter.fire();
      await running;

      meter.skip(2_000);
      await meter.fire();
      expect(jobs.ids()).toEqual(["slow"]);
      // Its own fallback, which the first drive still needs.
      expectAbout(meter.alarmAt! - meter.wakes[1].at, 5_000);

      finish();
      await drive;
    });
  });
});

describe("a root reset in the middle of a pass that drives a live wake", () => {
  it("is woken by the next live wake", async () => {
    const name = crypto.randomUUID();
    const agent = await getAgentByName(env.FacetWakeRoot, name);
    const phase = liveWakePhase(`FacetWakeRoot:${name}`);
    await agent.pushJob("slow-root", 60_000);
    const stub = env.FacetWakeRoot.getByName(name);
    await runInDurableObject(stub, (_root, state) => {
      // Due since the last live wake; the alarm itself is still a minute out.
      state.storage.sql.exec(
        "UPDATE cf_agents_jobs SET time = ? WHERE id = 'slow-root'",
        nextLiveWake(phase, Date.now()) - LIVE_WAKE_MS
      );
    });
    const alarm = runDurableObjectAlarm(stub).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    const resetAt = Date.now();
    await agent.resetTree().catch(() => {});
    await alarm;

    const again = await getAgentByName(env.FacetWakeRoot, name);
    const at = await again.alarmAt();
    expect(at).not.toBeNull();
    expect(at!).toBeLessThanOrEqual(resetAt + LIVE_WAKE_MS);
  });
});
