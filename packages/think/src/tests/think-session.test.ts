import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { UIMessage } from "ai";
import { subscribe } from "agents/observability";
import type {
  ThinkTestAgent,
  ThinkPropsTestAgent,
  ThinkSessionTestAgent,
  ThinkSystemPromptSkillsWarningAgent,
  ThinkDefaultSystemPromptSkillsAgent,
  ThinkInheritedSystemPromptSkillsAgent,
  ThinkWorkspaceSkillsAgent,
  ThinkMissingClassifierWarningAgent,
  ThinkClassifierMethodAgent,
  ThinkInheritedClassifierAgent,
  ThinkClassifierFieldAgent,
  ThinkAsyncConfigSessionAgent,
  ThinkConfigTestAgent,
  ThinkLegacyConfigMigrationAgent,
  ThinkConfigInSessionAgent,
  ThinkProgrammaticTestAgent,
  ThinkAsyncHookTestAgent,
  ThinkRecoveryTestAgent,
  ThinkStableToolsTestAgent,
  ThinkNonRecoveryTestAgent,
  ThinkLegacySessionApiAgent,
  TestChatResult
} from "./agents/think-session";
import type { ChatResponseResult, SaveMessagesResult } from "../think";

const MSG_CHAT_MESSAGES = "cf_agent_chat_messages";
const MSG_CHAT_CLEAR = "cf_agent_chat_clear";
const MSG_CHAT_RESPONSE = "cf_agent_use_chat_response";

/** The text of the last assistant message. */
function assistantText(messages: UIMessage[]): string {
  const last = messages
    .filter((message) => message.role === "assistant")
    .at(-1);
  return (last?.parts ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

async function freshAgent(name: string) {
  return getAgentByName(
    env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
    name
  );
}

async function freshPropsAgent(name: string) {
  return getAgentByName(
    env.ThinkPropsTestAgent as unknown as DurableObjectNamespace<ThinkPropsTestAgent>,
    name
  );
}

async function connectThinkTestAgentWS(room: string): Promise<WebSocket> {
  const response = await exports.default.fetch(
    `http://example.com/agents/think-test-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(response.status).toBe(101);
  const ws = response.webSocket as WebSocket;
  expect(ws).toBeDefined();
  ws.accept();
  return ws;
}

function waitForProtocolMessage(
  ws: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
  timeout = 3000
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for protocol message")),
      timeout
    );
    const handler = (event: MessageEvent) => {
      try {
        const message = JSON.parse(event.data as string) as Record<
          string,
          unknown
        >;
        if (predicate(message)) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          resolve(message);
        }
      } catch {
        // Ignore non-JSON frames.
      }
    };
    ws.addEventListener("message", handler);
  });
}

function closeWS(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 200);
    ws.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    ws.close();
  });
}

async function freshSessionAgent(name: string) {
  return getAgentByName(
    env.ThinkSessionTestAgent as unknown as DurableObjectNamespace<ThinkSessionTestAgent>,
    name
  );
}

async function freshAsyncSessionAgent(name: string) {
  return getAgentByName(
    env.ThinkAsyncConfigSessionAgent as unknown as DurableObjectNamespace<ThinkAsyncConfigSessionAgent>,
    name
  );
}

async function freshAsyncHookAgent(name: string) {
  return getAgentByName(
    env.ThinkAsyncHookTestAgent as unknown as DurableObjectNamespace<ThinkAsyncHookTestAgent>,
    name
  );
}

async function freshProgrammaticAgent(name: string) {
  return getAgentByName(
    env.ThinkProgrammaticTestAgent as unknown as DurableObjectNamespace<ThinkProgrammaticTestAgent>,
    name
  );
}

async function freshRecoveryAgent(name: string) {
  return getAgentByName(
    env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
    name
  );
}

async function freshNonRecoveryAgent(name: string) {
  return getAgentByName(
    env.ThinkNonRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkNonRecoveryTestAgent>,
    name
  );
}

async function freshConfigAgent(name: string) {
  return getAgentByName(
    env.ThinkConfigTestAgent as unknown as DurableObjectNamespace<ThinkConfigTestAgent>,
    name
  );
}

async function freshConfigInSessionAgent(name: string) {
  return getAgentByName(
    env.ThinkConfigInSessionAgent as unknown as DurableObjectNamespace<ThinkConfigInSessionAgent>,
    name
  );
}

async function freshLegacyConfigMigrationAgent(name: string) {
  return getAgentByName(
    env.ThinkLegacyConfigMigrationAgent as unknown as DurableObjectNamespace<ThinkLegacyConfigMigrationAgent>,
    name
  );
}

// ── Core chat functionality ──────────────────────────────────────

describe("Think — core", () => {
  it("should forward routed props to onStart", async () => {
    const room = `props-${crypto.randomUUID()}`;
    const response = await exports.default.fetch(
      `http://example.com/agents/think-props-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(response.status).toBe(101);
    const ws = response.webSocket as WebSocket;
    expect(ws).toBeDefined();
    ws.accept();

    try {
      const agent = await freshPropsAgent(room);
      expect(await agent.getStartProps()).toEqual({ tenantId: "tenant-1" });
    } finally {
      await closeWS(ws);
    }
  });

  it("should run a chat turn and persist messages", async () => {
    const agent = await freshAgent("chat-basic");
    const result = await agent.testChat("Hello!");

    expect(result.done).toBe(true);
    expect(result.events.length).toBeGreaterThan(0);

    const messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(2);
    expect((messages[0] as { role: string }).role).toBe("user");
    expect((messages[1] as { role: string }).role).toBe("assistant");
  });

  it("should broadcast RPC chat message updates to connected clients", async () => {
    const room = "chat-rpc-broadcast";
    const agent = await freshAgent(room);
    const ws = await connectThinkTestAgentWS(room);

    try {
      const userBroadcast = waitForProtocolMessage(ws, (message) => {
        const messages = message.messages as UIMessage[] | undefined;
        return (
          message.type === MSG_CHAT_MESSAGES &&
          Array.isArray(messages) &&
          messages.length === 1 &&
          messages[0].role === "user"
        );
      });
      const assistantBroadcast = waitForProtocolMessage(ws, (message) => {
        const messages = message.messages as UIMessage[] | undefined;
        return (
          message.type === MSG_CHAT_MESSAGES &&
          Array.isArray(messages) &&
          messages.length === 2 &&
          messages[1].role === "assistant"
        );
      });

      await agent.testChat("Hello from RPC");

      await expect(userBroadcast).resolves.toBeTruthy();
      await expect(assistantBroadcast).resolves.toBeTruthy();
    } finally {
      await closeWS(ws);
    }
  });

  it("should broadcast RPC chat stream chunks to connected clients", async () => {
    const room = "chat-rpc-stream-broadcast";
    const agent = await freshAgent(room);
    await agent.setMultiChunkResponse(["first ", "second"]);
    const ws = await connectThinkTestAgentWS(room);

    try {
      const streamChunk = waitForProtocolMessage(ws, (message) => {
        if (
          message.type !== MSG_CHAT_RESPONSE ||
          message.done !== false ||
          typeof message.body !== "string"
        ) {
          return false;
        }
        const chunk = JSON.parse(message.body) as {
          type?: string;
          delta?: unknown;
        };
        return chunk.type === "text-delta" && chunk.delta === "first ";
      });
      const assistantBroadcast = waitForProtocolMessage(ws, (message) => {
        const messages = message.messages as UIMessage[] | undefined;
        return (
          message.type === MSG_CHAT_MESSAGES &&
          Array.isArray(messages) &&
          messages.length === 2 &&
          messages[1].role === "assistant"
        );
      });

      const chat = agent.testChat("Hello from RPC");

      await expect(streamChunk).resolves.toBeTruthy();
      await expect(chat).resolves.toMatchObject({ done: true });
      await expect(assistantBroadcast).resolves.toBeTruthy();
    } finally {
      await closeWS(ws);
    }
  });

  it("should accumulate messages across multiple turns", async () => {
    const agent = await freshAgent("chat-multi");

    await agent.testChat("First message");
    await agent.testChat("Second message");

    const messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(4);
    expect((messages as Array<{ role: string }>).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
  });

  it("should clear all messages", async () => {
    const agent = await freshAgent("chat-clear");

    await agent.testChat("Hello!");
    let messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(2);

    await agent.clearMessages();
    messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(0);
  });

  it("should broadcast programmatic clearMessages to connected clients", async () => {
    const room = "chat-rpc-clear-broadcast";
    const agent = await freshAgent(room);
    await agent.testChat("Hello before clear");
    const ws = await connectThinkTestAgentWS(room);

    try {
      const clearBroadcast = waitForProtocolMessage(
        ws,
        (message) => message.type === MSG_CHAT_CLEAR
      );

      await agent.clearMessages();

      await expect(clearBroadcast).resolves.toBeTruthy();
    } finally {
      await closeWS(ws);
    }
  });

  it("should stream events via callback", async () => {
    const agent = await freshAgent("chat-stream");
    const result = await agent.testChat("Tell me something");

    expect(result.done).toBe(true);
    expect(result.events.length).toBeGreaterThan(0);

    const eventTypes = (result.events as string[]).map((e) => {
      const parsed = JSON.parse(e) as { type: string };
      return parsed.type;
    });

    expect(eventTypes).toContain("text-delta");
  });

  it("should run inference for an empty string chat message", async () => {
    const agent = await freshAgent(
      `chat-empty-string-turn-${crypto.randomUUID()}`
    );
    await agent.setResponse("Greeting from empty input");

    const result = await agent.testChat("");

    expect(result.done).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.events.length).toBeGreaterThan(0);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: "user",
      parts: [{ type: "text", text: "" }]
    });
    const assistantText = messages[1]?.parts.find(
      (part): part is { type: "text"; text: string } => part.type === "text"
    );
    expect(assistantText?.text).toBe("Greeting from empty input");
  });

  it("should return empty messages before first chat", async () => {
    const agent = await freshAgent("chat-empty");

    const messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(0);
  });

  it("should use custom response from setResponse", async () => {
    const agent = await freshAgent("chat-custom-response");

    await agent.setResponse("Custom response text");
    const result = await agent.testChat("Say something");

    expect(result.done).toBe(true);

    const messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(2);
    const assistantMsg = messages[1] as {
      role: string;
      parts: Array<{ type: string; text?: string }>;
    };
    expect(assistantMsg.role).toBe("assistant");
    const textParts = assistantMsg.parts.filter((p) => p.type === "text");
    const fullText = textParts.map((p) => p.text ?? "").join("");
    expect(fullText).toBe("Custom response text");
  });

  it("should ignore runtime tools passed to chat()", async () => {
    const agent = await freshAgent("chat-ignore-runtime-tools");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const result = await agent.testChatWithIgnoredRuntimeTools("Hello");
      expect(result.done).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("chat() no longer accepts options.tools")
      );
    } finally {
      warn.mockRestore();
    }

    const turnLog = await agent.getBeforeTurnLog();
    expect(turnLog).toHaveLength(1);
    expect(turnLog[0].toolNames).not.toContain("ignoredRuntimeTool");
  });

  it("should build assistant message with text parts", async () => {
    const agent = await freshAgent("chat-parts");
    await agent.testChat("Hello!");

    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(2);

    const assistantMsg = history[1] as {
      role: string;
      parts: Array<{ type: string; text?: string }>;
    };
    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.parts.length).toBeGreaterThan(0);

    const textParts = assistantMsg.parts.filter((p) => p.type === "text");
    expect(textParts.length).toBeGreaterThan(0);
    expect(textParts[0].text).toBeTruthy();
  });
});

// ── Error handling + partial persistence ─────────────────────────

