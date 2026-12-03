import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";

/**
 * A turn is given the chat this agent holds in memory, not a read of the
 * stored path. These pin that the model is sent the same messages either
 * way, where memory and storage could differ: after a write made in place,
 * a clear, a restart and a compaction.
 */
type Agent = {
  askAndWaitForTest(text: string): Promise<string>;
  promptsForTest(): Promise<string[][]>;
  transcriptForTest(): Promise<string[]>;
  editLatestReplyForTest(text: string): Promise<void>;
  clearForTest(): Promise<void>;
  resetIsolateForTest(): Promise<void>;
  compactForTest(): Promise<unknown>;
  regenerateForTest(nth?: number): Promise<void>;
};

const agentNamed = async (name: string) =>
  (await getAgentByName(
    env.ThinkUpgradeChatTurnAgent,
    name
  )) as unknown as Agent;

/**
 * The last model call was sent exactly what the transcript stored before
 * its reply: every stored message up to the question, in order.
 */
async function sentWhatIsStored(agent: Agent): Promise<string[]> {
  const sent = ((await agent.promptsForTest()).at(-1) ?? []).filter(
    (line) => !line.startsWith("system: ")
  );
  const stored = await agent.transcriptForTest();
  expect(sent).toEqual(stored.slice(0, -1));
  return sent;
}

describe("Think: the model is sent what the transcript stores", () => {
  it("turn after turn", async () => {
    const agent = await agentNamed(`held-turns-${crypto.randomUUID()}`);
    for (const text of ["one", "two", "three"]) {
      expect(await agent.askAndWaitForTest(text)).toBe("completed");
      await sentWhatIsStored(agent);
    }
    expect(await sentWhatIsStored(agent)).toHaveLength(5);
  });

  it("after a stored reply was rewritten in place between turns", async () => {
    const agent = await agentNamed(`held-edit-${crypto.randomUUID()}`);
    expect(await agent.askAndWaitForTest("one")).toBe("completed");
    await agent.editLatestReplyForTest("rewritten by the app");
    expect(await agent.askAndWaitForTest("two")).toBe("completed");
    expect(await sentWhatIsStored(agent)).toContain(
      "assistant: rewritten by the app"
    );
  });

  it("after a clear", async () => {
    const agent = await agentNamed(`held-clear-${crypto.randomUUID()}`);
    expect(await agent.askAndWaitForTest("before the clear")).toBe("completed");
    await agent.clearForTest();
    expect(await agent.askAndWaitForTest("after the clear")).toBe("completed");
    expect(await sentWhatIsStored(agent)).toEqual(["user: after the clear"]);
  });

  it("after the isolate was reset between turns", async () => {
    const name = `held-reset-${crypto.randomUUID()}`;
    const first = await agentNamed(name);
    expect(await first.askAndWaitForTest("one")).toBe("completed");
    expect(await first.askAndWaitForTest("two")).toBe("completed");
    await first.resetIsolateForTest().catch(() => {});
    const agent = await agentNamed(name);
    expect(await agent.askAndWaitForTest("three")).toBe("completed");
    expect(await sentWhatIsStored(agent)).toHaveLength(5);
  });

  it("after a compaction", async () => {
    const agent = await agentNamed(`held-compact-${crypto.randomUUID()}`);
    for (const text of ["one", "two", "three"]) {
      expect(await agent.askAndWaitForTest(text)).toBe("completed");
    }
    await agent.compactForTest();
    expect(await agent.askAndWaitForTest("four")).toBe("completed");
    await sentWhatIsStored(agent);
  });

  it("for a regenerate of an earlier question, and for the turns after it on the new branch", async () => {
    const agent = await agentNamed(`held-regen-${crypto.randomUUID()}`);
    for (const text of ["one", "two", "three"]) {
      expect(await agent.askAndWaitForTest(text)).toBe("completed");
    }
    // The first question again: the model is sent that question alone,
    // and the chat goes on from its new reply.
    await agent.regenerateForTest(0);
    expect(await sentWhatIsStored(agent)).toEqual(["user: one"]);
    expect(await agent.transcriptForTest()).toHaveLength(2);
    // A turn while that branch is the latest: what is stored on it.
    expect(await agent.askAndWaitForTest("four")).toBe("completed");
    expect(await sentWhatIsStored(agent)).toHaveLength(3);
    // And the last question again, on that branch.
    await agent.regenerateForTest();
    expect(await sentWhatIsStored(agent)).toHaveLength(3);
  });
});
