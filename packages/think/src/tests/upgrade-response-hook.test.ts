import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "agents";

/**
 * Upgrade test for a released row (H11): the owed response hook think@0.24.0
 * kept in storage. Written as the release left it, then started for real.
 */
describe("Think upgraded over the response hook a release owed", () => {
  it("fires it once after a real restart, and drops the key", async () => {
    const name = `owed-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkUpgradeResponseHookAgent, name);
    await (await agent()).leaveReleasedOwedHookForTest();
    await (await agent()).resetIsolateForTest().catch(() => {});

    await vi.waitFor(
      async () => {
        expect(await (await agent()).responsesForTest()).toEqual([
          { requestId: "r-owed", messageId: "a-owed", status: "completed" }
        ]);
      },
      { timeout: 5_000, interval: 50 }
    );
    expect(await (await agent()).owedHookLeftForTest()).toBe(false);
    // Its result carries the reply's attachments: none after a restart.
    expect(await (await agent()).attachmentCountsForTest()).toEqual([0]);

    // Another restart fires only what is owed then. A second owed hook is
    // the barrier: once it has fired, the start's replay has run.
    await (await agent()).leaveReleasedOwedHookForTest("later");
    await (await agent()).resetIsolateForTest().catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).responsesForTest()).toHaveLength(2);
      },
      { timeout: 5_000, interval: 50 }
    );
    expect(await (await agent()).responsesForTest()).toEqual([
      { requestId: "r-owed", messageId: "a-owed", status: "completed" },
      { requestId: "r-later", messageId: "a-later", status: "completed" }
    ]);
  });

  it("leaves the hook of a turn still running under that request to the turn's own end: it fires once", async () => {
    const name = `owed-running-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkUpgradeResponseHookAgent, name);
    const requestId = await (await agent()).startHeldTurnForTest();
    await (await agent()).leaveReleasedOwedHookForRequestForTest(requestId);
    await (await agent()).resetIsolateForTest().catch(() => {});

    // The turn is recovered and ends; its end fires the hook.
    await vi.waitFor(
      async () => {
        const responses = await (await agent()).responsesForTest();
        expect(responses.map((response) => response.requestId)).toContain(
          requestId
        );
      },
      { timeout: 15_000, interval: 50 }
    );
    expect(await (await agent()).stableWithinForTest(5_000)).toBe(true);
    const responses = await (await agent()).responsesForTest();
    expect(
      responses.filter((response) => response.requestId === requestId)
    ).toHaveLength(1);
    // The key went with that start: a later start does not run the hook
    // again for a turn that has ended since.
    expect(await (await agent()).owedHookKeysForTest()).toBe(0);
    await (await agent()).resetIsolateForTest().catch(() => {});
    expect(await (await agent()).stableWithinForTest(5_000)).toBe(true);
    expect(
      (await (await agent()).responsesForTest()).filter(
        (response) => response.requestId === requestId
      )
    ).toHaveLength(1);
  }, 30_000);

  it("fires it after the app's onStart, so the hook finds what onStart set up", async () => {
    const name = `owed-order-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkUpgradeResponseHookAgent, name);
    await (await agent()).leaveReleasedOwedHookForTest();
    await (await agent()).resetIsolateForTest().catch(() => {});
    await vi.waitFor(
      async () =>
        expect(await (await agent()).responsesForTest()).toHaveLength(1),
      { timeout: 5_000, interval: 50 }
    );
    expect(await (await agent()).startedWhenHookRanForTest()).toEqual([true]);
  });

  it("runs a hook that throws once and drops its key, as think@0.24.0 does: it is not run again at the next start", async () => {
    const name = `owed-throws-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkUpgradeResponseHookAgent, name);
    await (await agent()).throwInHookForTest();
    await (await agent()).leaveReleasedOwedHookForTest();
    await (await agent()).resetIsolateForTest().catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).responsesForTest()).toHaveLength(1);
        expect(await (await agent()).owedHookKeysForTest()).toBe(0);
      },
      { timeout: 5_000, interval: 50 }
    );
    // The app's onStart had run when the hook threw.
    expect(await (await agent()).startedWhenHookRanForTest()).toEqual([true]);
    await (await agent()).resetIsolateForTest().catch(() => {});
    expect(await (await agent()).stableWithinForTest(5_000)).toBe(true);
    expect(await (await agent()).responsesForTest()).toHaveLength(1);
  });

  it("drops a key whose reply is not stored, and reports nothing for it", async () => {
    const name = `owed-no-reply-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkUpgradeResponseHookAgent, name);
    await (await agent()).leaveReleasedOwedHookWithoutReplyForTest();
    await (await agent()).resetIsolateForTest().catch(() => {});
    await vi.waitFor(
      async () => expect(await (await agent()).owedHookKeysForTest()).toBe(0),
      { timeout: 10_000, interval: 50 }
    );
    expect(await (await agent()).responsesForTest()).toEqual([]);
  });
});
