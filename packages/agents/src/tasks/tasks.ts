/**
 * Durable replayable execution for Lifecycle Objects. `Tasks` owns the
 * `cf_agents_task_runs_2` and `cf_agents_task_steps_2` tables, the definitions registry, run
 * acceptance, generation-fenced claiming, and due-run processing.
 *
 * Tasks consumes only the standard capability services: storage, the job
 * queue, the host invocation boundary, events, and routing. A run's storage
 * and step journal always live where it was accepted; only its deadline
 * mirrors as one Lifecycle queue job, routed to the root Lifecycle when
 * accepted on a routed sub-agent, since only the root owns the physical
 * alarm. Definition handlers run through Lifecycle's host invocation
 * boundary. Interrupted work replays: completed steps return journaled
 * results and handlers resume from durable evidence.
 */

import { nanoid } from "nanoid";
import { LifecycleCapability } from "../lifecycle/capability";
import type { LifecycleRouteContext } from "../lifecycle/capability";
import type { MemoryLimitContext } from "../lifecycle/capability-runner";
import type {
  LifecycleJobContext,
  LifecycleJobOutcome
} from "../lifecycle/job-queue";
import { isDurableObjectMemoryLimitReset, isPlatformFailure } from "../retries";
import { SqlError } from "../sql-error";
import { SqlName } from "../sql-name";
import { FOLDED_BY_KEY, RUN_LIST_COLUMNS, TaskStore } from "./store";
import { hasTable } from "../lifecycle/schema";
import type { TaskTables } from "./store";
import { createTaskStepEngine } from "./engine-port";
import { parseTaskDuration } from "./duration";
import { MissingTaskDefinitionError } from "./errors";
import { TaskSettlement } from "./settlement";
import type { TaskEventType, TasksOptions } from "./options";
import {
  AttemptSupersededError,
  TaskCancellation,
  isTaskCancellation,
  isTaskSuspension,
  ReplayStep,
  toErrorSummary,
  type TaskStepEngine,
  type ResolvedStepPolicy
} from "./replay";
import {
  deserializeTaskValue,
  MAX_FRAMEWORK_METADATA_BYTES,
  MAX_PARTED_INPUT_BYTES,
  MAX_SERIALIZED_BYTES,
  serializeTaskValue
} from "./serialization";
import type {
  Task,
  TaskCallbacks,
  TaskHandlers,
  TaskInput,
  TaskJson,
  TaskOutput,
  TaskRegisterOptions,
  TaskRecord,
  TaskFrameworkDefinition,
  TaskReceipt,
  TaskRunOptions,
  TaskRunRow,
  TaskRunSnapshot,
  TaskStatus,
  TaskValue,
  TaskWaitReason
} from "./types";

/**
 * A composition-root fallback for definition names outside the declared
 * map. The value type is the input-erased handler form (`TaskCallbacks`),
 * so a host resolving concretely-typed definitions casts once, here, and
 * nowhere else.
 */
export type TaskDefinitionResolver = (
  name: string
) => TaskCallbacks[string] | undefined;

const taskDefinitionResolvers = new WeakMap<object, TaskDefinitionResolver>();

/**
 * @internal Supply a composition-root fallback for definition names outside
 * the declared map. Frameworks use this to attach internal definitions (for
 * example a future Agent compatibility layer) without occupying the host's
 * constructor map; resolved handlers still run inside the Lifecycle host
 * boundary. The resolver must return the same definition for a name on
 * every Durable Object wake, or that name's in-flight runs cannot resume.
 */
export function setTaskDefinitionResolver(
  tasks: Tasks<never>,
  resolver: TaskDefinitionResolver
): void {
  taskDefinitionResolvers.set(tasks, resolver);
}

/**
 * 2 renames the run statuses and adds `cf_agents_task_checkpoint`; 3 adds
 * lanes and `skipped`; 4 moves the checkpoint into the run's `checkpoint`
 * column and drops that table.
 */
const CURRENT_FIBER_SCHEMA_VERSION = 5;

const DEFAULT_STEP_POLICY: ResolvedStepPolicy = {
  retryLimit: 5,
  retryDelayMs: 1000,
  backoff: "exponential",
  timeoutMs: 5 * 60 * 1000
};

/**
 * Slack added to the default step timeout to form the claim deadline — the
 * durable recovery backstop that wakes the object when a claimed attempt's
 * isolate disappears.
 */
const CLAIM_SLACK_MS = 30_000;

const DEFAULT_LIST_LIMIT = 100;
const MAX_DEFINITION_NAME_LENGTH = 256;
/**
 * Queue-job id prefix for run wakes. Run IDs are caller-selectable, so the
 * job id namespaces them instead of exposing them verbatim to the shared
 * job id space.
 */
const WAKE_JOB_PREFIX = "task:";
/** The job that delivers terminal reports a reset or a throw cut short. */
const REPORT_JOB_ID = "tasks:reports";
const REPORT_JOB_FN = "reports";
/**
 * When a run's wake job should fire: its deadline, but no later than
 * {@link LIVE_WAKE_MS} from now while it runs.
 */
function wakeTime(
  row:
    | { next_at: number | null; status: string; generation: string | null }
    | undefined
): number | null {
  if (row?.next_at == null) return null;
  // A claimed run only: a struck one (claim stripped) waits out its backoff.
  return row.status === "running" &&
    row.generation !== null &&
    row.generation !== STRUCK_GENERATION
    ? Math.min(row.next_at, Date.now() + LIVE_WAKE_MS)
    : row.next_at;
}

/** Terminal reports one report job delivers before it hands on to the next. */
const REPORT_BATCH = 100;

/** Wait before delivering again a report whose `onStatus` threw. */
const REPORT_RETRY_MS = 30_000;
/** Normal Task deadline dispatch. */
const WAKE_JOB_FN = "wake";
/**
 * A platform failure that escapes an attempt (ReplayStep rethrows once the
 * step's own retry budget is spent) leaves the run claimed with a future
 * `next_at`. An in-driver retry would not re-run the step — `#executeRun`
 * returns at its claim guard — it would only read the claim back as a clean
 * `{ rescheduleAt }`, hiding the failure from the alarm boundary. One
 * attempt keeps JobDriver's platform-failure contract: the wake rejects, the
 * job row is preserved, and the platform re-runs the alarm on a fresh
 * invocation while the claim deadline stays the durable wake.
 */
const WAKE_JOB_RETRY = { maxAttempts: 1 } as const;
/**
 * How long one queue-driven attempt may hold the serial dispatch loop
 * before detaching. Correctness never depends on the inline await — the
 * claim backstop owns the durable wake — so this only trades a prompt
 * inline settle for queue liveness.
 */
const DISPATCH_BUDGET_MS = 5_000;

/**
 * How long a run whose attempt hit a transient platform failure waits before
 * its next attempt, in a live isolate. Matches the job driver's hold after a
 * platform failure.
 */
const PLATFORM_RETRY_MS = 30_000;

/**
 * Farthest a running run's wake may be while its attempt executes: the
 * attempt outlives its dispatch, so this wake is what notices a reset that
 * killed it (#2847). One alarm write per interval while a run executes.
 */
const LIVE_WAKE_MS = 5_000;
/**
 * The generation of a run whose attempt a platform failure ended in a live
 * isolate: no attempt holds it, so it is not polled, and a fresh isolate
 * replays it at once, as it does a claimed run.
 */
const STRUCK_GENERATION = "struck";

const UTF8 = new TextEncoder();

/** The most settled runs one `trimSettled` call reads and deletes. */
const TRIM_BATCH = 100;

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "error",
  "aborted",
  "skipped"
]);

/**
 * A wake job's payload. Owner fields are set only on a wake a root mirrored
 * for a sub-agent's run before sub-agents kept their own; the root hands
 * those over when they come due.
 */
type TaskWakeJobPayload = {
  readonly runId: string;
  readonly owner_path?: string | null;
  readonly owner_path_key?: string | null;
};

function isTaskWakeJobPayload(value: unknown): value is TaskWakeJobPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as TaskWakeJobPayload).runId === "string"
  );
}

/** A root handing a run wake it mirrored for a sub-agent back to it. */
type TaskAdoptMessage = { readonly type: "adopt" };

/**
 * Who drives an accepted run's first attempt (`TaskRunOptions.start`):
 * `warm` starts it detached in the caller's invocation, `queued` leaves it
 * to the durable wake, and `attached` lets the caller drive and await it.
 */
type TaskStartMode = "warm" | "queued" | "attached";

/** One live execution attempt in this isolate. */
type ActiveAttempt = {
  readonly generation: string;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
};

/** Filters accepted by {@link Tasks.list}. */
export type TaskListOptions = {
  definition?: string;
  status?: TaskStatus | TaskStatus[];
  limit?: number;
};

/** Filters accepted by {@link Tasks.delete}. */
export type TaskDeleteOptions = {
  /** Only runs of this definition. */
  definition?: string;
  status?: Array<"completed" | "error" | "aborted" | "skipped">;
  settledBefore?: Date;
  limit?: number;
};

/**
 * @internal How the end of a run that a later arrival took the place of
 * (the `latest` policy) begins: the reason is this, then that run's id.
 */
export const SUPERSEDED_BY = "superseded by ";

/**
 * Durable replayable execution for a Lifecycle Object.
 *
 * Declare named definitions in the constructor and install the instance with
 * `Lifecycle.use()`. The constructor map is the registry: it is rebuilt on
 * every Durable Object wake, so in-flight runs always resolve their
 * persisted definition names. Each definition's handler replays from the
 * beginning on every execution attempt; completed steps return journaled
 * results, sleeps consult persisted deadlines, and interrupted work
 * continues from the first unfinished step after process loss.
 *
 * @experimental The API surface may change before stabilizing.
 */
export class Tasks<
  Handlers extends TaskHandlers = TaskCallbacks
