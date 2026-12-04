import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import { importTaskRun } from "agents/internal";
import { releasedActionsMigration, stableHash } from "../action-ledger";

/**
 * The one-hit migration of what think@0.24.0 stored for actions (unit M5).
 * Each test seeds 0.24.0's own tables and keys as it wrote them (the DDL is
 * copied from the released package), starts this version over them, and
 * reads the object's storage: after the migration nothing of 0.24.0's is
 * left, and what it had recorded or left open is here once.
 */

type Stub = ReturnType<typeof env.ThinkToolsTestAgent.get>;

const stubOf = (name: string): Stub =>
  env.ThinkToolsTestAgent.get(env.ThinkToolsTestAgent.idFromName(name));

/** think@0.24.0's two action tables, its sweep keys, one row in each table. */
async function seedReleasedActions(name: string): Promise<void> {
  await runInDurableObject(stubOf(name), (_instance, state) => {
    const { sql, kv } = state.storage;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_think_action_ledger (
        key TEXT PRIMARY KEY,
        action_name TEXT NOT NULL,
        request_id TEXT,
        tool_call_id TEXT,
        input_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_think_action_pending_approvals (
        execution_id TEXT PRIMARY KEY,
        action_name TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        request_id TEXT,
        input_json TEXT NOT NULL,
        descriptor_json TEXT,
        created_at INTEGER NOT NULL
      )`);
    const now = Date.now();
    sql.exec(
      `INSERT INTO cf_think_action_ledger (
         key, action_name, request_id, tool_call_id, input_hash, status,
         result_json, created_at, updated_at
       ) VALUES ('recorded', 'keyed', NULL, NULL, ?, 'settled', ?, ?, ?)`,
      stableHash({ n: 1 }),
      JSON.stringify({ valuePresent: true, value: "ran on 0.24.0" }),
      now,
      now
    );
    sql.exec(
      `INSERT INTO cf_think_action_pending_approvals (
         execution_id, action_name, tool_call_id, request_id, input_json,
         descriptor_json, created_at
       ) VALUES ('actpause_m5', 'pauseAction', 'tc-m5', NULL, ?, ?, ?)`,
      JSON.stringify({ message: "old" }),
      JSON.stringify({
        kind: "durable-pause",
        action: "pauseAction",
        summary: "Approve pause action",
        input: { message: "old" }
      }),
      now
    );
    kv.put("cf_think_action_ledger:last_swept_at", now);
    kv.put("cf_think_action_pending_approvals:last_swept_at", now);
    // What tells this version the release ran here.
    kv.put("cf_agents:schema_version", 14);
  });
}

/** End the isolate, so the next call starts the agent over its storage. */
async function restart(name: string): Promise<void> {
  await runInDurableObject(stubOf(name), (_instance, state) => {
    try {
      state.abort("the upgrade");
    } catch {
      // The abort ends this isolate; the next request starts a new one.
    }
  }).catch(() => undefined);
}

/** What of think@0.24.0's action storage the object still holds. */
async function releasedLeft(
  name: string
): Promise<{ tables: string[]; keys: string[] }> {
  return runInDurableObject(stubOf(name), (_instance, state) => ({
    tables: state.storage.sql
      .exec<{ name: string }>(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN (
           'cf_think_action_ledger', 'cf_think_action_pending_approvals'
         ) ORDER BY name`
      )
      .toArray()
      .map((row) => row.name),
    keys: [
      "cf_think_action_ledger:last_swept_at",
      "cf_think_action_pending_approvals:last_swept_at"
    ].filter((key) => state.storage.kv.get(key) !== undefined)
  }));
}

