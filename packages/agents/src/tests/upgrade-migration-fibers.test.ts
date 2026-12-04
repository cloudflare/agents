import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "../index";
import { settledShape } from "./helpers/release-storage";
import releasedFibers from "./helpers/release-dumps/plain-fibers.json";

/**
 * The migration's step for fibers (M2): the fiber rows an agents@0.34 Agent
 * kept in `cf_agents_runs` and `cf_agents_fibers` become fiber runs on
 * Tasks, and the two tables go. Seeded from a dump the release wrote, with
 * at the dump: a `runFiber` body still running with a stashed snapshot, a
 * managed fiber still running, and managed fibers that completed, threw
 * and were cancelled.
 */
describe("Agent upgraded over a release's fibers", () => {
  // A reset stub stays broken: each call takes a new one.
  const agent = (name: string) => getAgentByName(env.TestRunFiberAgent, name);
  // The release's fiber tables and its index of sub-agents' fibers: their
  // rows are carried and the tables stay, EMPTY (a named leftover: no way
  // of dropping them at a start has measured clean on a deployment).
  const fiberTables = [
    "cf_agents_facet_runs",
    "cf_agents_fibers",
    "cf_agents_runs"
  ];

  /** A fiber as the test reads it (an RPC stub's own type says less). */
  type Listed = { fiberId: string; name: string; status: string };
  const managed = async (name: string) =>
    (await (await agent(name)).listManagedFibers()) as unknown as Listed[];

  /** An object started on this version over the release's storage. */
  async function upgraded(): Promise<string> {
    const name = `fibers-upgraded-${crypto.randomUUID()}`;
    const seeded = await (await agent(name)).seedReleasedStorageForTest();
    // The release's storage is there before the restart.
    expect(Object.keys(seeded.tables)).toEqual(
      releasedFibers.master
        .filter((entry) => entry.type === "table")
        .map((entry) => entry.name)
        .sort()
    );
    await (await agent(name)).endIsolateForTest().catch(() => {});
    return name;
  }

  // SAFETY: the stub's return type does not survive the RPC typing.
  const recovered = async (name: string) =>
    (await (await agent(name)).getRecoveredFibers()) as unknown as {
      name: string;
      snapshot: unknown;
    }[];

  const read = async (name: string) => {
    const stub = await agent(name);
    const byKey = async (key: string) => {
      // SAFETY: the stub's return type does not survive the RPC typing.
      const fiber = (await stub.inspectManagedFiberByKey(key)) as unknown as {
        name: string;
        status: string;
        error?: string;
        metadata?: unknown;
        snapshot?: unknown;
      } | null;
      return fiber
        ? {
            name: fiber.name,
            status: fiber.status,
            error: fiber.error ?? null,
            metadata: fiber.metadata ?? null,
            snapshot: fiber.snapshot ?? null
          }
        : null;
    };
    return {
      running: await byKey("k-running"),
      completed: await byKey("k-completed"),
      error: await byKey("k-error"),
      aborted: await byKey("k-aborted")
    };
  };

  /** What the object holds once it has come to rest. */
  async function atRest(name: string) {
    const { shape } = await settledShape(
      async () => (await agent(name)).storageShapeForTest(),
      { busy: async () => (await agent(name)).workIsWaitingForTest() }
    );
    return { shape, fibers: await read(name) };
  }

  const migrated = {
    // Still running at the dump: back as an interrupted fiber with its key,
    // its metadata and the snapshot it had stashed, for the app to recover.
    running: {
      name: "m-running",
      status: "interrupted",
      error: null,
      metadata: { a: 1 },
      snapshot: { m: 1 }
    },
    // Settled at the dump: as they ended.
    completed: {
      name: "m-completed",
      status: "completed",
      error: null,
      metadata: null,
      snapshot: null
    },
    error: {
      name: "m-error",
      status: "error",
      error: "managed failed on purpose",
      metadata: null,
      snapshot: null
    },
    aborted: {
      name: "m-aborted",
      status: "aborted",
      error: "stopped on purpose",
      metadata: null,
      snapshot: null
    }
  };

  it("turns each of the release's fibers into a fiber of this version, and tells the app once of each that was running", async () => {
    const name = await upgraded();
    const { shape, fibers } = await atRest(name);

    // The release's tables hold no row.
    for (const table of fiberTables) {
      expect(shape.tables[table]?.rows, table).toBe(0);
    }
    expect(fibers).toEqual(migrated);
    // The two bodies that were running are each recovered once, with what
    // they had stashed: the plain `runFiber` one and the managed one.
    expect(
      (await recovered(name)).map((fiber) => ({
        name: fiber.name,
        snapshot: fiber.snapshot
      }))
    ).toEqual([
      {
        name: "run-running",
        snapshot: { step: 1, note: "running at the dump" }
      },
      { name: "m-running", snapshot: { m: 1 } }
    ]);
  }, 40_000);

  it("keeps a release Task whose id a managed fiber's row also holds: the Task stands and that fiber is not carried", async () => {
    const name = `fibers-same-id-${crypto.randomUUID()}`;
    const id = await (
      await agent(name)
    ).seedReleasedTaskUnderFiberIdForTest("k-completed");
    await (await agent(name)).endIsolateForTest().catch(() => {});

    const { shape, fibers } = await atRest(name);

    // Tasks' step runs first, so the release's Task is this version's run
    // under that id before a fiber is imported.
    expect(await (await agent(name)).taskRunForTest(id)).toEqual({
      definition: "app-task",
      status: "completed",
      result: "the task"
    });
    // The fiber that shared the id is not carried (a run under an id is
    // never replaced); the others are, and the release's tables are empty.
    expect(fibers).toEqual({ ...migrated, completed: null });
    for (const table of fiberTables) {
      expect(shape.tables[table]?.rows, table).toBe(0);
    }
  });

  it("finds the release's fiber when a keyed startFiber is the first call after the upgrade: its body does not run again", async () => {
    const name = await upgraded();
    const released = releasedFibers.tables.cf_agents_fibers.rows.find(
      (row) => row.idempotency_key === "k-completed"
    );

    // The very first call the upgraded object gets: the same key the
    // release ran a fiber under, to its end.
    const found = (await (
      await agent(name)
    ).completeManaged("k-completed")) as unknown as {
      fiberId: string;
      name: string;
      status: string;
    } | null;

    // The release's fiber, as it ended: not a new one under the key (the
    // call's own fiber would be named "done").
    expect(found).toMatchObject({
      fiberId: released?.fiber_id,
      name: "m-completed",
      status: "completed"
    });
    // And the call's body did not run: the fiber had ended on the release.
    expect(await (await agent(name)).completeManagedBodyRuns()).toBe(0);
    // A key the release never ran under does run it, once.
    await (await agent(name)).completeManaged("k-new");
    expect(await (await agent(name)).completeManagedBodyRuns()).toBe(1);
  });

  it("runs once: a second start imports nothing, recovers nothing again and changes nothing", async () => {
    const name = await upgraded();
    const first = await atRest(name);

    await (await agent(name)).endIsolateForTest().catch(() => {});
    const second = await atRest(name);

    expect(second.shape).toEqual(first.shape);
    expect(second.fibers).toEqual(migrated);
    // This isolate started after the migration: it was told of no fiber.
    // (The plain `runFiber` body was recovered and is gone; the managed one
    // stays interrupted until the app resolves it.)
    expect((await recovered(name)).map((fiber) => fiber.name)).toEqual([]);
    // Each managed fiber is there once.
    expect((await managed(name)).map((fiber) => fiber.name).sort()).toEqual([
      "m-aborted",
      "m-completed",
      "m-error",
      "m-running"
    ]);
  }, 60_000);

  it("does nothing in an object born on this version, at its first start or a later one", async () => {
    const name = `fibers-born-here-${crypto.randomUUID()}`;
    // A fiber of its own, run to its end on this version.
    const own = (await (
      await agent(name)
    ).completeManaged("own-key")) as unknown as Listed | null;
    expect(own?.status).toBe("completed");
    const before = await atRest(name);
    expect(fiberTables.filter((table) => table in before.shape.tables)).toEqual(
      []
    );

    await (await agent(name)).endIsolateForTest().catch(() => {});
    const after = await atRest(name);

    // The same storage, its own fiber as it ended, and nothing of the
    // release's: no table, no fiber, no recovery.
    expect(after.shape).toEqual(before.shape);
    expect(after.fibers).toEqual({
      running: null,
      completed: null,
      error: null,
      aborted: null
    });
    const listed = await managed(name);
    expect(listed.map((fiber) => [fiber.fiberId, fiber.status])).toEqual([
      [own?.fiberId, "completed"]
    ]);
    expect(await recovered(name)).toEqual([]);
  }, 60_000);
});
