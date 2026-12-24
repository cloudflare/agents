import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { Session, type SessionMessage } from "agents/sessions";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { MessageType } from "../types";
import { connectChatWS } from "./test-utils";
import type { ToolHistoryAgent } from "./worker";

/**
 * Chats an earlier version moved to Sessions with AI SDK v4 parts still in
 * them. The rows are never rewritten, so whatever reads them has to get the
 * current form: these run real turns, whose `onChatMessage` passes
 * `this.messages` to `convertToModelMessages`.
 */

const user = (id: string, text: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }]
});

const toolInvocation = {
  toolCallId: "call_1",
  toolName: "getWeather",
  args: { city: "London" },
  state: "result",
  result: "Sunny"
};

const v4Reply = (toolPart: object = {}) =>
  ({
    id: "v4-reply",
    role: "assistant",
    parts: [
      { type: "step-start" },
      { type: "reasoning", reasoning: "Look it up.", details: [] },
      { type: "tool-invocation", toolInvocation, ...toolPart },
      { type: "step-start" },
      { type: "file", mimeType: "image/png", data: "aGk=" },
      { type: "text", text: "It is sunny." }
    ]
  }) as unknown as UIMessage;

const currentReply = {
  id: "v4-reply",
  role: "assistant",
  parts: [
    { type: "step-start" },
    { type: "reasoning", text: "Look it up." },
    {
      type: "tool-getWeather",
      toolCallId: "call_1",
      state: "output-available",
      input: { city: "London" },
      output: "Sunny"
    },
    { type: "step-start" },
    { type: "file", mediaType: "image/png", url: "data:image/png;base64,aGk=" },
    { type: "text", text: "It is sunny." }
  ]
};

/** What the model is given for the first question and its v4 reply. */
const firstExchange = [
  { role: "user", content: [{ type: "text", text: "Weather?" }] },
  {
    role: "assistant",
    content: [
      { type: "reasoning", text: "Look it up." },
      { type: "tool-call", toolCallId: "call_1", toolName: "getWeather" }
    ]
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call_1",
        output: { type: "text", value: "Sunny" }
      }
    ]
  },
  {
    role: "assistant",
    content: [
      { type: "file", mediaType: "image/png" },
      { type: "text", text: "It is sunny." }
    ]
  }
];

/** An agent whose Sessions hold these messages exactly as given, restarted. */
async function chatHolding(messages: UIMessage[]) {
  const name = `stored-v4-${crypto.randomUUID()}`;
  const stub = await getAgentByName(env.ToolHistoryAgent, name);
  await inside(stub, async (agent) => {
    let parentId: string | null = null;
    for (const [createdAt, message] of messages.entries()) {
      await agent.sessions
        .session()
        .importMessage(message as unknown as SessionMessage, {
          parentId,
          createdAt
        });
      parentId = message.id;
    }
  });
  await evictDurableObject(stub);
  return { name, stub };
}

type Stub = Awaited<ReturnType<typeof getAgentByName<Env, ToolHistoryAgent>>>;

function inside<T>(
  stub: Stub,
  run: (agent: ToolHistoryAgent) => Promise<T>
): Promise<T> {
  return runInDurableObject(
    stub as unknown as DurableObjectStub<ToolHistoryAgent>,
    run
  );
}

async function lastPrompt(stub: Stub): Promise<unknown> {
  return JSON.parse((await stub.promptsForTest()).at(-1) ?? "null");
}