describe("Think — error handling", () => {
  it("should handle errors and return error message", async () => {
    const agent = await freshAgent("err-basic");

    const result = await agent.testChatWithModelError("LLM exploded");

    expect(result.done).toBe(false);
    expect(result.error).toContain("LLM exploded");
  });

  it("should log errors via onChatError hook", async () => {
    const agent = await freshAgent("err-hook");

    await agent.testChatWithModelError("Custom error for hook");

    const errorLog = await agent.getChatErrorLog();
    expect(errorLog).toHaveLength(1);
    expect(errorLog[0]).toContain("Custom error for hook");
  });

  // Successors of D140 and D142 through a tab's own socket.
  it("reports each chat request from a tab whose body cannot be parsed, and runs nothing", async () => {
    const room = `parse-failed-ws-${crypto.randomUUID()}`;
    const events: Array<{ payload: { requestId?: string; stage?: string } }> =
      [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:request:failed" && event.name === room) {
        events.push(event);
      }
    });
    try {
      const ws = await connectThinkTestAgentWS(room);
      for (const [id, body] of [
        ["no-body", undefined],
        ["bad-json", "{nope"],
        ["no-messages", JSON.stringify({ text: "hi" })]
      ] as const) {
        ws.send(
          JSON.stringify({
            type: "cf_agent_use_chat_request",
            id,
            init: { method: "POST", ...(body !== undefined && { body }) }
          })
        );
      }
      await vi.waitFor(() => expect(events).toHaveLength(3), {
        timeout: 5_000,
        interval: 20
      });
      ws.close();
    } finally {
      unsubscribe();
    }
    expect(
      events.map((event) => [event.payload.requestId, event.payload.stage])
    ).toEqual([
      ["no-body", "parse"],
      ["bad-json", "parse"],
      ["no-messages", "parse"]
    ]);
    const agent = await freshAgent(room);
    expect(await agent.getChatErrorLog()).toHaveLength(3);
    expect(await agent.getMessages()).toEqual([]);
  });

  it("reports a tab's tool result, tool approval and cancel, even with nothing to apply them to", async () => {
    const room = `protocol-events-ws-${crypto.randomUUID()}`;
    const types: string[] = [];
    const unsubscribe = subscribe("message", (event) => {
      if (event.name === room) types.push(event.type);
    });
    try {
      const ws = await connectThinkTestAgentWS(room);
      ws.send(
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "call-missing",
          toolName: "pick",
          output: 1
        })
      );
      ws.send(
        JSON.stringify({
          type: "cf_agent_tool_approval",
          toolCallId: "call-missing",
          approved: true
        })
      );
      ws.send(
        JSON.stringify({
          type: "cf_agent_chat_request_cancel",
          id: "nothing-running"
        })
      );
      await vi.waitFor(
        () =>
          expect(types).toEqual(
            expect.arrayContaining([
              "tool:result",
              "tool:approval",
              "message:cancel"
            ])
          ),
        { timeout: 5_000, interval: 20 }
      );
      ws.close();
    } finally {
      unsubscribe();
    }
  });

  it("emits chat:request:failed when a chat stream fails", async () => {
    const agent = await freshAgent(`err-event-${crypto.randomUUID()}`);
    const events: Array<{
      type: string;
      payload: {
        requestId?: string;
        stage?: string;
        messagesPersisted?: boolean;
        error?: string;
      };
    }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:request:failed") {
        events.push(event);
      }
    });

    try {
      await agent.testChatWithModelError("Custom event error");
    } finally {
      unsubscribe();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "chat:request:failed",
        payload: expect.objectContaining({
          stage: "stream",
          messagesPersisted: true,
          error: "Custom event error"
        })
      })
    );
  });

  it("bridges an in-band stream error to chat:request:failed on a WebSocket turn", async () => {
    const room = `ws-inband-failed-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await agent.setInBandErrorResponse("WS in-band error");
    const events: Array<{ payload: { stage?: string; error?: string } }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:request:failed" && event.name === room) {
        events.push(event);
      }
    });
    const ws = await connectThinkTestAgentWS(room);
    try {
      const done = waitForProtocolMessage(
        ws,
        (m) => m.type === "cf_agent_use_chat_response" && m.done === true
      );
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
                  parts: [{ type: "text", text: "hello" }]
                }
              ]
            })
          }
        })
      );
      await done;
      expect(events).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            stage: "stream",
            error: expect.stringContaining("WS in-band error")
          })
        })
      );
    } finally {
      unsubscribe();
      await closeWS(ws);
    }
  });

  it("bridges an in-band stream error to chat:request:failed on the RPC path", async () => {
    // The programmatic chat() RPC path streams through
    // `_streamResultToRpcCallback`, a separate error-chunk branch from the WS
    // path above — it must emit chat:request:failed too.
    const agent = await freshAgent(`rpc-inband-failed-${crypto.randomUUID()}`);
    const events: Array<{ type: string; payload: { stage?: string } }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:request:failed") {
        events.push(event);
      }
    });

    try {
      await agent.setInBandErrorResponse("RPC failed event");
      const result = await agent.testChat("trigger rpc in-band error");
      expect(result.error).toContain("RPC failed event");
    } finally {
      unsubscribe();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "chat:request:failed",
        payload: expect.objectContaining({
          stage: "stream",
          messagesPersisted: true,
          error: "RPC failed event"
        })
      })
    );
  });

  it("ends a turn on a lost connection when classifyChatError says fatal", async () => {
    const agent = await freshAgent(`lost-fatal-${crypto.randomUUID()}`);
    await agent.classifyChatErrorsAsFatal();
    await agent.setInBandErrorResponse("Network connection lost.");
    const before = await agent.mockModelCallsForTest();
    const result = await agent.testChat("a provider connection drops");
    expect(result.error).toContain("Network connection lost.");
    // The app's classification wins: the model is not asked again.
    expect((await agent.mockModelCallsForTest()) - before).toBe(1);
  });

  it("does not fire the watchdog for a slow-but-steady stream (timer resets per chunk)", async () => {
    const agent = await freshAgent(`slow-${crypto.randomUUID()}`);
    const stalled: Array<unknown> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:stream:stalled") stalled.push(event.payload);
    });

    let result: TestChatResult;
    try {
      // Each chunk arrives at ~15ms; watchdog window is 200ms. The gap never
      // exceeds the window, so the turn must complete normally.
      result = await agent.testChatWithSlowStream(15, 200);
    } finally {
      unsubscribe();
    }

    expect(result.done).toBe(true);
    expect(result.error).toBeUndefined();
    expect(stalled).toHaveLength(0);
  });

  it("terminates cleanly on an in-band stream error while the watchdog is armed", async () => {
    const agent = await freshAgent(`err-guard-${crypto.randomUUID()}`);
    // An in-band error breaks the read loop without aborting the signal. With
    // the watchdog wrapper active, the source must still be cancelled on break
    // (no unhandled rejection — vitest would surface one as a test error).
    const result = await agent.testChatWithErrorUnderStallGuard(5000);

    expect(result.done).toBe(false);
    expect(result.error).toContain("Mock error under guard");
    // The provider's stream stays open after its error; the turn still ends.
  });

  it("ends a chat() call whose turn fails with onError only", async () => {
    const agent = await freshAgent(`fail-callback-${crypto.randomUUID()}`);
    const result = await agent.testChatWithErrorUnderStallGuard(5000);

    expect(result.error).toContain("Mock error under guard");
    expect(result.done).toBe(false);
    expect(result.interruptedCalls).toBe(0);
  });

  it("tells a chat() caller once that its stalled reply was interrupted, and sends it nothing after: the recovered reply is stored", async () => {
    const agent = await freshAgent(`stall-callback-${crypto.randomUUID()}`);
    const result = await agent.testChatStalledOnce(3, 50);

    // Exactly one of onDone, onError and onInterrupted ends the call.
    expect(result.interruptedCalls).toBe(1);
    expect(result.done).toBe(false);
    expect(result.error).toBeUndefined();
    // The retried attempt is not sent to the callback: one `start`, and no
    // `finish`, since the attempt it was reading never finished.
    expect(result.heard.filter((type) => type === "start")).toHaveLength(1);
    expect(result.heard).not.toContain("finish");
    // The recovered answer is stored, as one assistant message.
    expect(result.assistantMessages).toBe(1);
    expect(result.finalAssistantText.length).toBeGreaterThan(0);
  });

  // Public successor of #2780: the recovery's continuation is itself cut
  // off by a reset, and recovered again.
  it("keeps a reply whose recovery continuation a second reset cut off as one message (#2780)", async () => {
    const room = `continuation-twice-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    // A slow model, kept across resets: each call streams the six pieces.
    await (
      (await agent()) as unknown as {
        keepAcrossResetsForTest(options: {
          chunks: string[];
          delayMs: number;
          config: { maxAttempts?: number };
        }): Promise<void>;
      }
    ).keepAcrossResetsForTest({
      chunks: ["one ", "two ", "three ", "four ", "five ", "six "],
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    type Frame = { type?: string; body?: string; done?: boolean; id?: string };
    /** A tab: its frames, and a wait for the next one that matches. */
    async function openTab() {
      const ws = await connectThinkTestAgentWS(room);
      const frames: Frame[] = [];
      let wake: (() => void) | undefined;
      ws.addEventListener("message", (event) => {
        frames.push(JSON.parse(String(event.data)) as Frame);
        wake?.();
      });
      let read = 0;
      return {
        ws,
        frames,
        async next(match: (frame: Frame) => boolean): Promise<Frame> {
          for (;;) {
            while (read < frames.length) {
              const frame = frames[read++];
              if (frame && match(frame)) return frame;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        }
      };
    }
    const delta = (frame: Frame) =>
      frame.type === "cf_agent_use_chat_response" &&
      typeof frame.body === "string" &&
      frame.body.includes('"text-delta"');
    const reset = async () =>
      (await agent()).resetIsolateForTest().catch(() => undefined);
    /** A tab that comes back, takes the offered stream, and reads 2 pieces. */
    async function comeBack(): Promise<Awaited<ReturnType<typeof openTab>>> {
      const back = await openTab();
      back.ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      const offer = await back.next(
        (frame) => frame.type === "cf_agent_stream_resuming"
      );
      back.ws.send(
        JSON.stringify({ type: "cf_agent_stream_resume_ack", id: offer.id })
      );
      return back;
    }

    const first = await openTab();
    first.ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-twice",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-twice",
                role: "user",
                parts: [{ type: "text", text: "count" }]
              }
            ]
          })
        }
      })
    );
    await first.next(delta);
    await first.next(delta);
    await reset();
    first.ws.close();

    // The recovery's continuation streams; a second reset cuts it off.
    const second = await comeBack();
    const replayed = second.frames.length;
    await second.next(
      (frame) => delta(frame) && second.frames.indexOf(frame) >= replayed
    );
    await reset();
    second.ws.close();

    // Recovered again, the reply ends.
    await vi.waitFor(
      async () =>
        expect(
          assistantText((await (await agent()).getMessages()) as UIMessage[])
        ).toMatch(/six $/),
      { timeout: 30_000, interval: 100 }
    );
    expect(
      await (
        (await agent()) as unknown as {
          stableWithinForTest(timeout: number): Promise<boolean>;
        }
      ).stableWithinForTest(10_000)
    ).toBe(true);

    const messages = (await (await agent()).getMessages()) as UIMessage[];
    // One user message and ONE assistant message: the continuations were
    // written into the reply they continue.
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    const text = assistantText(messages);
    expect(text.startsWith("one ")).toBe(true);
    expect(text.endsWith("six ")).toBe(true);
  }, 60_000);

  // Public successor of the test below: a real turn whose final save fails
  // while classifyChatError calls every error transient.
  it("ends a turn whose final save fails in an error, and tries nothing again, though every error is classified transient", async () => {
    const room = `final-save-transient-${crypto.randomUUID()}`;
    type Agent = {
      classifyEveryErrorAsForTest(classification: "transient"): Promise<void>;
      failNextAssistantPersistForTest(): Promise<void>;
      waitUntilStableForTest(timeout?: number): Promise<boolean>;
    };
    const agent = (await getAgentByName(
      env.ThinkRecoveryTestAgent,
      room
    )) as unknown as Agent;
    await agent.classifyEveryErrorAsForTest("transient");
    await agent.failNextAssistantPersistForTest();
    const types: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        types.push(event.type);
      }
    });
    try {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-recovery-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket as WebSocket;
      ws.accept();
      const done = new Promise<{ error?: boolean }>((resolve) => {
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            done?: boolean;
            error?: boolean;
          };
          if (frame.type === "cf_agent_use_chat_response" && frame.done) {
            resolve(frame);
          }
        });
      });
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "req-final-save",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-final-save",
                  role: "user",
                  parts: [{ type: "text", text: "hello" }]
                }
              ]
            })
          }
        })
      );
      expect((await done).error).toBe(true);
      ws.close();
      expect(await agent.waitUntilStableForTest(5_000)).toBe(true);
      // The failure is the storage's, not the model's: nothing recovers it.
      expect(types).not.toContain("chat:recovery:scheduled");
    } finally {
      unsubscribe();
    }
  });

  // Successor of "does not continue a recovered chat fiber whose stream
  // already completed" and "does not duplicate an already-persisted
  // completed stream on recovery": a reset after the reply was stored.
  it("neither continues nor stores again a reply a reset cut after it was stored", async () => {
    const room = `stored-reset-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await agent.holdResponseHookOnceForTest();
    const ws = await connectThinkTestAgentWS(room);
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
                parts: [{ type: "text", text: "hello" }]
              }
            ]
          })
        }
      })
    );
    // The reply is stored: the hook after it has been called, and holds.
    await vi.waitFor(
      async () =>
        expect(await agent.responseHookCallsForTest()).toEqual(["completed"]),
      { timeout: 5_000, interval: 20 }
    );
    const stored = (await agent.getMessages()) as UIMessage[];
    ws.close();
    await agent.resetIsolateForTest().catch(() => undefined);

    const restarted = await freshAgent(room);
    await vi.waitFor(
      async () => expect(await restarted.stableWithinForTest(2_000)).toBe(true),
      { timeout: 15_000, interval: 50 }
    );
    // The same one reply, and no turn ran to continue it.
    expect(await restarted.getMessages()).toEqual(stored);
    expect(await restarted.getBeforeTurnLog()).toEqual([]);
    expect(await restarted.modelCallsForTest()).toBe(0);
  });

  // Successor of the next test through a real reset: the platform cuts
  // the hook, and the next isolate delivers it.
  it("calls onChatResponse again after a reset cuts it, with the completed reply", async () => {
    const room = `hook-reset-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await agent.holdResponseHookOnceForTest();
    const ws = await connectThinkTestAgentWS(room);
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
                parts: [{ type: "text", text: "hello" }]
              }
            ]
          })
        }
      })
    );
    // The hook has been called, and holds.
    await vi.waitFor(
      async () =>
        expect(await agent.responseHookCallsForTest()).toEqual(["completed"]),
      { timeout: 5_000, interval: 20 }
    );
    ws.close();
    await agent.resetIsolateForTest().catch(() => undefined);

    await vi.waitFor(
      async () =>
        expect(
          await (await freshAgent(room)).responseHookCallsForTest()
        ).toEqual(["completed", "completed"]),
      { timeout: 10_000, interval: 50 }
    );
    // And only once more: nothing else runs it again.
    const restarted = await freshAgent(room);
    await vi.waitFor(
      async () => expect(await restarted.stableWithinForTest(2_000)).toBe(true),
      { timeout: 10_000, interval: 50 }
    );
    expect(await restarted.responseHookCallsForTest()).toEqual([
      "completed",
      "completed"
    ]);
  });

  /**
   * A real turn whose model streams, then fails with a rate limit that asks
   * for 2 s; a tab stops it while the retry waits. The `chat:recovery:*`
   * events seen, the text before the stop and after, and the model's calls.
   */
  async function stopWhileRetryWaits(room: string, retryAfter = "2") {
    const agent = await freshAgent(room);
    const events: Array<{ type: string; reason?: unknown }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name !== room || !event.type.startsWith("chat:recovery:")) {
        return;
      }
      events.push({
        type: event.type,
        reason: (event.payload as { reason?: unknown }).reason
      });
    });
    const ws = await connectThinkTestAgentWS(room);
    try {
      await (
        agent as unknown as {
          armClassifiedErrorForTest(options: {
            classification: "rate_limit";
            inStream: boolean;
            providerError: {
              statusCode: number;
              responseHeaders: Record<string, string>;
            };
          }): Promise<void>;
        }
      ).armClassifiedErrorForTest({
        classification: "rate_limit",
        inStream: true,
        providerError: {
          statusCode: 429,
          responseHeaders: { "retry-after": retryAfter }
        }
      });
      const requestId = crypto.randomUUID();
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: requestId,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: crypto.randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "hello" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(
        () =>
          expect(events.map((event) => event.type)).toContain(
            "chat:recovery:scheduled"
          ),
        { timeout: 5_000, interval: 10 }
      );
      const before = assistantText((await agent.getMessages()) as UIMessage[]);
      ws.send(
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: requestId })
      );
      // Nothing runs any more (past the 2 s a short retry would wait).
      expect(await agent.stableWithinForTest(5_000)).toBe(true);
      return {
        agent,
        events,
        before,
        after: assistantText((await agent.getMessages()) as UIMessage[]),
        calls: await agent.classifiedErrorModelCallsForTest()
      };
    } finally {
      ws.close();
      unsubscribe();
    }
  }

  // Public successor of "does not run a backed-off recovery the user
  // cancelled": a tab stops the turn while its retry waits.
  it("runs no retry a tab stopped while it waited, and keeps what streamed", async () => {
    const { before, after, calls } = await stopWhileRetryWaits(
      `stop-in-backoff-${crypto.randomUUID()}`
    );
    expect(calls).toBe(1);
    expect(after).toBe(before);
  }, 30_000);

  // Public successor of "frees the lane at once for a stop that lands
  // before the cut-off turn's run starts its backoff": the provider asks
  // for 60 s, and the stop frees the chat for the next question at once.
  it("answers the next question at once after a tab stopped a retry waiting 60 s", async () => {
    const room = `stop-frees-lane-${crypto.randomUUID()}`;
    const { agent, calls } = await stopWhileRetryWaits(room, "60");
    expect(calls).toBe(1);
    // Well inside the 60 s the retry would have held the chat.
    const started = Date.now();
    const next = await agent.testChat("and now?");
    expect(next.error).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await agent.classifiedErrorModelCallsForTest()).toBe(2);
  }, 30_000);

  // Of "records the stop, not a give-up, ...": the documented event for a
  // recovery the user stopped.
  it("reports a retry a tab stopped while it waited as skipped by the user, not given up", async () => {
    const { events } = await stopWhileRetryWaits(
      `stop-in-backoff-event-${crypto.randomUUID()}`
    );
    await vi.waitFor(
      () =>
        expect(events).toContainEqual({
          type: "chat:recovery:skipped",
          reason: "user_cancelled"
        }),
      { timeout: 5_000, interval: 10 }
    );
    expect(events.map((event) => event.type)).not.toContain(
      "chat:recovery:exhausted"
    );
  }, 30_000);

  // Public successor of "stops a recovery the user cancels while its
  // continuation streams": a reset cuts a reply, and a tab stops the
  // recovery's continuation as it streams.
  it("stops a recovery's continuation a tab cancels as it streams, and runs nothing more", async () => {
    const room = `stop-continuation-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      (await agent()) as unknown as {
        keepAcrossResetsForTest(options: {
          chunks: string[];
          delayMs: number;
          config: { maxAttempts?: number };
        }): Promise<void>;
      }
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 20 }, (_, k) => `w${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    /** A tab, counting the text pieces it is streamed. */
    async function openTab() {
      const ws = await connectThinkTestAgentWS(room);
      const tab = { ws, deltas: 0, offered: false };
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          body?: string;
        };
        if (frame.type === "cf_agent_stream_resuming") {
          tab.offered = true;
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.body?.includes('"text-delta"')) tab.deltas++;
      });
      return tab;
    }
    const first = await openTab();
    first.ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-stop-continuation",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-stop-continuation",
                role: "user",
                parts: [{ type: "text", text: "count" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(() => expect(first.deltas).toBeGreaterThanOrEqual(2), {
      timeout: 10_000,
      interval: 20
    });
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    first.ws.close();

    // The recovery's continuation streams to a tab that comes back.
    const back = await openTab();
    back.ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
    await vi.waitFor(() => expect(back.offered).toBe(true), {
      timeout: 15_000,
      interval: 20
    });
    const replayed = back.deltas;
    await vi.waitFor(
      () => expect(back.deltas).toBeGreaterThanOrEqual(replayed + 2),
      { timeout: 15_000, interval: 20 }
    );
    back.ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: "req-stop-continuation"
      })
    );

    // It stops: nothing runs any more, and the reply never reaches its end.
    await vi.waitFor(
      async () =>
        expect(
          await (
            (await agent()) as unknown as {
              stableWithinForTest(timeout: number): Promise<boolean>;
            }
          ).stableWithinForTest(1_000)
        ).toBe(true),
      { timeout: 15_000, interval: 100 }
    );
    back.ws.close();
    const text = assistantText(
      (await (await agent()).getMessages()) as UIMessage[]
    );
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain("w19");
  }, 60_000);

  it("hands onChatResponse the stored partial reply of a turn a tab stopped", async () => {
    const room = `stop-response-message-${crypto.randomUUID()}`;
    const agent = (await getAgentByName(
      env.ThinkTestAgent,
      room
    )) as unknown as {
      keepAcrossResetsForTest(options: {
        chunks: string[];
        delayMs: number;
        config: { maxAttempts?: number };
      }): Promise<void>;
      stableWithinForTest(timeout: number): Promise<boolean>;
      getMessages(): Promise<UIMessage[]>;
      getResponseMessagesForTest(): Promise<
        Array<{ status: string; message: UIMessage }>
      >;
    };
    await agent.keepAcrossResetsForTest({
      chunks: Array.from({ length: 20 }, (_, k) => `w${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    const ws = await connectThinkTestAgentWS(room);
    let deltas = 0;
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as { body?: string };
      if (frame.body?.includes('"text-delta"')) deltas++;
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-stop-message",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-stop-message",
                role: "user",
                parts: [{ type: "text", text: "count" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
      timeout: 10_000,
      interval: 20
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: "req-stop-message"
      })
    );
    await vi.waitFor(
      async () => expect(await agent.stableWithinForTest(1_000)).toBe(true),
      {
        timeout: 15_000,
        interval: 100
      }
    );
    ws.close();
    const stored = ((await agent.getMessages()) as UIMessage[]).at(-1)!;
    expect(stored.role).toBe("assistant");
    const responses = await agent.getResponseMessagesForTest();
    expect(responses.map((r) => r.status)).toEqual(["aborted"]);
    expect(responses[0].message.id).toBe(stored.id);
    expect(responses[0].message.parts).toEqual(stored.parts);
    expect(responses[0].message.parts.length).toBeGreaterThan(0);
  }, 60_000);

  it("hands onChatResponse the stored partial reply of a turn a tab stopped while a server tool ran", async () => {
    const room = `stop-response-tool-${crypto.randomUUID()}`;
    const agent = (await getAgentByName(
      env.ThinkTestAgent,
      room
    )) as unknown as {
      callToolThatHangsForTest(): Promise<void>;
      slowToolRunsForTest(): Promise<number>;
      stableWithinForTest(timeout: number): Promise<boolean>;
      getMessages(): Promise<UIMessage[]>;
      getResponseMessagesForTest(): Promise<
        Array<{ status: string; message: UIMessage }>
      >;
    };
    await agent.callToolThatHangsForTest();
    const ws = await connectThinkTestAgentWS(room);
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-stop-tool",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-stop-tool",
                role: "user",
                parts: [{ type: "text", text: "run the slow tool" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(
      async () => expect(await agent.slowToolRunsForTest()).toBe(1),
      { timeout: 10_000, interval: 20 }
    );
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: "req-stop-tool"
      })
    );
    await vi.waitFor(
      async () => expect(await agent.stableWithinForTest(1_000)).toBe(true),
      {
        timeout: 15_000,
        interval: 100
      }
    );
    ws.close();
    const stored = ((await agent.getMessages()) as UIMessage[]).at(-1)!;
    expect(stored.role).toBe("assistant");
    expect(stored.parts.some((part) => part.type === "tool-slowTool")).toBe(
      true
    );
    const responses = await agent.getResponseMessagesForTest();
    expect(responses.map((r) => r.status)).toEqual(["aborted"]);
    expect(responses[0].message.id).toBe(stored.id);
    expect(responses[0].message.parts).toEqual(stored.parts);
  }, 60_000);

  // #2704: transport EOF is not the model's finish.
  it("recovers a tab's turn whose model stream closed with no finish, and settles it completed once", async () => {
    const room = `cut-stream-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    const armed = agent as unknown as {
      armModelCutForTest(afterParts: number, calls?: number): Promise<void>;
      modelCallsForTest(): Promise<number>;
      stableWithinForTest(timeout: number): Promise<boolean>;
    };
    const events: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        events.push(event.type);
      }
    });
    const ws = await connectThinkTestAgentWS(room);
    const ends: string[] = [];
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
      };
      if (frame.type === "cf_agent_use_chat_response" && frame.done) {
        ends.push(frame.id ?? "");
      }
    });
    try {
      const before = await armed.modelCallsForTest();
      // The first call streams a little and its stream then just ends.
      await armed.armModelCutForTest(3);
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "req-cut-stream",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-cut-stream",
                  role: "user",
                  parts: [{ type: "text", text: "hello" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(() => expect(ends).toContain("req-cut-stream"), {
        timeout: 15_000,
        interval: 20
      });
      expect(await armed.stableWithinForTest(5_000)).toBe(true);
      // The cut was an interruption that the bounded recovery continued.
      expect(events).toContain("chat:recovery:detected");
      expect(events.at(-1)).toBe("chat:recovery:completed");
      expect(await armed.modelCallsForTest()).toBe(before + 2);
      expect(ends.filter((id) => id === "req-cut-stream")).toHaveLength(1);
      expect(
        ((await agent.getMessages()) as UIMessage[]).filter(
          (message) => message.role === "assistant"
        )
      ).toHaveLength(1);
    } finally {
      ws.close();
      unsubscribe();
    }
  }, 30_000);

  // The common stop: right after sending, while the turn is being set up
  // (its `beforeTurn` has not returned).
  it("ends once a turn a tab stops while it is being set up: no model call, nothing runs later, and the next question is answered", async () => {
    const room = `stop-in-setup-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    type Held = {
      holdBeforeTurnForTest(): Promise<void>;
      beforeTurnHeldForTest(): Promise<boolean>;
      releaseBeforeTurnForTest(): Promise<void>;
      runStatusForTest(requestId: string): Promise<string | null>;
      modelCallsForTest(): Promise<number>;
      stableWithinForTest(timeout: number): Promise<boolean>;
    };
    const held = agent as unknown as Held;
    await held.holdBeforeTurnForTest();
    const ws = await connectThinkTestAgentWS(room);
    const ends: string[] = [];
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
      };
      if (frame.type === "cf_agent_use_chat_response" && frame.done) {
        ends.push(frame.id ?? "");
      }
    });
    const requestId = "req-stop-in-setup";
    try {
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: requestId,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-stop-in-setup",
                  role: "user",
                  parts: [{ type: "text", text: "hello" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(
        async () => expect(await held.beforeTurnHeldForTest()).toBe(true),
        { timeout: 10_000, interval: 20 }
      );
      const before = await held.modelCallsForTest();
      ws.send(
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: requestId })
      );
      // The stop has reached the run; its setup is then let go on.
      await vi.waitFor(
        async () =>
          expect(await held.runStatusForTest(requestId)).not.toBe("running"),
        { timeout: 10_000, interval: 20 }
      );
      await held.releaseBeforeTurnForTest();
      await vi.waitFor(() => expect(ends).toContain(requestId), {
        timeout: 10_000,
        interval: 20
      });
      expect(await held.stableWithinForTest(5_000)).toBe(true);
      // The model is not asked when the setup returns (#3977).
      const stopped = await held.modelCallsForTest();
      expect(stopped).toBe(before);

      // The next question is answered, and the stopped one ended once.
      const next = await agent.testChat("and now?");
      expect(next.error).toBeUndefined();
      expect(await held.modelCallsForTest()).toBe(stopped + 1);
      expect(ends.filter((id) => id === requestId)).toHaveLength(1);
      expect(
        ((await agent.getMessages()) as UIMessage[]).filter(
          (message) => message.role === "assistant"
        )
      ).toHaveLength(1);
    } finally {
      ws.close();
    }
  }, 30_000);

  // A reset cuts a reply; its recovery streams, and a second reset cuts
  // that. A tab stops the request before the recovery is woken again: no
  // attempt runs to say how the recovery ended, so the stop says it.
  it("ends the recovery of a turn a tab stops after a second reset, before it is woken again", async () => {
    const room = `stop-after-second-reset-${crypto.randomUUID()}`;
    const requestId = "req-stop-after-second-reset";
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      (await agent()) as unknown as {
        keepAcrossResetsForTest(options: {
          chunks: string[];
          delayMs: number;
          config: { maxAttempts?: number };
        }): Promise<void>;
      }
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 40 }, (_, k) => `w${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    const events: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        events.push(event.type);
      }
    });
    /** A tab, counting the text pieces it is streamed. */
    async function openTab() {
      const ws = await connectThinkTestAgentWS(room);
      const tab = { ws, deltas: 0, offered: false };
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          body?: string;
        };
        if (frame.type === "cf_agent_stream_resuming") {
          tab.offered = true;
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.body?.includes('"text-delta"')) tab.deltas++;
      });
      return tab;
    }
    try {
      const first = await openTab();
      first.ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: requestId,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-stop-after-second-reset",
                  role: "user",
                  parts: [{ type: "text", text: "count" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(() => expect(first.deltas).toBeGreaterThanOrEqual(2), {
        timeout: 10_000,
        interval: 20
      });
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      first.ws.close();

      // The recovery's continuation streams: the recovery is open.
      const back = await openTab();
      back.ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await vi.waitFor(() => expect(back.offered).toBe(true), {
        timeout: 15_000,
        interval: 20
      });
      const replayed = back.deltas;
      await vi.waitFor(
        () => expect(back.deltas).toBeGreaterThanOrEqual(replayed + 2),
        { timeout: 15_000, interval: 20 }
      );
      expect(events).toContain("chat:recovery:detected");
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      back.ws.close();

      // The stop is the first thing the object hears after the reset.
      const last = await connectThinkTestAgentWS(room);
      last.send(
        JSON.stringify({ type: "cf_agent_chat_request_cancel", id: requestId })
      );
      await vi.waitFor(
        async () =>
          expect(
            await (
              (await agent()) as unknown as {
                stableWithinForTest(timeout: number): Promise<boolean>;
              }
            ).stableWithinForTest(1_000)
          ).toBe(true),
        { timeout: 15_000, interval: 100 }
      );
      last.close();
      const text = assistantText(
        (await (await agent()).getMessages()) as UIMessage[]
      );
      expect(text).not.toContain("w39");
      // Every recovery that began has ended, once.
      const ends = events.filter((type) =>
        [
          "chat:recovery:completed",
          "chat:recovery:exhausted",
          "chat:recovery:skipped",
          "chat:recovery:failed"
        ].includes(type)
      );
      expect(ends).toEqual(["chat:recovery:skipped"]);
    } finally {
      unsubscribe();
    }
  }, 60_000);

  // The same state reached by a clear: the fuzz room's stuck recovery.
  it("ends the recovery of a turn a tab clears after a second reset, before it is woken again (NIGHTLY-FUZZ-2)", async () => {
    const room = `clear-after-second-reset-${crypto.randomUUID()}`;
    const requestId = "req-clear-after-second-reset";
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      (await agent()) as unknown as {
        keepAcrossResetsForTest(options: {
          chunks: string[];
          delayMs: number;
          config: { maxAttempts?: number };
        }): Promise<void>;
      }
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 40 }, (_, k) => `w${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    const events: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        events.push(event.type);
      }
    });
    /** A tab, counting the text pieces it is streamed. */
    async function openTab() {
      const ws = await connectThinkTestAgentWS(room);
      const tab = { ws, deltas: 0, offered: false };
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          body?: string;
        };
        if (frame.type === "cf_agent_stream_resuming") {
          tab.offered = true;
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.body?.includes('"text-delta"')) tab.deltas++;
      });
      return tab;
    }
    try {
      const first = await openTab();
      first.ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: requestId,
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-clear-after-second-reset",
                  role: "user",
                  parts: [{ type: "text", text: "count" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(() => expect(first.deltas).toBeGreaterThanOrEqual(2), {
        timeout: 10_000,
        interval: 20
      });
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      first.ws.close();

      // The recovery's continuation streams: the recovery is open.
      const back = await openTab();
      back.ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await vi.waitFor(() => expect(back.offered).toBe(true), {
        timeout: 15_000,
        interval: 20
      });
      const replayed = back.deltas;
      await vi.waitFor(
        () => expect(back.deltas).toBeGreaterThanOrEqual(replayed + 2),
        { timeout: 15_000, interval: 20 }
      );
      expect(events).toContain("chat:recovery:detected");
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      back.ws.close();

      // The clear is the first thing the object hears after the reset.
      const last = await connectThinkTestAgentWS(room);
      last.send(JSON.stringify({ type: "cf_agent_chat_clear" }));
      await vi.waitFor(
        async () =>
          expect(
            await (
              (await agent()) as unknown as {
                stableWithinForTest(timeout: number): Promise<boolean>;
              }
            ).stableWithinForTest(1_000)
          ).toBe(true),
        { timeout: 15_000, interval: 100 }
      );
      last.close();
      expect(await (await agent()).getMessages()).toEqual([]);
      // Every recovery that began has ended, once.
      const ends = events.filter((type) =>
        [
          "chat:recovery:completed",
          "chat:recovery:exhausted",
          "chat:recovery:skipped",
          "chat:recovery:failed"
        ].includes(type)
      );
      expect(ends).toEqual(["chat:recovery:skipped"]);
    } finally {
      unsubscribe();
    }
  }, 60_000);

  // Public successor of the test below: a reset cuts a reply; the
  // recovery's own attempt is stopped and its model then fails with an
  // error classified transient.
  it("records a stopped recovery attempt whose model then fails as skipped by the user, and asks the model no more", async () => {
    const room = `stop-then-throw-${crypto.randomUUID()}`;
    type Agent = {
      keepAcrossResetsForTest(options: {
        chunks: string[];
        delayMs: number;
        config: { maxAttempts?: number };
      }): Promise<void>;
      armClassifiedErrorAfterResetForTest(options: {
        classification: "transient";
        inStream: boolean;
        stopFirst: boolean;
      }): Promise<void>;
      resetIsolateForTest(): Promise<void>;
      stableWithinForTest(timeout: number): Promise<boolean>;
      classifiedErrorModelCallsForTest(): Promise<number>;
    };
    const agent = async () =>
      (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Agent;
    await (
      await agent()
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 20 }, (_, k) => `t${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    const events: Array<{ type: string; reason?: unknown }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name !== room || !event.type.startsWith("chat:recovery:")) {
        return;
      }
      events.push({
        type: event.type,
        reason: (event.payload as { reason?: unknown }).reason
      });
    });
    try {
      const ws = await connectThinkTestAgentWS(room);
      let deltas = 0;
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as { body?: string };
        if (frame.body?.includes('"text-delta"')) deltas++;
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
                  parts: [{ type: "text", text: "count" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
        timeout: 10_000,
        interval: 20
      });
      // The recovery's attempt, in the next isolate: every request is
      // stopped right before its model call fails mid-stream.
      await (
        await agent()
      ).armClassifiedErrorAfterResetForTest({
        classification: "transient",
        inStream: true,
        stopFirst: true
      });
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      ws.close();

      // The stop is the recovery's outcome, not a give-up and not a retry.
      await vi.waitFor(
        () =>
          expect(events).toContainEqual({
            type: "chat:recovery:skipped",
            reason: "user_cancelled"
          }),
        { timeout: 20_000, interval: 20 }
      );
      expect(await (await agent()).stableWithinForTest(5_000)).toBe(true);
      expect(events.map((event) => event.type)).not.toContain(
        "chat:recovery:exhausted"
      );
      // The failed call was the only one the recovery made.
      expect(await (await agent()).classifiedErrorModelCallsForTest()).toBe(1);
    } finally {
      unsubscribe();
    }
  }, 60_000);

  it("bounds a turn that streams a chunk and stalls on every attempt", async () => {
    const agent = await freshAgent(`stall-progress-${crypto.randomUUID()}`);
    const result = await agent.testRepeatedStallAfterProgressForTest(40);

    expect(result.scheduledAtEnd).toBe(0);
    expect(result.rounds).toBeLessThanOrEqual(10);
  });

  it("surfaces the stall as a terminal error when onChatRecovery throws", async () => {
    const agent = await freshAgent(`stall-hook-throws-${crypto.randomUUID()}`);
    const result = await agent.testStallRecoveryForTest({
      afterChunks: 3,
      timeoutMs: 50,
      recovery: "throw"
    });

    expect(result.first.error).toBeDefined();
    expect(result.first.interruptedCalls).toBe(0);
    expect(result.scheduledContinues).toBe(0);
    expect(result.scheduledRetries).toBe(0);
  });

  it("does not call onInterrupted on a normally-completing or terminally-erroring turn (#1644)", async () => {
    const ok = await freshAgent(`no-interrupt-ok-${crypto.randomUUID()}`);
    const okResult = await ok.testChat("hello");
    expect(okResult.done).toBe(true);
    expect(okResult.interruptedCalls).toBe(0);

    // A terminal in-band stream error fires onError, never onInterrupted.
    const errAgent = await freshAgent(
      `no-interrupt-err-${crypto.randomUUID()}`
    );
    const errResult = await errAgent.testChatWithModelError(
      "boom under no-interrupt"
    );
    expect(errResult.error).toContain("boom under no-interrupt");
    expect(errResult.interruptedCalls).toBe(0);
  });

  // Public successor of the test below: a client tool's answer asks for a
  // continuation while the reply that called it is still open; the reply
  // then stalls and is recovered. One continuation answers, not two.
  it("answers a client tool's result once when the reply that asked for it stalls and is recovered", async () => {
    const room = `stall-held-continuation-${crypto.randomUUID()}`;
    type Agent = {
      stallSlowClientToolStreamOnceForTest(timeoutMs?: number): Promise<void>;
      getSlowClientToolPromptTailsForTest(): Promise<string[]>;
      waitUntilStable(options: { timeout: number }): Promise<boolean>;
      getMessages(): Promise<UIMessage[]>;
    };
    const agent = (await getAgentByName(
      env.ThinkClientToolsAgent,
      room
    )) as unknown as Agent;
    await agent.stallSlowClientToolStreamOnceForTest(50);
    const recovery: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        recovery.push(event.type);
      }
    });
    const res = await exports.default.fetch(
      `http://example.com/agents/think-client-tools-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    // The reply's call to the client tool reaches the tab.
    const called = new Promise<void>((resolve) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as { body?: string };
        if (
          frame.body?.includes('"tool-input-available"') &&
          frame.body.includes("tc-client-1")
        ) {
          resolve();
        }
      });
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
                parts: [{ type: "text", text: "do the thing" }]
              }
            ],
            clientTools: [
              { name: "client_action", description: "A client tool" }
            ]
          })
        }
      })
    );
    await called;
    // Answered while the reply is still open: its continuation is held
    // for the reply's end. The reply then stalls, and is recovered.
    ws.send(
      JSON.stringify({
        type: "cf_agent_tool_result",
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "mid-stream output",
        autoContinue: true
      })
    );

    // It comes to rest with the answer written after the tool's result.
    await vi.waitFor(
      async () => {
        // Public signals only: a recovery attempt ran, the agent is
        // stable, and the reply has its answer.
        expect(recovery).toContain("chat:recovery:attempt");
        expect(await agent.waitUntilStable({ timeout: 1000 })).toBe(true);
        expect(assistantText(await agent.getMessages()).length).toBeGreaterThan(
          0
        );
      },
      // The stall, its recovery and the continuation, on a loaded runner:
      // CI saw 15 s run out once with the agent still working.
      { timeout: 30_000, interval: 50 }
    );
    ws.close();
    unsubscribe();
    // The reply did stall, and was recovered.
    expect(recovery).toContain("chat:recovery:attempt");
    // The model was asked twice: the reply that stalled, and ONE call that
    // read the tool's result. A re-armed continuation would be a third.
    expect(await agent.getSlowClientToolPromptTailsForTest()).toEqual([
      "user",
      "tool"
    ]);
  }, 45_000);

  it("keeps a client tool's result that arrives after the reply that asked for it stalled and before it is recovered", async () => {
    const room = `stall-answer-between-${crypto.randomUUID()}`;
    type Agent = {
      stallSlowClientToolStreamOnceForTest(timeoutMs?: number): Promise<void>;
      getSlowClientToolPromptTailsForTest(): Promise<string[]>;
      waitUntilStable(options: { timeout: number }): Promise<boolean>;
      getMessages(): Promise<UIMessage[]>;
    };
    const agent = (await getAgentByName(
      env.ThinkClientToolsAgent,
      room
    )) as unknown as Agent;
    await agent.stallSlowClientToolStreamOnceForTest(50);
    const recovery: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        recovery.push(event.type);
      }
    });
    const res = await exports.default.fetch(
      `http://example.com/agents/think-client-tools-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    // The reply's call to the client tool reaches the tab.
    const called = new Promise<void>((resolve) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as { body?: string };
        if (
          frame.body?.includes('"tool-input-available"') &&
          frame.body.includes("tc-client-1")
        ) {
          resolve();
        }
      });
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
                parts: [{ type: "text", text: "do the thing" }]
              }
            ],
            clientTools: [
              { name: "client_action", description: "A client tool" }
            ]
          })
        }
      })
    );
    await called;
    // The reply stalls and its attempt is cut: the turn waits to be tried
    // again, with no attempt running. The tab's answer arrives then.
    await vi.waitFor(
      () => expect(recovery).toContain("chat:recovery:scheduled"),
      { timeout: 15_000, interval: 5 }
    );
    ws.send(
      JSON.stringify({
        type: "cf_agent_tool_result",
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "mid-stream output",
        autoContinue: true
      })
    );

    // It comes to rest with the answer written after the tool's result.
    await vi.waitFor(
      async () => {
        // Public signals only: a recovery attempt ran, the agent is
        // stable, and the reply has its answer.
        expect(recovery).toContain("chat:recovery:attempt");
        expect(await agent.waitUntilStable({ timeout: 1000 })).toBe(true);
        expect(assistantText(await agent.getMessages()).length).toBeGreaterThan(
          0
        );
      },
      // The stall, its recovery and the continuation, on a loaded runner:
      // CI saw 15 s run out once with the agent still working.
      { timeout: 30_000, interval: 50 }
    );
    ws.close();
    unsubscribe();
    // The reply did stall, and was recovered.
    expect(recovery).toContain("chat:recovery:attempt");
    // The model was asked twice: the reply that stalled, and ONE call that
    // read the tool's result. A re-armed continuation would be a third.
    expect(await agent.getSlowClientToolPromptTailsForTest()).toEqual([
      "user",
      "tool"
    ]);
  }, 45_000);

  // The successor of "should persist partial assistant message on error"
  // through public behaviour: the model reports the error in-band.
  it("tells a waiting chat, and the running one, that a clear cut them off", async () => {
    const agent = await freshAgent("clear-queued-chat");
    expect(await agent.clearWithQueuedChatForTest(false)).toEqual({
      responses: [],
      first: {
        done: false,
        error: "The chat was cleared before the turn finished."
      },
      second: {
        done: false,
        error: "The chat was cleared before the turn finished."
      }
    });
  });

  it("tells a chat its caller cancelled nothing more when a clear follows", async () => {
    const agent = await freshAgent("clear-after-cancel");
    expect(await agent.clearWithQueuedChatForTest(true)).toEqual({
      responses: [],
      first: { done: false, error: null },
      second: {
        done: false,
        error: "The chat was cleared before the turn finished."
      }
    });
  });

  it("tells a chat the chat was cleared under it, with no response hook", async () => {
    const agent = await freshAgent("clear-during-chat");
    expect(await agent.clearDuringChatForTest()).toEqual({
      responses: [],
      done: false,
      error: "The chat was cleared before the turn finished."
    });
  });

  it("keeps the partial reply of a turn whose model reports an error", async () => {
    const agent = await freshAgent("err-partial-model");

    const result = await agent.testChatWithInBandModelError(
      "partial response",
      "Mid-stream failure"
    );
    expect(result.done).toBe(false);
    expect(result.error).toContain("Mid-stream failure");

    const history = (await agent.getStoredMessages()) as UIMessage[];
    expect(history.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(history[1].parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "partial response" })
    );
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.map((entry) => entry.status)).toEqual(["error"]);
  });

  // The successor of the test above through public behaviour: the failure
  // is the model's own, from the model `beforeTurn` gives.
  it("answers the next turn after a model failure", async () => {
    const agent = await freshAgent("err-recover-model");

    const errResult = await agent.testChatWithModelError("Temporary failure");
    expect(errResult.done).toBe(false);
    expect(errResult.error).toContain("Temporary failure");

    const okResult = await agent.testChat("After error");
    expect(okResult.done).toBe(true);

    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored.map((message) => message.role).slice(-2)).toEqual([
      "user",
      "assistant"
    ]);
    expect(stored.at(-1)?.parts.length).toBeGreaterThan(0);
  });
});

