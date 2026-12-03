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
        "UPDATE cf_agents_task_runs SET seq = ?, metadata = ? WHERE run_id = ?",
        place,
        metadata(place),
        `run-${place}`
      );
    }
    const left = () =>
      sql
        .exec<{ run_id: string; input: string | null }>(
          "SELECT run_id, input FROM cf_agents_task_runs WHERE lane = ? ORDER BY seq",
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
        // Only the run that was trimmed lost its input.
        expect(after.filter((run) => run.input === null)).toEqual([
          { run_id: "run-40", input: null }
        ]);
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
            "UPDATE cf_agents_task_runs SET seq = ? WHERE run_id = ?",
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
