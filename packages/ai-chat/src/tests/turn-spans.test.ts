import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { SlowStreamAgent } from "./worker";
import { MessageType, type OutgoingMessage } from "../types";
import { connectChatWS, isUseChatResponseMessage } from "./test-utils";

/**
 * The spans of a chat turn: the grouping spans the chat module opens
 * through the agent's own helper, and the turn's `invoke_agent` span.
 */
describe("AIChatAgent turn spans", () => {
  async function room() {
    const name = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/slow-stream-agent/${name}`);
    const seen: OutgoingMessage[] = [];
    ws.addEventListener("message", (event) => {
      seen.push(JSON.parse(event.data as string) as OutgoingMessage);
    });
    const agent = await getAgentByName(env.SlowStreamAgent, name);
    const send = (id: string, body: Record<string, unknown> = {}) =>
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: `user-${id}`,
                  role: "user",
                  parts: [{ type: "text", text: `question ${id}` }]
                }
              ],
              format: "plaintext",
              chunkCount: 2,
              chunkDelayMs: 0,
              ...body
            })
          }
        })
      );
    const ended = (id: string) =>
      expect
        .poll(() =>
          seen.some((m) => isUseChatResponseMessage(m) && m.id === id && m.done)
        )
        .toBe(true);
    return { name, ws, agent, send, ended };
  }

  it("a tab's turn has its grouping spans, and one invoke_agent under its chat_turn that ends with the reply", async () => {
    const { name, ws, agent, send, ended } = await room();
    send("one");
    await ended("one");
    await agent.waitForIdleForTest();
    ws.close(1000);

    const grouping = (await agent.groupingSpansForTest()).filter(
      (span) => span.attributes["cloudflare.agents.turn.request_id"] === "one"
    );
    expect(grouping.map((span) => [span.name, span.under])).toEqual([
      ["chat_interaction", undefined],
      ["chat_turn", undefined],
      ["persist_incoming_messages", "chat_turn"],
      // This agent waits for its MCP connections before the app is asked.
      ["prepare_chat_context", "chat_turn"],
      ["persist_chat_result", "chat_turn"]
    ]);
    for (const span of grouping.slice(1)) {
      expect(span.attributes).toMatchObject({
        "cloudflare.agents.component": "ai_chat",
        "cloudflare.agents.turn.request_id": "one",
        "cloudflare.agents.turn.trigger": "submit-message",
        "cloudflare.agents.turn.admission": "queue"
      });
    }

    const operations = await agent.operationSpansForTest();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({
      name: "invoke_agent SlowStreamAgent",
      under: "chat_turn",
      ended: true,
      failed: false
    });
    expect(operations[0].attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "SlowStreamAgent",
      "gen_ai.agent.id": name,
      "gen_ai.conversation.id": name,
      "cloudflare.agents.turn.request_id": "one",
      "cloudflare.agents.turn.trigger": "submit-message",
      "cloudflare.agents.turn.admission": "queue",
      "cloudflare.agents.turn.continuation": false
    });
    expect(operations[0].attributes["cloudflare.agents.canceled"]).toBe(
      undefined
    );
  });

  it("an agent with tracing set exports its turn's invoke_agent span through OTLP", async () => {
    const { ws, agent, send, ended } = await room();
    await agent.enableOtlpTracingForTest();
    send("otlp");
    await ended("otlp");
    await agent.waitForIdleForTest();
    ws.close(1000);

    await expect
      .poll(async () => (await agent.otlpSpansForTest()).length)
      .toBeGreaterThan(0);
    const spans = await agent.otlpSpansForTest();
    const operations = spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    expect(operations).toHaveLength(1);
    expect(operations[0]?.parentSpanId).toBeUndefined();
    expect(operations[0]).toMatchObject({
      name: "invoke_agent SlowStreamAgent",
      resource: { "service.name": "agents" },
      scope: "agents/observability/ai",
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "SlowStreamAgent",
        "cloudflare.agents.turn.request_id": "otlp"
      }
    });
    expect(
      operations[0]?.attributes["cloudflare.agents.span.truncated"]
    ).toBeUndefined();
  });

  it("an agent with a tracing config object exports its turn's invoke_agent span through OTLP", async () => {
    const { ws, agent, send, ended } = await room();
    await agent.enableOtlpTracingConfigForTest();
    send("otlp-config");
    await ended("otlp-config");
    await agent.waitForIdleForTest();
    ws.close(1000);

    await expect
      .poll(async () => (await agent.otlpSpansForTest()).length)
      .toBeGreaterThan(0);
    const operations = (await agent.otlpSpansForTest()).filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    expect(operations).toHaveLength(1);
    expect(operations[0]?.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "SlowStreamAgent",
      "cloudflare.agents.turn.request_id": "otlp-config"
    });
  });

  it("a wrapped call with the same tracing config joins the turn's invoke_agent in its trace", async () => {
    const { ws, agent, send, ended } = await room();
    await agent.enableOtlpTracingConfigForTest("support");
    send("wrapped-config", { wrappedCall: true });
    await ended("wrapped-config");
    await agent.waitForIdleForTest();
    ws.close(1000);

    await expect
      .poll(async () => (await agent.otlpSpansForTest()).length)
      .toBeGreaterThan(0);
    const spans = await agent.otlpSpansForTest();
    const operations = spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    expect(operations).toHaveLength(1);
    const [operation] = operations;
    expect(operation?.name).toBe("invoke_agent support");
    expect(operation?.attributes).toMatchObject({
      "gen_ai.agent.name": "support",
      "gen_ai.request.model": "test-model",
      "gen_ai.usage.input_tokens": 4,
      "gen_ai.usage.output_tokens": 2,
      "cloudflare.agents.turn.request_id": "wrapped-config"
    });
    const chats = spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(chats).toHaveLength(1);
    expect(chats[0]?.parentSpanId).toBe(operation?.spanId);
    expect(chats[0]?.traceId).toBe(operation?.traceId);
    for (const key of [
      "gen_ai.agent.name",
      "gen_ai.agent.id",
      "gen_ai.conversation.id"
    ]) {
      expect(operation?.attributes[key]).toBeTypeOf("string");
      expect(chats[0]?.attributes[key]).toBe(operation?.attributes[key]);
    }
  });

  it("a wrapped AI SDK call the app makes joins the turn's invoke_agent: one span, with the call's model and usage", async () => {
    const { ws, agent, send, ended } = await room();
    send("wrapped", { wrappedCall: true });
    await ended("wrapped");
    await agent.waitForIdleForTest();
    ws.close(1000);
    const operations = (await agent.operationSpansForTest()).filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    // The wrapped call opened no operation span of its own (it would be
    // recorded by the same tracer only if it were given it; what shows
    // that it joined is its model and usage on the turn's span).
    expect(operations).toHaveLength(1);
    expect(operations[0].attributes).toMatchObject({
      "gen_ai.request.model": "test-model",
      "gen_ai.usage.input_tokens": 4,
      "gen_ai.usage.output_tokens": 2,
      "cloudflare.agents.turn.request_id": "wrapped"
    });
  });

  it("a regenerate and a continuation say so on their spans", async () => {
    const { ws, agent, send, ended } = await room();
    send("one");
    await ended("one");
    await agent.waitForIdleForTest();
    const stored = (await agent.getPersistedMessages()) as { id: string }[];
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "again",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: stored.slice(0, -1),
            trigger: "regenerate-message",
            format: "plaintext",
            chunkCount: 2,
            chunkDelayMs: 0
          })
        }
      })
    );
    await ended("again");
    await agent.waitForIdleForTest();
    // SAFETY: the agent's own method, reached over the test's stub.
    await (
      agent as unknown as { continueLastTurn(): Promise<unknown> }
    ).continueLastTurn();
    await agent.waitForIdleForTest();
    ws.close(1000);
    const operations = await agent.operationSpansForTest();
    expect(
      operations.map((span) => [
        span.attributes["cloudflare.agents.turn.trigger"],
        span.attributes["cloudflare.agents.turn.continuation"]
      ])
    ).toEqual([
      ["submit-message", false],
      ["regenerate-message", false],
      ["server", true]
    ]);
    for (const span of operations) expect(span.ended).toBe(true);
  });

  it("a turn recovered after a reset has its attempt on its chat_turn, and its own invoke_agent", async () => {
    const { name, ws, agent, send } = await room();
    await agent.holdStreamForTest("cut");
    send("cut");
    await expect.poll(() => agent.isStreamHeldForTest("cut")).toBe(true);
    await agent.resetIsolateForTest().catch(() => {});
    ws.close(1000);
    // The object starts again and recovers the turn.
    const back = await getAgentByName(env.SlowStreamAgent, name);
    await expect
      .poll(
        async () => ((await back.getPersistedMessages()) as unknown[]).length,
        {
          timeout: 15_000
        }
      )
      .toBe(2);
    await back.waitForIdleForTest();
    const turns = (await back.groupingSpansForTest()).filter(
      (span) => span.name === "chat_turn"
    );
    expect(turns).toHaveLength(1);
    expect(turns[0].attributes).toMatchObject({
      "cloudflare.agents.turn.request_id": "cut",
      "cloudflare.agents.turn.attempt": 2
    });
    const operations = await back.operationSpansForTest();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({
      under: "chat_turn",
      ended: true,
      failed: false
    });
  });

  it("a stop ends the turn's invoke_agent at the stop, cancelled, with its attributes", async () => {
    const { ws, agent, send, ended } = await room();
    await agent.holdStreamForTest("held");
    send("held");
    await expect.poll(() => agent.isStreamHeldForTest("held")).toBe(true);
    // The reply is still streaming: the span is open.
    expect((await agent.operationSpansForTest())[0]).toMatchObject({
      ended: false
    });
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
        id: "held"
      })
    );
    await expect
      .poll(async () => (await agent.operationSpansForTest())[0].ended)
      .toBe(true);
    await agent.releaseStreamForTest("held");
    await ended("held");
    await agent.waitForIdleForTest();
    ws.close(1000);
    const operations = await agent.operationSpansForTest();
    expect(operations).toHaveLength(1);
    expect(operations[0].attributes).toMatchObject({
      "cloudflare.agents.canceled": true,
      "cloudflare.agents.turn.request_id": "held",
      "gen_ai.agent.name": "SlowStreamAgent"
    });
  });

  // In a sub-agent the request's handler stays open until its turn ends
  // (so the turn's spans end inside it): the tab's next frames are still
  // handled meanwhile.
  // A turn runs in the tracing context of the request that asked for it,
  // but not on that tab's behalf: outside the app's `onChatMessage` call
  // the agent names no current connection, as before.
  it.each(["root", "sub-agent"] as const)(
    "the app's reply is made for the tab that asked while it is connected, and for no connection once it has closed (%s)",
    async (where) => {
      const parent = crypto.randomUUID();
      const kid = crypto.randomUUID();
      const path =
        where === "root" ? parent : `${parent}/sub/slow-stream-agent/${kid}`;
      const { ws } = await connectChatWS(`/agents/slow-stream-agent/${path}`);
      const seen: OutgoingMessage[] = [];
      ws.addEventListener("message", (event) => {
        seen.push(JSON.parse(event.data as string) as OutgoingMessage);
      });
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "slow",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "user-slow",
                  role: "user",
                  parts: [{ type: "text", text: "take your time" }]
                }
              ],
              format: "plaintext",
              chunkCount: 12,
              chunkDelayMs: 100
            })
          }
        })
      );
      // Some of the reply has streamed; the tab then goes away.
      await expect
        .poll(
          () =>
            seen.filter((m) => isUseChatResponseMessage(m) && m.id === "slow")
              .length
        )
        .toBeGreaterThan(2);
      ws.close(1000);
      const root = await getAgentByName(env.SlowStreamAgent, parent);
      const agent =
        where === "root"
          ? root
          : await getSubAgentByName(root, SlowStreamAgent, kid);
      await expect
        .poll(
          async () =>
            ((await agent.getPersistedMessages()) as unknown[]).length,
          { timeout: 10_000 }
        )
        .toBe(2);
      const named = (await agent.connectionInStreamForTest()).slow ?? [];
      expect(named).toHaveLength(12);
      // The tab's connection at first, none at the end, and never the tab
      // again once it was none.
      expect(named[0]).not.toBe("none");
      expect(named.at(-1)).toBe("none");
      const gone = named.indexOf("none");
      expect(new Set(named.slice(0, gone))).toEqual(new Set([named[0]]));
      expect(new Set(named.slice(gone))).toEqual(new Set(["none"]));
    }
  );

  // `_pk` is client-supplied, so a socket that comes back under the same id
  // may be anyone's: the reply is made for the socket that asked.
  it("a tab that comes back under the same id while the reply is made is not named, by its new socket or by the closed one", async () => {
    const name = crypto.randomUUID();
    const path = `/agents/slow-stream-agent/${name}?_pk=tab-one`;
    const { ws } = await connectChatWS(path);
    const seen: OutgoingMessage[] = [];
    ws.addEventListener("message", (event) => {
      seen.push(JSON.parse(event.data as string) as OutgoingMessage);
    });
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "slow",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "user-slow",
                role: "user",
                parts: [{ type: "text", text: "take your time" }]
              }
            ],
            format: "plaintext",
            chunkCount: 12,
            chunkDelayMs: 100
          })
        }
      })
    );
    await expect
      .poll(
        () =>
          seen.filter((m) => isUseChatResponseMessage(m) && m.id === "slow")
            .length
      )
      .toBeGreaterThan(2);
    ws.close(1000);
    // The same tab, back at once on a new socket.
    const back = await connectChatWS(path);
    const agent = await getAgentByName(env.SlowStreamAgent, name);
    await expect
      .poll(
        async () => ((await agent.getPersistedMessages()) as unknown[]).length,
        { timeout: 10_000 }
      )
      .toBe(2);
    back.ws.close(1000);
    const named = (await agent.connectionInStreamForTest()).slow ?? [];
    expect(named).toHaveLength(12);
    // The tab at first, none once it has gone (its new socket included),
    // and never its closed socket.
    expect(named[0]).toBe("tab-one");
    expect(named.at(-1)).toBe("none");
    const gone = named.indexOf("none");
    expect(new Set(named.slice(gone))).toEqual(new Set(["none"]));
    expect(named.filter((entry) => entry.includes("(closed)"))).toEqual([]);
  });

  it("a tab's turn names no current connection in its own steps", async () => {
    const { ws, agent, send, ended } = await room();
    send("one");
    await ended("one");
    await agent.waitForIdleForTest();
    ws.close(1000);
    const named = await agent.connectionAtStoreForTest();
    expect(named.length).toBeGreaterThan(0);
    expect(new Set(named)).toEqual(new Set(["none"]));
  });

  it.each(["root", "sub-agent"] as const)(
    "a stop sent on the same socket while the reply streams ends the request at once (%s)",
    async (where) => {
      const parent = crypto.randomUUID();
      const path =
        where === "root"
          ? parent
          : `${parent}/sub/slow-stream-agent/${crypto.randomUUID()}`;
      const { ws } = await connectChatWS(`/agents/slow-stream-agent/${path}`);
      const seen: OutgoingMessage[] = [];
      ws.addEventListener("message", (event) => {
        seen.push(JSON.parse(event.data as string) as OutgoingMessage);
      });
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "long",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "user-long",
                  role: "user",
                  parts: [{ type: "text", text: "a long one" }]
                }
              ],
              format: "plaintext",
              useAbortSignal: true,
              // Ten minutes of reply, unless it is stopped.
              chunkCount: 6000,
              chunkDelayMs: 100
            })
          }
        })
      );
      const ofRequest = () =>
        seen.filter((m) => isUseChatResponseMessage(m) && m.id === "long");
      await expect.poll(() => ofRequest().length).toBeGreaterThan(0);
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
          id: "long"
        })
      );
      await expect
        .poll(() =>
          ofRequest().some((m) => isUseChatResponseMessage(m) && m.done)
        )
        .toBe(true);
      ws.close(1000);
    }
  );

  it.each(["root", "sub-agent"] as const)(
    "a request that waits behind a streaming turn is shown to the other tab while that turn still streams (%s)",
    async (where) => {
      const parent = crypto.randomUUID();
      const path =
        where === "root"
          ? parent
          : `${parent}/sub/slow-stream-agent/${crypto.randomUUID()}`;
      const tabA = (await connectChatWS(`/agents/slow-stream-agent/${path}`))
        .ws;
      const tabB = (await connectChatWS(`/agents/slow-stream-agent/${path}`))
        .ws;
      const seenA: (OutgoingMessage & { queuedMessageIds?: string[] })[] = [];
      tabA.addEventListener("message", (event) => {
        seenA.push(JSON.parse(event.data as string) as OutgoingMessage);
      });
      const request = (
        ws: WebSocket,
        id: string,
        ids: string[],
        body: Record<string, unknown>
      ) =>
        ws.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
            id,
            init: {
              method: "POST",
              body: JSON.stringify({
                messages: ids.map((messageId) => ({
                  id: messageId,
                  role: "user",
                  parts: [{ type: "text", text: messageId }]
                })),
                format: "plaintext",
                useAbortSignal: true,
                ...body
              })
            }
          })
        );
      // Ten minutes of reply, unless it is stopped.
      request(tabA, "first", ["u1"], { chunkCount: 6000, chunkDelayMs: 100 });
      const firstFrames = () =>
        seenA.filter((m) => isUseChatResponseMessage(m) && m.id === "first");
      await expect.poll(() => firstFrames().length).toBeGreaterThan(0);
      request(tabB, "second", ["u1", "u2"], { chunkCount: 1, chunkDelayMs: 0 });
      await expect
        .poll(() => seenA.some((m) => m.queuedMessageIds?.includes("u2")))
        .toBe(true);
      // The first turn has not ended.
      expect(
        firstFrames().some((m) => isUseChatResponseMessage(m) && m.done)
      ).toBe(false);
      if (where === "root") {
        // The first turn is stopped; the second then runs, inside the
        // handling of the request that asked for it, not of the first
        // (whose handler is over by then, and what the turn traced would
        // be cut off with it).
        const agent = await getAgentByName(env.SlowStreamAgent, parent);
        tabA.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
            id: "first"
          })
        );
        await expect
          .poll(async () => (await agent.frameOfRequestForTest()).second)
          .toBe("second");
        expect((await agent.frameOfRequestForTest()).first).toBe("first");
      }
      for (const id of ["first", "second"]) {
        tabA.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
            id
          })
        );
      }
      await expect
        .poll(() =>
          firstFrames().some((m) => isUseChatResponseMessage(m) && m.done)
        )
        .toBe(true);
      tabA.close(1000);
      tabB.close(1000);
    }
  );

  it("a reply that carries the provider's error ends its invoke_agent as failed, not cancelled", async () => {
    const { ws, agent, send, ended } = await room();
    send("refused", {
      format: "sse",
      streamError: "the provider refused",
      errorAfterChunks: 2
    });
    await ended("refused");
    await agent.waitForIdleForTest();
    ws.close(1000);
    const operations = await agent.operationSpansForTest();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ ended: true, failed: true });
    expect(operations[0].attributes["cloudflare.agents.canceled"]).toBe(
      undefined
    );
  });

  it("a reply whose stream fails ends its invoke_agent as failed", async () => {
    const { ws, agent, send, ended } = await room();
    send("failed", { throwError: true, chunkCount: 4 });
    await ended("failed");
    await agent.waitForIdleForTest();
    ws.close(1000);
    const operations = await agent.operationSpansForTest();
    expect(operations.length).toBeGreaterThan(0);
    for (const span of operations) expect(span.ended).toBe(true);
    expect(operations[0].failed).toBe(true);
  });
});
