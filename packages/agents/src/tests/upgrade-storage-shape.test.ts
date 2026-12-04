import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "../index";
import {
  maskIds,
  settledShape,
  shapeDifferences,
  RELEASE_FIBER_TABLES
} from "./helpers/release-storage";
import releasedParentStorage from "./helpers/release-dumps/hub-fthink.json";

/**
 * The upgrade leaves the storage of an object born on this version: the
 * same tables, columns, indexes and KV keys. This test starts this version
 * over the storage an agents@0.34 Agent left that was the parent of a
 * sub-agent (every table, row and KV key of a dump the release
 * wrote) and lists what differs from an object born here.
 *
 * The object born here is compared after the same activity (it makes a
 * sub-agent), and the list is empty: the migration leaves nothing but
 * the release's three fiber tables, which stay, empty. Two lines that are
 * this test's own are pinned apart from the list.
 */
describe("Agent upgraded over a release's storage", () => {
  it("is made of what an Agent born on this version is made of", async () => {
    const upgraded = `shape-upgraded-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = (name: string) => getAgentByName(env.TestChildAgent, name);
    const seeded = await (await agent(upgraded)).seedReleasedStorageForTest();
    // The release's storage is there before the restart: every table and
    // KV key of the dump, and nothing else.
    expect(Object.keys(seeded.tables)).toEqual(
      releasedParentStorage.master
        .filter((entry) => entry.type === "table")
        .map((entry) => entry.name)
        .sort()
    );
    expect(seeded.kvKeys).toEqual(
      Object.keys(releasedParentStorage.kv).map(maskIds).sort()
    );
    // The isolate ends, as a deploy ends it.
    await (await agent(upgraded)).endIsolateForTest().catch(() => {});
    // Read once the work the upgrade continues has stopped making tables
    // and keys: the list is then the same on a slow machine.
    const { shape: migrated } = await settledShape(
      async () => (await agent(upgraded)).storageShapeForTest(),
      { busy: async () => (await agent(upgraded)).workIsWaitingForTest() }
    );
    // Born here, after what the dump's object did: it made a sub-agent.
    const born = `shape-born-here-${crypto.randomUUID()}`;
    await (await agent(born)).makeSubAgentForTest();
    const bornHere = await (await agent(born)).storageShapeForTest();

    // Nothing differs: the migration leaves what an object born here has,
    // but for the release's three fiber tables.
    // The M2 exception is that they STAY: removing them at this start is
    // what reset a sub-agent's tree. A change that drops them fails here.
    expect(Object.keys(migrated.tables)).toEqual(
      expect.arrayContaining([...RELEASE_FIBER_TABLES])
    );
    const differences = shapeDifferences(migrated, bornHere, {
      // The M2 exception: they stay, and must be empty.
      mayStayEmpty: RELEASE_FIBER_TABLES
    });
    // Two lines are this test's own, not the migration's: the dump's hub
    // holds work for its child, a class this test's worker does not have,
    // so the hub keeps counting drives nobody answers and keeps an alarm
    // for them. They are pinned, so nothing else hides behind them.
    const ownToThisTest = (line: string) =>
      line.startsWith("KV key cf_agents:facet_drives:") ||
      line === "alarm: set in the upgraded object, none born here";
    expect(differences.filter(ownToThisTest)).toEqual([
      "KV key cf_agents:facet_drives:ProbeHub:h-gf-fthink/ProbeThink:gf-fthink: only in the upgraded object",
      "alarm: set in the upgraded object, none born here"
    ]);
    // What the migration leaves beside what an object born here has.
    expect(differences.filter((line) => !ownToThisTest(line))).toEqual([]);
  }, 40_000);

  // Large: the release's jobs table is the one this version uses. What
  // this shows is the result: every row there, untouched in what it
  // says, in a table of this version's columns. (That nothing copies the
  // table is the code's: two ADD COLUMNs.)
  it("keeps 10,000 jobs the release held, in a jobs table of this version's shape", async () => {
    const upgraded = `shape-jobs-${crypto.randomUUID()}`;
    const agent = (name: string) => getAgentByName(env.TestChildAgent, name);
    await (await agent(upgraded)).seedManyReleasedJobsForTest(10_000);
    await (await agent(upgraded)).endIsolateForTest().catch(() => {});
    const { shape: migrated } = await settledShape(
      async () => (await agent(upgraded)).storageShapeForTest(),
      { busy: async () => (await agent(upgraded)).workIsWaitingForTest() }
    );
    const bornHere = await (
      await agent(`shape-jobs-born-here-${crypto.randomUUID()}`)
    ).storageShapeForTest();
    expect(migrated.tables.cf_agents_jobs?.columns).toEqual(
      bornHere.tables.cf_agents_jobs?.columns
    );
    expect(await (await agent(upgraded)).releasedJobsForTest()).toEqual({
      count: 10_000,
      neverAttempted: 10_000,
      unchanged: 10_000,
      first: {
        fn: "parentMethod",
        payload: JSON.stringify({ payload: { at: 0 }, type: "scheduled" })
      }
    });
  }, 60_000);
});
