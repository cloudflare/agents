/**
 * A reply left with nothing a client can show and nothing a model request
 * can carry is not stored, and one that is stored is removed. The usual way
 * to get one: the reply is cut off while the model is still reasoning, and
 * the reasoning a reply ends in is never kept.
 */
import type { UIMessage } from "ai";
import { env, exports } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import {
  REASONING_DELTAS_FOR_TEST,
  type ThinkRecoveryTestAgent
} from "./agents/think-session";
import { Think } from "../think";

async function recoveryAgent(name = `empty-reply-${crypto.randomUUID()}`) {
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

/**
 * Evict the agent with an interrupted turn seeded, and let its wake recover
 * the turn: the stored chunks become the partial reply, then recovery runs.
 */
async function recoverAfterEviction(
  chunks: Array<Record<string, unknown>>,
  name = `empty-reply-${crypto.randomUUID()}`
): Promise<UIMessage[]> {
  let agent = await recoveryAgent(name);
  await seedInterruptedTurn(agent, chunks);
  await evictDurableObject(agent as unknown as DurableObjectStub);
  agent = await recoveryAgent(name);
  await waitFor(async () => (await agent.getTurnCallCount()) === 1);
  await waitFor(async () => (await agent.getActiveFibers()).length === 0);
  return (await agent.getStoredMessages()) as UIMessage[];
}

const question: UIMessage = {
  id: "user-1",
  role: "user",
  parts: [{ type: "text", text: "Think about it" }]
};

/** Cut off in its reasoning and stored as it was, as an older version did. */
const reasoningOnly = {
  id: "assistant-reasoning",
  role: "assistant",
  parts: [
    { type: "step-start" },
    { type: "reasoning", text: "Let me think", state: "streaming" }
  ]
} as UIMessage;

/** A reply the model finished with reasoning only (finish "stop"). */
const completedReasoningOnly = {
  id: "assistant-reasoning",
  role: "assistant",
  parts: [
    { type: "step-start" },
    { type: "reasoning", text: "Let me think", state: "done" }
  ]
} as UIMessage;

const asStream = (chunks: Array<Record<string, unknown>>) =>
  chunks.map((chunk, index) => ({ body: JSON.stringify(chunk), index }));

const reasoningChunks = [
  { type: "start", messageId: "assistant-partial" },
  { type: "start-step" },
  { type: "reasoning-start", id: "r" },
  { type: "reasoning-delta", id: "r", delta: "Let me think" }
];

async function seedInterruptedTurn(
  agent: Awaited<ReturnType<typeof recoveryAgent>>,
  chunks: Array<Record<string, unknown>>
): Promise<void> {
  const requestId = "req-cut-off";
  await agent.persistTestMessage(question);
  await agent.insertInterruptedStream(
    `stream-${requestId}`,
    requestId,
    asStream(chunks)
  );
  await agent.insertInterruptedFiber(`__cf_internal_chat_turn:${requestId}`, {
    __cfThinkChatFiberSnapshot: {
      kind: "think-chat-turn",
      version: 1,
      requestId,
      continuation: false,
      latestMessageId: question.id,
      latestMessageRole: "user",
      latestUserMessageId: question.id,
      startedAt: Date.now()
    },
    user: null
  });
}

const ids = (messages: UIMessage[]) => messages.map((message) => message.id);

describe("Think: a reply that holds nothing", () => {
  it("continueLastTurn over a stored reply that is only reasoning removes it and answers the question", async () => {
    const agent = await recoveryAgent();
    // The previous release stored a reply stopped in its reasoning.
    await agent.persistTestMessage(question);
    await agent.persistTestMessage(reasoningOnly);

    expect((await agent.testContinueLastTurn()).status).toBe("completed");

    expect(await agent.getTurnCallCount()).toBe(1);
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(stored[1].id).not.toBe("assistant-reasoning");
    expect(stored[1].parts.some((part) => part.type === "text")).toBe(true);
  });

  // A reply a model completed with reasoning only (finish "stop") is the
  // user's answer: the next question does not delete it from the
  // transcript. Its reasoning is left out of what the model is sent.
  async function keptAfterNewQuestion(reply: UIMessage) {
    const agent = await recoveryAgent();
    await agent.persistTestMessage(question);
    await agent.persistTestMessage(reply);

    expect((await agent.testSaveMessages("Something else")).status).toBe(
      "completed"
    );

    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
    expect(
      stored
        .find((message) => message.id === "assistant-reasoning")
        ?.parts.some((part) => part.type === "reasoning")
    ).toBe(true);
    // The model was not sent a message that ends in reasoning: the reply,
    // left empty without it, is not in the request.
    const [prompt] = await agent.getModelPromptsForTest();
    expect(prompt?.some((line) => line.startsWith("assistant"))).toBe(false);
    expect(prompt?.filter((line) => line.startsWith("user"))).toHaveLength(2);
  }

  it("keeps a completed reply that holds only reasoning when a new question comes", async () => {
    await keptAfterNewQuestion(completedReasoningOnly);
  });

  // The repair cannot tell a reply an older version stored cut off from one
  // that completed: both are kept, and both are left out of the request.
  it("keeps a reasoning-only reply an older version stored cut off when a new question comes", async () => {
    await keptAfterNewQuestion(reasoningOnly);
  });
});

/**
 * The same rules through public steps on both Thinks: a tab asks, the
 * model reasons, and the isolate is reset where `stage` says; the next
 * start recovers the turn.
 */
async function resetWhileReasoning(stage: "reasoning" | "text-open" | "tool") {
  const room = `empty-reply-reset-${crypto.randomUUID()}`;
  const agent = () => getAgentByName(env.ThinkTestAgent, room);
  await (await agent()).reasonThenHangForTest(stage);
  const res = await exports.default.fetch(
    `http://example.com/agents/think-test-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  ws.accept();
  let reasoningDeltas = 0;
  let textOpened = false;
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as {
      type?: string;
      body?: string;
    };
    if (frame.type !== "cf_agent_use_chat_response") return;
    if (frame.body?.includes('"reasoning-delta"')) reasoningDeltas++;
    if (frame.body?.includes('"text-start"')) textOpened = true;
  });
  const userId = crypto.randomUUID();
  ws.send(
    JSON.stringify({
      type: "cf_agent_use_chat_request",
      id: crypto.randomUUID(),
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: userId,
              role: "user",
              parts: [{ type: "text", text: "Think about it" }]
            }
          ]
        })
      }
    })
  );
  // The tab has seen all the reasoning (and, for "tool", the tool runs):
  // the reply is cut off where its stage says.
  await vi.waitFor(
    async () => {
      expect(reasoningDeltas).toBe(REASONING_DELTAS_FOR_TEST);
      // For "text-open", the tab has seen the text part open.
      if (stage === "text-open") expect(textOpened).toBe(true);
      if (stage === "tool") {
        expect(await (await agent()).slowToolRunsForTest()).toBe(1);
      }
    },
    { timeout: 10_000, interval: 10 }
  );
  await (await agent()).resetIsolateForTest().catch(() => undefined);
  ws.close();
  await vi.waitFor(
    async () => {
      expect(await (await agent()).stableWithinForTest(2_000)).toBe(true);
      expect(
        (await (await agent()).reasoningModelAskedForTest()).length
      ).toBeGreaterThanOrEqual(2);
    },
    { timeout: 20_000, interval: 50 }
  );
  const messages = (await (await agent()).getMessages()) as UIMessage[];
  return { agent, messages, userId };
}

const textOf = (message: UIMessage | undefined) =>
  (message?.parts ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");

describe("Think: a reply that holds nothing, cut off by a real reset", () => {
  it("is not stored when the reset comes while the model still reasons: the question is asked again and answered in a reply of its own", async () => {
    const { agent, messages, userId } = await resetWhileReasoning("reasoning");

    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(messages[0].id).toBe(userId);
    expect(textOf(messages[1])).toBe("Answered again.");
    expect(messages[1].parts.some((part) => part.type === "reasoning")).toBe(
      false
    );
    // Nothing of the reply was kept, so there was nothing to continue: the
    // model was asked the question again, with no reply after it.
    const asked = await (await agent()).reasoningModelAskedForTest();
    expect(asked).toHaveLength(2);
    expect(asked[1].at(-1)).toBe("user");
    expect(asked[1]).not.toContain("assistant");
  }, 40_000);

  it("is not stored when the reset comes right after its text part opened", async () => {
    const { agent, messages } = await resetWhileReasoning("text-open");

    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(textOf(messages[1])).toBe("Answered again.");
    const asked = await (await agent()).reasoningModelAskedForTest();
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toContain("assistant");
  }, 40_000);

  it("leaves no reasoning-only reply before the next question", async () => {
    const { agent, messages } = await resetWhileReasoning("reasoning");

    await (await agent()).testChat("Something else");

    const after = (await (await agent()).getMessages()) as UIMessage[];
    expect(after.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
    expect(after.slice(0, messages.length).map((m) => m.id)).toEqual(
      messages.map((m) => m.id)
    );
    expect(
      after.every((message) =>
        message.parts.some(
          (part) => part.type !== "step-start" && part.type !== "reasoning"
        )
      )
    ).toBe(true);
  }, 40_000);

  it("keeps a server tool call the reset cut off mid-run, settled as an error that says it may have run", async () => {
    const { agent, messages } = await resetWhileReasoning("tool");

    // The reply that holds the call is kept, with the reasoning before it
    // (so what the tab saw had reached storage), and continued, with the
    // record of the call; the tool is not run again.
    const reply = messages.find((message) =>
      message.parts.some((part) => part.type === "tool-slowTool")
    );
    expect(reply?.parts.map((part) => part.type).slice(0, 3)).toEqual([
      "step-start",
      "reasoning",
      "tool-slowTool"
    ]);
    const call = messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "tool-slowTool");
    expect(call).toEqual([
      expect.objectContaining({
        toolCallId: "tc-slow-tool",
        state: "output-error",
        // Both say the tool may have run. The harness-backed Think words it
        // as its interrupted-tool result (H11's decided change).
        errorText:
          "The tool call was interrupted before it finished, because the agent restarted. It may or may not have taken effect."
      })
    ]);
    expect(textOf(messages.at(-1))).toContain("Continued response.");
    expect(await (await agent()).slowToolRunsForTest()).toBe(1);
  }, 40_000);
});
