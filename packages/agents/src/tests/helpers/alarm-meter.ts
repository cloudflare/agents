/**
 * Counts what a root Durable Object does to its one alarm over simulated
 * minutes: each run of `alarm()` (a wake) and each `setAlarm()` and
 * `deleteAlarm()` (a write).
 *
 * The alarm is kept in memory instead of in the platform, and `Date.now()`
 * jumps to it when nothing else is left to do, so a minute takes
 * milliseconds. Only idle time is skipped: while code runs, the clock runs
 * with the real one. Timers (`setTimeout`) stay real.
 */

/** A job of the root that was due when its alarm fired. */
export type DueJob = { id: string; owner: string };

/** One alarm write: when it was made and what it set, `null` for a delete. */
export type AlarmWrite = {
  /** Milliseconds from the meter's zero. */
  at: number;
  /** How far ahead the alarm was set. */
  inMs: number | null;
};

/** One run of the root's `alarm()`. */
export type AlarmWake = {
  /** Milliseconds from the meter's zero. */
  at: number;
  due: DueJob[];
  /** Due jobs of the sub-agents this wake drove, as `<name>:<job id>`. */
  facetDue: string[];
  writes: AlarmWrite[];
};

const MINUTE_MS = 60_000;

/** Due jobs of sub-agents, in the order their root drove them. */
const drivenFacetJobs: string[] = [];

/**
 * Note which jobs a sub-agent has due as its root drives it. A sub-agent
 * calls this from its `_cf_routeLifecycle`; the root and its sub-agents
 * share the isolate, and so this list.
 */
export function noteFacetDrive(
  name: string,
  storage: DurableObjectStorage,
  payload: unknown
): void {
  if ((payload as { type?: string } | null)?.type !== "drive") return;
  drivenFacetJobs.push(...dueJobs(storage).map(({ id }) => `${name}:${id}`));
}

function dueJobs(storage: DurableObjectStorage): DueJob[] {
  return storage.sql
    .exec<DueJob>(
      `SELECT id, capability AS owner FROM cf_agents_jobs
       WHERE time <= ? ORDER BY time`,
      Date.now()
    )
    .toArray();
}

export class AlarmMeter {
  readonly wakes: AlarmWake[] = [];
  readonly writes: AlarmWrite[] = [];
  readonly #storage: DurableObjectStorage;
  readonly #runAlarm: () => Promise<void>;
  readonly #realNow = Date.now;
  /** Idle time skipped so far. */
  #skippedMs = 0;
  #zero: number;
  #alarm: number | null = null;

  /**
   * Take over the alarm of `storage` and the clock of this isolate, until
   * {@link restoreClock}. `runAlarm` is the object's `alarm()`.
   */
  constructor(storage: DurableObjectStorage, runAlarm: () => Promise<void>) {
    this.#storage = storage;
    this.#runAlarm = runAlarm;
    this.#zero = this.#realNow();
    Date.now = () => this.#realNow() + this.#skippedMs;
    storage.getAlarm = async () => this.#alarm;
    storage.setAlarm = async (time) => {
      this.#alarm = Number(time);
      this.#record(this.#alarm - Date.now());
    };
    storage.deleteAlarm = async () => {
      this.#alarm = null;
      this.#record(null);
    };
  }

  /** The time the alarm is set to, in milliseconds from the meter's zero. */
  get alarmAt(): number | null {
    return this.#alarm === null ? null : this.#alarm - this.#zero;
  }

  /** Milliseconds from the meter's zero. */
  get now(): number {
    return Date.now() - this.#zero;
  }

  /** Forget what was counted and count from now. */
  reset(): void {
    this.wakes.length = 0;
    this.writes.length = 0;
    this.#zero = Date.now();
  }

  /** Let `ms` pass, running the alarm each time it comes due. */
  async pass(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (this.#alarm !== null && this.#alarm <= end) {
      this.#skipTo(this.#alarm);
      await this.fire();
    }
    this.#skipTo(end);
  }

