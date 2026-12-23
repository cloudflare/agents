import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage as ChatMessage } from "ai";
import { MessageType, type OutgoingMessage } from "../types";
import { connectChatWS, isUseChatResponseMessage } from "./test-utils";

type Reads = {
  getHistory: number;
  getRecentHistory: number;
  getMessage: number;
  internal_storedPathRows: number;
  internal_latestLeafId: number;
  internal_messagesById: number;
  /** Waits on a run of the agent's Tasks: each begins with a read of it. */
  tasksWait: number;
};
type Measured = Reads & {
  /** The texts of the messages the app was given for the measured turn. */
  messagesGiven: string;
};

/**
 * A warm turn reads what the turn needs, whatever the chat's length: the
 * agent holds its messages in memory, so neither the model's transcript nor
 * the check of the list a tab sends back reads the stored messages again.
 */
describe("AIChatAgent warm turn cost", () => {
  /** One turn on `ws`: the tab's whole list with one new question. */
  async function turn(
    ws: WebSocket,
    seen: OutgoingMessage[],
    agent: { waitForIdleForTest(): Promise<unknown> },
    n: number,
    held: ChatMessage[]
  ): Promise<void> {
    const id = `req-${n}`;
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id,
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              ...held,
              {
                id: `user-${n}`,
                role: "user",
                parts: [{ type: "text", text: `question ${n}` }]
              }
            ],
            format: "plaintext",
            chunkCount: 1,
            chunkDelayMs: 0
          })
        }
      })
    );
    await expect
      .poll(() =>
        seen.some((m) => isUseChatResponseMessage(m) && m.id === id && m.done)
      )
      .toBe(true);
    await agent.waitForIdleForTest();
  }

  /** Something other than a plain turn that touches the chat. */
  type Event =
    | "stop"
    | "clear"
    | "tool-answer"
    | "stop-of-nothing"
    | "regenerate"
    | "error"
    | "tool-answer-mid-turn"
    | "persist"
    | "restart"
    | "in-band-error"
    | "reset-mid-turn"
    | "stale-list";

  /**
   * The stored-message reads of one turn made after `before` turns and,
   * when given, after `event`.
   */
  async function readsOfTurnAfter(
    before: number,
    event?: Event,
    /** The measured turn: a new question, or the last reply regenerated. */
    kind: "question" | "regenerate" = "question"
  ): Promise<Measured> {
    const room = crypto.randomUUID();
    const seen: OutgoingMessage[] = [];
    const connect = async () => {
      const socket = (await connectChatWS(`/agents/slow-stream-agent/${room}`))
        .ws;
      socket.addEventListener("message", (event) => {
        seen.push(JSON.parse(event.data as string) as OutgoingMessage);
      });
      return socket;
    };
    let ws = await connect();
    let agent = await getAgentByName(env.SlowStreamAgent, room);
    const stored = async () =>
      (await agent.getPersistedMessages()) as ChatMessage[];
    /** Send a request and wait for its end and for the agent to be idle. */
    const request = async (
      id: string,
      messages: ChatMessage[],
      body: Record<string, unknown> = {}
    ): Promise<void> => {
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages,
              format: "plaintext",
              chunkCount: 1,
              chunkDelayMs: 0,
              ...body
            })
          }
        })
      );
      await expect
        .poll(() =>
          seen.some((m) => isUseChatResponseMessage(m) && m.id === id && m.done)
        )
        .toBe(true);
      await agent.waitForIdleForTest();
    };
    for (let n = 1; n <= before; n++) {
      await turn(ws, seen, agent, n, await stored());
    }
    if (event === "stop") {
      // A turn stopped while the model is waited for.
      await agent.holdNextResponseForTest();
      const list = await stored();
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "stopped",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                ...list,
                {
                  id: "user-stopped",
                  role: "user",
                  parts: [{ type: "text", text: "stopped" }]
                }
              ],
              format: "plaintext",
              chunkCount: 1,
              chunkDelayMs: 0
            })
          }
        })
      );
      await expect.poll(() => agent.isResponseHeldForTest()).toBe(true);
      const stops = await agent.handledMessageCountForTest(
        MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
      );
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
          id: "stopped"
        })
      );
      await expect
        .poll(() =>
          agent.handledMessageCountForTest(
            MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
          )
        )
        .toBeGreaterThan(stops);
      await agent.releaseResponseForTest();
      await agent.waitForIdleForTest();
    } else if (event === "clear") {
      const clears = await agent.handledMessageCountForTest(
        MessageType.CF_AGENT_CHAT_CLEAR
      );
      ws.send(JSON.stringify({ type: MessageType.CF_AGENT_CHAT_CLEAR }));
      await expect
        .poll(() =>
          agent.handledMessageCountForTest(MessageType.CF_AGENT_CHAT_CLEAR)
        )
        .toBeGreaterThan(clears);
    } else if (event === "stop-of-nothing") {
      // A stop that names no running request.
      const stops = await agent.handledMessageCountForTest(
        MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
      );
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
          id: "no-such-request"
        })
      );
      await expect
        .poll(() =>
          agent.handledMessageCountForTest(
            MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
          )
        )
        .toBeGreaterThan(stops);
    } else if (event === "regenerate") {
      const list = await stored();
      await request("regenerate", list.slice(0, -1), {
        trigger: "regenerate-message"
      });
      // It ran: a new reply stands where the old one did.
      const now = await stored();
      expect(now).toHaveLength(list.length);
      expect(now.at(-1)?.role).toBe("assistant");
      expect(now.at(-1)?.id).not.toBe(list.at(-1)?.id);
    } else if (event === "error") {
      // A turn whose model call throws.
      const list = await stored();
      await request(
        "failed",
        [
          ...list,
          {
            id: "user-failed",
            role: "user",
            parts: [{ type: "text", text: "failed" }]
          }
        ],
        { throwError: true }
      );
    } else if (event === "tool-answer-mid-turn") {
      // A plain turn that ends cleanly, with a tab's tool answer handled
      // while its reply streams.
      await agent.holdStreamForTest("mid");
      const list = await stored();
      const ended = request("mid", [
        ...list,
        {
          id: "user-mid",
          role: "user",
          parts: [{ type: "text", text: "mid" }]
        }
      ]);
      await expect.poll(() => agent.isStreamHeldForTest("mid")).toBe(true);
      const answers = await agent.handledMessageCountForTest(
        MessageType.CF_AGENT_TOOL_RESULT
      );
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "no-such-call",
          toolName: "testTool",
          output: { ok: true },
          autoContinue: false
        })
      );
      await expect
        .poll(() =>
          agent.handledMessageCountForTest(MessageType.CF_AGENT_TOOL_RESULT)
        )
        .toBeGreaterThan(answers);
      await agent.releaseStreamForTest("mid");
      await ended;
    } else if (event === "in-band-error") {
      // A turn whose reply's stream carries the provider's error after
      // some text: it is not tried again.
      const list = await stored();
      await request(
        "in-band",
        [
          ...list,
          {
            id: "user-in-band",
            role: "user",
            parts: [{ type: "text", text: "in band" }]
          }
        ],
        {
          format: "sse",
          streamError: "the provider refused",
          errorAfterChunks: 2
        }
      );
    } else if (event === "reset-mid-turn") {
      // The object is reset while a reply streams; the turn is recovered
      // and ends cleanly on its second attempt.
      await agent.holdStreamForTest("cut");
      const list = await stored();
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "cut",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                ...list,
                {
                  id: "user-cut",
                  role: "user",
                  parts: [{ type: "text", text: "cut" }]
                }
              ],
              format: "plaintext",
              chunkCount: 2,
              chunkDelayMs: 0
            })
          }
        })
      );
      await expect.poll(() => agent.isStreamHeldForTest("cut")).toBe(true);
      await agent.resetIsolateForTest().catch(() => {});
      agent = await getAgentByName(env.SlowStreamAgent, room);
      ws = await connect();
      await expect
        .poll(async () => (await stored()).length, { timeout: 15_000 })
        .toBe(list.length + 2);
      await agent.waitForIdleForTest();
      // The recovered turn ended with its whole reply: both chunks. (A
      // tab that comes back after the turn ended is told nothing more, so
      // no frame is waited for.)
      const reply = JSON.stringify((await stored()).at(-1));
      expect(reply).toContain("chunk-0");
      expect(reply).toContain("chunk-1");
    } else if (event === "stale-list") {
      // The agent's list is made to differ from the stored chat in a
      // message's content, the ids the same; then something drops trust.
      const stale = (await stored()).map((message, i) =>
        i === 0
          ? { ...message, parts: [{ type: "text", text: "never stored" }] }
          : message
      );
      await runInDurableObject(
        env.SlowStreamAgent.get(env.SlowStreamAgent.idFromName(room)),
        (instance) => {
          (instance as unknown as { messages: ChatMessage[] }).messages =
            stale as ChatMessage[];
        }
      );
      const stops = await agent.handledMessageCountForTest(
        MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
      );
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
          id: "no-such-request"
        })
      );
      await expect
        .poll(() =>
          agent.handledMessageCountForTest(
            MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
          )
        )
        .toBeGreaterThan(stops);
    } else if (event === "restart") {
      // The object is evicted: the next thing it does is start again and
      // read its messages.
      ws.close(1000);
      await evictDurableObject(
        env.SlowStreamAgent.get(env.SlowStreamAgent.idFromName(room))
      );
      agent = await getAgentByName(env.SlowStreamAgent, room);
      ws = await connect();
    } else if (event === "persist") {
      // The app stores a message itself, outside a turn.
      const list = await stored();
      await agent.persistMessages([
        ...list,
        {
          id: "user-by-app",
          role: "user",
          parts: [{ type: "text", text: "by the app" }]
        }
      ]);
    } else if (event === "tool-answer") {
      // A tab's answer for a call the chat does not hold.
      const answers = await agent.handledMessageCountForTest(
        MessageType.CF_AGENT_TOOL_RESULT
      );
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "no-such-call",
          toolName: "testTool",
          output: { ok: true },
          autoContinue: false
        })
      );
      await expect
        .poll(() =>
          agent.handledMessageCountForTest(MessageType.CF_AGENT_TOOL_RESULT)
        )
        .toBeGreaterThan(answers);
    }
    // The tab's list for the measured turn, read before the count starts.
    const held = await stored();
    if (event === undefined) expect(held).toHaveLength(before * 2);

    // Count the session's reads of stored messages from here.
    const stub = env.SlowStreamAgent.get(env.SlowStreamAgent.idFromName(room));
    await runInDurableObject(stub, (instance) => {
      const reads: Reads = {
        getHistory: 0,
        getRecentHistory: 0,
        getMessage: 0,
        internal_storedPathRows: 0,
        internal_latestLeafId: 0,
        internal_messagesById: 0,
        tasksWait: 0
      };
      // SAFETY: the test wraps the session handle the agent's turns use.
      const session = (
        instance as unknown as {
          sessions: {
            session(): Record<keyof Reads, (...a: unknown[]) => unknown>;
          };
          readsForTest?: Reads;
        }
      ).sessions.session();
      // SAFETY: the same wrap, of the agent's Tasks.
      const tasks = (
        instance as unknown as {
          tasks: { wait: (...a: unknown[]) => unknown };
        }
      ).tasks;
      const wait = tasks.wait.bind(tasks);
      tasks.wait = (...args: unknown[]) => {
        reads.tasksWait++;
        return wait(...args);
      };
      for (const name of (Object.keys(reads) as (keyof Reads)[]).filter(
        (key) => key !== "tasksWait"
      )) {
        const original = session[name].bind(session);
        session[name] = (...args: unknown[]) => {
          reads[name]++;
          return original(...args);
        };
      }
      (instance as unknown as { readsForTest?: Reads }).readsForTest = reads;
    });
    if (kind === "question") {
      await turn(ws, seen, agent, before + 1, held);
    } else {
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "regenerate",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: held.slice(0, -1),
              trigger: "regenerate-message",
              format: "plaintext",
              chunkCount: 1,
              chunkDelayMs: 0
            })
          }
        })
      );
      await expect
        .poll(() =>
          seen.some(
            (m) =>
              isUseChatResponseMessage(m) && m.id === "regenerate" && m.done
          )
        )
        .toBe(true);
      await agent.waitForIdleForTest();
    }
    ws.close(1000);
    const reads = await runInDurableObject(
      stub,
      (instance) =>
        ({
          ...(instance as unknown as { readsForTest: Reads }).readsForTest
        }) as Reads
    );
    // The turn ran: its question and its reply are stored (a regenerate
    // leaves as many messages as there were).
    expect(await stored()).toHaveLength(
      kind === "question" ? held.length + 2 : held.length
    );
    return {
      ...reads,
      messagesGiven: await agent.getLastContentSeenForTest()
    };
  }

  it("after a regenerate that stored no reply, the next turn gives the model the stored path", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
    const seen: OutgoingMessage[] = [];
    ws.addEventListener("message", (event) => {
      seen.push(JSON.parse(event.data as string) as OutgoingMessage);
    });
    const agent = await getAgentByName(env.SlowStreamAgent, room);
    const stored = async () =>
      (await agent.getPersistedMessages()) as ChatMessage[];
    const ended = (id: string) =>
      expect
        .poll(() =>
          seen.some((m) => isUseChatResponseMessage(m) && m.id === id && m.done)
        )
        .toBe(true);
    await turn(ws, seen, agent, 1, []);
    const [question] = await stored();

    // The reply is regenerated, and the regeneration is stopped before the
    // model answers: it stores no reply.
    await agent.holdNextResponseForTest();
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "regenerate",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [question],
            trigger: "regenerate-message",
            format: "plaintext",
            chunkCount: 1,
            chunkDelayMs: 0
          })
        }
      })
    );
    await expect.poll(() => agent.isResponseHeldForTest()).toBe(true);
    // The stop is handled before the model is let go: it cannot answer
    // first.
    const stops = await agent.handledMessageCountForTest(
      MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
    );
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
        id: "regenerate"
      })
    );
    await expect
      .poll(() =>
        agent.handledMessageCountForTest(
          MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
        )
      )
      .toBeGreaterThan(stops);
    await agent.releaseResponseForTest();
    await ended("regenerate");
    await agent.waitForIdleForTest();
    // The regeneration stored no reply: the old one is still the last.
    const kept = await stored();
    expect(kept.map((message) => message.role)).toEqual(["user", "assistant"]);

    // The next question: the model is given the stored path it ends.
    await turn(ws, seen, agent, 2, await stored());
    const path = (await stored()).map((message) => message.id);
    expect(path).toEqual([
      ...kept.map((message) => message.id),
      "user-2",
      expect.any(String)
    ]);
    expect((await agent.getTranscriptsSeenForTest()).at(-1)).toEqual(
      path.slice(0, -1)
    );
    ws.close(1000);
  });

  it("a regenerate after 12 turns reads no more stored messages than one after 2, and no transcript", async () => {
    const short = await readsOfTurnAfter(2, undefined, "regenerate");
    const long = await readsOfTurnAfter(12, undefined, "regenerate");
    // The messages up to the regenerated question are the held ones: the
    // stored path is not read for the model, nor to learn whether a newer
    // question overtook the regenerate.
    expect([long.getHistory, long.getRecentHistory]).toEqual([0, 0]);
    expect({ ...long, messagesGiven: "" }).toEqual({
      ...short,
      messagesGiven: ""
    });
  });

  // The held messages stand in for the stored chat only from the end of a
  // plain turn that ended cleanly until the next thing that is not one:
  // then the stored chat is read again, which is always right.
  for (const event of [
    "stop",
    "clear",
    "tool-answer",
    "stop-of-nothing",
    "error",
    "tool-answer-mid-turn",
    "persist",
    "in-band-error",
    "reset-mid-turn"
  ] as const) {
    it(`the turn after ${event} reads the stored chat again, and each message its tab sent back`, async () => {
      // After three plain turns the next reads nothing of the transcript…
      const plain = await readsOfTurnAfter(3);
      expect(plain.getRecentHistory).toBe(0);
      // …but not after this: the transcript is read from storage, and so
      // is every message the tab's list holds.
      const after = await readsOfTurnAfter(3, event);
      expect(after.getRecentHistory).toBe(1);
      // What the tab sent back is compared with the stored messages in
      // one read, however long the chat: never a read a message.
      if (event !== "clear") {
        const longer = await readsOfTurnAfter(9, event);
        for (const reads of [after, longer]) {
          expect(reads.getMessage).toBe(plain.getMessage);
          expect(reads.internal_messagesById).toBe(1);
        }
      }
    });
  }

  // A turn that read the stored chat and ended cleanly, and a start that
  // has just read it, leave the held messages trusted.
  for (const event of ["regenerate", "restart"] as const) {
    it(`the turn after ${event} reads no more than a plain turn does`, async () => {
      const plain = await readsOfTurnAfter(3);
      const after = await readsOfTurnAfter(3, event);
      expect(after.getRecentHistory).toBe(0);
      expect(after.getMessage).toBe(plain.getMessage);
      expect(after.internal_messagesById).toBe(plain.internal_messagesById);
    });
  }

  it("a list that differs from the stored chat in content, once untrusted, is not what the app is given", async () => {
    const reads = await readsOfTurnAfter(3, "stale-list");
    expect(reads.getRecentHistory).toBe(1);
    expect(reads.messagesGiven).not.toContain("never stored");
    expect(reads.messagesGiven).toContain("question 1");
  });

  it("the turn after a reply stored with a client tool call still open reads the stored chat", async () => {
    for (const [openCall, expected] of [
      [false, 0],
      [true, 1]
    ] as const) {
      const room = crypto.randomUUID();
      const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
      const seen: OutgoingMessage[] = [];
      ws.addEventListener("message", (event) => {
        seen.push(JSON.parse(event.data as string) as OutgoingMessage);
      });
      const agent = await getAgentByName(env.TestChatAgent, room);
      const stored = async () =>
        (await agent.getPersistedMessages()) as ChatMessage[];
      const ask = async (n: number, body: Record<string, unknown> = {}) => {
        ws.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
            id: `req-${n}`,
            init: {
              method: "POST",
              body: JSON.stringify({
                messages: [
                  ...(await stored()),
                  {
                    id: `user-${n}`,
                    role: "user",
                    parts: [{ type: "text", text: `question ${n}` }]
                  }
                ],
                ...body
              })
            }
          })
        );
        await expect
          .poll(() =>
            seen.some(
              (m) =>
                isUseChatResponseMessage(m) && m.id === `req-${n}` && m.done
            )
          )
          .toBe(true);
        await agent.waitForIdleForTest();
      };
      await ask(1);
      await ask(2);
      await ask(3, openCall ? { clientToolCall: true } : {});
      const stub = env.TestChatAgent.get(env.TestChatAgent.idFromName(room));
      await runInDurableObject(stub, (instance) => {
        // SAFETY: the test wraps the session handle the agent's turns use.
        const target = instance as unknown as {
          sessions: {
            session(): {
              getRecentHistory: (...a: unknown[]) => unknown;
            };
          };
          recentReadsForTest?: number;
        };
        const session = target.sessions.session();
        const original = session.getRecentHistory.bind(session);
        target.recentReadsForTest = 0;
        session.getRecentHistory = (...args: unknown[]) => {
          target.recentReadsForTest = (target.recentReadsForTest ?? 0) + 1;
          return original(...args);
        };
      });
      await ask(4);
      ws.close(1000);
      expect(
        await runInDurableObject(
          stub,
          (instance) =>
            (instance as unknown as { recentReadsForTest: number })
              .recentReadsForTest
        )
      ).toBe(expected);
    }
  });

  it("a list longer than one batch is compared in two reads, and every message of it", async () => {
    // 66 stored messages and the new question: one batch of 64, one of 3.
    const reads = await readsOfTurnAfter(33, "stop-of-nothing");
    expect(reads.internal_messagesById).toBe(2);
    expect(reads.getMessage).toBe((await readsOfTurnAfter(3)).getMessage);
  });

  it("an edit on each side of a batch's end is stored", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
    const seen: OutgoingMessage[] = [];
    ws.addEventListener("message", (event) => {
      seen.push(JSON.parse(event.data as string) as OutgoingMessage);
    });
    const agent = await getAgentByName(env.SlowStreamAgent, room);
    const stored = async () =>
      (await agent.getPersistedMessages()) as ChatMessage[];
    for (let n = 1; n <= 33; n++) {
      await turn(ws, seen, agent, n, await stored());
    }
    // Something drops trust, so the whole list is compared with storage.
    await agent.persistMessages(await stored());
    const list = await stored();
    expect(list).toHaveLength(66);
    const edit = (message: ChatMessage, text: string): ChatMessage => ({
      ...message,
      parts: [{ type: "text" as const, text }]
    });
    // The first batch is the first 64 messages. A question in it and the
    // first question of the second batch are edited.
    const sent = list.map((message, i) =>
      i === 62
        ? edit(message, "in the first batch")
        : i === 64
          ? edit(message, "in the second batch")
          : message
    );
    await agent.saveMessages([
      ...sent,
      {
        id: "user-by-app",
        role: "user",
        parts: [{ type: "text", text: "and now this" }]
      }
    ]);
    await agent.waitForIdleForTest();
    ws.close(1000);
    const after = await stored();
    expect(after[62]).toEqual(sent[62]);
    expect(after[64]).toEqual(sent[64]);
    expect(after.slice(0, 62)).toEqual(list.slice(0, 62));
  });

  // A list the app submits may change any message, not only the end.
  for (const trusted of [true, false]) {
    it(`an older message edited in a list the app submits is stored (${trusted ? "after a plain turn" : "after a stop"})`, async () => {
      const room = crypto.randomUUID();
      const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
      const seen: OutgoingMessage[] = [];
      ws.addEventListener("message", (event) => {
        seen.push(JSON.parse(event.data as string) as OutgoingMessage);
      });
      const agent = await getAgentByName(env.SlowStreamAgent, room);
      const stored = async () =>
        (await agent.getPersistedMessages()) as ChatMessage[];
      for (let n = 1; n <= 4; n++) {
        await turn(ws, seen, agent, n, await stored());
      }
      if (!trusted) {
        const stops = await agent.handledMessageCountForTest(
          MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
        );
        ws.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
            id: "no-such-request"
          })
        );
        await expect
          .poll(() =>
            agent.handledMessageCountForTest(
              MessageType.CF_AGENT_CHAT_REQUEST_CANCEL
            )
          )
          .toBeGreaterThan(stops);
      }
      const list = await stored();
      expect(list).toHaveLength(8);
      const edited = {
        ...list[0],
        parts: [
          { type: "text" as const, text: "the first question, corrected" }
        ]
      };
      await agent.saveMessages([
        edited,
        ...list.slice(1),
        {
          id: "user-by-app",
          role: "user",
          parts: [{ type: "text", text: "and now this" }]
        }
      ]);
      await agent.waitForIdleForTest();
      ws.close(1000);
      expect((await stored())[0]).toEqual(edited);
    });
  }

  it("a tab's turn waits on its run once: for the hook that hears of its reply", async () => {
    // Each wait reads the run's row. Accepting the request adds none.
    expect((await readsOfTurnAfter(3)).tasksWait).toBe(1);
  });

  it("a turn after 12 turns reads no more stored messages than a turn after 2", async () => {
    const short = await readsOfTurnAfter(2);
    const long = await readsOfTurnAfter(12);
    // Neither reads the transcript back for the model.
    expect([long.getHistory, long.getRecentHistory]).toEqual([0, 0]);
    expect({ ...long, messagesGiven: "" }).toEqual({
      ...short,
      messagesGiven: ""
    });
  });
});