describe("a chat already stored with v4 parts", () => {
  it("answers after persistMessages, when the turn reads storage again", async () => {
    const { stub } = await chatHolding([user("q1", "Weather?"), v4Reply()]);
    const result = await inside(stub, async (agent) => {
      await agent.persistMessages([...agent.messages]);
      return agent.saveMessages((messages) => [
        ...messages,
        user("q2", "And tomorrow?")
      ]);
    });
    expect(result.status).toBe("completed");
    expect(await lastPrompt(stub)).toMatchObject([
      ...firstExchange,
      { role: "user", content: [{ type: "text", text: "And tomorrow?" }] }
    ]);
  });

  it("regenerates an older question from a windowed transcript", async () => {
    const { name, stub } = await chatHolding([
      user("q1", "Weather?"),
      v4Reply(),
      user("q2", "And tomorrow?"),
      {
        id: "a2",
        role: "assistant",
        parts: [{ type: "text", text: "x".repeat(4000) }]
      }
    ]);
    // The agent holds only the newest message: the regenerate has to read.
    await inside(stub, async (agent) => {
      agent.setHydrationByteBudgetForTest(3000);
      agent.messages = agent.messages.slice(-1);
    });
    const { ws } = await connectChatWS(`/agents/tool-history-agent/${name}`);
    const ended = new Promise<Record<string, unknown>>((resolve) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(event.data as string);
        if (
          frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frame.id === "again" &&
          frame.done
        ) {
          resolve(frame);
        }
      });
    });
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "again",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [user("q2", "And tomorrow?")],
            trigger: "regenerate-message"
          })
        }
      })
    );
    expect((await ended).error).toBeUndefined();
    expect(await lastPrompt(stub)).toMatchObject([
      ...firstExchange,
      { role: "user", content: [{ type: "text", text: "And tomorrow?" }] }
    ]);
    ws.close();
  });

  it("settles a v4 call that never got its result", async () => {
    const { stub } = await chatHolding([
      user("q1", "Weather?"),
      {
        id: "v4-reply",
        role: "assistant",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              ...toolInvocation,
              state: "call",
              result: undefined
            }
          }
        ]
      } as unknown as UIMessage
    ]);
    const result = await inside(stub, (agent) =>
      agent.saveMessages((messages) => [...messages, user("q2", "Hello?")])
    );
    expect(result.status).toBe("completed");
    expect(await lastPrompt(stub)).toMatchObject([
      { role: "user" },
      { role: "assistant", content: [{ type: "tool-call" }] },
      { role: "tool", content: [{ output: { type: "error-text" } }] },
      { role: "user", content: [{ type: "text", text: "Hello?" }] }
    ]);
  });

  it("is given in its current form by every read", async () => {
    const { name, stub } = await chatHolding([
      user("q1", "Weather?"),
      v4Reply()
    ]);
    const reads = await inside(stub, async (agent) => {
      const session = agent.sessions.session();
      const batches: unknown[] = [];
      for await (const batch of session.historyBatches()) {
        batches.push(...batch);
      }
      const streamed: unknown[] = [];
      for await (const message of session.history()) streamed.push(message);
      return {
        messages: agent.messages.at(-1),
        history: streamed.at(-1),
        historyBatches: batches.at(-1),
        getHistory: (await session.getHistory()).at(-1),
        getRecentHistory: (await session.getRecentHistory(1e6)).messages.at(-1),
        getMessage: await session.getMessage("v4-reply"),
        getLatestLeaf: await session.getLatestLeaf(),
        getBranches: (await session.getBranches("q1")).at(-1),
        internal_messagesById: (
          await session.internal_messagesById(["v4-reply"])
        ).get("v4-reply")
      };
    });
    for (const [read, message] of Object.entries(reads)) {
      expect(message, read).toMatchObject(currentReply);
    }
    const response = await exports.default.fetch(
      `http://example.com/agents/tool-history-agent/${name}/get-messages`
    );
    expect(((await response.json()) as unknown[]).at(-1)).toMatchObject(
      currentReply
    );
  });
});

/** Every method of `Session`, by whether `readV4PartsAsCurrent` covers it. */
const CONVERTED = [
  "history",
  // Reads through `history`.
  "historyBatches",
  "getHistory",
  "getRecentHistory",
  "internal_messagesById",
  "getMessage",
  "getLatestLeaf",
  "getBranches"
];
const NOT_CONVERTED = [
  // Set-up. What `mirror` hands on, `mirrorTranscript` converts.
  "constructor",
  "onCompaction",
  "compactAfter",
  "mirror",
  // Reads that return no message parts.
  "getHistoryRowStats",
  "internal_storedPathRows",
  "internal_existingIds",
  "internal_latestLeafId",
  "getCompactions",
  "internal_annotations",
  "internal_latestAnnotation",
  "internal_contextBlocksTable",
  "internal_config",
  "internal_configNow",
  // Writes.
  "appendMessage",
  "updateMessage",
  "__DO_NOT_USE_WILL_BREAK__sync",
  "upsertMessage",
  "importMessage",
  "deleteMessages",
  "clearMessages",
  "addCompaction",
  "internal_setAnnotation",
  "internal_deleteAnnotation",
  "internal_setConfig",
  // Known not to be covered.
  "compact",
  "search"
];

it("sorts every Session method into converted or not", () => {
  // A new read that returns messages belongs in `readV4PartsAsCurrent`.
  expect(Object.getOwnPropertyNames(Session.prototype).sort()).toEqual(
    [...CONVERTED, ...NOT_CONVERTED].sort()
  );
});
