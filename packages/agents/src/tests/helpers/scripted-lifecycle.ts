import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { Lifecycle, LifecycleCapability } from "../../lifecycle";
import type {
  LifecycleJob,
  LifecycleJobContext,
  LifecycleJobOutcome,
  LifecycleJobPushOptions
} from "../../lifecycle";
import { liveWakePhase } from "../../lifecycle/live-wake";
import { AlarmMeter } from "./alarm-meter";

/** What a test, and each run of its job script, works with. */
export type ScriptedLifecycle = {
  readonly jobs: ScriptedJobs;
  readonly lifecycle: Lifecycle;
  readonly meter: AlarmMeter;
  readonly storage: DurableObjectStorage;
  /** Where the live wakes of this Lifecycle lie. */
  readonly phase: number;
};

type JobScript = (
  scripted: ScriptedLifecycle,
  job: LifecycleJob
) => Promise<LifecycleJobOutcome | void> | LifecycleJobOutcome | void;

/** Jobs whose dispatch is given by the test. */
class ScriptedJobs extends LifecycleCapability {
  constructor(
    private readonly run: (
      job: LifecycleJob
    ) => Promise<LifecycleJobOutcome | void> | LifecycleJobOutcome | void
  ) {
    super("scripted-jobs");
  }

  async onJob({ job }: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    return (await this.run(job)) ?? undefined;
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

  ids(): string[] {
    return this.lifecycle.jobs.list().map((job) => job.id);
  }
}

/**
 * Run `test` on a started Lifecycle whose jobs do what `script` says and
 * whose alarm is metered. `host` adds hooks to the object.
 *
 * `restart` replaces the Lifecycle with a new one over the same storage, not
 * started yet, as after a reset: the alarm then runs in that one. A reset
 * the Lifecycle asks for itself does nothing, so a test can read what it
 * left behind.
 */
export async function withScriptedLifecycle(
  script: JobScript,
  test: (
    scripted: ScriptedLifecycle,
    restart: () => ScriptedLifecycle
  ) => Promise<void>,
  host: {
    onStart?(): Promise<void>;
    onAlarm?(): Promise<void>;
    onJob?(): Promise<void>;
  } = {}
): Promise<void> {
  const name = crypto.randomUUID();
  const stub = env.CapabilityHarnessObject.getByName(name);
  await runInDurableObject(stub, async (instance, state) => {
    const { storage } = state;
    const phase = liveWakePhase(`CapabilityHarnessObject:${name}`);
    state.abort = () => {};
    Object.assign(instance, host);
    let current: ScriptedLifecycle;
    const meter = new AlarmMeter(storage, () => current.lifecycle.alarm());
    const restart = (): ScriptedLifecycle => {
      const jobs = new ScriptedJobs((job) => script(current, job));
      const lifecycle = new Lifecycle(instance).use(jobs);
      current = { jobs, lifecycle, meter, storage, phase };
      return current;
    };
    try {
      const first = restart();
      await first.lifecycle.start();
      await test(first, restart);
    } finally {
      meter.restoreClock();
    }
  });
}
