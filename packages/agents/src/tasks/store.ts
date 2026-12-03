/**
 * Storage layer for the Tasks capability: owns the `cf_agents_task_runs_2`,
 * `cf_agents_task_steps_2` and `cf_agents_task_parts` tables — DDL, row access, generation-fenced writes,
 * and the snapshot projection. The engine in `tasks.ts` holds the state
 * machine; every byte that touches SQLite goes through here.
 */

import { SqlName } from "../sql-name";
import { splitPieces } from "../internal/platform-limits";
import { SqlError } from "../sql-error";
import {
  deserializeTaskValue,
  INLINE_INPUT_UNITS,
  MAX_FRAMEWORK_METADATA_BYTES,
  MAX_PARTED_INPUT_BYTES,
  serializeTaskValue
} from "./serialization";
import { capabilityStore } from "../lifecycle/capability";
import type {
  TaskJson,
  TaskRecord,
  TaskRunRow,
  TaskRunSnapshot,
  TaskStatus,
  TaskValue
} from "./types";

/** Columns of `cf_agents_task_runs_2`. */
const RUNS_COLUMNS = `
        run_id TEXT PRIMARY KEY,
        definition TEXT NOT NULL,
        input TEXT,
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'running', 'completed', 'error', 'aborted', 'skipped'
        )),
        result TEXT,
        error_name TEXT,
        error_message TEXT,
        status_message TEXT,
        metadata TEXT,
        idempotency_key TEXT,
        retain INTEGER NOT NULL DEFAULT 1,
        attempt INTEGER NOT NULL DEFAULT 0,
        generation TEXT,
        next_at INTEGER,
        wait_reason TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        cancel_reason TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        settled_at INTEGER,
        lane TEXT,
        seq INTEGER,
        notified TEXT,
        input_parts INTEGER,
        checkpoint TEXT
      `;

/**
 * The run columns a listing reads: the record's fields, without the input,
 * result and checkpoint values (each up to a row's room).
 */
export const RUN_LIST_COLUMNS = RUNS_COLUMNS.split(",\n")
  .map((line) => line.trim().split(/\s+/)[0])
  .filter((name) => name !== undefined && name.length > 0)
  .map((name) =>
    name === "input" || name === "result" || name === "checkpoint"
      ? `NULL AS ${name}`
      : name
  )
  .join(", ");

/** @internal One Tasks instance's tables. */
export type TaskTables = {
  readonly runs: SqlName;
  readonly steps: SqlName;
  readonly parts: SqlName;
  /** The runs table's indexes, by the name after `cf_agents_task_runs_`. */
  readonly runsIndex: {
    readonly definition: SqlName;
    readonly idempotencyKey: SqlName;
    readonly lane: SqlName;
  };
};

/**
 * @internal The tables of the Tasks instance `instanceName` (the default
 * one when undefined), by the names the capability's store gives them.
 */
