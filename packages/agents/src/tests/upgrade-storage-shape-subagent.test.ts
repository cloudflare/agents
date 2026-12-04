import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "../index";
import {
  settledShape,
  shapeDifferences,
  type StorageShape,
  RELEASE_FIBER_TABLES
} from "./helpers/release-storage";
import releasedSubAgentStorage from "./helpers/release-dumps/plain-subagent.json";

/**
 * A SUB-AGENT started on this version over the storage the previous
 * release left, read once it has come to rest, against a sub-agent born on
 * this version. Its target differs from a root's by the one allowance: the
 * release's tables it may keep, EMPTY (`mayStayEmpty`). Anything else it
 * differs by is on the work list.
 *
 * These run in the local test pool. They say what the storage is made of;
 * they cannot show what a deployment does to a sub-agent's storage at its
 * first start after the upgrade: each migration unit measures its own
 * sub-agent path there.
 */
describe("a sub-agent upgraded over a release's storage", () => {
  // A reset stub stays broken: each call takes a new one.
  const parent = (name: string) => getAgentByName(env.TestSubAgentParent, name);

  /**
   * The release's tables an upgraded Agent sub-agent may still hold, while
   * they are empty. Only a root drops them.
   */
  const mayStayEmpty = [
    // The M2 exception, as at a root.
    ...RELEASE_FIBER_TABLES,
    // These three a root drops; a sub-agent empties them and they stay.
    "cf_agent_tool_runs",
    "cf_agents_task_runs",
    "cf_agents_task_steps"
  ];

  const shapeOf = async (name: string, child: string) =>
    (await (
      await parent(name)
    ).subAgentStorageShape(child)) as unknown as StorageShape;

  it("is made of what a sub-agent born on this version is made of, and the release's tables it keeps are empty", async () => {
    const name = `shape-parent-${crypto.randomUUID()}`;
    const seeded = (await (
      await parent(name)
    ).subAgentSeedReleasedStorage("upgraded")) as unknown as StorageShape;
    // The release's storage is there before the restart: every table of
    // the dump, with the fibers it held.
    expect(Object.keys(seeded.tables)).toEqual(
      releasedSubAgentStorage.master
        .filter((entry) => entry.type === "table")
        .map((entry) => entry.name)
        .sort()
    );
    expect(seeded.tables.cf_agents_runs.rows).toBe(3);
    expect(seeded.tables.cf_agents_fibers.rows).toBe(4);
    // The isolate ends, as a deploy ends it.
    await (await parent(name)).subAgentEndIsolate("upgraded").catch(() => {});

    // Read once the work the upgrade continues has come to rest.
    const { shape: migrated } = await settledShape(
      () => shapeOf(name, "upgraded"),
      {
        busy: async () =>
          (await (
            await parent(name)
          ).subAgentWorkIsWaiting("upgraded")) as unknown as boolean
      }
    );
    const bornHere = await shapeOf(
      `shape-parent-born-${crypto.randomUUID()}`,
      "born-here"
    );

    // A sub-agent keeps the release's fiber tables and the index of its
    // sub-agents' fibers, emptied: nothing drops them (a root keeps them
    // empty too).
    for (const table of [
      "cf_agents_facet_runs",
      "cf_agents_fibers",
      "cf_agents_runs"
    ]) {
      expect(migrated.tables[table]?.rows, table).toBe(0);
    }

    // The work list. A migration unit deletes the lines it makes true. The
    // tables in `mayStayEmpty` are not on it while they hold no row.
    expect(shapeDifferences(migrated, bornHere, { mayStayEmpty })).toEqual([
      "table cf_agents_jobs: column order differs: upgraded (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, created_at, attempts, held_since), born here (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, attempts, held_since, created_at)"
    ]);
  }, 60_000);

  it("keeps every Task run the release left in a sub-agent, in one runs table under this version's words", async () => {
    const name = `shape-tasks-${crypto.randomUUID()}`;
    await (await parent(name)).subAgentSeedReleasedStorage("upgraded");
    await (await parent(name)).subAgentSeedReleasedTaskRuns("upgraded");
    // As the release left them: its column, its words.
    const before = (await (
      await parent(name)
    ).subAgentTaskRuns("upgraded")) as unknown as {
      columns: string[];
      runs: Record<string, string>;
      tables: string[];
    };
    expect(before.columns).toContain("state");
    expect(before.runs).toEqual({
      done: "completed",
      bad: "failed",
      stopped: "cancelled",
      later: "waiting"
    });
    await (await parent(name)).subAgentEndIsolate("upgraded").catch(() => {});

    const after = (await (
      await parent(name)
    ).subAgentTaskRuns("upgraded")) as unknown as typeof before;
    // One runs table, in this version's columns, every run kept.
    expect(after.tables).toEqual(["cf_agents_task_runs"]);
    expect(after.columns).not.toContain("state");
    expect(after.columns).toEqual(
      expect.arrayContaining(["status", "lane", "seq", "checkpoint"])
    );
    expect(after.runs).toEqual({
      done: "completed",
      bad: "error",
      stopped: "aborted",
      later: "pending"
    });
  }, 60_000);

  it("a sub-agent's sub-agent that holds the release's rows: the same", async () => {
    const name = `shape-nested-${crypto.randomUUID()}`;
    const nested = async () => parent(name);
    const seeded = (await (
      await nested()
    ).nestedSeedReleasedStorage(
      "outer",
      "upgraded"
    )) as unknown as StorageShape;
    // The release's rows are in the nested sub-agent before the restart.
    expect(seeded.tables.cf_agents_runs.rows).toBe(3);
    expect(seeded.tables.cf_agents_fibers.rows).toBe(4);
    await (
      await nested()
    )
      .nestedEndIsolate("outer", "upgraded")
      .catch(() => {});

    const { shape: migrated } = await settledShape(
      async () =>
        (await (
          await nested()
        ).nestedStorageShape("outer", "upgraded")) as unknown as StorageShape,
      {
        busy: async () =>
          (await (
            await nested()
          ).nestedWorkIsWaiting("outer", "upgraded")) as unknown as boolean
      }
    );
    const bornHere = (await (
      await parent(`shape-nested-born-${crypto.randomUUID()}`)
    ).nestedStorageShape("outer", "born-here")) as unknown as StorageShape;

    expect(shapeDifferences(migrated, bornHere, { mayStayEmpty })).toEqual([
      "table cf_agents_jobs: column order differs: upgraded (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, created_at, attempts, held_since), born here (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, attempts, held_since, created_at)"
    ]);
  }, 60_000);
});
