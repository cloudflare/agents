import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

/**
 * Rollback tests for what think@0.24.0 stored for actions. After an upgrade
 * the object can be rolled back to 0.24.0, which reads its own tables again.
 * So this version leaves `cf_think_action_pending_approvals` in place, and an
 * approval it carried from there and then decided is decided in 0.24.0's
 * row too (the ledger's half is in upgrade-action-ledger.test.ts). Each test reads the tables with
 * 0.24.0's own statements: what it reads is what it would offer or run.
 */

type Stub = ReturnType<typeof env.ThinkToolsTestAgent.get>;

const stubOf = (name: string): Stub =>
  env.ThinkToolsTestAgent.get(env.ThinkToolsTestAgent.idFromName(name));

/** 0.24.0's list of parked approvals (`pendingApprovals()`'s query). */
async function releasedApprovals(name: string): Promise<string[] | null> {
  return runInDurableObject(stubOf(name), (_instance, state) => {
    try {
      return state.storage.sql
        .exec<{ execution_id: string }>(
          `SELECT execution_id, action_name, tool_call_id, request_id,
                  input_json, descriptor_json, created_at
           FROM cf_think_action_pending_approvals ORDER BY created_at ASC`
        )
        .toArray()
        .map((row) => row.execution_id);
    } catch {
      // No such table: 0.24.0 would create it empty, and lose the row.
      return null;
    }
  });
}

/** 0.24.0 decides an approval: its own statement. */
async function releasedDecides(name: string, id: string): Promise<void> {
  await runInDurableObject(stubOf(name), (_instance, state) => {
    state.storage.sql.exec(
      "DELETE FROM cf_think_action_pending_approvals WHERE execution_id = ?",
      id
    );
  });
}

async function carriedApproval(name: string, id: string) {
  const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
  await agent.useDurablePauseActionForTest();
  await agent.insertLegacyActionPendingRowForTest({
    executionId: id,
    message: "old"
  });
  await agent.migrateLegacyPauseRecordsForTest();
  return agent;
}

const pendingIds = async (agent: {
  pendingApprovalsForTest(): Promise<string>;
}): Promise<string[]> =>
  (
    JSON.parse(await agent.pendingApprovalsForTest()) as Array<{
      executionId: string;
    }>
  ).map((entry) => entry.executionId);

describe("a parked approval think@0.24.0 left, and a rollback", () => {
  it("is still in 0.24.0's table while it waits here", async () => {
    const name = `rb-pause-waits-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_waits");

    expect(await pendingIds(agent)).toEqual(["actpause_waits"]);
    // Rolled back now, 0.24.0 still offers the approval it parked.
    expect(await releasedApprovals(name)).toEqual(["actpause_waits"]);
  });

  it("is gone from 0.24.0's table once it is approved here, so 0.24.0 does not offer it again", async () => {
    const name = `rb-pause-approved-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_approved");
    expect(await releasedApprovals(name)).toEqual(["actpause_approved"]);

    await expect(
      agent.approveExecutionForTest("actpause_approved")
    ).resolves.toBe("paused-exec: old");

    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(await releasedApprovals(name)).toEqual([]);
  });

  it("is gone from 0.24.0's table once it is rejected here", async () => {
    const name = `rb-pause-rejected-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_rejected");

    await agent.rejectExecutionForTest("actpause_rejected", "no");

    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await releasedApprovals(name)).toEqual([]);
  });

  it("is not parked a second time when the carry runs again", async () => {
    const name = `rb-pause-twice-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_twice");

    await agent.migrateLegacyPauseRecordsForTest();

    expect(await pendingIds(agent)).toEqual(["actpause_twice"]);
    expect(await releasedApprovals(name)).toEqual(["actpause_twice"]);
  });

  it("is not offered or run here after 0.24.0 decided it during a rollback", async () => {
    const name = `rb-pause-decided-there-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_there");
    // The rollback: 0.24.0 takes the approval and runs the action itself.
    await releasedDecides(name, "actpause_there");

    // Rolled forward: the carry runs again.
    await agent.migrateLegacyPauseRecordsForTest();

    expect(await pendingIds(agent)).toEqual([]);
    await expect(
      agent.approveExecutionForTest("actpause_there")
    ).resolves.toMatchObject({ status: "error" });
    expect(await agent.getDurablePauseExecCount()).toBe(0);
  });

  it("leaves an approval parked by this version alone when the carry runs again", async () => {
    const name = `rb-pause-own-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_carried");
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const own = (await pendingIds(agent)).filter(
      (id) => id !== "actpause_carried"
    );
    expect(own).toHaveLength(1);

    await agent.migrateLegacyPauseRecordsForTest();

    // Its own approval has no row in 0.24.0's table; that says nothing.
    expect((await pendingIds(agent)).sort()).toEqual(
      [...own, "actpause_carried"].sort()
    );
  });
});
