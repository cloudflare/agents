import type { TaskDurationString } from "./duration";
import type { TaskSettlement } from "./settlement";

/**
 * JSON-serializable data accepted as Task input, step results, metadata,
 * and final results.
 *
 * @experimental The API surface may change before stabilizing.
 */
export type TaskJson =
  | string
  | number
  | boolean
  | null
  | TaskJson[]
  | { [key: string]: TaskJson };

/**
 * A value a Task handler or step callback may produce. `undefined` and
 * `void` persist as SQL `NULL` and restore as `undefined`.
 *
 * @experimental The API surface may change before stabilizing.
 */
export type TaskValue = TaskJson | undefined | void;

/**
 * Constraint for a Tasks definitions map: named handlers invoked from the
 * beginning on every execution attempt, with completed steps returning
 * journaled results instead of running again. An unclean interruption —
 * process loss mid-attempt — replays the handler the same way; durable
 * progress lives in the step journal and in whatever durable state the
 * handler wrote (a stream's cursor, an idempotent external write), so
 * handlers resume from evidence instead of receiving a recovery callback.
 *
 * @experimental The API surface may change before stabilizing.
 */
export type TaskHandlers = Record<
  string,
  // The input parameter is `never` so any concretely-typed definition
  // satisfies the constraint under contravariance; each definition's real
  // input type is recovered with `TaskInput`.
  (input: never, step: TaskStep) => TaskValue | Promise<TaskValue>
>;

/**
 * Default definitions surface for a Tasks constructed without a typed map:
 * any name compiles with an untyped input. At runtime a name must be
 * declared in the constructor map or supplied by a composition-root
 * resolver; a bare Tasks rejects it otherwise.
 *
 * @experimental The API surface may change before stabilizing.
 */
export type TaskCallbacks = Record<
  string,
  (input: unknown, step: TaskStep) => TaskValue | Promise<TaskValue>
>;

/**
 * @internal A framework definition (`Tasks.register`): it may also end its
 * attempt with a returned {@link TaskSettlement}.
 */
export type TaskFrameworkDefinition = (
  input: unknown,
  step: TaskStep
) => TaskValue | TaskSettlement | Promise<TaskValue | TaskSettlement>;

/**
 * The input type a registered Task definition accepts.
 *
 * @experimental The API surface may change before stabilizing.
 */
export type TaskInput<Handler> = Handler extends (
  input: infer Input,
  ...rest: never[]
) => unknown
  ? Input
  : never;

/**
 * The settled output type a registered Task definition produces.
 *
 * @experimental The API surface may change before stabilizing.
 */
export type TaskOutput<Handler> = Handler extends (
  ...args: never[]
) => infer Output
  ? Awaited<Output> extends TaskValue
    ? Awaited<Output>
    : never
  : never;

/**
 * Per-attempt context passed to a `step.do()` callback.
 *
 * @experimental The API surface may change before stabilizing.
 */
export interface TaskStepAttempt {
  /** One-based attempt number for this named step. */
  readonly attempt: number;

  /**
   * Stable external deduplication key for this step: identical across
   * attempts and replays of the same run.
   */
  readonly idempotencyKey: string;

  /** Aborted on cancellation or when this attempt's timeout elapses. */
  readonly signal: AbortSignal;
}

/**
 * Retry and timeout policy for one `step.do()` call.
 *
 * @experimental The API surface may change before stabilizing.
 */
export interface TaskStepConfig {
  retries?: {
    /** Total attempts, including the first. */
    limit?: number;
    /** Delay before the first retry. */
    delay?: number | TaskDurationString;
    /**
     * Delay growth across retries. Defaults to exponential, which is
     * jittered: retry `n` waits between half and all of
     * `delay * 2^(n - 1)`.
     */
    backoff?: "constant" | "linear" | "exponential";
  };

  /** Timeout of one callback attempt. */
  timeout?: number | TaskDurationString;
}

/**
 * The step API a Task handler receives. Named steps are the run's durable
 * journal: `do` memoizes completed results, sleeps persist their first
 * deadline, and both suspend the execution attempt rather than holding the
 * invocation open.
 *
 * @experimental The API surface may change before stabilizing.
 */
