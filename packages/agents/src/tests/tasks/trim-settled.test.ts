import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TaskHarnessObject } from "../capabilities/tasks";

const LANE = "trim-lane";
/** A metadata key with every character a JSON path would read as syntax. */
const KEY = 'kept.for "it" \\ too';

describe("Tasks trimSettled", () => {
  /** `count` runs of one definition, at lane places 1..count. */
  async function seeded(
    instance: TaskHarnessObject,
    sql: SqlStorage,
    count: number,
    status: (place: number) => "completed" | "pending" = () => "completed",
    /** The metadata of the run at a place, as JSON; none by default. */
    metadata: (place: number) => string | null = () => null
  ) {
    await instance.lifecycle.start();
    const definition = "__cf_test_trim" as unknown as "pipeline";
    instance.tasks.register(definition, async () => "x", { attached: true });
    const now = Date.now();
    for (let place = 1; place <= count; place++) {
      const state = status(place);
      await instance.tasks.importRun({
        runId: `run-${place}`,
        definition,
        status: state,
        attempt: 1,
        input: { text: `input ${place}` },
        lane: LANE,
        createdAt: now - 1000 + place,
        ...(state === "completed" && { settledAt: now - 1000 + place })
      });
      sql.exec(
        "UPDATE cf_agents_task_runs_2 SET seq = ?, metadata = ? WHERE run_id = ?",
        place,
        metadata(place),
        `run-${place}`
      );
    }
    const left = () =>
      sql
        .exec<{ run_id: string; input: string | null }>(
          "SELECT run_id, input FROM cf_agents_task_runs_2 WHERE lane = ? ORDER BY seq",
          LANE
        )
        .toArray();
    return left;
  }

  it("cuts a lane that grew before trims existed down to the window in one trim, leaving open runs", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        // Place 3 never settled: it is still waiting.
        const left = await seeded(instance, state.storage.sql, 40, (place) =>
          place === 3 ? "pending" : "completed"
        );
        expect(left()).toHaveLength(40);
        expect(instance.tasks.trimSettled("run-40", { keep: 16 })).toEqual({
          deleted: 23,
          read: 23
        });
        const after = left();
        expect(after.map((run) => run.run_id)).toEqual([
          "run-3",
          ...Array.from({ length: 16 }, (_, i) => `run-${25 + i}`)
        ]);
        // A trim deletes runs; it does not touch what the others hold.
        expect(after.filter((run) => run.input === null)).toEqual([]);
        expect(instance.tasks.peek("run-3")?.status).toBe("pending");
      }
    );
  });

  it("works through a long lane a batch at a time, without reading inputs", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const left = await seeded(instance, state.storage.sql, 266);
        // 250 runs stand behind the window: 100 a call.
        expect(instance.tasks.trimSettled("run-266", { keep: 16 })).toEqual({
          deleted: 100,
          read: 100
        });
        expect(left()).toHaveLength(166);
        expect(instance.tasks.trimSettled("run-266", { keep: 16 })).toEqual({
          deleted: 100,
          read: 100
        });
        expect(instance.tasks.trimSettled("run-266", { keep: 16 })).toEqual({
          deleted: 50,
          read: 50
        });
        expect(instance.tasks.trimSettled("run-266", { keep: 16 })).toEqual({
          deleted: 0,
          read: 0
        });
        expect(left().map((run) => run.run_id)).toEqual(
          Array.from({ length: 16 }, (_, i) => `run-${251 + i}`)
        );
      }
    );
  });

  it("trims a lane again after it was emptied and numbers its places from one", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const sql = state.storage.sql;
        const left = await seeded(instance, sql, 40);
        expect(instance.tasks.trimSettled("run-40", { keep: 16 }).deleted).toBe(
          24
        );
        // A cleared chat: every run of the lane goes, and the next ones
        // take the places from one.
        for (const run of left()) instance.tasks.deleteRun(run.run_id);
        expect(left()).toHaveLength(0);
        const now = Date.now();
        for (let place = 1; place <= 30; place++) {
          await instance.tasks.importRun({
            runId: `again-${place}`,
            definition: "__cf_test_trim" as unknown as "pipeline",
            status: "completed",
            attempt: 1,
            lane: LANE,
            createdAt: now + place,
            settledAt: now + place
          });
          sql.exec(
            "UPDATE cf_agents_task_runs_2 SET seq = ? WHERE run_id = ?",
            place,
            `again-${place}`
          );
        }
        expect(instance.tasks.trimSettled("again-30", { keep: 16 })).toEqual({
          deleted: 14,
          read: 14
        });
        expect(left()).toHaveLength(16);
      }
    );
  });

  it("passes over spared runs without counting them in a batch", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        // 120 runs to spare, more than a batch, then ordinary ones. A key
        // held with a JSON null is there too, and a dot in the key is part
        // of its name, as a quote or a backslash is.
        const left = await seeded(
          instance,
          state.storage.sql,
          150,
          undefined,
          (place) =>
            place > 120
              ? place === 121
                ? // Not the key: a `kept` object with a `for` inside.
                  JSON.stringify({ kept: { for: true } })
                : null
              : place === 7
                ? JSON.stringify({ [KEY]: null })
                : JSON.stringify({ [KEY]: { id: place } })
        );
        // The first trim of this isolate reaches the ordinary runs behind
        // the window (places 121 to 134), past every spared one.
        expect(
          instance.tasks.trimSettled("run-150", {
            keep: 16,
            spareMetadataKey: KEY
          })
        ).toEqual({ deleted: 14, read: 14 });
        expect(left().map((run) => run.run_id)).toEqual([
          ...Array.from({ length: 120 }, (_, i) => `run-${1 + i}`),
          ...Array.from({ length: 16 }, (_, i) => `run-${135 + i}`)
        ]);
        // Nothing is read again for the same place.
        expect(
          instance.tasks.trimSettled("run-150", {
            keep: 16,
            spareMetadataKey: KEY
          })
        ).toEqual({ deleted: 0, read: 0 });
      }
    );
  });
});

