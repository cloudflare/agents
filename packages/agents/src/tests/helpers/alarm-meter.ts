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
  /** The time it set, in milliseconds from the meter's zero. */
  to: number | null;
};

/** One run of the root's `alarm()`. */
export type AlarmWake = {
  /** Milliseconds from the meter's zero. */
  at: number;
  /** The time the alarm was set to, in milliseconds from the meter's zero. */
  scheduled: number;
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
  #storage!: DurableObjectStorage;
  #runAlarm!: () => Promise<void>;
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
    this.#zero = this.#realNow();
    Date.now = () => this.#realNow() + this.#skippedMs;
    this.follow(storage, runAlarm);
  }

  /**
   * Go on with the object's next instance after a reset: the same clock, and
   * the alarm as the last instance left it, as the platform keeps it.
   */
  follow(storage: DurableObjectStorage, runAlarm: () => Promise<void>): void {
    this.#storage = storage;
    this.#runAlarm = runAlarm;
    storage.getAlarm = async () => this.#alarm;
    storage.setAlarm = async (time) => {
      this.#alarm = Number(time);
      this.#record();
    };
    storage.deleteAlarm = async () => {
      this.#alarm = null;
      this.#record();
    };
  }

  /** The time the alarm is set to, in milliseconds from the meter's zero. */
  get alarmAt(): number | null {
    return this.#alarm === null ? null : this.#alarm - this.#zero;
  }

  /** The time all others are counted from. */
  get zero(): number {
    return this.#zero;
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

  /** Let `ms` pass without running the alarm, as if it came late. */
  skip(ms: number): void {
    this.#skipTo(Date.now() + ms);
  }

  /** Run the alarm now. The platform clears it before the handler runs. */
  async fire(): Promise<void> {
    const scheduled = this.alarmAt ?? this.now;
    this.#alarm = null;
    const before = this.writes.length;
    drivenFacetJobs.length = 0;
    const wake: AlarmWake = {
      at: this.now,
      scheduled,
      due: dueJobs(this.#storage),
      facetDue: [],
      writes: []
    };
    this.wakes.push(wake);
    try {
      await this.#runAlarm();
    } finally {
      wake.facetDue = drivenFacetJobs.splice(0);
      wake.writes = this.writes.slice(before);
    }
  }

  restoreClock(): void {
    Date.now = this.#realNow;
  }

  #skipTo(time: number): void {
    this.#skippedMs += Math.max(0, time - Date.now());
  }

  #record(): void {
    this.writes.push({ at: this.now, to: this.alarmAt });
  }
}

/** A re-arm this soon after the alarm's own time counts for Cloudflare. */
const COUNTED_REARM_MS = 10_000;

/**
 * The wakes Cloudflare counts for its "re-armed its alarm more than 10 times
 * in one minute" warning: those whose last alarm write is an alarm at most
 * 10 s after the time the wake itself was scheduled for.
 */
export function countedByCloudflare(wakes: readonly AlarmWake[]): AlarmWake[] {
  return wakes.filter(({ scheduled, writes }) => {
    const last = writes.at(-1)?.to;
    return typeof last === "number" && last <= scheduled + COUNTED_REARM_MS;
  });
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

/** What the wakes, and the writes made, from `from` to `to` add up to. */
function countBetween(meter: AlarmMeter, from: number, to: number) {
  const within = ({ at }: { at: number }) => at >= from && at < to;
  const wakes = meter.wakes.filter(within);
  return {
    wakes: busiestMinute(wakes),
    writes: busiestMinute(meter.writes.filter(within)),
    counted: busiestMinute(countedByCloudflare(wakes))
  };
}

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
      .map(({ at, to }) => (to === null ? "delete" : `+${to - at}`))
      .join(" ");
    return `  ${wake.at} ms${gap}: due ${due}; writes ${writes || "none"}`;
  });
  return [
    `${title}: busiest minute ${busiestMinute(meter.wakes)} wakes, ` +
      `${busiestMinute(meter.writes)} alarm writes, ` +
      `${busiestMinute(countedByCloudflare(meter.wakes))} counted by Cloudflare`,
    ...lines
  ].join("\n");
}

/**
 * How long work runs before it is counted: more than one live wake. A live
 * wake that comes due while the last of it starts is run late, by a re-arm
 * for that moment, and is no measure of the wakes that follow.
 */
const SETTLE_MS = 10_000;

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

/** What a tree with work running did to its root's alarm in a minute. */
export type MinuteCount = {
  /** Wakes in the busiest minute. */
  wakes: number;
  /** Alarm writes in the busiest minute. */
  writes: number;
  /** Wakes that count towards Cloudflare's warning, in the busiest minute. */
  counted: number;
};

/** What a tree with work running did to its root's alarm. */
export type TwoMinutes = MinuteCount & {
  /** The distinct distances between one wake's time and the next one's. */
  gaps: number[];
};

/**
 * With the root's own work running, start each sub-agent's at its time and
 * let all of it run for two minutes. Prints what was counted, too.
 */
export async function measureTwoMinutes(
  title: string,
  meter: AlarmMeter,
  starts: readonly number[],
  startSubAgent: (index: number) => Promise<void>
): Promise<TwoMinutes> {
  for (const [index, startMs] of starts.entries()) {
    await meter.pass(startMs - (starts[index - 1] ?? 0));
    await startSubAgent(index);
  }
  const starting = meter.writes.length;
  await meter.pass(SETTLE_MS);
  meter.reset();
  await meter.pass(2 * MINUTE_MS);
  console.log(
    `${describeWakes(title, meter)}\n` +
      `  (${starting} alarm writes before that, while the work started)`
  );
  return {
    ...countBetween(meter, 0, Infinity),
    gaps: [
      ...new Set(
        meter.wakes
          .slice(1)
          .map((wake, i) => wake.scheduled - meter.wakes[i].scheduled)
      )
    ]
  };
}

/**
 * Call right after a reset of the root, with the meter following its new
 * instance: let the tree recover and run on for three minutes, and call
 * `eachMinute` after each. Prints what was counted, too. The first minute has
 * the recovery in it; `later` is the busiest minute of the two after it.
 */
export async function measureAfterReset(
  title: string,
  meter: AlarmMeter,
  eachMinute: () => Promise<void>
): Promise<{
  first: MinuteCount;
  later: MinuteCount;
  laterWakes: AlarmWake[];
}> {
  meter.reset();
  for (let minute = 1; minute <= 3; minute++) {
    await meter.pass(minute * MINUTE_MS - meter.now);
    await eachMinute();
  }
  const first = countBetween(meter, 0, MINUTE_MS);
  const later = countBetween(meter, MINUTE_MS, Infinity);
  console.log(
    `${describeWakes(title, meter)}\n` +
      `  first minute: ${JSON.stringify(first)}\n` +
      `  later: ${JSON.stringify(later)}`
  );
  return {
    first,
    later,
    laterWakes: meter.wakes.filter(({ at }) => at >= MINUTE_MS)
  };
}
