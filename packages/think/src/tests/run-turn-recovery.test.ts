import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import type { UIMessage } from "ai";
import type { ThinkRecoveryTestAgent } from "./agents/think-session";

async function freshRecoveryAgent(name: string) {
  return getAgentByName(
    env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
    name
  );
}

/**
 * `runTurn` (wait mode) drives the same programmatic turn path as
 * `saveMessages`, so it must participate in the chat-recovery fiber lifecycle
 * and compose with recovery. These assert (1) a `runTurn` turn is recovery-fiber
 * wrapped and cleaned up, and (2) a fresh `runTurn` builds correctly on top of a
 * transcript that was just resolved by a recovery continuation.
 */
describe("recovery × runTurn", () => {
  it("wraps a runTurn turn in a recovery fiber and cleans it up", async () => {
    const agent = await freshRecoveryAgent(
      `runturn-fiber-${crypto.randomUUID()}`
    );

    const result = await agent.testRunTurnWait(
      "Programmatic hello via runTurn"
    );
    expect(result.status).toBe("completed");
    expect(result.continuation).toBe(false);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);

    // No leaked recovery fibers after a clean turn.
    expect(await agent.getActiveFibers()).toHaveLength(0);
    expect(await agent.getTurnCallCount()).toBe(1);
  });
});

describe("recovery × failed final persist (#1997)", () => {
  it("reports a wait turn whose final persist fails as an error", async () => {
    const agent = await freshRecoveryAgent(
      `persist-fail-wait-${crypto.randomUUID()}`
    );
    await agent.failNextAssistantPersistForTest();

    const result = await agent.testRunTurnWait("hello");

    expect(result.status).toBe("error");
    // The turn ended, so its hook runs, with the error.
    expect(await agent.getChatResponsesForTest()).toEqual([
      expect.objectContaining({ status: "error" })
    ]);
  });

  it("ends a recovered turn in an error when the reply chat recovery writes cannot be stored", async () => {
    const name = `persist-fail-real-reset-${crypto.randomUUID()}`;
    let agent = await freshRecoveryAgent(name);
    await agent.holdNextReplyForTest();
    await agent.failPersistInRecoveryForTest();
    void agent.testChat("answer this").catch(() => undefined);
    await vi.waitFor(
      async () => expect(await agent.replyHeldForTest()).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    await agent.resetIsolateForTest().catch(() => undefined);

    // Chat recovery continues the cut reply; a store of that reply fails.
    agent = await freshRecoveryAgent(name);
    await vi.waitFor(
      async () => expect(await agent.hookCallsForTest()).not.toEqual([]),
      { timeout: 15_000, interval: 50 }
    );
    // The app is told once, and told it failed: not that it completed.
    expect(await agent.hookCallsForTest()).toEqual([
      expect.objectContaining({ status: "error" })
    ]);
    // What the cut reply had written is kept.
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(JSON.stringify(messages[1].parts)).toContain("Partial answer");
  }, 30_000);
});

describe("recovery × onChatResponse after a reset (#2266)", () => {
  it("runs once, as recovered, the response hook think@0.24.0 left owed", async () => {
    const name = `hook-released-${crypto.randomUUID()}`;
    let agent = await freshRecoveryAgent(name);
    const assistantId = await agent
      .leaveReleasedOwedHookThenResetForTest()
      .catch(() => undefined);
    void assistantId;

    agent = await freshRecoveryAgent(name);
    expect(await agent.waitUntilStableForTest()).toBe(true);
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(await agent.hookCallsForTest()).toEqual([
      expect.objectContaining({
        requestId: "req-released",
        status: "completed",
        messageId: messages[1].id,
        recovered: true
      })
    ]);
    expect(await agent.releasedOwedHooksForTest()).toEqual([]);
  }, 30_000);

  it("does not run the response hook again after a reset that follows a completed turn", async () => {
    const name = `hook-no-replay-${crypto.randomUUID()}`;
    let agent = await freshRecoveryAgent(name);
    await agent.testRunTurnWait("hello");
    await agent.resetRecoveryIsolateForTest().catch(() => undefined);

    agent = await freshRecoveryAgent(name);
    // The restarted agent settles with nothing owed.
    expect(await agent.waitUntilStableForTest()).toBe(true);
    expect(await agent.hookCallsForTest()).toEqual([
      expect.objectContaining({ status: "completed", recovered: false })
    ]);
  }, 30_000);

  it("runs the response hook again after a reset cuts it off, without running the turn again", async () => {
    const name = `hook-real-reset-${crypto.randomUUID()}`;
    let agent = await freshRecoveryAgent(name);
    await agent.resetInNextResponseHookForTest();
    await agent.testRunTurnWait("hello").catch(() => undefined);

    // The restarted agent owes the hook of a turn it had already answered.
    agent = await freshRecoveryAgent(name);
    const deadline = Date.now() + 15_000;
    let calls = await agent.hookCallsForTest();
    while (calls.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      calls = await agent.hookCallsForTest();
    }
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(calls).toEqual([
      expect.objectContaining({ status: "completed", recovered: false }),
      expect.objectContaining({
        status: "completed",
        messageId: messages[1].id,
        recovered: true
      })
    ]);
  }, 30_000);

  it("runs an RPC chat's response hook again after a reset cuts it off, without running the turn again", async () => {
    const name = `hook-real-reset-rpc-${crypto.randomUUID()}`;
    let agent = await freshRecoveryAgent(name);
    await agent.resetInNextResponseHookForTest();
    await agent.testChat("hello").catch(() => undefined);

    // The restarted agent owes the hook of a turn it had already answered.
    agent = await freshRecoveryAgent(name);
    const deadline = Date.now() + 15_000;
    let calls = await agent.hookCallsForTest();
    while (calls.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      calls = await agent.hookCallsForTest();
    }
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(calls).toEqual([
      expect.objectContaining({ status: "completed", recovered: false }),
      expect.objectContaining({
        status: "completed",
        messageId: messages[1].id,
        recovered: true
      })
    ]);
  }, 30_000);
});