export interface TaskStep {
  /**
   * The step an unclean interruption left mid-execution, or `null` on a
   * clean attempt — the durable evidence a replayed handler branches on
   * before re-entering irreversible work. Populated when a lost attempt's
   * claim is taken over; a retry park or first attempt sees `null`.
   */
  readonly interrupted: {
    readonly name: string;
    readonly attempt: number;
  } | null;

  /** Run a named step once, replaying its journaled result thereafter. */
  do<T extends TaskValue>(
    name: string,
    callback: (attempt: TaskStepAttempt) => T | Promise<T>
  ): Promise<T>;
  do<T extends TaskValue>(
    name: string,
    config: TaskStepConfig,
    callback: (attempt: TaskStepAttempt) => T | Promise<T>
  ): Promise<T>;

  /**
   * Sleep durably. The first recorded deadline is authoritative; replays
   * before it suspend again, replays after it continue.
   */
  sleep(name: string, duration: number | TaskDurationString): Promise<void>;

  /** Sleep durably until a wall-clock time. */
  sleepUntil(name: string, when: number | Date): Promise<void>;

  /**
   * Update observable progress. Replays stay silent until execution reaches
   * new ground, so old progress is not re-published as new.
   */
  status(message: string): Promise<void>;

  /**
   * @internal The value the caller passed as `local` when it started this
   * run in this isolate (`runAttached`). `undefined` on an attempt after a
   * reset: decide "live or recover" on it, never on the attempt number.
   */
  readonly local: unknown;

  /**
   * @internal State the next attempt reads, owned by the run. `step.do()` is
   * for work that must not repeat; the checkpoint is for state a later
   * attempt needs. Deleted when the run settles.
   */
  readonly checkpoint: TaskCheckpoint;

  /** @internal The run's id. */
  readonly id: string;

  /** @internal This attempt's number: 1 for the first. */
  readonly attempt: number;

  /**
   * @internal Aborts when the run is cancelled or its lane cleared while
   * this attempt runs.
   */
  readonly signal: AbortSignal;

  /** @internal When the run was accepted. */
  readonly createdAt: number;

  /** The stable external deduplication key `step.do(name, ...)` would get. */
  idempotencyKey(name: string): string;
}

/**
 * States a Task run moves through.
 *
 * @experimental The API surface may change before stabilizing.
 */
/**
 * @internal A run's keyed state. Writes are synchronous and belong to the
 * attempt that makes them: once a newer attempt claimed the run, a write is
 * dropped.
 */
export interface TaskCheckpoint {
  get<T extends TaskJson>(key: string): T | undefined;
  set(key: string, value: TaskJson): void;
}

export type TaskStatus =
  | "pending"
  | "running"
  | "completed"
  | "error"
  | "aborted"
  /** @internal Ended without running to the end: its lane was cleared. */
  | "skipped";

/** Why a pending run that already ran waits (`wakeAt`). */
export type TaskWaitReason =
  | "sleep"
  | "retry"
  /** @internal Parked by its handler until `Tasks.settle()`. */
  | "park"
  /** @internal A debounced lane run in its quiet period. */
  | "debounce"
  /**
   * @internal A lane run that arrived with `latest` (or `debounce`, past its
   * quiet period) and waits its turn; a later such arrival replaces it.
   */
  | "overlap";

/** Safe projection of an error retained with a run that ended `error`. */
export interface TaskError {
  name: string;
  message: string;
}

/**
 * Options accepted when starting one Task run.
 *
 * @experimental The API surface may change before stabilizing.
 */
export interface TaskRunOptions {
  /** Stable key deduplicating repeated acceptance attempts onto one run. */
  idempotencyKey?: string;

  /** Caller-selected run ID. Generated when omitted. */
  runId?: string;

  /** JSON metadata retained with the run. */
  metadata?: Record<string, TaskJson>;

  /** Keep terminal state for inspection. Defaults to `true`. */
  retain?: boolean;

  /**
   * @internal Checkpoint entries the run starts with, written with its row,
   * so they are durable before any attempt runs. Cleared at settle like
   * the rest of the checkpoint. Ignored on a join: the existing run's
   * checkpoint stands.
   */
  checkpoint?: Record<string, TaskJson>;

  /**
   * @internal Runs of one lane run one at a time, in the order they were
   * accepted; a run queued behind another waits with no deadline of its own.
   */
  lane?: string;