describe("Tasks keepSettled", () => {
  /** The runs a lane holds, by run id, in lane order. */
  const held = (sql: SqlStorage) =>
    sql
      .exec<{ run_id: string }>(
        "SELECT run_id FROM cf_agents_task_runs_2 WHERE lane = ? ORDER BY seq",
        LANE
      )
      .toArray()
      .map((run) => run.run_id);

  it("looks for older runs when a run settles at a lane place `every` divides, and at no other", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        const definition = "__cf_test_keep_settled" as unknown as "pipeline";
        instance.tasks.register(definition, async () => "x", {
          attached: true,
          onStatus: () => {},
          keepSettled: { count: 4, every: 4 }
        });
        const counts: number[] = [];
        for (let place = 1; place <= 13; place++) {
          await instance.tasks.run(definition, undefined as never, {
            runId: `run-${place}`,
            lane: LANE,
            start: "now"
          });
          counts.push(held(sql).length);
        }
        // Nothing goes until place 8 (place 4's window reaches back to
        // before the lane); then four go at every fourth place, and a lane
        // never holds as many as count + every.
        expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 4, 5, 6, 7, 4, 5]);
        expect(held(sql)).toEqual([
          "run-9",
          "run-10",
          "run-11",
          "run-12",
          "run-13"
        ]);
      }
    );
  });

  it("looks at those places whichever definition's run stands there: a lane's places are shared", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        const trimmed = "__cf_test_keep_odd" as unknown as "pipeline";
        const other = "__cf_test_keep_even" as unknown as "pipeline";
        instance.tasks.register(trimmed, async () => "x", {
          attached: true,
          keepSettled: { count: 4, every: 4 }
        });
        instance.tasks.register(other, async () => "x", { attached: true });
        // The trimmed definition's runs take the odd places only, so none
        // of them ever settles at a place four divides.
        for (let place = 1; place <= 16; place++) {
          await instance.tasks.run(
            place % 2 === 1 ? trimmed : other,
            undefined as never,
            { runId: `run-${place}`, lane: LANE, start: "now" }
          );
        }
        // The look at place 16 left the trimmed runs of places 13 to 16;
        // the other definition's runs are all there.
        expect(held(sql).filter((id) => Number(id.slice(4)) % 2 === 1)).toEqual(
          ["run-13", "run-15"]
        );
        expect(
          held(sql).filter((id) => Number(id.slice(4)) % 2 === 0)
        ).toHaveLength(8);
      }
    );
  });

  it("counts its window back from where the lane has finished, not from a run cancelled further back in the queue", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        const definition = "__cf_test_keep_cancel" as unknown as "pipeline";
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        instance.tasks.register(
          definition,
          async (input: unknown) => {
            if (input === "hold") await gate;
            return "x";
          },
          { keepSettled: { count: 4, every: 4 } }
        );
        const run = (place: number, input: string, start?: "now") =>
          instance.tasks.run(definition, input as never, {
            runId: `run-${place}`,
            lane: LANE,
            ...(start && { start })
          });
        for (let place = 1; place <= 4; place++) await run(place, "go", "now");
        // Place 5 is running; 6, 7 and 8 wait behind it.
        const held5 = run(5, "hold", "now");
        for (let place = 6; place <= 8; place++) await run(place, "go");
        // The run at place 8 is cancelled where it waits: eight is a place
        // four divides, but the lane has finished through place 4 only.
        await instance.tasks.cancel("run-8");
        expect(held(sql)).toEqual([
          "run-1",
          "run-2",
          "run-3",
          "run-4",
          "run-5",
          "run-6",
          "run-7",
          "run-8"
        ]);
        open();
        await held5;
      }
    );
  });

  it("goes on at the next settle after a look that filled its batch", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        const definition = "__cf_test_keep_backlog" as unknown as "pipeline";
        instance.tasks.register(definition, async () => "x", {
          attached: true,
          onStatus: () => {},
          keepSettled: { count: 16, every: 16 }
        });
        // A lane that grew before anything trimmed it: 159 settled runs.
        const now = Date.now();
        for (let place = 1; place <= 159; place++) {
          await instance.tasks.importRun({
            runId: `old-${place}`,
            definition,
            status: "completed",
            attempt: 1,
            lane: LANE,
            createdAt: now - 1000 + place,
            settledAt: now - 1000 + place
          });
          sql.exec(
            "UPDATE cf_agents_task_runs_2 SET seq = ? WHERE run_id = ?",
            place,
            `old-${place}`
          );
        }
        const run = (runId: string) =>
          instance.tasks.run(definition, undefined as never, {
            runId,
            lane: LANE,
            start: "now"
          });
        // Place 160: a look, which fills its batch of 100.
        await run("new-160");
        expect(held(sql)).toHaveLength(60);
        // Place 161 is not one sixteen divides, and looks all the same:
        // the 45 that were left behind its window go.
        await run("new-161");
        expect(held(sql)).toHaveLength(16);
        // Place 162: nothing to go on with, no look.
        await run("new-162");
        expect(held(sql)).toHaveLength(17);
      }
    );
  });
});