  /** Run the alarm now. The platform clears it before the handler runs. */
  async fire(): Promise<void> {
    this.#alarm = null;
    const before = this.writes.length;
    drivenFacetJobs.length = 0;
    const wake: AlarmWake = {
      at: this.now,
      due: dueJobs(this.#storage),
      facetDue: [],
      writes: []
    };
    this.wakes.push(wake);
    await this.#runAlarm();
    wake.facetDue = drivenFacetJobs.splice(0);
    wake.writes = this.writes.slice(before);
  }

  restoreClock(): void {
    Date.now = this.#realNow;
  }

  #skipTo(time: number): void {
    this.#skippedMs += Math.max(0, time - Date.now());
  }

  #record(inMs: number | null): void {
    this.writes.push({ at: this.now, inMs });
  }
}

/** The most events in any 60 s that start at one of them. */
export function busiestMinute(events: readonly { at: number }[]): number {
  return Math.max(
    0,
    ...events.map(
      ({ at: from }) =>
        events.filter(({ at }) => at >= from && at < from + MINUTE_MS).length
    )
  );
}

/** Wakes printed for one test: enough to see the pattern repeat. */
const WAKES_PRINTED = 16;

/** What was counted, and a line for each of the first wakes, to print. */
export function describeWakes(title: string, meter: AlarmMeter): string {
  const shortId = (id: string) =>
    id.replace(/^facet:.*\/([^/]+)$/, "facet:…/$1").slice(0, 60);
  const lines = meter.wakes.slice(0, WAKES_PRINTED).map((wake, index) => {
    const gap = index === 0 ? "" : ` (+${wake.at - meter.wakes[index - 1].at})`;
    const driven = wake.facetDue.length ? ` [${wake.facetDue.join(", ")}]` : "";
    const due =
      (wake.due.map(({ id }) => shortId(id)).join(", ") || "nothing") + driven;
    const writes = wake.writes
      .map(({ inMs }) => (inMs === null ? "delete" : `+${inMs}`))
      .join(" ");
    return `  ${wake.at} ms${gap}: due ${due}; writes ${writes || "none"}`;
  });
  return [
    `${title}: busiest minute ${busiestMinute(meter.wakes)} wakes, ` +
      `${busiestMinute(meter.writes)} alarm writes`,
    ...lines
  ].join("\n");
}

/** When each sub-agent starts, in milliseconds after the root's own work. */
export const SUB_AGENT_STARTS: { title: string; starts: number[] }[] = [
  { title: "no sub-agents", starts: [] },
  { title: "2 sub-agents started 40 ms apart", starts: [40, 80] },
  { title: "2 sub-agents started at spread times", starts: [3_000, 7_000] },
  {
    title: "6 sub-agents started 40 ms apart",
    starts: [40, 80, 120, 160, 200, 240]
  },
  {
    title: "6 sub-agents started at spread times",
    starts: [1_500, 3_000, 4_500, 6_000, 7_000, 8_500]
  }
];

/**
 * With the root's own work running, start each sub-agent's at its time and
 * let all of it run for two minutes. Returns the wakes and alarm writes in
 * the busiest of them, and prints what was counted.
 */
export async function measureTwoMinutes(
  title: string,
  meter: AlarmMeter,
  starts: readonly number[],
  startSubAgent: (index: number) => Promise<void>
): Promise<{ wakes: number; writes: number }> {
  for (const [index, startMs] of starts.entries()) {
    await meter.pass(startMs - (starts[index - 1] ?? 0));
    await startSubAgent(index);
  }
  const starting = meter.writes.length;
  meter.reset();
  await meter.pass(2 * MINUTE_MS);
  console.log(
    `${describeWakes(title, meter)}\n` +
      `  (${starting} alarm writes before that, while the work started)`
  );
  return {
    wakes: busiestMinute(meter.wakes),
    writes: busiestMinute(meter.writes)
  };
}
