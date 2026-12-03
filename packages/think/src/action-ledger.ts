/**
 * The action ledger and durable-pause decisions as Task runs. Nothing here
 * stores anything of its own: an effect is a run of `EFFECT_TASK` under the
 * effect's key, and a decision is a run of `DECISION_TASK` that parks until
 * `approveExecution` / `rejectExecution` settles it from outside.
 *
 * @internal
 */

import { tableExists } from "./config-store";
import type { TaskJson, TaskValue, Tasks } from "agents/tasks";
import { TaskSettlement, type TaskRecord } from "agents/internal";

/** Run definition of one side effect, run once per key. */
export const EFFECT_TASK = "__cf_think_action_effect";
/** Run definition of one durable-pause decision. */
export const DECISION_TASK = "__cf_think_action_decision";

/** A value past this many characters is not recorded (SQLite row limit). */
const MAX_RECORDED_CHARS = 1_000_000;

/**
 * A stable string form of a value: object keys sorted, so two objects with
 * the same entries in another order give the same string. A `Date` is
 * written as its ISO time.
 */
export function stableStringify(value: unknown): string {
  return stringifyStable(value, true);
}

/**
 * `datesAsTimes: false` is think@0.24.0's form: it had no case for a
 * `Date`, which it wrote as an object with no keys.
 */
function stringifyStable(value: unknown, datesAsTimes: boolean): string {
  if (value === undefined) return "undefined";
  if (datesAsTimes && value instanceof Date) {
    return `Date(${Number.isNaN(value.getTime()) ? "Invalid" : value.toISOString()})`;
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return `${value.toString()}n`;
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringifyStable(item, datesAsTimes)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stringifyStable(record[key], datesAsTimes)}`
    )
    .join(",")}}`;
}

/**
 * A 128-bit hash of {@link stableStringify}: tells inputs apart, hides
 * nothing. The function Think's action ledger always used, so rows an older
 * version wrote still match.
 */
export function stableHash(value: unknown): string {
  return hashOf(stableStringify(value));
}

/**
 * The hash think@0.24.0 gives the same value: equal to {@link stableHash}
 * unless the value holds a `Date`. 0.24.0 checks a repeated keyed call
 * against the hash in its own ledger row, and wrote its rows with it.
 */
export function releasedStableHash(value: unknown): string {
  return hashOf(stringifyStable(value, false));
}

