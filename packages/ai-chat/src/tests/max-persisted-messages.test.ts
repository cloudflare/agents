import { env } from "cloudflare:workers";
import { describe, it, expect } from "vitest";
import type { UIMessage as ChatMessage } from "ai";
import { connectChatWS, socketBarrier } from "./test-utils";
import { getAgentByName } from "agents";

describe("maxPersistedMessages", () => {
  it("does not limit messages when maxPersistedMessages is undefined", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    // Default: no limit
    const messages: ChatMessage[] = Array.from({ length: 20 }, (_, i) => ({
      id: `msg-nolimit-${i}`,
      role: "user" as const,
      parts: [{ type: "text" as const, text: `Message ${i}` }]
    }));

    await agentStub.persistMessages(messages);

    const count = await agentStub.getMessageCount();
    expect(count).toBe(20);

    ws.close(1000);
  });

  it("deletes oldest messages when count exceeds limit", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    // Set limit to 5
    await agentStub.setMaxPersistedMessages(5);

    // Persist 10 messages
    const messages: ChatMessage[] = Array.from({ length: 10 }, (_, i) => ({
      id: `msg-limit-${i}`,
      role: "user" as const,
      parts: [{ type: "text" as const, text: `Message ${i}` }]
    }));

    await agentStub.persistMessages(messages);

    // Should have exactly 5 messages
    const count = await agentStub.getMessageCount();
    expect(count).toBe(5);

    // The kept messages should be the most recent 5
    const persisted = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(persisted.length).toBe(5);
    expect(persisted[0].id).toBe("msg-limit-5");
    expect(persisted[4].id).toBe("msg-limit-9");

    ws.close(1000);
  });

  it("keeps all messages when count is under the limit", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    await agentStub.setMaxPersistedMessages(100);

    const messages: ChatMessage[] = Array.from({ length: 5 }, (_, i) => ({
      id: `msg-under-${i}`,
      role: "user" as const,
      parts: [{ type: "text" as const, text: `Message ${i}` }]
    }));

    await agentStub.persistMessages(messages);

    const count = await agentStub.getMessageCount();
    expect(count).toBe(5);

    ws.close(1000);
  });

  it("enforces limit across multiple persist calls", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    await agentStub.setMaxPersistedMessages(4);

    // First batch: 3 messages
    await agentStub.persistMessages([
      {
        id: "batch1-1",
        role: "user",
        parts: [{ type: "text", text: "First" }]
      },
      {
        id: "batch1-2",
        role: "assistant",
        parts: [{ type: "text", text: "Response 1" }]
      },
      {
        id: "batch1-3",
        role: "user",
        parts: [{ type: "text", text: "Second" }]
      }
    ]);

    expect(await agentStub.getMessageCount()).toBe(3);

    // Second batch: adds 3 more (total would be 6, limit is 4)
    await agentStub.persistMessages([
      {
        id: "batch1-1",
        role: "user",
        parts: [{ type: "text", text: "First" }]
      },
      {
        id: "batch1-2",
        role: "assistant",
        parts: [{ type: "text", text: "Response 1" }]
      },
      {
        id: "batch1-3",
        role: "user",
        parts: [{ type: "text", text: "Second" }]
      },
      {
        id: "batch2-1",
        role: "assistant",
        parts: [{ type: "text", text: "Response 2" }]
      },
      {
        id: "batch2-2",
        role: "user",
        parts: [{ type: "text", text: "Third" }]
      },
      {
        id: "batch2-3",
        role: "assistant",
        parts: [{ type: "text", text: "Response 3" }]
      }
    ]);

    // Should be capped at 4
    expect(await agentStub.getMessageCount()).toBe(4);

    // The kept messages should be the most recent 4
    const persisted = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(persisted.map((m) => m.id)).toEqual([
      "batch1-3",
      "batch2-1",
      "batch2-2",
      "batch2-3"
    ]);

    ws.close(1000);
  });

  it("deletes more than 100 excess messages via batched IN deletes", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    // Limit of 5 with 250 persisted messages forces a single enforcement pass
    // to delete 245 rows — exceeding the SQLite 100 bound-parameter limit and
    // exercising the batched `DELETE ... WHERE id IN (...)` sub-batching.
    await agentStub.setMaxPersistedMessages(5);

    const messages: ChatMessage[] = Array.from({ length: 250 }, (_, i) => ({
      id: `msg-bulk-${i}`,
      role: "user" as const,
      parts: [{ type: "text" as const, text: `Message ${i}` }]
    }));

    await agentStub.persistMessages(messages);

    const count = await agentStub.getMessageCount();
    expect(count).toBe(5);

    const persisted = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(persisted.map((m) => m.id)).toEqual([
      "msg-bulk-245",
      "msg-bulk-246",
      "msg-bulk-247",
      "msg-bulk-248",
      "msg-bulk-249"
    ]);

    ws.close(1000);
  });

  it("a limit set after the agent was built holds for the replies its turns store", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const agentStub = await getAgentByName(env.TestChatAgent, room);
    // Set as an app sets it: a class field or an assignment in its
    // constructor, both after the base class was built.
    await agentStub.setMaxPersistedMessages(2);

    const ask = (id: string) =>
      new Promise<void>((resolve) => {
        const onMessage = (event: MessageEvent) => {
          const frame = JSON.parse(event.data as string) as {
            type?: string;
            id?: string;
            done?: boolean;
          };
          if (
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === id &&
            frame.done === true
          ) {
            ws.removeEventListener("message", onMessage);
            resolve();
          }
        };
        ws.addEventListener("message", onMessage);
        ws.send(
          JSON.stringify({
            type: "cf_agent_use_chat_request",
            id,
            init: {
              method: "POST",
              body: JSON.stringify({
                messages: [
                  {
                    id: `u-${id}`,
                    role: "user",
                    parts: [{ type: "text", text: `Question ${id}` }]
                  }
                ]
              })
            }
          })
        );
      });
    await ask("r1");
    await ask("r2");
    await ask("r3");
    // Three questions and three replies were stored by turns: the oldest
    // went after each reply.
    expect(await agentStub.getMessageCount()).toBe(2);
    ws.close(1000);
  });

  it("a tab that still shows trimmed messages does not bring them back on its next send", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const agentStub = await getAgentByName(env.TestChatAgent, room);
    await agentStub.setMaxPersistedMessages(4);

    // The tab keeps every message it ever showed, questions and replies,
    // and sends them all with each question, as a tab that was not
    // reloaded does.
    const shown: ChatMessage[] = [];
    const ask = (n: number) =>
      new Promise<void>((resolve) => {
        const id = `r${n}`;
        const question: ChatMessage = {
          id: `u${n}`,
          role: "user",
          parts: [{ type: "text", text: `Question ${n}` }]
        };
        shown.push(question);
        const onMessage = (event: MessageEvent) => {
          const frame = JSON.parse(event.data as string) as {
            type?: string;
            id?: string;
            done?: boolean;
          };
          if (
            frame.type === "cf_agent_use_chat_response" &&
            frame.id === id &&
            frame.done === true
          ) {
            ws.removeEventListener("message", onMessage);
            resolve();
          }
        };
        ws.addEventListener("message", onMessage);
        ws.send(
          JSON.stringify({
            type: "cf_agent_use_chat_request",
            id,
            init: {
              method: "POST",
              body: JSON.stringify({ messages: shown })
            }
          })
        );
      });
    for (const n of [1, 2, 3, 4]) {
      await ask(n);
      // The tab shows the reply too, and sends it back with the rest.
      const reply = ((await agentStub.getPersistedMessages()) as ChatMessage[])
        .filter((m) => m.role === "assistant")
        .at(-1);
      if (reply) shown.push(reply);
    }
    expect(shown.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant"
    ]);

    // The last two exchanges are kept, in order: the first one, which the
    // tab sent again with every question, is not back in place of them.
    const kept = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(kept.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
    expect(kept.filter((m) => m.role === "user").map((m) => m.id)).toEqual([
      "u3",
      "u4"
    ]);
    ws.close(1000);
  });

  it("can be disabled by setting to null", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    // Enable limit
    await agentStub.setMaxPersistedMessages(3);

    await agentStub.persistMessages(
      Array.from({ length: 5 }, (_, i) => ({
        id: `disable-${i}`,
        role: "user" as const,
        parts: [{ type: "text" as const, text: `Msg ${i}` }]
      }))
    );
    expect(await agentStub.getMessageCount()).toBe(3);

    // Disable limit
    await agentStub.setMaxPersistedMessages(null);

    // Add more messages -- should keep all now
    await agentStub.persistMessages(
      Array.from({ length: 8 }, (_, i) => ({
        id: `disable-after-${i}`,
        role: "user" as const,
        parts: [{ type: "text" as const, text: `Msg after ${i}` }]
      }))
    );

    // All 8 new + 3 remaining from before (but IDs overlap detection may differ)
    // The key assertion: count is more than 3 (limit was removed)
    expect(await agentStub.getMessageCount()).toBeGreaterThan(3);

    ws.close(1000);
  });
});