describe("Tasks dropInput", () => {
  it("drops a settled run's input in the write that records its report, pieces and all", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        const dropping = "__cf_test_drop_input" as unknown as "pipeline";
        const keeping = "__cf_test_keep_input" as unknown as "pipeline";
        const reported: string[] = [];
        const pieces = () =>
          sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM cf_agents_task_parts"
            )
            .one().n;
        instance.tasks.register(dropping, async () => "x", {
          attached: true,
          dropInput: true,
          onStatus: (record) => {
            // The pieces a large input is kept in, while the report runs.
            if (record.status === "completed") {
              reported.push(`${record.runId}: ${pieces()} pieces`);
            }
          }
        });
        instance.tasks.register(keeping, async () => "x", {
          attached: true,
          onStatus: () => {}
        });
        // More than a row's room: kept in pieces.
        const large = { text: "x".repeat(600_000) };
        const run = (definition: "pipeline", runId: string, input: unknown) =>
          instance.tasks.run(definition, input as never, {
            runId,
            start: "now"
          });
        await run(dropping, "small", { text: "hello" });
        await run(dropping, "large", large);
        await run(keeping, "kept", { text: "hello" });

        expect(reported).toEqual(["small: 0 pieces", "large: 2 pieces"]);
        const stored = sql
          .exec<{
            run_id: string;
            status: string;
            notified: string | null;
            input: string | null;
            input_parts: number | null;
          }>(
            "SELECT run_id, status, notified, input, input_parts FROM cf_agents_task_runs_2 ORDER BY run_id"
          )
          .toArray();
        expect(stored).toEqual([
          {
            run_id: "kept",
            status: "completed",
            notified: "completed",
            input: JSON.stringify({ text: "hello" }),
            input_parts: null
          },
          {
            run_id: "large",
            status: "completed",
            notified: "completed",
            input: null,
            input_parts: null
          },
          {
            run_id: "small",
            status: "completed",
            notified: "completed",
            input: null,
            input_parts: null
          }
        ]);
        expect(pieces()).toBe(0);
      }
    );
  });

  it("leaves a new run that took a deleted run's id while that run's report was under way: its pieces, and its own report still owed", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        const definition = "__cf_test_drop_reused" as unknown as "pipeline";
        let entered!: () => void;
        const inReport = new Promise<void>((resolve) => (entered = resolve));
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        let reports = 0;
        instance.tasks.register(definition, async () => "x", {
          dropInput: true,
          onStatus: async (record) => {
            if (record.status !== "completed" || reports++ > 0) return;
            entered();
            await gate;
          }
        });
        const row = () =>
          sql
            .exec<{
              status: string;
              notified: string | null;
              input_parts: number | null;
            }>(
              "SELECT status, notified, input_parts FROM cf_agents_task_runs_2 WHERE run_id = 'same'"
            )
            .one();
        const pieces = () =>
          sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM cf_agents_task_parts WHERE run_id = 'same'"
            )
            .one().n;
        const run = (letter: string) =>
          instance.tasks.run(
            definition,
            { text: letter.repeat(600_000) } as never,
            { runId: "same", start: "now" }
          );
        const first = run("a");
        await inReport;
        // The first run is deleted while its report runs, and a new one
        // with a large input takes its id and runs to its end: it is
        // `completed`, as the first one was. Its own report waits for the
        // one under way for that id.
        const created = instance.tasks.peek("same")?.createdAt ?? 0;
        instance.tasks.deleteRun("same");
        // A run is told from another of its id by when it was created, to
        // the millisecond (as a waiter tells them): the new one is made
        // once the clock has moved on. The time is the subject here.
        while (Date.now() <= created) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await run("b");
        const replaced = {
          status: "completed",
          notified: null,
          input_parts: 2
        };
        expect(row()).toEqual(replaced);

        // The first run's report ends. Its write is for that run only: the
        // new run, though it has the same id and the same status, keeps
        // its pieces and is still owed its own report.
        open();
        await first;
        expect(row()).toEqual(replaced);
        expect(pieces()).toBe(2);
      }
    );
  });

  it("is refused for a definition with no onStatus: the input goes with the report's write", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: TaskHarnessObject) => {
      await instance.lifecycle.start();
      expect(() =>
        instance.tasks.register(
          "__cf_test_drop_no_report" as unknown as "pipeline",
          async () => "x",
          { attached: true, dropInput: true }
        )
      ).toThrow(/dropInput needs onStatus/);
    });
  });
});