  /**
   * @internal What a run arriving at a busy `lane` does. `"queue"`
   * (default) waits its turn. `"latest"` skips the lane's runs that have not
   * started and themselves arrived with `latest` or `debounce` (a started
   * one, or one queued plainly, goes on), listed in the receipt's
   * `superseded`. `"drop"`
   * stores nothing (`dropped` on the receipt). `{ debounceMs }` is `latest`
   * whose run, at a busy lane, also waits `debounceMs` from its arrival
   * before it may start, even when it reaches the lane's head sooner. At a
   * free lane it starts at once.
   */
  policy?: "queue" | "latest" | "drop" | { readonly debounceMs: number };

  /**
   * @internal Where the first attempt runs. Omitted: in this invocation,
   * without waiting for it. `"now"`: in this invocation, and `run()`
   * resolves when that attempt ends. `"alarm"`: from the alarm, where
   * `trackAlarmWork` keeps it inside the memory-limit breaker.
   */
  start?: "now" | "alarm";

  /**
   * @internal Handed as `step.local` to an attempt this isolate starts while
   * the caller still waits for the first one (`start` omitted or `"now"`),
   * whether the caller or the alarm claimed it; never stored. A lane run
   * queued behind another keeps it until its attempt here starts. If the
   * run ends before an attempt took it, a `dropped` function on it is
   * called.
   */
  local?: unknown;
}

/**
 * Durable acceptance receipt returned by `Task.run()`. `accepted: false`
 * means an existing run matched `runId` or `idempotencyKey`; it is not an
 * error.
 *
 * @experimental The API surface may change before stabilizing.
 */
export interface TaskReceipt {
  runId: string;
  definition: string;
  accepted: boolean;
  status: TaskStatus;
  createdAt: number;
  /** @internal The runs a `latest` or debounced arrival skipped, in lane order. */
  superseded?: string[];
  /** @internal A `drop` arrival at a busy lane: nothing was stored. */
  dropped?: true;
}

/**
 * Read-only snapshot of one Task run, discriminated by status.
 *
 * @experimental The API surface may change before stabilizing.
 */
export type TaskRunSnapshot<Output extends TaskValue> =
  | {
      runId: string;
      definition: string;
      status: "pending";
      /** Set when the run ran and now sleeps or backs off until `wakeAt`. */
      waitReason?: TaskWaitReason;
      wakeAt?: number;
      createdAt: number;
      statusMessage?: string;
      metadata?: Record<string, TaskJson>;
    }
  | {
      runId: string;
      definition: string;
      status: "running";
      attempt: number;
      startedAt: number;
      createdAt: number;
      statusMessage?: string;
      metadata?: Record<string, TaskJson>;
    }
  | {
      runId: string;
      definition: string;
      status: "completed";
      result: Output;
      createdAt: number;
      settledAt: number;
      metadata?: Record<string, TaskJson>;
    }
  | {
      runId: string;
      definition: string;
      status: "error";
      error: TaskError;
      createdAt: number;
      settledAt: number;
      metadata?: Record<string, TaskJson>;
    }
  | {
      runId: string;
      definition: string;
      status: "aborted";
      reason?: string;
      createdAt: number;
      settledAt: number;
      metadata?: Record<string, TaskJson>;
    }
  | {
      runId: string;
      definition: string;
      status: "skipped";
      reason?: string;
      createdAt: number;
      settledAt: number;
      metadata?: Record<string, TaskJson>;
    };

/**
 * Typed handle for one named Task definition, returned by
 * `tasks.create()`. The handle holds no state of its own; it addresses runs
 * of its definition through the owning capability.
 *
 * @experimental The API surface may change before stabilizing.
 */
export interface Task<Input, Output extends TaskValue> {
  readonly name: string;

  /** Durably accept a run and return without waiting for terminal state. */
  run(input: Input, options?: TaskRunOptions): Promise<TaskReceipt>;

  /** Read one run of this definition. */
  get(runId: string): Promise<TaskRunSnapshot<Output> | null>;

  /** Read one run of this definition by its idempotency key. */
  getByIdempotencyKey(
    idempotencyKey: string
  ): Promise<TaskRunSnapshot<Output> | null>;

  /** Request cooperative cancellation. True when a live run was cancelled. */
  cancel(runId: string, reason?: string): Promise<boolean>;
}