function hashOf(input: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ code, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [h1, h2, h3, h4]
    .map((part) => (part >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

/** What {@link runEffectOnce} did. */
export type EffectOutcome =
  /** This call ran the effect and recorded its value. */
  | { status: "ran"; value: unknown }
  /** The value was recorded earlier; the effect did not run. */
  | { status: "replayed"; value: unknown }
  /** A stale claim was taken over and the effect ran again. */
  | { status: "reclaimed"; value: unknown; ageMs: number }
  /** An earlier attempt claimed the key and never finished. Nothing ran. */
  | { status: "in-doubt"; ageMs: number }
  /** The key was used with another name or input. Nothing ran. */
  | { status: "conflict" }
  /** The effect ran but its value cannot be recorded; a later call runs it again. */
  | { status: "unrecorded"; value: unknown };

type EffectInput = {
  name: string;
  inputHash: string;
  /**
   * The row came from think@0.24.0's ledger: its hash is in 0.24.0's
   * form, which a row this version wrote never is.
   */
  released?: true;
};

/** What a running effect carries in this isolate. */
type Running = {
  name: string;
  inputHash: string;
  promise: Promise<EffectOutcome>;
};

/** In-memory companion of the effect runs in flight in this isolate. */
export type EffectState = {
  readonly running: Map<string, Running>;
  /** A value the run could not record, or what `run` threw, by run id. */
  readonly unrecorded: Map<string, { value: unknown } | { thrown: unknown }>;
  /** think@0.24.0's own rows for actions, on an object it also ran. */
  readonly released?: ReleasedActionRows;
};

export function createEffectState(released?: ReleasedActionRows): EffectState {
  return {
    running: new Map(),
    unrecorded: new Map(),
    ...(released && { released })
  };
}

const RELEASED_LEDGER = "cf_think_action_ledger";
/** How many of 0.24.0's rows a sweep looks at for each one it may delete. */
const SWEEP_LOOKAHEAD = 4;
const RELEASED_APPROVALS = "cf_think_action_pending_approvals";

/**
 * The rows think@0.24.0 keeps for actions, on an object it ran before this
 * version. This version leaves them where they are and works from its own
 * runs. What it ends for an item it carried from them, it ends there too,
 * with 0.24.0's own statement, so that after a rollback 0.24.0 neither
 * offers an approval that was decided nor runs a keyed action that ran.
 *
 * Each call is one statement by the row's key. An approval this version
 * parked has no row there, so deciding it changes nothing; a keyed action
 * it ran is written there too, so 0.24.0 knows the key. An object that
 * 0.24.0 never ran has no such tables, and nothing is written. Whether
 * the tables exist is read once, at the first call.
 */
export type ReleasedActionRows = {
  /** A parked approval was decided, or expired. */
  approvalDecided(executionId: string): void;
  /**
   * A keyed action ran and its value is recorded. Written for every keyed
   * action on an object that has 0.24.0's ledger, also one 0.24.0 never
   * saw: after a rollback 0.24.0 replays it and does not run it again.
   */
  effectSettled(
    key: string,
    result: unknown,
    effect: { name: string; inputHash: string }
  ): void;
  /**
   * A keyed action's recorded value was read again: its row is written if
   * it is not there (a reset can fall between the run and its copy).
   */
  effectRecorded(
    key: string,
    result: unknown,
    /** `settledAt`: when the action was recorded, which its row's age is. */
    effect: { name: string; inputHash: string; settledAt: number }
  ): void;
  /**
   * A keyed action is about to run: 0.24.0's own claim, so that a reset
   * while it runs, or before its value is written there, leaves 0.24.0 a
   * claim it does not run again.
   */
  effectClaimed(key: string, effect: { name: string; inputHash: string }): void;
  /** A keyed action's claim is gone: a later call runs it. */
  effectFreed(key: string): void;
  /**
   * Recorded actions older than the retention were deleted: 0.24.0's rows
   * of that age go too, as its own sweep deletes them, so the table does
   * not grow on an object that is never rolled back.
   */
  effectsSwept(
    settledBefore: number,
    limit: number,
    /** Whether this version still holds the recorded action of `key`. */
    kept: (key: string) => boolean
  ): void;
};

export function releasedActionRows(
  storage: DurableObjectStorage
): ReleasedActionRows {
  let tables: { ledger: boolean; approvals: boolean } | undefined;
  const has = () =>
    (tables ??= {
      ledger: tableExists(storage.sql, RELEASED_LEDGER),
      approvals: tableExists(storage.sql, RELEASED_APPROVALS)
    });
  /** 0.24.0's own row for a keyed action: its insert, or its settle. */
  const write = (
    key: string,
    result: unknown,
    effect: { name: string; inputHash: string },
    overwrite: boolean,
    at = Date.now()
  ): void => {
    if (!has().ledger) return;
    // As 0.24.0 encodes a recorded value: a void result is not a null.
    const recorded =
      typeof result === "object" && result !== null && "value" in result
        ? { valuePresent: true, value: result.value }
        : { valuePresent: false };
    const now = at;
    storage.sql.exec(
      `INSERT INTO ${RELEASED_LEDGER} (
         key, action_name, request_id, tool_call_id, input_hash, status,
         result_json, created_at, updated_at
       ) VALUES (?, ?, NULL, NULL, ?, 'settled', ?, ?, ?)
       ON CONFLICT (key) DO ${
         overwrite
           ? `UPDATE SET
           status = 'settled',
           result_json = excluded.result_json,
           updated_at = excluded.updated_at`
           : "NOTHING"
       }`,
      key,
      effect.name,
      effect.inputHash,
      JSON.stringify(recorded),
      now,
      now
    );
  };
  return {
    approvalDecided(executionId) {
      if (!has().approvals) return;
      storage.sql.exec(
        `DELETE FROM ${RELEASED_APPROVALS} WHERE execution_id = ?`,
        executionId
      );
    },
    effectSettled(key, result, effect) {
      write(key, result, effect, true);
    },
    effectRecorded(key, result, effect) {
      write(key, result, effect, false, effect.settledAt);
    },
    effectClaimed(key, effect) {
      if (!has().ledger) return;
      const now = Date.now();
      // 0.24.0's claim, or its reclaim of a claim that is still open.
      storage.sql.exec(
        `INSERT INTO ${RELEASED_LEDGER} (
           key, action_name, request_id, tool_call_id, input_hash, status,
           result_json, created_at, updated_at
         ) VALUES (?, ?, NULL, NULL, ?, 'pending', NULL, ?, ?)
         ON CONFLICT (key) DO UPDATE SET updated_at = excluded.updated_at
         WHERE status = 'pending'`,
        key,
        effect.name,
        effect.inputHash,
        now,
        now
      );
    },
    effectFreed(key) {
      if (!has().ledger) return;
      storage.sql.exec(`DELETE FROM ${RELEASED_LEDGER} WHERE key = ?`, key);
    },
    effectsSwept(settledBefore, limit, kept) {
      // Asked at each sweep, and not kept for the writes: one read a sweep.
      if (limit <= 0 || !tableExists(storage.sql, RELEASED_LEDGER)) return;
      // Only a copy whose recorded action is gone here: the two stores do
      // not hold the same rows (a key recorded before the first rollback
      // has none there), so the oldest rows there need not be the ones
      // deleted here.
      // Every row of that age is looked at, oldest first, until `limit`
      // are deleted: a row still held here does not use up the batch, or a
      // row behind it would stay for good once nothing is left here.
      const gone: string[] = [];
      for (const { key } of storage.sql.exec<{ key: string }>(
        `SELECT key FROM ${RELEASED_LEDGER}
         WHERE status = 'settled' AND updated_at < ?
         ORDER BY updated_at ASC LIMIT ?`,
        settledBefore,
        // Bounded: a row still held here is as old as its action, which
        // the sweep here deletes oldest first, so the rows in front go
        // with the next sweeps.
        limit * SWEEP_LOOKAHEAD
      )) {
        if (kept(key)) continue;
        gone.push(key);
        if (gone.length >= limit) break;
      }
      for (const key of gone) {
        storage.sql.exec(`DELETE FROM ${RELEASED_LEDGER} WHERE key = ?`, key);
      }
    }
  };
}

const EFFECT_RUN_PREFIX = "__cf_effect:";
const DECISION_RUN_PREFIX = "__cf_decision:";

/** The value an effect run recorded (`{}` for a void one). */
export function recordedValue(result: unknown): unknown {
  return result !== null &&
    typeof result === "object" &&
    Object.hasOwn(result, "value")
    ? (result as { value: unknown }).value
    : undefined;
}

/** The run id of an effect key. Run ids are one space per agent. */
export function effectRunId(key: string): string {
  return `${EFFECT_RUN_PREFIX}${key}`;
}

/** The effect key of an effect run id. */
export function effectKeyOf(runId: string): string {
  return runId.slice(EFFECT_RUN_PREFIX.length);
}

/** The run id of a decision, from the id shown to callers. */
export function decisionRunId(id: string): string {
  return `${DECISION_RUN_PREFIX}${id}`;
}

/** The id shown to callers, from a decision run id. */
export function decisionIdOf(runId: string): string {
  return runId.slice(DECISION_RUN_PREFIX.length);
}

/**
 * Register the effect definition. Attempt 1 runs the effect the caller passed
 * as `local`. A later attempt (a reset cut the first off) has no effect to
 * run and parks the run as `in-doubt`: whether the effect happened is
 * unknown, and the next caller decides.
 */
export function registerEffectTask(tasks: Tasks, state: EffectState): void {
  tasks.register(
    EFFECT_TASK,
    async (_input, step) => {
      const run = step.local as (() => Promise<unknown>) | undefined;
      if (!run) return TaskSettlement.park("in-doubt");
      let value: unknown;
      try {
        value = await run();
      } catch (thrown) {
        state.unrecorded.set(step.id, { thrown });
        return TaskSettlement.failed(thrown);
      }
      let json: string | undefined;
      try {
        json = JSON.stringify(value);
      } catch {
        json = undefined;
      }
      if (
        (value !== undefined && json === undefined) ||
        (json !== undefined && json.length > MAX_RECORDED_CHARS)
      ) {
        state.unrecorded.set(step.id, { value });
        return TaskSettlement.skipped("unrecorded");
      }
      // Wrapped, so a void result replays as void and not as null.
      return (
        json === undefined ? {} : { value: JSON.parse(json) }
      ) as TaskValue;
    },
    { attached: true }
  );
}

/**
 * Run `run` once for `key` and record its value as the run's result. A
 * later call with the same key, name and input returns the recorded value.
 * A call while this isolate runs the key shares that run. A claim a reset
 * left answers `in-doubt` and runs nothing, unless `reclaimAfterMs` allows
 * taking it over. If `run` throws, the run is deleted and the error
 * rethrown, so a later call runs again.
 */
export async function runEffectOnce(
  tasks: Tasks,
  state: EffectState,
  options: {
    key: string;
    name: string;
    input: unknown;
    run: () => Promise<unknown>;
    reclaimAfterMs: number | false;
  }
): Promise<EffectOutcome> {
  const runId = effectRunId(options.key);
  const inputHash = stableHash(options.input);
  // 0.24.0's form of the same input (different only where it holds a
  // `Date`): what a row carried from 0.24.0 has, and what a row written
  // for 0.24.0 must have.
  const releasedHash = releasedStableHash(options.input);
  const live = state.running.get(runId);
  if (live) {
    if (live.name !== options.name || live.inputHash !== inputHash) {
      return { status: "conflict" };
    }
    return live.promise;
  }
  let reclaimedAge: number | undefined;
  const existing = tasks.peek(runId);
  if (existing) {
    const stored = tasks.inputOf<EffectInput>(runId);
    if (
      stored?.name !== options.name ||
      (stored.inputHash !== inputHash &&
        // 0.24.0's form only for a row 0.24.0 wrote: for a row of this
        // version it would take a `Date` for an object with no keys.
        !(stored.released === true && stored.inputHash === releasedHash))
    ) {
      return { status: "conflict" };
    }
    if (existing.status === "completed") {
      // A reset between the run's completion and its copy for 0.24.0
      // leaves no copy: written here if it is missing.
      state.released?.effectRecorded(options.key, existing.result, {
        name: options.name,
        inputHash: releasedHash,
        settledAt: existing.settledAt ?? Date.now()
      });
      return { status: "replayed", value: recordedValue(existing.result) };
    }
    if (existing.status === "pending" || existing.status === "running") {
      const ageMs = Date.now() - existing.createdAt;
      const lease = options.reclaimAfterMs;
      if (lease === false || ageMs <= lease) {
        return { status: "in-doubt", ageMs };
      }
      reclaimedAge = ageMs;
    }
  }
  // Registered before the first await, so a same-isolate caller shares it.
  const promise = (async (): Promise<EffectOutcome> => {
    try {
      if (reclaimedAge !== undefined) {
        await tasks.settle(runId, TaskSettlement.aborted("reclaimed"));
      }
      // An ended run that recorded nothing frees the key.
      if (existing) tasks.deleteRun(runId);
      state.released?.effectClaimed(options.key, {
        name: options.name,
        inputHash: releasedHash
      });
      await tasks.run(
        EFFECT_TASK,
        { name: options.name, inputHash } satisfies EffectInput,
        { runId, start: "now", local: options.run }
      );
      const record = tasks.peek(runId);
      const kept = state.unrecorded.get(runId);
      if (record?.status === "completed") {
        state.released?.effectSettled(options.key, record.result, {
          name: options.name,
          inputHash: releasedHash
        });
        return reclaimedAge === undefined
          ? { status: "ran", value: recordedValue(record.result) }
          : {
              status: "reclaimed",
              value: recordedValue(record.result),
              ageMs: reclaimedAge
            };
      }
      // Failed or unrecordable: the key is free again.
      tasks.deleteRun(runId);
      state.released?.effectFreed(options.key);
      if (kept && "thrown" in kept) throw kept.thrown;
      if (kept && "value" in kept) {
        return { status: "unrecorded", value: kept.value };
      }
      throw new Error(`Effect "${options.key}" ended ${record?.status}`);
    } finally {
      state.unrecorded.delete(runId);
    }
  })();
  state.running.set(runId, { name: options.name, inputHash, promise });
  try {
    return await promise;
  } finally {
    state.running.delete(runId);
  }
}

/**
 * Delete recorded effects settled before `settledBefore`, and effects left
 * in doubt (a reset cut them off) created before `pendingBefore`.
 */
export async function sweepEffects(
  tasks: Tasks,
  options: {
    settledBefore: number | null;
    pendingBefore: number | null;
    limit: number;
  },
  released?: ReleasedActionRows
): Promise<{ settled: number; pending: number }> {
  const settled =
    options.settledBefore === null || options.limit <= 0
      ? 0
      : await tasks.delete({
          definition: EFFECT_TASK,
          status: ["completed"],
          settledBefore: new Date(options.settledBefore),
          limit: options.limit
        });
  // Also when nothing was deleted here: a copy written late (a replay
  // writes a missing one) can outlive the action it copies.
  if (options.settledBefore !== null && options.limit > 0) {
    released?.effectsSwept(
      options.settledBefore,
      options.limit,
      (key) => tasks.peek(effectRunId(key)) !== undefined
    );
  }
  let pending = 0;
  if (options.pendingBefore !== null && options.limit > settled) {
    for (const record of tasks.peekList({
      definition: EFFECT_TASK,
      status: ["pending", "running"],
      order: "oldest",
      limit: options.limit - settled
    })) {
      if (record.createdAt >= options.pendingBefore) break;
      await tasks.settle(record.runId, TaskSettlement.aborted("expired"));
      if (tasks.deleteRun(record.runId)) {
        pending += 1;
        released?.effectFreed(effectKeyOf(record.runId));
      }
    }
  }
  return { settled, pending };
}

/** What a decision run starts with. */
export type DecisionInput =
  /** A durable-pause action parked for approval. */
  | {
      kind: "action";
      action: string;
      toolCallId: string;
      requestId: string | null;
      input: TaskJson;
    }
  /** A codemode execution its runtime already decided: only the outcome is recorded. */
  | {
      kind: "codemode";
      executionId: string;
      verdict: TaskJson;
      output: TaskJson;
    };

/** A verdict as the decision run's result. */
export type DecisionVerdict = {
  approved: boolean;
  reason?: string;
  autoContinue?: boolean;
  connectionId?: string;
};

/**
 * Register the decision definition. An action decision parks at once until
 * `settle()` ends it with its verdict; a codemode one completes at once with
 * its recorded outcome. `onSettled` runs for a completed decision, at least
 * once: a reset before it returns runs it again.
 */
export function registerDecisionTask(
  tasks: Tasks,
  onSettled: (runId: string) => Promise<void>
): void {
  tasks.register(
    DECISION_TASK,
    (input) => {
      const decision = input as DecisionInput;
      // A codemode decision is recorded: its verdict and outcome are its
      // input, so nothing is stored twice.
      if (decision.kind === "codemode") return null;
      return TaskSettlement.park("decision");
    },
    {
      attached: true,
      onStatus: async (snapshot) => {
        if (snapshot.status === "completed") await onSettled(snapshot.runId);
      }
    }
  );
}

/** Park a durable-pause action for a decision. */
export async function parkDecision(
  tasks: Tasks,
  options: {
    id: string;
    input: DecisionInput;
    descriptor?: TaskJson;
    /** Carried from think@0.24.0's table, which still holds its row. */
    released?: true;
  }
): Promise<void> {
  const metadata = {
    ...(options.descriptor !== undefined && {
      descriptor: options.descriptor
    }),
    ...(options.released && { released: true })
  };
  await tasks.run(DECISION_TASK, options.input, {
    runId: decisionRunId(options.id),
    start: "now",
    ...(Object.keys(metadata).length > 0 && { metadata })
  });
}

/** Whether `record` is a decision still waiting for its verdict. */
export function isPendingDecision(record: TaskRecord | undefined): boolean {
  return (
    record?.definition === DECISION_TASK &&
    record.status === "pending" &&
    record.waitReason === "park"
  );
}

/**
 * The decisions still waiting for a verdict, oldest first: all of them
 * unless `limit` is given (their number is bounded by the approval TTL).
 */
export function pendingDecisions(
  tasks: Tasks,
  limit = Number.MAX_SAFE_INTEGER
): TaskRecord[] {
  return tasks
    .peekList({
      definition: DECISION_TASK,
      status: ["pending"],
      order: "oldest",
      limit
    })
    .filter(isPendingDecision);
}

/** Expire decisions nobody made, created before `before`. */
export async function sweepDecisions(
  tasks: Tasks,
  before: number,
  limit: number,
  released?: ReleasedActionRows
): Promise<number> {
  let swept = 0;
  for (const record of pendingDecisions(tasks, limit)) {
    if (swept >= limit || record.createdAt >= before) break;
    released?.approvalDecided(decisionIdOf(record.runId));
    await tasks.settle(record.runId, TaskSettlement.aborted("expired"));
    if (tasks.deleteRun(record.runId)) swept += 1;
  }
  return swept;
}

/**
 * Carry what think@0.24.0 stored for actions into runs. Its tables and rows
 * stay as it left them (it reads them again after a rollback), so this is
 * safe to run at every start: a row this version already has a run for is
 * skipped.
 * - `cf_think_action_ledger` rows become effect runs. Keys, input hashes and
 *   recorded values keep their form, so a settled action still replays; an
 *   unsettled claim comes back in doubt. A row 0.24.0 settled since, while
 *   this version's copy was still an open claim, replaces that copy.
 * - `cf_think_action_pending_approvals` rows are parked again under their
 *   ids, so they wait for a verdict at once (their TTL counts from now). A
 *   carried approval whose row 0.24.0 removed since was decided there: this
 *   version's copy ends without running anything.
 * - `cf_think_deferred_resolved_pauses` entries become completed decisions
 *   carrying `resolvedPause`, which the next inference writes.
 *
 * @returns Whether deferred pauses were moved.
 */
export async function migrateLegacyActionRecords(
  storage: DurableObjectStorage,
  tasks: Tasks
): Promise<boolean> {
  if (tableExists(storage.sql, RELEASED_LEDGER)) {
    const rows = storage.sql
      .exec<{
        key: string;
        action_name: string;
        input_hash: string;
        status: "pending" | "settled";
        result_json: string | null;
        updated_at: number;
      }>(
        `SELECT key, action_name, input_hash, status, result_json, updated_at
         FROM ${RELEASED_LEDGER}`
      )
      .toArray();
    for (const row of rows) {
      const runId = effectRunId(row.key);
      const existing = tasks.peek(runId);
      const recorded = parseJson(row.result_json) as
        | { valuePresent?: boolean; value?: TaskJson }
        | undefined;
      if (existing) {
        if (existing.status === "completed" || row.status !== "settled") {
          continue;
        }
        // 0.24.0 ran the action since (a rollback) and recorded its value:
        // that is the answer, and the claim this version held goes. A
        // reset between these steps leaves a run that is not completed
        // beside a settled row, which the next start (the release's key is
        // still there) replaces here the same way: the key is never free.
        if (existing.status === "pending" || existing.status === "running") {
          await tasks.cancel(runId, "settled-released");
        }
        tasks.deleteRun(runId);
      }
      await tasks.importRun({
        runId,
        definition: EFFECT_TASK,
        status: row.status === "settled" ? "completed" : "running",
        attempt: 1,
        input: {
          name: row.action_name,
          inputHash: row.input_hash,
          released: true
        } satisfies EffectInput,
        ...(row.status === "settled" && {
          result:
            recorded?.valuePresent === true
              ? { value: recorded.value ?? null }
              : {}
        }),
        // The claim's age is what a reclaim measures.
        createdAt: row.updated_at,
        settledAt: row.updated_at
      });
    }
  }
  if (tableExists(storage.sql, RELEASED_APPROVALS)) {
    const rows = storage.sql
      .exec<{
        execution_id: string;
        action_name: string;
        tool_call_id: string;
        request_id: string | null;
        input_json: string;
        descriptor_json: string | null;
      }>(
        `SELECT execution_id, action_name, tool_call_id, request_id,
                input_json, descriptor_json
         FROM ${RELEASED_APPROVALS}`
      )
      .toArray();
    const waiting = new Set<string>();
    for (const row of rows) {
      waiting.add(row.execution_id);
      if (tasks.peek(decisionRunId(row.execution_id))) continue;
      await parkDecision(tasks, {
        id: row.execution_id,
        input: {
          kind: "action",
          action: row.action_name,
          toolCallId: row.tool_call_id,
          requestId: row.request_id,
          // Only a missing or unreadable input becomes `{}`; JSON null stays.
          input: inputOrEmpty(parseJson(row.input_json))
        },
        descriptor: parseJson(row.descriptor_json),
        released: true
      });
    }
    for (const record of pendingDecisions(tasks)) {
      const carried =
        (record.metadata as { released?: unknown } | undefined)?.released ===
        true;
      if (!carried || waiting.has(decisionIdOf(record.runId))) continue;
      await tasks.settle(
        record.runId,
        TaskSettlement.aborted("decided-released")
      );
      tasks.deleteRun(record.runId);
    }
  }
  const deferredKey = "cf_think_deferred_resolved_pauses";
  const deferred =
    await storage.get<
      Array<[string, { executionId: string; output: TaskJson }]>
    >(deferredKey);
  if (!deferred) return false;
  for (const [toolCallId, outcome] of deferred) {
    await tasks.importRun({
      runId: decisionRunId(`migrated_${outcome.executionId}_${toolCallId}`),
      definition: DECISION_TASK,
      status: "completed",
      attempt: 1,
      metadata: {
        resolvedPause: {
          toolCallId,
          executionId: outcome.executionId,
          output: outcome.output
        }
      },
      createdAt: Date.now()
    });
  }
  await storage.delete(deferredKey);
  return true;
}

function inputOrEmpty(input: TaskJson | undefined): TaskJson {
  return input === undefined ? {} : input;
}

function parseJson(json: string | null): TaskJson | undefined {
  if (json === null) return undefined;
  try {
    return JSON.parse(json) as TaskJson;
  } catch {
    return undefined;
  }
}
