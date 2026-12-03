import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { forgetSchemaVersion } from "../../lifecycle/durable-object-lifecycle";
import { seedTaskRun, type TaskHarnessObject } from "../capabilities/tasks";

/**
 * A rollback: agents 0.34.0 running over a database this version has
 * started and used, then this version again over what 0.34.0 wrote.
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

describe("Tasks after a rollback to agents 0.34.0", () => {
  it("lets 0.34.0 start and serve over a database this version used, keeps this version's runs out of its sight, and carries in what it wrote", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const sql = state.storage.sql;
        const count = (table: string, runId: string) =>
          sql
            .exec(`SELECT run_id FROM ${table} WHERE run_id = ?`, runId)
            .toArray().length;
        await instance.lifecycle.start();
        // What this version has: a run that completed and one still open.
        const done = await instance.tasks.run("remembering", undefined);
        await instance.tasks.wait(done.runId);
        seedTaskRun(state.storage, {
          runId: "mine-open",
          definition: "remembering",
          status: "pending",
          nextAt: Date.now() + 3_600_000
        });

        for (const round of ["first", "second"]) {
          // 0.34.0 starts: its version key is gone (this version keeps one
          // record for every capability), so it creates what is missing.
          const old = release(sql);
          const now = Date.now();
          old.ensureTables();
          await state.storage.put("cf_agents:tasks_schema_version", 1);
          old.reconcile(now);
          // It sees no run of this version: none to fail for a definition
          // it does not know, none to run a second time.
          expect(old.open()).toEqual([]);
          expect(old.get("mine-open")).toBeUndefined();
          // It accepts runs and settles them each way it can; one is still
          // open and one waits when this version comes back.
          const id = (name: string) => `${round}-${name}`;
          for (const name of ["done", "wait", "fail", "stop", "open"]) {
            old.insert(id(name), now);
          }
          for (const name of ["done", "wait", "fail"]) {
            old.claim(id(name), `g-${name}`, now);
            expect(old.interruptedStep(id(name))).toEqual([]);
          }
          old.complete(id("done"), "g-done", now);
          old.wait(id("wait"), "g-wait", now);
          old.fail(id("fail"), "g-fail", now);
          old.cancel(id("stop"), now);
          expect(old.list(["completed"]).map((row) => row.run_id)).toContain(
            id("done")
          );
          expect(old.open().sort()).toEqual([id("open"), id("wait")].sort());

          // This version again: what 0.34.0 wrote is carried in.
          await instance.tasks.onStart();
          expect(await instance.tasks.get(id("done"))).toMatchObject({
            status: "completed",
            result: "fin"
          });
          expect(await instance.tasks.get(id("fail"))).toMatchObject({
            status: "error",
            error: { name: "Error", message: "boom" }
          });
          expect(await instance.tasks.get(id("stop"))).toMatchObject({
            status: "aborted",
            reason: "stop"
          });
          expect(await instance.tasks.get(id("wait"))).toMatchObject({
            status: "pending",
            waitReason: "sleep"
          });
          expect((await instance.tasks.get(id("open")))?.status).toBe(
            "pending"
          );
          // No run is open in both tables: the open ones were moved, the
          // settled ones are still where 0.34.0 reads them.
          expect(old.open()).toEqual([]);
          expect(old.get(id("open"))).toBeUndefined();
          expect(old.get(id("wait"))).toBeUndefined();
          expect(old.get(id("done"))?.state).toBe("completed");
          expect(old.get(id("fail"))?.state).toBe("failed");
          // Its key is gone again, so the next start reads nothing.
          expect(
            await state.storage.get("cf_agents:tasks_schema_version")
          ).toBeUndefined();
          // This version's own runs are as they were.
          expect((await instance.tasks.get("mine-open"))?.status).toBe(
            "pending"
          );
          expect((await instance.tasks.get(done.runId))?.status).toBe(
            "completed"
          );
        }
        // Carried once: a later start does not copy a row again.
        await instance.tasks.onStart();
        expect(count("cf_agents_task_runs_2", "first-done")).toBe(1);
        // And this version goes on: a new run completes, a carried one can
        // be stopped.
        const next = await instance.tasks.run("remembering", undefined);
        expect((await instance.tasks.wait(next.runId))?.status).toBe(
          "completed"
        );
        await instance.tasks.cancel("first-wait");
        expect((await instance.tasks.get("first-wait"))?.status).toBe(
          "aborted"
        );
        await instance.tasks.cancel("first-open");
        await instance.tasks.cancel("second-open");
        await instance.tasks.cancel("second-wait");
        await instance.tasks.cancel("mine-open");
      }
    );
  });

  it("runs a run 0.34.0 accepted during a rollback exactly once: here, after the roll-forward, and not again after a second rollback", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const old = release(state.storage.sql);
        old.ensureTables();
        await state.storage.put("cf_agents:tasks_schema_version", 1);
        old.insert("accepted", Date.now());
        // This version again: the open run is its to run.
        await instance.tasks.onStart();
      }
    );
    await runDurableObjectAlarm(stub);
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        for (let i = 0; i < 100; i++) {
          if ((await instance.tasks.get("accepted"))?.status === "completed")
            break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect((await instance.tasks.get("accepted"))?.status).toBe(
          "completed"
        );
        expect(instance.rememberingSeen).toHaveLength(1);
        // A second rollback: 0.34.0 has nothing of it left to run.
        const old = release(state.storage.sql);
        old.ensureTables();
        old.reconcile(Date.now());
        expect(old.open()).toEqual([]);
        expect(old.get("accepted")).toBeUndefined();
      }
    );
  });

  it("coalesces a run 0.34.0 accepted under an id or an idempotency key this version already holds: nothing runs twice, every id still answers", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const later = Date.now() + 3_600_000;
        // This version holds an open run under a key, and one under an id.
        seedTaskRun(state.storage, {
          runId: "mine-keyed",
          definition: "remembering",
          status: "pending",
          nextAt: later,
          idempotencyKey: "report:42"
        });
        seedTaskRun(state.storage, {
          runId: "same-id",
          definition: "remembering",
          status: "pending",
          nextAt: later
        });
        // 0.34.0 cannot see either, and accepts both again.
        const old = release(state.storage.sql);
        old.ensureTables();
        await state.storage.put("cf_agents:tasks_schema_version", 1);
        old.insert("theirs-keyed", Date.now(), "report:42");
        old.insert("same-id", Date.now());

        await instance.tasks.onStart();

        // The key's run is the one accepted first; the later one is kept
        // as skipped, so its id answers, and it never runs.
        expect(
          (await instance.tasks.getByIdempotencyKey("report:42"))?.runId
        ).toBe("mine-keyed");
        expect(await instance.tasks.get("theirs-keyed")).toMatchObject({
          status: "skipped"
        });
        expect((await instance.tasks.get("mine-keyed"))?.status).toBe(
          "pending"
        );
        // One run under the id, this version's.
        expect((await instance.tasks.get("same-id"))?.status).toBe("pending");
        // Nothing of either is left open where 0.34.0 would run it.
        expect(old.open()).toEqual([]);
        // A repeat of the folded run, under its own id and the key, joins
        // the run that holds the key.
        const again = await instance.tasks.run("remembering", undefined, {
          runId: "theirs-keyed",
          idempotencyKey: "report:42"
        });
        expect(again).toMatchObject({ runId: "mine-keyed", accepted: false });
        // Under any other key it is a conflict, as for any run: it does
        // not join whichever run holds that key.
        seedTaskRun(state.storage, {
          runId: "other",
          definition: "remembering",
          status: "pending",
          nextAt: later,
          idempotencyKey: "report:43"
        });
        await expect(
          instance.tasks.run("remembering", undefined, {
            runId: "theirs-keyed",
            idempotencyKey: "report:43"
          })
        ).rejects.toThrow();
        await instance.tasks.cancel("other");
        await instance.tasks.cancel("mine-keyed");
        await instance.tasks.cancel("same-id");
      }
    );
  });

  it("does not bring back a run this version deleted, and deletes 0.34.0's copy of it", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const old = release(state.storage.sql);
        const rollBack = async () => {
          old.ensureTables();
          await state.storage.put("cf_agents:tasks_schema_version", 1);
        };
        // 0.34.0 completed a keyed run; this version carries it.
        await rollBack();
        const now = Date.now();
        old.insert("report", now, "report:42");
        old.claim("report", "g", now);
        old.complete("report", "g", now);
        await instance.tasks.onStart();
        expect((await instance.tasks.get("report"))?.status).toBe("completed");

        // Deleted here: gone there too, and still gone after a rollback
        // and a roll-forward. Its key is free.
        expect(instance.tasks.deleteRun("report")).toBe(true);
        expect(old.get("report")).toBeUndefined();
        await rollBack();
        await instance.tasks.onStart();
        expect(await instance.tasks.get("report")).toBeNull();
        expect(
          await instance.tasks.getByIdempotencyKey("report:42")
        ).toBeNull();
      }
    );
  });

  it("deleting a run here removes the copy and the steps 0.34.0 kept of THAT run, never another run it has under the same id", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const sql = state.storage.sql;
        const steps = (runId: string) =>
          sql
            .exec(
              "SELECT step_name FROM cf_agents_task_steps WHERE run_id = ?",
              runId
            )
            .toArray().length;
        const step = (runId: string) =>
          sql.exec(
            `INSERT INTO cf_agents_task_steps
               (run_id, step_name, kind, state, attempt, created_at, updated_at)
             VALUES (?, 'draft', 'do', 'completed', 1, 1, 1)`,
            runId
          );
        await instance.lifecycle.start();
        // A run of this version's, completed, under a name an app chose.
        const mine = await instance.tasks.run("remembering", undefined, {
          runId: "daily"
        });
        await instance.tasks.wait(mine.runId);

        const old = release(sql);
        old.ensureTables();
        await state.storage.put("cf_agents:tasks_schema_version", 1);
        const now = Date.now() + 5;
        // 0.34.0 completes another run under the same name, and one of
        // its own, each with a journaled step.
        for (const runId of ["daily", "theirs"]) {
          old.insert(runId, now);
          old.claim(runId, "g", now);
          step(runId);
          old.complete(runId, "g", now);
        }
        await instance.tasks.onStart();

        // The run 0.34.0 has under the same name is not this one's copy.
        expect(instance.tasks.deleteRun("daily")).toBe(true);
        expect(old.get("daily")?.state).toBe("completed");
        expect(steps("daily")).toBe(1);
        // The carried run's copy goes, with the steps 0.34.0 would replay
        // for a new run of that name.
        expect(instance.tasks.deleteRun("theirs")).toBe(true);
        expect(old.get("theirs")).toBeUndefined();
        expect(steps("theirs")).toBe(0);
      }
    );
  });

  it("keeps each version's step journal apart, and moves a carried run's steps with it", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const sql = state.storage.sql;
        const steps = (table: string, runId: string) =>
          sql
            .exec(`SELECT step_name FROM ${table} WHERE run_id = ?`, runId)
            .toArray()
            .map((row) => row.step_name);
        const step = (table: string, runId: string, name: string) =>
          sql.exec(
            `INSERT INTO ${table}
               (run_id, step_name, kind, state, attempt, created_at, updated_at)
             VALUES (?, ?, 'do', 'completed', 1, 1, 1)`,
            runId,
            name
          );
        await instance.lifecycle.start();
        // A step this version journaled for one of its runs.
        step("cf_agents_task_steps_2", "shared-id", "mine");
        const old = release(sql);
        old.ensureTables();
        await state.storage.put("cf_agents:tasks_schema_version", 1);
        // 0.34.0 runs a run of the same id: it finds no step of this
        // version's to replay, and journals its own.
        expect(steps("cf_agents_task_steps", "shared-id")).toEqual([]);
        old.insert("carried", Date.now());
        step("cf_agents_task_steps", "carried", "theirs");

        await instance.tasks.onStart();

        expect(steps("cf_agents_task_steps_2", "carried")).toEqual(["theirs"]);
        expect(steps("cf_agents_task_steps", "carried")).toEqual([]);
        expect(steps("cf_agents_task_steps_2", "shared-id")).toEqual(["mine"]);
        await instance.tasks.cancel("carried");
      }
    );
  });

  it("puts `cf_agents_task_runs` back as 0.34.0 reads it when an unreleased build had rebuilt it, keeping every run", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const sql = state.storage.sql;
        await instance.lifecycle.start();
        // As that build left the table: `status` stored, under its words,
        // with its own columns.
        sql.exec(`
          CREATE TABLE cf_agents_task_runs (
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
          ) WITHOUT ROWID`);
        for (const status of ["completed", "error", "aborted", "skipped"]) {
          sql.exec(
            `INSERT INTO cf_agents_task_runs
               (run_id, definition, status, retain, attempt, cancel_requested,
                created_at, updated_at, settled_at, notified)
             VALUES (?, 'remembering', ?, 1, 1, 0, 1, 1, 1, ?)`,
            status,
            status,
            status
          );
        }
        sql.exec(
          `INSERT INTO cf_agents_task_runs
             (run_id, definition, status, wait_reason, next_at, retain, attempt,
              cancel_requested, created_at, updated_at, checkpoint)
           VALUES ('parked', 'remembering', 'pending', 'park', NULL, 1, 1, 0, 1, 1, '{"note":1}')`
        );
        // Its version, from before this one.
        forgetSchemaVersion(instance.lifecycle, "tasks");
        await state.storage.put("cf_agents:tasks_schema_version", 4);

        await instance.tasks.onStart();

        for (const status of ["completed", "error", "aborted", "skipped"]) {
          expect((await instance.tasks.get(status))?.status).toBe(status);
        }
        expect(await instance.tasks.get("parked")).toMatchObject({
          status: "pending",
          waitReason: "park"
        });
        // 0.34.0 starts over it and reads the settled runs; the parked one
        // is not in its sight.
        const old = release(sql);
        old.ensureTables();
        old.reconcile(Date.now());
        expect(old.open()).toEqual([]);
        expect(old.get("completed")?.state).toBe("completed");
        expect(old.get("error")?.state).toBe("failed");
        expect(old.get("aborted")?.state).toBe("cancelled");
        expect(old.get("parked")).toBeUndefined();
        old.insert("after", Date.now());
        await instance.tasks.cancel("parked");
      }
    );
  });
});