/** @internal Raw `cf_agents_task_runs_2` SQLite row. */
export type TaskRunRow = {
  run_id: string;
  definition: string;
  input: string | null;
  status: TaskStatus;
  result: string | null;
  error_name: string | null;
  error_message: string | null;
  status_message: string | null;
  metadata: string | null;
  idempotency_key: string | null;
  retain: number;
  attempt: number;
  generation: string | null;
  next_at: number | null;
  wait_reason: TaskWaitReason | null;
  cancel_requested: number;
  cancel_reason: string | null;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  settled_at: number | null;
  lane: string | null;
  seq: number | null;
  notified: string | null;
  /** Pieces in `cf_agents_task_parts` holding an input too large for the row. */
  input_parts: number | null;
  /** The run's checkpoint entries as one JSON object, until it settles. */
  checkpoint: string | null;
};

/**
 * @internal One run as host code reads it synchronously: every field the
 * record keeps, whatever its status.
 */
export interface TaskRecord {
  readonly runId: string;
  readonly definition: string;
  readonly status: TaskStatus;
  readonly attempt: number;
  readonly idempotencyKey?: string;
  readonly metadata?: Record<string, TaskJson>;
  /** A pending run that waits: `sleep`, `retry` or `park`. */
  readonly waitReason?: TaskWaitReason;
  readonly result?: TaskValue;
  readonly error?: TaskError;
  /** Why an `aborted`, `skipped` or parked run ended or waits. */
  readonly reason?: string;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly settledAt?: number;
}

/**
 * @internal Options of a framework definition (`Tasks.register`).
 */
export interface TaskRegisterOptions {
  /**
   * Called in host context when a run of this definition is accepted, when
   * an attempt claims it, and when it ends. The terminal call happens at
   * least once: a throw or a reset before it returns delivers it again
   * (30 s later after a throw), and `wait()` resolves only after it returned.
   * It gets the run's record as stored at the call.
   */
  onStatus?(record: TaskRecord): void | Promise<void>;
  /**
   * Attempts a run may start before it ends `error`: an attempt is counted,
   * and committed, before the handler runs. Omitted: no limit.
   */
  maxAttempts?: number;
  /**
   * Called in host context when the alarm's memory-limit breaker seals a
   * run of this definition, before the run is failed and its row dropped:
   * the definition's last chance to say how the run ended. A throw is
   * logged and the seal goes on.
   */
  onSealed?(runId: string): void | Promise<void>;
  /**
   * Keep a run's checkpoint after it settles, until the run is deleted:
   * managed fibers are inspected with their last snapshot.
   */
  keepCheckpoint?: boolean;
  /**
   * @internal
   * A settled run of this definition keeps no input: nothing runs it
   * again, so nothing reads it. The input goes in the write that records
   * the terminal `onStatus` call as delivered, so no statement is added.
   * Needs `onStatus`.
   */
  dropInput?: boolean;
  /**
   * @internal
   * Of the settled runs of this definition in a lane, keep the ones at
   * the last `count` lane places and delete the older ones, except those
   * whose metadata has `spareMetadataKey` (a spared run still takes a
   * place). Older runs are looked for when a run of ANY definition
   * settles at a lane place that `every` divides (a lane's places are
   * shared), so the other settles pay no statement for it and a lane
   * holds fewer than `count + every` such runs. Open runs are never
   * touched.
   */
  keepSettled?: { count: number; every: number; spareMetadataKey?: string };
  /**
   * How long an attempt's claim lasts before its run counts as interrupted;
   * renewed by its wake while the attempt runs in this isolate, so that
   * wake is also the object's keep-alive. Fibers use the keep-alive
   * interval. Omitted: the step timeout plus slack.
   */
  claimMs?: number;
  /**
   * Runs start only attached (`start: "now"`) and each attempt ends before
   * its caller returns, so no wake job is armed for the accept or the
   * claim. A reset still loses nothing: the next start makes an interrupted
   * attempt due and wakes it then.
   */
  attached?: true;
}

/** @internal Raw `cf_agents_task_steps` SQLite row. */
export type TaskStepRow = {
  run_id: string;
  step_name: string;
  kind: "do" | "sleep";
  state: "running" | "waiting" | "completed" | "failed";
  result: string | null;
  error_name: string | null;
  error_message: string | null;
  attempt: number;
  next_at: number | null;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  completed_at: number | null;
};