describe("the migration of think@0.24.0's action storage", () => {
  it("leaves none of 0.24.0's action tables or keys, and keeps what they held", async () => {
    const name = `m5-end-state-${crypto.randomUUID()}`;
    await seedReleasedActions(name);
    await restart(name);

    const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
    await agent.useDurablePauseActionForTest();
    // The keyed action 0.24.0 recorded replays; its approval waits, once.
    expect(await agent.runKeyedEffectForTest("recorded", { n: 1 })).toBe(
      "replayed"
    );
    expect(
      (
        JSON.parse(await agent.pendingApprovalsForTest()) as Array<{
          executionId: string;
        }>
      ).map((entry) => entry.executionId)
    ).toEqual(["actpause_m5"]);

    // The same storage as an object born on this version: nothing of
    // 0.24.0's beside it.
    expect(await releasedLeft(name)).toEqual({ tables: [], keys: [] });
  });

  it("carries nothing a second time at the next start", async () => {
    const name = `m5-second-start-${crypto.randomUUID()}`;
    await seedReleasedActions(name);
    await restart(name);
    const first = await getAgentByName(env.ThinkToolsTestAgent, name);
    await first.useDurablePauseActionForTest();
    await first.approveExecutionForTest("actpause_m5");
    // The approved action ran, once.
    expect(await first.getDurablePauseExecCount()).toBe(1);
    await restart(name);

    const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
    await agent.useDurablePauseActionForTest();
    // The approval was decided: it is not parked again, and its action
    // does not run again.
    expect(JSON.parse(await agent.pendingApprovalsForTest())).toEqual([]);
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await releasedLeft(name)).toEqual({ tables: [], keys: [] });
  });

  it("leaves 0.24.0's storage whole when the migration is cut off after its step", async () => {
    const name = `m5-cut-${crypto.randomUUID()}`;
    await seedReleasedActions(name);

    // The step, then a later step of the same transaction fails.
    await runInDurableObject(stubOf(name), (_instance, state) => {
      try {
        state.storage.transactionSync(() => {
          releasedActionsMigration(importTaskRun)({
            sql: state.storage.sql,
            kv: state.storage.kv
          });
          throw new Error("a later step failed");
        });
      } catch {
        // Rolled back: what the step moved and dropped is as it was.
      }
    });

    expect(await releasedLeft(name)).toEqual({
      tables: ["cf_think_action_ledger", "cf_think_action_pending_approvals"],
      keys: [
        "cf_think_action_ledger:last_swept_at",
        "cf_think_action_pending_approvals:last_swept_at"
      ]
    });
    // The next start moves it all, once.
    await restart(name);
    const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
    await agent.useDurablePauseActionForTest();
    expect(await agent.runKeyedEffectForTest("recorded", { n: 1 })).toBe(
      "replayed"
    );
    expect(
      (
        JSON.parse(await agent.pendingApprovalsForTest()) as Array<{
          executionId: string;
        }>
      ).map((entry) => entry.executionId)
    ).toEqual(["actpause_m5"]);
    expect(await releasedLeft(name)).toEqual({ tables: [], keys: [] });
  });

  it("keeps a recorded action that cannot become a run in 0.24.0's table, with the release's key, and moves the rest once", async () => {
    const name = `m5-uncarriable-${crypto.randomUUID()}`;
    await seedReleasedActions(name);
    // A recorded value larger than a run's result may be.
    await runInDurableObject(stubOf(name), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO cf_think_action_ledger (
           key, action_name, request_id, tool_call_id, input_hash, status,
           result_json, created_at, updated_at
         ) VALUES ('too-large', 'keyed', NULL, NULL, 'h', 'settled', ?, 1, 1)`,
        JSON.stringify({ valuePresent: true, value: "x".repeat(1_200_000) })
      );
    });
    const left = () =>
      runInDurableObject(stubOf(name), (_instance, state) => ({
        ledgerKeys: state.storage.sql
          .exec<{ key: string }>("SELECT key FROM cf_think_action_ledger")
          .toArray()
          .map((row) => row.key),
        releaseKey:
          state.storage.kv.get("cf_agents:schema_version") !== undefined
      }));
    const pending = async () =>
      (
        JSON.parse(
          await (
            await getAgentByName(env.ThinkToolsTestAgent, name)
          ).pendingApprovalsForTest()
        ) as Array<{ executionId: string }>
      ).map((entry) => entry.executionId);

    for (const start of ["first", "second"]) {
      await restart(name);
      const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
      await agent.useDurablePauseActionForTest();
      // The rows that became runs are here once, at either start.
      expect(
        await agent.runKeyedEffectForTest("recorded", { n: 1 }),
        start
      ).toBe("replayed");
      expect(await pending(), start).toEqual(["actpause_m5"]);
      // The row that could not is 0.24.0's only copy: its table and the
      // release's key stay, so the next start tries it again.
      expect(await left(), start).toEqual({
        ledgerKeys: ["too-large"],
        releaseKey: true
      });
    }
  });
});