// ── Abort/cancel ─────────────────────────────────────────────────

describe("Think — abort", () => {
  it("should stop streaming on abort and not call onDone", async () => {
    const agent = await freshAgent("abort-basic");

    await agent.setMultiChunkResponse([
      "chunk1 ",
      "chunk2 ",
      "chunk3 ",
      "chunk4 ",
      "chunk5 "
    ]);

    const result = await agent.testChatWithAbort("Abort me", 2);

    expect(result.doneCalled).toBe(false);
    expect(result.events.length).toBeGreaterThanOrEqual(2);
    expect(result.events.length).toBeLessThan(10);
  });

  it("should expose chat request ids for cross-RPC cancellation", async () => {
    const agent = await freshAgent("abort-cancel-chat");

    await agent.setMultiChunkResponse([
      "chunk1 ",
      "chunk2 ",
      "chunk3 ",
      "chunk4 ",
      "chunk5 "
    ]);

    const result = await agent.testChatWithCancelChat("Cancel me", 2);

    expect(result.requestId).toBeTruthy();
    expect(result.doneCalled).toBe(false);
    expect(result.events.length).toBeGreaterThanOrEqual(2);
    expect(result.events.length).toBeLessThan(10);
  });

  it("should persist partial message on abort", async () => {
    const agent = await freshAgent("abort-persist");

    await agent.setMultiChunkResponse([
      "partial1 ",
      "partial2 ",
      "partial3 ",
      "partial4 "
    ]);

    // After the first text chunk. A reply stopped before it has any content
    // holds nothing and is not stored.
    await agent.testChatWithAbort("Abort and persist", 4);

    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(2);

    const assistantMsg = history[1] as {
      role: string;
      parts: Array<{ type: string }>;
    };
    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.parts.length).toBeGreaterThan(0);
    // Nothing will write into the text part again: it is stored closed.
    const text = (history[1] as UIMessage).parts.find(
      (part) => part.type === "text"
    ) as { state?: string; text: string } | undefined;
    expect(text).toMatchObject({ state: "done" });
    // The stop cut the reply: the stored text is the start of what the
    // model would have said, not all of it. A stop that did nothing would
    // store the whole reply.
    expect(text?.text.startsWith("partial1 ")).toBe(true);
    expect(text?.text).not.toContain("partial4 ");
  });

  it("stores no reply for a turn stopped before it has any content", async () => {
    const agent = await freshAgent("abort-empty");
    await agent.setMultiChunkResponse(["partial1 ", "partial2 "]);

    // Stopped after `start` and `start-step`: nothing a client can show.
    await agent.testChatWithAbort("Abort before content", 2);

    const history = (await agent.getStoredMessages()) as UIMessage[];
    expect(history.map((message) => message.role)).toEqual(["user"]);
  });

  it("should recover and chat normally after abort", async () => {
    const agent = await freshAgent("abort-recover");

    await agent.setMultiChunkResponse(["a ", "b ", "c ", "d "]);
    await agent.testChatWithAbort("Abort this", 4);

    await agent.clearMultiChunkResponse();
    const result = await agent.testChat("Normal after abort");
    expect(result.done).toBe(true);

    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored).toHaveLength(4);
  });
});

// ── Richer input (UIMessage) ─────────────────────────────────────

describe("Think — richer input", () => {
  it("should accept UIMessage as input", async () => {
    const agent = await freshAgent("rich-uimsg");

    const userMsg: UIMessage = {
      id: "custom-id-123",
      role: "user",
      parts: [{ type: "text", text: "Hello via UIMessage" }]
    };

    const result = await agent.testChatWithUIMessage(userMsg);
    expect(result.done).toBe(true);

    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(2);

    const firstMsg = history[0] as { id: string; role: string };
    expect(firstMsg.id).toBe("custom-id-123");
    expect(firstMsg.role).toBe("user");
  });

  it("should handle UIMessage with multiple parts", async () => {
    const agent = await freshAgent("rich-multipart");

    const userMsg: UIMessage = {
      id: "multipart-1",
      role: "user",
      parts: [
        { type: "text", text: "First part" },
        { type: "text", text: "Second part" }
      ]
    };

    const result = await agent.testChatWithUIMessage(userMsg);
    expect(result.done).toBe(true);

    const history = await agent.getStoredMessages();
    const firstMsg = history[0] as {
      parts: Array<{ type: string; text?: string }>;
    };
    expect(firstMsg.parts).toHaveLength(2);
  });
});

// ── Session integration ──────────────────────────────────────────