describe("hydrationByteBudget", () => {
  it("a budget set after the agent was built bounds the lists a turn sends the tabs", async () => {
    const room = crypto.randomUUID();
    const path = `/agents/test-chat-agent/${room}`;
    const { ws } = await connectChatWS(path);
    const agentStub = await getAgentByName(env.TestChatAgent, room);
    // A chat far larger than the budget: 60 messages of about 600 bytes.
    await agentStub.persistMessages(
      Array.from({ length: 60 }, (_, i) => ({
        id: `old-${i}`,
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        parts: [{ type: "text" as const, text: `${i} `.repeat(200) }]
      }))
    );
    await agentStub.setHydrationByteBudgetForTest(5_000);

    // Another tab watches: it is sent the list around the turn.
    const { ws: watcher } = await connectChatWS(path);
    const lists: Array<{ messages: unknown[]; bytes: number }> = [];
    const watched: unknown[] = [];
    watcher.addEventListener("message", (event: MessageEvent) => {
      const text = event.data as string;
      const frame = JSON.parse(text) as { type?: string; messages?: unknown[] };
      watched.push(frame);
      if (frame.type === "cf_agent_chat_messages" && frame.messages) {
        lists.push({ messages: frame.messages, bytes: text.length });
      }
    });
    const done = new Promise<void>((resolve) => {
      ws.addEventListener("message", (event: MessageEvent) => {
        const frame = JSON.parse(event.data as string) as {
          type?: string;
          id?: string;
          done?: boolean;
        };
        if (
          frame.type === "cf_agent_use_chat_response" &&
          frame.id === "r-budget" &&
          frame.done === true
        ) {
          resolve();
        }
      });
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "r-budget",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-budget",
                role: "user",
                parts: [{ type: "text", text: "And now?" }]
              }
            ]
          })
        }
      })
    );
    await done;
    await socketBarrier(watcher, watched);

    // The turn read the window, and each list it sent is that window: a
    // few messages, not the 62 the chat holds.
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      expect(list.messages.length).toBeLessThan(20);
      expect(list.bytes).toBeLessThan(15_000);
    }
    ws.close(1000);
    watcher.close(1000);
  });
});
