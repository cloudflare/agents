import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { UIMessage } from "ai";
import { subscribe } from "agents/observability";
import { Think } from "../think";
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

/** The released Think class is the one under test (not the harness-backed). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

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

  it("should persist partial assistant message on error", async () => {
    const agent = await freshAgent("err-partial");

    await agent.setResponse("This is a partial response");
    const result = await agent.testChatWithError("Mid-stream failure");

    expect(result.done).toBe(false);
    expect(result.events.length).toBeGreaterThan(0);

    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(2);

    const assistantMsg = history[1] as {
      role: string;
      parts: Array<{ type: string }>;
    };
    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.parts.length).toBeGreaterThan(0);
  });

  it("should log errors via onChatError hook", async () => {
    const agent = await freshAgent("err-hook");

    await agent.testChatWithModelError("Custom error for hook");

    const errorLog = await agent.getChatErrorLog();
    expect(errorLog).toHaveLength(1);
    expect(errorLog[0]).toContain("Custom error for hook");
  });

  it("reports a chat request whose body cannot be parsed (D140)", async () => {
    const agent = await freshAgent(`parse-failed-${crypto.randomUUID()}`);
    const events: Array<{ payload: { requestId?: string; stage?: string } }> =
      [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:request:failed") events.push(event);
    });
    try {
      for (const [id, body] of [
        ["no-body", undefined],
        ["bad-json", "{nope"],
        ["no-messages", JSON.stringify({ text: "hi" })]
      ] as const) {
        await agent.sendChatProtocolMessageForTest({
          type: "cf_agent_use_chat_request",
          id,
          init: { method: "POST", ...(body !== undefined && { body }) }
        });
      }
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
    expect(await agent.getChatErrorLog()).toHaveLength(3);
    expect(await agent.getMessages()).toEqual([]);
  });

  it("emits tool:result and message:cancel for protocol messages (D142)", async () => {
    const agent = await freshAgent(`protocol-events-${crypto.randomUUID()}`);
    const types: string[] = [];
    const unsubscribe = subscribe("message", (event) => {
      types.push(event.type);
    });
    try {
      await agent.sendChatProtocolMessageForTest({
        type: "cf_agent_tool_result",
        toolCallId: "call-missing",
        toolName: "pick",
        output: 1
      });
      await agent.sendChatProtocolMessageForTest({
        type: "cf_agent_tool_approval",
        toolCallId: "call-missing",
        approved: true
      });
      await agent.sendChatProtocolMessageForTest({
        type: "cf_agent_chat_request_cancel",
        id: "nothing-running"
      });
    } finally {
      unsubscribe();
    }
    expect(types).toEqual(
      expect.arrayContaining(["tool:result", "tool:approval", "message:cancel"])
    );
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

  it("bridges an in-band stream error to chat:request:failed", async () => {
    // An AI-SDK error arrives as a stream error part, not a thrown exception,
    // so it takes the `action.type === "error"` branch. That branch must still
    // emit chat:request:failed so observability/turn-count telemetry sees it.
    const agent = await freshAgent(`inband-failed-${crypto.randomUUID()}`);
    const events: Array<{ type: string; payload: { stage?: string } }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:request:failed") {
        events.push(event);
      }
    });

    try {
      await agent.runInBandStreamErrorForTest("In-band failed event");
    } finally {
      unsubscribe();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "chat:request:failed",
        payload: expect.objectContaining({
          stage: "stream",
          messagesPersisted: true,
          error: "In-band failed event"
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

  it("routes a stream-stall watchdog abort into bounded recovery instead of failing terminally (#1626)", async () => {
    const agent = await freshAgent(`stall-recover-${crypto.randomUUID()}`);
    // The first inference hangs after 1 chunk → the watchdog aborts it. Instead
    // of a terminal error, the turn is routed into bounded recovery; the
    // scheduled continuation streams normally to completion.
    // Stall after 3 UI chunks (past the first text-delta) so the partial has
    // settled content to re-anchor the continuation.
    const result = await agent.testChatWithStallThenRecover(3, 50);

    // The stall did NOT terminalize — no terminal error surfaced...
    expect(result.firstError).toBeUndefined();
    // ...the interrupted attempt signaled `onInterrupted` exactly once (NOT
    // onDone/onError) so a `chat()` consumer doesn't read the clean resolve as
    // a successful completion and finalize the truncated partial (#1644)...
    expect(result.firstInterruptedCalls).toBe(1);
    // ...a continuation was scheduled...
    expect(result.scheduledContinues).toBeGreaterThanOrEqual(1);
    // ...and it streamed the turn to completion (recovered, not failed), into
    // the same assistant message rather than a second one (#1876).
    expect(result.finalAssistantText.length).toBeGreaterThan(0);
    expect(result.assistantMessages).toBe(1);
  });

  it("tells the caller of saveMessages that a stalled turn was interrupted, not stopped", async () => {
    const agent = await freshAgent(`stall-save-${crypto.randomUUID()}`);

    // The turn is handed to recovery, which may still finish the reply.
    expect(await agent.testSaveMessagesWithStall(3, 50)).toEqual({
      status: "aborted",
      reason: "interrupted"
    });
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

  it("recovers an interrupted recovery continuation into the message it continues, however often (#2780)", async () => {
    const agent = await freshAgent(
      `continuation-orphan-${crypto.randomUUID()}`
    );
    const result = await agent.testRecoverContinuationStreamForTest();

    // The continuation records the message it extends and its part count.
    const earlier = result.leaf.partTypes.length;
    expect(earlier).toBeGreaterThan(0);
    expect(result.recorded).toEqual({
      messageId: result.leaf.id,
      basePartCount: earlier
    });
    // Recovering its stream twice rewrites that message: the earlier parts
    // followed by the continuation's, with no second assistant message.
    expect(result.afterRecovery.map((m) => m.id)).toEqual([result.leaf.id]);
    const recovered = JSON.parse(result.afterRecovery[0].partsJson) as Array<{
      type: string;
    }>;
    expect(recovered.slice(0, earlier).map((p) => p.type)).toEqual(
      result.leaf.partTypes
    );
    expect(recovered.slice(earlier)).toMatchObject([
      { type: "step-start" },
      { type: "text", text: "Hello from the assistant!" }
    ]);
    // The live stream then finishes into the same message.
    expect(result.finalAssistantIds).toEqual([result.leaf.id]);
  });

  it("retries the user turn when the stream stalls before its first chunk (#1941)", async () => {
    const agent = await freshAgent(`stall-first-chunk-${crypto.randomUUID()}`);
    const result = await agent.testStallRecoveryForTest({
      afterChunks: 0,
      timeoutMs: 50
    });

    expect(result.first.error).toBeUndefined();
    expect(result.first.interruptedCalls).toBe(1);
    // Nothing streamed, so there is no assistant message to continue.
    expect(result.rolesAfterStall).toEqual(["user"]);
    expect(result.scheduledRetries).toBe(1);
    expect(result.scheduledContinues).toBe(0);
    expect(result.recoveryCalls).toMatchObject([
      { recoveryKind: "retry", attempt: 1, partialText: "" }
    ]);
    // The retry answers the original message instead of skipping silently.
    expect(result.finalRoles).toEqual(["user", "assistant"]);
    expect(result.finalAssistantText.length).toBeGreaterThan(0);
  });

  it("retries a WebSocket turn that stalls before its first chunk (#1941)", async () => {
    const room = `stall-first-chunk-ws-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await agent.armStallForTest(0, 50);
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
      // The stall closes the live stream cleanly; recovery owns the answer.
      expect((await done).error).toBeUndefined();

      const recovered = await agent.runScheduledRecoveryForTest();
      expect(recovered.scheduledRetries).toBe(1);
      expect(recovered.scheduledContinues).toBe(0);
      expect(recovered.finalRoles).toEqual(["user", "assistant"]);
    } finally {
      await closeWS(ws);
    }
  });

  it("sends a WebSocket client the stream error when onChatRecovery declines to continue", async () => {
    const room = `stall-decline-ws-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await agent.setRecoveryHookForTest({ continue: false });
    await agent.armStallForTest(3, 50);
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
      const frame = (await done) as { error?: boolean; body?: string };
      expect(frame.error).toBe(true);
      expect(frame.body).toBeTruthy();
      expect(frame.body).not.toContain("declined");

      // Nothing is scheduled, and the terminal record says the same thing.
      const recovered = await agent.runScheduledRecoveryForTest();
      expect(recovered.scheduledContinues).toBe(0);
      expect(recovered.scheduledRetries).toBe(0);
      expect((await agent.getPendingChatTerminalForTest())?.body).toBe(
        frame.body
      );
    } finally {
      await agent.setRecoveryHookForTest(null);
      await closeWS(ws);
    }
  });

  it("retries a regeneration that stalls before its first chunk as a new branch (#2028)", async () => {
    const room = `stall-first-chunk-regenerate-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    const ws = await connectThinkTestAgentWS(room);
    const user: UIMessage = {
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "hello" }]
    };
    const sendChat = async (trigger?: string) => {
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
            body: JSON.stringify({ messages: [user], trigger })
          }
        })
      );
      return done;
    };
    const textOf = (message: UIMessage) =>
      message.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
    try {
      await agent.setResponse("First answer.");
      await sendChat();

      await agent.setResponse("Second answer.");
      await agent.armStallForTest(0, 50);
      expect((await sendChat("regenerate-message")).error).toBeUndefined();

      const recovered = await agent.runScheduledRecoveryForTest();
      expect(recovered.scheduledRetries).toBe(1);
      expect(recovered.scheduledContinues).toBe(0);

      const messages = (await agent.getStoredMessages()) as UIMessage[];
      expect(messages.map(textOf)).toEqual(["hello", "Second answer."]);
      const branches = (await agent.getBranchesForTest(user.id)) as UIMessage[];
      expect(branches.map(textOf).sort()).toEqual([
        "First answer.",
        "Second answer."
      ]);
      // The stalled attempt and its retry both answer the user message alone.
      const prompts = await agent.getModelPromptsForTest();
      expect(prompts).toHaveLength(3);
      for (const prompt of prompts) {
        expect(prompt.slice(1)).toEqual(["user: hello"]);
      }
    } finally {
      await closeWS(ws);
    }
  });

  it.each([
    { classification: "transient" as const, inStream: false },
    { classification: "transient" as const, inStream: true },
    { classification: "rate_limit" as const, inStream: false },
    { classification: "rate_limit" as const, inStream: true }
  ])(
    "routes a $classification stream error (inStream: $inStream) into bounded recovery (#2085)",
    async ({ classification, inStream }) => {
      const agent = await freshAgent(`transient-${crypto.randomUUID()}`);
      const result = await agent.testChatWithTransientErrorForTest({
        classification,
        inStream
      });

      expect(result.first.error).toBeUndefined();
      expect(result.first.interruptedCalls).toBe(1);
      expect(result.scheduledContinues).toBe(1);
      // The first retry waits between half a second and a second.
      expect(result.delaySeconds).toBeGreaterThanOrEqual(0.5);
      expect(result.delaySeconds).toBeLessThan(1);
      expect(result.assistantMessages).toBe(1);
      expect(result.finalAssistantText.length).toBeGreaterThan(0);
    }
  );

  it.each([
    { classification: "fatal" as const, inStream: false },
    { classification: "unknown" as const, inStream: true },
    { classification: undefined, inStream: false },
    { classification: undefined, inStream: true }
  ])(
    "keeps a $classification stream error (inStream: $inStream) terminal (#2085)",
    async ({ classification, inStream }) => {
      const agent = await freshAgent(`non-transient-${crypto.randomUUID()}`);
      const result = await agent.testChatWithTransientErrorForTest({
        classification,
        inStream,
        message: "provider rejected the request"
      });

      expect(result.first.error).toContain("provider rejected the request");
      expect(result.first.interruptedCalls).toBe(0);
      expect(result.scheduledContinues).toBe(0);
      expect(result.scheduledRetries).toBe(0);
    }
  );

  it("backs off and stops retrying a transient error that fails fast", async () => {
    const agent = await freshAgent(`transient-backoff-${crypto.randomUUID()}`);
    const result = await agent.collectTransientBackoffForTest(20);

    // Each delay is jittered within the upper half of its doubling
    // ceiling, capped at 30s.
    const ceilings = [1, 2, 4, 8, 16, 30, 30, 30, 30, 30];
    expect(result.delays).toHaveLength(ceilings.length);
    result.delays.forEach((delay, i) => {
      expect(delay).toBeGreaterThanOrEqual(ceilings[i] / 2);
      expect(delay).toBeLessThan(ceilings[i]);
    });
  });

  it("classifies an in-stream error once when overflow recovery is on", async () => {
    const agent = await freshAgent(`transient-classify-${crypto.randomUUID()}`);
    const result = await agent.testSingleStreamErrorClassificationForTest();

    expect(result.classifications).toBe(1);
    expect(result.error).toBeUndefined();
    expect(result.scheduledContinues).toBe(1);
  });

  it("keeps a submission running while transient recovery finishes it", async () => {
    const agent = await freshAgent(`transient-sub-${crypto.randomUUID()}`);
    const result = await agent.testTransientSubmissionForTest();

    expect(result.afterFailure).toBe("running");
    expect(result.final).toBe("completed");
  });

  it("leaves the incident to the attempt a failed recovery schedules", async () => {
    const agent = await freshAgent(`transient-chain-${crypto.randomUUID()}`);
    const result = await agent.collectTransientBackoffForTest(3);

    expect(result.delays).toHaveLength(3);
    result.delays.forEach((delay, i) => {
      expect(delay).toBeGreaterThanOrEqual([1, 2, 4][i] / 2);
      expect(delay).toBeLessThan([1, 2, 4][i]);
    });
    // Only the first attempt joins duplicate detections; the attempts it
    // chains must not join the run that schedules them.
    expect(result.keyed).toEqual([true, false, false]);
    expect(result.incidentStatuses).not.toContain("failed");
  });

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

  it("keeps a post-stream persist failure terminal under a transient classifier", async () => {
    const agent = await freshAgent(`transient-persist-${crypto.randomUUID()}`);
    const result = await agent.testPostStreamPersistFailureForTest();

    expect(result.first.error).toContain("simulated persist failure");
    expect(result.first.interruptedCalls).toBe(0);
    expect(result.scheduled).toBe(0);
    expect(result.responses).toBe(1);
    expect(result.status).toBe("error");
    expect(result.streamStates).toEqual(["errored"]);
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

  it("replays onChatResponse when bookkeeping before it fails", async () => {
    const agent = await freshAgent(`hook-bookkeeping-${crypto.randomUUID()}`);
    const result = await agent.testResponseHookBookkeepingFailureForTest();

    expect(result.first.done).toBe(true);
    expect(result.first.error).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(result.liveResponses).toEqual([]);
    expect(result.replayedResponses).toEqual(["completed"]);
  });

  it.each([false, true])(
    "does not retry an aborted turn under a transient classifier (inStream: %s)",
    async (inStream) => {
      const agent = await freshAgent(`transient-abort-${crypto.randomUUID()}`);
      const result = await agent.testTransientScenarioForTest({
        classification: "transient",
        inStream,
        abortFirst: true
      });

      expect(result.first.interruptedCalls).toBe(0);
      expect(result.scheduled).toBe(0);
    }
  );

  it("delivers a terminal error when routing into recovery throws", async () => {
    const agent = await freshAgent(`transient-route-${crypto.randomUUID()}`);
    const result = await agent.testTransientScenarioForTest({
      classification: "transient",
      inStream: false,
      failIncidentBegin: true
    });

    expect(result.first.error).toContain("upstream connection reset");
    expect(result.first.interruptedCalls).toBe(0);
    expect(result.scheduled).toBe(0);
  });

  it("classifies an in-stream error from the provider error object", async () => {
    const agent = await freshAgent(`transient-original-${crypto.randomUUID()}`);
    const result = await agent.testTransientScenarioForTest({
      classification: "structural",
      inStream: true,
      error: "api-call-503"
    });

    expect(result.classified).toEqual(["AI_APICallError"]);
    expect(result.first.error).toBeUndefined();
    expect(result.first.interruptedCalls).toBe(1);
    expect(result.scheduled).toBe(1);
  });

  it.each([
    { retryAfter: "7", inStream: true, delay: 7 },
    { retryAfter: "7", inStream: false, delay: 7 },
    { retryAfter: "600", inStream: true, delay: 60 },
    // Retry-After 0 leaves the backoff: between half a second and a second.
    { retryAfter: "0", inStream: true, delay: undefined }
  ])(
    "honors Retry-After $retryAfter on a rate limit (inStream: $inStream)",
    async ({ retryAfter, inStream, delay }) => {
      const agent = await freshAgent(`rate-limit-${crypto.randomUUID()}`);
      const result = await agent.testTransientScenarioForTest({
        classification: "rate_limit",
        inStream,
        error: "api-call-503",
        retryAfter
      });

      expect(result.scheduled).toBe(1);
      if (delay === undefined) {
        expect(result.delaySeconds).toBeGreaterThanOrEqual(0.5);
        expect(result.delaySeconds).toBeLessThan(1);
      } else {
        expect(result.delaySeconds).toBe(delay);
      }
    }
  );

  it.each([
    { name: "retry-after", retryAfter: "7", inStream: false, delay: 7 },
    { name: "retry-after", retryAfter: "7", inStream: true, delay: 7 },
    { name: "retry-after-ms", retryAfterMs: "4200", inStream: false, delay: 5 },
    { name: "retry-after-ms", retryAfterMs: "4200", inStream: true, delay: 5 }
  ])(
    "honors $name on an error classified transient (inStream: $inStream)",
    async ({ retryAfter, retryAfterMs, inStream, delay }) => {
      const agent = await freshAgent(`transient-wait-${crypto.randomUUID()}`);
      const result = await agent.testTransientScenarioForTest({
        classification: "transient",
        inStream,
        error: "api-call-503",
        retryAfter,
        retryAfterMs
      });

      expect(result.scheduled).toBe(1);
      expect(result.delaySeconds).toBe(delay);
    }
  );

  it.each([
    { error: "code-update-reset" as const, inStream: false },
    { error: "code-update-reset" as const, inStream: true },
    { error: "storage-reset" as const, inStream: false }
  ])(
    "never schedules live recovery for a Durable Object $error (inStream: $inStream)",
    async ({ error, inStream }) => {
      const agent = await freshAgent(`do-reset-${crypto.randomUUID()}`);
      const result = await agent.testTransientScenarioForTest({
        classification: "transient",
        inStream,
        error
      });

      expect(result.first.interruptedCalls).toBe(0);
      expect(result.scheduled).toBe(0);
    }
  );

  it("does not run a backed-off recovery the user cancelled", async () => {
    const agent = await freshAgent(`transient-cancel-${crypto.randomUUID()}`);
    const result = await agent.testCancelDuringBackoffForTest();

    expect(result.incident).toMatchObject({
      status: "skipped",
      reason: "user_cancelled"
    });
    expect(result.finalText).toBe(result.textBeforeCancel);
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
  // recovery the user stopped. Fails on the harness-backed Think until
  // harness's fix (G18-1): it reports no recovery outcome for this stop.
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

  it("frees the lane at once for a stop that lands before the cut-off turn's run starts its backoff", async () => {
    const agent = await freshAgent(
      `transient-cancel-window-${crypto.randomUUID()}`
    );
    const result = await agent.testStopAsBackoffStartsForTest();

    // The stop landed before the run was recorded as sleeping.
    expect(result).toEqual({ backingOffAtStop: 0 });
    // The backoff is held for 60 s and nothing here ends it: only the stop
    // ending the run empties the lane.
    await vi.waitFor(
      async () => {
        expect(await agent.openChatTurnRunsForTest()).toBe(0);
      },
      { timeout: 10_000, interval: 20 }
    );
    // The stop is the recovery's outcome.
    expect(await agent.recoveryOutcomesForTest()).toEqual([
      { status: "skipped", reason: "user_cancelled" }
    ]);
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

  it("stops a recovery the user cancels while its continuation streams", async () => {
    const agent = await freshAgent(
      `transient-cancel-run-${crypto.randomUUID()}`
    );
    const result = await agent.testCancelDuringRunningRecoveryForTest();

    expect(result.incident).toMatchObject({
      status: "skipped",
      reason: "user_cancelled"
    });
    expect(result.finalText).toBe(result.textBeforeCancel);
  });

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

  it("records the stop, not a give-up, when a stopped recovery attempt throws", async () => {
    const agent = await freshAgent(
      `transient-cancel-throw-${crypto.randomUUID()}`
    );
    const result = await agent.testStopThenThrowDuringRecoveryForTest();

    expect(result.exhaustedReasons).toEqual([]);
    expect(result.incident).toMatchObject({
      status: "skipped",
      reason: "user_cancelled"
    });
  });

  it("bounds a turn that streams a chunk and stalls on every attempt", async () => {
    const agent = await freshAgent(`stall-progress-${crypto.randomUUID()}`);
    const result = await agent.testRepeatedStallAfterProgressForTest(40);

    expect(result.scheduledAtEnd).toBe(0);
    expect(result.rounds).toBeLessThanOrEqual(10);
  });

  it("keeps an incident given up when the recovered turn that gave up returns", async () => {
    const agent = await freshAgent(`stall-sealed-${crypto.randomUUID()}`);
    const result = await agent.testRepeatedStallAfterProgressForTest(40);

    expect(result.scheduledAtEnd).toBe(0);
    expect(result.statuses).toEqual(["exhausted"]);
  });

  it("routes a transient WebSocket stream error into bounded recovery (#2085)", async () => {
    const room = `transient-ws-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    await agent.armTransientErrorForTest({
      classification: "transient",
      inStream: true,
      // Read below from another call: it must not have run by then.
      hold: true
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
      expect((await done).error).toBeUndefined();

      const recovered = await agent.runScheduledRecoveryForTest();
      expect(recovered.scheduledContinues).toBe(1);
      // The first retry waits between half a second and a second.
      expect(recovered.delaySeconds).toBeGreaterThanOrEqual(0.5);
      expect(recovered.delaySeconds).toBeLessThan(1);
      expect(recovered.finalRoles).toEqual(["user", "assistant"]);
    } finally {
      await closeWS(ws);
    }
  });

  it("calls onChatRecovery with the live turn's stash when a stall schedules a continuation (#2042)", async () => {
    const agent = await freshAgent(`stall-hook-${crypto.randomUUID()}`);
    const before = Date.now();
    // Four chunks stop the stream inside its text part, before `text-end`.
    const result = await agent.testStallRecoveryForTest({
      afterChunks: 4,
      timeoutMs: 50,
      stash: "provider-response-id"
    });

    expect(result.first.error).toBeUndefined();
    expect(result.scheduledContinues).toBe(1);
    expect(result.recoveryCalls).toHaveLength(1);
    const [call] = result.recoveryCalls;
    expect(call).toMatchObject({
      recoveryKind: "continue",
      attempt: 1,
      recoveryData: "provider-response-id"
    });
    expect(call.partialText.length).toBeGreaterThan(0);
    expect(call.createdAt).toBeGreaterThanOrEqual(before);
    // The continuation extends the interrupted assistant message (#1876).
    expect(result.rolesAfterStall).toEqual(["user", "assistant"]);
    expect(result.finalRoles).toEqual(["user", "assistant"]);
    expect(result.finalAssistantText.startsWith(call.partialText)).toBe(true);
    expect(result.finalAssistantText.length).toBeGreaterThan(
      call.partialText.length
    );
    // The part the stall interrupted is closed, not left streaming.
    expect(result.finalStreamingParts).toBe(0);
  });

  it("ends a stalled turn as its stream error when onChatRecovery declines to continue", async () => {
    const agent = await freshAgent(`stall-decline-${crypto.randomUUID()}`);
    const result = await agent.testStallRecoveryForTest({
      afterChunks: 3,
      timeoutMs: 50,
      recovery: { continue: false }
    });

    // The caller gets the stall as an error, not a clean interruption and
    // not a generic "declined" message.
    expect(result.first.error).toBeTruthy();
    expect(result.first.error).not.toContain("declined");
    expect(result.first.interruptedCalls).toBe(0);
    // A client that was away learns the same outcome.
    expect((await agent.getPendingChatTerminalForTest())?.body).toBe(
      result.first.error
    );
    expect(result.scheduledContinues).toBe(0);
    expect(result.scheduledRetries).toBe(0);
    // The settled partial is still saved.
    expect(result.finalRoles).toEqual(["user", "assistant"]);
  });

  it("drops the stalled partial when onChatRecovery returns persist: false, and retries the user turn", async () => {
    const agent = await freshAgent(`stall-no-persist-${crypto.randomUUID()}`);
    const result = await agent.testStallRecoveryForTest({
      afterChunks: 3,
      timeoutMs: 50,
      recovery: { persist: false }
    });

    expect(result.first.error).toBeUndefined();
    expect(result.rolesAfterStall).toEqual(["user"]);
    expect(result.scheduledRetries).toBe(1);
    expect(result.scheduledContinues).toBe(0);
    expect(result.finalRoles).toEqual(["user", "assistant"]);
  });

  it("retries the user turn when the stalled partial holds only internal final-answer parts", async () => {
    const agent = await freshAgent(
      `stall-final-answer-only-${crypto.randomUUID()}`
    );
    const result = await agent.testStallRecoveryForTest({
      afterChunks: 0,
      timeoutMs: 50,
      finalAnswerOnly: true
    });

    expect(result.first.error).toBeUndefined();
    // Persistence strips the internal parts, so nothing was saved to continue.
    expect(result.rolesAfterStall).toEqual(["user"]);
    expect(result.scheduledRetries).toBe(1);
    expect(result.scheduledContinues).toBe(0);
    expect(result.finalRoles).toEqual(["user", "assistant"]);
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
        expect(await agent.waitUntilStable({ timeout: 50 })).toBe(true);
        expect(assistantText(await agent.getMessages()).length).toBeGreaterThan(
          0
        );
      },
      { timeout: 15_000, interval: 50 }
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
  }, 30_000);

  it("does not re-arm a held auto-continuation when an RPC stall routes into bounded recovery", async () => {
    const agent = await freshAgent(`stall-rearm-${crypto.randomUUID()}`);
    // A pending auto-continuation is already armed when the stream stalls and
    // routes into bounded recovery. The recovery continuation re-runs the turn
    // and re-triggers the held barrier itself, so the RPC finally must do a
    // plain clear (NOT re-arm the 50ms coalesce timer) — otherwise it would
    // fire a second continuation alongside the scheduled recovery one. This
    // mirrors the WebSocket `_streamResult` recovery paths.
    const result = await agent.testStallRecoveryDoesNotRearmPendingContinuation(
      3,
      50
    );

    expect(result.firstError).toBeUndefined();
    expect(result.scheduledContinues).toBeGreaterThanOrEqual(1);
    // The fix: streaming accumulator cleared, but the coalesce timer was NOT
    // re-armed by the recovery early-return.
    expect(result.streamingAssistantCleared).toBe(true);
    expect(result.coalesceTimerArmedAfterStall).toBe(false);
  });

  it("honors a per-turn TurnConfig.chatStreamStallTimeoutMs override even when the instance watchdog is off (#1626)", async () => {
    const agent = await freshAgent(`stall-perturn-${crypto.randomUUID()}`);
    // Instance watchdog is OFF; only the per-turn override (from beforeTurn)
    // arms it. The stall must still fire + route into bounded recovery.
    const result = await agent.testChatWithPerTurnStallOverride(50);

    expect(result.firstError).toBeUndefined();
    expect(result.scheduledContinues).toBeGreaterThanOrEqual(1);
    expect(result.finalAssistantText.length).toBeGreaterThan(0);
  });

  it("should recover and continue chatting after error", async () => {
    const agent = await freshAgent("err-recover");

    const errResult = await agent.testChatWithError("Temporary failure");
    expect(errResult.done).toBe(false);

    const okResult = await agent.testChat("After error");
    expect(okResult.done).toBe(true);

    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored).toHaveLength(4);
  });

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
    expect(
      (history[1] as UIMessage).parts.find((part) => part.type === "text")
    ).toMatchObject({ state: "done" });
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

  it("does not persist a synthetic compaction overlay echoed back at intake (#1984)", async () => {
    const agent = await freshAgent("session-compaction-echo");
    await agent.enableCompactionForTest();

    // Drive a turn that compacts, so getHistory() now substitutes a synthetic
    // compaction_<id> overlay on read.
    await agent.testChat("Trigger compaction");

    const history = (await agent.getSessionHistoryForTest()) as UIMessage[];
    const overlay = history.find((m) => m.id.startsWith("compaction_"));
    expect(overlay).toBeDefined();

    // A browser transport echoes the whole transcript back on the next turn,
    // so the overlay arrives as an incoming message. It must NOT be filed as
    // a real row.
    await agent.persistIncomingMessageForTest(overlay!);

    // No raw row exists for the reserved id...
    expect(await agent.getSessionMessageForTest(overlay!.id)).toBeNull();

    // ...and the overlay still appears exactly once in the projection.
    const after = (await agent.getSessionHistoryForTest()) as UIMessage[];
    expect(after.filter((m) => m.id.startsWith("compaction_"))).toHaveLength(1);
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

// Successors of the "context blocks" tests that read the base prompt
// through the class's `_buildBaseSystemPrompt` seam: these read the system
// prompt a turn actually sends, so they run on both test configs.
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

  it("should use context blocks in system prompt assembly even when called directly", async () => {
    const agent = await freshSessionAgent("ctx-assemble-direct");

    await agent.setContextBlock("memory", "User prefers Rust over Go.");

    // Call getAssembledSystemPrompt directly — without session.tools() being called first.
    // This verifies that freezeSystemPrompt triggers context block loading on its own.
    const systemPrompt = await agent.getAssembledSystemPrompt();

    expect(systemPrompt).toContain("MEMORY");
    expect(systemPrompt).toContain("User prefers Rust over Go.");
  });

  it("should render empty writable blocks in system prompt", async () => {
    const agent = await freshSessionAgent("ctx-fallback");

    // Writable blocks render even when empty so the LLM knows they exist
    const systemPrompt = await agent.getAssembledSystemPrompt();

    expect(systemPrompt).toContain("MEMORY");
    expect(systemPrompt).toContain("[writable]");
  });

  it("keeps Think's default prompt out when a skills agent does not override getSystemPrompt", async () => {
    // Construct the intermediate class first. Agent's method wrapping mutates
    // this prototype, which used to poison later override detection.
    await (await freshSessionAgent("skills-default-parent")).getContextLabels();

    for (const name of ["skills-default-first", "skills-default-second"]) {
      const agent = await getAgentByName(
        env.ThinkDefaultSystemPromptSkillsAgent as unknown as DurableObjectNamespace<ThinkDefaultSystemPromptSkillsAgent>,
        `${name}-${crypto.randomUUID()}`
      );
      await expect(agent.testChat("Hello")).resolves.toMatchObject({
        done: true
      });
      const prompt = await agent.getAssembledSystemPrompt();
      expect(prompt).toContain("map-reading");
      expect(prompt).not.toContain("You are a careful, capable assistant");
    }
  });

  it("puts an overridden getSystemPrompt above the skills block", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = await getAgentByName(
      env.ThinkSystemPromptSkillsWarningAgent as unknown as DurableObjectNamespace<ThinkSystemPromptSkillsWarningAgent>,
      `skills-system-prompt-${crypto.randomUUID()}`
    );

    try {
      await expect(agent.runChatTurnForWarningTest()).resolves.toMatchObject({
        done: true
      });
      const prompt = await agent.getAssembledSystemPrompt();
      expect(prompt.indexOf("You are Robbie, a pirate.")).toBe(0);
      expect(prompt).toContain("knot-tying: How to tie useful knots.");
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

  it("keeps an inherited or class-field getSystemPrompt alongside skills", async () => {
    for (const [namespace, name] of [
      [env.ThinkInheritedSystemPromptSkillsAgent, "skills-inherited"],
      [env.ThinkSystemPromptFieldSkillsAgent, "skills-field"]
    ] as const) {
      const agent = await getAgentByName(
        namespace as unknown as DurableObjectNamespace<ThinkInheritedSystemPromptSkillsAgent>,
        `${name}-${crypto.randomUUID()}`
      );
      await expect(agent.testChat("Hello")).resolves.toMatchObject({
        done: true
      });
      const prompt = await agent.getAssembledSystemPrompt();
      expect(prompt.indexOf("You are an experienced cartographer.")).toBe(0);
      expect(prompt).toContain("map-reading: How to read a map.");
    }
  });

  it("loads skills from files in the Workspace and follows edits without rebuilding the prompt", async () => {
    const agent = await getAgentByName(
      env.ThinkWorkspaceSkillsAgent as unknown as DurableObjectNamespace<ThinkWorkspaceSkillsAgent>,
      `workspace-skills-${crypto.randomUUID()}`
    );

    // No skills yet: no catalog and no skill tools.
    await agent.testChat("Hello");
    const frozen = await agent.getAssembledSystemPrompt();
    expect(frozen).toContain("No skills are available.");
    expect(await agent.getTurnToolNames()).not.toContain("activate_skill");
    await expect(agent.getContextReminder()).resolves.toBeNull();

    // A new skill reaches the model as a reminder after that turn's user
    // message; the frozen prompt (and the provider's prefix cache) stays the
    // same, and the change counts as delivered.
    await agent.writeSkill("map-reading", "How to read a map.");
    await agent.testChat("Hello again");
    await expect(agent.getAssembledSystemPrompt()).resolves.toBe(frozen);
    expect(await agent.getTurnLastMessage()).toContain(
      "- map-reading: How to read a map."
    );
    await expect(agent.getContextReminder()).resolves.toBeNull();
    expect(await agent.getTurnToolNames()).toEqual(
      expect.arrayContaining(["activate_skill", "read_skill_resource"])
    );

    await agent.writeSkill("map-reading", "How to read a nautical chart.");
    await agent.testChat("And again");
    await expect(agent.getAssembledSystemPrompt()).resolves.toBe(frozen);
    const edited = await agent.getTurnLastMessage();
    expect(edited).toContain("- map-reading: How to read a nautical chart.");
    expect(edited).not.toContain("How to read a map.");

    // Deleting the skill is a change too: the model last saw the chart.
    await agent.deleteSkill("map-reading");
    await agent.testChat("Last one");
    expect(await agent.getTurnLastMessage()).toContain(
      "No skills are available."
    );
    await expect(agent.getContextReminder()).resolves.toBeNull();
    expect(await agent.getTurnToolNames()).not.toContain("activate_skill");
  });

  it("folds a changed skills catalog into the prompt when history is cleared", async () => {
    const agent = await getAgentByName(
      env.ThinkWorkspaceSkillsAgent as unknown as DurableObjectNamespace<ThinkWorkspaceSkillsAgent>,
      `workspace-skills-clear-${crypto.randomUUID()}`
    );
    await agent.testChat("Hello");
    await agent.writeSkill("map-reading", "How to read a map.");
    await agent.testChat("Hello again");
    await agent.clearSkillHistory();
    await expect(agent.getAssembledSystemPrompt()).resolves.toContain(
      "- map-reading: How to read a map."
    );
    await expect(agent.getContextReminder()).resolves.toBeNull();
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

  it("should have working context blocks from async config", async () => {
    const agent = await freshAsyncSessionAgent("async-cfg-ctx");

    await agent.setContextBlock("memory", "Async-configured fact.");

    const prompt = (await agent.getAssembledSystemPrompt()) as string;
    expect(prompt).toContain("MEMORY");
    expect(prompt).toContain("Async-configured fact.");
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

  it("should not let legacy config overwrite newer think_config values on rerun", async () => {
    const agent = await freshLegacyConfigMigrationAgent(
      "config-legacy-rerun-preserves-newer"
    );

    await agent.setTestConfig({ theme: "light", maxTokens: 2000 });
    await agent.rerunLegacyMigrationForTest();

    const config = await agent.getRawThinkConfigForTest();
    expect(config).not.toBeNull();
    expect(config!.theme).toBe("light");
    expect(config!.maxTokens).toBe(2000);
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

  it("should fire onChatResponse for empty successful streams", async () => {
    const agent = await freshAgent("hook-empty-stream");

    await agent.runEmptyStreamForTest();

    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(0);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("completed");
    expect(log[0].message.role).toBe("assistant");
    expect(log[0].message.parts).toHaveLength(0);
  });

  it("should fire onChatResponse and onDone for empty successful RPC streams", async () => {
    const agent = await freshAgent("hook-empty-rpc-stream");

    const result = await agent.runEmptyRpcStreamForTest();

    expect(result.doneCalled).toBe(true);
    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(0);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("completed");
    expect(log[0].message.role).toBe("assistant");
    expect(log[0].message.parts).toHaveLength(0);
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

  it("should fire onChatResponse with error status when in-band error arrives before any parts", async () => {
    const room = "hook-inband-error";
    const observedTypes: string[] = [];
    const unsubscribe = subscribe("message", (event) => {
      if (event.agent === "ThinkTestAgent" && event.name === room) {
        observedTypes.push(event.type);
      }
    });
    const agent = await freshAgent(room);

    try {
      await agent.runInBandStreamErrorForTest("Early in-band error");

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log).toHaveLength(1);
      expect(log[0].status).toBe("error");
      expect(log[0].error).toContain("Early in-band error");
      expect(observedTypes).toContain("message:error");
      await expect(agent.getLatestStreamStatusForTest()).resolves.toBe("error");
    } finally {
      unsubscribe();
    }
  });

  it("should persist partial parts and fire error status for in-band errors", async () => {
    const agent = await freshAgent("hook-partial-inband-error");

    await agent.runPartialInBandStreamErrorForTest("Late in-band error");

    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(1);
    const assistantMsg = history[0] as {
      role: string;
      parts: Array<{ type: string; text?: string }>;
    };
    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.parts[0]).toMatchObject({
      type: "text",
      text: "partial response"
    });

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("Late in-band error");
    await expect(agent.getLatestStreamStatusForTest()).resolves.toBe("error");
  });

  it("should treat in-band errors as terminal stream events", async () => {
    const agent = await freshAgent("hook-terminal-inband-error");

    await agent.runInBandStreamErrorThenTextForTest("Terminal in-band error");

    const history = await agent.getStoredMessages();
    expect(history).toHaveLength(0);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe("error");
    expect(log[0].error).toContain("Terminal in-band error");
  });

  it("should report in-band stream errors through RPC chat onError", async () => {
    const room = "hook-rpc-inband-error";
    const observedTypes: string[] = [];
    const unsubscribe = subscribe("message", (event) => {
      if (event.agent === "ThinkTestAgent" && event.name === room) {
        observedTypes.push(event.type);
      }
    });
    const agent = await freshAgent(room);

    try {
      await agent.setInBandErrorResponse("RPC in-band error");
      const result = await agent.testChat("trigger rpc in-band error");

      expect(result.done).toBe(false);
      expect(result.error).toContain("RPC in-band error");

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log).toHaveLength(1);
      expect(log[0].status).toBe("error");
      expect(log[0].error).toContain("RPC in-band error");
      expect(observedTypes).toContain("message:error");
      await expect(agent.getLatestStreamStatusForTest()).resolves.toBe("error");
    } finally {
      unsubscribe();
    }
  });

  // The successor of the test above through public behaviour: what the
  // caller, the response hook and observability see, without the class's
  // stream records.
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

  it("stores the continuation flag on the resumable stream it replays from (#1951)", async () => {
    const agent = await freshProgrammaticAgent(
      `continue-stream-flag-${crypto.randomUUID()}`
    );

    await agent.testSaveMessagesWithFn("Start");
    await agent.testContinueLastTurn();

    expect(await agent.getStreamStartContinuationsForTest()).toEqual([
      false,
      true
    ]);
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
    // The controller registry is the Think class's; the harness-backed
    // Think has none to leak, and its fixture says so instead of answering.
    if (classThink) expect(await agent.getAbortControllerCount()).toBe(0);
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

  it("a turn stopped after its messages are stored clears the terminal record of an earlier failure (#1645)", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-stored-terminal");

    const result = await agent.testAbortedTurnAfterTerminalError("after-store");

    // The message is in the transcript and the model was never called: the
    // conversation moved, so the old failure is superseded.
    expect(result).toEqual({
      status: "aborted",
      stored: 1,
      modelCalls: 0,
      after: null
    });
  });

  it("a turn stopped before it starts leaves the terminal record of an earlier failure", async () => {
    const agent = await freshProgrammaticAgent("ext-abort-pre-terminal");

    const result = await agent.testAbortedTurnAfterTerminalError("before");

    // It stored nothing and called nothing, so a client that reconnects
    // still learns the turn before it failed.
    expect(result).toMatchObject({
      status: "aborted",
      stored: 0,
      modelCalls: 0
    });
    expect(result.after).toMatchObject({ requestId: "earlier-failure" });
  });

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
    // The controller registry is the Think class's; the harness-backed
    // Think has none to leak, and its fixture says so instead of answering.
    if (classThink) expect(await agent.getAbortControllerCount()).toBe(0);
  });

  it("a turn whose reply finished is completed when a clear lands while onChatResponse runs", async () => {
    const agent = await freshProgrammaticAgent("clear-during-response-hook");

    const result = await agent.testClearDuringResponseHook();

    // The reply was stored and the hook was handed `completed`. The clear
    // came after, and does not turn the turn into `skipped`.
    expect(result).toEqual({ status: "completed", hookStatus: "completed" });
  });

  it("does not ask shouldApplyMessages again once the chat was reset", async () => {
    const agent = await freshProgrammaticAgent("should-apply-reset-messages");

    const { status, asked } = await agent.testShouldApplyAcrossReset(
      [true, true],
      "messages"
    );

    expect(status).toBe("skipped");
    expect(asked).toBe(1);
    expect(await agent.getStoredMessages()).toEqual([]);
  });

  it("a turn shouldApplyMessages declines reports aborted, reset or not", async () => {
    const agent = await freshProgrammaticAgent("should-apply-reset-decline");

    const { status, asked } = await agent.testShouldApplyAcrossReset(
      [false],
      "first-ask"
    );

    expect(status).toBe("aborted");
    expect(asked).toBe(1);
    expect(await agent.getStoredMessages()).toEqual([]);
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
    // The controller registry is the Think class's; the harness-backed
    // Think has none to leak, and its fixture says so instead of answering.
    if (classThink) expect(await agent.getAbortControllerCount()).toBe(0);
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

    // The controller registry is the Think class's; the harness-backed
    // Think has none to leak, and its fixture says so instead of answering.
    if (classThink) expect(await agent.getAbortControllerCount()).toBe(0);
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
  it("runs a recovery attempt outside the turn its run was started in", async () => {
    const agent = await getAgentByName(
      env.ThinkTestAgent,
      `attempt-context-${crypto.randomUUID()}`
    );
    // A run started from inside a turn runs in that turn's context. A
    // recovery attempt in it must not: it starts turns of its own.
    await expect(agent.recoveryAttemptStartedInsideTurnForTest()).resolves.toBe(
      false
    );
  });

  it("hands off recovery after the durable turn run exists and before turn completion", async () => {
    const agent = await freshRecoveryAgent(crypto.randomUUID());
    await expect(agent.recoveryAcceptanceForTest()).resolves.toEqual({
      acceptedBeforeCompletion: true,
      durableAtAcceptance: true
    });
  });

  it("keeps pre-handoff failure on the current Task and replaces only post-handoff failure", async () => {
    for (const callback of [
      "_chatRecoveryContinue",
      "_chatRecoveryRetry"
    ] as const) {
      const before = await freshRecoveryAgent(
        `${callback}-before-${crypto.randomUUID()}`
      ).then((agent) =>
        agent.testRecoveryDispatchHandoffForTest({
          callback,
          phase: "before"
        })
      );
      expect(before).toEqual({ threw: true, tasks: 1, schedules: 0 });

      const after = await freshRecoveryAgent(
        `${callback}-after-${crypto.randomUUID()}`
      ).then((agent) =>
        agent.testRecoveryDispatchHandoffForTest({
          callback,
          phase: "after"
        })
      );
      expect(after).toEqual({ threw: false, tasks: 2, schedules: 0 });
    }
  });

  it.each(["retry", "continue"] as const)(
    "keeps a submission recoverable during the %s successor-turn handoff",
    async (recoveryKind) => {
      const agent = await freshRecoveryAgent(
        `submission-handoff-${recoveryKind}-${crypto.randomUUID()}`
      );

      await expect(
        agent.reproduceSubmissionRecoveryHandoffGapForTest(recoveryKind)
      ).resolves.toEqual({
        duringHandoff: "running",
        afterCompletion: "completed",
        requestRebound: false,
        handoffSignals: 0,
        activeChatTasks: 0,
        activeRecoveryTasks: 1,
        terminalStatuses: ["completed"],
        responseCount: 1,
        error: null
      });
    }
  );

  it.each(["retry", "continue"] as const)(
    "does not let a foreign turn claim the %s recovery handoff before successor admission",
    async (recoveryKind) => {
      const agent = await freshRecoveryAgent(
        `submission-foreign-${recoveryKind}-${crypto.randomUUID()}`
      );
      const result = await agent.reproduceSubmissionRecoveryHandoffGapForTest(
        recoveryKind,
        "after-foreign-turn"
      );

      expect(result).toMatchObject({
        duringHandoff: "running",
        afterCompletion: "completed",
        requestRebound: false,
        handoffSignals: 0,
        activeChatTasks: 0,
        activeRecoveryTasks: 1,
        terminalStatuses: ["completed"],
        responseCount: 2,
        error: null
      });
      const foreign = result.foreignTurn;
      if (!foreign)
        throw new Error("Missing foreign-turn handoff observations");
      expect(foreign.status).toBe("completed");
      expect(foreign.requestIdAfterForeignTurn).toBe(foreign.submissionId);
      expect(foreign.recoverySettledAfterForeignTurn).toBe(false);
      expect(foreign.successorQueuedBehindBlocker).toBe(true);
      expect(foreign.responseRequestIds).toHaveLength(2);
      expect(foreign.responseRequestIds[0]).toBe(foreign.requestId);
      const successorRequestId = foreign.responseRequestIds[1];
      expect(successorRequestId).toBeTruthy();
      expect(successorRequestId).not.toBe(foreign.requestId);
      expect(successorRequestId).not.toBe(foreign.submissionId);
      expect(foreign.requestIdAtSuccessorAcceptance).toBe(successorRequestId);
      expect(foreign.completedRequestId).toBe(successorRequestId);
      expect(foreign.terminalRequestIds).toEqual([successorRequestId]);
    }
  );

  it.each(["retry", "continue"] as const)(
    "keeps a submission recoverable after the %s successor is accepted",
    async (recoveryKind) => {
      const agent = await freshRecoveryAgent(
        `submission-accepted-${recoveryKind}-${crypto.randomUUID()}`
      );
      await expect(
        agent.reproduceSubmissionRecoveryHandoffGapForTest(
          recoveryKind,
          "after-acceptance"
        )
      ).resolves.toEqual({
        duringHandoff: "running",
        afterCompletion: "completed",
        requestRebound: true,
        handoffSignals: 1,
        activeChatTasks: 1,
        activeRecoveryTasks: 0,
        terminalStatuses: ["completed"],
        responseCount: 1,
        error: null
      });
    }
  );

  it.each([
    ["retry", "completed"],
    ["continue", "completed"],
    ["retry", "error"],
    ["continue", "error"]
  ] as const)(
    "settles a %s submission from its %s successor stream before ledger completion",
    async (recoveryKind, streamOutcome) => {
      const agent = await freshRecoveryAgent(
        `submission-terminal-${recoveryKind}-${streamOutcome}-${crypto.randomUUID()}`
      );
      await expect(
        agent.reproduceSubmissionRecoveryHandoffGapForTest(
          recoveryKind,
          "before-completion",
          streamOutcome
        )
      ).resolves.toEqual({
        duringHandoff: streamOutcome,
        afterCompletion: streamOutcome,
        requestRebound: true,
        handoffSignals: 1,
        activeChatTasks: 0,
        activeRecoveryTasks: 0,
        terminalStatuses: [streamOutcome],
        responseCount: 1,
        error:
          streamOutcome === "error"
            ? "Recovered chat stream had already errored."
            : null
      });
    }
  );

  it.each([
    ["retry", "completed"],
    ["continue", "completed"],
    ["retry", "error"],
    ["continue", "error"]
  ] as const)(
    "preserves %s %s successor evidence across a foreign stream before ledger settlement",
    async (recoveryKind, streamOutcome) => {
      const agent = await freshRecoveryAgent(crypto.randomUUID());
      await expect(
        agent.reproduceSubmissionRecoveryHandoffGapForTest(
          recoveryKind,
          "after-terminal-foreign-stream",
          streamOutcome
        )
      ).resolves.toMatchObject({
        duringHandoff: streamOutcome,
        afterCompletion: streamOutcome,
        handoffSignals: 1,
        activeChatTasks: 0,
        activeRecoveryTasks: 0,
        terminalStatuses: [streamOutcome],
        responseCount: 1,
        error:
          streamOutcome === "completed"
            ? null
            : "Recovered chat stream had already errored."
      });
    }
  );

  it("gives exact submission identity precedence over another row's successor request", async () => {
    const agent = await freshRecoveryAgent(crypto.randomUUID());
    await agent.seedRunningSubmissionForTest("collision", "submission-A");
    await agent.seedRunningSubmissionForTest("successor-B", "collision");

    await agent.runChatRecoveryContinueForTestWith({
      recoveredRequestId: "collision"
    });
    await expect(agent.getSubmissionStatusForTest("collision")).resolves.toBe(
      "skipped"
    );
    await expect(
      agent.getSubmissionStatusForTest("submission-A")
    ).resolves.toBe("running");

    // A redelivered payload for terminal B must not fall back to A either.
    await agent.runChatRecoveryContinueForTestWith({
      recoveredRequestId: "collision"
    });
    await expect(
      agent.getSubmissionStatusForTest("submission-A")
    ).resolves.toBe("running");
  });

  it("protects only the exact submission targeted by scheduled recovery", async () => {
    const agent = await freshRecoveryAgent(crypto.randomUUID());
    await agent.seedRunningSubmissionForTest("collision", "submission-A");
    await agent.seedRunningSubmissionForTest("successor-B", "collision");
    await agent.preScheduleRecoveryRetryForTest({
      recoveredRequestId: "collision"
    });
    await agent.recoverSubmissionsOnStartForTest();
    await expect(agent.getSubmissionStatusForTest("collision")).resolves.toBe(
      "running"
    );
    await expect(
      agent.getSubmissionStatusForTest("submission-A")
    ).resolves.toBe("error");
  });

  it("settles the recovery Task when a continuation override accepts no successor", async () => {
    const agent = await freshRecoveryAgent(
      `no-successor-${crypto.randomUUID()}`
    );
    await expect(
      agent.recoverSubmissionWithoutSuccessorForTest()
    ).resolves.toEqual({
      status: "skipped",
      activeRecoveryTasks: 0
    });
  });

  it("does not mistake another request's terminal stream for submission completion", async () => {
    const agent = await freshRecoveryAgent(
      `terminal-isolation-${crypto.randomUUID()}`
    );
    await agent.seedRunningSubmissionForTest("running-submission");
    await agent.insertAgedStreamForTest(
      "unrelated-stream",
      "another-request",
      "completed",
      0
    );
    await agent.recoverSubmissionsOnStartForTest();
    await expect(
      agent.getSubmissionStatusForTest("running-submission")
    ).resolves.toBe("error");
  });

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
        // The window is the class's static: put it back however the test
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

  it("settles an exact terminal stream even beyond the active-evidence stale window", async () => {
    const agent = await freshRecoveryAgent(
      `terminal-old-${crypto.randomUUID()}`
    );
    await agent.seedRunningSubmissionForTest("old-terminal-submission");
    await agent.insertAgedStreamForTest(
      "old-terminal-stream",
      "old-terminal-submission",
      "completed",
      24 * 60 * 60 * 1000
    );
    await agent.recoverSubmissionsOnStartForTest();
    await expect(
      agent.getSubmissionStatusForTest("old-terminal-submission")
    ).resolves.toBe("completed");
  });

  it("does not settle a submission as completed on a stream a reconnecting tab closed after a reset", async () => {
    const agent = await freshRecoveryAgent(
      `terminal-cut-off-${crypto.randomUUID()}`
    );
    await agent.seedRunningSubmissionForTest("cut-off-submission");
    await agent.insertInterruptedStream(
      "cut-off-stream",
      "cut-off-submission",
      [
        {
          body: JSON.stringify({ type: "start", messageId: "a-cut-off" }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start", id: "t" }), index: 1 },
        {
          body: JSON.stringify({ type: "text-delta", id: "t", delta: "1 2" }),
          index: 2
        }
      ],
      "streaming",
      { restore: true }
    );
    // The row now reads completed, but the model never finished the reply.
    expect(await agent.acknowledgeResumeForTest("cut-off-submission")).toBe(
      true
    );

    await agent.recoverSubmissionsOnStartForTest();

    await expect(
      agent.getSubmissionStatusForTest("cut-off-submission")
    ).resolves.toBe("error");
  });

  it.each(["retry", "continue"] as const)(
    "keeps pending %s recovery ahead of terminal-stream ledger settlement",
    async (recoveryKind) => {
      const agent = await freshRecoveryAgent(
        `terminal-pending-${recoveryKind}-${crypto.randomUUID()}`
      );
      const submissionId = `pending-${recoveryKind}`;
      await agent.seedRunningSubmissionForTest(submissionId);
      await agent.insertAgedStreamForTest(
        `stream-${submissionId}`,
        submissionId,
        "completed",
        0
      );
      const data = {
        recoveredRequestId: submissionId,
        originalRequestId: submissionId
      };
      if (recoveryKind === "retry") {
        await agent.preScheduleRecoveryRetryForTest(data);
      } else {
        await agent.preScheduleRecoveryContinueForTest(data);
      }
      await agent.recoverSubmissionsOnStartForTest();
      await expect(
        agent.getSubmissionStatusForTest(submissionId)
      ).resolves.toBe("running");
    }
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

  it("chat() discards the stream once its message is persisted", async () => {
    const agent = await freshRecoveryAgent("chat-stream-metadata");

    const result = await agent.testChat("Record the stream");
    expect(result.done).toBe(true);

    // The stream's rows were the recovery evidence while the turn was in
    // flight; once the assistant message is durable they are redundant and
    // are dropped in place, leaving nothing for the retention sweep.
    // Interrupted turns keep their rows (covered by the recovery tests).
    const snapshot = await agent.getLatestStreamSnapshot();
    expect(snapshot).toBeNull();
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.at(-1)?.role).toBe("assistant");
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
  it("fires onChatRecovery for an interrupted fiber", async () => {
    const agent = await freshRecoveryAgent("recovery-hook");

    await agent.setRecoveryOverride({ continue: false });

    await agent.insertInterruptedStream("stream-1", "req-1", [
      {
        body: JSON.stringify({ type: "start", messageId: "assistant-1" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "Partial text" }),
        index: 2
      }
    ]);
    const before = Date.now();
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-1");

    await agent.triggerFiberRecovery();

    const contexts = (await agent.getRecoveryContexts()) as Array<{
      recoveryData: unknown;
      partialText: string;
      streamId: string;
      createdAt: number;
    }>;
    expect(contexts.length).toBeGreaterThanOrEqual(1);

    const ctx = contexts[contexts.length - 1];
    expect(ctx).toMatchObject({
      incidentId: "req-1:",
      attempt: 1,
      maxAttempts: 10,
      recoveryKind: "continue"
    });
    expect(ctx.partialText).toBe("Partial text");
    expect(ctx.streamId).toBe("stream-1");
    expect(typeof ctx.createdAt).toBe("number");
    expect(ctx.createdAt).toBeGreaterThanOrEqual(before);
    expect(ctx.createdAt).toBeLessThanOrEqual(Date.now());
  });

  it("recovers a chat turn's fiber row an older version left", async () => {
    const agent = await freshRecoveryAgent(crypto.randomUUID());

    await agent.setRecoveryOverride({ continue: false });
    await agent.insertInterruptedStream("stream-legacy", "req-legacy", [
      {
        body: JSON.stringify({ type: "start", messageId: "assistant-legacy" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "Legacy" }),
        index: 2
      }
    ]);
    await agent.insertLegacyChatFiberForTest("req-legacy");
    await agent.triggerFiberRecovery();

    const contexts = await agent.getRecoveryContexts();
    expect(contexts).toEqual([
      expect.objectContaining({
        incidentId: "req-legacy:",
        streamId: "stream-legacy",
        partialText: "Legacy"
      })
    ]);
  });

  it("ends a turn found interrupted whose conversation moved on for the tabs", async () => {
    const room = crypto.randomUUID();
    // A tab is connected while the recovery runs.
    const response = await exports.default.fetch(
      `http://example.com/agents/think-recovery-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(response.status).toBe(101);
    const ws = response.webSocket as WebSocket;
    ws.accept();
    try {
      const agent = await freshRecoveryAgent(room);
      await agent.persistTestMessage({
        id: "u-old",
        role: "user",
        parts: [{ type: "text", text: "old question" }]
      });
      await agent.insertInterruptedStream("stream-moved", "req-moved", [
        {
          body: JSON.stringify({ type: "start", messageId: "assistant-moved" }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({ type: "text-delta", delta: "Part" }),
          index: 2
        }
      ]);
      await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-moved", {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "req-moved",
          continuation: true,
          latestMessageId: "u-old",
          latestMessageRole: "user",
          latestUserMessageId: "u-old",
          startedAt: Date.now()
        },
        user: null
      });
      // A newer question is the latest message: the conversation moved on.
      await agent.persistTestMessage({
        id: "u-new",
        role: "user",
        parts: [{ type: "text", text: "newer question" }]
      });

      const heard = waitForProtocolMessage(
        ws,
        (m) => m.id === "req-moved" && m.done === true
      );
      await agent.triggerFiberRecovery();

      // Nothing continues it, so its end is sent and recorded.
      expect(await heard).toMatchObject({ outcome: "aborted" });
      expect(await agent.recentTerminalForTest("req-moved")).toMatchObject({
        outcome: "aborted"
      });
    } finally {
      await closeWS(ws);
    }
  });

  it("answers the question again when onChatRecovery drops a new turn's partial", async () => {
    const agent = await freshRecoveryAgent(crypto.randomUUID());

    await agent.setRecoveryOverride({ persist: false });
    await agent.persistTestMessage({
      id: "u-drop",
      role: "user",
      parts: [{ type: "text", text: "question" }]
    });
    await agent.insertInterruptedStream("stream-drop", "req-drop", [
      {
        body: JSON.stringify({ type: "start", messageId: "assistant-drop" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "Dropped" }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-drop", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-drop",
        continuation: false,
        latestMessageId: "u-drop",
        latestMessageRole: "user",
        latestUserMessageId: "u-drop",
        startedAt: Date.now()
      },
      user: null
    });

    // Nothing of the reply was stored, so the question is the latest message
    // again: recovery answers it, it does not continue a reply that is not
    // there.
    await expect(agent.triggerFiberRecovery()).resolves.toEqual({
      scheduledContinueCount: 0,
      scheduledRetryCount: 1
    });
  });

  it("exhausts chat recovery after the configured max attempts", async () => {
    const agent = await freshRecoveryAgent("recovery-exhaustion");

    await agent.setChatRecoveryConfigForTest({
      maxAttempts: 1,
      terminalMessage: "gave up"
    });
    await agent.setRecoveryOverride({ continue: false });

    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-exhaust");
    await agent.triggerFiberRecovery();
    // Age the incident past the alarm-debounce window so the second recovery
    // counts as a genuinely separate attempt (not a collapsed reconnect-storm
    // alarm) — otherwise debounce keeps it at attempt 1 (#1637).
    await agent.ageIncidentForTest("req-exhaust:", 40_000);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-exhaust");
    await agent.triggerFiberRecovery();

    const contexts = await agent.getRecoveryContexts();
    expect(contexts).toHaveLength(1);

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      attempt: number;
      maxAttempts: number;
      status: string;
      reason?: string;
    }>;
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      attempt: 2,
      maxAttempts: 1,
      status: "exhausted",
      reason: "max_attempts_exceeded"
    });
  });

  it("seals a turn whose replayed attempts keep dying, even when each streams output inside the debounce window (#2613)", async () => {
    const agent = await freshRecoveryAgent("recovery-interrupted-attempts");
    // A high attempt cap so only the interruption budget can seal; the
    // default maxInterruptedAttempts (5) applies.
    await agent.enableExhaustedCaptureForTest(100);
    await agent.setRecoveryOverride({ continue: false });

    for (let death = 1; death <= 5; death++) {
      // From the second death on, the recovery attempt that ran the turn
      // died with it and left its record behind.
      if (death > 1) {
        await agent.simulateDeadAttemptForTest("req-crash-loop:");
      }
      // Each attempt streamed a little before its isolate died, and the
      // replay comes inside the debounce window. Neither resets the count.
      await agent.bumpRecoveryProgressForTest();
      await agent.insertInterruptedFiber(
        "__cf_internal_chat_turn:req-crash-loop"
      );
      await agent.triggerFiberRecovery();
    }

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      attempt: number;
      interruptedAttempts?: number;
      status: string;
      reason?: string;
    }>;
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      attempt: 1,
      interruptedAttempts: 5,
      status: "exhausted",
      reason: "interrupted_attempts_exceeded"
    });
    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      reason: string;
    }>;
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0].reason).toBe("interrupted_attempts_exceeded");
    // The first four replays reached onChatRecovery; the fifth sealed first.
    expect(await agent.getRecoveryContexts()).toHaveLength(4);
  });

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

  it("seals a recovery callback whose attempts die before starting a turn (#2613)", async () => {
    const agent = await freshRecoveryAgent("recovery-pre-turn-deaths");
    await agent.enableExhaustedCaptureForTest(100);
    await agent.seedIncidentForTest({
      incidentId: "req-pre-turn:",
      requestId: "req-pre-turn",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 100,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now(),
      interruptedAttempts: 4
    });
    // The last callback died while it was still checking stable state, so
    // no turn run exists to replay; only its attempt record is left.
    await agent.simulateDeadAttemptForTest("req-pre-turn:");

    await agent.runChatRecoveryContinueForTestWith({
      incidentId: "req-pre-turn:",
      originalRequestId: "req-pre-turn"
    });

    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      reason: string;
    }>;
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0].reason).toBe("interrupted_attempts_exceeded");
    expect(await agent.getTurnBodies()).toHaveLength(0);
    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      interruptedAttempts?: number;
      status: string;
    }>;
    expect(incidents[0]).toMatchObject({
      interruptedAttempts: 5,
      status: "exhausted"
    });
  });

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

  it("does not continue a reply again when the recovery callback is delivered again after a reset cut its turn off", async () => {
    const agent = await freshRecoveryAgent("recovery-redelivered");
    const seed = {
      incidentId: "req-redelivered:",
      requestId: "req-redelivered",
      recoveryKind: "continue" as const,
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now(),
      // The first delivery's turn started, then the isolate was reset. The
      // interrupted turn's own recovery stores its partial and schedules the
      // next attempt. The Task also runs this same step again.
      scheduleCount: 1,
      startedDelivery: 1
    };
    await agent.seedIncidentForTest(seed);

    await agent.runChatRecoveryContinueForTestWith({
      incidentId: "req-redelivered:",
      originalRequestId: "req-redelivered",
      delivery: 1
    });

    expect(await agent.getTurnBodies()).toHaveLength(0);
    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
    }>;
    expect(incidents[0]?.status).toBe("scheduled");
  });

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

  it("replays a terminal error to a reconnecting client (hydration)", async () => {
    const agent = await freshRecoveryAgent("terminal-hydration");

    // A turn that errored. The live error broadcast is transient — a client
    // disconnected at that moment (e.g. during a WS reconnect storm) misses it.
    await agent.fireResponseHookForTest({
      requestId: "r-fail",
      status: "error",
      error: "boom"
    });

    // On (re)connect, the client must learn the turn failed instead of seeing
    // only the current messages with no terminal signal (frozen UI). The
    // outcome is persisted durably and surfaced over the resume handshake (the
    // raw on-connect path is dropped by the client), so assert the durable
    // record the handshake replays.
    expect(await agent.getPendingChatTerminalForTest()).toMatchObject({
      requestId: "r-fail"
    });

    // A subsequent completed turn resolves it — no stale error replayed.
    await agent.fireResponseHookForTest({
      requestId: "r-ok",
      status: "completed"
    });
    expect(await agent.getPendingChatTerminalForTest()).toBeNull();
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

  it("broadcasts + hydrates a 'recovering…' status, cleared on terminal (#1620)", async () => {
    const agent = await freshRecoveryAgent(`recovering-${crypto.randomUUID()}`);
    await agent.seedIncidentForTest({
      incidentId: "inc-rec",
      requestId: "root-rec",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "attempting",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    // Scheduling a recovery continuation marks the turn "recovering".
    await agent.updateIncidentForTest("inc-rec", "scheduled");
    const onConnect = (await agent.getIdleConnectMessagesForTest()) as Array<{
      type: string;
      recovering?: boolean;
      id?: string;
    }>;
    const recovering = onConnect.find(
      (m) => m.type === "cf_agent_chat_recovering"
    );
    // A client connecting mid-recovery learns the turn is working, not frozen.
    expect(recovering?.recovering).toBe(true);
    expect(recovering?.id).toBe("root-rec");

    // A terminal outcome clears it so the indicator can't spin forever.
    await agent.updateIncidentForTest("inc-rec", "failed", "boom");
    const afterTerminal =
      (await agent.getIdleConnectMessagesForTest()) as Array<{ type: string }>;
    expect(
      afterTerminal.some((m) => m.type === "cf_agent_chat_recovering")
    ).toBe(false);
  });

  it("flushes a settled tool result to durable storage immediately", async () => {
    const agent = await freshRecoveryAgent("tool-result-durability");

    const { bufferedTextCount, afterToolOutputCount } =
      await agent.probeToolResultDurabilityForTest();

    // Streamed text after the first flush stays buffered in memory (throttled).
    expect(bufferedTextCount).toBe(1);
    // A settled tool result forces an immediate flush, so it (and the buffered
    // text) are durable before the stream completes — surviving an eviction
    // that would otherwise lose the result and re-run the (non-idempotent) tool.
    expect(afterToolOutputCount).toBeGreaterThan(bufferedTextCount);
  });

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

  it("stores a tool call before the tool runs, so a reset mid-run leaves a record of it", async () => {
    const agent = await freshRecoveryAgent("tool-call-durability");

    const { beforeCall, afterCall } =
      await agent.probeToolCallDurabilityForTest();

    // The second reasoning chunk is still in the buffer.
    expect(beforeCall).toBe(1);
    // The call is in storage before `execute()` starts. A tool can run for
    // a long time with no further chunk.
    expect(afterCall).toBeGreaterThan(beforeCall);
  });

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

  it("replays a pre-stream error to a reconnecting client (hydration)", async () => {
    const agent = await freshRecoveryAgent("pre-stream-hydration");

    // A turn that fails before streaming starts (e.g. message reconciliation).
    // The error broadcast is transient — a client disconnected at that moment
    // misses it, so it must be persisted for replay on reconnect.
    await agent.simulatePreStreamChatFailureForTest({
      requestId: "r-prestream",
      userText: "hello",
      error: "pre-stream boom"
    });

    // Persisted durably and surfaced over the resume handshake on reconnect.
    const terminal = await agent.getPendingChatTerminalForTest();
    expect(terminal?.requestId).toBe("r-prestream");
    expect(terminal?.body).toContain("pre-stream boom");
  });

  it("resets the attempt budget when recovery makes forward progress", async () => {
    const agent = await freshRecoveryAgent("recovery-progress-reset");
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 2 });

    const base = {
      requestId: "req-prog",
      recoveryRootRequestId: "req-prog",
      latestUserMessageId: "u1",
      recoveryKind: "continue" as const
    };
    // Space attempts >30s apart so alarm-debounce (#1637) doesn't collapse
    // them; controlled clock keeps it deterministic.
    let t = 1_000_000;
    const at = () => {
      const nowMs = t;
      t += 40_000;
      return { ...base, nowMs };
    };

    // Two debounce-spaced detections with no progress climb toward the cap.
    expect((await agent.beginIncidentForTest(at())).attempt).toBe(1);
    expect((await agent.beginIncidentForTest(at())).attempt).toBe(2);

    // Forward progress (the durable counter advances, as `_persistOrphanedStream`
    // does after materializing a partial) resets the budget — the deploy-churn fix.
    await agent.bumpRecoveryProgressForTest();
    const afterProgress = await agent.beginIncidentForTest(at());
    expect(afterProgress.attempt).toBe(1);
    expect(afterProgress.exhausted).toBe(false);

    // Without further progress it climbs again and still exhausts at the cap.
    expect((await agent.beginIncidentForTest(at())).attempt).toBe(2);
    const exhausted = await agent.beginIncidentForTest(at());
    expect(exhausted.attempt).toBe(3);
    expect(exhausted.exhausted).toBe(true);
  });

  it("credits forwarding a sub-agent's stream as parent forward progress (N9)", async () => {
    const agent = await freshRecoveryAgent("recovery-n9-child-progress");
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 2 });

    const base = {
      requestId: "req-n9",
      recoveryRootRequestId: "req-n9",
      latestUserMessageId: "u1",
      recoveryKind: "continue" as const
    };
    let t = 1_000_000;
    const at = () => {
      const nowMs = t;
      t += 40_000;
      return { ...base, nowMs };
    };

    // A parent whose turn merely awaits a sub-agent climbs toward the cap.
    expect((await agent.beginIncidentForTest(at())).attempt).toBe(1);
    expect((await agent.beginIncidentForTest(at())).attempt).toBe(2);

    // Re-attaching and forwarding the child's stream IS the parent's forward
    // progress (N9) — the durable marker advances through the real
    // `_forwardAgentToolStream` path, so the budget resets just like in-band
    // content does. Without this, the deploy-churn parent exhausts at `attempt
    // 6/6, progress: 1` while the child streams healthily.
    const forwarded = await agent.forwardChildStreamProgressForTest(3);
    expect(forwarded.after).toBe(forwarded.start + 1);
    const afterChildStream = await agent.beginIncidentForTest(at());
    expect(afterChildStream.attempt).toBe(1);
    expect(afterChildStream.exhausted).toBe(false);
  });

  it("does NOT credit a silent/hung sub-agent, so the parent still exhausts (N9)", async () => {
    const agent = await freshRecoveryAgent("recovery-n9-silent-child");
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 2 });

    const base = {
      requestId: "req-n9-silent",
      recoveryRootRequestId: "req-n9-silent",
      latestUserMessageId: "u1",
      recoveryKind: "continue" as const
    };
    let t = 2_000_000;
    const at = () => {
      const nowMs = t;
      t += 40_000;
      return { ...base, nowMs };
    };

    expect((await agent.beginIncidentForTest(at())).attempt).toBe(1);
    expect((await agent.beginIncidentForTest(at())).attempt).toBe(2);

    // A re-attach where the child produces NO output forwards nothing, so the
    // parent banks no progress and the cap still binds — a genuinely hung child
    // must not pin the parent's recovery open forever.
    const forwarded = await agent.forwardChildStreamProgressForTest(0);
    expect(forwarded.after).toBe(forwarded.start);
    const exhausted = await agent.beginIncidentForTest(at());
    expect(exhausted.attempt).toBe(3);
    expect(exhausted.exhausted).toBe(true);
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

  it("detects forward progress even after compaction collapses the transcript (#1628)", async () => {
    const agent = await freshRecoveryAgent("recovery-progress-compaction");
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 2 });

    const base = {
      requestId: "req-compact",
      recoveryRootRequestId: "req-compact",
      latestUserMessageId: "u1",
      recoveryKind: "continue" as const
    };

    // First detection opens the incident.
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: 1_000_000 })).attempt
    ).toBe(1);

    // The turn advances (a partial is materialized) AND compaction then
    // collapses every assistant message out of the live transcript. The old
    // message-count marker would now read FEWER messages than the previous
    // attempt and miss the progress; the durable counter is immune.
    await agent.bumpRecoveryProgressForTest();
    await agent.dropAssistantMessagesForTest();

    const afterProgress = await agent.beginIncidentForTest({
      ...base,
      nowMs: 1_040_000
    });
    expect(afterProgress.attempt).toBe(1);
    expect(afterProgress.exhausted).toBe(false);
  });

  it("a progressing turn survives past the old wall-clock ceiling (rfc-chat-recovery-work-budget)", async () => {
    const agent = await freshRecoveryAgent("recovery-window-survives");
    // Default config: maxRecoveryWork is a generous finite backstop (10000) and
    // this turn produces ~1 work unit, so duration is never a bound here.
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 6 });

    // An incident that opened well past the old 15-minute ceiling.
    await agent.seedIncidentForTest({
      incidentId: "req-old:u1",
      requestId: "req-old",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now() - 30 * 60 * 1000,
      lastAttemptAt: Date.now() - 1000
    });

    // Fresh forward progress: the turn is healthy. It must NOT be sealed —
    // wall-clock age no longer terminalizes a progressing turn.
    await agent.bumpRecoveryProgressForTest();
    const next = await agent.beginIncidentForTest({
      requestId: "req-old-2",
      recoveryRootRequestId: "req-old",
      latestUserMessageId: "u1",
      recoveryKind: "continue"
    });
    expect(next.exhausted).toBe(false);
    expect(next.attempt).toBe(1);

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
      reason?: string;
    }>;
    expect(incidents[0]).toMatchObject({ status: "attempting" });
    expect(incidents[0]?.reason).toBeUndefined();
  });

  it("seals a content-emitting runaway via the work budget", async () => {
    const agent = await freshRecoveryAgent("recovery-work-budget");
    // Tiny work budget so a turn that keeps producing content is sealed by
    // bounded work, not wall-clock.
    await agent.setChatRecoveryConfigForTest({
      maxAttempts: 100,
      maxRecoveryWork: 2
    });

    // Incident opened with a work baseline of 0 (no work produced yet).
    await agent.seedIncidentForTest({
      incidentId: "req-runaway:u1",
      requestId: "req-runaway",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 100,
      status: "scheduled",
      firstSeenAt: Date.now() - 1000,
      lastAttemptAt: Date.now() - 60_000,
      progress: 0,
      workBaseline: 0
    });

    // Three units of new content → work = 3 > budget(2), even though every unit
    // is genuine forward progress.
    await agent.bumpRecoveryProgressForTest();
    await agent.bumpRecoveryProgressForTest();
    await agent.bumpRecoveryProgressForTest();
    const next = await agent.beginIncidentForTest({
      requestId: "req-runaway-2",
      recoveryRootRequestId: "req-runaway",
      latestUserMessageId: "u1",
      recoveryKind: "continue"
    });
    expect(next.exhausted).toBe(true);

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
      reason?: string;
    }>;
    expect(incidents[0]).toMatchObject({
      status: "exhausted",
      reason: "work_budget_exceeded"
    });
  });

  it("seals when the shouldKeepRecovering predicate returns false (recovery_aborted)", async () => {
    const agent = await freshRecoveryAgent("recovery-should-keep-recovering");
    await agent.setShouldKeepRecoveringForTest(false);

    // An open incident below every hard bound — only the caller predicate fires.
    await agent.seedIncidentForTest({
      incidentId: "req-abort:u1",
      requestId: "req-abort",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 10,
      status: "scheduled",
      firstSeenAt: 1_000_000,
      lastAttemptAt: 1_000_000
    });

    const next = await agent.beginIncidentForTest({
      requestId: "req-abort-2",
      recoveryRootRequestId: "req-abort",
      latestUserMessageId: "u1",
      recoveryKind: "continue",
      // Well within the no-progress window, past the alarm debounce.
      nowMs: 1_060_000
    });
    expect(next.exhausted).toBe(true);

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
      reason?: string;
    }>;
    expect(incidents[0]).toMatchObject({
      status: "exhausted",
      reason: "recovery_aborted"
    });
  });

  it("seals an incident after the no-progress window even below the attempt cap (#1637)", async () => {
    const agent = await freshRecoveryAgent("recovery-no-progress");
    // High cap so the no-progress wall clock — not the attempt count — is what binds.
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 100 });

    const base = {
      requestId: "req-np",
      recoveryRootRequestId: "req-np",
      latestUserMessageId: "u1",
      recoveryKind: "continue" as const
    };
    const t0 = 2_000_000;
    // First detection opens the incident; not yet exhausted.
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 })).exhausted
    ).toBe(false);

    // A later alarm past the 5-min no-progress window, with no progress in
    // between, seals it — even though the attempt count is far below the cap.
    const past = await agent.beginIncidentForTest({
      ...base,
      nowMs: t0 + 6 * 60 * 1000
    });
    expect(past.exhausted).toBe(true);
    expect(past.reason).toBe("no_progress_timeout");
  });

  it("honors a custom noProgressTimeoutMs override", async () => {
    const agent = await freshRecoveryAgent("recovery-no-progress-cfg");
    // A tight 1-min no-progress window instead of the 5-min default.
    await agent.setChatRecoveryConfigForTest({
      maxAttempts: 100,
      noProgressTimeoutMs: 60_000
    });

    const base = {
      requestId: "req-np-cfg",
      recoveryRootRequestId: "req-np-cfg",
      latestUserMessageId: "u1",
      recoveryKind: "continue" as const
    };
    const t0 = 4_500_000;
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 })).exhausted
    ).toBe(false);

    // 90s later with no progress — past the custom 1-min window (the 5-min
    // default would NOT have sealed here), so it seals on no-progress.
    const past = await agent.beginIncidentForTest({
      ...base,
      nowMs: t0 + 90_000
    });
    expect(past.exhausted).toBe(true);
    expect(past.reason).toBe("no_progress_timeout");
  });

  it("does NOT seal on no-progress while a CLIENT interaction is pending (HITL turn waiting on the human)", async () => {
    const agent = await freshRecoveryAgent("recovery-hitl-no-progress");
    // Tight 1-min no-progress window: a plain stuck turn would seal at +90s.
    await agent.setChatRecoveryConfigForTest({
      maxAttempts: 2,
      noProgressTimeoutMs: 60_000
    });

    // `client_action` is a client tool (no server execute); its persisted
    // `input-available` part is resolved by the SPA replaying a tool-result
    // after reconnect, so the turn is WAITING ON THE HUMAN, not stuck.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);
    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Use a tool" }]
    } as UIMessage);
    await agent.persistTestMessage({
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-1",
          toolName: "client_action",
          state: "input-available",
          input: { action: "test" }
        }
      ]
    } as unknown as UIMessage);

    const base = {
      requestId: "req-hitl",
      recoveryRootRequestId: "req-hitl",
      latestUserMessageId: "user-1",
      recoveryKind: "continue" as const
    };
    const t0 = 6_000_000;
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 })).exhausted
    ).toBe(false);

    // Far past both the no-progress window AND the attempt cap, but a client
    // interaction is still pending — the turn is budget-free and must NOT seal.
    const later = await agent.beginIncidentForTest({
      ...base,
      nowMs: t0 + 10 * 60 * 1000
    });
    expect(later.exhausted).toBe(false);
    expect(later.reason).toBeUndefined();
  });

  it("does NOT seal a client-tool HITL turn re-detected on a fresh wake before onStart restores client tools (hibernation ordering)", async () => {
    const agent = await freshRecoveryAgent("recovery-hitl-boot-restore");
    // Tight 1-min no-progress window: a turn misread as "stuck" would seal at +90s.
    await agent.setChatRecoveryConfigForTest({
      maxAttempts: 100,
      noProgressTimeoutMs: 60_000
    });

    // The HITL turn persisted its client tool to the durable `think_config`
    // store before the restart, but the IN-MEMORY cache is empty: on a fresh
    // wake the base Agent runs boot recovery (`_handleInternalFiberRecovery` ->
    // `_beginChatRecoveryIncident`) BEFORE onStart's `_restoreClientTools()`.
    // Without the hibernation guard that re-hydrates from the durable store,
    // `hasPendingInteraction()` reads an empty tool set, the parked client-tool
    // `input-available` orphan is misread as "stuck", and the turn is wrongly
    // sealed on no-progress — the exact false "session recovery error" the
    // exemption is meant to prevent.
    await agent.seedDurableClientToolsForTest([{ name: "client_action" }]);
    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Use a tool" }]
    } as UIMessage);
    await agent.persistTestMessage({
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-1",
          toolName: "client_action",
          state: "input-available",
          input: { action: "test" }
        }
      ]
    } as unknown as UIMessage);

    const base = {
      requestId: "req-boot",
      recoveryRootRequestId: "req-boot",
      latestUserMessageId: "user-1",
      recoveryKind: "continue" as const
    };
    const t0 = 7_000_000;

    // Wake 1 (fresh boot, in-memory cache empty): opens the incident.
    await agent.clearInMemoryClientToolsForTest();
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 })).exhausted
    ).toBe(false);

    // Wake 2 (another fresh boot, far past the no-progress window, in-memory
    // cache empty again): the incident is re-detected. The guard must re-hydrate
    // the client tools from the durable store so the turn is still recognized as
    // waiting-on-the-human and is NOT sealed.
    await agent.clearInMemoryClientToolsForTest();
    const later = await agent.beginIncidentForTest({
      ...base,
      nowMs: t0 + 10 * 60 * 1000
    });
    expect(later.exhausted).toBe(false);
    expect(later.reason).toBeUndefined();
  });

  it("STILL seals a dead SERVER-tool orphan on no-progress (the pending-interaction exemption is client-only)", async () => {
    const agent = await freshRecoveryAgent("recovery-server-orphan-seals");
    await agent.setChatRecoveryConfigForTest({
      maxAttempts: 100,
      noProgressTimeoutMs: 60_000
    });

    // `preview_tool` is a SERVER tool — NOT in the client tool set — so its
    // `input-available` orphan is dead (its execute() died with the isolate).
    // It must not get the HITL exemption; it seals normally on no-progress.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);
    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Render a preview" }]
    } as UIMessage);
    // The reply was cut off mid-execute(), so it is stored with that call
    // settled.
    await agent.persistCutOffReplyForTest({
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-preview_tool",
          toolCallId: "tc-server-1",
          toolName: "preview_tool",
          state: "input-available",
          input: { url: "https://example.com" }
        }
      ]
    } as unknown as UIMessage);

    const base = {
      requestId: "req-srv",
      recoveryRootRequestId: "req-srv",
      latestUserMessageId: "user-1",
      recoveryKind: "continue" as const
    };
    const t0 = 7_000_000;
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 })).exhausted
    ).toBe(false);

    const past = await agent.beginIncidentForTest({
      ...base,
      nowMs: t0 + 90_000
    });
    expect(past.exhausted).toBe(true);
    expect(past.reason).toBe("no_progress_timeout");
  });

  it("collapses a rollout's reconnect storm into one attempt via debounce (#1637)", async () => {
    const agent = await freshRecoveryAgent("recovery-debounce");
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 2 });

    const base = {
      requestId: "req-db",
      recoveryRootRequestId: "req-db",
      latestUserMessageId: "u1",
      recoveryKind: "continue" as const
    };
    const t0 = 3_000_000;

    // First alarm opens the incident (attempt 1).
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 })).attempt
    ).toBe(1);

    // A burst of alarms within the debounce window (one rollout's reconnects)
    // must NOT advance the attempt count.
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 + 5_000 })).attempt
    ).toBe(1);
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 + 12_000 }))
        .attempt
    ).toBe(1);
    expect(
      (await agent.beginIncidentForTest({ ...base, nowMs: t0 + 20_000 }))
        .attempt
    ).toBe(1);

    // An alarm beyond the debounce window is a genuinely separate attempt.
    const later = await agent.beginIncidentForTest({
      ...base,
      nowMs: t0 + 60_000
    });
    expect(later.attempt).toBe(2);
    expect(later.exhausted).toBe(false);
  });

  it("advances progress on durable flush but not on an orphan re-persist (reconnect-immune, #1637)", async () => {
    const agent = await freshRecoveryAgent("recovery-progress-immunity");

    const { start, afterFlush, afterPersist } =
      await agent.probeProgressReconnectImmunityForTest();

    // Streaming new content durably flushed → progress advanced.
    expect(afterFlush).toBeGreaterThan(start);
    // Re-persisting that same content (a recovery/reconnect would) must NOT be
    // miscounted as new progress — otherwise a reconnecting client could reset
    // the no-progress window of a stuck turn forever.
    expect(afterPersist).toBe(afterFlush);
  });

  it("shares one attempt budget when an incident flips between retry and continue", async () => {
    const agent = await freshRecoveryAgent("recovery-kind-flip");

    const first = await agent.beginIncidentForTest({
      requestId: "req-flip",
      recoveryRootRequestId: "req-flip",
      latestUserMessageId: "user-flip",
      recoveryKind: "retry",
      nowMs: 1_000_000
    });
    const second = await agent.beginIncidentForTest({
      requestId: "req-flip-2",
      recoveryRootRequestId: "req-flip",
      latestUserMessageId: "user-flip",
      recoveryKind: "continue",
      // >30s after the first so alarm-debounce doesn't collapse the attempt.
      nowMs: 1_040_000
    });

    // Same identity despite the kind change, so the attempt budget accrues.
    expect(first.incidentId).toBe("req-flip:user-flip");
    expect(second.incidentId).toBe("req-flip:user-flip");
    expect(first.attempt).toBe(1);
    expect(second.attempt).toBe(2);

    const incidents = await agent.getChatRecoveryIncidentsForTest();
    expect(incidents).toHaveLength(1);
  });

  it("deletes the incident record once recovery completes", async () => {
    const agent = await freshRecoveryAgent("recovery-completed-cleanup");

    const incident = await agent.beginIncidentForTest({
      requestId: "req-done",
      recoveryRootRequestId: "req-done",
      latestUserMessageId: "user-done",
      recoveryKind: "continue"
    });
    expect(await agent.getChatRecoveryIncidentsForTest()).toHaveLength(1);

    await agent.updateIncidentForTest(incident.incidentId, "completed");

    expect(await agent.getChatRecoveryIncidentsForTest()).toHaveLength(0);
  });

  it("sweeps incidents that have been inactive past the TTL", async () => {
    const agent = await freshRecoveryAgent("recovery-stale-sweep");

    const staleAt = Date.now() - 2 * 60 * 60 * 1000;
    await agent.seedIncidentForTest({
      incidentId: "stale:user",
      requestId: "stale",
      recoveryKind: "continue",
      attempt: 3,
      maxAttempts: 6,
      status: "failed",
      firstSeenAt: staleAt,
      lastAttemptAt: staleAt
    });
    expect(await agent.getChatRecoveryIncidentsForTest()).toHaveLength(1);

    // Opening any new incident triggers the stale sweep.
    await agent.beginIncidentForTest({
      requestId: "req-fresh",
      recoveryRootRequestId: "req-fresh",
      latestUserMessageId: "user-fresh",
      recoveryKind: "continue"
    });

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      incidentId: string;
    }>;
    expect(incidents).toHaveLength(1);
    expect(incidents[0].incidentId).toBe("req-fresh:user-fresh");
  });

  it("marks the incident failed when onChatRecovery throws", async () => {
    const agent = await freshRecoveryAgent("recovery-hook-throws");

    await agent.setRecoveryShouldThrowForTest(true);

    const failed: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:recovery:failed") {
        failed.push(event.payload.incidentId);
      }
    });

    try {
      await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-throw");
      await agent.triggerFiberRecovery();
    } finally {
      unsubscribe();
    }

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
      reason?: string;
    }>;
    expect(incidents).toHaveLength(1);
    expect(incidents[0].status).toBe("failed");
    expect(incidents[0].reason).toContain("onChatRecovery boom");
    expect(failed.length).toBeGreaterThanOrEqual(1);
  });

  it("still delivers terminal UX when onExhausted throws", async () => {
    const agent = await freshRecoveryAgent("recovery-exhausted-throws");

    await agent.enableThrowingOnExhaustedForTest(1, "gave up");
    await agent.setRecoveryOverride({ continue: false });

    const fiberFailures: string[] = [];
    const unsubscribe = subscribe("fiber", (event) => {
      if (event.type === "fiber:recovery:failed") {
        fiberFailures.push(event.payload.fiberId);
      }
    });

    try {
      await agent.insertInterruptedFiber(
        "__cf_internal_chat_turn:req-ex-throw"
      );
      await agent.triggerFiberRecovery();
      // Past the alarm-debounce window → a genuinely separate attempt (#1637).
      await agent.ageIncidentForTest("req-ex-throw:", 40_000);
      await agent.insertInterruptedFiber(
        "__cf_internal_chat_turn:req-ex-throw"
      );
      await agent.triggerFiberRecovery();
    } finally {
      unsubscribe();
    }

    // The throwing hook ran, but it did not propagate out of recovery (which
    // would have surfaced as a fiber recovery failure and skipped terminal UX).
    expect(await agent.getOnExhaustedCallsForTest()).toBe(1);
    expect(fiberFailures).toHaveLength(0);

    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
    }>;
    expect(incidents).toHaveLength(1);
    expect(incidents[0].status).toBe("exhausted");
  });

  it("stashed data round-trips through fiber recovery", async () => {
    const agent = await freshRecoveryAgent("stash-roundtrip");

    await agent.setRecoveryOverride({ continue: false });

    const stashedData = { responseId: "resp-xyz", model: "gpt-4" };

    await agent.insertInterruptedStream("stream-stash", "req-stash", [
      {
        body: JSON.stringify({ type: "start", messageId: "a-stash" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({
          type: "text-delta",
          delta: "Partial with stash"
        }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-stash",
      stashedData
    );

    await agent.triggerFiberRecovery();

    const contexts = (await agent.getRecoveryContexts()) as Array<{
      recoveryData: unknown;
      partialText: string;
      streamId: string;
    }>;
    expect(contexts.length).toBeGreaterThanOrEqual(1);

    const ctx = contexts[contexts.length - 1];
    expect(ctx.recoveryData).toEqual(stashedData);
    expect(ctx.partialText).toBe("Partial with stash");
  });

  it("recovers a pre-stream interrupted chat fiber from its early snapshot", async () => {
    const agent = await freshRecoveryAgent("pre-stream-recovery");

    await agent.persistTestMessage({
      id: "u-pre-stream",
      role: "user",
      parts: [{ type: "text", text: "Recover this unanswered message" }]
    });

    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-pre-stream",
      {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "req-pre-stream",
          continuation: false,
          latestMessageId: "u-pre-stream",
          latestMessageRole: "user",
          latestUserMessageId: "u-pre-stream",
          startedAt: Date.now()
        },
        user: { providerRequestId: "provider-pre-stream" }
      }
    );

    await agent.triggerFiberRecovery();

    const contexts = (await agent.getRecoveryContexts()) as Array<{
      recoveryData: unknown;
      partialText: string;
      streamId: string;
    }>;
    const ctx = contexts[contexts.length - 1];

    expect(ctx.streamId).toBe("");
    expect(ctx.partialText).toBe("");
    expect(ctx.recoveryData).toEqual({
      providerRequestId: "provider-pre-stream"
    });
  });

  it("retries a pre-stream interrupted user turn by default without duplicating the user message", async () => {
    const agent = await freshRecoveryAgent(
      `pre-stream-retry-${crypto.randomUUID()}`
    );

    await agent.persistTestMessage({
      id: "u-retry",
      role: "user",
      parts: [{ type: "text", text: "Retry this unanswered message" }]
    });

    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-retry", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-retry",
        continuation: false,
        latestMessageId: "u-retry",
        latestMessageRole: "user",
        latestUserMessageId: "u-retry",
        startedAt: Date.now(),
        lastBody: { mode: "snapshot" }
      },
      user: null
    });

    // Recovery schedules one retry. Its attempt may run before the work left
    // can be counted, so what is checked is the one retry turn it ran.
    await agent.triggerFiberRecovery();
    await agent.runScheduledRecoveryRetryForTest();

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(messages[0].id).toBe("u-retry");
    expect(
      messages[1].parts
        .filter((part): part is { type: "text"; text: string } => {
          return part.type === "text" && "text" in part;
        })
        .map((part) => part.text)
        .join("")
    ).toBe("Continued response.");
    expect(await agent.getTurnBodies()).toEqual([{ mode: "snapshot" }]);
  });

  it("retries a pre-stream interrupted regeneration as a new branch (#2028)", async () => {
    const agent = await freshRecoveryAgent(
      `pre-stream-regenerate-${crypto.randomUUID()}`
    );

    await agent.persistTestMessage({
      id: "u-regenerate",
      role: "user",
      parts: [{ type: "text", text: "Answer this again" }]
    });
    await agent.persistTestMessage({
      id: "a-previous",
      role: "assistant",
      parts: [{ type: "text", text: "Previous answer." }]
    });

    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-regenerate",
      {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "req-regenerate",
          continuation: false,
          latestMessageId: "a-previous",
          latestMessageRole: "assistant",
          latestUserMessageId: "u-regenerate",
          startedAt: Date.now(),
          branchParentId: "u-regenerate"
        },
        user: null
      }
    );

    // Recovery schedules one retry, not a continue. The retry's attempt may
    // run before the work left can be counted, so what is checked is the one
    // retry turn it ran (one model call, on a new branch).
    const scheduled = await agent.triggerFiberRecovery();
    expect(scheduled.scheduledContinueCount).toBe(0);
    await agent.runScheduledRecoveryRetryForTest();

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.id)).toEqual([
      "u-regenerate",
      expect.not.stringMatching(/^a-previous$/)
    ]);
    const branches = (await agent.getBranchesForTest(
      "u-regenerate"
    )) as UIMessage[];
    expect(branches).toHaveLength(2);
    expect(branches.find((m) => m.id === "a-previous")?.parts).toEqual([
      { type: "text", text: "Previous answer." }
    ]);
    const prompts = await agent.getModelPromptsForTest();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].slice(1)).toEqual(["user: Answer this again"]);
  });

  it("continues a regeneration interrupted after partial output on its new branch (#2028)", async () => {
    const agent = await freshRecoveryAgent(
      `partial-regenerate-${crypto.randomUUID()}`
    );

    await agent.persistTestMessage({
      id: "u-regenerate",
      role: "user",
      parts: [{ type: "text", text: "Answer this again" }]
    });
    await agent.persistTestMessage({
      id: "a-previous",
      role: "assistant",
      parts: [{ type: "text", text: "Previous answer." }]
    });
    await agent.insertInterruptedStream(
      "stream-partial-regenerate",
      "req-partial-regenerate",
      [
        {
          body: JSON.stringify({ type: "start", messageId: "a-regenerated" }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({ type: "text-delta", delta: "New partial" }),
          index: 2
        }
      ],
      "streaming",
      { parentMessageId: "u-regenerate", restore: true }
    );
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-partial-regenerate",
      {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "req-partial-regenerate",
          continuation: false,
          latestMessageId: "a-previous",
          latestMessageRole: "assistant",
          latestUserMessageId: "u-regenerate",
          startedAt: Date.now(),
          branchParentId: "u-regenerate"
        },
        user: null
      }
    );

    const scheduled = await agent.triggerFiberRecoveryHeldForTest();
    expect(scheduled.scheduledContinueCount).toBe(1);
    expect(scheduled.scheduledRetryCount).toBe(0);
    await agent.runScheduledRecoveryContinueForTest();

    const branches = (await agent.getBranchesForTest(
      "u-regenerate"
    )) as UIMessage[];
    expect(branches.map((m) => m.id).sort()).toEqual(
      ["a-previous", "a-regenerated"].sort()
    );
    expect(branches.find((m) => m.id === "a-previous")?.parts).toEqual([
      { type: "text", text: "Previous answer." }
    ]);
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.id)).toEqual([
      "u-regenerate",
      "a-regenerated"
    ]);
    const prompts = await agent.getModelPromptsForTest();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].slice(1, 3)).toEqual([
      "user: Answer this again",
      "assistant: New partial"
    ]);
    expect(prompts[0].join("\n")).not.toContain("Previous answer.");
  });

  it("keeps a recovered partial with no recorded parent on the latest leaf", async () => {
    const agent = await freshRecoveryAgent(
      `partial-no-parent-${crypto.randomUUID()}`
    );

    await agent.persistTestMessage({
      id: "u-no-parent",
      role: "user",
      parts: [{ type: "text", text: "Answer this" }]
    });
    await agent.insertInterruptedStream(
      "stream-no-parent",
      "req-no-parent",
      [
        {
          body: JSON.stringify({ type: "start", messageId: "a-no-parent" }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({ type: "text-delta", delta: "Partial" }),
          index: 2
        }
      ],
      "streaming",
      { restore: true }
    );
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-no-parent",
      {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "req-no-parent",
          continuation: false,
          latestMessageId: "u-no-parent",
          latestMessageRole: "user",
          latestUserMessageId: "u-no-parent",
          startedAt: Date.now()
        },
        user: null
      }
    );

    const scheduled = await agent.triggerFiberRecovery();
    expect(scheduled.scheduledContinueCount).toBe(1);
    await agent.runScheduledRecoveryContinueForTest();

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.id)).toEqual([
      "u-no-parent",
      "a-no-parent"
    ]);
  });

  it("retries an interrupted opened stream with no assistant content", async () => {
    const agent = await freshRecoveryAgent(
      `empty-opened-stream-retry-${crypto.randomUUID()}`
    );

    await agent.persistTestMessage({
      id: "u-empty-opened-stream",
      role: "user",
      parts: [{ type: "text", text: "Retry after the empty opened stream" }]
    });
    await agent.insertInterruptedStream(
      "stream-empty-opened",
      "req-empty-opened",
      []
    );
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-empty-opened",
      {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "req-empty-opened",
          continuation: false,
          latestMessageId: "u-empty-opened-stream",
          latestMessageRole: "user",
          latestUserMessageId: "u-empty-opened-stream",
          startedAt: Date.now()
        },
        user: null
      }
    );

    // The retry's attempt may run before the work left can be counted, so
    // what is checked is the one retry turn it ran.
    await agent.triggerFiberRecovery();
    await agent.runScheduledRecoveryRetryForTest();

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(messages[0].id).toBe("u-empty-opened-stream");
    expect(await agent.getTurnCallCount()).toBe(1);
  });

  it("continues a cut-off turn whose stream a reconnecting tab closed before recovery ran", async () => {
    const agent = await freshRecoveryAgent(
      `tab-before-recovery-${crypto.randomUUID()}`
    );
    await agent.persistTestMessage({
      id: "u-tab",
      role: "user",
      parts: [{ type: "text", text: "Count to 40" }]
    });
    await agent.insertInterruptedStream(
      "stream-tab",
      "req-tab",
      [
        {
          body: JSON.stringify({ type: "start", messageId: "a-tab" }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start", id: "t" }), index: 1 },
        {
          body: JSON.stringify({ type: "text-delta", id: "t", delta: "1 2 3" }),
          index: 2
        }
      ],
      "streaming",
      { restore: true }
    );
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-tab", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-tab",
        continuation: false,
        latestMessageId: "u-tab",
        latestMessageRole: "user",
        latestUserMessageId: "u-tab",
        startedAt: Date.now()
      },
      user: null
    });

    // The tab reconnects first. Its resume is acknowledged, which closes the
    // stream nobody is producing and stores the partial.
    expect(await agent.acknowledgeResumeForTest("req-tab")).toBe(true);

    // Then the interrupted turn's recovery runs. The stream is closed, but
    // the model never finished it: the turn is continued.
    const scheduled = await agent.triggerFiberRecovery();
    expect(scheduled.scheduledContinueCount).toBe(1);
    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
      reason?: string;
    }>;
    expect(incidents[0]).toMatchObject({ status: "scheduled" });
  });

  it("continues a partial stream with request context from the recovered snapshot", async () => {
    const agent = await freshRecoveryAgent(
      `partial-continue-context-${crypto.randomUUID()}`
    );

    await agent.persistTestMessage({
      id: "u-continue",
      role: "user",
      parts: [{ type: "text", text: "Continue this partial answer" }]
    });
    await agent.persistTestMessage({
      id: "a-continue",
      role: "assistant",
      parts: [{ type: "text", text: "Partial answer" }]
    });

    await agent.insertInterruptedStream("stream-continue", "req-continue", [
      {
        body: JSON.stringify({ type: "start", messageId: "a-continue" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "Partial answer" }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-continue", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-continue",
        continuation: false,
        latestMessageId: "a-continue",
        latestMessageRole: "assistant",
        latestUserMessageId: "u-continue",
        startedAt: Date.now(),
        lastBody: { mode: "snapshot" },
        lastClientTools: [{ name: "snapshotTool", description: "Snapshot" }]
      },
      user: null
    });

    const scheduled = await agent.triggerFiberRecovery();
    expect(scheduled.scheduledContinueCount).toBe(1);

    await agent.setRequestContextForTest({ mode: "stale" }, [
      { name: "staleTool", description: "Stale" }
    ]);
    await agent.runScheduledRecoveryContinueForTest();

    expect(await agent.getTurnBodies()).toEqual([{ mode: "snapshot" }]);
    expect((await agent.getTurnClientToolNames())[0]).toContain("snapshotTool");
    expect((await agent.getTurnClientToolNames())[0]).not.toContain(
      "staleTool"
    );
  });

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

  it("repairs an input-streaming orphan on recovery and regenerates (#1781)", async () => {
    const agent = await freshRecoveryAgent(
      `mid-tool-input-${crypto.randomUUID()}`
    );

    await agent.persistTestMessage({
      id: "u-mid",
      role: "user",
      parts: [{ type: "text", text: "Write that file" }]
    });
    // The durable state at interruption: the assistant message ends ON a tool
    // call still in `input-streaming` — the model began emitting a tool-use
    // block but never finished streaming its input (no `tool-input-available`),
    // so the call was never finalized or executed.
    await agent.persistTestMessage({
      id: "a-mid",
      role: "assistant",
      parts: [
        { type: "text", text: "Let me write that file" },
        {
          type: "tool-writeFile",
          toolCallId: "tc-mid",
          state: "input-streaming",
          input: undefined
        } as unknown as UIMessage["parts"][number]
      ]
    });

    await agent.insertInterruptedStream("stream-mid", "req-mid", [
      {
        body: JSON.stringify({ type: "start", messageId: "a-mid" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({
          type: "text-delta",
          delta: "Let me write that file"
        }),
        index: 2
      },
      {
        body: JSON.stringify({
          type: "tool-input-start",
          toolCallId: "tc-mid",
          toolName: "writeFile"
        }),
        index: 3
      },
      {
        body: JSON.stringify({
          type: "tool-input-delta",
          toolCallId: "tc-mid",
          inputTextDelta: '{"path":"ou'
        }),
        index: 4
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-mid", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-mid",
        continuation: false,
        latestMessageId: "a-mid",
        latestMessageRole: "assistant",
        latestUserMessageId: "u-mid",
        startedAt: Date.now()
      },
      user: null
    });

    const scheduled = await agent.triggerFiberRecovery();
    expect(scheduled.scheduledContinueCount).toBe(1);
    await agent.runScheduledRecoveryContinueForTest();

    // Progress was made: the continuation re-ran inference and produced new
    // tokens (NOT zero-progress → stable-timeout, the #1781 symptom).
    expect(await agent.getTurnCallCount()).toBe(1);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    // The regenerated step produced new tokens (Think appends a fresh assistant
    // message for the new step rather than merging, but either way the turn
    // advanced — not the #1781 zero-progress stall).
    const allAssistantText = messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.parts)
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    expect(allAssistantText).toContain("Continued response.");

    // The non-finalized tool call is no longer dangling in `input-streaming`:
    // it has a settled (errored) result so the next provider call cannot 400.
    const toolPart = messages
      .flatMap((m) => m.parts)
      .find((p) => {
        const part = p as { type?: unknown; toolCallId?: unknown };
        return (
          typeof part.type === "string" &&
          part.type.startsWith("tool-") &&
          part.toolCallId === "tc-mid"
        );
      }) as { state?: string } | undefined;
    expect(toolPart).toBeDefined();
    expect(toolPart?.state).not.toBe("input-streaming");

    // The turn settled — the incident did not dead-end on a stable-timeout.
    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
    }>;
    expect(incidents.every((i) => i.status !== "exhausted")).toBe(true);

    expect(await agent.getActiveFibers()).toHaveLength(0);
  });

  it("{ continue: false } persists but does not schedule continuation", async () => {
    const agent = await freshRecoveryAgent("no-continue");

    await agent.setRecoveryOverride({ continue: false });

    await agent.insertInterruptedStream("stream-nc", "req-nc", [
      {
        body: JSON.stringify({ type: "start", messageId: "a-nc" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "Partial" }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-nc");

    await agent.triggerFiberRecovery();

    expect(await agent.getTurnCallCount()).toBe(0);
  });

  it("{ continue: false } surfaces a terminal error on reconnect", async () => {
    const agent = await freshRecoveryAgent("no-continue-terminal");

    await agent.setRecoveryOverride({ continue: false });

    await agent.insertInterruptedStream("stream-nct", "req-nct", [
      {
        body: JSON.stringify({ type: "start", messageId: "a-nct" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "Partial" }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-nct");

    await agent.triggerFiberRecovery();

    // Declining automatic continuation abandons the turn with no superseding
    // turn, so a reconnecting client must see a terminal error rather than a
    // frozen, half-streamed turn (unlike a benign `conversation_changed` skip).
    const terminal = await agent.getPendingChatTerminalForTest();
    expect(terminal).toBeTruthy();
    expect(terminal?.body).toContain("automatic continuation was declined");
  });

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

  it.each(["root-1", "stable-submission"])(
    "schedules chained continuations with stable submission identity %s",
    async (submissionId) => {
      const agent = await freshRecoveryAgent(
        `chain-ownership-${crypto.randomUUID()}`
      );

      // Released snapshots may still identify the submission by its request.
      await agent.seedRunningSubmissionForTest("root-1", submissionId);
      await agent.persistTestMessage({
        id: "u-1",
        role: "user",
        parts: [{ type: "text", text: "do it" }]
      });
      await agent.persistTestMessage({
        id: "a-1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }]
      });

      // A continuation turn (requestId "cont-2", DIFFERENT from the root) is
      // interrupted mid-stream. Its snapshot carries the recovery root.
      await agent.insertInterruptedStream("stream-2", "cont-2", [
        { body: JSON.stringify({ type: "start", messageId: "a-1" }), index: 0 },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({ type: "text-delta", delta: "Partial" }),
          index: 2
        }
      ]);
      await agent.insertInterruptedFiber("__cf_internal_chat_turn:cont-2", {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "cont-2",
          recoveryRootRequestId: "root-1",
          continuation: true,
          latestMessageId: "a-1",
          latestMessageRole: "assistant",
          latestUserMessageId: "u-1",
          startedAt: Date.now()
        },
        user: null
      });

      await agent.triggerFiberRecovery();

      // The scheduled continuation must still own the submission via the stable
      // root id — otherwise the continuation that completes the turn can never
      // mark the submission done (the bug under deploy churn).
      const payload = await agent.getScheduledChatRecoveryPayloadForTest(
        "_chatRecoveryContinue"
      );
      expect(payload?.recoveredRequestId).toBe(submissionId);
    }
  );

  it("marks the root submission errored when a chained continuation is abandoned (recovery disabled)", async () => {
    const agent = await freshRecoveryAgent(
      `chain-disabled-${crypto.randomUUID()}`
    );
    // Disabling recovery routes the interrupted continuation through
    // `_markRecoveredSubmissionInterrupted`, which must key off the recovery
    // ROOT (root-1) — the submission row still carries root-1, so passing the
    // per-continuation id (cont-2) would miss it and leave it stuck `running`.
    await agent.setRecoveryOverride({ continue: false });
    await agent.seedRunningSubmissionForTest("root-1");
    await agent.persistTestMessage({
      id: "u-1",
      role: "user",
      parts: [{ type: "text", text: "do it" }]
    });
    await agent.persistTestMessage({
      id: "a-1",
      role: "assistant",
      parts: [{ type: "text", text: "Partial" }]
    });

    await agent.insertInterruptedStream("stream-2", "cont-2", [
      { body: JSON.stringify({ type: "start", messageId: "a-1" }), index: 0 },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "Partial" }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:cont-2", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "cont-2",
        recoveryRootRequestId: "root-1",
        continuation: true,
        latestMessageId: "a-1",
        latestMessageRole: "assistant",
        latestUserMessageId: "u-1",
        startedAt: Date.now()
      },
      user: null
    });

    await agent.triggerFiberRecovery();

    expect(await agent.getSubmissionStatusForTest("root-1")).toBe("error");
  });

  it("a superseded continuation (leaf moved to another assistant message) skips benignly without erroring the submission", async () => {
    const agent = await freshRecoveryAgent(`superseded-${crypto.randomUUID()}`);
    await agent.seedRunningSubmissionForTest("root-A");
    // Leaf is a NEWER assistant message — recovery's own forward progress.
    await agent.persistTestMessage({
      id: "a-new",
      role: "assistant",
      parts: [{ type: "text", text: "progressed" }]
    });
    await agent.seedIncidentForTest({
      incidentId: "inc-A",
      requestId: "root-A",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    await agent.runChatRecoveryContinueForTestWith({
      recoveredRequestId: "root-A",
      targetAssistantId: "a-old-superseded",
      incidentId: "inc-A",
      originalRequestId: "root-A"
    });

    // Must NOT clobber the submission to error — the active continuation will
    // complete it.
    expect(await agent.getSubmissionStatusForTest("root-A")).toBe("running");
  });

  it("a genuinely superseding user turn marks the submission skipped, not errored", async () => {
    const agent = await freshRecoveryAgent(`newuser-${crypto.randomUUID()}`);
    await agent.seedRunningSubmissionForTest("root-B");
    // Leaf is a USER message — a genuinely newer turn.
    await agent.persistTestMessage({
      id: "u-new",
      role: "user",
      parts: [{ type: "text", text: "new question" }]
    });
    await agent.seedIncidentForTest({
      incidentId: "inc-B",
      requestId: "root-B",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    await agent.runChatRecoveryContinueForTestWith({
      recoveredRequestId: "root-B",
      targetAssistantId: "a-old",
      incidentId: "inc-B",
      originalRequestId: "root-B"
    });

    expect(await agent.getSubmissionStatusForTest("root-B")).toBe("skipped");
  });

  it("reschedules a continuation that times out waiting for stable state, within the attempt budget", async () => {
    const agent = await freshRecoveryAgent(
      `stable-retry-${crypto.randomUUID()}`
    );
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-C");
    await agent.seedIncidentForTest({
      incidentId: "inc-C",
      requestId: "root-C",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    const continueData = {
      recoveredRequestId: "root-C",
      targetAssistantId: "a-x",
      incidentId: "inc-C",
      originalRequestId: "root-C"
    };
    // Simulate the currently-executing one-shot schedule row (which `alarm()`
    // deletes only after the callback returns). A buggy idempotent reschedule
    // would dedup onto this and then vanish with it, stalling recovery.
    await agent.preScheduleRecoveryContinueForTest(continueData);

    await agent.runChatRecoveryContinueForTestWith(continueData);

    // The reschedule must create a NEW row (2 total), not dedup onto the
    // executing one — otherwise the retry silently never fires.
    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryContinue")
    ).toBe(2);
    expect(await agent.getSubmissionStatusForTest("root-C")).toBe("running");
    const incident = await agent.getIncidentAttemptForTest("inc-C");
    expect(incident?.attempt).toBe(2);
    expect(incident?.status).toBe("scheduled");
  });

  it("PARKS a continuation (no reschedule, no budget spent) while a CLIENT interaction is pending", async () => {
    const agent = await freshRecoveryAgent(
      `stable-park-${crypto.randomUUID()}`
    );
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-P");
    await agent.seedIncidentForTest({
      incidentId: "inc-P",
      requestId: "root-P",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    // The turn is parked on a CLIENT-tool `input-available` orphan: the SPA will
    // replay the tool-result after reconnect, so `waitUntilStable` timing out is
    // expected (the human hasn't answered), NOT churn.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);
    await agent.persistTestMessage({
      id: "user-P",
      role: "user",
      parts: [{ type: "text", text: "Use a tool" }]
    } as UIMessage);
    await agent.persistTestMessage({
      id: "assistant-P",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-P",
          toolName: "client_action",
          state: "input-available",
          input: { action: "test" }
        }
      ]
    } as unknown as UIMessage);

    const continueData = {
      recoveredRequestId: "root-P",
      targetAssistantId: "assistant-P",
      incidentId: "inc-P",
      originalRequestId: "root-P"
    };
    await agent.preScheduleRecoveryContinueForTest(continueData);
    await agent.runChatRecoveryContinueForTestWith(continueData);

    // No NEW reschedule row (only the pre-scheduled executing row remains) and
    // the attempt count did NOT advance — the stable-timeout budget was not
    // spent. The incident is parked `skipped`.
    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryContinue")
    ).toBe(1);
    const parked = await agent.getIncidentAttemptForTest("inc-P");
    expect(parked?.attempt).toBe(1);
    expect(parked?.status).toBe("skipped");
    expect(parked?.reason).toBe("awaiting_client_interaction");
    // The submission row is COMPLETED at park (its sole completion driver, the
    // recovery loop, is stopping). The leaf holds a fully-materialized client
    // tool call — the same terminal state a non-interrupted submission reaches
    // when its step emits a client tool. The human's replay then resumes the
    // conversation as a normal auto-continuation.
    expect(await agent.getSubmissionStatusForTest("root-P")).toBe("completed");

    // Regression guard: a restart while still awaiting the human must NOT
    // resurrect this as an error. Were the row left `running`, the next boot's
    // `_recoverSubmissionsOnStart` (no scheduled continuation, no recoverable
    // turn after park) would sweep it to `error` — the false "session recovery
    // error" this fix prevents. Completing at park makes it terminal, so the
    // sweep (which only touches `running` rows) leaves it untouched.
    await agent.recoverSubmissionsOnStartForTest();
    expect(await agent.getSubmissionStatusForTest("root-P")).toBe("completed");
  });

  it("PARKS a pre-stream retry (no reschedule, no budget spent) while a CLIENT interaction is pending", async () => {
    const agent = await freshRecoveryAgent(
      `stable-retry-park-${crypto.randomUUID()}`
    );
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-RP");
    await agent.seedIncidentForTest({
      incidentId: "inc-RP",
      requestId: "root-RP",
      recoveryKind: "retry",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    // Same HITL park condition as the continue-path test, exercised through the
    // RETRY loop: a CLIENT-tool `input-available` orphan the SPA will replay
    // after reconnect, so `waitUntilStable` timing out is the human being slow,
    // not churn. Guards the retry path's call to the shared park helper.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);
    await agent.persistTestMessage({
      id: "user-RP",
      role: "user",
      parts: [{ type: "text", text: "Use a tool" }]
    } as UIMessage);
    await agent.persistTestMessage({
      id: "assistant-RP",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-RP",
          toolName: "client_action",
          state: "input-available",
          input: { action: "test" }
        }
      ]
    } as unknown as UIMessage);

    const retryData = {
      recoveredRequestId: "root-RP",
      targetUserId: "user-RP",
      incidentId: "inc-RP",
      originalRequestId: "root-RP"
    };
    await agent.preScheduleRecoveryRetryForTest(retryData);
    await agent.runChatRecoveryRetryForTestWith(retryData);

    // No NEW reschedule row (only the pre-scheduled executing row remains) and
    // the attempt count did NOT advance — the stable-timeout budget was not
    // spent. The incident is parked `skipped`.
    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryRetry")
    ).toBe(1);
    const parked = await agent.getIncidentAttemptForTest("inc-RP");
    expect(parked?.attempt).toBe(1);
    expect(parked?.status).toBe("skipped");
    expect(parked?.reason).toBe("awaiting_client_interaction");
    // The submission row is COMPLETED at park, and a follow-up restart sweep
    // must not resurrect it as `error`.
    expect(await agent.getSubmissionStatusForTest("root-RP")).toBe("completed");
    await agent.recoverSubmissionsOnStartForTest();
    expect(await agent.getSubmissionStatusForTest("root-RP")).toBe("completed");
  });

  it("reschedules a pre-stream retry that times out waiting for stable state, within the attempt budget", async () => {
    const agent = await freshRecoveryAgent(
      `stable-retry-pre-${crypto.randomUUID()}`
    );
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-R");
    await agent.seedIncidentForTest({
      incidentId: "inc-R",
      requestId: "root-R",
      recoveryKind: "retry",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    const retryData = {
      recoveredRequestId: "root-R",
      targetUserId: "u-x",
      incidentId: "inc-R",
      originalRequestId: "root-R"
    };
    // Simulate the executing one-shot row so a buggy idempotent reschedule
    // would dedup onto it and vanish (the `_chatRecoveryRetry` twin of the
    // continue-path test — guards the now-shared reschedule helper).
    await agent.preScheduleRecoveryRetryForTest(retryData);

    await agent.runChatRecoveryRetryForTestWith(retryData);

    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryRetry")
    ).toBe(2);
    expect(await agent.getSubmissionStatusForTest("root-R")).toBe("running");
    const incident = await agent.getIncidentAttemptForTest("inc-R");
    expect(incident?.attempt).toBe(2);
    expect(incident?.status).toBe("scheduled");
  });

  it("exhausts via onExhausted once the stable-state continue budget is spent", async () => {
    const agent = await freshRecoveryAgent(
      `stable-exhaust-${crypto.randomUUID()}`
    );
    await agent.enableExhaustedCaptureForTest(6, "the assistant gave up");
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-D");
    await agent.seedIncidentForTest({
      incidentId: "inc-D",
      requestId: "root-D",
      recoveryKind: "continue",
      attempt: 6,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    await agent.runChatRecoveryContinueForTestWith({
      recoveredRequestId: "root-D",
      targetAssistantId: "a-x",
      incidentId: "inc-D",
      originalRequestId: "root-D"
    });

    // No re-arm: the budget is spent.
    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryContinue")
    ).toBe(0);
    // The submission is sealed (interrupted → error), not left running.
    expect(await agent.getSubmissionStatusForTest("root-D")).toBe("error");
    // The incident is sealed `exhausted` (not the old silent `failed`), with a
    // reason that pins the give-up to repeated stable-state timeouts.
    const incident = await agent.getIncidentAttemptForTest("inc-D");
    expect(incident?.status).toBe("exhausted");
    expect(incident?.reason).toBe("stable_timeout");
    // onExhausted fires exactly once — the regression this guards.
    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      reason: string;
      recoveryKind: string;
      terminalMessage: string;
      recoveryRootRequestId: string;
    }>;
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0].reason).toBe("stable_timeout");
    expect(exhausted[0].recoveryKind).toBe("continue");
    expect(exhausted[0].terminalMessage).toBe("the assistant gave up");
    // The terminal banner is persisted so a reconnecting client isn't frozen
    // (delivered over the resume handshake).
    expect((await agent.getPendingChatTerminalForTest())?.body).toBe(
      "the assistant gave up"
    );
  });

  it("exhausts via onExhausted once the stable-state retry budget is spent", async () => {
    const agent = await freshRecoveryAgent(
      `stable-exhaust-retry-${crypto.randomUUID()}`
    );
    await agent.enableExhaustedCaptureForTest(6, "retry gave up");
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-RE");
    await agent.seedIncidentForTest({
      incidentId: "inc-RE",
      requestId: "root-RE",
      recoveryKind: "retry",
      attempt: 6,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    await agent.runChatRecoveryRetryForTestWith({
      recoveredRequestId: "root-RE",
      targetUserId: "u-x",
      incidentId: "inc-RE",
      originalRequestId: "root-RE"
    });

    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryRetry")
    ).toBe(0);
    expect(await agent.getSubmissionStatusForTest("root-RE")).toBe("error");
    const incident = await agent.getIncidentAttemptForTest("inc-RE");
    expect(incident?.status).toBe("exhausted");
    expect(incident?.reason).toBe("stable_timeout");
    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      reason: string;
      recoveryKind: string;
      terminalMessage: string;
      recoveryRootRequestId: string;
    }>;
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0].reason).toBe("stable_timeout");
    expect(exhausted[0].recoveryKind).toBe("retry");
    expect((await agent.getPendingChatTerminalForTest())?.body).toBe(
      "retry gave up"
    );
  });

  it("terminalizes a stable-state give-up even when the incident record is missing (silent-drop guard)", async () => {
    const agent = await freshRecoveryAgent(
      `stable-silent-drop-${crypto.randomUUID()}`
    );
    await agent.enableExhaustedCaptureForTest(6, "lost incident gave up");
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-MISS");
    // No incident is seeded: simulate a stale alarm firing after the incident
    // record was swept/deleted. The reschedule helper finds nothing and the
    // give-up must STILL terminalize — not drop the turn into an eternal
    // spinner (the worst-case variant of the bug).

    await agent.runChatRecoveryContinueForTestWith({
      recoveredRequestId: "root-MISS",
      targetAssistantId: "a-x",
      incidentId: "inc-gone",
      originalRequestId: "root-MISS"
    });

    expect(
      await agent.getScheduledChatRecoveryCountForTest("_chatRecoveryContinue")
    ).toBe(0);
    expect(await agent.getSubmissionStatusForTest("root-MISS")).toBe("error");
    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      reason: string;
      recoveryKind: string;
      terminalMessage: string;
      recoveryRootRequestId: string;
    }>;
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0].reason).toBe("stable_timeout");
    expect(exhausted[0].recoveryRootRequestId).toBe("root-MISS");
    expect((await agent.getPendingChatTerminalForTest())?.body).toBe(
      "lost incident gave up"
    );
  });

  it("terminalizes a stable-state give-up with no incidentId at all", async () => {
    const agent = await freshRecoveryAgent(
      `stable-no-incident-${crypto.randomUUID()}`
    );
    await agent.enableExhaustedCaptureForTest(6, "no incident gave up");
    await agent.setForceStableTimeoutForTest(true);
    await agent.seedRunningSubmissionForTest("root-NOID");

    // Neither an incident record NOR an incidentId in the payload — the give-up
    // synthesizes a terminal incident from the root request id so onExhausted
    // still fires.
    await agent.runChatRecoveryContinueForTestWith({
      recoveredRequestId: "root-NOID",
      targetAssistantId: "a-x",
      originalRequestId: "root-NOID"
    });

    expect(await agent.getSubmissionStatusForTest("root-NOID")).toBe("error");
    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      reason: string;
    }>;
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0].reason).toBe("stable_timeout");
  });

  it("does not re-fire onExhausted when a duplicate stable-state give-up runs (no submission)", async () => {
    const agent = await freshRecoveryAgent(
      `stable-exhaust-dup-${crypto.randomUUID()}`
    );
    await agent.enableExhaustedCaptureForTest(6, "gave up once");
    await agent.setForceStableTimeoutForTest(true);
    // No running submission seeded: the give-up reaches the exhaustion path
    // directly (the submission-not-running short-circuit only fires when a
    // `recoveredRequestId` is present), so the incident-status guard is what
    // prevents a second onExhausted on a duplicate alarm.
    await agent.seedIncidentForTest({
      incidentId: "inc-dup",
      requestId: "root-dup",
      recoveryKind: "continue",
      attempt: 6,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });

    const data = { incidentId: "inc-dup", originalRequestId: "root-dup" };
    await agent.runChatRecoveryContinueForTestWith(data);
    await agent.runChatRecoveryContinueForTestWith(data);

    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      reason: string;
    }>;
    expect(exhausted).toHaveLength(1);
    const incident = await agent.getIncidentAttemptForTest("inc-dup");
    expect(incident?.status).toBe("exhausted");
  });

  it("re-reconstructing the same interrupted stream is idempotent (no duplicate, no loss)", async () => {
    const agent = await freshRecoveryAgent(`dup-${crypto.randomUUID()}`);
    // continue:false isolates the orphan-persist behavior from continuation.
    await agent.setRecoveryOverride({ continue: false });
    await agent.persistTestMessage({
      id: "u-dup",
      role: "user",
      parts: [{ type: "text", text: "do it" }]
    });
    const snapshot = {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-dup",
        continuation: false,
        latestMessageId: "a-dup",
        latestMessageRole: "assistant",
        latestUserMessageId: "u-dup",
        startedAt: Date.now()
      },
      user: null
    };
    const chunks = [
      { body: JSON.stringify({ type: "start", messageId: "a-dup" }), index: 0 },
      { body: JSON.stringify({ type: "text-start", id: "t" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", id: "t", delta: "Partial" }),
        index: 2
      }
    ];

    await agent.insertInterruptedStream(
      "stream-dup",
      "req-dup",
      chunks,
      "error"
    );
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-dup",
      snapshot
    );
    await agent.triggerFiberRecovery();

    const afterFirst = (await agent.getStoredMessages()) as UIMessage[];
    expect(afterFirst.filter((m) => m.role === "assistant")).toHaveLength(1);

    // Simulate a SECOND eviction re-detecting the same fiber before the first
    // recovery's cleanup deleted it (the `_persistOrphanedStream` window).
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-dup",
      snapshot
    );
    await agent.triggerFiberRecovery();

    const afterSecond = (await agent.getStoredMessages()) as UIMessage[];
    const assistants = afterSecond.filter((m) => m.role === "assistant");
    // Stable message id (from the `start` chunk) + upsert-by-id ⇒ a replace,
    // not a duplicate — and the completed content is never lost.
    expect(assistants).toHaveLength(1);
    expect(assistants[0].id).toBe("a-dup");
  });

  it("does not continue a recovered chat fiber whose stream already completed", async () => {
    const agent = await freshRecoveryAgent("completed-stream-recovery");

    await agent.insertInterruptedStream(
      "stream-completed",
      "req-completed",
      [
        {
          body: JSON.stringify({
            type: "start",
            messageId: "a-completed"
          }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({
            type: "text-delta",
            delta: "Already done"
          }),
          index: 2
        },
        { body: JSON.stringify({ type: "text-end" }), index: 3 },
        { body: JSON.stringify({ type: "finish" }), index: 4 }
      ],
      "completed"
    );
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-completed");

    const scheduled = await agent.triggerFiberRecovery();

    expect(await agent.getTurnCallCount()).toBe(0);
    expect(scheduled).toEqual({
      scheduledContinueCount: 0,
      scheduledRetryCount: 0
    });

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(
      messages[0].parts
        .filter((part): part is { type: "text"; text: string } => {
          return part.type === "text" && "text" in part;
        })
        .map((part) => part.text)
        .join("")
    ).toBe("Already done");
  });

  it("does not duplicate an already-persisted completed stream on recovery", async () => {
    const agent = await freshRecoveryAgent("completed-stream-existing-message");

    await agent.persistTestMessage({
      id: "a-existing-completed",
      role: "assistant",
      parts: [{ type: "text", text: "Already persisted" }]
    });
    await agent.insertInterruptedStream(
      "stream-existing-completed",
      "req-existing-completed",
      [
        {
          body: JSON.stringify({
            type: "start",
            messageId: "a-existing-completed"
          }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({
            type: "text-delta",
            delta: "Already persisted"
          }),
          index: 2
        },
        { body: JSON.stringify({ type: "text-end" }), index: 3 },
        { body: JSON.stringify({ type: "finish" }), index: 4 }
      ],
      "completed"
    );
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-existing-completed"
    );

    await agent.triggerFiberRecovery();

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe("a-existing-completed");
    expect(messages[0].role).toBe("assistant");
    expect(
      messages[0].parts
        .filter((part): part is { type: "text"; text: string } => {
          return part.type === "text" && "text" in part;
        })
        .map((part) => part.text)
        .join("")
    ).toBe("Already persisted");
  });

  it("{ persist: false, continue: false } skips both", async () => {
    const agent = await freshRecoveryAgent("skip-both");

    await agent.setRecoveryOverride({ persist: false, continue: false });

    await agent.insertInterruptedStream("stream-skip", "req-skip", [
      {
        body: JSON.stringify({ type: "start", messageId: "a-skip" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({
          type: "text-delta",
          delta: "Should not persist"
        }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-skip");

    await agent.triggerFiberRecovery();

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(0);
    expect(await agent.getTurnCallCount()).toBe(0);
  });

  // Public successor of the test below: a server tool settles, the text
  // streams, a reset; then no attempt makes progress until the turn is
  // given up. Run on the harness-backed Think only: in this in-process
  // runner the Think class neither gives the turn up nor keeps the text
  // through these resets, though on a deployment it does both (verify,
  // RUNTIME-FACTS.md: main's class gives up after 2 resets, the tool's
  // result once, the streamed text kept; root and sub-agent).
  it("keeps a server tool's settled result and the streamed text when the turn is given up after a reset (#1631)", async (ctx) => {
    // Skipped here, not at collection, so the test is listed on both
    // configs (a class-only row names it as its successor).
    if (classThink) {
      ctx.skip(
        "the class does this on a deployment, not in this in-process runner (verify, RUNTIME-FACTS.md)"
      );
    }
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
      const deadline = Date.now() + 15_000;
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
  }, 60_000);

  it("persists the settled partial when the recovery budget is exhausted (#1631)", async () => {
    const agent = await freshRecoveryAgent("exhaust-preserves-partial");
    // maxAttempts: 1 so a seeded attempt at the cap exhausts on the next wake.
    await agent.setChatRecoveryConfigForTest({ maxAttempts: 1 });

    // Terminal stream carrying a settled partial: text PLUS a completed
    // (settled, non-idempotent) tool call — the exact work the budget-exhaustion
    // path used to discard, forcing the model to re-run it on the next message.
    await agent.insertInterruptedStream(
      "stream-exh",
      "req-exh",
      [
        {
          body: JSON.stringify({ type: "start", messageId: "a-exh" }),
          index: 0
        },
        {
          body: JSON.stringify({
            type: "tool-input-available",
            toolCallId: "tc-exh",
            toolName: "writeFile",
            input: { path: "out.txt" }
          }),
          index: 1
        },
        {
          body: JSON.stringify({
            type: "tool-output-available",
            toolCallId: "tc-exh",
            output: { bytesWritten: 12 }
          }),
          index: 2
        },
        { body: JSON.stringify({ type: "text-start" }), index: 3 },
        {
          body: JSON.stringify({ type: "text-delta", delta: "did real work" }),
          index: 4
        }
      ],
      "completed"
    );
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-exh");

    // Seed an incident already at the cap so this recovery exhausts. The
    // incident id is `<recoveryRootRequestId>:<latestUserMessageId>` — here the
    // root is the requestId and there is no latest user message.
    // `lastAttemptAt` is aged past the alarm-debounce window (#1637/#1638) so
    // this wake counts as a genuine new attempt (1 → 2 > maxAttempts) rather
    // than being collapsed as a debounced reconnect (which would hold the
    // attempt at 1 and never exhaust).
    await agent.seedIncidentForTest({
      incidentId: "req-exh:",
      requestId: "req-exh",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 1,
      status: "scheduled",
      firstSeenAt: Date.now() - 60_000,
      lastAttemptAt: Date.now() - 60_000,
      // The marker is derived from the stream log, so the seeded stream's
      // segments already count. Record them as the incident's last observed
      // progress: this wake must see no NEW content, exactly as a real
      // incident that opened over this stream would.
      progress: await agent.readProgressMarkerForTest()
    });

    await agent.triggerFiberRecovery();

    // Exhaustion seals the turn but must NOT discard the settled partial — the
    // bug was that `_exhaustChatRecovery` returned before persisting it.
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    const text = messages[0].parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    expect(text).toContain("did real work");
    // The settled tool result is preserved (not just the text) — it's the
    // non-idempotent work the model would otherwise re-run.
    const settledTool = messages[0].parts.find((p) => {
      const part = p as { type?: unknown; output?: unknown; state?: unknown };
      return (
        typeof part.type === "string" &&
        part.type.startsWith("tool-") &&
        (part.output !== undefined || part.state === "output-available")
      );
    });
    expect(settledTool).toBeDefined();

    // And the incident is recorded as exhausted.
    const incidents = (await agent.getChatRecoveryIncidentsForTest()) as Array<{
      status: string;
    }>;
    expect(incidents[0]?.status).toBe("exhausted");
  });

  it("never drops settled tool results on { persist: false } — preserves them anyway (#1631)", async () => {
    const agent = await freshRecoveryAgent("persist-false-preserves-settled");
    await agent.setRecoveryOverride({ persist: false, continue: false });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Terminal stream (so the persist gate is reached) carrying a SETTLED
      // tool result — the non-idempotent work `persist: false` must NOT drop.
      await agent.insertInterruptedStream(
        "stream-settled",
        "req-settled",
        [
          {
            body: JSON.stringify({ type: "start", messageId: "a-settled" }),
            index: 0
          },
          {
            body: JSON.stringify({
              type: "tool-input-available",
              toolCallId: "tc1",
              toolName: "calc",
              input: { x: 1 }
            }),
            index: 1
          },
          {
            body: JSON.stringify({
              type: "tool-output-available",
              toolCallId: "tc1",
              output: { result: 42 }
            }),
            index: 2
          }
        ],
        "completed"
      );
      await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-settled");

      await agent.triggerFiberRecovery();

      // R1: settled work is preserved regardless of `persist: false` — the
      // assistant partial carrying the completed tool call IS persisted, and
      // there is no warning (a safe default beats a warning about an unsafe one).
      const messages = (await agent.getStoredMessages()) as UIMessage[];
      expect(messages).toHaveLength(1);
      expect(messages[0].role).toBe("assistant");
      const hasSettledTool = messages[0].parts.some((p) => {
        const type = (p as { type?: unknown }).type;
        return typeof type === "string" && type.startsWith("tool-");
      });
      expect(hasSettledTool).toBe(true);
      // The spy sees every agent in this isolate. A recovery attempt another
      // test left behind can time out waiting for a stable chat meanwhile.
      expect(
        warnSpy.mock.calls.filter(
          ([message]) =>
            !String(message).includes("timed out waiting for stable state")
        )
      ).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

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

  it("honors { persist: false } for a text-only partial with no settled work (#1631)", async () => {
    const agent = await freshRecoveryAgent("persist-false-text-only");
    await agent.setRecoveryOverride({ persist: false, continue: false });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await agent.insertInterruptedStream(
        "stream-textonly",
        "req-textonly",
        [
          {
            body: JSON.stringify({ type: "start", messageId: "a-textonly" }),
            index: 0
          },
          { body: JSON.stringify({ type: "text-start" }), index: 1 },
          {
            body: JSON.stringify({
              type: "text-delta",
              delta: "just prose, no tools"
            }),
            index: 2
          }
        ],
        "completed"
      );
      await agent.insertInterruptedFiber(
        "__cf_internal_chat_turn:req-textonly"
      );

      await agent.triggerFiberRecovery();

      // No settled tool results to preserve, so `persist: false` is honored —
      // nothing is persisted, and there is no warning.
      const messages = (await agent.getStoredMessages()) as UIMessage[];
      expect(messages).toHaveLength(0);
      // The spy sees every agent in this isolate. A recovery attempt another
      // test left behind can time out waiting for a stable chat meanwhile.
      expect(
        warnSpy.mock.calls.filter(
          ([message]) =>
            !String(message).includes("timed out waiting for stable state")
        )
      ).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("exposes recoveryRootRequestId on the onChatRecovery context (#1631)", async () => {
    const agent = await freshRecoveryAgent("recovery-root-id");

    await agent.insertInterruptedStream("stream-root", "req-root", [
      {
        body: JSON.stringify({ type: "start", messageId: "a-root" }),
        index: 0
      },
      { body: JSON.stringify({ type: "text-start" }), index: 1 },
      {
        body: JSON.stringify({ type: "text-delta", delta: "partial" }),
        index: 2
      }
    ]);
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-root");

    await agent.triggerFiberRecovery();

    // Cast the RPC return to the shape under test — the stub type machinery
    // collapses these complex recovery-context returns to `never` at the call
    // site (same quirk handled elsewhere in these tests).
    const contexts = (await agent.getRecoveryContexts()) as Array<{
      recoveryRootRequestId: string;
    }>;
    expect(contexts.length).toBeGreaterThanOrEqual(1);
    // The stable incident root (constant across chained continuations) is now a
    // first-class field — no re-deriving identity from message IDs.
    expect(contexts[0]?.recoveryRootRequestId).toBe("req-root");
  });

  it("onExhausted context carries terminalMessage, recoveryRootRequestId, and the partial (#1631)", async () => {
    const agent = await freshRecoveryAgent("exhausted-ctx");
    await agent.enableExhaustedCaptureForTest(1);

    await agent.insertInterruptedStream(
      "stream-exctx",
      "req-exctx",
      [
        {
          body: JSON.stringify({ type: "start", messageId: "a-exctx" }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({
            type: "text-delta",
            delta: "work before giving up"
          }),
          index: 2
        }
      ],
      "completed"
    );
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-exctx");
    // `lastAttemptAt` aged past the alarm-debounce window (#1637/#1638) so this
    // wake counts as a genuine new attempt (1 → 2 > maxAttempts) and exhausts,
    // rather than being collapsed as a debounced reconnect.
    await agent.seedIncidentForTest({
      incidentId: "req-exctx:",
      requestId: "req-exctx",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 1,
      status: "scheduled",
      firstSeenAt: Date.now() - 60_000,
      lastAttemptAt: Date.now() - 60_000,
      // The marker is derived from the stream log, so the seeded stream's
      // segments already count. Record them as the incident's last observed
      // progress: this wake must see no NEW content, exactly as a real
      // incident that opened over this stream would.
      progress: await agent.readProgressMarkerForTest()
    });

    await agent.triggerFiberRecovery();

    const exhausted = (await agent.getExhaustedContextsForTest()) as Array<{
      recoveryRootRequestId: string;
      terminalMessage: string;
      partialText: string;
      reason: string;
      streamId: string;
      createdAt: number;
    }>;
    expect(exhausted).toHaveLength(1);
    const ctx = exhausted[0];
    // Enough to render/persist a terminal banner AND emit correlated telemetry
    // without re-deriving anything (the streamId + createdAt let a consumer
    // compute msSinceTurnStart and correlate the failure — D4).
    expect(ctx.recoveryRootRequestId).toBe("req-exctx");
    expect(ctx.terminalMessage.length).toBeGreaterThan(0);
    expect(ctx.partialText).toContain("work before giving up");
    expect(ctx.reason).toBe("max_attempts_exceeded");
    expect(ctx.streamId).toBe("stream-exctx");
    expect(typeof ctx.createdAt).toBe("number");
    expect(ctx.createdAt).toBeGreaterThan(0);
  });

  it("routes a stall through the SAME exhaustion path as deploy recovery once the budget is spent — fires onExhausted + delivers terminalMessage, not the raw stall error (#1626)", async () => {
    const agent = await freshRecoveryAgent("stall-route-exhaust");
    const terminalMessage = "The assistant was interrupted. Please try again.";
    const result = await agent.testStallRouteExhaustion(1, terminalMessage);

    // The route reports exhaustion (not "scheduled"/"disabled")...
    expect(result.outcome).toBe("exhausted");
    // ...routed through `_exhaustChatRecovery` (deploy-recovery's path), so the
    // configured `onExhausted` hook fired exactly once with the right reason...
    expect(result.exhaustedContexts).toBe(1);
    expect(result.exhaustedReason).toBe("max_attempts_exceeded");
    // ...the incident is durably sealed `exhausted`...
    expect(result.incidentStatus).toBe("exhausted");
    // ...and the user sees the CONFIGURED terminalMessage, not the raw
    // "Chat stream stalled..." error.
    expect(result.terminalBroadcast).toBe(terminalMessage);
  });

  it("terminalizes a non-transient (application) throw in a recovery callback instead of letting it be swallowed + silently sealed", async () => {
    const agent = await freshRecoveryAgent("recovery-throw-terminalize");
    const terminalMessage = "The assistant was interrupted. Please try again.";

    const result = await agent.testRecoveryCallbackError({
      errorMessage: "model rejected the continuation request",
      maxAttempts: 5,
      terminalMessage
    });

    // The catch must NOT re-throw — re-throwing an application error lets
    // Agent._executeScheduleCallback swallow it and delete the one-shot row
    // with no terminal UX (the silent-seal bug).
    expect(result.threw).toBe(false);
    // Instead it routes through the give-up path: onExhausted fires once with
    // the recovery_error reason, the banner is delivered, the incident sealed.
    expect(result.exhaustedContexts).toBe(1);
    expect(result.exhaustedReason).toBe("recovery_error");
    expect(result.terminalBroadcast).toBe(terminalMessage);
    expect(result.incidentStatus).toBe("exhausted");
  });

  it("re-throws a memory-limit reset from a recovery callback without writing anything (#2613)", async () => {
    const agent = await freshRecoveryAgent("recovery-throw-memory-limit");

    const result = await agent.testRecoveryCallbackError({
      errorMessage:
        "Durable Object's isolate exceeded its memory limit and was reset.",
      errorShape: "sql-wrapped"
    });

    // The isolate is condemned, so the callback records nothing: no give-up,
    // no banner, and the incident stays as its opening left it. The next
    // isolate's replay of the interrupted run counts the attempt.
    expect(result.threw).toBe(true);
    expect(result.exhaustedContexts).toBe(0);
    expect(result.terminalBroadcast).toBeUndefined();
    expect(result.incidentStatus).toBe("attempting");
  });

  it("re-throws a deploy code-update reset (preserve the row to re-run on the fresh isolate) and does NOT terminalize", async () => {
    const agent = await freshRecoveryAgent("recovery-throw-reset");

    const result = await agent.testRecoveryCallbackError({
      errorMessage: "Durable Object reset because its code was updated.",
      maxAttempts: 5
    });

    // A code-update reset is re-thrown so the platform re-runs recovery on the
    // new code — it must NOT terminalize (the turn can still recover).
    expect(result.threw).toBe(true);
    expect(result.exhaustedContexts).toBe(0);
    expect(result.terminalBroadcast).toBeUndefined();
    // A deferral is not an outcome: the incident stays live, so a stop
    // or a continuation during the deferral still finds it.
    expect(result.incidentStatus).toBe("attempting");
  });

  it("keeps a messenger reply pending while the platform re-runs recovery", async () => {
    const agent = await freshRecoveryAgent(
      `recovery-throw-messenger-${crypto.randomUUID()}`
    );

    const result = await agent.testRecoveryCallbackError({
      errorMessage: "Durable Object reset because its code was updated.",
      seedMessengerDelivery: true
    });

    expect(result.threw).toBe(true);
    // A deferral is not an outcome: the incident stays live, so a stop
    // or a continuation during the deferral still finds it.
    expect(result.incidentStatus).toBe("attempting");
    expect(result.messengerOutcome).toBeNull();
  });

  it('re-throws a "This script has been upgraded" supersede (defer + re-run) and does NOT terminalize', async () => {
    const agent = await freshRecoveryAgent("recovery-throw-script-upgraded");

    // Same superseded-isolate class as a code-update reset — in-process retry
    // is futile, but the platform re-runs recovery on the new version. It must
    // re-throw (defer), NOT terminalize via onExhausted.
    const result = await agent.testRecoveryCallbackError({
      errorMessage:
        "This script has been upgraded. Please send a new request to connect to the new version.",
      maxAttempts: 5
    });

    expect(result.threw).toBe(true);
    expect(result.exhaustedContexts).toBe(0);
    expect(result.terminalBroadcast).toBeUndefined();
    // A deferral is not an outcome: the incident stays live, so a stop
    // or a continuation during the deferral still finds it.
    expect(result.incidentStatus).toBe("attempting");
  });

  it('re-throws "Network connection lost." (storage transient in a deploy-reset window) and does NOT terminalize (#1730)', async () => {
    const agent = await freshRecoveryAgent("recovery-throw-connection-lost");

    // The production #1730 capture: storage errors during a reset window
    // surface as connection-lost, not as the verbatim reset message.
    // Terminalizing here is doomed — the give-up's own seal needs the storage
    // that's down — so it must defer like a reset.
    const result = await agent.testRecoveryCallbackError({
      errorMessage: "Network connection lost.",
      maxAttempts: 5
    });

    expect(result.threw).toBe(true);
    expect(result.exhaustedContexts).toBe(0);
    expect(result.terminalBroadcast).toBeUndefined();
    // A deferral is not an outcome: the incident stays live, so a stop
    // or a continuation during the deferral still finds it.
    expect(result.incidentStatus).toBe("attempting");
  });

  it("re-throws the SqlError shape (wrapped transient, retryable flag lost) and does NOT terminalize (#1730)", async () => {
    const agent = await freshRecoveryAgent("recovery-throw-sqlerror");

    // `SqlError: SQL query failed: Network connection lost.` — the wrapper
    // prefixes the message and keeps the platform error only in `cause`.
    const result = await agent.testRecoveryCallbackError({
      errorMessage: "Network connection lost.",
      errorShape: "sql-wrapped",
      maxAttempts: 5
    });

    expect(result.threw).toBe(true);
    expect(result.exhaustedContexts).toBe(0);
    expect(result.terminalBroadcast).toBeUndefined();
    // A deferral is not an outcome: the incident stays live, so a stop
    // or a continuation during the deferral still finds it.
    expect(result.incidentStatus).toBe("attempting");
  });

  it("re-throws the exact Durable Object storage-reset error through a SqlError cause and does NOT terminalize", async () => {
    const agent = await freshRecoveryAgent("recovery-throw-storage-reset");
    const result = await agent.testRecoveryCallbackError({
      errorMessage:
        "Internal error in Durable Object storage caused object to be reset",
      errorShape: "sql-wrapped",
      seedRunningSubmission: true,
      maxAttempts: 5
    });

    expect(result.threw).toBe(true);
    expect(result.exhaustedContexts).toBe(0);
    expect(result.terminalBroadcast).toBeUndefined();
    // A deferral is not an outcome: the incident stays live, so a stop
    // or a continuation during the deferral still finds it.
    expect(result.incidentStatus).toBe("attempting");
    expect(result.submissionStatus).toBe("running");
  });

  it("terminalizes an ordinary application SQL error", async () => {
    const agent = await freshRecoveryAgent("recovery-throw-application-sql");
    const result = await agent.testRecoveryCallbackError({
      errorMessage: "constraint failed: application records.slug",
      errorShape: "sql-wrapped",
      seedRunningSubmission: true,
      maxAttempts: 5
    });

    expect(result.threw).toBe(false);
    expect(result.incidentStatus).toBe("exhausted");
    expect(result.exhaustedContexts).toBe(1);
    expect(result.submissionStatus).toBe("error");
  });

  it("re-throws a retryable-flagged platform error and does NOT terminalize (#1730)", async () => {
    const agent = await freshRecoveryAgent("recovery-throw-retryable-flag");

    const result = await agent.testRecoveryCallbackError({
      errorMessage: "internal error",
      errorShape: "retryable",
      maxAttempts: 5
    });

    expect(result.threw).toBe(true);
    expect(result.exhaustedContexts).toBe(0);
    expect(result.terminalBroadcast).toBeUndefined();
    // A deferral is not an outcome: the incident stays live, so a stop
    // or a continuation during the deferral still finds it.
    expect(result.incidentStatus).toBe("attempting");
  });

  it("leaves the recovered submission `running` on a deferral so the re-run picks it up (#1730)", async () => {
    const agent = await freshRecoveryAgent("recovery-defer-keeps-submission");

    // Regression for the self-defeating defer: marking the submission `error`
    // before re-throwing makes the deferred re-run of `_chatRecoveryContinue`
    // skip with `submission_not_running` — the preserved row becomes a no-op
    // and the turn never resumes. A deferral must leave the submission alone.
    const result = await agent.testRecoveryCallbackError({
      errorMessage: "Durable Object reset because its code was updated.",
      seedRunningSubmission: true,
      maxAttempts: 5
    });

    expect(result.threw).toBe(true);
    expect(result.submissionStatus).toBe("running");
  });

  // Public successor of the test below: a submission's reply a reset cut
  // off, whose onChatRecovery throws an application error. Run on the
  // harness-backed Think only: the Think class, and think@0.24.0, leave
  // the submission `running` for good here (the lead's ruling, 1 Dec: a
  // Think bug by its docs, which promise an interrupted submission an end).
  it("ends a submission in an error when onChatRecovery throws an application error after a reset", async (ctx) => {
    // Skipped here, not at collection, so the test is listed on both
    // configs (a class-only row names it as its successor).
    if (classThink) {
      ctx.skip(
        "Think and think@0.24.0 leave it running (the lead's ruling, 1 Dec)"
      );
    }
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

  it("still marks the recovered submission terminal when an application error terminalizes the turn", async () => {
    const agent = await freshRecoveryAgent("recovery-app-error-submission");

    const result = await agent.testRecoveryCallbackError({
      errorMessage: "model rejected the continuation request",
      seedRunningSubmission: true,
      maxAttempts: 5
    });

    expect(result.threw).toBe(false);
    expect(result.incidentStatus).toBe("exhausted");
    // `_exhaustChatRecovery` → `_markRecoveredSubmissionInterrupted` seals the
    // submission so it doesn't hang `running` on a turn nobody will finish.
    expect(result.submissionStatus).toBe("error");
  });

  it("defers a give-up whose terminal write hits a platform transient instead of half-sealing, then seals fully on the re-run (#1730)", async () => {
    const agent = await freshRecoveryAgent("recovery-seal-transient-defer");
    const terminalMessage = "The assistant was interrupted. Please try again.";

    const result = await agent.testGiveUpSealTransientDefer({
      transientMessage: "Network connection lost.",
      terminalMessage
    });

    // First give-up: the terminal write rejects mid-deploy → the transient
    // propagates (the one-shot row is preserved by the base scheduler) and the
    // incident is NOT sealed — sealing first would turn the re-run into a
    // no-op and drop the durable terminal record.
    expect(result.firstThrew).toBe(true);
    expect(result.incidentStatusAfterFirst).not.toBe("exhausted");
    // Second give-up (the deferred re-run on a healthy isolate): terminalizes
    // fully — banner delivered, incident sealed, no re-throw.
    expect(result.secondThrew).toBe(false);
    expect(result.incidentStatusAfterSecond).toBe("exhausted");
    expect(result.terminalBroadcast).toBe(terminalMessage);
    // `onExhausted` fired on both passes — the documented at-least-once edge
    // ("deliver a second banner" ≫ "silently drop the turn").
    expect(result.exhaustedReasons).toEqual([
      "recovery_error",
      "recovery_error"
    ]);
  });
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

  it("detects a pending CLIENT-tool interaction (the SPA can still replay the tool-result)", async () => {
    const agent = await freshRecoveryAgent("stable-pending");

    // `client_action` is a client tool (no server execute); its
    // `input-available` orphan is resolved by the SPA replaying a tool-result
    // over the WebSocket, so recovery must keep waiting for it.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);

    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Use a tool" }]
    } as UIMessage);

    await agent.persistTestMessage({
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-1",
          toolName: "client_action",
          state: "input-available",
          input: { action: "test" }
        }
      ]
    } as unknown as UIMessage);

    const hasPending = await agent.hasPendingInteractionForTest();
    expect(hasPending).toBe(true);
  });

  it("does NOT block stability on a dead SERVER-tool input-available orphan", async () => {
    const agent = await freshRecoveryAgent("stable-server-orphan");

    // `preview_tool` is a SERVER tool (has execute) — it is NOT in the client
    // tool set. After an eviction mid-execute(), its in-flight promise is gone
    // and nothing will ever post a result, so it must NOT keep waitUntilStable
    // open (otherwise the recovery continuation can never converge — the
    // server-tool recovery deadlock). The orphan is instead flipped to an
    // errored result by the transcript-repair pass once the wait converges.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);

    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Render a preview" }]
    } as UIMessage);

    // The reply was cut off mid-execute(), so it is stored with that call
    // settled.
    await agent.persistCutOffReplyForTest({
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-preview_tool",
          toolCallId: "tc-server-1",
          toolName: "preview_tool",
          state: "input-available",
          input: { url: "https://example.com" }
        }
      ]
    } as unknown as UIMessage);

    const hasPending = await agent.hasPendingInteractionForTest();
    expect(hasPending).toBe(false);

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

  it("detects a pending CLIENT-tool interaction living ONLY in the in-flight accumulator (mid-stream, pre-persist)", async () => {
    const agent = await freshRecoveryAgent("stable-streaming-pending");

    // Parallel-batch case (#1649): the model streamed a client-tool
    // `input-available` part into `_streamingAssistant`, but the end-of-stream
    // persist hasn't written it to `this.messages` yet. A storage-only scan
    // would miss it; the accumulator scan must catch it so a same-isolate stall
    // incident is treated as "awaiting client" (budget-free), matching
    // `@cloudflare/ai-chat`'s `_streamingMessage` scan.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);

    await agent.persistTestMessage({
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Use a tool" }]
    } as UIMessage);

    expect(await agent.hasPendingInteractionForTest()).toBe(false);

    await agent.setStreamingAssistantForTest([
      {
        type: "tool-client_action",
        toolCallId: "tc-stream-1",
        toolName: "client_action",
        state: "input-available",
        input: { action: "test" }
      }
    ] as unknown as UIMessage["parts"]);

    expect(await agent.hasPendingInteractionForTest()).toBe(true);
  });

  it("does NOT report pending for a dead SERVER-tool input-available in the accumulator", async () => {
    const agent = await freshRecoveryAgent("stable-streaming-server-orphan");

    // Symmetric with the persisted-message server-tool case: a SERVER tool's
    // `input-available` part in the accumulator must NOT keep stability open —
    // its `execute()` promise dies with the isolate and nothing will resolve it.
    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);

    await agent.setStreamingAssistantForTest([
      {
        type: "tool-preview_tool",
        toolCallId: "tc-stream-server-1",
        toolName: "preview_tool",
        state: "input-available",
        input: { url: "https://example.com" }
      }
    ] as unknown as UIMessage["parts"]);

    expect(await agent.hasPendingInteractionForTest()).toBe(false);
  });

  it("stops reporting pending once the accumulator's client-tool part resolves", async () => {
    const agent = await freshRecoveryAgent("stable-streaming-resolved");

    await agent.setRequestContextForTest(undefined, [
      { name: "client_action" }
    ]);

    await agent.setStreamingAssistantForTest([
      {
        type: "tool-client_action",
        toolCallId: "tc-stream-1",
        toolName: "client_action",
        state: "output-available",
        input: { action: "test" },
        output: "result"
      }
    ] as unknown as UIMessage["parts"]);

    expect(await agent.hasPendingInteractionForTest()).toBe(false);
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
  async function legacyAgent(lastClientTools: string, lastBody: string) {
    const name = crypto.randomUUID();
    await (
      await freshRecoveryAgent(name)
    ).seedLegacyRequestContextForTest(lastClientTools, lastBody);
    await (
      await freshRecoveryAgent(name)
    )
      .resetIsolateForTest()
      .catch(() => {});
    return () => freshRecoveryAgent(name);
  }

  it("is read on a cold start, carried into the session value once, and the old keys deleted", async () => {
    const agent = await legacyAgent(
      JSON.stringify([{ name: "pick" }]),
      JSON.stringify({ theme: "dark" })
    );
    const state = await (await agent()).requestContextStateForTest();
    expect(state.clientTools).toEqual(["pick"]);
    expect(JSON.parse(state.body ?? "null")).toEqual({ theme: "dark" });
    expect(JSON.parse(state.stored ?? "null")).toEqual({
      clientTools: [{ name: "pick" }],
      body: { theme: "dark" }
    });
    expect(state.legacyLeft).toBe(false);
  });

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
  it("deletes the release's request context when it is over the row budget, and nothing brings it back", async () => {
    const { first, later } = await upgradeOverBudgetRequestContext();
    expect(first.oldKeys).toEqual([]);
    // Too big to keep: after the next restart no turn is offered it.
    expect(later.tools).not.toContain("pick");
    expect(later.oldKeys).toEqual([]);
  }, 60_000);

  // The isolate that read the release's keys still runs with them, as on
  // Think (kept in memory only). Fails on the harness-backed Think until
  // harness's fix (G18-2): it offers that turn no client tool.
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

  it("deletes the old keys even when they are over the row budget together, so they cannot come back", async () => {
    const agent = await legacyAgent(
      JSON.stringify([{ name: "pick" }]),
      JSON.stringify({ big: "x".repeat(8_000_000) })
    );
    const carried = await (await agent()).requestContextStateForTest();
    expect(carried.clientTools).toEqual(["pick"]);
    expect(carried.stored).toBeNull();
    expect(carried.legacyLeft).toBe(false);
    await (await agent()).resetIsolateForTest().catch(() => {});
    const after = await (await agent()).requestContextStateForTest();
    expect(after.clientTools).toBeNull();
    expect(after.body).toBe("null");
  });
});