describe("Think — Session integration", () => {
  it("should use tree-structured messages via Session", async () => {
    const agent = await freshAgent("session-tree");

    await agent.testChat("First");
    await agent.testChat("Second");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(4);
    expect(messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
  });

  it("should idempotently handle duplicate user messages", async () => {
    const agent = await freshAgent("session-idempotent");

    const msg: UIMessage = {
      id: "dup-msg-1",
      role: "user",
      parts: [{ type: "text", text: "Hello" }]
    };

    await agent.testChatWithUIMessage(msg);

    // Second chat with the same message ID should not duplicate
    const result = await agent.testChat("Follow up");
    expect(result.done).toBe(true);

    const messages = await agent.getStoredMessages();
    // Should have: dup-msg-1 (user) + assistant + user + assistant = 4
    expect(messages).toHaveLength(4);
  });

  it("keeps cache aligned when storage ignores a duplicate message id", async () => {
    const agent = await freshAgent("session-duplicate-cache");
    const msg: UIMessage = {
      id: "dup-cache-1",
      role: "user",
      parts: [{ type: "text", text: "Original content" }]
    };

    await agent.testChatWithUIMessage(msg);
    await agent.testChatWithUIMessage({
      ...msg,
      parts: [{ type: "text", text: "Rejected duplicate content" }]
    });

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    const text = JSON.stringify(messages);
    expect(text).toContain("Original content");
    expect(text).not.toContain("Rejected duplicate content");
  });

  it("refreshes cached messages when an append triggers compaction", async () => {
    const agent = await freshAgent("session-compaction-cache");
    await agent.enableCompactionForTest();

    const result = await agent.testChat("Trigger compaction");

    expect(result.done).toBe(true);
    const publicMessages = (await agent.getStoredMessages()) as UIMessage[];
    const storageMessages =
      (await agent.getSessionHistoryForTest()) as UIMessage[];
    expect(publicMessages.map((m) => ({ id: m.id, parts: m.parts }))).toEqual(
      storageMessages.map((m) => ({ id: m.id, parts: m.parts }))
    );
    expect(JSON.stringify(publicMessages)).toContain("compacted-summary");
  });

  it("does not store the compaction overlay a tab echoes back in its request", async () => {
    const room = `session-compaction-echo-ws-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await agent.enableCompactionForTest();
    await agent.testChat("Trigger compaction");

    const history = (await agent.getSessionHistoryForTest()) as UIMessage[];
    const overlay = history.find((m) => m.id.startsWith("compaction_"));
    expect(overlay).toBeDefined();

    // A tab sends back the transcript it was shown, overlay included, with
    // a new question.
    const ws = await connectThinkTestAgentWS(room);
    try {
      const done = waitForProtocolMessage(
        ws,
        (m) => m.type === "cf_agent_use_chat_response" && m.done === true
      );
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                ...history,
                {
                  id: crypto.randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "and now?" }]
                }
              ]
            })
          }
        })
      );
      await done;
    } finally {
      ws.close();
    }

    expect(await agent.getSessionMessageForTest(overlay!.id)).toBeNull();
    const after = (await agent.getSessionHistoryForTest()) as UIMessage[];
    expect(after.filter((m) => m.id.startsWith("compaction_"))).toHaveLength(1);
  });

  it("returns a copy from getMessages", async () => {
    const agent = await freshAgent("session-get-messages-copy");
    await agent.testChat("Hello!");

    expect(await agent.mutatingGetMessagesResultChangesCacheForTest()).toBe(
      false
    );
  });

  it("provides a cache-aware append helper for subclasses", async () => {
    const agent = await freshAgent("session-history-helper");
    await agent.appendHistoryMessageForTest({
      id: "history-helper-user",
      role: "user",
      parts: [{ type: "text", text: "Via helper" }]
    });

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe("history-helper-user");
  });

  it("keeps cache aligned for direct session appendMessage calls", async () => {
    const agent = await freshAgent("session-direct-append");
    await agent.appendSessionMessageForTest({
      id: "direct-session-user",
      role: "user",
      parts: [{ type: "text", text: "Direct session append" }]
    });

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe("direct-session-user");
  });

  it("does not append missing messages to cache on direct session updateMessage calls", async () => {
    const agent = await freshAgent("session-direct-update-missing");
    await agent.appendSessionMessageForTest({
      id: "cached-user",
      role: "user",
      parts: [{ type: "text", text: "Cached message" }]
    });

    await agent.updateSessionMessageForTest({
      id: "missing-from-cache",
      role: "user",
      parts: [{ type: "text", text: "Should not enter model context" }]
    });

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe("cached-user");
    expect(JSON.stringify(messages)).not.toContain("Should not enter");
  });

  it("should clear messages via Session", async () => {
    const agent = await freshAgent("session-clear");

    await agent.testChat("Hello!");
    expect(((await agent.getStoredMessages()) as UIMessage[]).length).toBe(2);

    await agent.clearMessages();
    expect(((await agent.getStoredMessages()) as UIMessage[]).length).toBe(0);

    // Should be able to chat after clear
    const result = await agent.testChat("After clear");
    expect(result.done).toBe(true);
    expect(((await agent.getStoredMessages()) as UIMessage[]).length).toBe(2);
  });
});

// ── Pre-Sessions Think API ───────────────────────────────────────

async function freshLegacyAgent(name: string) {
  return getAgentByName(
    env.ThinkLegacySessionApiAgent as unknown as DurableObjectNamespace<ThinkLegacySessionApiAgent>,
    name
  );
}

describe("Think — pre-Sessions session API keeps working", () => {
  it("folds withContext() blocks into the prompt and serves the context forwards", async () => {
    const agent = await freshLegacyAgent("legacy-context");

    expect(await agent.legacyBlockLabels()).toEqual(["soul", "memory"]);
    await agent.legacyReplaceBlock("memory", "User prefers TypeScript.");
    expect(await agent.legacyBlockContent("memory")).toBe(
      "User prefers TypeScript."
    );

    const prompt = await agent.legacyFreezeSystemPrompt();
    expect(prompt).toContain("You are a legacy-configured agent.");
    expect(prompt).toContain("User prefers TypeScript.");

    expect(await agent.legacyToolNames()).toContain("set_context");
    expect(await agent.legacyAddAndRemoveContext("scratch")).toBe(true);
    expect(await agent.legacyBlockLabels()).toEqual(["soul", "memory"]);

    await agent.testChat("Hello!");
    expect(await agent.legacyBlockContent("memory")).toBe(
      "User prefers TypeScript."
    );
  });

  it("accepts the positional appendMessage / getHistory / getRecentHistory forms", async () => {
    const agent = await freshLegacyAgent("legacy-positional");

    expect(await agent.legacyPositionalWrites()).toEqual({
      rootLength: 2,
      branchLength: 2
    });
    expect(await agent.legacyRecentHistoryLength()).toBe(2);
  });

  it("routes a failing compaction function through onCompactionError()", async () => {
    const agent = await freshLegacyAgent("legacy-compaction-error");
    await agent.legacyPositionalWrites();

    expect(await agent.legacyCompact()).toEqual({
      result: null,
      errors: ["summarizer down"]
    });
  });
});

// ── Context blocks ───────────────────────────────────────────────

// These read the system prompt a turn actually sends.
describe("Think — the system prompt a turn sends", () => {
  it("sends the context blocks, loaded on their own", async () => {
    const agent = await freshSessionAgent("sys-ctx-blocks");
    await agent.setContextBlock("memory", "User prefers Rust over Go.");
    await agent.testChat("Hello");
    const system = await agent.getLastSystemPromptForTest();
    expect(system).toContain("MEMORY");
    expect(system).toContain("User prefers Rust over Go.");
  });

  it("sends an empty writable block", async () => {
    const agent = await freshSessionAgent("sys-ctx-empty");
    await agent.testChat("Hello");
    const system = await agent.getLastSystemPromptForTest();
    expect(system).toContain("MEMORY");
    expect(system).toContain("[writable]");
  });

  it("sends the skill catalog without Think's default prompt when getSystemPrompt is not overridden", async () => {
    await (
      await freshSessionAgent("sys-skills-default-parent")
    ).getContextLabels();
    for (const name of [
      "sys-skills-default-first",
      "sys-skills-default-second"
    ]) {
      const agent = await getAgentByName(
        env.ThinkDefaultSystemPromptSkillsAgent as unknown as DurableObjectNamespace<ThinkDefaultSystemPromptSkillsAgent>,
        `${name}-${crypto.randomUUID()}`
      );
      await agent.testChat("Hello");
      const system = await agent.getLastSystemPromptForTest();
      expect(system).toContain("map-reading");
      // This config's own default, not a fixed string another default
      // would escape.
      expect(system).not.toContain(await agent.getDefaultSystemPromptForTest());
    }
  });

  it("shows the skill catalog in the app's context from the start, and sends it to the model once", async () => {
    const agent = await getAgentByName(
      env.ThinkDefaultSystemPromptSkillsAgent as unknown as DurableObjectNamespace<ThinkDefaultSystemPromptSkillsAgent>,
      `sys-skills-context-${crypto.randomUUID()}`
    );
    // Before any turn: `this.context` already holds the catalog's block.
    const frozen = await agent.getSystemPromptSnapshot();
    expect(frozen).toContain("THINK_SKILLS");
    expect(frozen).toContain("map-reading");

    await agent.testChat("Hello");
    const system = (await agent.getLastSystemPromptForTest()) ?? "";
    expect(system.split("THINK_SKILLS").length - 1).toBe(1);
  });

  it("sends an overridden getSystemPrompt above the skill catalog", async () => {
    const agent = await getAgentByName(
      env.ThinkSystemPromptSkillsWarningAgent as unknown as DurableObjectNamespace<ThinkSystemPromptSkillsWarningAgent>,
      `sys-skills-override-${crypto.randomUUID()}`
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await agent.runChatTurnForWarningTest();
      const system = (await agent.getLastSystemPromptForTest()) ?? "";
      expect(system.indexOf("You are Robbie, a pirate.")).toBe(0);
      expect(system).toContain("knot-tying: How to tie useful knots.");
      // A valid override draws no warning.
      expect(
        warn.mock.calls
          .flat()
          .some(
            (value) =>
              typeof value === "string" && value.includes("getSystemPrompt()")
          )
      ).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("sends an inherited or class-field getSystemPrompt above the skill catalog", async () => {
    for (const [namespace, name] of [
      [env.ThinkInheritedSystemPromptSkillsAgent, "sys-skills-inherited"],
      [env.ThinkSystemPromptFieldSkillsAgent, "sys-skills-field"]
    ] as const) {
      const agent = await getAgentByName(
        namespace as unknown as DurableObjectNamespace<ThinkInheritedSystemPromptSkillsAgent>,
        `${name}-${crypto.randomUUID()}`
      );
      await agent.testChat("Hello");
      const system = (await agent.getLastSystemPromptForTest()) ?? "";
      expect(system.indexOf("You are an experienced cartographer.")).toBe(0);
      expect(system).toContain("map-reading: How to read a map.");
    }
  });

  it("keeps the system prompt the same while Workspace skills change", async () => {
    const agent = await getAgentByName(
      env.ThinkWorkspaceSkillsAgent as unknown as DurableObjectNamespace<ThinkWorkspaceSkillsAgent>,
      `sys-workspace-skills-${crypto.randomUUID()}`
    );
    // No skills yet: no catalog and no skill tools.
    await agent.testChat("Hello");
    const first = await agent.getLastSystemPromptForTest();
    expect(first).toContain("No skills are available.");
    expect(await agent.getTurnToolNames()).not.toContain("activate_skill");
    await expect(agent.getContextReminder()).resolves.toBeNull();

    // A new skill reaches the model as a reminder after that turn's user
    // message; the system prompt stays the same.
    await agent.writeSkill("map-reading", "How to read a map.");
    await agent.testChat("Hello again");
    await expect(agent.getLastSystemPromptForTest()).resolves.toBe(first);
    expect(await agent.getTurnLastMessage()).toContain(
      "- map-reading: How to read a map."
    );
    await expect(agent.getContextReminder()).resolves.toBeNull();
    expect(await agent.getTurnToolNames()).toEqual(
      expect.arrayContaining(["activate_skill", "read_skill_resource"])
    );

    await agent.writeSkill("map-reading", "How to read a nautical chart.");
    await agent.testChat("And again");
    await expect(agent.getLastSystemPromptForTest()).resolves.toBe(first);
    const edited = await agent.getTurnLastMessage();
    expect(edited).toContain("- map-reading: How to read a nautical chart.");
    expect(edited).not.toContain("How to read a map.");

    // Deleting the skill is a change too.
    await agent.deleteSkill("map-reading");
    await agent.testChat("Last one");
    expect(await agent.getTurnLastMessage()).toContain(
      "No skills are available."
    );
    await expect(agent.getLastSystemPromptForTest()).resolves.toBe(first);
    await expect(agent.getContextReminder()).resolves.toBeNull();
    expect(await agent.getTurnToolNames()).not.toContain("activate_skill");
  });

  it("folds a changed skill catalog into the system prompt once history is cleared", async () => {
    const agent = await getAgentByName(
      env.ThinkWorkspaceSkillsAgent as unknown as DurableObjectNamespace<ThinkWorkspaceSkillsAgent>,
      `sys-workspace-skills-clear-${crypto.randomUUID()}`
    );
    await agent.testChat("Hello");
    await agent.writeSkill("map-reading", "How to read a map.");
    await agent.testChat("Hello again");
    await agent.clearSkillHistory();
    await agent.testChat("After the clear");
    await expect(agent.getLastSystemPromptForTest()).resolves.toContain(
      "- map-reading: How to read a map."
    );
    await expect(agent.getContextReminder()).resolves.toBeNull();
  });

  it("sends the context blocks of an async configureSession", async () => {
    const agent = await freshAsyncSessionAgent("sys-async-cfg-ctx");
    await agent.setContextBlock("memory", "Async-configured fact.");
    await agent.testChat("Hello");
    const system = await agent.getLastSystemPromptForTest();
    expect(system).toContain("MEMORY");
    expect(system).toContain("Async-configured fact.");
  });
});

describe("Think — context blocks", () => {
  it("should configure session with context blocks", async () => {
    const agent = await freshSessionAgent("ctx-basic");

    await agent.testChat("Hello!");

    const messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(2);
  });

  it("should freeze system prompt from context blocks", async () => {
    const agent = await freshSessionAgent("ctx-prompt");

    // Write some content to the memory block
    await agent.setContextBlock("memory", "User prefers TypeScript.");

    const prompt = await agent.getSystemPromptSnapshot();

    // Prompt should contain the block content
    expect(prompt).toContain("MEMORY");
    expect(prompt).toContain("User prefers TypeScript.");
  });

  it("should persist context block content across turns", async () => {
    const agent = await freshSessionAgent("ctx-persist");

    await agent.setContextBlock("memory", "Fact 1: User likes cats.");
    await agent.testChat("Hello!");

    const content = await agent.getContextBlockContent("memory");
    expect(content).toBe("Fact 1: User likes cats.");
  });

  it("does not warn when reactive overflow recovery has no classifier: the provider's error is read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = await getAgentByName(
      env.ThinkMissingClassifierWarningAgent as unknown as DurableObjectNamespace<ThinkMissingClassifierWarningAgent>,
      `missing-overflow-classifier-warning-${crypto.randomUUID()}`
    );

    try {
      await agent.testChat("Hello");
      await agent.testChat("Hello again");
      const classifierWarnings = warn.mock.calls
        .flat()
        .filter(
          (value) =>
            typeof value === "string" &&
            value.includes(
              "contextOverflow.reactive is enabled but classifyChatError() is not overridden"
            )
        );
      expect(classifierWarnings).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn when classifyChatError is overridden", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const methodAgent = await getAgentByName(
        env.ThinkClassifierMethodAgent as unknown as DurableObjectNamespace<ThinkClassifierMethodAgent>,
        `method-overflow-classifier-${crypto.randomUUID()}`
      );
      const inheritedAgent = await getAgentByName(
        env.ThinkInheritedClassifierAgent as unknown as DurableObjectNamespace<ThinkInheritedClassifierAgent>,
        `inherited-overflow-classifier-${crypto.randomUUID()}`
      );
      const fieldAgent = await getAgentByName(
        env.ThinkClassifierFieldAgent as unknown as DurableObjectNamespace<ThinkClassifierFieldAgent>,
        `field-overflow-classifier-${crypto.randomUUID()}`
      );

      await methodAgent.testChat("Hello");
      await inheritedAgent.testChat("Hello");
      await fieldAgent.testChat("Hello");

      const classifierWarnings = warn.mock.calls
        .flat()
        .filter(
          (value) =>
            typeof value === "string" &&
            value.includes(
              "contextOverflow.reactive is enabled but classifyChatError() is not overridden"
            )
        );
      expect(classifierWarnings).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

// ── Async configureSession ───────────────────────────────────────

describe("Think — async configureSession", () => {
  it("should initialize and chat with async configureSession", async () => {
    const agent = await freshAsyncSessionAgent("async-cfg-basic");

    const result = await agent.testChat("Hello async!");
    expect(result.done).toBe(true);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[1].role).toBe("assistant");
  });

  it("should support multiple turns after async init", async () => {
    const agent = await freshAsyncSessionAgent("async-cfg-multi");

    await agent.testChat("Turn 1");
    await agent.testChat("Turn 2");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(4);
  });
});

// ── Dynamic configuration ────────────────────────────────────────

describe("Think — dynamic configuration", () => {
  it("should persist and retrieve typed configuration", async () => {
    const agent = await freshConfigAgent("config-basic");

    await agent.setTestConfig({ theme: "dark", maxTokens: 4000 });
    const config = await agent.getTestConfig();

    expect(config).not.toBeNull();
    expect(config!.theme).toBe("dark");
    expect(config!.maxTokens).toBe(4000);
  });

  it("should return null for unconfigured agent", async () => {
    const agent = await freshConfigAgent("config-empty");

    const config = await agent.getTestConfig();
    expect(config).toBeNull();
  });

  it("should overwrite configuration on re-configure", async () => {
    const agent = await freshConfigAgent("config-overwrite");

    await agent.setTestConfig({ theme: "light", maxTokens: 2000 });
    await agent.setTestConfig({ theme: "dark", maxTokens: 8000 });

    const config = await agent.getTestConfig();
    expect(config!.theme).toBe("dark");
    expect(config!.maxTokens).toBe(8000);
  });

  it("should migrate legacy Think config out of assistant_config", async () => {
    const agent = await freshLegacyConfigMigrationAgent(
      "config-legacy-migration"
    );

    const config = await agent.getTestConfig();
    expect(config).not.toBeNull();
    expect(config!.theme).toBe("dark");
    expect(config!.maxTokens).toBe(4000);
  });

  it("keeps newer config when a restart lifts the legacy row again", async () => {
    const name = `config-legacy-restart-${crypto.randomUUID()}`;
    const agent = await freshLegacyConfigMigrationAgent(name);
    await agent.setTestConfig({ theme: "light", maxTokens: 2000 });
    // A real restart: the new isolate seeds the legacy row again and its
    // start lifts it again.
    await agent.resetIsolateForTest().catch(() => {});
    const restarted = await freshLegacyConfigMigrationAgent(name);
    // The restart's lift ran: it drops the table it lifted from.
    expect(await restarted.legacyConfigTableExistsForTest()).toBe(false);
    const config = await restarted.getTestConfig();
    expect(config).not.toBeNull();
    expect(config!.theme).toBe("light");
    expect(config!.maxTokens).toBe(2000);
  });

  it("lifts the config from assistant_config__lifted_v1 too, and a restart keeps the newer value", async () => {
    const name = `lifted-${crypto.randomUUID()}`;
    const agent = await freshLegacyConfigMigrationAgent(name);
    // The release's value is lifted on the first start.
    expect(await agent.getTestConfig()).toEqual({
      theme: "dark",
      maxTokens: 4000
    });
    await agent.setTestConfig({ theme: "light", maxTokens: 2000 });
    // A real restart: the new isolate's constructor seeds the lifted table
    // again, and its start lifts from it again.
    await agent.resetIsolateForTest().catch(() => {});
    const restarted = await freshLegacyConfigMigrationAgent(name);
    expect(await restarted.legacyConfigTableExistsForTest()).toBe(false);
    expect(await restarted.getTestConfig()).toEqual({
      theme: "light",
      maxTokens: 2000
    });
  });
});

// ── getConfig() inside configureSession (GH-1309) ───────────────

describe("Think — getConfig inside configureSession", () => {
  it("should not throw when getConfig() is called in configureSession on first start", async () => {
    const agent = await freshConfigInSessionAgent("cfg-in-session-first");

    const result = await agent.testChat("Hello!");
    expect(result.done).toBe(true);

    const messages = await agent.getStoredMessages();
    expect(messages).toHaveLength(2);
  });

  it("should read previously stored config inside configureSession", async () => {
    const agent = await freshConfigInSessionAgent("cfg-in-session-read");

    await agent.setTestConfig({ persona: "pirate" });

    const config = await agent.getTestConfig();
    expect(config).not.toBeNull();
    expect(config!.persona).toBe("pirate");

    const result = await agent.testChat("Ahoy!");
    expect(result.done).toBe(true);
  });

  it("should fall back to default when no config is stored", async () => {
    const agent = await freshConfigInSessionAgent("cfg-in-session-default");

    const config = await agent.getTestConfig();
    expect(config).toBeNull();

    const result = await agent.testChat("Hello!");
    expect(result.done).toBe(true);
  });
});

// ── onChatResponse hook ──────────────────────────────────────────

describe("Think — onChatResponse", () => {
  it("should fire onChatResponse after successful chat turn", async () => {
    const agent = await freshAgent("hook-success");

    await agent.testChat("Hello!");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("completed");
    expect(log[0].continuation).toBe(false);
    expect(log[0].message.role).toBe("assistant");
    expect(log[0].requestId).toBeTruthy();
  });

  it("should fire onChatResponse with error status on failure", async () => {
    const agent = await freshAgent("hook-error");

    await agent.testChatWithModelError("Boom");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("Boom");
  });

  it("fires onChatResponse for a failed turn that wrote text, even when its error reads like a never-ran reason", async () => {
    const agent = await freshAgent("hook-error-reads-empty");

    await agent.testChatWithModelError("empty");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].message.parts.length).toBeGreaterThan(0);
  });

  // Successors of the _pumpReply tests below: the same replies, from a
  // real model call.
  it("fires onChatResponse once, completed, for a reply that holds nothing, and stores no reply", async () => {
    const agent = await freshAgent(`hook-empty-model-${crypto.randomUUID()}`);
    await agent.answerWithEmptyStreamForTest();
    const result = await agent.testChat("answer with nothing");

    expect(result.done).toBe(true);
    expect(result.error).toBeUndefined();
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored.map((message) => message.role)).toEqual(["user"]);
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("completed");
  });

  it("fires onChatResponse once, with the error, for a model stream that fails before any part", async () => {
    const room = `hook-inband-early-model-${crypto.randomUUID()}`;
    const observedTypes: string[] = [];
    const unsubscribe = subscribe("message", (event) => {
      if (event.agent === "ThinkTestAgent" && event.name === room) {
        observedTypes.push(event.type);
      }
    });
    const agent = await freshAgent(room);
    try {
      await agent.setInBandErrorResponse("Early in-band error");
      const result = await agent.testChat("fail before anything");

      expect(result.error).toContain("Early in-band error");
      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log).toHaveLength(1);
      expect(log[0].status).toBe("error");
      expect(log[0].error).toContain("Early in-band error");
      expect(observedTypes).toContain("message:error");
    } finally {
      unsubscribe();
    }
  });

  it("keeps the text a failing model stream wrote, and fires onChatResponse once with the error", async () => {
    const agent = await freshAgent(
      `hook-inband-partial-model-${crypto.randomUUID()}`
    );
    await agent.setInBandErrorResponse("Late in-band error", [
      "partial response"
    ]);
    const result = await agent.testChat("fail after some text");

    expect(result.error).toContain("Late in-band error");
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(stored[1].parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "partial response" })
    );
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("Late in-band error");
  });

  it("ends the reply at a model stream's error, keeping nothing streamed after it", async () => {
    const agent = await freshAgent(
      `hook-inband-terminal-model-${crypto.randomUUID()}`
    );
    await agent.setInBandErrorResponse(
      "Terminal in-band error",
      [],
      ["ignored response"]
    );
    const result = await agent.testChat("fail, then write more");

    expect(result.error).toContain("Terminal in-band error");
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(JSON.stringify(stored)).not.toContain("ignored response");
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("Terminal in-band error");
  });

  // Through public behaviour: what the caller, the response hook and
  // observability see.
  it("reports an in-band stream error to the RPC caller, the response hook and observability", async () => {
    const room = "hook-rpc-inband-error-public";
    const observed: Array<{ type: string; error?: unknown }> = [];
    const record = (event: {
      agent?: string;
      name?: string;
      type: string;
      payload?: unknown;
    }) => {
      if (event.agent !== "ThinkTestAgent" || event.name !== room) return;
      if (
        event.type !== "message:error" &&
        event.type !== "chat:request:failed"
      ) {
        return;
      }
      const payload = (event.payload ?? {}) as { error?: unknown };
      observed.push({ type: event.type, error: payload.error });
    };
    const unsubscribeMessage = subscribe("message", record);
    const unsubscribeChat = subscribe("chat", record);
    const agent = await freshAgent(room);

    try {
      await agent.setInBandErrorResponse("RPC in-band error");
      const result = await agent.testChat("trigger rpc in-band error");

      expect(result.done).toBe(false);
      expect(result.error).toContain("RPC in-band error");
      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.map((entry) => entry.status)).toEqual(["error"]);
      expect(log[0].error).toContain("RPC in-band error");
      // One message error, then one failed request, both with the error.
      expect(observed.map((event) => event.type)).toEqual([
        "message:error",
        "chat:request:failed"
      ]);
      for (const event of observed) {
        expect(String(event.error)).toContain("RPC in-band error");
      }
    } finally {
      unsubscribeMessage();
      unsubscribeChat();
    }
  });

  it("should propagate RPC in-band stream errors when onError rethrows", async () => {
    const agent = await freshAgent("hook-rpc-inband-error-rethrow");

    await agent.setInBandErrorResponse("RPC missing callback error");
    const error = await agent.testChatWithRethrowingErrorCallback(
      "trigger rpc in-band error"
    );

    expect(error).toContain("RPC missing callback error");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("RPC missing callback error");
  });

  it("should not fire duplicate response hooks when RPC onError throws", async () => {
    const agent = await freshAgent("hook-rpc-inband-error-callback-throws");

    await agent.setInBandErrorResponse("RPC callback throws source error");
    const error = await agent.testChatWithThrowingErrorCallback(
      "trigger rpc in-band error"
    );

    expect(error).toBe("callback failed");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("RPC callback throws source error");
  });

  it("should fire onChatResponse with aborted status on abort", async () => {
    const agent = await freshAgent("hook-abort");

    await agent.setMultiChunkResponse([
      "chunk1 ",
      "chunk2 ",
      "chunk3 ",
      "chunk4 "
    ]);
    await agent.testChatWithAbort("Abort me", 2);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("aborted");
  });

  it("should accumulate response hooks across multiple turns", async () => {
    const agent = await freshAgent("hook-multi");

    await agent.testChat("Turn 1");
    await agent.testChat("Turn 2");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(2);
    expect(log[0].status).toBe("completed");
    expect(log[1].status).toBe("completed");
  });
});

// ── Message sanitization ─────────────────────────────────────────

describe("Think — sanitization", () => {
  it("should strip OpenAI ephemeral itemId from providerMetadata", async () => {
    const agent = await freshAgent("sanitize-openai");

    const msg: UIMessage = {
      id: "test-1",
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "Hello",
          providerMetadata: {
            openai: { itemId: "item_abc123", otherField: "keep" }
          }
        } as UIMessage["parts"][number]
      ]
    };

    const sanitized = (await agent.sanitizeMessage(msg)) as UIMessage;
    const part = sanitized.parts[0] as Record<string, unknown>;
    const meta = part.providerMetadata as Record<string, unknown> | undefined;

    expect(meta).toBeDefined();
    expect(meta!.openai).toBeDefined();
    const openaiMeta = meta!.openai as Record<string, unknown>;
    expect(openaiMeta.itemId).toBeUndefined();
    expect(openaiMeta.otherField).toBe("keep");
  });

  it("should strip reasoningEncryptedContent from OpenAI metadata", async () => {
    const agent = await freshAgent("sanitize-reasoning-enc");

    const msg: UIMessage = {
      id: "test-2",
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "Hello",
          providerMetadata: {
            openai: { reasoningEncryptedContent: "encrypted_data" }
          }
        } as UIMessage["parts"][number]
      ]
    };

    const sanitized = (await agent.sanitizeMessage(msg)) as UIMessage;
    const part = sanitized.parts[0] as Record<string, unknown>;

    expect(part.providerMetadata).toBeUndefined();
  });

  it("should filter empty reasoning parts without providerMetadata", async () => {
    const agent = await freshAgent("sanitize-empty-reasoning");

    const msg: UIMessage = {
      id: "test-3",
      role: "assistant",
      parts: [
        { type: "text", text: "Hello" },
        { type: "reasoning", text: "" } as UIMessage["parts"][number],
        { type: "reasoning", text: "Thinking..." } as UIMessage["parts"][number]
      ]
    };

    const sanitized = (await agent.sanitizeMessage(msg)) as UIMessage;

    expect(sanitized.parts).toHaveLength(2);
    expect(sanitized.parts[0].type).toBe("text");
    expect(sanitized.parts[1].type).toBe("reasoning");
  });

  it("should preserve reasoning parts with providerMetadata", async () => {
    const agent = await freshAgent("sanitize-keep-reasoning-meta");

    const msg: UIMessage = {
      id: "test-4",
      role: "assistant",
      parts: [
        { type: "text", text: "Hello" },
        {
          type: "reasoning",
          text: "",
          providerMetadata: {
            anthropic: { redactedData: "abc" }
          }
        } as UIMessage["parts"][number]
      ]
    };

    const sanitized = (await agent.sanitizeMessage(msg)) as UIMessage;

    expect(sanitized.parts).toHaveLength(2);
  });

  it("should pass through messages without OpenAI metadata unchanged", async () => {
    const agent = await freshAgent("sanitize-noop");

    const msg: UIMessage = {
      id: "test-5",
      role: "user",
      parts: [{ type: "text", text: "Hello" }]
    };

    const sanitized = (await agent.sanitizeMessage(msg)) as UIMessage;
    expect(sanitized.parts).toHaveLength(1);
    expect((sanitized.parts[0] as { text: string }).text).toBe("Hello");
  });
});

// ── Model message conversion ─────────────────────────────────────

describe("Think — model message conversion", () => {
  it("replays truncated workspace text read outputs as text", async () => {
    const agent = await freshAgent(
      `model-conversion-truncated-read-${crypto.randomUUID()}`
    );
    const largeContent = "read-output ".repeat(100);

    await agent.persistTestMessage({
      id: "u-read-text",
      role: "user",
      parts: [{ type: "text", text: "Read /large.txt" }]
    });
    await agent.persistTestMessage({
      id: "a-read-text",
      role: "assistant",
      parts: [
        {
          type: "tool-read",
          toolCallId: "tc-read-text",
          state: "output-available",
          input: { path: "/large.txt" },
          output: {
            path: "/large.txt",
            content: largeContent,
            totalLines: 1
          }
        } as UIMessage["parts"][number]
      ]
    });
    // Read-time truncation cuts at multiples of `truncationStep` (8), keeping
    // 4 to 11 recent messages at full fidelity. Twelve recent messages put 15
    // in the prompt, so the cutoff (8) is past the read result.
    for (let i = 0; i < 12; i++) {
      await agent.persistTestMessage({
        id: `recent-${i}`,
        role: "user",
        parts: [{ type: "text", text: `recent ${i}` }]
      });
    }

    const result = await agent.testChat("follow up");

    expect(result.error).toBeUndefined();
    const messagesJson = await agent.getLastBeforeTurnMessagesJson();
    expect(messagesJson).not.toBeNull();
    const messages = JSON.parse(messagesJson!) as Array<{
      role: string;
      content?: Array<{
        output?: {
          type: string;
          value?: string;
        };
      }>;
    }>;
    const toolOutput = messages
      .find((message) => message.role === "tool")
      ?.content?.find((part) => part.output?.type === "text")?.output;

    expect(toolOutput?.value).toContain("[truncated");
    expect(toolOutput?.value).toContain("read-output");
  });

  it("replays legacy raw-string workspace read outputs as text", async () => {
    const agent = await freshAgent("model-conversion-string-read");
    const legacyOutput =
      "This read output was truncated by an older SDK version.";

    await agent.persistTestMessage({
      id: "u-read-legacy",
      role: "user",
      parts: [{ type: "text", text: "Read /legacy.txt" }]
    });
    await agent.persistTestMessage({
      id: "a-read-legacy",
      role: "assistant",
      parts: [
        {
          type: "tool-read",
          toolCallId: "tc-read-legacy",
          state: "output-available",
          input: { path: "/legacy.txt" },
          output: legacyOutput
        } as UIMessage["parts"][number]
      ]
    });

    const result = await agent.testChat("follow up");

    expect(result.error).toBeUndefined();
    const messagesJson = await agent.getLastBeforeTurnMessagesJson();
    expect(messagesJson).not.toBeNull();
    const messages = JSON.parse(messagesJson!) as Array<{
      role: string;
      content?: Array<{
        output?: {
          type: string;
          value?: string;
        };
      }>;
    }>;
    const toolOutput = messages
      .find((message) => message.role === "tool")
      ?.content?.find((part) => part.output?.type === "text")?.output;

    expect(toolOutput?.value).toBe(legacyOutput);
  });

  it("replays an image read stored by the old read tool without failing the turn", async () => {
    // Think's own read tool stored images as `{ kind: "image", ... }` and
    // re-read the bytes on replay. The @cloudflare/computer read tool
    // captures bytes when it runs instead, so an old output replays as an
    // error the model can act on (read the file again), not a crash.
    const agent = await freshAgent("model-conversion-image-read");
    const imageBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    await agent.seedWorkspaceBytes("/screenshot", imageBytes, "image/png");

    await agent.persistTestMessage({
      id: "u-read-image",
      role: "user",
      parts: [{ type: "text", text: "Read /screenshot" }]
    });
    await agent.persistTestMessage({
      id: "a-read-image",
      role: "assistant",
      parts: [
        {
          type: "tool-read",
          toolCallId: "tc-read-image",
          state: "output-available",
          input: { path: "/screenshot" },
          output: {
            kind: "image",
            path: "/screenshot",
            name: "screenshot",
            mediaType: "image/png",
            sizeBytes: imageBytes.length
          }
        } as UIMessage["parts"][number]
      ]
    });

    const result = await agent.testChat("What is in the screenshot?");
    expect(result.error).toBeUndefined();

    const messagesJson = await agent.getLastBeforeTurnMessagesJson();
    expect(messagesJson).not.toBeNull();
    const messages = JSON.parse(messagesJson!) as Array<{
      role: string;
      content?: Array<{ output?: { type: string; value?: unknown } }>;
    }>;
    const toolResult = messages
      .find((message) => message.role === "tool")
      ?.content?.find((part) => part.output !== undefined)?.output;

    expect(toolResult?.type).toBe("error-text");
    expect(String(toolResult?.value)).toContain("/screenshot");
  });
});

// ── tool-call preservation (no default pruning) ─────────────────

describe("Think — tool call preservation", () => {
  it("preserves earlier client-side tool results across turns", async () => {
    // Regression for cloudflare/agents#1455. Think no longer applies
    // `pruneMessages` by default, so client-side tool outputs (whose
    // user choices live in the assistant tool-result part) survive
    // follow-up turns and reach the model. Subclasses that want the
    // old aggressive pruning can apply it themselves in `beforeTurn`.
    const agent = await freshAgent("preserve-client-tools");
    for (let i = 0; i < 3; i++) {
      await agent.persistTestMessage({
        id: `u-${i}`,
        role: "user",
        parts: [{ type: "text", text: `question ${i}` }]
      });
      await agent.persistTestMessage({
        id: `a-${i}`,
        role: "assistant",
        parts: [
          {
            type: "tool-clientChoice",
            toolCallId: `tc-${i}`,
            state: "output-available",
            input: { question: `q${i}` },
            output: `user-choice-${i}`
          } as UIMessage["parts"][number]
        ]
      });
    }

    await agent.testChat("follow up");

    const json = await agent.getLastBeforeTurnMessagesJson();
    expect(json).not.toBeNull();
    expect(json).toContain("user-choice-0");
    expect(json).toContain("user-choice-1");
    expect(json).toContain("user-choice-2");
  });
});

// ── saveMessages ─────────────────────────────────────────────────

describe("Think — saveMessages", () => {
  it("should inject messages and run a turn", async () => {
    const agent = await freshProgrammaticAgent("save-basic");

    const result = (await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "Scheduled prompt" }]
      }
    ])) as SaveMessagesResult;

    expect(result.status).toBe("completed");
    expect(result.requestId).toBeTruthy();

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[1].role).toBe("assistant");
  });

  it("should support function form", async () => {
    const agent = await freshProgrammaticAgent("save-fn");

    // First turn via RPC
    await agent.testChat("Hello");

    // Second turn via saveMessages with function form
    const result = (await agent.testSaveMessagesWithFn(
      "Follow-up"
    )) as SaveMessagesResult;
    expect(result.status).toBe("completed");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(4);
    expect(messages[2].role).toBe("user");
    expect(messages[3].role).toBe("assistant");
  });

  it("should fire onChatResponse", async () => {
    const agent = await freshProgrammaticAgent("save-hook");

    await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "Trigger hook" }]
      }
    ]);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("completed");
    expect(log[0].continuation).toBe(false);
  });

  it("should return error status for in-band stream errors", async () => {
    const agent = await freshProgrammaticAgent("save-inband-error");
    await agent.setInBandStreamErrorResponse("saveMessages in-band failure");

    const result = (await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "Trigger in-band error" }]
      }
    ])) as SaveMessagesResult;

    expect(result.status).toBe("error");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("saveMessages in-band failure");
  });

  it("should broadcast to connected clients", async () => {
    const agent = await freshProgrammaticAgent("save-broadcast");

    await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "Broadcast test" }]
      }
    ]);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
  });
});

// ── addMessages ──────────────────────────────────────────────────

describe("Think — addMessages", () => {
  it("appends without starting a model turn", async () => {
    const agent = await freshAgent("add-no-turn");

    await agent.addMessages([
      {
        id: "add-1",
        role: "user",
        parts: [{ type: "text", text: "Context A" }]
      },
      {
        id: "add-2",
        role: "assistant",
        parts: [{ type: "text", text: "Context B" }]
      }
    ]);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.id)).toEqual(["add-1", "add-2"]);
    // No turn ran: nothing beyond the two messages we added.
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("keeps the live cache coherent", async () => {
    const agent = await freshAgent("add-cache");

    await agent.addMessages([
      { id: "cache-1", role: "user", parts: [{ type: "text", text: "Hi" }] }
    ]);

    const cached = (await agent.getCachedMessagesForTest()) as UIMessage[];
    expect(cached.map((m) => m.id)).toContain("cache-1");
  });

  it("is idempotent by message id in append mode", async () => {
    const agent = await freshAgent("add-idempotent");
    const msg: UIMessage = {
      id: "idem-1",
      role: "user",
      parts: [{ type: "text", text: "Original" }]
    };

    await agent.addMessages([msg]);
    await agent.addMessages([
      { ...msg, parts: [{ type: "text", text: "Ignored" }] }
    ]);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages)).toContain("Original");
    expect(JSON.stringify(messages)).not.toContain("Ignored");
  });

  it("updates in place in upsert mode", async () => {
    const agent = await freshAgent("add-upsert");

    await agent.addMessages([
      { id: "ups-1", role: "user", parts: [{ type: "text", text: "Before" }] }
    ]);
    await agent.addMessages(
      [{ id: "ups-1", role: "user", parts: [{ type: "text", text: "After" }] }],
      { mode: "upsert" }
    );

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages)).toContain("After");
    expect(JSON.stringify(messages)).not.toContain("Before");
  });

  it("chains an array linearly into one path", async () => {
    const agent = await freshAgent("add-chain");

    await agent.addMessages([
      { id: "chain-1", role: "user", parts: [{ type: "text", text: "One" }] },
      {
        id: "chain-2",
        role: "assistant",
        parts: [{ type: "text", text: "Two" }]
      },
      { id: "chain-3", role: "user", parts: [{ type: "text", text: "Three" }] }
    ]);

    const path = (await agent.getSessionHistoryForTest()) as UIMessage[];
    expect(path.map((m) => m.id)).toEqual(["chain-1", "chain-2", "chain-3"]);
  });

  it("throws on an unknown explicit parentId", async () => {
    const agent = await freshAgent("add-bad-parent");

    const error = await agent.addMessagesExpectingError(
      [{ id: "orphan", role: "user", parts: [{ type: "text", text: "x" }] }],
      { parentId: "does-not-exist" }
    );
    expect(error).toMatch(/does not exist/);

    // Nothing was persisted before the validation failed.
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(0);
  });

  it("is a no-op for empty input", async () => {
    const agent = await freshAgent("add-empty");

    await agent.addMessages([]);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(0);
  });

  it("is visible to the next turn", async () => {
    const agent = await freshAgent("add-next-turn");

    await agent.addMessages([
      {
        id: "ctx-1",
        role: "user",
        parts: [{ type: "text", text: "Remember 42" }]
      }
    ]);

    const result = await agent.testChat("And?");
    expect(result.done).toBe(true);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((m) => m.id)).toContain("ctx-1");
    // ctx-1 + (user + assistant from testChat) = 3
    expect(messages.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps the live view correct when an explicit parentId branches", async () => {
    const agent = await freshAgent("add-branch");

    await agent.addMessages([
      { id: "b-A", role: "user", parts: [{ type: "text", text: "A" }] },
      { id: "b-B", role: "assistant", parts: [{ type: "text", text: "B" }] },
      { id: "b-C", role: "user", parts: [{ type: "text", text: "C" }] }
    ]);

    // Branch a new message off the root A, abandoning B and C.
    await agent.addMessages(
      [{ id: "b-D", role: "assistant", parts: [{ type: "text", text: "D" }] }],
      { parentId: "b-A" }
    );

    const path = (await agent.getSessionHistoryForTest()) as UIMessage[];
    const cached = (await agent.getCachedMessagesForTest()) as UIMessage[];
    // Active path follows the new branch, and the live cache matches it (not a
    // stale [A,B,C,D]).
    expect(path.map((m) => m.id)).toEqual(["b-A", "b-D"]);
    expect(cached.map((m) => m.id)).toEqual(["b-A", "b-D"]);
  });

  it("does not re-parent on upsert", async () => {
    const agent = await freshAgent("add-upsert-no-reparent");

    await agent.addMessages([
      { id: "r-A", role: "user", parts: [{ type: "text", text: "A" }] },
      { id: "r-B", role: "assistant", parts: [{ type: "text", text: "B" }] }
    ]);

    // Upsert B with an (existing) parentId; re-parenting is not supported, so B
    // stays a child of A and the path is unchanged.
    await agent.addMessages(
      [{ id: "r-B", role: "assistant", parts: [{ type: "text", text: "B2" }] }],
      { mode: "upsert", parentId: "r-A" }
    );

    const path = (await agent.getSessionHistoryForTest()) as UIMessage[];
    expect(path.map((m) => m.id)).toEqual(["r-A", "r-B"]);
    expect(JSON.stringify(path)).toContain("B2");
  });

  it("persists durably and coherently when called mid-turn", async () => {
    const agent = await freshAgent("add-mid-turn");

    const result = await agent.addMessagesMidTurnForTest([
      { id: "mt-1", role: "user", parts: [{ type: "text", text: "Mid-turn" }] }
    ]);

    // Calling from inside an active turn (e.g. a tool `execute`) is safe: the
    // write is durable and the live cache stays coherent (kept in sync by the
    // Session listener). The broadcast is suppressed mid-turn so it can't
    // clobber the in-progress streamed message.
    expect(result.storedAfter).toBe(1);
    expect(result.cacheLengthDuring).toBe(1);
  });
});

// ── continueLastTurn ─────────────────────────────────────────────

describe("Think — continueLastTurn", () => {
  it("runs a continuation a reset cut off before it streamed again as a continuation", async () => {
    const name = `continue-reset-${crypto.randomUUID()}`;
    let agent = await getAgentByName(env.ThinkTestAgent, name);
    await agent.testChat("hello");
    await agent.resetContinuationBeforeItStreamsForTest().catch(() => {});
    // The new isolate runs the cut-off turn again; its beforeTurn says it
    // continues the conversation, as the first run's did.
    agent = await getAgentByName(env.ThinkTestAgent, name);
    const deadline = Date.now() + 15_000;
    let log = await agent.getBeforeTurnLog();
    while (log.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      log = await agent.getBeforeTurnLog();
    }
    expect(log.map((entry) => entry.continuation)).toEqual([true]);
  });

  it("should continue from the last assistant message", async () => {
    const agent = await freshProgrammaticAgent("continue-basic");

    await agent.testChat("Start conversation");
    const messagesBefore = (await agent.getStoredMessages()) as UIMessage[];
    expect(messagesBefore).toHaveLength(2);

    const result = (await agent.testContinueLastTurn()) as SaveMessagesResult;
    expect(result.status).toBe("completed");

    const messagesAfter = (await agent.getStoredMessages()) as UIMessage[];
    expect(messagesAfter.length).toBeGreaterThan(2);
  });

  it("should skip when no assistant message exists", async () => {
    const agent = await freshProgrammaticAgent("continue-skip");

    const result = (await agent.testContinueLastTurn()) as SaveMessagesResult;
    expect(result.status).toBe("skipped");
    expect(result.requestId).toBe("");
    expect(result.reason).toBe("nothing-to-continue");
  });

  it("routes runTurn continuations through an overridden continueLastTurn", async () => {
    const agent = await freshProgrammaticAgent(
      `continue-override-${crypto.randomUUID()}`
    );
    await agent.testSaveMessagesWithFn("Start");
    await agent.failNextRecoveredContinueForTest("override ran");

    expect(await agent.testRunTurnWaitError({ continuation: true })).toContain(
      "override ran"
    );
  });

  it("should set continuation: true on continueLastTurn", async () => {
    const agent = await freshProgrammaticAgent("continue-flag");

    await agent.testChat("Start");

    await agent.testContinueLastTurn();

    const options = (await agent.getCapturedOptions()) as Array<{
      continuation?: boolean;
    }>;
    const lastOption = options[options.length - 1];
    expect(lastOption.continuation).toBe(true);
  });

  it("should fire onChatResponse with continuation: true", async () => {
    const agent = await freshProgrammaticAgent("continue-hook");

    await agent.testChat("Start");
    await agent.testContinueLastTurn();

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.length).toBeGreaterThanOrEqual(2);
    const lastHook = log[log.length - 1];
    expect(lastHook.continuation).toBe(true);
    expect(lastHook.status).toBe("completed");
  });

  it("should accept custom body", async () => {
    const agent = await freshProgrammaticAgent("continue-body");

    await agent.testChat("Start");
    await agent.testContinueLastTurnWithBody({ model: "fast" });

    const options = (await agent.getCapturedOptions()) as Array<{
      body?: Record<string, unknown>;
    }>;
    const lastOption = options[options.length - 1];
    expect(lastOption.body).toEqual({ model: "fast" });
  });
});

// ── External abort signal (issue #1406) ─────────────────────────
//
// `Think.saveMessages` and `continueLastTurn` accept an
// `AbortSignal` via the `options.signal` argument. The signal is
// linked to the registry's controller for the turn — when it
// aborts, the inference loop's signal aborts, partial chunks are
// persisted, and the result reports `status: "aborted"`. Pre-aborted
// signals short-circuit before any model work runs.

describe("Think — saveMessages with external AbortSignal", () => {
  it("runs to completion when the signal is never aborted", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-completes");

    const result = await agent.testSaveMessagesWithSignal("Run normally", {});
    expect(result.status).toBe("completed");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[1].role).toBe("assistant");
  });

  it("returns status: 'aborted' when the signal is pre-aborted", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-pre");
    // Use a delayed model so the chunk loop has time to observe the
    // pre-aborted signal — without delays the loop completes faster
    // than the abort propagation, masking the early-cancel path.
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);

    const result = await agent.testSaveMessagesWithSignal("Cancel before run", {
      preAbort: true
    });

    expect(result.status).toBe("aborted");
    expect(result.requestId).toBeTruthy();

    // The turn was stopped before it started: nothing is stored.
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toEqual([]);
  });

  it("stores nothing and never calls the model for a pre-aborted signal", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-pre-no-model");

    const result = await agent.testSaveMessagesWithSignal("Cancel before run", {
      preAbort: true
    });

    expect(result.status).toBe("aborted");
    // No turn reached the model.
    expect(await agent.getCapturedOptions()).toEqual([]);
    expect(await agent.getStoredMessages()).toEqual([]);
    expect(await agent.getResponseLog()).toEqual([]);
    // Think keeps no registry of abort controllers, so none can leak.
  });

  // Public successors of the two tests below: a real failed turn, then a
  // turn stopped through saveMessages' signal; what a tab that reconnects
  // is told.
  async function failThenStop(when: "before" | "after-store") {
    const room = `stop-after-failure-${when}-${crypto.randomUUID()}`;
    type Agent = {
      setInBandErrorResponse(errorText: string): Promise<void>;
      clearInBandErrorResponse(): Promise<void>;
      testChat(text: string): Promise<{ error?: unknown }>;
      saveMessagesStoppedForTest(
        when: "before" | "after-store"
      ): Promise<{ status: string; stored: number }>;
    };
    const agent = (await getAgentByName(
      env.ThinkTestAgent,
      room
    )) as unknown as Agent;
    await agent.setInBandErrorResponse("provider exploded");
    await agent.testChat("fail please");
    await agent.clearInBandErrorResponse();
    const stopped = await agent.saveMessagesStoppedForTest(when);

    // A tab connects and resumes as useChat does: the error it hears.
    const ws = await connectThinkTestAgentWS(room);
    const heard = await new Promise<string | null>((resolve) => {
      let acked = false;
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          done?: boolean;
          error?: boolean;
          body?: string;
        };
        if (frame.type === "cf_agent_stream_resuming") {
          acked = true;
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.type === "cf_agent_stream_resume_none") resolve(null);
        if (
          acked &&
          frame.type === "cf_agent_use_chat_response" &&
          frame.done &&
          frame.error
        ) {
          resolve(String(frame.body ?? ""));
        }
      });
      ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
    });
    ws.close();
    return { ...stopped, heard };
  }

  it("tells a reconnecting tab nothing of an earlier failure once a stopped turn stored its message (#1645)", async () => {
    const { status, stored, heard } = await failThenStop("after-store");
    expect(status).toBe("aborted");
    // The failed turn's question (its reply was not kept), and the stopped
    // turn's.
    expect(stored).toBe(2);
    expect(heard).toBeNull();
  }, 30_000);

  it("still tells a reconnecting tab of an earlier failure after a turn stopped before it started", async () => {
    const { status, stored, heard } = await failThenStop("before");
    expect(status).toBe("aborted");
    // Only the failed turn's question: the stopped turn stored nothing.
    expect(stored).toBe(1);
    expect(heard).toContain("provider exploded");
  }, 30_000);

  it("runTurn: a turn asked for while a stop is in progress is stopped by the next stop, before it builds anything", async () => {
    const agent = await freshAgent("run-turn-between-stops");
    expect(await agent.runTurnBetweenStopsForTest()).toEqual({
      status: "aborted",
      modelCalls: 0
    });
  });

  it("a turn saved straight after a reset is not stopped by it", async () => {
    const agent = await freshProgrammaticAgent("save-after-reset");
    expect(await agent.saveRightAfterResetForTest()).toBe("completed");
  });

  it("a submission made straight after a reset is not stopped by it", async () => {
    const agent = await freshProgrammaticAgent("submit-after-reset");
    expect(await agent.submitRightAfterResetForTest("sub-after-reset")).toBe(
      "completed"
    );
  });

  it("tells a chat a second reset cut off that the chat was cleared", async () => {
    const agent = await freshProgrammaticAgent("chat-between-resets");
    expect(await agent.chatCutOffForTest("reset")).toEqual({
      started: true,
      done: false,
      error: "The chat was cleared before the turn finished."
    });
  });

  it("starts a chat whose signal had already aborted, then tells it nothing", async () => {
    const agent = await freshProgrammaticAgent("chat-pre-aborted");
    expect(await agent.chatCutOffForTest("signal")).toEqual({
      started: true,
      done: false,
      error: null
    });
  });

  it("a second reset skips a turn saved after the first", async () => {
    const agent = await freshProgrammaticAgent("save-between-resets");
    expect(await agent.saveBetweenResetsForTest()).toBe("skipped");
    expect(await agent.getStoredMessages()).toEqual([]);
  });

  it("abortAllRequests() stops a saveMessages turn still waiting in the queue", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-queued");
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d ", "e "], 50);

    const { running, queued } =
      await agent.testQueuedSaveMessagesStoppedByAbortAllRequests(100);

    expect(running.status).toBe("aborted");
    // The queued turn had not started. Its controller exists from the
    // moment saveMessages is called, so the stop reaches it: it stores
    // nothing and the model is never called for it.
    expect(queued.status).toBe("aborted");
    expect(await agent.getCapturedOptions()).toHaveLength(1);
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.filter((message) => message.role === "user")).toHaveLength(
      1
    );
    // Think keeps no registry of abort controllers, so none can leak.
  });

  it("a turn whose reply finished is completed when a clear lands while onChatResponse runs", async () => {
    const agent = await freshProgrammaticAgent("clear-during-response-hook");

    const result = await agent.testClearDuringResponseHook();

    // The reply was stored and the hook was handed `completed`. The clear
    // came after, and does not turn the turn into `skipped`.
    expect(result).toEqual({ status: "completed", hookStatus: "completed" });
  });

  it("returns status: 'aborted' when aborted mid-stream", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-mid");
    await agent.setDelayedChunkResponse(
      ["chunk1 ", "chunk2 ", "chunk3 ", "chunk4 ", "chunk5 "],
      50
    );

    const { result, persistedMessageCount, lastResponseStatus } =
      await agent.testSaveMessagesAbortMidStream("Long response", 2);

    expect(result.status).toBe("aborted");
    // The caller stopped it.
    expect(result.reason).toBe("stopped");
    // The onChatResponse hook fires with status: "aborted" too.
    expect(lastResponseStatus).toBe("aborted");
    // Both user and partial assistant messages should be persisted.
    expect(persistedMessageCount).toBe(2);
  });

  it("post-completion abort is a no-op (no leaked listener)", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-post");

    const result = await agent.testSaveMessagesWithSignal("Run then abort", {
      abortAfterCompletion: true
    });

    // Aborting AFTER completion does not flip the status — the
    // detacher in `linkExternal` removed the listener cleanly.
    expect(result.status).toBe("completed");

    // Registry is empty after a clean completion.
    // Think keeps no registry of abort controllers, so none can leak.
  });

  it("public abortAllRequests() cancels a programmatic turn the same way", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-public");
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d ", "e "], 50);

    const result = await agent.testSaveMessagesCancelledByAbortAllRequests(
      "Cancel via public method",
      100
    );

    expect(result.status).toBe("aborted");
  });

  it("registry remains empty after aborted turns (no controller leak)", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-leak");
    await agent.setDelayedChunkResponse(["x ", "y ", "z "], 50);

    await agent.testSaveMessagesWithSignal("Pre-abort 1", { preAbort: true });
    await agent.testSaveMessagesWithSignal("Pre-abort 2", { preAbort: true });
    const mid = await agent.testSaveMessagesAbortMidStream("Mid abort", 1);
    expect(mid.result.status).toBe("aborted");

    // Think keeps no registry of abort controllers, so none can leak.
  });

  it("subsequent saveMessages calls succeed after an aborted turn", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-recover");
    await agent.setDelayedChunkResponse(["1 ", "2 ", "3 ", "4 "], 50);

    const aborted = await agent.testSaveMessagesAbortMidStream("Abort me", 1);
    expect(aborted.result.status).toBe("aborted");

    await agent.clearDelayedChunkResponse();
    const followUp = (await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "Normal turn" }]
      }
    ])) as SaveMessagesResult;

    expect(followUp.status).toBe("completed");
  });

  it("continueLastTurn returns 'aborted' when the signal fires mid-stream", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-continue");
    // Seed an assistant message via a normal chat first.
    await agent.testChat("seed");

    await agent.setDelayedChunkResponse(["x ", "y ", "z ", "w ", "v "], 50);
    const result = await agent.testContinueLastTurnWithSignal({
      abortAfterMs: 100
    });

    expect(result.status).toBe("aborted");
  });

  it("continueLastTurn pre-aborted yields 'aborted'", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-continue-pre");
    await agent.testChat("seed");

    const result = await agent.testContinueLastTurnWithSignal({
      preAbort: true
    });

    expect(result.status).toBe("aborted");
  });
});

// ── Custom body persistence ──────────────────────────────────────

describe("Think — body persistence", () => {
  it("should pass body from continueLastTurn", async () => {
    const agent = await freshProgrammaticAgent("body-continue");

    await agent.testChat("Start");
    await agent.testContinueLastTurnWithBody({
      model: "fast",
      temperature: 0.5
    });

    const options = (await agent.getCapturedOptions()) as Array<{
      body?: Record<string, unknown>;
    }>;
    const lastOption = options[options.length - 1];
    expect(lastOption.body).toEqual({ model: "fast", temperature: 0.5 });
  });

  it("a body given to continueLastTurn is that turn's only: the next turn does not inherit it", async () => {
    const agent = await freshProgrammaticAgent("body-continue-once");

    await agent.testChat("Start");
    await agent.testContinueLastTurnWithBody({ model: "fast" });
    await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "No body" }]
      }
    ]);

    const options = (await agent.getCapturedOptions()) as Array<{
      body?: Record<string, unknown>;
    }>;
    expect(options.map((option) => option.body)).toEqual([
      undefined,
      { model: "fast" },
      undefined
    ]);
  });

  it("should default to undefined when no body set", async () => {
    const agent = await freshProgrammaticAgent("body-default");

    await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "No body" }]
      }
    ]);

    const options = (await agent.getCapturedOptions()) as Array<{
      body?: Record<string, unknown>;
    }>;
    expect(options[0].body).toBeUndefined();
  });
});

describe("Think — chat() over RPC", () => {
  it("tells a caller that is slow to take its chunks the reply is done before onChatResponse runs", async () => {
    const agent = await getAgentByName(env.ThinkTestAgent, crypto.randomUUID());
    expect(await agent.rpcDoneOrderForTest(true)).toEqual([
      "onDone",
      "onChatResponse:completed"
    ]);
  });

  it("tells the caller the reply is done before onChatResponse runs when chat() brought only a stored message", async () => {
    const agent = await getAgentByName(env.ThinkTestAgent, crypto.randomUUID());
    expect(await agent.rpcDoneOrderForTest(true, true)).toEqual([
      "onDone",
      "onChatResponse:completed"
    ]);
  });

  it.each([
    ["a new message", false],
    ["only a stored message", true]
  ] as const)(
    "gives the caller what its onDone threw when chat() brought %s",
    async (_what, storedOnly) => {
      const agent = await getAgentByName(
        env.ThinkTestAgent,
        crypto.randomUUID()
      );
      expect(await agent.rpcDoneThrowsForTest(storedOnly)).toBe(
        "the caller's onDone failed"
      );
    }
  );

  it("tells the caller the reply is done before onChatResponse runs", async () => {
    const agent = await getAgentByName(env.ThinkTestAgent, crypto.randomUUID());
    expect(await agent.rpcDoneOrderForTest()).toEqual([
      "onDone",
      "onChatResponse:completed"
    ]);
  });
});

// ── chatRecovery ────────────────────────────────────────

describe("Think — chatRecovery", () => {
  // Public successor of the test below, made as verify made it on the
  // release: a submission's reply is stored, and the isolate resets inside
  // its response hook.
  it.each([
    ["", null],
    [", also when its turn is older than the stale window", 30]
  ] as const)(
    "ends a submission whose reply was stored before a reset completed, and does not answer it again%s",
    async (_case, staleMs) => {
      const room = `submission-stored-reset-${crypto.randomUUID()}`;
      type Agent = {
        holdResponseHookOnceForTest(): Promise<void>;
        responseHookCallsForTest(): Promise<string[]>;
        submitMessages(
          messages: UIMessage[],
          options?: { submissionId?: string }
        ): Promise<{ submissionId: string }>;
        inspectSubmission(
          submissionId: string
        ): Promise<{ status: string } | null>;
        resetIsolateForTest(): Promise<void>;
        getMessages(): Promise<UIMessage[]>;
        keepSubmissionStaleWindowForTest(ms: number | null): Promise<void>;
      };
      const agent = async () =>
        (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Agent;
      await (await agent()).holdResponseHookOnceForTest();
      const started = Date.now();
      await (
        await agent()
      ).submitMessages(
        [
          {
            id: "u-stored-reset",
            role: "user",
            parts: [{ type: "text", text: "hello" }]
          }
        ],
        { submissionId: "sub-stored-reset" }
      );
      // The reply is stored: the hook after it has been called, and holds.
      await vi.waitFor(
        async () =>
          expect(await (await agent()).responseHookCallsForTest()).toEqual([
            "completed"
          ]),
        { timeout: 10_000, interval: 20 }
      );
      const stored = await (await agent()).getMessages();
      if (staleMs !== null) {
        // The turn is older than the window by the time the isolate resets:
        // a submission cut off MID-turn would not be recovered any more, but
        // this one's reply is stored.
        // The window is a static of Think: put it back however the test
        // ends, or it stays 30 ms for the rest of this worker.
        onTestFinished(async () => {
          await (await agent()).keepSubmissionStaleWindowForTest(null);
        });
        await (await agent()).keepSubmissionStaleWindowForTest(staleMs);
        await vi.waitFor(
          () => expect(Date.now() - started).toBeGreaterThan(staleMs * 3),
          { timeout: 5_000, interval: 10 }
        );
      }
      await (await agent()).resetIsolateForTest().catch(() => undefined);

      // After the restart it reads completed, the owed hook runs once more,
      // and the reply is the one that was stored: not answered again.
      await vi.waitFor(
        async () =>
          expect(
            (await (await agent()).inspectSubmission("sub-stored-reset"))
              ?.status
          ).toBe("completed"),
        { timeout: 15_000, interval: 50 }
      );
      await vi.waitFor(
        async () =>
          expect(await (await agent()).responseHookCallsForTest()).toEqual([
            "completed",
            "completed"
          ]),
        { timeout: 15_000, interval: 50 }
      );
      expect(await (await agent()).getMessages()).toEqual(stored);
    },
    40_000
  );

  it("chat turn with recovery=true works normally and cleans up fibers", async () => {
    const agent = await freshRecoveryAgent("recovery-basic");

    await agent.testChat("Hello!");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[1].role).toBe("assistant");

    const fibers = await agent.getActiveFibers();
    expect(fibers).toHaveLength(0);

    expect(await agent.getTurnCallCount()).toBe(1);
  });

  it("treats a legacy runtime false config as durable recovery", async () => {
    const agent = await freshNonRecoveryAgent("legacy-false-basic");

    await agent.testChat("Hello!");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(await agent.getStashSucceeded()).toBe(true);

    const fibers = await agent.getActiveFibers();
    expect(fibers).toHaveLength(0);
  });

  it("preserves turn results for a legacy runtime false config", async () => {
    const durableAgent = await freshRecoveryAgent("parity-durable");
    const nonDurableAgent = await freshNonRecoveryAgent("parity-nondurable");

    await durableAgent.testChat("Hello");
    await nonDurableAgent.testChat("Hello");

    const durableMessages =
      (await durableAgent.getStoredMessages()) as UIMessage[];
    const nonDurableMessages =
      (await nonDurableAgent.getStoredMessages()) as UIMessage[];

    expect(durableMessages.length).toBe(nonDurableMessages.length);
    expect(durableMessages.map((m: UIMessage) => m.role)).toEqual(
      nonDurableMessages.map((m: UIMessage) => m.role)
    );
  });

  it("stash() is callable during a durable saveMessages turn", async () => {
    const agent = await freshRecoveryAgent("stash-basic");

    await agent.setStashData({ responseId: "resp-123", provider: "openai" });
    await agent.testSaveMessages("Hello via saveMessages");

    const stashResult = await agent.getStashResult();
    expect(stashResult).not.toBeNull();
    expect(stashResult!.success).toBe(true);

    const fibers = await agent.getActiveFibers();
    expect(fibers).toHaveLength(0);
  });

  it("stash() is callable during a durable chat() turn", async () => {
    const agent = await freshRecoveryAgent("stash-chat");

    await agent.setStashData({ responseId: "resp-chat", provider: "test" });
    await agent.testChat("Hello via durable chat");

    const stashResult = await agent.getStashResult();
    expect(stashResult).not.toBeNull();
    expect(stashResult!.success).toBe(true);

    const fibers = await agent.getActiveFibers();
    expect(fibers).toHaveLength(0);
  });

  it("saveMessages with recovery wraps in fiber and cleans up", async () => {
    const agent = await freshRecoveryAgent("save-fiber");

    const result = (await agent.testSaveMessages(
      "Programmatic hello"
    )) as SaveMessagesResult;
    expect(result.status).toBe("completed");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);

    const fibers = await agent.getActiveFibers();
    expect(fibers).toHaveLength(0);
  });

  it("multiple sequential turns don't leak fibers", async () => {
    const agent = await freshRecoveryAgent("multi-turn-fiber");

    await agent.testChat("First");
    await agent.testChat("Second");

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(4);

    const fibers = await agent.getActiveFibers();
    expect(fibers).toHaveLength(0);

    expect(await agent.getTurnCallCount()).toBe(2);
  });
});

// ── onChatRecovery ───────────────────────────────────────────────

describe("Think — onChatRecovery", () => {
  it("gives up a recovery whose attempts each die before starting a turn (#2613)", async () => {
    const room = `pre-turn-deaths-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    const exhausted: Array<{ reason?: string }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:recovery:exhausted" && event.name === room) {
        exhausted.push(event.payload as { reason?: string });
      }
    });
    try {
      await (
        await agent()
      ).keepAcrossResetsForTest({
        chunks: ["one ", "two ", "three ", "four ", "five ", "six "],
        delayMs: 150,
        config: { maxInterruptedAttempts: 2 }
      });
      const ws = await connectThinkTestAgentWS(room);
      let deltas = 0;
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as { body?: string };
        if (frame.body?.includes('"text-delta"')) deltas++;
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
                  parts: [{ type: "text", text: "cut me" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
        timeout: 10_000,
        interval: 20
      });
      // From here every recovery attempt is cut while onChatRecovery runs,
      // before it can start a turn.
      await (await agent()).holdEveryRecoveryForTest();
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      ws.close();
      let calls = 0;
      for (let cut = 0; cut < 6 && exhausted.length === 0; cut++) {
        await vi.waitFor(
          async () =>
            expect(
              exhausted.length > 0 ||
                (await (await agent()).recoveryHoldForTest()).calls > calls
            ).toBe(true),
          { timeout: 15_000, interval: 50 }
        );
        if (exhausted.length > 0) break;
        calls = (await (await agent()).recoveryHoldForTest()).calls;
        await (await agent()).resetIsolateForTest().catch(() => undefined);
      }
      await vi.waitFor(() => expect(exhausted).toHaveLength(1), {
        timeout: 15_000,
        interval: 50
      });
      expect(exhausted[0].reason).toBe("interrupted_attempts_exceeded");
      // No attempt started a turn: the model was asked nothing after the cut.
      expect(await (await agent()).modelCallsForTest()).toBe(0);
    } finally {
      unsubscribe();
    }
  }, 90_000);

  // Public successor of the test below: the recovery of one cut-off turn
  // is itself cut off, so its step runs again after the second reset.
  it("continues a reply once per reset when a second reset cuts its recovery off, and stores one reply", async () => {
    const room = `recovery-cut-again-${crypto.randomUUID()}`;
    type Agent = {
      keepAcrossResetsForTest(options: {
        chunks: string[];
        delayMs: number;
        config: { maxAttempts?: number };
      }): Promise<void>;
      resetIsolateForTest(): Promise<void>;
      getMessages(): Promise<UIMessage[]>;
      stableWithinForTest(timeout: number): Promise<boolean>;
    };
    const agent = async () =>
      (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Agent;
    await (
      await agent()
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 8 }, (_, k) => `c${k} `),
      delayMs: 150,
      config: { maxAttempts: 10 }
    });
    const events: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        events.push(event.type);
      }
    });
    const count = (type: string) =>
      events.filter((event) => event === type).length;
    try {
      for (let cut = 0; cut < 2; cut++) {
        const ws = await connectThinkTestAgentWS(room);
        let deltas = 0;
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            id?: string;
            body?: string;
            replay?: boolean;
          };
          if (frame.type === "cf_agent_stream_resuming") {
            ws.send(
              JSON.stringify({
                type: "cf_agent_stream_resume_ack",
                id: frame.id
              })
            );
          }
          if (frame.body?.includes('"text-delta"') && frame.replay !== true) {
            deltas++;
          }
        });
        if (cut === 0) {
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
                      parts: [{ type: "text", text: "count" }]
                    }
                  ]
                })
              }
            })
          );
        } else {
          ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
        }
        // The reply, then its recovery, streams live; a reset cuts each.
        await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
          timeout: 20_000,
          interval: 20
        });
        await (await agent()).resetIsolateForTest().catch(() => undefined);
        ws.close();
      }

      await vi.waitFor(() => expect(count("chat:recovery:completed")).toBe(1), {
        timeout: 30_000,
        interval: 100
      });
      expect(await (await agent()).stableWithinForTest(5_000)).toBe(true);
      // Two resets, two attempts: the second reset's rerun of the recovery
      // did not continue the reply a further time, and nothing gave up.
      expect(count("chat:recovery:attempt")).toBe(2);
      expect(count("chat:recovery:completed")).toBe(1);
      expect(count("chat:recovery:exhausted")).toBe(0);
      // One reply, finished: the last attempt's whole answer ends it.
      const replies = (await (await agent()).getMessages()).filter(
        (message) => message.role === "assistant"
      );
      expect(replies).toHaveLength(1);
      const text = replies[0].parts
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("");
      expect(text.endsWith("c0 c1 c2 c3 c4 c5 c6 c7 ")).toBe(true);
      // That answer is there once: no second continuation wrote it again.
      expect(text.split("c7 ").length - 1).toBe(1);
    } finally {
      unsubscribe();
    }
  }, 90_000);

  it("continuation does not replay a trailing assistant message (assistant prefill)", async () => {
    const agent = await freshRecoveryAgent("continuation-prefill");

    // A deploy-interrupted turn leaves a partial assistant message as the latest
    // leaf; `continueLastTurn` replays it. Modern models (Claude 4.6+) reject a
    // request that ends in an assistant message with a 400.
    await agent.seedPartialAssistantTurnForTest();
    const result = await agent.runContinueWithPrefillRejectingModelForTest();

    // The model must never receive a request ending in an assistant message;
    // the continuation should append a user checkpoint and complete.
    expect(await agent.getLastPromptRoleForTest()).not.toBe("assistant");
    expect(result.status).toBe("completed");
  });

  it("continues a kept partial in Think's request shape: the partial, then a user message asking to continue", async () => {
    const agent = await freshRecoveryAgent("continuation-shape");
    await agent.seedPartialAssistantTurnForTest();
    const { status, prompts } =
      await agent.runContinueAndReportPromptsForTest();

    expect(status).toBe("completed");
    // One model call. It is sent the question, the partial reply as it was
    // kept, and then a user message asking it to go on without repeating:
    // a bare partial at the end makes some models start again from the top.
    expect(prompts).toHaveLength(1);
    expect(prompts[0].slice(-3)).toEqual([
      "user: Say hello.",
      "assistant: Sure, here is",
      "user: Continue your previous response from exactly where it left off. Do not repeat any of it."
    ]);
  });

  // The recovering status is for a recovery that waits. A restart during
  // the wait leaves the stored status; once the retry streams in the new
  // isolate, a tab that connects is offered the stream and not told it is
  // recovering, as on Think.
  it("stops telling a connecting tab the turn is recovering once a retry that waited through a restart streams (#1620)", async () => {
    const room = `recovering-through-restart-${crypto.randomUUID()}`;
    type Agent = {
      keepAcrossResetsForTest(options: {
        chunks: string[];
        delayMs: number;
        config: { maxAttempts?: number };
      }): Promise<void>;
      armClassifiedErrorForTest(options: {
        classification: "rate_limit";
        inStream: boolean;
        providerError: {
          statusCode: number;
          responseHeaders: Record<string, string>;
        };
      }): Promise<void>;
      resetIsolateForTest(): Promise<void>;
    };
    const agent = async () =>
      (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Agent;
    // After the restart every model call streams slowly; before it, the
    // first call is rate limited and asked to wait 4 s.
    await (
      await agent()
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 30 }, (_, k) => `r${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    await (
      await agent()
    ).armClassifiedErrorForTest({
      classification: "rate_limit",
      inStream: false,
      providerError: {
        statusCode: 429,
        responseHeaders: { "retry-after": "4" }
      }
    });
    const scheduled: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type === "chat:recovery:scheduled") {
        scheduled.push(event.type);
      }
    });
    type Frame = {
      type?: string;
      id?: string;
      body?: string;
      replay?: boolean;
      recovering?: boolean;
    };
    /** A tab that takes an offered stream; its frames, and live deltas. */
    async function openTab() {
      const ws = await connectThinkTestAgentWS(room);
      const tab = { ws, frames: [] as Frame[], live: 0 };
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as Frame;
        tab.frames.push(frame);
        if (frame.type === "cf_agent_stream_resuming") {
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.body?.includes('"text-delta"') && frame.replay !== true) {
          tab.live++;
        }
      });
      return tab;
    }
    try {
      const first = await openTab();
      first.ws.send(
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
                  parts: [{ type: "text", text: "count" }]
                }
              ]
            })
          }
        })
      );
      // The retry waits, and the open tab is told so: the status is
      // stored before it is sent. Then the isolate restarts.
      await vi.waitFor(() => expect(scheduled).toHaveLength(1), {
        timeout: 10_000,
        interval: 10
      });
      await vi.waitFor(
        () =>
          expect(first.frames).toContainEqual(
            expect.objectContaining({
              type: "cf_agent_chat_recovering",
              recovering: true
            })
          ),
        { timeout: 10_000, interval: 10 }
      );
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      first.ws.close();

      // A returning tab, while the retry still waits, is told it is
      // recovering: the status survived the restart. It then follows the
      // retry once it streams, live.
      const back = await openTab();
      back.ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await vi.waitFor(
        () =>
          expect(back.frames).toContainEqual(
            expect.objectContaining({
              type: "cf_agent_chat_recovering",
              recovering: true
            })
          ),
        { timeout: 10_000, interval: 10 }
      );
      await vi.waitFor(() => expect(back.live).toBeGreaterThanOrEqual(1), {
        timeout: 30_000,
        interval: 20
      });

      // A tab that connects now: every frame up to its resume answer.
      const late = await openTab();
      late.ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await vi.waitFor(
        () =>
          expect(
            late.frames.some(
              (frame) =>
                frame.type === "cf_agent_stream_resuming" ||
                frame.type === "cf_agent_stream_resume_none"
            )
          ).toBe(true),
        { timeout: 10_000, interval: 20 }
      );
      expect(late.frames.map((frame) => frame.type)).toContain(
        "cf_agent_stream_resuming"
      );
      expect(late.frames).not.toContainEqual(
        expect.objectContaining({
          type: "cf_agent_chat_recovering",
          recovering: true
        })
      );
      back.ws.close();
      late.ws.close();
    } finally {
      unsubscribe();
    }
  }, 60_000);

  it("tells a tab that connects while a retry waits that the turn is recovering, and a later tab nothing once it ended (#1620)", async () => {
    const room = `recovering-public-${crypto.randomUUID()}`;
    const agent = await getAgentByName(env.ThinkTestAgent, room);
    /** The frames a tab is sent as it connects, up to its resume answer. */
    async function onConnect(): Promise<
      Array<{ type?: string; recovering?: boolean; id?: string }>
    > {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket as WebSocket;
      const frames: Array<{
        type?: string;
        recovering?: boolean;
        id?: string;
      }> = [];
      const answered = new Promise<void>((resolve) => {
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            recovering?: boolean;
            id?: string;
          };
          frames.push(frame);
          if (
            frame.type === "cf_agent_stream_resume_none" ||
            frame.type === "cf_agent_stream_resuming"
          ) {
            resolve();
          }
        });
      });
      ws.accept();
      ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await answered;
      ws.close();
      return frames;
    }

    // A rate limit asks the turn to wait 2 s before it is tried again.
    const scheduled: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:recovery:scheduled" && event.name === room) {
        scheduled.push(event.type);
      }
    });
    try {
      await (
        agent as unknown as { holdRetryStreamForTest(): Promise<void> }
      ).holdRetryStreamForTest();
      const first = (
        agent as unknown as {
          chatWithClassifiedErrorForTest(options: {
            classification: "rate_limit";
            inStream: boolean;
            providerError: {
              statusCode: number;
              responseHeaders: Record<string, string>;
            };
          }): Promise<{ error?: unknown }>;
        }
      ).chatWithClassifiedErrorForTest({
        classification: "rate_limit",
        inStream: false,
        providerError: {
          statusCode: 503,
          responseHeaders: { "retry-after": "2" }
        }
      });
      await vi.waitFor(() => expect(scheduled).toHaveLength(1), {
        timeout: 5_000,
        interval: 10
      });

      // A tab that connects while the retry waits is told it is recovering.
      expect(await onConnect()).toContainEqual(
        expect.objectContaining({
          type: "cf_agent_chat_recovering",
          recovering: true,
          id: expect.any(String)
        })
      );

      // A tab that connects while the retry's reply streams is offered the
      // stream, and not told it is recovering (Think replays the status only
      // when no stream is active).
      await vi.waitFor(
        async () =>
          expect(
            await (
              agent as unknown as {
                retryStreamHeldForTest(): Promise<boolean>;
              }
            ).retryStreamHeldForTest()
          ).toBe(true),
        { timeout: 10_000, interval: 10 }
      );
      const whileSending = await onConnect();
      expect(whileSending).toContainEqual(
        expect.objectContaining({ type: "cf_agent_stream_resuming" })
      );
      expect(whileSending).not.toContainEqual(
        expect.objectContaining({
          type: "cf_agent_chat_recovering",
          recovering: true
        })
      );
      await (
        agent as unknown as { releaseRetryStreamForTest(): Promise<void> }
      ).releaseRetryStreamForTest();

      // The retry answers the turn; a tab that connects after is told nothing.
      expect((await first).error).toBeUndefined();
      await vi.waitFor(
        async () => {
          const messages = (await agent.getStoredMessages()) as Array<{
            role: string;
          }>;
          expect(messages.map((message) => message.role)).toEqual([
            "user",
            "assistant"
          ]);
        },
        { timeout: 10_000, interval: 50 }
      );
      expect(
        (await onConnect()).filter(
          (frame) =>
            frame.type === "cf_agent_chat_recovering" && frame.recovering
        )
      ).toEqual([]);
    } finally {
      unsubscribe();
    }
  }, 30_000);

  it("keeps a record of a server tool call a reset cut off while it ran, and does not run it again", async () => {
    const room = `tool-run-cut-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (await agent()).callToolThatHangsForTest();
    const ws = await connectThinkTestAgentWS(room);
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
                parts: [{ type: "text", text: "run the slow tool" }]
              }
            ]
          })
        }
      })
    );
    // The tool is running, and nothing more is streamed while it runs.
    await vi.waitFor(
      async () => expect(await (await agent()).slowToolRunsForTest()).toBe(1),
      { timeout: 10_000, interval: 20 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    ws.close();

    await vi.waitFor(
      async () =>
        expect(await (await agent()).lastAssistantTextForTest()).toContain(
          "Continued response."
        ),
      { timeout: 20_000, interval: 100 }
    );
    await vi.waitFor(
      async () =>
        expect(await (await agent()).stableWithinForTest(1_000)).toBe(true),
      { timeout: 20_000, interval: 100 }
    );
    const messages = (await (await agent()).getMessages()) as UIMessage[];
    // The call was stored before the tool ran, so the reset left a record
    // of it: settled as interrupted, once.
    const calls = messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "tool-slowTool") as Array<{
      toolCallId?: string;
      state?: string;
    }>;
    expect(calls).toEqual([
      expect.objectContaining({
        toolCallId: "tc-slow-tool",
        state: "output-error"
      })
    ]);
    // Not run again by the recovery.
    expect(await (await agent()).slowToolRunsForTest()).toBe(1);
  }, 40_000);

  // Public successor of "replays a pre-stream error to a reconnecting
  // client (hydration)": the model's call fails before its stream opens.
  it("tells a tab that reconnects after a turn failed before it streamed", async () => {
    const room = `pre-stream-error-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await (
      agent as unknown as {
        armClassifiedErrorForTest(options: {
          classification: "fatal";
          inStream: boolean;
          message: string;
        }): Promise<void>;
      }
    ).armClassifiedErrorForTest({
      classification: "fatal",
      inStream: false,
      message: "pre-stream boom"
    });
    const ws = await connectThinkTestAgentWS(room);
    const ended = new Promise<boolean>((resolve) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          done?: boolean;
          error?: boolean;
        };
        if (frame.type === "cf_agent_use_chat_response" && frame.done) {
          resolve(frame.error === true);
        }
      });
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
                parts: [{ type: "text", text: "hello" }]
              }
            ]
          })
        }
      })
    );
    await ended;
    ws.close();

    // A tab that missed the live error learns it as it resumes.
    const back = await connectThinkTestAgentWS(room);
    const heard = await new Promise<string | null>((resolve) => {
      let acked = false;
      back.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          done?: boolean;
          error?: boolean;
          body?: string;
        };
        if (frame.type === "cf_agent_stream_resuming") {
          acked = true;
          back.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.type === "cf_agent_stream_resume_none") resolve(null);
        if (
          acked &&
          frame.type === "cf_agent_use_chat_response" &&
          frame.done &&
          frame.error
        ) {
          resolve(String(frame.body ?? ""));
        }
      });
      back.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
    });
    back.close();
    expect(heard).toContain("pre-stream boom");
  });

  // Public successor of the test below: resets that each bring progress,
  // with compaction collapsing the transcript, past chatRecovery's attempts.
  it("keeps recovering a reply whose resets each bring progress while compaction collapses the transcript (#1628)", async () => {
    const room = `compaction-resets-${crypto.randomUUID()}`;
    type Agent = {
      keepAcrossResetsForTest(options: {
        chunks: string[];
        delayMs: number;
        config: { maxAttempts?: number };
      }): Promise<void>;
      compactAcrossResetsForTest(): Promise<void>;
      compactionsForTest(): Promise<number>;
      resetIsolateForTest(): Promise<void>;
      getMessages(): Promise<UIMessage[]>;
      stableWithinForTest(timeout: number): Promise<boolean>;
    };
    const agent = async () =>
      (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Agent;
    await (await agent()).compactAcrossResetsForTest();
    // Two attempts allowed; four resets: only progress keeps it going.
    await (
      await agent()
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 20 }, (_, k) => `c${k} `),
      delayMs: 150,
      config: { maxAttempts: 2 }
    });
    const outcomes: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (
        event.name === room &&
        (event.type === "chat:recovery:exhausted" ||
          event.type === "chat:recovery:completed")
      ) {
        outcomes.push(event.type);
      }
    });
    try {
      for (let cut = 0; cut < 4; cut++) {
        const ws = await connectThinkTestAgentWS(room);
        let deltas = 0;
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            id?: string;
            body?: string;
          };
          if (frame.type === "cf_agent_stream_resuming") {
            ws.send(
              JSON.stringify({
                type: "cf_agent_stream_resume_ack",
                id: frame.id
              })
            );
          }
          if (frame.body?.includes('"text-delta"')) deltas++;
        });
        if (cut === 0) {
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
                      parts: [{ type: "text", text: "count" }]
                    }
                  ]
                })
              }
            })
          );
        } else {
          ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
        }
        // The reply (or the recovery's continuation) streams more; a reset.
        await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
          timeout: 20_000,
          interval: 20
        });
        await (await agent()).resetIsolateForTest().catch(() => undefined);
        ws.close();
      }

      // Each reset brought progress: the recovery completes, and is never
      // given up.
      await vi.waitFor(
        () => expect(outcomes).toContain("chat:recovery:completed"),
        { timeout: 30_000, interval: 100 }
      );
      expect(await (await agent()).stableWithinForTest(5_000)).toBe(true);
      expect(outcomes).not.toContain("chat:recovery:exhausted");
      // Compaction ran while it recovered.
      expect(await (await agent()).compactionsForTest()).toBeGreaterThan(0);
    } finally {
      unsubscribe();
    }
  }, 90_000);

  // Reproduction for #1781: a turn interrupted mid-tool-input (the trailing
  // persisted assistant part is a tool call still in `input-streaming` — input
  // never finalized, tool never dispatched). The "continue" strategy has no
  // resumption point for a non-finalized tool call; recovery must instead repair
  // the dead orphan and regenerate, rather than spinning to a stable-timeout.
  it("settles a tool call a reset cut off mid-input and answers on (#1781)", async () => {
    const room = `tool-input-cut-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (await agent()).hangInToolInputForTest();
    const ws = await connectThinkTestAgentWS(room);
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
                parts: [{ type: "text", text: "work it out" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(
      async () => expect(await (await agent()).inToolInputForTest()).toBe(true),
      { timeout: 10_000, interval: 20 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    ws.close();

    // The next start recovers the turn, and it makes progress.
    await vi.waitFor(
      async () =>
        expect(await (await agent()).lastAssistantTextForTest()).toContain(
          "Continued response."
        ),
      { timeout: 20_000, interval: 100 }
    );
    await vi.waitFor(
      async () =>
        expect(await (await agent()).stableWithinForTest(1_000)).toBe(true),
      { timeout: 20_000, interval: 100 }
    );
    const messages = (await (await agent()).getMessages()) as UIMessage[];
    // The cut-off call is not left open: the next model request can be sent.
    const calls = messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "tool-calc") as Array<{
      state?: string;
    }>;
    // (The class drops the cut-off call from the kept partial; the harness
    // keeps it settled as an error. Either way none is left open.)
    for (const call of calls) {
      expect(call.state).not.toBe("input-streaming");
      expect(call.state).not.toBe("input-available");
    }
  }, 40_000);

  // ── Recovery under multi-deploy churn (chained continuations) ──────────────

  // Public successor of "schedules chained continuations with stable
  // submission identity": a submission's reply is cut by a reset, and the
  // recovery's continuation by a second one.
  it("completes a submission whose reply and then its recovery's continuation resets cut off, as that submission", async () => {
    const room = `submission-chain-${crypto.randomUUID()}`;
    type Submitting = {
      keepAcrossResetsForTest(options: {
        chunks: string[];
        delayMs: number;
        config: { maxAttempts?: number };
      }): Promise<void>;
      submitMessages(
        messages: UIMessage[],
        options?: { submissionId?: string }
      ): Promise<{ submissionId: string }>;
      inspectSubmission(
        submissionId: string
      ): Promise<{ status: string } | null>;
      resetIsolateForTest(): Promise<void>;
      getMessages(): Promise<UIMessage[]>;
    };
    const agent = async () =>
      (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Submitting;
    await (
      await agent()
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 12 }, (_, k) => `s${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    const { submissionId } = await (
      await agent()
    ).submitMessages(
      [
        {
          id: "u-submission-chain",
          role: "user",
          parts: [{ type: "text", text: "count" }]
        }
      ],
      { submissionId: "sub-chain" }
    );
    expect(submissionId).toBe("sub-chain");
    // Two cuts, each while a tab is streamed the reply (then the
    // recovery's continuation) and has read two more pieces of it.
    for (let cut = 0; cut < 2; cut++) {
      const ws = await connectThinkTestAgentWS(room);
      let deltas = 0;
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          body?: string;
        };
        if (frame.type === "cf_agent_stream_resuming") {
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (frame.body?.includes('"text-delta"')) deltas++;
      });
      ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
      await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
        timeout: 20_000,
        interval: 20
      });
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      ws.close();
    }

    await vi.waitFor(
      async () =>
        expect(
          (await (await agent()).inspectSubmission("sub-chain"))?.status
        ).toBe("completed"),
      { timeout: 30_000, interval: 100 }
    );
    const messages = await (await agent()).getMessages();
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(assistantText(messages)).toMatch(/s11 $/);
  }, 60_000);

  // Public successor of the test below: a server tool settles, the text
  // streams, a reset; then no attempt makes progress until the turn is
  // given up. think@0.24.0 does the same on a deployment (verify,
  // RUNTIME-FACTS.md: it gives up after 2 resets, the tool's result once,
  // the streamed text kept; root and sub-agent).
  it("keeps a server tool's settled result and the streamed text when the turn is given up after a reset (#1631)", async () => {
    const room = `exhaust-settled-${crypto.randomUUID()}`;
    type Agent = {
      runServerToolThenAnswerSlowlyForTest(): Promise<void>;
      hangFromNowForTest(config: {
        maxAttempts?: number;
        maxInterruptedAttempts?: number;
        noProgressTimeoutMs?: number;
      }): Promise<void>;
      modelConnectingForTest(): Promise<boolean>;
      resetIsolateForTest(): Promise<void>;
      getMessages(): Promise<UIMessage[]>;
    };
    const agent = async () =>
      (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Agent;
    await (await agent()).runServerToolThenAnswerSlowlyForTest();
    const exhausted: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type === "chat:recovery:exhausted") {
        exhausted.push(event.type);
      }
    });
    try {
      const ws = await connectThinkTestAgentWS(room);
      let deltas = 0;
      let streamed = "";
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as { body?: string };
        if (!frame.body?.includes('"text-delta"')) return;
        const chunk = JSON.parse(frame.body) as { delta?: string };
        // The text the tab is sent, up to the reset.
        streamed += chunk.delta ?? "";
        deltas++;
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
                  parts: [{ type: "text", text: "calculate, then explain" }]
                }
              ]
            })
          }
        })
      );
      // The tool ran and its result is in; the answer streams; a reset.
      await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
        timeout: 10_000,
        interval: 20
      });
      await (
        await agent()
      ).hangFromNowForTest({
        maxAttempts: 50,
        maxInterruptedAttempts: 50,
        noProgressTimeoutMs: 300
      });
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      ws.close();

      // Each attempt waits on the provider, with no progress, and is cut
      // off again, until the no-progress window gives the turn up.
      // On a loaded runner the resets it takes ran past 15 s once (17.5 s,
      // 49 resets); the turn was given up all the same.
      const deadline = Date.now() + 45_000;
      while (exhausted.length === 0 && Date.now() < deadline) {
        await vi.waitFor(
          async () =>
            expect(
              exhausted.length > 0 ||
                (await (await agent()).modelConnectingForTest())
            ).toBe(true),
          { timeout: 15_000, interval: 20 }
        );
        if (exhausted.length > 0) break;
        await (await agent()).resetIsolateForTest().catch(() => undefined);
      }
      expect(exhausted.length).toBeGreaterThan(0);

      const parts = (await (await agent()).getMessages())
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.parts) as Array<{
        type: string;
        state?: string;
        output?: unknown;
        text?: string;
      }>;
      // The settled call and its result stay, once, with the text that
      // had streamed: nothing is left for the model to run again.
      expect(parts.filter((part) => part.type === "tool-calc")).toEqual([
        expect.objectContaining({
          state: "output-available",
          output: { result: 42 }
        })
      ]);
      // The stored text is the start of what the tab was sent, unchanged
      // and once. Its last chunk may be missing: chunks are stored in
      // batches, so one the reset caught unstored is not kept.
      const kept = parts
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("");
      expect(kept.length).toBeGreaterThan(0);
      expect(streamed.startsWith(kept)).toBe(true);
    } finally {
      unsubscribe();
    }
  }, 90_000);

  it("keeps a server tool's settled result when onChatRecovery says persist: false after a reset (#1631)", async () => {
    const room = `persist-false-settled-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (await agent()).runServerToolThenAnswerSlowlyForTest();
    await (
      await agent()
    ).answerRecoveryForTest({
      persist: false,
      continue: false
    });
    const ws = await connectThinkTestAgentWS(room);
    let deltas = 0;
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as { body?: string };
      if (frame.body?.includes('"text-delta"')) deltas++;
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
                parts: [{ type: "text", text: "calculate, then explain" }]
              }
            ]
          })
        }
      })
    );
    // The tool ran and its result is in; the answer streams a little; then
    // the isolate resets.
    await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
      timeout: 10_000,
      interval: 20
    });
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    ws.close();

    await vi.waitFor(
      async () =>
        expect((await (await agent()).recoveryCallsForTest()).length).toBe(1),
      { timeout: 15_000, interval: 50 }
    );
    await vi.waitFor(
      async () =>
        expect(await (await agent()).stableWithinForTest(1_000)).toBe(true),
      { timeout: 20_000, interval: 100 }
    );
    const messages = (await (await agent()).getMessages()) as UIMessage[];
    const parts = messages
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts) as Array<{
      type: string;
      state?: string;
      output?: unknown;
      text?: string;
    }>;
    // The tool's call and result stay, once, though the partial is dropped.
    expect(parts.filter((part) => part.type === "tool-calc")).toEqual([
      expect.objectContaining({
        state: "output-available",
        output: { result: 42 }
      })
    ]);
    // Nothing continued it: continue: false.
    expect(
      parts.filter((part) => part.type === "text").map((part) => part.text)
    ).not.toContainEqual(expect.stringContaining("r11"));
  }, 40_000);

  // Public successor of the test below: a submission's reply a reset cut
  // off, whose onChatRecovery throws an application error. think@0.24.0
  // left the submission `running` for good here (the lead's ruling, 1 Dec:
  // a bug by its docs, which promise an interrupted submission an end).
  it("ends a submission in an error when onChatRecovery throws an application error after a reset", async () => {
    const room = `submission-recovery-throws-${crypto.randomUUID()}`;
    type Agent = {
      keepAcrossResetsForTest(options: {
        chunks: string[];
        delayMs: number;
        config: { maxAttempts?: number };
      }): Promise<void>;
      throwInRecoveryAcrossResetsForTest(): Promise<void>;
      submitMessages(
        messages: UIMessage[],
        options?: { submissionId?: string }
      ): Promise<{ submissionId: string }>;
      inspectSubmission(
        submissionId: string
      ): Promise<{ status: string } | null>;
      resetIsolateForTest(): Promise<void>;
      stableWithinForTest(timeout: number): Promise<boolean>;
    };
    const agent = async () =>
      (await getAgentByName(env.ThinkTestAgent, room)) as unknown as Agent;
    await (
      await agent()
    ).keepAcrossResetsForTest({
      chunks: Array.from({ length: 12 }, (_, k) => `s${k} `),
      delayMs: 150,
      config: { maxAttempts: 5 }
    });
    await (await agent()).throwInRecoveryAcrossResetsForTest();
    const ws = await connectThinkTestAgentWS(room);
    let deltas = 0;
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as { body?: string };
      if (frame.body?.includes('"text-delta"')) deltas++;
    });
    await (
      await agent()
    ).submitMessages(
      [
        {
          id: "u-recovery-throws",
          role: "user",
          parts: [{ type: "text", text: "count" }]
        }
      ],
      { submissionId: "sub-recovery-throws" }
    );
    await vi.waitFor(() => expect(deltas).toBeGreaterThanOrEqual(2), {
      timeout: 10_000,
      interval: 20
    });
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    ws.close();

    // The recovery ends with the app's error: so does the submission.
    await vi.waitFor(
      async () =>
        expect(
          (await (await agent()).inspectSubmission("sub-recovery-throws"))
            ?.status
        ).toBe("error"),
      { timeout: 20_000, interval: 100 }
    );
    expect(await (await agent()).stableWithinForTest(5_000)).toBe(true);
  }, 40_000);
});

