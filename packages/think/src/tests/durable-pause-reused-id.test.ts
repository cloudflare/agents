import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { Think } from "../think";

/** Whether this run is the class Think (not the harness-backed one). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

describe("an approved durable pause whose continuation reuses its call id", () => {
  it("keeps the outcome, does not run the action again, and keeps no attachment", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `dp-reused-id-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest({
      attachReply: true,
      reuseIdInContinuation: true
    });
    await agent.testChat("call pauseAction");
    const [pending] = (await agent.pendingApprovals()) as Array<{
      executionId: string;
    }>;
    // The action now runs inline, so the reused call would run at once.
    await agent.useDurablePauseActionForTest({
      attachReply: true,
      reuseIdInContinuation: true,
      ungated: true
    });

    expect(await agent.approveExecution(pending.executionId)).toBe(
      "paused-exec: hello"
    );
    // The outcome's continuation starts after approveExecution returns.
    // Wait for its model calls (the reused call's step and the answer after
    // it; two were made before the approval), then for the writes after.
    await vi.waitFor(
      async () => expect(await agent.getDurablePauseModelCallCount()).toBe(4),
      { timeout: 10_000, interval: 20 }
    );
    expect(await agent.waitUntilStableForTest()).toBe(true);

    const calls = ((await agent.getMessages()) as UIMessage[])
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "tool-pauseAction") as Array<{
      state?: string;
      output?: unknown;
    }>;
    // The approved call keeps its outcome: a call sent again under its id
    // never takes its place.
    expect(calls[0]).toMatchObject({
      state: "output-available",
      output: "paused-exec: hello"
    });
    // The action ran once, and no attachment is kept.
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(JSON.parse(await agent.replyAttachmentsJsonForTest())).toEqual([]);
    if (classThink) {
      // The class Think stores the continuation as a second assistant
      // message, where the reused id is a new part: it is refused there
      // (its idempotency key is taken by another input).
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        state: "output-available",
        output: {
          error: expect.objectContaining({ name: "ActionKeyConflict" })
        }
      });
    } else {
      // One reply is one message, and a part is known by its call id: a
      // call the reply already holds, sent again, is a replay (#1404) and
      // is dropped.
      expect(calls).toHaveLength(1);
    }
    // Room for the setup, the two waits (10 s and 5 s) and the reads.
  }, 30_000);
});
