import {
  Harness,
  type HarnessOptions,
  type Wake
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  LifecycleCapability,
  type CapabilityStartContext,
  type LifecycleJobContext,
  type LifecycleJobOutcome
} from "../../lifecycle";
import { openPiSessionStore } from "./session-store";

/**
 * What `PiHarness` opens pi with: everything `Harness.open` takes except
 * `onWake`, which the harness supplies, and `now`, which must stay
 * `Date.now` because the wake reads pi's times against it.
 */
export type PiOpenOptions = Omit<HarnessOptions, "onWake" | "now">;

/** `PiHarness`'s options. */
export type PiHarnessOptions = {
  /**
   * Builds the options pi is opened with. Called on each open: at startup,
   * and again if pi fails and has to be reopened.
   *
   * ```ts
   * open: () => ({ models, registry, settings: { extensions: [chat] } })
   * ```
   */
  readonly open: () => PiOpenOptions | Promise<PiOpenOptions>;
};

/**
 * While pi has work running, the wake job stays this far ahead, so an
 * evicted object is restarted to resume it.
 */
const HEARTBEAT_MS = 60_000;

const WAKE_JOB_ID = "pi-wake";
const WAKE_FN = "wake";

let setHeartbeat: (harness: PiHarness, ms: number) => void;

/**
 * @internal Shorten a harness's heartbeat, so a test suite does not sit on
 * the real one. Not exported from `agents/harness/pi`.
 */
export function setHeartbeatForTests(harness: PiHarness, ms: number): void {
  setHeartbeat(harness, ms);
}

/**
 * pi-durable hosted in a Durable Object.
 *
 * `PiHarness` opens pi's `Harness` over this object's SQLite database
 * (tables prefixed `pi_`) and wakes it after eviction. Everything else
 * belongs to pi: conversations, the inbox, runs, tools, retries, crash
 * recovery, and live views. Use pi's API through `harness.pi()`.
 *
 * The wake is one Lifecycle job, kept at pi's next wake: the earliest
 * sleep, or a heartbeat a minute out while work runs, whichever is first.
 * When it fires, pi resumes what is due and what an evicted instance left.
 * With nothing to do there is no job, and no alarm.
 *
 * pi tells the harness about each change through `onWake`, after the
 * commit that made it. So a call that can start work (`submit`, `continue`,
 * `signal`, `abort`, `reset`) must go through `harness.admit()`, which arms
 * the heartbeat first: otherwise an instance that dies between the commit
 * and `onWake` strands the work until something else wakes the object.
 */
export class PiHarness extends LifecycleCapability {
  readonly #options: PiHarnessOptions;
  #opening: Promise<Harness> | undefined;
  /** Settles once the last pi has closed, so two never share the database. */
  #lastClose: Promise<unknown> = Promise.resolve();
  /** Wake writes in call order, so an older wake never overwrites a newer. */
  #wakeWrites: Promise<void> = Promise.resolve();
  #heartbeatMs = HEARTBEAT_MS;

  static {
    setHeartbeat = (harness, ms) => {
      harness.#heartbeatMs = ms;
    };
  }

  constructor(options: PiHarnessOptions) {
    super("pi-harness");
    this.#options = options;
  }

  /**
   * pi's `Harness`, open. If pi failed, as a storage error makes it, this
   * opens it again, and pi recovers from what it had committed.
   */
  async pi(): Promise<Harness> {
    await this.lifecycle.ready();
    if (this.#opening === undefined) {
      const opening: Promise<Harness> = this.#open((closed) => {
        this.#lastClose = closed;
        // `dispose()` took its pi out already, and an open begun since stays.
        if (this.#opening === opening) this.#opening = undefined;
      }).catch((error: unknown) => {
        if (this.#opening === opening) this.#opening = undefined;
        throw error;
      });
      this.#opening = opening;
    }
    return this.#opening;
  }