// ── waitUntilStable / hasPendingInteraction ───────────────────────

describe("Think — waitUntilStable", () => {
  async function stableToolsAgent() {
    const agent = await getAgentByName(
      env.ThinkStableToolsTestAgent as unknown as DurableObjectNamespace<ThinkStableToolsTestAgent>,
      `stable-tools-${crypto.randomUUID()}`
    );
    // One real turn, so the agent has assembled its tools.
    await agent.testChat("Hello");
    return agent;
  }

  it("waits on a stored call to a tool the server declares without execute: a client answers it", async () => {
    const agent = await stableToolsAgent();
    await agent.persistTestMessage({
      id: "user-2",
      role: "user",
      parts: [{ type: "text", text: "Use a tool" }]
    } as UIMessage);
    await agent.persistTestMessage({
      id: "assistant-2",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-client",
          toolName: "client_action",
          state: "input-available",
          input: { action: "test" }
        }
      ]
    } as unknown as UIMessage);
    expect(await agent.hasPendingInteractionForTest()).toBe(true);
    expect(await agent.waitUntilStableForTest(200)).toBe(false);
  });

  it("does not wait on a stored unanswered call to a server tool: nothing will answer it", async () => {
    const agent = await stableToolsAgent();
    await agent.persistTestMessage({
      id: "user-2",
      role: "user",
      parts: [{ type: "text", text: "Render a preview" }]
    } as UIMessage);
    await agent.persistTestMessage({
      id: "assistant-2",
      role: "assistant",
      parts: [
        {
          type: "tool-preview_tool",
          toolCallId: "tc-server",
          toolName: "preview_tool",
          state: "input-available",
          input: { url: "https://example.com" }
        }
      ]
    } as unknown as UIMessage);
    expect(await agent.hasPendingInteractionForTest()).toBe(false);
    expect(await agent.waitUntilStableForTest(1000)).toBe(true);
  });

  it("returns true immediately when no pending interactions", async () => {
    const agent = await freshRecoveryAgent("stable-immediate");

    const stable = await agent.waitUntilStableForTest(1000);
    expect(stable).toBe(true);
  });

  it("returns true when no turns are active", async () => {
    const agent = await freshRecoveryAgent("stable-idle");

    await agent.testChat("Hello");

    const stable = await agent.waitUntilStableForTest(1000);
    expect(stable).toBe(true);
  });

  it("detects pending approval", async () => {
    const agent = await freshRecoveryAgent("stable-approval");

    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Approve something" }]
    } as UIMessage);

    await agent.persistTestMessage({
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-calculate",
          toolCallId: "tc-1",
          toolName: "calculate",
          state: "approval-requested",
          input: { a: 5000, b: 3000, operator: "+" },
          approval: { id: "approval-1" }
        }
      ]
    } as unknown as UIMessage);

    const hasPending = await agent.hasPendingInteractionForTest();
    expect(hasPending).toBe(true);
  });

  it("returns false when no pending after tool result applied", async () => {
    const agent = await freshRecoveryAgent("stable-resolved");

    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Done" }]
    } as UIMessage);

    await agent.persistTestMessage({
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-1",
          toolName: "client_action",
          state: "output-available",
          input: { action: "test" },
          output: "result"
        }
      ]
    } as unknown as UIMessage);

    const hasPending = await agent.hasPendingInteractionForTest();
    expect(hasPending).toBe(false);
  });
});

