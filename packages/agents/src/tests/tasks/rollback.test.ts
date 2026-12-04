import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TaskHarnessObject } from "../capabilities/tasks";
import { importTaskRun, migrateReleasedTaskRuns } from "../../tasks/store";
import { FACET_FLAG_KEY } from "../../dynamic-agents/facet-flag";

/**
 * An upgrade: this version starting over a database agents 0.34.0 used.
 *
 * The statements below are 0.34.0's own, copied from the tag
 * (`git show agents@0.34.0:packages/agents/src/tasks/tasks.ts`, and
 * `store.ts`); the line of each is beside it. That version creates its
 * tables only when its version key is missing or below 1, with `IF NOT
 * EXISTS`, and reads `cf_agents_task_runs.state` from then on.
 */
const release = (sql: SqlStorage) => {
  const exec = (query: string, ...params: Array<string | number | null>) =>
    sql.exec(query, ...params).toArray();
  return {
    /** store.ts:88 `ensureTables()`. */
    ensureTables() {
      exec(`
      CREATE TABLE IF NOT EXISTS cf_agents_task_runs (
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
      CREATE INDEX IF NOT EXISTS cf_agents_task_runs_definition
      ON cf_agents_task_runs (definition, created_at)
    `);
      exec(`
      CREATE TABLE IF NOT EXISTS cf_agents_task_steps (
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
    },
    /** tasks.ts:1451 `#reconcile()`, at every start. */
    reconcile(now: number) {
      exec(
        `
      UPDATE cf_agents_task_runs SET next_at = ?, updated_at = ?
      WHERE state = 'running' AND generation IS NOT NULL
    `,
        now,
        now
      );
      exec(
        `
      UPDATE cf_agents_task_runs SET next_at = ?, updated_at = ?
      WHERE state IN ('pending', 'waiting') AND next_at IS NULL
    `,
        now,
        now
      );
    },
    /** tasks.ts:851 `#syncAllWakes()`, at every start. */
    open(): string[] {
      return exec(`
      SELECT run_id FROM cf_agents_task_runs
      WHERE state IN ('pending', 'waiting', 'running')
        AND next_at IS NOT NULL
    `).map((row) => String(row.run_id));
    },
    /** store.ts:69 `getRun()`. */
    get(runId: string) {
      return exec(
        `
      SELECT * FROM cf_agents_task_runs WHERE run_id = ?
    `,
        runId
      )[0];
    },
    /** tasks.ts:888 `list()` with a status filter. */
    list(states: string[]) {
      return exec(
        `SELECT * FROM cf_agents_task_runs WHERE 1 = 1 AND state IN (${states.map(() => "?").join(", ")})`,
        ...states
      );
    },
    /** tasks.ts:1066, a run accepted. */
    insert(runId: string, now: number, idempotencyKey: string | null = null) {
      exec(
        `
      INSERT INTO cf_agents_task_runs
        (run_id, definition, input, state, metadata, idempotency_key, retain,
         attempt, next_at, cancel_requested, created_at, updated_at)
      VALUES
        (?, ?, ?, 'pending', ?,
         ?, ?,
         0, ?, 0, ?, ?)
    `,
        runId,
        "remembering",
        null,
        null,
        idempotencyKey,
        1,
        now,
        now,
        now
      );
    },
    /** tasks.ts:1134, an attempt claims the run. */
    claim(runId: string, generation: string, now: number) {
      exec(
        `
      UPDATE cf_agents_task_runs
      SET state = 'running', attempt = ?, generation = ?,
          started_at = coalesce(started_at, ?),
          next_at = ?, wait_reason = NULL,
          updated_at = ?
      WHERE run_id = ?
        AND state IN ('pending', 'waiting', 'running')
    `,
        1,
        generation,
        now,
        now + 1000,
        now,
        runId
      );
    },
    /** tasks.ts:1337, the step an interrupted attempt was in. */
    interruptedStep(runId: string) {
      return exec(
        `
      SELECT step_name, attempt FROM cf_agents_task_steps
      WHERE run_id = ? AND state = 'running'
      ORDER BY started_at DESC
      LIMIT 1
    `,
        runId
      );
    },
    /** tasks.ts:1212, settled completed. */
    complete(runId: string, generation: string, now: number) {
      exec(
        `UPDATE cf_agents_task_runs
         SET state = 'completed', result = ?, generation = NULL, next_at = NULL,
             settled_at = ?, updated_at = ?
         WHERE run_id = ? AND generation = ? AND state = 'running'`,
        '"fin"',
        now,
        now,
        runId,
        generation
      );
    },
    /** tasks.ts:1272, suspended to wait. */
    wait(runId: string, generation: string, now: number) {
      exec(
        `UPDATE cf_agents_task_runs
         SET state = 'waiting', wait_reason = ?, next_at = ?, generation = NULL,
             updated_at = ?
         WHERE run_id = ? AND generation = ? AND state = 'running'`,
        "sleep",
        now + 3_600_000,
        now,
        runId,
        generation
      );
    },
    /** tasks.ts:1371, cancelled before it ran. */
    cancel(runId: string, now: number) {
      exec(
        `UPDATE cf_agents_task_runs
         SET state = 'cancelled', cancel_requested = 1, cancel_reason = ?,
             generation = NULL, next_at = NULL, settled_at = ?, updated_at = ?
         WHERE run_id = ?
           AND state IN ('pending', 'waiting', 'running')`,
        "stop",
        now,
        now,
        runId
      );
    },
    /** tasks.ts:1406, settled failed. */
    fail(runId: string, generation: string, now: number) {
      exec(
        `UPDATE cf_agents_task_runs
         SET state = 'failed', error_name = ?, error_message = ?,
             generation = NULL, next_at = NULL, settled_at = ?, updated_at = ?
         WHERE run_id = ? AND generation = ?
           AND state = 'running'`,
        "Error",
        "boom",
        now,
        now,
        runId,
        generation
      );
    }
  };
};

describe("Tasks upgraded from agents 0.34.0", () => {
  /** 0.34.0's tables with four runs: open, completed, failed, cancelled. */
  const seeded = (state: DurableObjectState) => {
    const old = release(state.storage.sql);
    old.ensureTables();
    state.storage.kv.put("cf_agents:tasks_schema_version", 1);
    const now = Date.now();
    for (const runId of ["open", "done", "failed", "stopped"]) {
      old.insert(runId, now);
    }
    const settle = (runId: string, word: string) =>
      state.storage.sql.exec(
        `UPDATE cf_agents_task_runs
         SET state = ?, generation = NULL, next_at = NULL, settled_at = ?
         WHERE run_id = ?`,
        word,
        now,
        runId
      );
    settle("done", "completed");
    settle("failed", "failed");
    settle("stopped", "cancelled");
    return old;
  };
  const columns = (state: DurableObjectState, table: string) =>
    state.storage.sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
      .toArray()
      .map((row) => row.name);
  const tables = (state: DurableObjectState) =>
    state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cf_agents_task_%' ORDER BY name"
      )
      .toArray()
      .map((row) => row.name);

  const count = (state: DurableObjectState, table: string) =>
    state.storage.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
      .one().n;

  it("carries 0.34.0's runs into this version's table under this version's words, and leaves its table empty", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        seeded(state);
        await instance.lifecycle.start();
        // This host is not an Agent: it may be a sub-agent, so 0.34's table
        // is emptied, not dropped. (An Agent that is a root drops it.)
        expect(tables(state)).toEqual([
          "cf_agents_task_parts",
          "cf_agents_task_runs",
          "cf_agents_task_steps",
          "cf_agents_tasks"
        ]);
        expect(count(state, "cf_agents_task_runs")).toBe(0);
        expect(count(state, "cf_agents_tasks")).toBe(4);
        const ours = columns(state, "cf_agents_tasks");
        expect(ours).not.toContain("state");
        expect(ours).toEqual(
          expect.arrayContaining(["status", "lane", "seq", "checkpoint"])
        );
        expect(
          Object.fromEntries(
            ["open", "done", "failed", "stopped"].map((runId) => [
              runId,
              instance.tasks.peek(runId)?.status
            ])
          )
        ).toMatchObject({
          done: "completed",
          failed: "error",
          stopped: "aborted"
        });
        // A later start finds nothing to carry.
        await instance.tasks.onStart();
        expect(count(state, "cf_agents_tasks")).toBe(4);
      }
    );
  });

  it("in the Agent's migration, a root copies the runs and drops 0.34.0's table", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, (_instance, state) => {
      seeded(state);
      const sql = state.storage.sql;
      const kv = state.storage.kv;
      state.storage.transactionSync(() => migrateReleasedTaskRuns({ sql, kv }));
      expect(count(state, "cf_agents_tasks")).toBe(4);
      expect(tables(state)).not.toContain("cf_agents_task_runs");
      // Run again (a start that repeats the migration): nothing twice.
      state.storage.transactionSync(() => migrateReleasedTaskRuns({ sql, kv }));
      expect(count(state, "cf_agents_tasks")).toBe(4);
    });
  });

  it("in a sub-agent the migration's step issues no statement, with runs to move or without; Tasks' own start carries them and leaves 0.34.0's table empty", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        seeded(state);
        // The flag a sub-agent's storage carries.
        state.storage.kv.put(FACET_FLAG_KEY, true);
        const statements: string[] = [];
        const sql = {
          exec: (query: string, ...bindings: unknown[]) => {
            statements.push(query);
            return state.storage.sql.exec(query, ...bindings);
          }
        } as unknown as SqlStorage;
        migrateReleasedTaskRuns({ sql, kv: state.storage.kv });
        expect(statements).toEqual([]);
        expect(count(state, "cf_agents_task_runs")).toBe(4);
        // Tasks' start: this version's tables, the runs in them, 0.34's
        // table still there with no row. Nothing dropped or renamed.
        await instance.lifecycle.start();
        expect(count(state, "cf_agents_tasks")).toBe(4);
        expect(columns(state, "cf_agents_task_runs")).toContain("state");
        expect(count(state, "cf_agents_task_runs")).toBe(0);
        expect(instance.tasks.peek("failed")?.status).toBe("error");
        // A later start carries nothing twice.
        await instance.tasks.onStart();
        expect(count(state, "cf_agents_tasks")).toBe(4);
      }
    );
  });

  it("Tasks' own start over 0.34.0's table holding no run issues no statement that writes to it", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        // 0.34's tables with no run, and its schema version: the start
        // looks at them once.
        release(state.storage.sql).ensureTables();
        state.storage.kv.put("cf_agents:tasks_schema_version", 1);
        const written: string[] = [];
        const sql = state.storage.sql;
        const exec = sql.exec.bind(sql);
        // Recorded on the object's own handle: Tasks holds no other.
        (sql as { exec: SqlStorage["exec"] }).exec = ((
          query: string,
          ...bindings: unknown[]
        ) => {
          if (
            query.includes("cf_agents_task_runs") &&
            !/^\s*(SELECT|PRAGMA)\b/i.test(query)
          ) {
            written.push(query.trim().split(/\s+/).slice(0, 3).join(" "));
          }
          return exec(query, ...bindings);
        }) as SqlStorage["exec"];
        await instance.lifecycle.start();
        expect(written).toEqual([]);
        // Still there, as a sub-agent leaves it: nothing was dropped.
        expect(columns(state, "cf_agents_task_runs")).toContain("state");
      }
    );
  });

  it("with no run to move, the step writes nothing in a sub-agent, and a root makes this version's tables and drops 0.34.0's", async () => {
    for (const facet of [true, false]) {
      const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, (_instance, state) => {
        // 0.34's tables, with no run in them.
        release(state.storage.sql).ensureTables();
        const writes: string[] = [];
        const sql = {
          exec: (query: string, ...bindings: unknown[]) => {
            if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
              writes.push(query.trim().split(/\s+/).slice(0, 2).join(" "));
            }
            return state.storage.sql.exec(query, ...bindings);
          }
        } as unknown as SqlStorage;
        const kv = {
          get: (key: string) =>
            facet && key === FACET_FLAG_KEY ? true : undefined
        };
        migrateReleasedTaskRuns({ sql, kv });
        if (facet) {
          // Not this version's tables either: Tasks' own start makes them.
          expect(writes).toEqual([]);
        } else {
          expect(writes).toContain("CREATE TABLE");
          expect(writes.at(-1)).toBe("DROP TABLE");
        }
      });
    }
  });

  it("runs a run 0.34.0 left open exactly once, and not again at a later start", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const old = release(state.storage.sql);
        old.ensureTables();
        state.storage.kv.put("cf_agents:tasks_schema_version", 1);
        old.insert("accepted", Date.now());
        await instance.lifecycle.start();
      }
    );
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (instance: TaskHarnessObject) => {
      for (let i = 0; i < 100; i++) {
        if ((await instance.tasks.get("accepted"))?.status === "completed")
          break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect((await instance.tasks.get("accepted"))?.status).toBe("completed");
      expect(instance.rememberingSeen).toHaveLength(1);
      await instance.tasks.onStart();
      expect(instance.rememberingSeen).toHaveLength(1);
    });
  });

  it("copies each of 0.34.0's rows as it was: a result, an error, a key, a wait with its time, a running one", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      release(sql).ensureTables();
      const insert = (row: Record<string, string | number | null>) =>
        sql.exec(
          `INSERT INTO cf_agents_task_runs (${Object.keys(row).join(", ")})
           VALUES (${Object.keys(row)
             .map(() => "?")
             .join(", ")})`,
          ...Object.values(row)
        );
      const base = { definition: "remembering", created_at: 1, updated_at: 2 };
      insert({
        ...base,
        run_id: "done",
        state: "completed",
        result: '"ok"',
        settled_at: 3
      });
      insert({
        ...base,
        run_id: "bad",
        state: "failed",
        error_name: "Error",
        error_message: "boom",
        settled_at: 3
      });
      insert({
        ...base,
        run_id: "keyed",
        state: "pending",
        idempotency_key: "k1"
      });
      insert({
        ...base,
        run_id: "asleep",
        state: "waiting",
        next_at: 4102444800000,
        wait_reason: "sleep",
        attempt: 2
      });
      insert({
        ...base,
        run_id: "busy",
        state: "running",
        generation: "g-old",
        started_at: 2,
        attempt: 1
      });
      // The step alone, as the Agent's migration runs it.
      migrateReleasedTaskRuns({ sql, kv: state.storage.kv });
      const rows = Object.fromEntries(
        sql
          .exec<Record<string, string | number | null>>(
            `SELECT run_id, status, result, error_name, error_message,
                    idempotency_key, next_at, wait_reason, attempt,
                    generation, started_at, settled_at, lane, seq, notified
             FROM cf_agents_tasks`
          )
          .toArray()
          .map((row) => [row.run_id, row])
      );
      expect(rows.done).toMatchObject({
        status: "completed",
        result: '"ok"',
        settled_at: 3
      });
      expect(rows.bad).toMatchObject({
        status: "error",
        error_name: "Error",
        error_message: "boom"
      });
      expect(rows.keyed).toMatchObject({
        status: "pending",
        idempotency_key: "k1"
      });
      expect(rows.asleep).toMatchObject({
        status: "pending",
        next_at: 4102444800000,
        wait_reason: "sleep",
        attempt: 2
      });
      expect(rows.busy).toMatchObject({
        status: "running",
        generation: "g-old",
        started_at: 2,
        attempt: 1
      });
      // The key is still one run's: a second under it is refused.
      expect(() =>
        sql.exec(
          `INSERT INTO cf_agents_tasks
             (run_id, definition, status, idempotency_key, created_at, updated_at)
           VALUES ('keyed-2', 'remembering', 'pending', 'k1', 1, 2)`
        )
      ).toThrow();
    });
  });

  it("leaves 0.34.0's table, its rows and the version key when the copy throws, names the table, and carries once when the cause is gone", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const sql = state.storage.sql;
        const old = release(sql);
        old.ensureTables();
        state.storage.kv.put("cf_agents:tasks_schema_version", 1);
        old.insert("kept", Date.now());
        // Something the COPY cannot get past: this version's table holds
        // a run under the same id already (the tables are made and the
        // insert of the release's row is what fails).
        importTaskRun(sql, {
          runId: "kept",
          definition: "remembering",
          status: "completed",
          attempt: 1,
          createdAt: 1
        });
        let thrown: unknown;
        try {
          await instance.lifecycle.start();
        } catch (error) {
          thrown = error;
        }
        // The start failed at the copy, and says so.
        expect((thrown as { query?: string })?.query).toMatch(
          /INSERT INTO cf_agents_tasks[\s\S]*FROM cf_agents_task_runs/
        );
        // Nothing of the release's was removed or changed.
        expect(columns(state, "cf_agents_task_runs")).toContain("state");
        expect(old.get("kept")).toBeDefined();
        expect(state.storage.kv.get("cf_agents:tasks_schema_version")).toBe(1);
        // The cause removed: the rows are carried at the next run, once.
        sql.exec("DELETE FROM cf_agents_tasks WHERE run_id = 'kept'");
        const step = () =>
          migrateReleasedTaskRuns({ sql, kv: state.storage.kv });
        state.storage.transactionSync(step);
        expect(count(state, "cf_agents_tasks")).toBe(1);
        state.storage.transactionSync(step);
        expect(count(state, "cf_agents_tasks")).toBe(1);
      }
    );
  });
});