> extends LifecycleCapability {
  readonly #definitions: TaskHandlers;
  readonly #registered = new Map<string, TaskFrameworkDefinition>();
  /** Terminal reports under way whose guard is the report job. */
  #guardedReports = 0;
  /** A replay of owed reports is under way; its job must stay. */
  #replaying = false;
  /** Reports are owed to the report job; nothing may cancel it. */
  #reportsOwed = false;
  readonly #active = new Map<string, ActiveAttempt>();
  /**
   * `local` of each run accepted in this isolate whose caller still waits
   * for its first attempt; removed when that caller's `run()` (or the warm
   * attempt) ends.
   */
  readonly #locals = new Map<string, unknown>();
  /** Options of definitions registered with any. */
  readonly #registeredOptions = new Map<string, TaskRegisterOptions>();
  /** Callers of {@link wait}, by run id; removed when they resolve. */
  readonly #waiters = new Map<
    string,
    Set<{ createdAt: number; resolve: (record: TaskRecord) => void }>
  >();
  /** Runs whose terminal report is being delivered in this isolate. */
  readonly #reporting = new Set<string>();
  /**
   * Per lane and definition, the lane place `trimSettled` has looked
   * through in this isolate.
   */
  readonly #trimmedThrough = new Map<string, number>();
  /**
   * The lanes and definitions (as in `#trimmedThrough`) whose last look
   * filled its batch: their next settle looks again, wherever it stands.
   */
  readonly #trimAgain = new Set<string>();
  /** Lanes {@link holdLane} holds in this isolate. */
  readonly #heldLanes = new Set<string>();
  /**
   * Lanes whose cancelled head's attempt is still returning in this
   * isolate, with how many such attempts: the lane's next run waits for
   * them, so no two handlers of a lane run at once.
   */
  readonly #drainingLanes = new Map<string, number>();
  #storeInstance: TaskStore | undefined;
  readonly #stepDefaults: ResolvedStepPolicy;
  readonly #onError: ((error: unknown) => void | Promise<void>) | undefined;
  /** When this isolate's start began: runs accepted before it are older. */
  #isolateStartedAt = 0;
  /** This instance's tables, resolved once. */
  readonly #tables: TaskTables;
  /** This instance's schema version key. */
  readonly #schemaVersionKey: string;
  /** Whether this instance carries agents 0.34's runs in (the default one). */
  readonly #carriesReleased: boolean;
  /** The table earlier versions kept this instance's runs in. */
  readonly #earlierRuns: string;
  /** And their steps. */
  readonly #earlierSteps: string;
  /** When the earlier tables were last carried from. */
  readonly #carriedAtKey: string;

  /**
   * Create a Tasks capability.
   *
   * @param options - Named definitions plus default step retry/timeout
   * policy and alarm batching. Declaring `definitions` types {@link run} and
   * {@link handle} against the map — names and inputs are checked where the
   * handlers are declared and where runs start. Names outside the map are
   * rejected unless a composition-root resolver supplies them.
   */
  constructor(options: TasksOptions<Handlers> = {}) {
    super("tasks", options.name);
    const table = (name: string) => new SqlName(this.store.table(name));
    // Runs are kept in a table of their own name: agents 0.34 reads and
    // writes the earlier one in its own shape, and must find it as it left
    // it after a rollback. Only the default instance has a table 0.34
    // knows.
    this.#carriesReleased = options.name === undefined;
    this.#earlierRuns = this.store.table("task_runs");
    this.#earlierSteps = this.store.table("task_steps");
    this.#carriedAtKey = this.store.key("tasks_carried_at");
    const runs = "task_runs_2";
    this.#tables = {
      runs: table(runs),
      steps: table("task_steps_2"),
      parts: table("task_parts"),
      // Tasks' index names predate `store.index()`; kept as they are.
      runsIndex: {
        definition: table(`${runs}_definition`),
        idempotencyKey: table(`${runs}_idempotency_key`),
        lane: table(`${runs}_lane`)
      }
    };
    this.#schemaVersionKey = this.store.key("tasks_schema_version");
    this.#definitions = options.definitions ?? {};
    this.#stepDefaults = {
      retryLimit: options.retries?.limit ?? DEFAULT_STEP_POLICY.retryLimit,
      retryDelayMs:
        options.retries?.delay !== undefined
          ? parseTaskDuration(options.retries.delay, "retries.delay")
          : DEFAULT_STEP_POLICY.retryDelayMs,
      backoff: options.retries?.backoff ?? DEFAULT_STEP_POLICY.backoff,
      timeoutMs:
        options.stepTimeout !== undefined
          ? parseTaskDuration(options.stepTimeout, "stepTimeout")
          : DEFAULT_STEP_POLICY.timeoutMs
    };
    this.#onError = options.onError;
  }

  #claimTimeoutMs(definition: string): number {
    const claimMs = this.#registeredOptions.get(definition)?.claimMs;
    return claimMs ?? this.#stepDefaults.timeoutMs + CLAIM_SLACK_MS;
  }

  /** The SQL store over this Lifecycle's storage (see `store.ts`). */
  get #store(): TaskStore {
    this.#storeInstance ??= new TaskStore(this.lifecycle.storage, this.#tables);
    return this.#storeInstance;
  }

  // ── Definitions ──────────────────────────────────────────────────────────

  /** Resolve a name to its declared or composition-root-supplied handler. */
  #resolveDefinition(name: string): TaskCallbacks[string] | undefined {
    // SAFETY: declared definitions are constrained with `never` parameters
    // so concrete definition types satisfy the map under contravariance; the
    // values passed at dispatch were parsed from rows this definition's name
    // was persisted with.
    return (this.#definitions[name] ??
      this.#registered.get(name) ??
      taskDefinitionResolvers.get(this)?.(name)) as
      | TaskCallbacks[string]
      | undefined;
  }

  /** True when a name resolves to a runnable definition. */
  #hasDefinition(name: string): boolean {
    return this.#resolveDefinition(name) !== undefined;
  }

  #validateDefinitionName(name: string): void {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error("Task definition names must be non-empty strings");
    }
    if (name.length > MAX_DEFINITION_NAME_LENGTH) {
      throw new Error(
        `Task definition name exceeds ${MAX_DEFINITION_NAME_LENGTH} characters`
      );
    }
    if (name.startsWith("__cf")) {
      throw new Error(
        `Task definition names must not use the reserved "__cf" prefix`
      );
    }
    if (!this.#hasDefinition(name)) {
      throw new Error(
        `Unknown Task definition "${name}": not declared on this Tasks`
      );
    }
  }

  /**
   * @internal Framework aperture: register one reserved (`__cf`-prefixed)
   * Task definition directly on this instance, bypassing the constructor's
   * `definitions` map so a host's own subclass layers can each declare their
   * own `definitions` / `taskDefinitions` field without colliding with — or
   * being silently clobbered by — a framework's internal names. Call once per
   * name from the owning host's own constructor, unconditionally, so the
   * definition is rebuilt identically on every Durable Object wake: an
   * in-flight run resolves the same handler for its persisted definition name
   * every time, or it cannot resume.
   *
   * Throws if `name` does not carry the reserved `__cf` prefix — this is not
   * a general-purpose registration path; declare ordinary definitions in the
   * constructor's `definitions` map instead — or if `name` is already
   * registered, which is always a real conflict: this method runs exactly
   * once per name per Tasks construction.
   */
  register(
    name: string,
    definition: TaskFrameworkDefinition,
    options: TaskRegisterOptions = {}
  ): void {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error("Task definition names must be non-empty strings");
    }
    if (name.length > MAX_DEFINITION_NAME_LENGTH) {
      throw new Error(
        `Task definition name exceeds ${MAX_DEFINITION_NAME_LENGTH} characters`
      );
    }
    if (!name.startsWith("__cf")) {
      throw new Error(
        `register() requires a "__cf"-prefixed reserved definition name, got "${name}"`
      );
    }
    if (Object.hasOwn(this.#definitions, name) || this.#registered.has(name)) {
      throw new Error(
        `Task definition "${name}" is already registered on this Tasks capability`
      );
    }
    if (options.dropInput && !options.onStatus) {
      throw new Error(
        `Task definition "${name}": dropInput needs onStatus (the input goes with the terminal report's write)`
      );
    }
    this.#registered.set(name, definition);
    if (
      options.onStatus ||
      options.onSealed ||
      options.maxAttempts !== undefined ||
      options.keepCheckpoint ||
      options.dropInput ||
      options.keepSettled ||
      options.claimMs !== undefined ||
      options.attached
    ) {
      this.#registeredOptions.set(name, options);
    }
  }

  // ── Starting runs ────────────────────────────────────────────────────────

  /**
   * Durably accept one run and return a receipt. The same `idempotencyKey`
   * or `runId` joins the existing run (`accepted: false`) instead of
   * creating a second. A reused one with a different input throws an error
   * named `TaskInputConflictError`; object key order does not count as
   * different. A framework definition (`register()`) joins whatever the
   * input: its callers key a run by what it is for, not by its data.
   */
  async run<Name extends keyof Handlers & string>(
    definition: Name,
    input?: TaskInput<Handlers[Name]>,
    options?: TaskRunOptions
  ): Promise<TaskReceipt> {
    const framework = this.#registered.has(definition);
    if (!framework) this.#validateDefinitionName(definition);
    const start = options?.start;
    if (start !== "now" && this.#registeredOptions.get(definition)?.attached) {
      throw new Error(`Task "${definition}" starts only with start: "now"`);
    }
    const receipt = await this.#accept(
      definition,
      input,
      options,
      start === "alarm" ? "queued" : start === "now" ? "attached" : "warm",
      !framework
    );
    if (start === "now" && receipt.accepted) {
      try {
        await this.#executeRun(receipt.runId);
      } finally {
        this.#locals.delete(receipt.runId);
      }
    }
    return receipt;
  }

  /**
   * A typed handle scoped to one declared definition: its `run`, `get`,
   * `getByIdempotencyKey`, and `cancel` see only that definition's runs. The
   * handle is a pure lens over this capability — it holds no state and may
   * be created at any time.
   */
  handle<Name extends keyof Handlers & string>(
    definition: Name
  ): Task<TaskInput<Handlers[Name]>, TaskOutput<Handlers[Name]>> {
    this.#validateDefinitionName(definition);
    return {
      name: definition,
      run: (input, options) => this.run(definition, input, options),
      get: (runId) => this.#snapshot(runId, definition),
      getByIdempotencyKey: (idempotencyKey) =>
        this.#snapshotByKey(idempotencyKey, definition),
      cancel: (runId, reason) => this.#cancelScoped(runId, definition, reason)
    };
  }

  /** Cancel through a handle: another definition's run is not visible. */
  async #cancelScoped(
    runId: string,
    definition: string,
    reason?: string
  ): Promise<boolean> {
    await this.lifecycle.ready();
    const row = this.#store.getRun(runId);
    if (!row || row.definition !== definition) return false;
    return this.cancel(runId, reason);
  }

  // ── Lifecycle capability hooks ───────────────────────────────────────────

  /**
   * During startup: give a new run of `lane` the position of the lane's
   * first open run accepted before this isolate started, moving those
   * runs one place back. Returns the run's placement, or undefined when the
   * lane holds no such run.
   */
  #placeAheadOfEarlier(
    lane: string,
    now: number
  ): { open: boolean; seq: number } | undefined {
    const since = this.#isolateStartedAt;
    const [first] = this.#store.sql<{ seq: number }>`
      SELECT seq FROM ${this.#tables.runs}
      WHERE lane = ${lane} AND status IN ('pending', 'running')
        AND created_at < ${since}
      ORDER BY seq LIMIT 1
    `;
    if (first === undefined) return undefined;
    this.#store.sql`
      UPDATE ${this.#tables.runs} SET seq = seq + 1, updated_at = ${now}
      WHERE lane = ${lane} AND status IN ('pending', 'running')
        AND created_at < ${since}
    `;
    // Runs this startup already placed ahead stay ahead of this one.
    const [ahead] = this.#store.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM ${this.#tables.runs}
      WHERE lane = ${lane} AND status IN ('pending', 'running')
        AND created_at >= ${since} AND seq < ${first.seq}
    `;
    return { open: (ahead?.n ?? 0) > 0, seq: first.seq };
  }

  /** Migrate storage and reconcile run deadlines during Lifecycle startup. */
  async onStart(): Promise<void> {
    this.#isolateStartedAt = Date.now();
    // Each step looks at what is there, so a step a reset repeats, or one
    // a newer table makes moot, does nothing.
    const sql = this.lifecycle.storage.sql;
    // Once a start: the tables are made, then the earlier table's runs
    // are carried in.
    let carried = false;
    const carry = () => {
      if (carried) return;
      carried = true;
      this.#store.ensureTables();
      this.#store.carryEarlierRuns({
        runs: this.#earlierRuns,
        steps: this.#earlierSteps,
        released: this.#carriesReleased,
        carriedAtKey: this.#carriedAtKey
      });
    };
    this.lifecycle.schema.migrateSync({
      version: CURRENT_FIBER_SCHEMA_VERSION,
      legacyKey: this.#schemaVersionKey,
      steps: {
        // Every earlier schema kept its runs in the table this one
        // carries them from, whatever its columns were.
        3: carry,
        // 3 → 4: the checkpoint moves into the run row (the runs' own
        // table has the column from the start).
        4: () => {
          carry();
          if (hasTable(sql, this.store.table("task_checkpoint"))) {
            this.#store.moveCheckpointTable();
          }
        },
        // 4 → 5: the runs are in a table of their own name.
        5: carry
      }
    });
    // agents 0.34 writes its version key back when it starts (this version
    // keeps one record instead), so the key being there says it has run
    // since: what it wrote is carried in.
    if (
      this.#carriesReleased &&
      this.lifecycle.storage.kv.get(this.#schemaVersionKey) !== undefined
    ) {
      this.lifecycle.storage.transactionSync(carry);
      this.lifecycle.storage.kv.delete(this.#schemaVersionKey);
    }
    this.#reconcile();
    await this.#syncAllWakes();
    await this.#handOverSoon();
    if (this.#hasUnreported()) await this.#pushReportJob();
  }

  /**
   * TEMPORARY, for wakes a root mirrored for a sub-agent's runs before this
   * release: make them due now, so each is handed over on this start's
   * first alarm. Remove with the next minor release.
   */
  async #handOverSoon(): Promise<void> {
    const now = Date.now();
    for (const job of this.lifecycle.jobs.list()) {
      if (
        job.time > now &&
        isTaskWakeJobPayload(job.payload) &&
        job.payload.owner_path
      ) {
        await this.lifecycle.jobs.reschedule(job.id, now);
      }
    }
  }

  /** Drive one due run's wake dispatched by the Lifecycle event loop. */
  async onJob(
    context: LifecycleJobContext
  ): Promise<LifecycleJobOutcome | void> {
    if (context.job.fn === REPORT_JOB_FN) {
      await this.#replayReports();
      return undefined;
    }
    const timing = isTaskWakeJobPayload(context.job.payload)
      ? context.job.payload
      : undefined;
    const runId = timing?.runId ?? context.job.id.slice(WAKE_JOB_PREFIX.length);

    if (timing?.owner_path) {
      // TEMPORARY hand-over (see #handOverSoon): any call starts the
      // sub-agent, whose own start reconciles the run into its own queue,
      // woken through the root. A gone path drops the mirror.
      // The call is bounded like any dispatch: a slow sub-agent start runs
      // on by itself, and the mirror is looked at again later.
      const call = this.lifecycle.routes
        .to(
          {
            key: timing.owner_path_key ?? timing.owner_path,
            data: timing.owner_path
          },
          { type: "adopt" } satisfies TaskAdoptMessage
        )
        .then(
          () => "done" as const,
          (error: unknown) => {
            // Kept for a later try, whatever failed: a failed hand-over is
            // not the run's own failure.
            console.error(`error handing Task run "${runId}" over`, error);
            return "failed" as const;
          }
        );
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<"budget">((resolve) => {
        budgetTimer = setTimeout(() => resolve("budget"), DISPATCH_BUDGET_MS);
      });
      try {
        const winner = await Promise.race([call, budget]);
        if (winner === "done") return undefined;
        // The caught call: a failure in the sub-agent is its own, and must
        // not strike (and so seal) the root's only wake for the run.
        if (winner === "budget") this.lifecycle.trackAlarmWork(call);
        return { rescheduleAt: Date.now() + DISPATCH_BUDGET_MS * 6 };
      } finally {
        clearTimeout(budgetTimer);
      }
    }

    return this.#dispatchRun(runId);
  }

  /**
   * The terminal update's clause that clears a settled run's checkpoint,
   * unless its definition keeps it (`keepCheckpoint`).
   */
  #clearCheckpointSql(): string {
    const kept = [...this.#registeredOptions]
      .filter(([, options]) => options.keepCheckpoint)
      .map(([name]) => name);
    if (kept.length === 0) return "checkpoint = NULL";
    const names = kept.map((name) => `'${name.replaceAll("'", "''")}'`);
    return `checkpoint = CASE WHEN definition IN (${names.join(", ")}) THEN checkpoint ELSE NULL END`;
  }

  /**
   * Push a live attempt's claim forward, once half of it is used: its wake
   * comes back every LIVE_WAKE_MS, and a write each time would be wasted.
   */
  #refreshClaim(runId: string): void {
    const definition = this.#store.getRun(runId)?.definition ?? "";
    const now = Date.now();
    const timeout = this.#claimTimeoutMs(definition);
    this.#store.sql`
      UPDATE ${this.#tables.runs}
      SET next_at = ${now + timeout}, updated_at = ${now}
      WHERE run_id = ${runId} AND status = 'running'
        AND (next_at IS NULL OR next_at < ${now + timeout / 2})
    `;
  }

  /**
   * Drive one local due run to its next durable boundary, bounded by the
   * dispatch budget, and return the wake outcome for this capability's own
   * queue job.
   */
  async #dispatchRun(runId: string): Promise<LifecycleJobOutcome> {
    // A held lane's run (or one queued behind its head) waits for
    // releaseLane() or its head's settle to wake it again.
    const row = this.#store.getRun(runId);
    if (row && TERMINAL_STATUSES.has(row.status)) {
      // A wake kept for a terminal report a reset cut short.
      if (this.#reporting.has(runId)) {
        return { rescheduleAt: Date.now() + REPORT_RETRY_MS };
      }
      await this.#deliverTerminal(runId, row.retain !== 0);
      return undefined;
    }
    if (!this.#laneAllows(row)) return undefined;
    const active = this.#liveAttempt(runId);
    if (active) {
      // A live attempt in this isolate: its wake comes back in
      // LIVE_WAKE_MS.
      this.#refreshClaim(runId);
      this.lifecycle.trackAlarmWork(active.promise);
      return this.#wakeOutcome(runId);
    }
    // Dispatch is bounded: the queue drives jobs serially, so this attempt
    // may not hold the loop for its full step budget. Short attempts (the
    // common case — memoized replays, quick steps) settle inline; a longer
    // one detaches at the budget and keeps executing while this isolate
    // lives. Durability does not depend on the await: the claim backstop in
    // the run row is the wake that survives isolate death, and a detached
    // settle re-syncs the wake mirror, superseding the outcome returned
    // below (newer pushes win over drive results).
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<"budget">((resolve) => {
      budgetTimer = setTimeout(() => resolve("budget"), DISPATCH_BUDGET_MS);
    });
    const runAttempt = this.#executeRun(runId, true);
    const attempt = runAttempt.then(() => "settled" as const);
    try {
      // A platform failure inside the budget rejects the race and re-enters
      // the driver's deferral path unchanged.
      const winner = await Promise.race([attempt, budget]);
      if (winner === "budget") {
        // Hand off the attempt's canonical promise — the one a later
        // claim-backstop wake finds in #active — so re-tracking is the
        // driver's documented no-op. The wrapper only unwinds it.
        this.lifecycle.trackAlarmWork(
          this.#active.get(runId)?.promise ?? runAttempt
        );
        return this.#wakeOutcome(runId);
      }
    } finally {
      clearTimeout(budgetTimer);
    }
    return this.#wakeOutcome(runId);
  }

  /**
   * Alarm memory-limit breaker policy (#1825) for the run whose wake struck.
   *
   * The run row is the durable source of truth: startup reconciliation
   * re-derives due-now wakes from it, so the breaker's queue-row backoff
   * and purge alone cannot contain a run whose attempt deterministically
   * exhausts memory — a fresh isolate would resurrect it immediately. On a
   * strike the run's claim is stripped and its deadline pushed to the
   * backoff wake: the row keeps its state, so a struck `running` row still
   * reads as an interrupted attempt (`step.interrupted`) when it is
   * reclaimed, while reconciliation leaves the claimless row alone instead
   * of flooring its deadline to now. When the breaker seals, the run
   * terminally fails with an observable `task:failed` outcome.
   */
  async onMemoryLimit(context: MemoryLimitContext): Promise<void> {
    const job = context.executing;
    if (job?.capability !== this.capabilityId) return;
    const timing = isTaskWakeJobPayload(job.payload) ? job.payload : undefined;
    const runId = timing?.runId ?? job.id.slice(WAKE_JOB_PREFIX.length);

    // A wake mirrored for a sub-agent (see #handOverSoon) owns no run here.
    if (timing?.owner_path) return;
    await this.#applyMemoryLimit(runId, context);
  }

  /** Apply the alarm memory-limit breaker policy (#1825) to one run. */
  async #applyMemoryLimit(
    runId: string,
    context: MemoryLimitContext
  ): Promise<void> {
    if (context.sealed) {
      const row = this.#store.getRun(runId);
      const onSealed =
        row && (row.status === "pending" || row.status === "running")
          ? this.#registeredOptions.get(row.definition)?.onSealed
          : undefined;
      if (onSealed) {
        try {
          await onSealed(runId);
        } catch (error) {
          console.error("[agents/tasks] onSealed threw", error);
        }
      }
      await this.#settleFailed(runId, null, {
        name: "TaskMemoryLimitSealed",
        message:
          "Sealed by the alarm circuit breaker (#1825) after consecutive " +
          "resets during the alarm (for example the memory limit)."
      });
      return;
    }
    if (context.nextTime === undefined) return;
    const now = Date.now();
    this.#store.write(
      `UPDATE ${this.#tables.runs}
       SET generation = NULL,
           next_at = CASE
             WHEN next_at IS NULL OR next_at < ? THEN ?
             ELSE next_at
           END,
           updated_at = ?
       WHERE run_id = ?
         AND status IN ('pending', 'running')`,
      [context.nextTime, context.nextTime, now, runId]
    );
    await this.#syncWake(runId);
  }

  /**
   * The queue outcome for one run's wake job, derived from the run row's
   * authoritative `next_at` after dispatch. A same-id `#syncWake` push made
   * mid-drive supersedes this return at the queue (newer pushes win over
   * drive results), but both are computed from the same row, so the row is
   * the single source of truth for whether — and when — the run wakes
   * again either way.
   */
  #wakeOutcome(runId: string): LifecycleJobOutcome {
    const rows = this.#store.sql<{
      next_at: number | null;
      status: string;
      generation: string | null;
    }>`
      SELECT next_at, status, generation FROM ${this.#tables.runs}
      WHERE run_id = ${runId}
        AND status IN ('pending', 'running')
    `;
    const next = wakeTime(rows[0]);
    return next === null ? undefined : { rescheduleAt: next };
  }

  /**
   * Mirror one run's authoritative deadline into the Lifecycle job queue:
   * a non-terminal run with a `next_at` gets one job (id = `task:` plus the
   * run id, so a retime is a same-id replace); anything else cancels the
   * mirror. The prefix keeps caller-selected run IDs inside Tasks' own job
   * namespace. Every durable mutation of a run's deadline or state funnels
   * through here.
   *
   * @returns False when the queue already carried exactly this wake and
   * nothing was written — a same-values upsert is still a billed row write.
   */
  async #syncWake(
    runId: string,
    options: { createdAt?: number } = {}
  ): Promise<boolean> {
    const rows = this.#store.sql<{
      next_at: number | null;
      status: string;
      generation: string | null;
      created_at: number;
    }>`
      SELECT next_at, status, generation, created_at FROM ${this.#tables.runs}
      WHERE run_id = ${runId}
        AND status IN ('pending', 'running')
    `;
    // A later run took this id (the earlier one was deleted): its wake is
    // its own.
    if (
      options.createdAt !== undefined &&
      rows[0] !== undefined &&
      rows[0].created_at !== options.createdAt
    ) {
      return true;
    }
    const next = wakeTime(rows[0]);

    const jobId = `${WAKE_JOB_PREFIX}${runId}`;
    if (next === null) {
      await this.lifecycle.jobs.cancel(jobId);
      return true;
    }
    const existing = this.lifecycle.jobs.get(jobId);
    if (
      existing?.fn === WAKE_JOB_FN &&
      existing.time === next &&
      existing.retry?.maxAttempts === WAKE_JOB_RETRY.maxAttempts
    ) {
      return false;
    }
    await this.lifecycle.jobs.push({
      id: jobId,
      fn: WAKE_JOB_FN,
      time: next,
      payload: { runId } satisfies TaskWakeJobPayload,
      retry: WAKE_JOB_RETRY
    });
    return true;
  }

  /**
   * In a sub-agent: the root handing over a wake it mirrored. Being called
   * started this sub-agent, and its start already put the run's wake in its
   * own queue, so there is nothing left to do.
   */
  async onRoute(context: LifecycleRouteContext): Promise<unknown> {
    if ((context.payload as TaskAdoptMessage).type !== "adopt") {
      throw new Error("Unknown routed Tasks message");
    }
    return true;
  }

  /** Mirror every non-terminal run into the queue (startup reconcile). */
  async #syncAllWakes(): Promise<void> {
    const rows = this.#store.sql<{ run_id: string }>`
      SELECT run_id FROM ${this.#tables.runs}
      WHERE status IN ('pending', 'running')
        AND next_at IS NOT NULL
    `;
    // On restart the mirror usually survived alongside the run row (same
    // storage), so most rows write nothing; wakes from before the one-attempt
    // policy are rewritten once.
    let pushed = false;
    for (const { run_id } of rows) {
      if (await this.#syncWake(run_id)) pushed = true;
    }
    // Pushes re-arm the physical alarm as a side effect; a reconcile that
    // wrote nothing must recover a lost alarm explicitly.
    if (rows.length > 0 && !pushed) await this.lifecycle.jobs.rearm();
  }

  // ── Inspection and control ───────────────────────────────────────────────

  /** Read one run by ID across all definitions. */
  async get(runId: string): Promise<TaskRunSnapshot<TaskValue> | null> {
    return this.#snapshot(runId);
  }

  /** Read one run by idempotency key across all definitions. */
  async getByIdempotencyKey(
    idempotencyKey: string
  ): Promise<TaskRunSnapshot<TaskValue> | null> {
    return this.#snapshotByKey(idempotencyKey);
  }

  /** List runs, newest first. */
  async list(
    options: TaskListOptions = {}
  ): Promise<TaskRunSnapshot<TaskValue>[]> {
    await this.lifecycle.ready();
    let query = `SELECT * FROM ${this.#tables.runs} WHERE 1 = 1`;
    const params: (string | number)[] = [];
    if (options.definition !== undefined) {
      query += " AND definition = ?";
      params.push(options.definition);
    }
    const states = Array.isArray(options.status)
      ? options.status
      : options.status !== undefined
        ? [options.status]
        : [];
    if (states.length > 0) {
      query += ` AND status IN (${states.map(() => "?").join(", ")})`;
      params.push(...states);
    }
    query += " ORDER BY created_at DESC, run_id DESC LIMIT ?";
    params.push(options.limit ?? DEFAULT_LIST_LIMIT);
    let rows: unknown[];
    try {
      rows = this.lifecycle.storage.sql.exec(query, ...params).toArray();
    } catch (cause) {
      throw new SqlError(query, cause);
    }
    // SAFETY: the query selects * from Tasks' own schema.
    return (rows as TaskRunRow[]).map((row) => this.#store.rowToSnapshot(row));
  }

  /**
   * Cancel one run.
   *
   * The run settles `aborted` at once; a live attempt's signal aborts, and
   * nothing it writes afterwards lands.
   *
   * @returns True when a non-terminal run accepted the request.
   */
  async cancel(runId: string, reason?: string): Promise<boolean> {
    await this.lifecycle.ready();
    const row = this.#store.getRun(runId);
    if (!row || TERMINAL_STATUSES.has(row.status)) return false;

    const active = this.#liveAttempt(runId);
    if (active) {
      // The run's lane waits for the attempt to return: it may still be
      // writing (a stopped reply stores what it streamed).
      if (row.lane != null) this.#drainLane(row.lane, active.promise);
      // Settled now: the attempt's signal aborts, and nothing it writes
      // afterwards lands (its generation no longer owns the run).
      active.controller.abort(new TaskCancellation(reason));
      await this.#settleCancelled(runId, active.generation, reason);
      return true;
    }
    // A parked run settles in one write: #settleCancelled's UPDATE records
    // the request bits itself, so a separate request write would touch the
    // same row twice in the same synchronous block (one durable commit
    // either way — the split bought no crash evidence).
    await this.#settleCancelled(runId, null, reason);
    return true;
  }

  /**
   * Delete retained terminal runs and their step journals.
   *
   * @returns The number of runs deleted.
   */
  async delete(options: TaskDeleteOptions = {}): Promise<number> {
    await this.lifecycle.ready();
    const states = options.status ?? [
      "completed",
      "error",
      "aborted",
      "skipped"
    ];
    if (states.length === 0) return 0;
    let query = `SELECT run_id, definition, created_at FROM ${this.#tables.runs} WHERE status IN (${states.map(() => "?").join(", ")})`;
    const params: (string | number)[] = [...states];
    if (options.definition !== undefined) {
      query += " AND definition = ?";
      params.push(options.definition);
    }
    if (options.settledBefore) {
      query += " AND settled_at < ?";
      params.push(options.settledBefore.getTime());
    }
    query += " ORDER BY settled_at ASC LIMIT ?";
    params.push(options.limit ?? DEFAULT_LIST_LIMIT);
    let rows: unknown[];
    try {
      rows = this.lifecycle.storage.sql.exec(query, ...params).toArray();
    } catch (cause) {
      throw new SqlError(query, cause);
    }
    for (const row of rows as Array<{
      run_id: string;
      definition: string;
      created_at: number;
    }>) {
      this.#store.deleteRun(row.run_id);
      this.#forgetEarlier(row);
      this.#emit("task:deleted", {
        runId: row.run_id,
        definition: row.definition
      });
    }
    return rows.length;
  }

  // ── Acceptance ───────────────────────────────────────────────────────────

  async #accept(
    definition: string,
    input: unknown,
    options: TaskRunOptions = {},
    startMode: TaskStartMode = "warm",
    inputMustMatch = false
  ): Promise<TaskReceipt> {
    await this.lifecycle.ready();
    if (options.runId !== undefined && options.runId.length === 0) {
      throw new Error("runId must be a non-empty string when provided");
    }
    if (
      options.idempotencyKey !== undefined &&
      options.idempotencyKey.length === 0
    ) {
      throw new Error(
        "idempotencyKey must be a non-empty string when provided"
      );
    }

    // A framework definition's input may outgrow one row (Think's
    // submissions carry whole message lists).
    const inputJson = serializeTaskValue(
      input,
      `input for Task definition "${definition}"`,
      this.#registered.has(definition)
        ? MAX_PARTED_INPUT_BYTES
        : MAX_SERIALIZED_BYTES
    );
    const metadataJson = serializeTaskValue(
      options.metadata,
      `metadata for Task definition "${definition}"`,
      this.#registered.has(definition)
        ? MAX_FRAMEWORK_METADATA_BYTES
        : MAX_SERIALIZED_BYTES
    );

    const byRunId =
      options.runId !== undefined
        ? this.#store.getRun(options.runId)
        : undefined;
    const byKey = () =>
      options.idempotencyKey !== undefined
        ? this.#store.getRunByKey(options.idempotencyKey)
        : undefined;
    // A run a carry folded into the one that holds its key (accepted first
    // here, while agents 0.34 accepted this one during a rollback) answers
    // by that run: a repeat under its own id and the key joins it.
    const existing =
      this.#foldedInto(byRunId, options.idempotencyKey) ?? byRunId ?? byKey();
    if (existing) {
      if (existing.definition !== definition) {
        throw new Error(
          `Task run "${existing.run_id}" already belongs to definition ` +
            `"${existing.definition}"; refusing to reuse its ` +
            `${options.runId !== undefined ? "run ID" : "idempotency key"} for ` +
            `"${definition}"`
        );
      }
      // The idempotency key is the deduplication authority: a run matched
      // by its key joins even when the caller requested a different (still
      // unused) runId — the receipt carries the real id. The reverse is a
      // conflict: a run matched by ID whose stored key differs from the
      // provided one would silently bind the caller's key to nothing.
      if (
        options.idempotencyKey !== undefined &&
        existing.idempotency_key !== options.idempotencyKey
      ) {
        throw new Error(
          `Task run "${existing.run_id}" carries idempotency key ` +
            `${existing.idempotency_key === null ? "none" : `"${existing.idempotency_key}"`}; ` +
            `refusing to join it with conflicting key "${options.idempotencyKey}"`
        );
      }
      // Joining a run that was started with other input would drop the
      // caller's work without a word. The same data in another key order
      // is the same input.
      if (
        inputMustMatch &&
        existing.input !== inputJson &&
        canonicalJson(existing.input) !== canonicalJson(inputJson)
      ) {
        const error = new Error(
          `Task run "${existing.run_id}" was started with a different input; ` +
            `a reused ${byRunId ? "run ID" : "idempotency key"} ` +
            `must carry the same input`
        );
        error.name = "TaskInputConflictError";
        throw error;
      }
      // A prior accept can throw after already durably inserting this row —
      // most likely here, on the wake mirror, rather than on the insert
      // itself — so a caller retrying the same runId or idempotencyKey
      // after a failure needs this join to repair a missing or stale
      // mirror, not just report accepted:false against a row nothing will
      // ever wake.
      await this.#syncWake(existing.run_id);
      return {
        runId: existing.run_id,
        definition,
        accepted: false,
        status: existing.status,
        createdAt: existing.created_at
      };
    }

    const runId = options.runId ?? `task_${nanoid()}`;
    const lane = options.lane ?? null;
    const policy = options.policy ?? "queue";
    const debounceMs = typeof policy === "object" ? policy.debounceMs : 0;
    if (options.policy !== undefined && lane === null) {
      throw new Error("A Task run's policy needs a lane");
    }
    if (!Number.isFinite(debounceMs) || debounceMs < 0) {
      throw new Error("A Task run's debounceMs must be a finite number >= 0");
    }
    let skipped: TaskRunRow[] = [];
    let busy = false;
    if (lane !== null && policy !== "queue") {
      busy = this.#store.laneHead(lane) !== undefined;
      if (busy && policy === "drop") {
        return {
          runId,
          definition,
          accepted: false,
          dropped: true,
          status: "skipped",
          createdAt: Date.now()
        };
      }
      // From here to the insert nothing awaits, so a second arrival sees
      // this one's skip and its run together.
      if (busy)
        skipped = this.#skipLaneRows(lane, `${SUPERSEDED_BY}${runId}`, false);
    }
    const superseded = skipped.map((row) => row.run_id);
    const now = Date.now();
    const placed = this.#store.placeInput(runId, inputJson);
    // A run queued behind its lane's open run waits with no deadline (and
    // no wake job) until that run settles. A debounced arrival at a busy
    // lane keeps its quiet period as its deadline, wait reason `debounce`:
    // it starts when it is the head and the period is over.
    let place = lane === null ? null : this.#store.lanePlace(lane);
    // A caller waiting here during startup (an `onStart` that awaits its
    // own run) goes ahead of the lane's runs left from before this isolate:
    // those run only after startup, so behind them it would wait forever.
    if (
      lane !== null &&
      place?.open &&
      options.local !== undefined &&
      startMode !== "queued" &&
      this.lifecycle.status() === "starting"
    ) {
      place = this.#placeAheadOfEarlier(lane, now) ?? place;
    }
    const queued = place?.open ?? false;
    const debounceUntil = busy && debounceMs > 0 ? now + debounceMs : null;
    this.#store.sql`
      INSERT INTO ${this.#tables.runs}
        (run_id, definition, input, status, metadata, idempotency_key, retain,
         attempt, next_at, wait_reason, cancel_requested, created_at,
         updated_at, lane, seq, input_parts, checkpoint)
      VALUES
        (${runId}, ${definition}, ${placed.input}, 'pending', ${metadataJson},
         ${options.idempotencyKey ?? null}, ${options.retain === false ? 0 : 1},
         0, ${debounceUntil ?? (queued ? null : now)},
         ${debounceUntil !== null ? "debounce" : policy === "queue" || policy === "drop" ? null : "overlap"},
         0, ${now}, ${now},
         ${lane}, ${place?.seq ?? null}, ${placed.parts},
         ${options.checkpoint ? JSON.stringify(options.checkpoint) : null})
    `;
    // Before the wake is published: an attempt this isolate starts from it
    // (the alarm can win the claim) still gets the caller's `local`.
    if (options.local !== undefined && startMode !== "queued") {
      this.#locals.set(runId, options.local);
    }
    // The run starts only once its `pending` report returned: its wake is
    // published after it (a reset in between leaves the row's deadline,
    // which the next start mirrors).
    await this.#report(runId);
    // The runs it replaced settle after its `pending` report: settling them
    // can move the lane on to this run and start it.
    if (skipped.length > 0) {
      await this.#finishSkipped(skipped, `${SUPERSEDED_BY}${runId}`);
    }
    // A run started now outside a lane, or a lane's free head that this
    // isolate starts at once for a caller holding its `local`, gets its first
    // wake from the claim that follows; until then its row's deadline is the
    // wake a restart reconciles.
    // A new run queued in a lane has no deadline, so no wake to cancel.
    const noWakeYet =
      lane === null
        ? startMode === "attached"
        : debounceUntil === null &&
          (queued || (startMode === "warm" && options.local !== undefined));
    if (!noWakeYet) {
      try {
        await this.#syncWake(runId);
      } catch (error) {
        // The caller gets the throw and owns its closure again.
        this.#locals.delete(runId);
        throw error;
      }
    }
    this.#emit("task:accepted", { runId, definition, accepted: true });

    // Warm path: begin the first attempt immediately when the host is past
    // startup. The durable deadline above is authoritative either way.
    if (startMode === "warm") {
      // A lane run its caller holds the `local` of starts now, during
      // startup too: a host's `onStart` may wait for it.
      if (
        this.lifecycle.status() === "starting" &&
        (lane === null || options.local === undefined)
      ) {
        this.#locals.delete(runId);
      } else {
        void this.#executeRun(runId, false, lane !== null && !queued)
          .catch(() => {})
          // A lane run queued behind another keeps its `local` until its
          // first attempt here takes it, or it ends without one.
          .finally(() => {
            if (lane === null) this.#locals.delete(runId);
          });
      }
    }

    return {
      runId,
      definition,
      accepted: true,
      status: "pending",
      createdAt: now,
      ...(superseded.length ? { superseded } : {})
    };
  }

  // ── Execution ────────────────────────────────────────────────────────────

  /** Claim and drive one due run to its next durable boundary. */
  /**
   * @param byOwnWake - The run's own wake job is dispatching it: that job's
   *   outcome moves it to the claim deadline, so the claim needs no push.
   */
  async #executeRun(
    runId: string,
    byOwnWake = false,
    laneHead = false
  ): Promise<void> {
    if (this.#liveAttempt(runId)) return;
    // Read now: the caller that passed it may finish before the claim lands.
    const local = this.#locals.get(runId);
    const row = this.#store.getRun(runId);
    if (!row || TERMINAL_STATUSES.has(row.status)) return;
    // A caller that just found this run at its lane's head need not read
    // the lane again; a run since queued behind another has no deadline.
    const known =
      laneHead && row.next_at !== null && !this.#laneHeld(row.lane ?? "");
    if (!known && !this.#laneAllows(row)) {
      // A debounced run still queued when its quiet period ends just waits
      // its turn from now on: no deadline, no wake, until the lane moves;
      // a later latest or debounced arrival still replaces it.
      if (
        row.wait_reason === "debounce" &&
        row.next_at !== null &&
        row.next_at <= Date.now()
      ) {
        this.#store.sql`
          UPDATE ${this.#tables.runs}
          SET next_at = NULL, wait_reason = 'overlap', updated_at = ${Date.now()}
          WHERE run_id = ${runId} AND status = 'pending' AND attempt = 0
        `;
        await this.#syncWake(runId);
      }
      return;
    }

    const now = Date.now();
    if (row.cancel_requested === 1) {
      await this.#settleCancelled(runId, null, row.cancel_reason ?? undefined);
      return;
    }
    if (row.next_at !== null && row.next_at > now) return;
    // A parked run waits for settle(), or for its `until`; a wake that
    // raced its park (a facet's routed dispatch, say) must not run it again.
    if (
      row.status === "pending" &&
      row.wait_reason === "park" &&
      row.next_at === null
    ) {
      return;
    }

    const handler = this.#resolveDefinition(row.definition);
    if (!handler) {
      const error = new MissingTaskDefinitionError(row.definition);
      console.error(error.message);
      await this.#settleFailed(runId, null, toErrorSummary(error));
      await this.#observeError(error);
      return;
    }

    // Unclean interruption: the previous attempt's isolate is gone. The
    // claim below replays the handler; completed steps return journaled
    // results, and the interrupted step rides `step.interrupted` as the
    // durable evidence the handler branches on.
    const interrupted =
      row.status === "running" ? this.#interruptedStep(runId) : null;
    if (row.status === "running") {
      this.#emit("task:attempt:interrupted", {
        runId,
        definition: row.definition,
        attempt: row.attempt,
        step: interrupted?.name ?? null
      });
    }

    const cap = this.#registeredOptions.get(row.definition)?.maxAttempts;
    if (cap !== undefined && row.attempt >= cap) {
      await this.#settleFailed(runId, null, {
        name: "TaskInterruptedError",
        message: `Interrupted ${row.attempt} times`
      });
      return;
    }
    const generation = nanoid();
    const attempt = row.attempt + 1;
    this.#store.sql`
      UPDATE ${this.#tables.runs}
      SET status = 'running', attempt = ${attempt}, generation = ${generation},
          started_at = coalesce(started_at, ${now}),
          next_at = ${now + this.#claimTimeoutMs(row.definition)}, wait_reason = NULL,
          updated_at = ${now}
      WHERE run_id = ${runId}
        AND status IN ('pending', 'running')
    `;
    // Mirror the claim deadline before the handler runs: a push here clears
    // the queue row's in-flight marker, so it durably wins over a dispatch
    // that later returns a stale outcome past its own budget. A run its own
    // wake dispatches needs none: the dispatch's outcome is read from the
    // row after the claim. Nor does an attached attempt its caller started:
    // it ends before its caller returns.
    const attached =
      !byOwnWake && this.#registeredOptions.get(row.definition)?.attached;
    if (!attached && !byOwnWake) {
      await this.#syncWake(runId);
      // A cancel() that ran during that await found no live attempt and
      // settled the run itself. The claim is void then: start no handler.
      if (this.#store.getRun(runId)?.generation !== generation) return;
    }
    const capped = this.#registeredOptions.get(row.definition)?.maxAttempts;
    if (capped !== undefined) {
      // The attempt counts only once it is durable: a reset before the first
      // I/O would roll the claim back and the same attempt would run again.
      await this.lifecycle.storage.sync();
      if (this.#store.getRun(runId)?.generation !== generation) return;
    }
    await this.#report(runId);
    if (this.#store.getRun(runId)?.generation !== generation) return;

    const controller = new AbortController();
    // Emitted before the handler starts: invocation is synchronous up to the
    // first await, so the first step event would otherwise precede this one.
    this.#emit("task:attempt:started", {
      runId,
      definition: row.definition,
      attempt
    });
    // The attempt takes the caller's `local`: it is handed over once.
    if (local !== undefined) this.#locals.delete(runId);
    const promise = this.#runAttempt(
      row,
      handler,
      generation,
      attempt,
      controller,
      interrupted,
      now,
      local
    );
    this.#active.set(runId, { generation, controller, promise });
    try {
      await promise;
    } finally {
      // A run reusing this id may have started its own attempt since.
      if (this.#active.get(runId)?.generation === generation) {
        this.#active.delete(runId);
      }
    }
  }

  /**
   * The attempt running `runId` in this isolate, if it still owns the run:
   * one left behind by a cancel, or by a delete and a new run under the
   * same id, does not count.
   */
  #liveAttempt(runId: string): ActiveAttempt | undefined {
    const active = this.#active.get(runId);
    if (!active) return undefined;
    if (this.#store.getRun(runId)?.generation === active.generation) {
      return active;
    }
    return undefined;
  }

  /** Run one claimed attempt and persist its outcome, generation-fenced. */
  async #runAttempt(
    row: TaskRunRow,
    handler: TaskCallbacks[string],
    generation: string,
    attempt: number,
    controller: AbortController,
    interrupted: { name: string; attempt: number } | null,
    claimedAtMs: number,
    local: unknown
  ): Promise<void> {
    const runId = row.run_id;
    const input = deserializeTaskValue(this.#store.inputJson(row));
    const engine = this.#createEngine(
      runId,
      row.definition,
      generation,
      controller,
      claimedAtMs
    );
    const store = this.#store;
    // The checkpoint as the claim found it, read once: only this attempt
    // writes it from here on (every write is fenced to its generation), so
    // its reads come from here and each write updates both. Values are kept
    // as JSON so a caller that changes what it got changes nothing stored.
    const checkpoint = new Map<string, string>(
      Object.entries(
        row.checkpoint === null
          ? {}
          : (JSON.parse(row.checkpoint) as Record<string, TaskJson>)
      ).map(([key, value]) => [key, JSON.stringify(value)])
    );
    const step = new ReplayStep(engine, {
      startsLive: attempt === 1,
      interrupted,
      local,
      id: runId,
      attempt,
      signal: controller.signal,
      createdAt: row.created_at,
      checkpoint: {
        get: <T extends TaskJson>(key: string) => {
          const json = checkpoint.get(key);
          return json === undefined ? undefined : (JSON.parse(json) as T);
        },
        set: (key, value) => {
          // A write a newer attempt fenced out is not seen here either.
          if (store.setCheckpoint(runId, generation, key, value)) {
            checkpoint.set(key, JSON.stringify(value));
          }
        }
      }
    });

    try {
      const output = await this.lifecycle.runInHostContext(() =>
        handler(input, step)
      );
      if (output instanceof TaskSettlement) {
        await this.#settleReturned(row, generation, output);
        return;
      }
      const resultJson = serializeTaskValue(
        output,
        `result of Task definition "${row.definition}"`
      );
      // A run nobody keeps, reports or waits for is deleted in one write.
      const unread =
        row.retain === 0 &&
        !this.#registeredOptions.get(row.definition)?.onStatus &&
        !this.#waiters.has(runId);
      const settled =
        (unread && this.#deleteUnread(runId, generation)) ||
        this.#store.fencedWrite(
          runId,
          generation,
          `UPDATE ${this.#tables.runs}
           SET status = 'completed', result = ?, generation = NULL, ${this.#clearCheckpointSql()}, next_at = NULL,
               settled_at = ?, updated_at = ?
           WHERE run_id = ? AND generation = ? AND status = 'running'
             AND cancel_requested = 0`,
          [resultJson, Date.now(), Date.now()]
        );
      if (settled) {
        this.#emit("task:completed", { runId, definition: row.definition });
        await this.#finishTerminalSettlement(runId, row);
      } else {
        // A cancel requested while the attempt ran wins over its result.
        await this.#settleRequestedCancel(runId, generation);
      }
      // Fence rejected: a newer generation owns the run, and every deadline
      // mutation it makes funnels through its own #syncWake — a push here
      // would be a redundant job-row write.
    } catch (thrown) {
      await this.#settleThrown(row, generation, thrown);
    }
  }

  /**
   * Complete a run nobody keeps, reports or waits for by deleting it.
   * When the delete fails it is completed in place instead, so a finished
   * attempt is never taken for an interrupted one (#2305).
   */
  #deleteUnread(runId: string, generation: string): boolean {
    try {
      return this.#store.fencedWrite(
        runId,
        generation,
        `DELETE FROM ${this.#tables.runs}
         WHERE run_id = ? AND generation = ? AND status = 'running'
           AND cancel_requested = 0`,
        []
      );
    } catch (error) {
      console.error(`[tasks] deleting finished run "${runId}" failed`, error);
      return false;
    }
  }

  /**
   * Settle a run `aborted` when a cancel was requested while the attempt
   * holding `generation` ran.
   *
   * @returns Whether it did.
   */
  async #settleRequestedCancel(
    runId: string,
    generation: string
  ): Promise<boolean> {
    const current = this.#store.getRun(runId);
    if (current?.cancel_requested !== 1 || current.generation !== generation) {
      return false;
    }
    await this.#settleCancelled(
      runId,
      generation,
      current.cancel_reason ?? undefined
    );
    return true;
  }

  /** Persist a settlement a handler returned. */
  async #settleReturned(
    row: TaskRunRow,
    generation: string,
    settlement: TaskSettlement
  ): Promise<void> {
    const runId = row.run_id;
    const now = Date.now();
    if (await this.#settleRequestedCancel(runId, generation)) return;
    if (settlement.kind === "failed") {
      await this.#settleFailed(
        runId,
        generation,
        toErrorSummary(settlement.error)
      );
      return;
    }
    if (settlement.kind === "aborted") {
      await this.#settleCancelled(runId, generation, settlement.reason);
      return;
    }
    if (settlement.kind === "skipped") {
      const settled = this.#store.fencedWrite(
        runId,
        generation,
        `UPDATE ${this.#tables.runs}
         SET status = 'skipped', cancel_reason = ?, generation = NULL, ${this.#clearCheckpointSql()},
             next_at = NULL, settled_at = ?, updated_at = ?
         WHERE run_id = ? AND generation = ? AND status = 'running'`,
        [settlement.reason ?? null, now, now]
      );
      if (settled) {
        this.#emit("task:skipped", {
          runId,
          definition: row.definition,
          reason: settlement.reason ?? null
        });
        await this.#finishTerminalSettlement(runId, row);
      }
      return;
    }
    if (settlement.kind === "retry") {
      await this.#suspend(row, generation, "retry", settlement.wakeAt ?? now);
      return;
    }
    const parked = this.#store.fencedWrite(
      runId,
      generation,
      `UPDATE ${this.#tables.runs}
       SET status = 'pending', wait_reason = 'park', cancel_reason = ?,
           generation = NULL, next_at = ?, updated_at = ?
       WHERE run_id = ? AND generation = ? AND status = 'running'`,
      [settlement.reason ?? null, settlement.wakeAt ?? null, now]
    );
    if (parked) {
      this.#emit("task:waiting", {
        runId,
        definition: row.definition,
        reason: "park",
        wakeAt: settlement.wakeAt ?? null
      });
      await this.#syncWake(runId);
      await this.#report(runId);
    }
  }

  /** Leave a claimed run `pending` until `wakeAt`, fenced to its attempt. */
  async #suspend(
    row: TaskRunRow,
    generation: string,
    reason: TaskWaitReason,
    wakeAt: number
  ): Promise<void> {
    const runId = row.run_id;
    const suspended = this.#store.fencedWrite(
      runId,
      generation,
      `UPDATE ${this.#tables.runs}
       SET status = 'pending', wait_reason = ?, next_at = ?, generation = NULL,
           updated_at = ?
       WHERE run_id = ? AND generation = ? AND status = 'running'`,
      [reason, wakeAt, Date.now()]
    );
    if (suspended) {
      this.#emit("task:waiting", {
        runId,
        definition: row.definition,
        reason,
        wakeAt
      });
      await this.#syncWake(runId);
    }
  }

  /**
   * @internal End a run that no attempt runs in this isolate (parked, or
   * left `running` by a reset) as `outcome` says: a returned settlement, or
   * a value that completes it. Two settles that race end it once.
   *
   * @returns False unless the run was parked or interrupted.
   */
  async settle(
    runId: string,
    outcome: TaskSettlement | TaskValue,
    options: { checkpoint?: Record<string, TaskJson> } = {}
  ): Promise<boolean> {
    await this.lifecycle.ready();
    if (this.#liveAttempt(runId)) return false;
    const row = this.#store.getRun(runId);
    if (!row) return false;
    const parked = row.status === "pending" && row.wait_reason === "park";
    if (!parked && row.status !== "running") return false;
    // Take the run as an attempt of this call, so the settle writes below
    // are fenced like an attempt's and a racing settle finds nothing.
    const generation = nanoid();
    const claimed = this.#store.write(
      `UPDATE ${this.#tables.runs}
       SET status = 'running', generation = ?, wait_reason = NULL,
           updated_at = ?
       WHERE run_id = ? AND status = ? AND generation IS ?`,
      [generation, Date.now(), runId, row.status, row.generation]
    );
    if (claimed === 0) return false;
    for (const [key, value] of Object.entries(options.checkpoint ?? {})) {
      this.#store.setCheckpoint(runId, generation, key, value);
    }
    if (outcome instanceof TaskSettlement && outcome.kind === "retry") {
      // Written before the first await, so a racing settle finds the run
      // pending again and takes nothing.
      await this.#suspend(
        row,
        generation,
        "retry",
        outcome.wakeAt ?? Date.now()
      );
      return true;
    }
    if (outcome instanceof TaskSettlement) {
      await this.#settleReturned(row, generation, outcome);
      return true;
    }
    const now = Date.now();
    const settled = this.#store.fencedWrite(
      runId,
      generation,
      `UPDATE ${this.#tables.runs}
       SET status = 'completed', result = ?, generation = NULL, ${this.#clearCheckpointSql()}, next_at = NULL,
           settled_at = ?, updated_at = ?
       WHERE run_id = ? AND generation = ? AND status = 'running'`,
      [serializeTaskValue(outcome, `result of Task run "${runId}"`), now, now]
    );
    if (settled) {
      this.#emit("task:completed", { runId, definition: row.definition });
      await this.#finishTerminalSettlement(runId, row);
    }
    return true;
  }

  /** Persist a non-completed attempt outcome. */
  async #settleThrown(
    row: TaskRunRow,
    generation: string,
    thrown: unknown
  ): Promise<void> {
    const runId = row.run_id;

    if (thrown instanceof AttemptSupersededError) {
      // A newer attempt owns the run; this one unwinds without settling.
      return;
    }

    if (isPlatformFailure(thrown)) {
      // Platform-class failure (superseded isolate, memory-limit reset,
      // storage transient): not an application outcome, so the run must not
      // settle. Unwind and rethrow; a queue-driven dispatch defers through
      // the driver's platform-failure path. A memory-limit reset gets its
      // deadline from the breaker (`onMemoryLimit`). Any other one strips
      // the claim and replays the run (as interrupted) after a short wait:
      // left at its claim deadline, a live isolate would only poll it until
      // the claim ran out.
      if (!isDurableObjectMemoryLimitReset(thrown)) {
        try {
          const struck = this.#store.fencedWrite(
            runId,
            generation,
            `UPDATE ${this.#tables.runs}
             SET generation = ?, next_at = ?, updated_at = ?
             WHERE run_id = ? AND generation = ? AND status = 'running'`,
            [STRUCK_GENERATION, Date.now() + PLATFORM_RETRY_MS, Date.now()]
          );
          if (struck) await this.#syncWake(runId);
        } catch {
          // Storage is failing too: the claim deadline stays the wake.
        }
      }
      throw thrown;
    }

    if (isTaskCancellation(thrown)) {
      await this.#settleCancelled(runId, generation, thrown.reason);
      return;
    }
    // The attempt failed because a requested cancel aborted it.
    if (await this.#settleRequestedCancel(runId, generation)) return;

    if (isTaskSuspension(thrown)) {
      // A cancel requested mid-attempt wins over parking the run.
      const current = this.#store.getRun(runId);
      if (current?.cancel_requested === 1) {
        await this.#settleCancelled(
          runId,
          generation,
          current.cancel_reason ?? undefined
        );
        return;
      }
      await this.#suspend(row, generation, thrown.reason, thrown.wakeAt);
      return;
    }

    const summary = toErrorSummary(thrown);
    const failed = await this.#settleFailed(runId, generation, summary);
    if (failed) {
      console.error(
        `Task run "${runId}" (definition "${row.definition}") failed: ${summary.name}: ${summary.message}`
      );
    }
    await this.#observeError(thrown);
  }

  async #observeError(error: unknown): Promise<void> {
    if (!this.#onError) return;
    try {
      // Observing terminal failures is host-facing user code: run it inside
      // the host invocation boundary, like definition handlers.
      await this.lifecycle.runInHostContext(() => this.#onError?.(error));
    } catch {
      // swallow onError errors
    }
  }

  // ── Step engine port ─────────────────────────────────────────────────────

  #createEngine(
    runId: string,
    definition: string,
    generation: string,
    controller: AbortController,
    claimedAtMs: number
  ): TaskStepEngine {
    return createTaskStepEngine({
      store: this.#store,
      runId,
      generation,
      signal: controller.signal,
      claimTimeoutMs: () => this.#claimTimeoutMs(definition),
      claimedAtMs,
      claimRefreshAfterMs: CLAIM_SLACK_MS / 2,
      defaults: this.#stepDefaults,
      stepKeyPrefix:
        this.instanceName === undefined ? "" : `${this.capabilityId}:`,
      emit: (type, payload) =>
        this.#emit(type as TaskEventType, { runId, definition, ...payload })
    });
  }

  /** The step a lost attempt left mid-execution — replay-entry evidence. */
  #interruptedStep(runId: string): { name: string; attempt: number } | null {
    const rows = this.#store.sql<{ step_name: string; attempt: number }>`
      SELECT step_name, attempt FROM ${this.#tables.steps}
      WHERE run_id = ${runId} AND state = 'running'
      ORDER BY started_at DESC
      LIMIT 1
    `;
    return rows[0]
      ? { name: rows[0].step_name, attempt: rows[0].attempt }
      : null;
  }

  /**
   * Settle one run as cancelled and sync its queue mirror. Fenced when a
   * generation is supplied.
   */
  async #settleCancelled(
    runId: string,
    generation: string | null,
    reason: string | undefined
  ): Promise<void> {
    const now = Date.now();
    let settled: boolean;
    if (generation !== null) {
      settled = this.#store.fencedWrite(
        runId,
        generation,
        `UPDATE ${this.#tables.runs}
         SET status = 'aborted', cancel_requested = 1, cancel_reason = ?,
             generation = NULL, ${this.#clearCheckpointSql()}, next_at = NULL, settled_at = ?, updated_at = ?
         WHERE run_id = ? AND generation = ?
           AND status = 'running'`,
        [reason ?? null, now, now]
      );
    } else {
      const written = this.#store.write(
        `UPDATE ${this.#tables.runs}
         SET status = 'aborted', cancel_requested = 1, cancel_reason = ?,
             generation = NULL, ${this.#clearCheckpointSql()}, next_at = NULL, settled_at = ?, updated_at = ?
         WHERE run_id = ?
           AND status IN ('pending', 'running')`,
        [reason ?? null, now, now, runId]
      );
      settled = written > 0;
    }
    const row = settled ? this.#store.getRun(runId) : undefined;
    if (row) {
      this.#emit("task:cancelled", {
        runId,
        definition: row.definition,
        reason: reason ?? null
      });
      await this.#finishTerminalSettlement(runId, row);
    }
  }

  /**
   * Settle one run as failed and sync its queue mirror. Fenced when a
   * generation is supplied.
   */
  async #settleFailed(
    runId: string,
    generation: string | null,
    error: { name: string; message: string }
  ): Promise<boolean> {
    const now = Date.now();
    let settled: boolean;
    if (generation !== null) {
      settled = this.#store.fencedWrite(
        runId,
        generation,
        `UPDATE ${this.#tables.runs}
         SET status = 'error', error_name = ?, error_message = ?,
             generation = NULL, ${this.#clearCheckpointSql()}, next_at = NULL, settled_at = ?, updated_at = ?
         WHERE run_id = ? AND generation = ?
           AND status = 'running'`,
        [error.name, error.message, now, now]
      );
    } else {
      const written = this.#store.write(
        `UPDATE ${this.#tables.runs}
         SET status = 'error', error_name = ?, error_message = ?,
             generation = NULL, ${this.#clearCheckpointSql()}, next_at = NULL, settled_at = ?, updated_at = ?
         WHERE run_id = ?
           AND status IN ('pending', 'running')`,
        [error.name, error.message, now, now, runId]
      );
      settled = written > 0;
    }
    const row = settled ? this.#store.getRun(runId) : undefined;
    if (row) {
      this.#emit("task:failed", {
        runId,
        definition: row.definition,
        error: error.name
      });
      await this.#finishTerminalSettlement(runId, row);
    }
    return settled;
  }

  /** Apply terminal retention policy, then remove the run's wake mirror. */
  async #finishTerminalSettlement(
    runId: string,
    row: TaskRunRow | undefined
  ): Promise<void> {
    this.#dropLocal(runId);
    const onStatus =
      row && this.#registeredOptions.get(row.definition)?.onStatus;
    let guarded = false;
    if (onStatus) {
      // The terminal report must outlive a reset before it returns: the
      // run's wake stays until then (when due it delivers the report), and
      // a run with none (queued in a lane) gets the report job.
      if (!this.lifecycle.jobs.get(`${WAKE_JOB_PREFIX}${runId}`)) {
        guarded = true;
        this.#guardedReports++;
        await this.#pushReportJob(REPORT_RETRY_MS, false);
      }
    } else {
      await this.#syncWake(runId);
    }
    // Only the head settling moves its lane on: a run queued behind it that
    // ends (a cancel, a clear) leaves the head where it is.
    if (row?.lane != null && row.seq != null) {
      const head = this.#store.laneHead(row.lane);
      // The place the lane has finished through: this run's, unless it
      // ended behind an open one (a queued run that was cancelled), whose
      // place then says nothing about how far the lane got.
      this.#lookBehind(
        row,
        head?.seq != null && head.seq < row.seq ? head.seq - 1 : row.seq
      );
      if (head?.seq != null && head.seq > row.seq) {
        await this.#wakeLane(row.lane, head);
      }
    }
    const reported =
      row !== undefined &&
      (this.#registeredOptions.get(row.definition)?.onStatus !== undefined ||
        this.#waiters.has(runId));
    if (!reported) {
      if (row?.retain === 0) this.#store.deleteRun(runId);
      return;
    }
    try {
      await this.#deliverTerminal(runId, row.retain !== 0);
    } finally {
      if (guarded) await this.#releaseReportGuard();
    }
    if (onStatus) {
      await this.#syncWake(runId, { createdAt: row.created_at });
    }
  }

  /**
   * Report a run's status to its definition's `onStatus`, in host context.
   * A throw is logged; a non-terminal report is not repeated.
   */
  async #report(runId: string): Promise<void> {
    if (this.#registeredOptions.size === 0) return;
    const row = this.#store.getRun(runId);
    const onStatus =
      row && this.#registeredOptions.get(row.definition)?.onStatus;
    if (!row || !onStatus) return;
    try {
      await this.lifecycle.runInHostContext(() =>
        onStatus(this.#store.rowToRecord(row))
      );
    } catch (error) {
      console.error(`[tasks] onStatus of "${row.definition}" failed`, error);
    }
  }

  /**
   * Report a terminal run at least once: `notified` takes its status after
   * `onStatus` returns. A throw (or a reset before the write) leaves it
   * unreported, and the report job delivers it again.
   *
   * @returns The reported snapshot, or null when it is still unreported.
   */
  async #reportTerminal(runId: string): Promise<TaskRecord | null> {
    const row = this.#store.getRun(runId);
    if (!row || !TERMINAL_STATUSES.has(row.status)) return null;
    const record = this.#store.rowToRecord(row);
    const onStatus = this.#registeredOptions.get(row.definition)?.onStatus;
    if (!onStatus || row.notified === row.status) return record;
    if (this.#reporting.has(runId)) {
      // Still running in this isolate (a long report outlived its wake):
      // keep a wake, do not report twice.
      await this.#pushReportJob(REPORT_RETRY_MS);
      return null;
    }
    this.#reporting.add(runId);
    try {
      await this.lifecycle.runInHostContext(() => onStatus(record));
    } catch (error) {
      console.error(`[tasks] onStatus of "${row.definition}" failed`, error);
      await this.#pushReportJob(REPORT_RETRY_MS);
      return null;
    } finally {
      this.#reporting.delete(runId);
    }
    const options = this.#registeredOptions.get(row.definition);
    if (options?.dropInput) {
      // Its input goes with the same write, for the run that was reported
      // and no other: one deleted during the report, and its id taken by
      // a new run, is not this run any more.
      const own = this.#store.write(
        `UPDATE ${this.#tables.runs}
         SET notified = ?, input = NULL, input_parts = NULL
         WHERE run_id = ? AND status = ? AND created_at = ?`,
        [row.status, runId, row.status, row.created_at]
      );
      // One kept in pieces (a large one) has those deleted too.
      if (own > 0 && row.input_parts !== null) {
        this.#store
          .sql`DELETE FROM ${this.#tables.parts} WHERE run_id = ${runId}`;
      }
    } else {
      this.#store.sql`
        UPDATE ${this.#tables.runs} SET notified = ${row.status}
        WHERE run_id = ${runId} AND status = ${row.status}
      `;
    }
    return record;
  }

  /**
   * Arm the report job for `delayMs` from now. A job already due sooner is
   * left alone (a burst of settles must not keep postponing a retry); one
   * in flight is pushed again, so it outlives its dispatch.
   *
   * @param owed - Reports are owed to the job (a throw, a reset, a batch
   *   left over), so nothing may cancel it until it runs. False for the
   *   guard a terminal report holds only while it is under way.
   */
  async #pushReportJob(delayMs = 0, owed = true): Promise<void> {
    if (owed) this.#reportsOwed = true;
    const now = Date.now();
    const time = now + delayMs;
    const existing = this.lifecycle.jobs.get(REPORT_JOB_ID);
    if (existing && existing.time > now && existing.time <= time) return;
    await this.lifecycle.jobs.push({
      id: REPORT_JOB_ID,
      fn: REPORT_JOB_FN,
      time,
      retry: WAKE_JOB_RETRY
    });
  }

  /**
   * A terminal report that held the report job as its guard returned: the
   * job goes when no other report holds it and none is owed to it, so it
   * does not wake the object for nothing.
   */
  async #releaseReportGuard(): Promise<void> {
    this.#guardedReports--;
    if (this.#guardedReports === 0 && !this.#reportsOwed && !this.#replaying) {
      await this.lifecycle.jobs.cancel(REPORT_JOB_ID);
    }
  }

  /** Deliver the terminal reports a reset or a throw left undelivered. */
  async #replayReports(): Promise<void> {
    this.#reportsOwed = false;
    this.#replaying = true;
    try {
      await this.#replayBatch();
    } finally {
      this.#replaying = false;
    }
  }

  async #replayBatch(): Promise<void> {
    const names = [...this.#registeredOptions.keys()].filter(
      (name) => this.#registeredOptions.get(name)?.onStatus
    );
    if (names.length === 0) return;
    const rows = this.#store.sql<TaskRunRow>`
      SELECT * FROM ${this.#tables.runs}
      WHERE status IN ('completed', 'error', 'aborted', 'skipped')
        AND (notified IS NULL OR notified != status)
        AND definition IN (SELECT value FROM json_each(${JSON.stringify(names)}))
      ORDER BY settled_at LIMIT ${REPORT_BATCH}
    `;
    // A report that fails (it re-pushed the job) does not hold back the
    // ones after it.
    let failed = false;
    for (const row of rows) {
      const delivered = await this.#deliverTerminal(
        row.run_id,
        row.retain !== 0
      );
      // A run deleted meanwhile has nothing to retry.
      if (!delivered && this.#store.getRun(row.run_id)) failed = true;
    }
    // More may be waiting past this batch: the next one runs now, unless a
    // failure here keeps its back-off (the same runs would come first).
    if (rows.length === REPORT_BATCH && !failed) await this.#pushReportJob();
  }

  /**
   * Report a terminal run, then drop it if it is not retained and answer
   * its waiters.
   *
   * @returns False when the report did not go through (it is retried).
   */
  async #deliverTerminal(runId: string, retain: boolean): Promise<boolean> {
    const record = await this.#reportTerminal(runId);
    if (!record) return false;
    if (!retain) this.#store.deleteRun(runId);
    this.#resolveWaiters(runId, record);
    return true;
  }

  /** Resolve the waiters of this run (not of an earlier one of its id). */
  #resolveWaiters(runId: string, record: TaskRecord): void {
    const waiters = this.#waiters.get(runId);
    if (!waiters) return;
    for (const waiter of [...waiters]) {
      if (waiter.createdAt === record.createdAt) waiter.resolve(record);
    }
  }

  /**
   * @internal Whether a run is terminal and its terminal report (if its
   * definition has `onStatus`) returned.
   */
  isSettled(runId: string): boolean {
    const row = this.#store.getRun(runId);
    return row !== undefined && this.#rowSettled(row);
  }

  /** {@link isSettled} for a row already read. */
  #rowSettled(row: TaskRunRow): boolean {
    if (!TERMINAL_STATUSES.has(row.status)) return false;
    const onStatus = this.#registeredOptions.get(row.definition)?.onStatus;
    return !onStatus || row.notified === row.status;
  }

  /**
   * @internal Resolve with a run's record once it is settled
   * ({@link isSettled}); at once for one that already is, with the record
   * as it is on `timeoutMs`, with the record it had when deleted, and with
   * `null` for an unknown id or when `signal` aborts. The wait lives in this
   * isolate's memory.
   */
  async wait(
    runId: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<TaskRecord | null> {
    await this.lifecycle.ready();
    const row = this.#store.getRun(runId);
    if (!row) return null;
    if (this.#rowSettled(row)) return this.#store.rowToRecord(row);
    if (options.signal?.aborted) return null;
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = {
        createdAt: row.created_at,
        resolve: (record: TaskRecord) => done(record)
      };
      const done = (record: TaskRecord | null) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        const set = this.#waiters.get(runId);
        set?.delete(waiter);
        if (set?.size === 0) this.#waiters.delete(runId);
        resolve(record);
      };
      const onAbort = () => done(null);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(
          () => done(this.peek(runId) ?? null),
          options.timeoutMs
        );
      }
      let set = this.#waiters.get(runId);
      if (!set) this.#waiters.set(runId, (set = new Set()));
      set.add(waiter);
    });
  }

  /**
   * Forget a run's `local` that no attempt took (the run ended first), and
   * tell it: a `local` with a `dropped` function is called. What it throws
   * is logged: the settle that called it still reports and moves the lane on.
   */
  #dropLocal(runId: string): void {
    const local = this.#locals.get(runId);
    if (local === undefined) return;
    this.#locals.delete(runId);
    const dropped = (local as { dropped?: unknown }).dropped;
    if (typeof dropped !== "function") return;
    try {
      dropped.call(local);
    } catch (error) {
      console.error(
        `[tasks] run "${runId}": its local's dropped() threw:`,
        error
      );
    }
  }

  /**
   * Whether a run may start now: a run outside a lane always may; a lane
   * run only when it is its lane's head and the lane is not held.
   */
  #laneAllows(row: TaskRunRow | undefined): boolean {
    if (row?.lane == null) return true;
    if (this.#laneHeld(row.lane)) return false;
    return this.#store.laneHead(row.lane)?.run_id === row.run_id;
  }

  #hasUnreported(): boolean {
    const names = [...this.#registeredOptions.keys()].filter(
      (name) => this.#registeredOptions.get(name)?.onStatus
    );
    if (names.length === 0) return false;
    return (
      this.#store.sql`
        SELECT 1 FROM ${this.#tables.runs}
        WHERE status IN ('completed', 'error', 'aborted', 'skipped')
          AND (notified IS NULL OR notified != status)
          AND definition IN (SELECT value FROM json_each(${JSON.stringify(names)}))
        LIMIT 1
      `.length > 0
    );
  }

  /** Give a lane's head a deadline of now if it waits without one. */
  async #wakeLane(
    lane: string,
    head = this.#store.laneHead(lane)
  ): Promise<void> {
    if (this.#laneHeld(lane)) return;
    if (!head) return;
    if (
      head.status === "pending" &&
      head.next_at === null &&
      head.wait_reason !== "park"
    ) {
      const now = Date.now();
      this.#store.sql`
        UPDATE ${this.#tables.runs} SET next_at = ${now}, updated_at = ${now}
        WHERE run_id = ${head.run_id} AND status = 'pending'
      `;
    }
    // A run accepted in this isolate whose caller still holds its `local`
    // starts here, as the head before it did, not a wake later: its claim
    // mirrors its deadline, and until then the row's is the wake a restart
    // reconciles.
    if (!this.#locals.has(head.run_id)) {
      await this.#syncWake(head.run_id);
    } else {
      // An attempt that did not claim it, or threw first, leaves its wake to
      // the queue, as a head with no `local` gets.
      const runId = head.run_id;
      const claimed = () => (this.#store.getRun(runId)?.attempt ?? 1) > 0;
      void this.#executeRun(runId, false, true)
        .catch(() => {})
        .then(() => (claimed() ? undefined : this.#syncWake(runId)))
        .catch(() => {});
    }
  }

  /**
   * @internal One run's record, read synchronously (Tasks must have
   * started), or `undefined` for an unknown run.
   */
  peek(runId: string): TaskRecord | undefined {
    const row = this.#store.getRun(runId);
    return row && this.#store.rowToRecord(row);
  }

  /** @internal The run holding an idempotency key, read synchronously. */
  peekByIdempotencyKey(idempotencyKey: string): TaskRecord | undefined {
    const row = this.#store.getRunByKey(idempotencyKey);
    return row && this.#store.rowToRecord(row);
  }

  /**
   * @internal Records of one definition, read synchronously, oldest or
   * newest first. An empty `status` list matches nothing.
   */
  peekList(options: {
    /** One definition, or several read together in one query. */
    definition: string | readonly string[];
    /** Only runs of this lane. */
    lane?: string;
    status?: readonly TaskStatus[];
    /** Pending runs match only when parked (true) or only when not (false). */
    parked?: boolean;
    /** Only runs accepted with exactly this input. */
    input?: TaskJson;
    /**
     * False: the records come without results (and the rows are read
     * without inputs or checkpoints), for a listing that shows none.
     */
    results?: boolean;
    order?: "oldest" | "newest";
    /**
     * Only records after this one in `order`: the last record of the page
     * before, to read a long list a page at a time.
     */
    after?: { readonly createdAt: number; readonly runId: string };
    limit?: number;
  }): TaskRecord[] {
    if (options.status?.length === 0) return [];
    const definitions =
      typeof options.definition === "string"
        ? [options.definition]
        : options.definition;
    if (definitions.length === 0) return [];
    const params: (string | number)[] = [...definitions];
    const withResults = options.results !== false;
    let query = `SELECT ${withResults ? "*" : RUN_LIST_COLUMNS} FROM ${this.#tables.runs} WHERE ${
      definitions.length === 1
        ? "definition = ?"
        : `definition IN (${definitions.map(() => "?").join(", ")})`
    }`;
    if (options.lane !== undefined) {
      query += " AND lane = ?";
      params.push(options.lane);
    }
    if (options.input !== undefined) {
      query += " AND input = ?";
      params.push(serializeTaskValue(options.input, "input filter") ?? "");
    }
    if (options.status) {
      query += ` AND status IN (${options.status.map(() => "?").join(", ")})`;
      params.push(...options.status);
    }
    if (options.parked !== undefined) {
      query += ` AND (status != 'pending' OR (coalesce(wait_reason, '') = 'park') = ?)`;
      params.push(options.parked ? 1 : 0);
    }
    const direction = options.order === "oldest" ? "ASC" : "DESC";
    if (options.after !== undefined) {
      query += ` AND (created_at, run_id) ${direction === "ASC" ? ">" : "<"} (?, ?)`;
      params.push(options.after.createdAt, options.after.runId);
    }
    query += ` ORDER BY created_at ${direction}, run_id ${direction} LIMIT ?`;
    params.push(options.limit ?? DEFAULT_LIST_LIMIT);
    let rows: unknown[];
    try {
      rows = this.lifecycle.storage.sql.exec(query, ...params).toArray();
    } catch (cause) {
      throw new SqlError(query, cause);
    }
    // SAFETY: the query selects * from Tasks' own schema.
    return (rows as TaskRunRow[]).map((row) =>
      this.#store.rowToRecord(row, withResults)
    );
  }

  /**
   * The run that answers for `row` when a carry folded it into the holder
   * of its idempotency key: only for a repeat under that same key, and
   * while that run still holds it. Any other key is a conflict, as for
   * any run.
   */
  #foldedInto(
    row: TaskRunRow | undefined,
    idempotencyKey: string | undefined
  ): TaskRunRow | undefined {
    if (
      idempotencyKey === undefined ||
      row?.status !== "skipped" ||
      row.error_name !== FOLDED_BY_KEY ||
      row.error_message === null
    ) {
      return undefined;
    }
    let fold: { key?: unknown; into?: unknown };
    try {
      fold = JSON.parse(row.error_message) as typeof fold;
    } catch {
      return undefined;
    }
    if (fold.key !== idempotencyKey) return undefined;
    const holder = this.#store.getRunByKey(idempotencyKey);
    return holder?.run_id === fold.into ? holder : undefined;
  }

  /**
   * A run deleted here is deleted where agents 0.34 keeps its copy too, so
   * a rollback does not show it again (only a run it settled: this
   * version holds every open one).
   */
  #forgetEarlier(row: { run_id: string; created_at: number }): void {
    if (this.#carriesReleased) {
      this.#store.deleteEarlierCopy(
        { runs: this.#earlierRuns, steps: this.#earlierSteps },
        row.run_id,
        row.created_at
      );
    }
  }

  /**
   * @internal Delete one terminal run and what it kept.
   *
   * @returns False when the run is unknown or still open.
   */
  deleteRun(runId: string): boolean {
    const row = this.#store.getRun(runId);
    if (!row || !TERMINAL_STATUSES.has(row.status)) return false;
    this.#store.deleteRun(runId);
    this.#forgetEarlier(row);
    this.#emit("task:deleted", { runId, definition: row.definition });
    // A report in flight resolves its waiters when it returns.
    if (!this.#reporting.has(runId)) {
      this.#resolveWaiters(runId, this.#store.rowToRecord(row));
    }
    return true;
  }

  /**
   * @internal Delete the settled runs of a run's definition that stand
   * more than `keep` places behind it in its lane, except those whose
   * metadata has `spareMetadataKey`: what a definition's `keepSettled`
   * does when a run settles at a place its `every` divides, here for any
   * settled run.
   *
   * @returns How many runs were deleted, and how many the statement
   * returned (`read`): spared runs it passed over are not in that count.
   */
  trimSettled(
    runId: string,
    options: { keep: number; spareMetadataKey?: string }
  ): { deleted: number; read: number } {
    const row = this.#store.getRun(runId);
    if (!row || !TERMINAL_STATUSES.has(row.status)) {
      return { deleted: 0, read: 0 };
    }
    return this.#trimBehind(row, options.keep, options.spareMetadataKey);
  }

  /**
   * `keepSettled`, for the lane a run settled in: at a lane place a
   * definition's `every` divides, whichever definition's run stands there
   * (a lane's places are shared), its older settled runs in that lane are
   * looked for; and again right after a look that filled its batch.
   * The window is counted back from `finishedThrough`, the place the lane
   * has finished through, so a run cancelled far back in the queue does
   * not take the runs just ahead of the open ones.
   */
  #lookBehind(row: TaskRunRow, finishedThrough: number): void {
    if (row.lane == null || row.seq == null) return;
    for (const [definition, { keepSettled: kept }] of this.#registeredOptions) {
      if (!kept) continue;
      const again = this.#trimAgain.delete(`${row.lane}\n${definition}`);
      if (row.seq % kept.every !== 0 && !again) continue;
      this.#trimBehind(
        { lane: row.lane, seq: finishedThrough, definition },
        kept.count,
        kept.spareMetadataKey
      );
    }
  }

  /**
   * Delete the settled runs of `row`'s definition more than `keep` lane
   * places behind it. The window is counted in lane places, so a spared
   * run takes one. Open runs are never touched.
   *
   * A lane's places are looked at once in an isolate, and at most
   * `TRIM_BATCH` runs in one look, read without their inputs and results:
   * the first look works through everything behind the window, a batch
   * each (a look that filled its batch is followed by one at the next
   * settle, so a lane that grew before trims existed is cut down then),
   * and later ones read only the places that left the window since. A
   * run that was open when its place was passed stays until the next
   * isolate's looks.
   */
  #trimBehind(
    row: Pick<TaskRunRow, "lane" | "seq" | "definition">,
    keep: number,
    spareMetadataKey: string | undefined
  ): { deleted: number; read: number } {
    const none = { deleted: 0, read: 0 };
    if (row.lane == null || row.seq == null) return none;
    const through = row.seq - keep;
    const scope = `${row.lane}\n${row.definition}`;
    const marked = this.#trimmedThrough.get(scope);
    // A mark past this run's window is from before the lane was emptied
    // (a cleared chat numbers its places from one again): it says nothing
    // about the runs there now.
    const from = marked !== undefined && marked > through ? undefined : marked;
    if (from !== undefined && from >= through) return none;
    // A spared run is passed over in the statement, so a lane with many
    // of them still gets a full batch of the others. A key that is there
    // with a JSON null counts as there.
    const spared = spareMetadataKey ?? null;
    // The key is compared as a value, not written into a JSON path: a dot,
    // a quote or a backslash in it is part of the name.
    const behind = this.#store.sql<{ run_id: string; seq: number }>`
      SELECT run_id, seq FROM ${this.#tables.runs}
      WHERE lane = ${row.lane} AND seq <= ${through}
        AND seq > ${from ?? Number.MIN_SAFE_INTEGER}
        AND definition = ${row.definition}
        AND status IN ('completed', 'error', 'aborted', 'skipped')
        AND (${spared} IS NULL OR metadata IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM json_each(metadata) WHERE key = ${spared}
          ))
      ORDER BY seq LIMIT ${TRIM_BATCH}
    `;
    // A full batch leaves the rest for the next settle's look.
    const last = behind[behind.length - 1];
    const full = last !== undefined && behind.length === TRIM_BATCH;
    this.#trimmedThrough.set(scope, full ? last.seq : through);
    if (full) this.#trimAgain.add(scope);
    let deleted = 0;
    for (const old of behind) {
      this.#store.deleteRun(old.run_id);
      this.#emit("task:deleted", {
        runId: old.run_id,
        definition: row.definition
      });
      deleted++;
    }
    return { deleted, read: behind.length };
  }

  /**
   * @internal Write a run that an adopter carries forward from its own
   * older storage, once: a run already under `runId` is left alone. A
   * `running` one comes back as interrupted (its next attempt re-runs it);
   * terminal ones count as reported.
   *
   * @returns False when a run with this id exists.
   */
  async importRun(record: {
    runId: string;
    definition: string;
    status: TaskStatus;
    attempt: number;
    input?: TaskJson;
    metadata?: Record<string, TaskJson>;
    idempotencyKey?: string;
    lane?: string;
    error?: string;
    /** A completed run's result. */
    result?: TaskJson;
    retain?: boolean;
    checkpoint?: Record<string, TaskJson>;
    createdAt: number;
    startedAt?: number;
    settledAt?: number;
  }): Promise<boolean> {
    await this.lifecycle.ready();
    if (this.#store.getRun(record.runId)) return false;
    const open = record.status === "pending" || record.status === "running";
    const lane = record.lane ?? null;
    const queued =
      open && lane !== null && this.#store.laneHead(lane) !== undefined;
    const now = Date.now();
    const importedInput = this.#store.placeInput(
      record.runId,
      serializeTaskValue(
        record.input,
        `input of imported run "${record.runId}"`,
        MAX_PARTED_INPUT_BYTES
      )
    );
    this.#store.sql`
      INSERT INTO ${this.#tables.runs}
        (run_id, definition, input, status, metadata, idempotency_key, retain,
         attempt, generation, next_at, error_name, error_message,
         cancel_requested, cancel_reason, created_at, started_at, updated_at,
         settled_at, lane, seq, notified, input_parts, result, checkpoint)
      VALUES
        (${record.runId}, ${record.definition},
         ${importedInput.input},
         ${record.status},
         ${serializeTaskValue(record.metadata, `metadata of imported run "${record.runId}"`, MAX_FRAMEWORK_METADATA_BYTES)},
         ${record.idempotencyKey ?? null}, ${record.retain === false ? 0 : 1},
         ${record.attempt},
         ${record.status === "running" ? "imported" : null},
         ${open && !queued ? now : null},
         ${record.status === "error" ? "Error" : null},
         ${record.status === "error" ? (record.error ?? null) : null},
         0,
         ${record.status === "aborted" || record.status === "skipped" ? (record.error ?? null) : null},
         ${record.createdAt}, ${record.startedAt ?? null}, ${now},
         ${open ? null : (record.settledAt ?? now)}, ${lane},
         ${lane === null ? null : this.#store.nextLaneSeq(lane)},
         ${open ? null : record.status}, ${importedInput.parts},
         ${record.status === "completed" ? serializeTaskValue(record.result, `result of imported run "${record.runId}"`) : null},
         ${record.checkpoint && Object.keys(record.checkpoint).length > 0 ? JSON.stringify(record.checkpoint) : null})
    `;
    if (open && !queued) await this.#syncWake(record.runId);
    return true;
  }

  /** @internal Whether {@link holdLane} holds `lane` in this isolate. */
  isLaneHeld(lane: string): boolean {
    return this.#heldLanes.has(lane);
  }

  /**
   * @internal The run's handler has counted the attempts of this run that
   * ended with their isolate and bounds them itself (a chat turn's recovery
   * budget): the Lifecycle's own count for the run's wake starts again, so
   * the handler's bound is the one that ends the run.
   */
  interruptionsCounted(runId: string): void {
    this.lifecycle.jobs.attemptsCounted(`${WAKE_JOB_PREFIX}${runId}`);
  }

  /**
   * @internal The recorded result of a run's completed step, read from host
   * code that is not inside the run.
   */
  stepResultOf<T extends TaskJson>(runId: string, name: string): T | undefined {
    return this.#store.getStepResult(runId, name) as T | undefined;
  }

  /** @internal A checkpoint entry of a run, read from host code. */
  checkpointOf<T extends TaskJson>(runId: string, key: string): T | undefined {
    return this.#store.getCheckpoint(runId, key) as T | undefined;
  }

  /**
   * @internal Run the due runs of `definition` now, one at a time, instead
   * of waiting for their wake; none is started after `deadline`. A host
   * calls it at startup so interrupted work is handled before its own code.
   *
   * @returns The first due run left for its wake by the deadline, if any.
   */
  async runDue(
    definition: string,
    deadline?: number
  ): Promise<string | undefined> {
    const rows = this.#store.sql<{ run_id: string }>`
      SELECT run_id FROM ${this.#tables.runs}
      WHERE definition = ${definition} AND status IN ('pending', 'running')
        AND next_at IS NOT NULL AND next_at <= ${Date.now()}
      ORDER BY created_at
    `;
    for (const { run_id } of rows) {
      if (deadline !== undefined && Date.now() > deadline) return run_id;
      await this.#executeRun(run_id);
    }
    return undefined;
  }

  /** @internal A run's input as accepted, or `undefined` for an unknown run. */
  inputOf<T = unknown>(runId: string): T | undefined {
    const row = this.#store.getRun(runId);
    return row
      ? (deserializeTaskValue(this.#store.inputJson(row)) as T)
      : undefined;
  }

  /**
   * @internal Write fields of the object a run's metadata keeps under
   * `key`, in one write that reads nothing: each field in `patch` replaces
   * the stored one, and a `null` removes it. A write that would take the
   * whole metadata past the framework bound changes nothing and returns
   * false. For progress written on the hot path; {@link updateMetadata}
   * rewrites the whole metadata.
   *
   * @returns False for an unknown run, or when the write would pass the bound.
   */
  patchMetadata(
    runId: string,
    key: string,
    patch: Record<string, TaskJson | null>
  ): boolean {
    // Each field is replaced whole (not merged into an object it held),
    // and a `null` removes it. The bound is the whole metadata's, as for
    // updateMetadata: a write that would pass it changes nothing.
    const set: (string | null)[] = [];
    const remove: string[] = [];
    let setSql = "";
    let removeSql = "";
    for (const [field, value] of Object.entries(patch)) {
      if (value === null) {
        removeSql += ", '$.' || json_quote(?)";
        remove.push(field);
      } else {
        setSql += ", '$.' || json_quote(?), json(?)";
        set.push(
          field,
          serializeTaskValue(
            value,
            `metadata of Task run "${runId}"`,
            Number.POSITIVE_INFINITY
          )
        );
      }
    }
    // New fields past the bound on their own fail as the whole metadata's
    // check below does: false, nothing written.
    let incoming = 0;
    for (let i = 1; i < set.length; i += 2) {
      incoming += UTF8.encode(set[i] ?? "").byteLength;
    }
    if (incoming > MAX_FRAMEWORK_METADATA_BYTES) return false;
    // What is stored under `key` is kept only when it is an object.
    let entry =
      "CASE WHEN json_type(metadata, '$.' || json_quote(?)) = 'object' " +
      "THEN json_extract(metadata, '$.' || json_quote(?)) ELSE '{}' END";
    if (setSql) entry = `json_set(${entry}${setSql})`;
    if (removeSql) entry = `json_remove(${entry}${removeSql})`;
    const next = `json_set(coalesce(metadata, '{}'), '$.' || json_quote(?), json(${entry}))`;
    const params = [key, key, key, ...set, ...remove];
    return (
      this.#store.write(
        `UPDATE ${this.#tables.runs}
         SET metadata = ${next}, updated_at = ?
         WHERE run_id = ? AND length(CAST(${next} AS BLOB)) <= ?`,
        [...params, Date.now(), runId, ...params, MAX_FRAMEWORK_METADATA_BYTES]
      ) > 0
    );
  }

  /**
   * @internal Rewrite a run's metadata from host code (progress its caller
   * tracks): `update` gets the current metadata and returns the next.
   *
   * @returns False for an unknown run.
   */
  updateMetadata(
    runId: string,
    update: (metadata: Record<string, TaskJson>) => Record<string, TaskJson>
  ): boolean {
    const row = this.#store.getRun(runId);
    if (!row) return false;
    const current =
      row.metadata === null
        ? {}
        : (JSON.parse(row.metadata) as Record<string, TaskJson>);
    const json = serializeTaskValue(
      update(current),
      `metadata of Task run "${runId}"`,
      this.#registered.has(row.definition)
        ? MAX_FRAMEWORK_METADATA_BYTES
        : MAX_SERIALIZED_BYTES
    );
    this.#store.sql`
      UPDATE ${this.#tables.runs} SET metadata = ${json}, updated_at = ${Date.now()}
      WHERE run_id = ${runId}
    `;
    return true;
  }

  /**
   * @internal End every open run of `lane` as `skipped`, a running attempt
   * included (its signal aborts; nothing it writes afterwards lands). The
   * writes happen before the first await, so a caller that reads the lane
   * right after the call sees them.
   */
  async clear(lane: string, reason?: string): Promise<void> {
    if (this.lifecycle.status() !== "started") await this.lifecycle.ready();
    await this.#skipLane(lane, reason ?? null, true);
  }

  /**
   * End a lane's open runs `skipped`: those that have not started, and the
   * started one (running, or waiting to retry or wake) too when `running`
   * is set. Returns their ids in lane order.
   */
  async #skipLane(
    lane: string,
    reason: string | null,
    running: boolean
  ): Promise<string[]> {
    const rows = this.#skipLaneRows(lane, reason, running);
    await this.#finishSkipped(rows, reason);
    return rows.map((row) => row.run_id);
  }

  /**
   * The synchronous half of {@link #skipLane}: end the runs and abort their
   * attempts, in one statement, with no await, so a caller that inserts
   * right after it does so before any other arrival can look at the lane.
   */
  #skipLaneRows(
    lane: string,
    reason: string | null,
    running: boolean
  ): TaskRunRow[] {
    const now = Date.now();
    const query = `UPDATE ${this.#tables.runs}
      SET status = 'skipped', cancel_reason = ?, generation = NULL,
          ${this.#clearCheckpointSql()}, next_at = NULL, settled_at = ?,
          updated_at = ?
      WHERE lane = ? AND ${running ? "status IN ('pending', 'running')" : "status = 'pending' AND attempt = 0 AND wait_reason IN ('overlap', 'debounce')"}
      RETURNING *`;
    let rows: TaskRunRow[];
    try {
      // SAFETY: RETURNING * from Tasks' own schema.
      rows = this.lifecycle.storage.sql
        .exec(query, reason, now, now, lane)
        .toArray() as unknown as TaskRunRow[];
    } catch (cause) {
      throw new SqlError(query, cause);
    }
    rows.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    for (const row of rows) {
      this.#active
        .get(row.run_id)
        ?.controller.abort(new TaskCancellation(reason ?? undefined));
    }
    return rows;
  }

  /** Report and settle the runs {@link #skipLaneRows} ended. */
  async #finishSkipped(
    rows: readonly TaskRunRow[],
    reason: string | null
  ): Promise<void> {
    for (const row of rows) {
      this.#emit("task:skipped", {
        runId: row.run_id,
        definition: row.definition,
        reason
      });
      await this.#finishTerminalSettlement(row.run_id, row);
    }
  }

  /**
   * @internal Keep a lane's runs from starting, in this isolate, until
   * {@link releaseLane}: runs an earlier isolate left wait while the host
   * decides who owns them.
   */
  holdLane(lane: string): void {
    this.#heldLanes.add(lane);
  }

  /** Whether a lane's runs may not start now, in this isolate. */
  #laneHeld(lane: string): boolean {
    return this.#heldLanes.has(lane) || this.#drainingLanes.has(lane);
  }

  /** Hold `lane` until `attempt` returns, then wake its head. */
  #drainLane(lane: string, attempt: Promise<void>): void {
    this.#drainingLanes.set(lane, (this.#drainingLanes.get(lane) ?? 0) + 1);
    void attempt
      .catch(() => {})
      .then(async () => {
        const left = (this.#drainingLanes.get(lane) ?? 1) - 1;
        if (left > 0) {
          this.#drainingLanes.set(lane, left);
          return;
        }
        this.#drainingLanes.delete(lane);
        await this.#wakeLane(lane);
      })
      .catch((error) => {
        console.error("[Tasks] could not wake a lane after a cancel", error);
      });
  }

  /** @internal Let a held lane run again. */
  async releaseLane(lane: string): Promise<void> {
    if (!this.#heldLanes.delete(lane)) return;
    await this.#wakeLane(lane);
  }

  /** Make deadlines sane after a fresh isolate: interrupted work wakes now. */
  #reconcile(): void {
    const now = Date.now();
    // A fresh isolate has no live attempts, so every claimed row is an
    // interrupted attempt: make it due immediately for reclaim and replay.
    // A struck run's short wait was for the isolate it failed in: it goes
    // now too.
    this.#store.sql`
      UPDATE ${this.#tables.runs} SET next_at = ${now}, updated_at = ${now}
      WHERE status = 'running' AND generation IS NOT NULL
    `;
    // Non-terminal rows must always carry a deadline, except runs queued
    // behind their lane's head; repair any without one.
    this.#store.sql`
      UPDATE ${this.#tables.runs} SET next_at = ${now}, updated_at = ${now}
      WHERE status = 'pending' AND next_at IS NULL
        AND (wait_reason IS NULL OR wait_reason != 'park') AND (
        lane IS NULL OR run_id = (
          SELECT head.run_id FROM ${this.#tables.runs} AS head
          WHERE head.lane = ${this.#tables.runs}.lane
            AND head.status IN ('pending', 'running')
          ORDER BY head.seq LIMIT 1
        )
      )
    `;
  }

  // ── Snapshots ────────────────────────────────────────────────────────────

  async #snapshot<Output extends TaskValue>(
    runId: string,
    definition?: string
  ): Promise<TaskRunSnapshot<Output> | null> {
    await this.lifecycle.ready();
    const row = this.#store.getRun(runId);
    if (!row) return null;
    if (definition !== undefined && row.definition !== definition) return null;
    return this.#store.rowToSnapshot<Output>(row);
  }

  async #snapshotByKey<Output extends TaskValue>(
    idempotencyKey: string,
    definition?: string
  ): Promise<TaskRunSnapshot<Output> | null> {
    await this.lifecycle.ready();
    const row = this.#store.getRunByKey(idempotencyKey);
    if (!row) return null;
    if (definition !== undefined && row.definition !== definition) return null;
    return this.#store.rowToSnapshot<Output>(row);
  }

  #emit(type: TaskEventType | string, payload: Record<string, unknown>): void {
    this.lifecycle.events.emit(type, payload);
  }
}

/**
 * Stored JSON text in a form where object keys are sorted at every depth,
 * so two serializations of the same data compare equal.
 */
function canonicalJson(json: string | null): string | null {
  if (json === null) return null;
  // Deeply nested input can exhaust the stack while sorting; compare it as
  // stored instead.
  try {
    return sortedJson(json);
  } catch (error) {
    if (error instanceof RangeError) return json;
    throw error;
  }
}

function sortedJson(json: string): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, sort((value as Record<string, unknown>)[key])])
      );
    }
    return value;
  };
  return JSON.stringify(sort(JSON.parse(json)));
}
