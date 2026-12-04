import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage as ChatMessage } from "ai";
import { MessageType, type OutgoingMessage } from "../types";
import { connectChatWS, isUseChatResponseMessage } from "./test-utils";

type Reads = {
  getHistory: number;
  getRecentHistory: number;
  getMessage: number;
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
  type Event = "stop" | "clear" | "tool-answer";

  /**
   * The stored-message reads of one turn made after `before` turns and,
   * when given, after `event`.
   */
  async function readsOfTurnAfter(
    before: number,
    event?: Event
  ): Promise<Reads> {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${room}`);
    const seen: OutgoingMessage[] = [];
    ws.addEventListener("message", (event) => {
      seen.push(JSON.parse(event.data as string) as OutgoingMessage);
    });
    const agent = await getAgentByName(env.SlowStreamAgent, room);
    const stored = async () =>
      (await agent.getPersistedMessages()) as ChatMessage[];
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
        getMessage: 0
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
      for (const name of Object.keys(reads) as (keyof Reads)[]) {
        const original = session[name].bind(session);
        session[name] = (...args: unknown[]) => {
          reads[name]++;
          return original(...args);
        };
      }
      (instance as unknown as { readsForTest?: Reads }).readsForTest = reads;
    });
    await turn(ws, seen, agent, before + 1, held);
    ws.close(1000);
    const reads = await runInDurableObject(
      stub,
      (instance) =>
        ({
          ...(instance as unknown as { readsForTest: Reads }).readsForTest
        }) as Reads
    );
    // The turn ran: its question and its reply are stored.
    expect(await stored()).toHaveLength(held.length + 2);
    return reads;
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
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
        id: "regenerate"
      })
    );
    await agent.releaseResponseForTest();
    await ended("regenerate");
    await agent.waitForIdleForTest();

    // The next question: the model is given the stored path it ends.
    await turn(ws, seen, agent, 2, await stored());
    const path = (await stored()).map((message) => message.id);
    expect((await agent.getTranscriptsSeenForTest()).at(-1)).toEqual(
      path.slice(0, -1)
    );
    ws.close(1000);
  });

  // The held messages stand in for the stored chat only from the end of a
  // plain turn that ended cleanly until the next thing that is not one:
  // then the stored chat is read again, which is always right.
  for (const event of ["stop", "clear", "tool-answer"] as const) {
    it(`the turn after a ${event} reads the stored chat again`, async () => {
      // After three plain turns the next reads nothing of the transcript…
      expect((await readsOfTurnAfter(3)).getRecentHistory).toBe(0);
      // …but not after this.
      expect((await readsOfTurnAfter(3, event)).getRecentHistory).toBe(1);
    });
  }

  it("the first turn of an object that just started reads the stored chat", async () => {
    expect((await readsOfTurnAfter(0)).getRecentHistory).toBe(1);
  });

  it("a turn after 12 turns reads no more stored messages than a turn after 2", async () => {
    const short = await readsOfTurnAfter(2);
    const long = await readsOfTurnAfter(12);
    // Neither reads the transcript back for the model.
    expect([long.getHistory, long.getRecentHistory]).toEqual([0, 0]);
    expect(long).toEqual(short);
  });
});
