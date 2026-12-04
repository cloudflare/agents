import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

/**
 * Upgrade tests for the approvals think@0.24.0 parked. The one migration
 * moves each into a decision that waits here under its id, and drops
 * 0.24.0's table in the same transaction, so nothing is parked twice.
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
      // No such table: the migration dropped it.
      return null;
    }
  });
}

/** End the isolate as an upgrade does, and start this version again. */
async function upgrade(name: string) {
  const before = await getAgentByName(env.ThinkToolsTestAgent, name);
  await before.markReleaseRanForTest();
  await runInDurableObject(stubOf(name), (_instance, state) => {
    try {
      state.abort("the upgrade");
    } catch {
      // The abort ends this isolate; the next request starts a new one.
    }
  }).catch(() => undefined);
  const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
  await agent.useDurablePauseActionForTest();
  return agent;
}

async function carriedApproval(name: string, id: string) {
  const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
  await agent.insertLegacyActionPendingRowForTest({
    executionId: id,
    message: "old"
  });
  return upgrade(name);
}

const pendingIds = async (agent: {
  pendingApprovalsForTest(): Promise<string>;
}): Promise<string[]> =>
  (
    JSON.parse(await agent.pendingApprovalsForTest()) as Array<{
      executionId: string;
    }>
  ).map((entry) => entry.executionId);

describe("a parked approval think@0.24.0 left, after the upgrade", () => {
  it("waits here, and 0.24.0's table is gone", async () => {
    const name = `up-pause-waits-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_waits");

    expect(await pendingIds(agent)).toEqual(["actpause_waits"]);
    expect(await releasedApprovals(name)).toBeNull();
  });

  it("is waiting when the app's own onStart runs", async () => {
    const name = `up-pause-onstart-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_onstart");

    expect(await agent.pendingAtStartForTest()).toEqual(["actpause_onstart"]);
  });

  it("runs its action once when it is approved here", async () => {
    const name = `up-pause-approved-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_approved");

    await expect(
      agent.approveExecutionForTest("actpause_approved")
    ).resolves.toBe("paused-exec: old");

    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(await pendingIds(agent)).toEqual([]);
  });

  it("runs nothing when it is rejected here", async () => {
    const name = `up-pause-rejected-${crypto.randomUUID()}`;
    const agent = await carriedApproval(name, "actpause_rejected");

    await agent.rejectExecutionForTest("actpause_rejected", "no");

    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await pendingIds(agent)).toEqual([]);
  });

  it("is not parked a second time when the upgrade's start repeats", async () => {
    const name = `up-pause-twice-${crypto.randomUUID()}`;
    await carriedApproval(name, "actpause_twice");

    const agent = await upgrade(name);

    expect(await pendingIds(agent)).toEqual(["actpause_twice"]);
  });

  it("is not parked again once decided, when the upgrade's start repeats", async () => {
    const name = `up-pause-decided-${crypto.randomUUID()}`;
    const first = await carriedApproval(name, "actpause_decided");
    await first.rejectExecutionForTest("actpause_decided", "no");

    const agent = await upgrade(name);

    expect(await pendingIds(agent)).toEqual([]);
  });

  it("leaves an approval parked by this version alone when the upgrade's start repeats", async () => {
    const name = `up-pause-own-${crypto.randomUUID()}`;
    const first = await carriedApproval(name, "actpause_carried");
    expect((await first.testChat("call pauseAction")).done).toBe(true);
    const own = (await pendingIds(first)).filter(
      (id) => id !== "actpause_carried"
    );
    expect(own).toHaveLength(1);

    const agent = await upgrade(name);

    expect((await pendingIds(agent)).sort()).toEqual(
      [...own, "actpause_carried"].sort()
    );
  });
});