export function taskTables(instanceName?: string): TaskTables {
  const store = capabilityStore("tasks", instanceName);
  const table = (name: string) => new SqlName(store.table(name));
  const runs = "task_runs_2";
  return {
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
}

/**
 * @internal A run an adopter carries forward from its own older storage.
 * A `running` one comes back as interrupted (its next attempt re-runs it);
 * terminal ones count as reported.
 */
export type ImportedTaskRun = {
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
};

/**
 * @internal Write a run carried forward from older storage into the Tasks
 * instance `instanceName` (the default one when undefined), once: a run
 * already under its id is left alone. For an upgrade's migration step: it
 * needs no Tasks instance, makes the instance's tables if they are not
 * there, and arms no wake (the Tasks start that follows arms it from the
 * row; an open run not queued behind its lane is due at once).
 *
 * @returns False when a run with this id exists.
 */
export function importTaskRun(
  sql: SqlStorage,
  record: ImportedTaskRun,
  instanceName?: string
): boolean {
  // SAFETY: the store reads `sql` only on the paths used here.
  const store = new TaskStore(
    { sql } as unknown as DurableObjectStorage,
    taskTables(instanceName)
  );
  store.ensureTables();
  return store.importRun(record, Date.now()).inserted;
}

/** @internal SQL-backed store for one Tasks capability instance. */
export class TaskStore {
  readonly #storage: DurableObjectStorage;
  readonly tables: TaskTables;

  constructor(storage: DurableObjectStorage, tables: TaskTables) {
    this.#storage = storage;
    this.tables = tables;
  }

  sql<T = Record<string, string | number | boolean | null>>(
    strings: TemplateStringsArray,
    ...values: (string | number | boolean | null | SqlName)[]
  ): T[] {
    const params: (string | number | boolean | null)[] = [];
    let query = strings[0];
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      if (value instanceof SqlName) query += value.name;
      else {
        query += "?";
        params.push(value);
      }
      query += strings[index + 1];
    }
    try {
      // SAFETY: Tasks queries select from its own schema; T describes the
      // projected columns of the accompanying query text.
      return [...this.#storage.sql.exec(query, ...params)] as T[];
    } catch (cause) {
      throw new SqlError(query, cause);
    }
  }

  write(query: string, params: (string | number | null)[]): number {
    try {
      return this.#storage.sql.exec(query, ...params).rowsWritten;
    } catch (cause) {
      throw new SqlError(query, cause);
    }
  }

  /**
   * Run one generation-fenced run mutation. Returns false when the fence
   * rejected it because another attempt superseded this one.
   */
  fencedWrite(
    runId: string,
    generation: string,
    query: string,
    leadingParams: (string | number | null)[]
  ): boolean {
    try {
      const cursor = this.#storage.sql.exec(
        query,
        ...leadingParams,
        runId,
        generation
      );
      return cursor.rowsWritten > 0;
    } catch (cause) {
      throw new SqlError(query, cause);
    }
  }

  /**
   * Write an imported run's row (and its input pieces).
   *
   * @returns Whether it was written (false: its id is held), and whether
   * it is due now (open and not queued behind its lane's head).
   */
  importRun(
    record: ImportedTaskRun,
    now: number
  ): { inserted: boolean; wake: boolean } {
    if (this.getRun(record.runId)) return { inserted: false, wake: false };
    const open = record.status === "pending" || record.status === "running";
    const lane = record.lane ?? null;
    const queued = open && lane !== null && this.laneHead(lane) !== undefined;
    // Every value that can be refused is serialised before anything is
    // written, so a refused import leaves no piece of its input behind.
    const input = serializeTaskValue(
      record.input,
      `input of imported run "${record.runId}"`,
      MAX_PARTED_INPUT_BYTES
    );
    const metadata = serializeTaskValue(
      record.metadata,
      `metadata of imported run "${record.runId}"`,
      MAX_FRAMEWORK_METADATA_BYTES
    );
    const result =
      record.status === "completed"
        ? serializeTaskValue(
            record.result,
            `result of imported run "${record.runId}"`
          )
        : null;
    const importedInput = this.placeInput(record.runId, input);
    this.sql`
      INSERT INTO ${this.tables.runs}
        (run_id, definition, input, status, metadata, idempotency_key, retain,
         attempt, generation, next_at, error_name, error_message,
         cancel_requested, cancel_reason, created_at, started_at, updated_at,
         settled_at, lane, seq, notified, input_parts, result, checkpoint)
      VALUES
        (${record.runId}, ${record.definition},
         ${importedInput.input},
         ${record.status},
         ${metadata},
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
         ${lane === null ? null : this.nextLaneSeq(lane)},
         ${open ? null : record.status}, ${importedInput.parts},
         ${result},
         ${record.checkpoint && Object.keys(record.checkpoint).length > 0 ? JSON.stringify(record.checkpoint) : null})
    `;
    return { inserted: true, wake: open && !queued };
  }

  getRun(runId: string): TaskRunRow | undefined {
    const rows = this.sql<TaskRunRow>`
      SELECT * FROM ${this.tables.runs} WHERE run_id = ${runId}
    `;
    return rows[0];
  }

  /**
   * The run a lane runs next: its oldest open run (an interrupted one is
   * older than anything queued behind it).
   */
  laneHead(lane: string): TaskRunRow | undefined {
    return this.sql<TaskRunRow>`
      SELECT * FROM ${this.tables.runs}
      WHERE lane = ${lane} AND status IN ('pending', 'running')
      ORDER BY seq LIMIT 1
    `[0];
  }

  /**
   * Where a new run of `lane` goes, in one read: whether the lane has an
   * open run it waits behind, and its sequence number.
   */
  lanePlace(lane: string): { open: boolean; seq: number } {
    const row = this.sql<{ seq: number | null; open: number }>`
      SELECT
        (SELECT MAX(seq) FROM ${this.tables.runs} WHERE lane = ${lane}) AS seq,
        EXISTS (
          SELECT 1 FROM ${this.tables.runs}
          WHERE lane = ${lane} AND status IN ('pending', 'running')
        ) AS open
    `[0];
    return { open: row?.open === 1, seq: (row?.seq ?? 0) + 1 };
  }

  /** The sequence number the next run of `lane` gets. */
  nextLaneSeq(lane: string): number {
    return (
      (this.sql<{ seq: number | null }>`
        SELECT MAX(seq) AS seq FROM ${this.tables.runs} WHERE lane = ${lane}
      `[0]?.seq ?? 0) + 1
    );
  }

  getRunByKey(idempotencyKey: string): TaskRunRow | undefined {
    const rows = this.sql<TaskRunRow>`
      SELECT * FROM ${this.tables.runs} WHERE idempotency_key = ${idempotencyKey}
    `;
    return rows[0];
  }

  /**
   * Store a run's input: in its row, or past the row's room in pieces.
   *
   * @returns What the row's `input` and `input_parts` columns hold.
   */
  placeInput(
    runId: string,
    json: string | null
  ): { input: string | null; parts: number | null } {
    if (json === null || json.length <= INLINE_INPUT_UNITS) {
      return { input: json, parts: null };
    }
    const pieces = splitPieces(json, INLINE_INPUT_UNITS);
    pieces.forEach((data, piece) => {
      this.sql`
        INSERT INTO ${this.tables.parts} (run_id, piece, data)
        VALUES (${runId}, ${piece}, ${data})
      `;
    });
    return { input: null, parts: pieces.length };
  }

  /** A run's input JSON, joined from its pieces when it has them. */
  inputJson(row: TaskRunRow): string | null {
    if (row.input_parts === null || row.input_parts === undefined) {
      return row.input;
    }
    return this.sql<{ data: string }>`
      SELECT data FROM ${this.tables.parts}
      WHERE run_id = ${row.run_id} ORDER BY piece
    `
      .map((part) => part.data)
      .join("");
  }

  /** Whether the earlier runs table is there; looked up once an isolate. */
  #earlierThere: boolean | undefined;

  /**
   * Delete the copy agents 0.34 keeps of a settled run deleted here, and
   * its steps there: the row the run was carried from (the same id and
   * creation time), never another run 0.34 has under the same id.
   */
  deleteEarlierCopy(
    earlier: { readonly runs: string; readonly steps: string },
    runId: string,
    createdAt: number
  ): void {
    this.#earlierThere ??=
      [
        ...this.#storage.sql.exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
          earlier.runs
        )
      ].length > 0;
    if (!this.#earlierThere) return;
    const deleted = this.write(
      `DELETE FROM ${earlier.runs}
       WHERE run_id = ? AND created_at = ?
         AND state IN ('completed', 'failed', 'cancelled')`,
      [runId, createdAt]
    );
    if (deleted === 0) return;
    try {
      this.write(`DELETE FROM ${earlier.steps} WHERE run_id = ?`, [runId]);
    } catch {
      // No steps table there: nothing to replay.
    }
  }

  deleteRun(runId: string): void {
    this.sql`DELETE FROM ${this.tables.parts} WHERE run_id = ${runId}`;
    this.sql`DELETE FROM ${this.tables.steps} WHERE run_id = ${runId}`;
    this.sql`DELETE FROM ${this.tables.runs} WHERE run_id = ${runId}`;
  }

  /** The recorded result of a run's completed step, or `undefined`. */
  getStepResult(runId: string, stepName: string): TaskJson | undefined {
    const rows = this.sql<{ result: string | null }>`
      SELECT result FROM ${this.tables.steps}
      WHERE run_id = ${runId} AND step_name = ${stepName}
        AND state = 'completed'
    `;
    const result = rows[0]?.result;
    return result == null ? undefined : (JSON.parse(result) as TaskJson);
  }

  /** A checkpoint entry of a run, or `undefined`. */
  getCheckpoint(runId: string, key: string): TaskJson | undefined {
    const rows = this.sql<{ checkpoint: string | null }>`
      SELECT checkpoint FROM ${this.tables.runs} WHERE run_id = ${runId}
    `;
    const checkpoint = rows[0]?.checkpoint;
    if (checkpoint == null) return undefined;
    const entries = JSON.parse(checkpoint) as Record<string, TaskJson>;
    return Object.hasOwn(entries, key) ? entries[key] : undefined;
  }

  /**
   * Write a checkpoint entry for the attempt holding `generation`: one
   * update of the run's row. A superseded attempt writes nothing. The
   * terminal update clears the column.
   */
  setCheckpoint(
    runId: string,
    generation: string,
    key: string,
    value: TaskJson
  ): boolean {
    return (
      this.write(
        `UPDATE ${this.tables.runs}
       SET checkpoint = json_set(coalesce(checkpoint, '{}'), '$.' || json_quote(?), json(?))
       WHERE run_id = ? AND generation = ?`,
        [key, JSON.stringify(value), runId, generation]
      ) > 0
    );
  }

  /**
   * Schema 2 or 3 to 4: move `cf_agents_task_checkpoint` rows into their
   * run's `checkpoint` column, then drop the table.
   */
  moveCheckpointTable(): void {
    {
      this.#storage.sql.exec(`
        UPDATE ${this.tables.runs} SET checkpoint = (
          SELECT json_group_object(key, json(value))
          FROM cf_agents_task_checkpoint c
          WHERE c.run_id = ${this.tables.runs}.run_id
        )
        WHERE run_id IN (SELECT run_id FROM cf_agents_task_checkpoint)`);
      this.#storage.sql.exec(`DROP TABLE cf_agents_task_checkpoint`);
    }
  }

  /**
   * Carry the runs of `earlier`, the table earlier versions kept them in,
   * into this instance's own (inside the caller's transaction). A row
   * already carried is skipped, so this can run at any start.
   *
   * `released`: the table is `cf_agents_task_runs`, which agents 0.34
   * reads and writes. It is left as 0.34 reads it, so a rollback starts and
   * serves: its settled rows are copied and stay; its open rows are MOVED,
   * so no run is open in both tables and none runs twice. If an unreleased
   * build had rebuilt it in its own shape (`status` in place of `state`),
   * it is emptied into this instance's table and put back in 0.34's shape,
   * with the settled rows under 0.34's words.
   *
   * A named instance's earlier table was never released: it is carried
   * whole and dropped.
   */
  carryEarlierRuns(from: {
    readonly runs: string;
    readonly steps: string;
    readonly released: boolean;
    /** The KV key that holds when the earlier tables were last carried. */
    readonly carriedAtKey: string;
  }): void {
    const { runs: earlier, steps: earlierSteps, released } = from;
    if (this.tables.runs.name === earlier) return;
    const exec = (query: string) => {
      try {
        this.#storage.sql.exec(query);
      } catch (cause) {
        throw new SqlError(query, cause);
      }
    };
    const columnsOf = (table: string) =>
      new Set(
        [
          ...this.#storage.sql.exec<{ name: string }>(
            `SELECT name FROM pragma_table_info('${table}')`
          )
        ].map((row) => row.name)
      );
    const columns = columnsOf(earlier);
    this.#earlierThere = released && columns.size > 0;
    if (columns.size === 0) return;
    const hasSteps = columnsOf(earlierSteps).size > 0;
    const rebuilt = columns.has("status");
    const status = rebuilt
      ? "status"
      : `CASE state
           WHEN 'waiting' THEN 'pending'
           WHEN 'failed' THEN 'error'
           WHEN 'cancelled' THEN 'aborted'
           ELSE state
         END`;
    const own = (name: string) => (columns.has(name) ? name : "NULL");
    const shared = `run_id, definition, input, STATUS, result, error_name,
          error_message, status_message, metadata, idempotency_key, retain,
          attempt, generation, next_at, wait_reason, cancel_requested,
          cancel_reason, created_at, started_at, updated_at, settled_at`;
    const target = this.tables.runs.name;
    const open = rebuilt
      ? "status IN ('pending', 'running')"
      : "state IN ('pending', 'waiting', 'running')";
    // Only what was written since the last carry: a run this version has
    // since deleted is not brought back, and its key stays free.
    const carriedAt = released
      ? (this.#storage.kv.get<number>(from.carriedAtKey) ?? 0)
      : 0;
    const since = `updated_at >= ${Number(carriedAt)}`;
    // The steps of the runs that move, before the runs do: a run whose id
    // this version already holds is that run, and keeps its own journal.
    if (hasSteps) {
      exec(`
        INSERT OR IGNORE INTO ${this.tables.steps.name}
        SELECT * FROM ${earlierSteps}
        WHERE run_id IN (
          SELECT run_id FROM ${earlier}
          WHERE ${released && !rebuilt ? open : "1 = 1"}
            AND run_id NOT IN (SELECT run_id FROM ${target})
        )`);
    }
    exec(`
      INSERT OR IGNORE INTO ${target} (
        ${shared.replace("STATUS", "status")},
        lane, seq, notified, input_parts, checkpoint
      )
      SELECT
        ${shared.replace("STATUS", status)},
        ${own("lane")}, ${own("seq")}, ${own("notified")},
        ${own("input_parts")}, ${own("checkpoint")}
      FROM ${earlier}
      WHERE ${since}`);
    if (released) this.#storage.kv.put(from.carriedAtKey, Date.now());
    if (!released) {
      if (hasSteps) exec(`DROP TABLE ${earlierSteps}`);
      exec(`DROP TABLE ${earlier}`);
      return;
    }
    if (hasSteps) {
      // The moved runs' steps go with them; a rebuilt table held only
      // this version's.
      exec(
        rebuilt
          ? `DELETE FROM ${earlierSteps}`
          : `DELETE FROM ${earlierSteps} WHERE run_id IN (
               SELECT run_id FROM ${earlier} WHERE ${open}
                 AND run_id IN (SELECT run_id FROM ${target})
             )`
      );
    }
    if (!rebuilt) {
      // Only a run that is in this version's table now: one the insert
      // did not take stays where 0.34 has it.
      exec(
        `DELETE FROM ${earlier}
         WHERE state IN ('pending', 'waiting', 'running')
           AND run_id IN (SELECT run_id FROM ${target})`
      );
      return;
    }
    exec(`
      CREATE TABLE ${earlier}_released (
        run_id TEXT PRIMARY KEY,
        definition TEXT NOT NULL,
        input TEXT,
        state TEXT NOT NULL CHECK (state IN (
          'pending', 'running', 'waiting',
          'completed', 'failed', 'cancelled'
        )),
        result TEXT,
        error_name TEXT,
        error_message TEXT,
        status_message TEXT,
        metadata TEXT,
        idempotency_key TEXT UNIQUE,
        retain INTEGER NOT NULL DEFAULT 1,
        attempt INTEGER NOT NULL DEFAULT 0,
        generation TEXT,
        next_at INTEGER,
        wait_reason TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        cancel_reason TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        settled_at INTEGER
      ) WITHOUT ROWID`);
    exec(`
      INSERT OR IGNORE INTO ${earlier}_released (
        ${shared.replace("STATUS", "state")}
      )
      SELECT
        ${shared.replace(
          "STATUS",
          `CASE status
             WHEN 'error' THEN 'failed'
             WHEN 'completed' THEN 'completed'
             ELSE 'cancelled'
           END`
        )}
      FROM ${earlier}
      WHERE status IN ('completed', 'error', 'aborted', 'skipped')`);
    exec(`DROP TABLE ${earlier}`);
    exec(`ALTER TABLE ${earlier}_released RENAME TO ${earlier}`);
  }

  ensureTables(): void {
    const rawSql = (query: string) => {
      try {
        this.#storage.sql.exec(query);
      } catch (cause) {
        throw new SqlError(query, cause);
      }
    };
    rawSql(`
      CREATE TABLE IF NOT EXISTS ${this.tables.runs} (${RUNS_COLUMNS}) WITHOUT ROWID`);
    // No (state, next_at) index: every claim, refresh, and settle rewrites
    // next_at, and Cloudflare bills each touched index as a row written —
    // a per-write tax on the hottest run mutations, paid to accelerate the
    // startup reconcile's one scan of a retention-bounded table. The
    // definition index stays: list-by-definition reads scale with retained
    // runs, and definition/created_at never change after insert.
    rawSql(`
      CREATE INDEX IF NOT EXISTS ${this.tables.runsIndex.definition}
      ON ${this.tables.runs} (definition, created_at)
    `);
    // Partial: a run without a key (most of them) writes no entry here.
    rawSql(`
      CREATE UNIQUE INDEX IF NOT EXISTS ${this.tables.runsIndex.idempotencyKey}
      ON ${this.tables.runs} (idempotency_key)
      WHERE idempotency_key IS NOT NULL
    `);
    // A lane's head and next run are read on every lane settle; only lane
    // runs carry an entry.
    rawSql(`
      CREATE INDEX IF NOT EXISTS ${this.tables.runsIndex.lane}
      ON ${this.tables.runs} (lane, seq) WHERE lane IS NOT NULL
    `);
    rawSql(`
      CREATE TABLE IF NOT EXISTS ${this.tables.steps} (
        run_id TEXT NOT NULL,
        step_name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('do', 'sleep')),
        state TEXT NOT NULL CHECK (state IN (
          'running', 'waiting', 'completed', 'failed'
        )),
        result TEXT,
        error_name TEXT,
        error_message TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        PRIMARY KEY (run_id, step_name)
      ) WITHOUT ROWID`);
    rawSql(`
      CREATE TABLE IF NOT EXISTS ${this.tables.parts} (
        run_id TEXT NOT NULL,
        piece INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, piece)
      ) WITHOUT ROWID`);
  }

  /**
   * @param withResult - False for a listing that reads no results (its rows
   *   came from {@link RUN_LIST_COLUMNS}): a completed record has none.
   */
  rowToRecord(row: TaskRunRow, withResult = true): TaskRecord {
    return {
      runId: row.run_id,
      definition: row.definition,
      status: row.status,
      attempt: row.attempt,
      ...(row.idempotency_key !== null && {
        idempotencyKey: row.idempotency_key
      }),
      ...(row.metadata !== null && {
        metadata: JSON.parse(row.metadata) as Record<string, TaskJson>
      }),
      ...(row.status === "pending" &&
        row.wait_reason !== null && { waitReason: row.wait_reason }),
      ...(row.status === "completed" &&
        withResult && {
          result: deserializeTaskValue(row.result) as TaskValue
        }),
      ...(row.status === "error" && {
        error: {
          name: row.error_name ?? "Error",
          message: row.error_message ?? "Task run failed"
        }
      }),
      ...(row.cancel_reason !== null && { reason: row.cancel_reason }),
      createdAt: row.created_at,
      ...(row.started_at !== null && { startedAt: row.started_at }),
      ...(row.settled_at !== null && { settledAt: row.settled_at })
    };
  }

  rowToSnapshot<Output extends TaskValue>(
    row: TaskRunRow
  ): TaskRunSnapshot<Output> {
    const metadata =
      row.metadata !== null
        ? (JSON.parse(row.metadata) as Record<string, TaskJson>)
        : undefined;
    const base = {
      runId: row.run_id,
      definition: row.definition,
      createdAt: row.created_at,
      ...(metadata !== undefined ? { metadata } : {})
    };
    switch (row.status) {
      case "pending":
        return {
          ...base,
          status: "pending",
          ...(row.wait_reason !== null
            ? {
                waitReason: row.wait_reason,
                wakeAt: row.next_at ?? row.updated_at
              }
            : {}),
          ...(row.status_message !== null
            ? { statusMessage: row.status_message }
            : {})
        };
      case "running":
        return {
          ...base,
          status: "running",
          attempt: row.attempt,
          startedAt: row.started_at ?? row.created_at,
          ...(row.status_message !== null
            ? { statusMessage: row.status_message }
            : {})
        };
      case "completed":
        return {
          ...base,
          status: "completed",
          result: deserializeTaskValue(row.result) as Output,
          settledAt: row.settled_at ?? row.updated_at
        };
      case "error":
        return {
          ...base,
          status: "error",
          error: {
            name: row.error_name ?? "Error",
            message: row.error_message ?? "Task run failed"
          },
          settledAt: row.settled_at ?? row.updated_at
        };
      case "aborted":
        return {
          ...base,
          status: "aborted",
          ...(row.cancel_reason !== null ? { reason: row.cancel_reason } : {}),
          settledAt: row.settled_at ?? row.updated_at
        };
      case "skipped":
        return {
          ...base,
          status: "skipped",
          ...(row.cancel_reason !== null ? { reason: row.cancel_reason } : {}),
          settledAt: row.settled_at ?? row.updated_at
        };
    }
  }
}