  /**
   * Run a call that can start pi work, after arming the wake, so the work
   * survives an eviction right after pi commits it.
   *
   * ```ts
   * await harness.admit(async (pi) => {
   *   const conversation = await pi.conversation(id, BACKGROUND_CONTEXT);
   *   return conversation?.submit({ type: "input", content }, BACKGROUND_CONTEXT);
   * });
   * ```
   */
  async admit<T>(work: (pi: Harness) => T | Promise<T>): Promise<T> {
    const pi = await this.pi();
    await this.#arm({ ...pi.wake(), active: true });
    return work(pi);
  }

  /** Close pi's in-memory resources. Durable state is untouched. */
  async dispose(): Promise<void> {
    const opening = this.#opening;
    this.#opening = undefined;
    const closing = opening
      ?.catch(() => undefined)
      .then((pi) => pi?.close(BACKGROUND_CONTEXT));
    // An open begun meanwhile waits for this pi to close.
    if (closing) this.#lastClose = closing.catch(() => undefined);
    await closing;
  }

  override async onStart(_context: CapabilityStartContext): Promise<void> {
    await this.pi();
  }

  async onJob(
    context: LifecycleJobContext
  ): Promise<LifecycleJobOutcome | void> {
    if (context.job.fn !== WAKE_FN) return;
    const pi = await this.pi();
    // Make due sleeps runnable, and run what a lost instance left.
    pi.resume();
    const wake = pi.wake();
    if (context.job.id !== WAKE_JOB_ID) {
      // A per-session wake left by a version before Pi 1.4.
      await this.#arm(wake);
      return undefined;
    }
    const at = this.#wakeTime(wake);
    return at === undefined ? undefined : { rescheduleAt: at };
  }

  /** A wake that failed through Lifecycle's retries: keep it, a beat later. */
  onJobError(
    context: LifecycleJobContext,
    error: unknown
  ): LifecycleJobOutcome | void {
    if (context.job.fn !== WAKE_FN) return;
    console.error(`pi wake failed after ${context.attempt} attempts`, error);
    return { rescheduleAt: Date.now() + this.#heartbeatMs };
  }

  async #open(
    onClose: (closed: Promise<unknown>) => void
  ): Promise<Harness> {
    await this.#lastClose;
    const storage = await openPiSessionStore(this.lifecycle.storage);
    const pi = await Harness.open(
      storage,
      {
        ...(await this.#options.open()),
        onWake: (wake) => {
          this.#arm(wake).catch((error: unknown) =>
            console.error("pi wake write failed", error)
          );
        }
      },
      BACKGROUND_CONTEXT
    );
    try {
      // Called synchronously when pi begins closing, on its own or by
      // `dispose()`, so a closing pi is never handed out again.
      pi.subscribeClose(() => onClose(pi.closed));
      // Armed before `resume()` can start anything.
      await this.#arm(pi.wake());
      pi.resume();
    } catch (error) {
      pi.close(BACKGROUND_CONTEXT).catch(() => {});
      throw error;
    }
    return pi;
  }

  /** The earliest of pi's next sleep and, while work runs, the heartbeat. */
  #wakeTime(wake: Wake): number | undefined {
    const heartbeat = wake.active ? Date.now() + this.#heartbeatMs : undefined;
    if (heartbeat === undefined) return wake.at;
    return wake.at === undefined ? heartbeat : Math.min(heartbeat, wake.at);
  }

  /** Keep the wake job at `wake`'s time, or remove it when there is none. */
  #arm(wake: Wake): Promise<void> {
    const write = this.#wakeWrites.then(async () => {
      const at = this.#wakeTime(wake);
      if (at === undefined) await this.lifecycle.jobs.cancel(WAKE_JOB_ID);
      else {
        await this.lifecycle.jobs.push({
          id: WAKE_JOB_ID,
          fn: WAKE_FN,
          time: at,
          recoveryLoop: true
        });
      }
    });
    this.#wakeWrites = write.catch(() => undefined);
    return write;
  }
}
