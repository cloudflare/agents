import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import {
  maskIds,
  settledShape,
  shapeDifferences
} from "../../../agents/src/tests/helpers/release-storage";
import releasedChatStorage from "../../../agents/src/tests/helpers/release-dumps/chat.json";

/**
 * The upgrade leaves the storage of an object born on this version: the
 * same tables, columns, indexes and KV keys. This test starts this version
 * over the storage an ai-chat@0.12.3 root left (every table, row and KV
 * key of a dump the release wrote, with work open: a reply streaming and a
 * request queued behind it) and lists what differs from an object born
 * here. The object born here is a fresh one: what this version makes on
 * first use (the stream counters, a turn's snapshot key) is on the list
 * until a unit gives that object the same content.
 *
 * Today the list is not empty: it is the migration's work list. A unit of
 * the migration deletes the lines it makes true; the list ends empty.
 */
describe("AIChatAgent upgraded over a release's storage", () => {
  it("is made of what an AIChatAgent born on this version is made of", async () => {
    const upgraded = `shape-upgraded-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = (name: string) => getAgentByName(env.ResponseAgent, name);
    const seeded = await (await agent(upgraded)).seedReleasedStorageForTest();
    // The release's storage is there before the restart: every table and
    // KV key of the dump, and nothing else.
    expect(Object.keys(seeded.tables)).toEqual(
      releasedChatStorage.master
        .filter((entry) => entry.type === "table")
        .map((entry) => entry.name)
        .sort()
    );
    expect(seeded.kvKeys).toEqual(
      Object.keys(releasedChatStorage.kv).map(maskIds).sort()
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
    // A NAMED EXCEPTION, not work left: the release's three fiber tables
    // (cf_agents_facet_runs, cf_agents_fibers, cf_agents_runs) stay, EMPTY,
    // at a root and in a sub-agent. No way of dropping them at a start has
    // measured clean on a deployment; a later release drops them
    // (M2-DROP-LATER).
    expect(shapeDifferences(migrated, bornHere)).toEqual([
      "table cf_agents_chat_progress: only in the upgraded object",
      "table cf_agents_facet_runs: only in the upgraded object",
      "table cf_agents_fibers: only in the upgraded object",
      "table cf_agents_jobs: column order differs: upgraded (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, created_at, attempts, held_since), born here (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, attempts, held_since, created_at)",
      "table cf_agents_runs: only in the upgraded object",
      "table cf_agents_stream_counters: only in the upgraded object",
      "table cf_ai_chat_agent_tool_milestones: only in the upgraded object",
      "table cf_ai_chat_agent_tool_runs: only in the upgraded object",
      "table cf_ai_chat_request_context: only in the upgraded object",
      "KV key cf:chat-recent-terminals: only in the upgraded object",
      "KV key cf:chat-recovery:progress: only in the upgraded object"
    ]);
  }, 40_000);
});
