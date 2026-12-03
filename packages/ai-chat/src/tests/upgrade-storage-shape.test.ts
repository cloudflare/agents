import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import {
  maskIds,
  shapeDifferences
} from "../../../agents/src/tests/helpers/release-storage";
import releasedChatStorage from "../../../agents/src/tests/helpers/release-dumps/chat.json";

/**
 * The upgrade leaves the storage of an object born on this version: the
 * same tables, columns, indexes and KV keys. This test starts this version
 * over the storage an ai-chat@0.12.3 root left (the release's own DDL and
 * KV keys, from a dump the release wrote) and lists what differs from an
 * object born here.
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
    const migrated = await (await agent(upgraded)).storageShapeForTest();
    const bornHere = await (
      await agent(`shape-born-here-${crypto.randomUUID()}`)
    ).storageShapeForTest();

    // The work list. A migration unit deletes the lines it makes true.
    expect(shapeDifferences(migrated, bornHere)).toEqual([
      "table cf_agent_tool_runs: only in the upgraded object",
      "table cf_agents_chat_progress: only in the upgraded object",
      "table cf_agents_facet_runs: only in the upgraded object",
      "table cf_agents_fibers: only in the upgraded object",
      "table cf_agents_jobs: column order differs: upgraded (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, created_at, attempts, held_since), born here (id, capability, fn, time, payload, retry_options, singleflight, hung_timeout_seconds, exclusive, recovery_loop, running, execution_started_at, attempts, held_since, created_at)",
      "table cf_agents_runs: only in the upgraded object",
      "table cf_agents_task_runs: only in the upgraded object",
      "table cf_agents_task_steps: only in the upgraded object",
      "table cf_ai_chat_agent_tool_milestones: only in the upgraded object",
      "table cf_ai_chat_agent_tool_runs: only in the upgraded object",
      "table cf_ai_chat_request_context: only in the upgraded object",
      "KV key cf:chat-recovery:progress: only in the upgraded object",
      "KV key cf_agents:tasks_carried_at: only in the upgraded object"
    ]);
  });
});