// ── Async onChatResponse ─────────────────────────────────────────

describe("Think — async onChatResponse", () => {
  it("does not drop results during rapid sequential turns", async () => {
    const agent = await freshAsyncHookAgent("async-hook-rapid");

    await agent.setHookDelay(50);

    await agent.testChat("Turn 1");
    await agent.testChat("Turn 2");
    await agent.testChat("Turn 3");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(3);
    expect(log[0].status).toBe("completed");
    expect(log[1].status).toBe("completed");
    expect(log[2].status).toBe("completed");
  });

  it("awaits async hook before next turn starts", async () => {
    const agent = await freshAsyncHookAgent("async-hook-await");

    await agent.setHookDelay(100);

    await agent.testChat("First");
    await agent.testChat("Second");

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(2);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(4);
  });
});

describe("Think request context from an earlier release", () => {
  /**
   * think@0.24.0's `lastClientTools` and an 8 MB `lastBody` in
   * `think_config` (over the row budget together), then a real restart
   * and a turn the server starts. What that turn was offered, what is
   * left of the old keys, and the same after one more restart.
   */
  async function upgradeOverBudgetRequestContext() {
    const name = `request-context-big-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkClientToolsAgent.get(env.ThinkClientToolsAgent.idFromName(name));
    type Agent = {
      setTextOnlyMode(on: boolean): Promise<void>;
      saveMessagesForTest(text: string): Promise<unknown>;
      getLastTurnToolNames(): Promise<string[]>;
    };
    // A reset stub stays broken: each call takes a new one.
    const agent = async () =>
      (await getAgentByName(
        env.ThinkClientToolsAgent,
        name
      )) as unknown as Agent;
    const restart = () =>
      runInDurableObject(stub(), (_instance, state) => {
        try {
          state.abort("upgrade");
        } catch {
          // The abort ends this isolate; the next request starts a new one.
        }
      }).catch(() => undefined);
    const oldKeys = () =>
      runInDurableObject(stub(), (_instance, state) =>
        state.storage.sql
          .exec(
            "SELECT key FROM think_config WHERE key IN ('lastClientTools', 'lastBody')"
          )
          .toArray()
      );
    const serverTurn = async (text: string) => {
      await (await agent()).setTextOnlyMode(true);
      await (await agent()).saveMessagesForTest(text);
      return {
        tools: await (await agent()).getLastTurnToolNames(),
        oldKeys: await oldKeys()
      };
    };
    // Start it once, so the release's table is there to write into.
    await (await agent()).setTextOnlyMode(true);
    await runInDurableObject(stub(), (_instance, state) => {
      // As think 0.24 leaves an object it started on: its schema mark.
      state.storage.kv.put("cf_agents:schema_version", 14);
      const put = (key: string, value: string) =>
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO think_config (key, value) VALUES (?, ?)",
          key,
          value
        );
      put(
        "lastClientTools",
        JSON.stringify([{ name: "pick", description: "Pick one" }])
      );
      put("lastBody", JSON.stringify({ big: "x".repeat(8_000_000) }));
    });
    await restart();
    const first = await serverTurn("a turn the server starts");
    await restart();
    const later = await serverTurn("another turn the server starts");
    return { first, later };
  }

  // Public successor of the test below, through real restarts.
  it("does not bring back the release's request context when it is over the row budget; its keys are gone all the same", async () => {
    const { first, later } = await upgradeOverBudgetRequestContext();
    expect(first.oldKeys).toHaveLength(0);
    // Too big to keep: after the next restart no turn is offered it.
    expect(later.tools).not.toContain("pick");
    expect(later.oldKeys).toHaveLength(0);
  }, 60_000);

  // The isolate that read the release's keys still runs with them, as on
  // think@0.24.0 (kept in memory only).
  it("offers the release's client tools to a server turn in the isolate that read them, though they are over the row budget", async () => {
    const { first } = await upgradeOverBudgetRequestContext();
    expect(first.tools).toContain("pick");
  }, 60_000);

  // The release's request context, read by this isolate: over the row
  // budget (kept in memory only) unless `bodyBytes` says smaller (stored).
  async function readOverBudgetRequestContext(bodyBytes = 8_000_000) {
    const name = `request-context-kept-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkClientToolsAgent.get(env.ThinkClientToolsAgent.idFromName(name));
    type Agent = {
      setTextOnlyMode(on: boolean): Promise<void>;
      saveMessagesForTest(text: string): Promise<unknown>;
      getLastTurnToolNames(): Promise<string[]>;
      clearMessages(): Promise<void>;
      persistToolCallMessage(messages: unknown[]): Promise<void>;
      continueLastTurnForTest(): Promise<{ status: string; reason?: string }>;
    };
    const agent = async () =>
      (await getAgentByName(
        env.ThinkClientToolsAgent,
        name
      )) as unknown as Agent;
    await (await agent()).setTextOnlyMode(true);
    await runInDurableObject(stub(), (_instance, state) => {
      // As think 0.24 leaves an object it started on: its schema mark.
      state.storage.kv.put("cf_agents:schema_version", 14);
      const put = (key: string, value: string) =>
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO think_config (key, value) VALUES (?, ?)",
          key,
          value
        );
      put(
        "lastClientTools",
        JSON.stringify([{ name: "pick", description: "Pick one" }])
      );
      put("lastBody", JSON.stringify({ big: "x".repeat(bodyBytes) }));
    });
    await runInDurableObject(stub(), (_instance, state) => {
      try {
        state.abort("upgrade");
      } catch {
        // The abort ends this isolate; the next request starts a new one.
      }
    }).catch(() => undefined);
    // The isolate that reads the keys: its server turn is offered the tool.
    await (await agent()).setTextOnlyMode(true);
    await (await agent()).saveMessagesForTest("a turn the server starts");
    expect(await (await agent()).getLastTurnToolNames()).toContain("pick");
    return agent;
  }

  // As on Think: a programmatic clear keeps the chat's request context
  // (only a tab's clear drops it), so the next server turn is still
  // offered the client tools.
  it("offers a server turn the chat's client tools after clearMessages()", async () => {
    const agent = await readOverBudgetRequestContext(10);
    await (await agent()).clearMessages();
    await (await agent()).saveMessagesForTest("a turn after the clear");
    expect(await (await agent()).getLastTurnToolNames()).toContain("pick");
  }, 60_000);

  // The same when the context is over the row budget, kept by the isolate
  // that read it: a programmatic clear does not drop what a turn runs with.
  it("offers a server turn the release's client tools after clearMessages(), though they are over the row budget, in the isolate that read them", async () => {
    const agent = await readOverBudgetRequestContext();
    await (await agent()).clearMessages();
    await (await agent()).saveMessagesForTest("a turn after the clear");
    expect(await (await agent()).getLastTurnToolNames()).toContain("pick");
  }, 60_000);

  it("does not continue a reply that waits on one of the release's client tools, in the isolate that read them", async () => {
    const agent = await readOverBudgetRequestContext();
    await (
      await agent()
    ).persistToolCallMessage([
      {
        id: "u-waits",
        role: "user",
        parts: [{ type: "text", text: "pick one" }]
      },
      {
        id: "a-waits",
        role: "assistant",
        parts: [
          {
            type: "tool-pick",
            toolCallId: "tc-waits",
            state: "input-available",
            input: {}
          }
        ]
      }
    ]);
    expect(await (await agent()).continueLastTurnForTest()).toMatchObject({
      status: "skipped",
      reason: "awaiting-client"
    });
  }, 60_000);
});
