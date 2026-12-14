import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

/**
 * Upgrade tests for what think@0.24.0 stored for actions in a SUB-AGENT:
 * a parked approval and a recorded keyed action, seeded in the sub-agent's
 * own storage with the release's key. They read behaviour only (what is
 * offered, what runs, what replays), not which tables are left, so they
 * hold however a sub-agent's rows are carried.
 */

/** End the root's isolate: its sub-agents start again at their next call. */
async function restart(name: string): Promise<void> {
  const stub = env.ThinkToolsTestAgent.get(
    env.ThinkToolsTestAgent.idFromName(name)
  );
  await runInDurableObject(stub, (_instance, state) => {
    try {
      state.abort("the upgrade");
    } catch {
      // The abort ends this isolate; the next request starts a new one.
    }
  }).catch(() => undefined);
}

/** End the tree's isolate, and show another instance of `child` answers. */
async function restartedChild(name: string, child: string) {
  const before = await (
    await getAgentByName(env.ThinkToolsTestAgent, name)
  ).childInstanceIdForTest(child);
  await restart(name);
  const parent = await getAgentByName(env.ThinkToolsTestAgent, name);
  expect(await parent.childInstanceIdForTest(child)).not.toBe(before);
  return parent;
}

async function upgradedParent(name: string, child: string) {
  const before = await getAgentByName(env.ThinkToolsTestAgent, name);
  await before.seedChildReleasedActionsForTest(child);
  return restartedChild(name, child);
}

describe("what think@0.24.0 stored for actions in a sub-agent, after the upgrade", () => {
  it("offers the parked approval once and replays the recorded action", async () => {
    const name = `up-sub-actions-${crypto.randomUUID()}`;
    const parent = await upgradedParent(name, "child");

    expect(await parent.childReleasedActionsForTest("child")).toEqual({
      pending: ["actpause_child"],
      keyed: "replayed",
      ran: 0
    });
  });

  it("runs the approved action once, and parks nothing again at the next start", async () => {
    const name = `up-sub-approved-${crypto.randomUUID()}`;
    const parent = await upgradedParent(name, "child");

    await expect(
      parent.approveInChildForTest("child", "actpause_child")
    ).resolves.toBe("paused-exec: old");
    expect(await parent.childReleasedActionsForTest("child")).toEqual({
      pending: [],
      keyed: "replayed",
      ran: 1
    });

    // A second start of the tree: nothing is parked or run again.
    const again = await restartedChild(name, "child");
    expect(await again.childReleasedActionsForTest("child")).toEqual({
      pending: [],
      keyed: "replayed",
      ran: 0
    });
  });

  it("keeps the approval waiting, once, across a second start", async () => {
    const name = `up-sub-waits-${crypto.randomUUID()}`;
    const parent = await upgradedParent(name, "child");
    // The sub-agent's first start after the upgrade: the approval waits.
    expect((await parent.childReleasedActionsForTest("child")).pending).toEqual(
      ["actpause_child"]
    );

    // Its second start: still once.
    const again = await restartedChild(name, "child");
    expect((await again.childReleasedActionsForTest("child")).pending).toEqual([
      "actpause_child"
    ]);
  });

  it("offers and runs once the approval a release dump holds, in a sub-agent started over that dump", async () => {
    // The sub-agent's whole storage is what a think@0.24.0 object left:
    // its Tasks, Sessions and action tables, with one approval parked.
    const APPROVAL = "actpause_258932f0-b440-4a33-9ff6-38ada032b4c4";
    const name = `up-sub-dump-${crypto.randomUUID()}`;
    const before = await getAgentByName(env.ThinkToolsTestAgent, name);
    await before.seedChildFromReleaseDumpForTest("child");
    const parent = await restartedChild(name, "child");

    expect((await parent.childReleasedActionsForTest("child")).pending).toEqual(
      [APPROVAL]
    );
    await expect(parent.approveInChildForTest("child", APPROVAL)).resolves.toBe(
      "paused-exec: hi"
    );
    const after = await parent.childReleasedActionsForTest("child");
    expect(after.pending).toEqual([]);
    expect(after.ran).toBe(1);

    // Its second start: nothing is offered or run again.
    const again = await restartedChild(name, "child");
    const second = await again.childReleasedActionsForTest("child");
    expect(second.pending).toEqual([]);
    expect(second.ran).toBe(0);
  });
});
