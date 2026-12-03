import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import {
  maskIds,
  settledShape,
  shapeDifferences
} from "../../../agents/src/tests/helpers/release-storage";
import releasedThinkStorage from "../../../agents/src/tests/helpers/release-dumps/think.json";

/**
 * The upgrade leaves the storage of an object born on this version: the
 * same tables, columns, indexes and KV keys. This test starts this version
 * over the storage a think@0.24.0 root left (every table, row and KV key
 * of a dump the release wrote, with work open: a reply streaming, a request
 * and a submission queued behind it, a parked pause) and lists what differs
 * from an object born here. The object born here is a fresh one: a table
 * this version makes on first use (the stream counters) is on the list
 * until a unit gives that object the same content.
 *
 * Today the list is not empty: it is the migration's work list. A unit of
 * the migration deletes the lines it makes true; the list ends empty.
 */
describe("Think upgraded over a release's storage", () => {
  it("is made of what a Think born on this version is made of", async () => {
    const upgraded = `shape-upgraded-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = (name: string) => getAgentByName(env.ThinkActionsAgent, name);
    const seeded = await (await agent(upgraded)).seedReleasedStorageForTest();
    // The release's storage is there before the restart: every table and
    // KV key of the dump, and nothing else.
    expect(Object.keys(seeded.tables)).toEqual(
      releasedThinkStorage.master
        .filter((entry) => entry.type === "table")
        .map((entry) => entry.name)
        .sort()
    );
    expect(seeded.kvKeys).toEqual(
      Object.keys(releasedThinkStorage.kv).map(maskIds).sort()
    );
    // The isolate ends, as a deploy ends it.
    await (await agent(upgraded)).endIsolateForTest().catch(() => {});
    // Read once the work the upgrade continues has stopped making tables
    // and keys: the list is then the same on a slow machine.
    const { shape: migrated } = await settledShape(
      async () => (await agent(upgraded)).storageShapeForTest(),
      { busy: async () => (await agent(upgraded)).workIsWaitingForTest() }
    );
    const bornHere = await (
      await agent(`shape-born-here-${crypto.randomUUID()}`)
    ).storageShapeForTest();

    // The work list. A migration unit deletes the lines it makes true.
    expect(shapeDifferences(migrated, bornHere)).toEqual([
      "table cf_agent_tool_runs: only in the upgraded object",
      "table cf_agents_chat_progress: only in the upgraded object",
      "table cf_agents_context_blocks: only in the upgraded object",
      "table cf_agents_facet_runs: only in the upgraded object",
      "table cf_agents_fibers: only in the upgraded object",
      "table cf_agents_jobs: column order differs: upgraded (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, created_at, attempts, held_since), born here (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, attempts, held_since, created_at)",
      "table cf_agents_runs: only in the upgraded object",
      "table cf_agents_stream_blocks: only in the upgraded object",
      "table cf_agents_stream_counters__c_think_2dharness: only in the upgraded object",
      "table cf_agents_streams: only in the upgraded object",
      "table cf_agents_task_runs: only in the upgraded object",
      "table cf_agents_task_steps: only in the upgraded object",
      "table cf_think_action_ledger: only in the upgraded object",
      "table cf_think_action_pending_approvals: only in the upgraded object",
      "table cf_think_scheduled_tasks: only in the upgraded object",
      "table cf_think_submissions: only in the upgraded object",
      "KV key cf:chat-recent-terminals: only in the upgraded object",
      "KV key cf:chat-recovery:progress: only in the upgraded object",
      "KV key cf_agents:streams_schema_version: only in the upgraded object",
      "KV key cf_agents:tasks_carried_at: only in the upgraded object",
      "KV key cf_think_action_ledger:last_swept_at: only in the upgraded object",
      "KV key cf_think_action_pending_approvals:last_swept_at: only in the upgraded object"
    ]);
  }, 40_000);
});
