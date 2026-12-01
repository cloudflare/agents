/**
 * Wake-driven chat recovery after forced Durable Object eviction.
 *
 * This explicitly tears down a running test actor, then routes back through
 * partyserver so startup finds the interrupted chat-turn Task run. It
 * does not assert natural idle hibernation or hibernation eligibility.
 */
import type { UIMessage } from "ai";
import { env, exports } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import type { ThinkRecoveryTestAgent } from "./agents/think-session";

async function recoveryAgent(name: string) {
  return getAgentByName(
    env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
    name
  );
}

async function waitFor(
  condition: () => Promise<boolean>,
  timeoutMs = 3000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() >= deadline) {
      throw new Error(`condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function seedInterruptedContinueTurn(
  agent: Awaited<ReturnType<typeof recoveryAgent>>
): Promise<void> {
  const requestId = "req-forced-eviction";
  const userId = "user-forced-eviction";
  const assistantId = "assistant-forced-eviction";

  await agent.persistTestMessage({
    id: userId,
    role: "user",
    parts: [{ type: "text", text: "answer this" }]
  });
  await agent.persistTestMessage({
    id: assistantId,
    role: "assistant",
    parts: [{ type: "text", text: "Partial answer" }]
  });
  await agent.insertInterruptedStream(`stream-${requestId}`, requestId, [
    {
      body: JSON.stringify({ type: "start", messageId: assistantId }),
      index: 0
    },
    { body: JSON.stringify({ type: "text-start" }), index: 1 },
    {
      body: JSON.stringify({ type: "text-delta", delta: "Partial answer" }),
      index: 2
    }
  ]);
  await agent.insertInterruptedFiber(`__cf_internal_chat_turn:${requestId}`, {
    __cfThinkChatFiberSnapshot: {
      kind: "think-chat-turn",
      version: 1,
      requestId,
      continuation: false,
      latestMessageId: assistantId,
      latestMessageRole: "assistant",
      latestUserMessageId: userId,
      startedAt: Date.now()
    },
    user: null
  });
}

describe("Think chat recovery after forced Durable Object eviction", () => {
  it("startup schedules and executes one continuation from durable state", async () => {
    const name = `evict-recovery-${crypto.randomUUID()}`;
    let agent = await recoveryAgent(name);
    await seedInterruptedContinueTurn(agent);

    expect(await agent.getUnfinishedChatTurnCountForTest()).toBe(1);
    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryContinue")
    ).toBe(0);

    await evictDurableObject(agent as unknown as DurableObjectStub);

    agent = await recoveryAgent(name);

    // The zero-delay schedule may execute as soon as startup releases the DO,
    // so observe the real alarm path instead of manually invoking its callback.
    await waitFor(async () => (await agent.getTurnCallCount()) === 1);
    await waitFor(
      async () => (await agent.getUnfinishedChatTurnCountForTest()) === 0
    );

    // Let any duplicate zero-delay alarm surface before pinning exactly-once.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await agent.getTurnCallCount()).toBe(1);
    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryContinue")
    ).toBe(0);
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.at(-1)?.role).toBe("assistant");
    expect(JSON.stringify(messages.at(-1)?.parts)).toContain(
      "Continued response."
    );
  });

  it("after the isolate is lost mid-reply, the next start continues the reply once, from what was stored", async () => {
    const room = `evict-public-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      await agent()
    ).useSlowModelForTest(
      ["one ", "two ", "three ", "four ", "five ", "six "],
      150
    );
    const res = await exports.default.fetch(
      `http://example.com/agents/think-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    let chunks = 0;
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        body?: string;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.body?.includes("text-delta")
      ) {
        chunks++;
      }
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: crypto.randomUUID(),
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: crypto.randomUUID(),
                role: "user",
                parts: [{ type: "text", text: "evict me" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(() => expect(chunks).toBeGreaterThanOrEqual(2), {
      timeout: 10_000,
      interval: 10
    });
    ws.close();
    await (await agent()).resetIsolateForTest().catch(() => undefined);

    // Nothing but the next start brings it back.
    await vi.waitFor(
      async () =>
        expect(
          (await (await agent()).recoveryCallsForTest()).length
        ).toBeGreaterThanOrEqual(1),
      { timeout: 15_000, interval: 50 }
    );
    await vi.waitFor(
      async () =>
        expect(await (await agent()).stableWithinForTest(1_000)).toBe(true),
      { timeout: 20_000, interval: 100 }
    );
    const after = await agent();
    // One continuation: onChatRecovery asked once, the model asked once.
    expect(await after.recoveryCallsForTest()).toHaveLength(1);
    expect(await after.modelCallsForTest()).toBe(1);
    const messages = (await after.getMessages()) as unknown as UIMessage[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    // Continued from the stored partial, in the same message, once.
    const text = messages[1].parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    // However much of the stream was stored before the reset, then one
    // continuation.
    const continuation = "Hello from the assistant!";
    expect(text.endsWith(continuation)).toBe(true);
    const partial = text.slice(0, -continuation.length);
    // Whole deltas only: the first one, or more of them in order.
    const deltas = ["one ", "two ", "three ", "four ", "five ", "six "];
    const prefixes = deltas.map((_, n) => deltas.slice(0, n + 1).join(""));
    expect(prefixes).toContain(partial);
  }, 40_000);
});
