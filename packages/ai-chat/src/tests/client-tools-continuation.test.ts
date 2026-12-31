import { env } from "cloudflare:workers";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { MessageType } from "../types";
import type { UIMessage as ChatMessage } from "ai";
import { connectChatWS, waitUntilHandled } from "./test-utils";
import { getAgentByName } from "agents";

/**
 * Bounds for waits on the agent: a loaded CI needs more than 1 s, and half
 * the 10 s test timeout leaves room for the rest of the test, so a missing
 * event fails here, by name.
 */
const BOUNDS = { timeout: 5_000, interval: 20 };

function collectMessages(ws: WebSocket): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  ws.addEventListener("message", (e: MessageEvent) => {
    const data = JSON.parse(e.data as string);
    if (typeof data === "object" && data !== null) {
      messages.push(data as Record<string, unknown>);
    }
  });
  return messages;
}

async function waitForMessage(
  messages: Array<Record<string, unknown>>,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 3000
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const match = messages.find(predicate);
    if (match) {
      return match;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return undefined;
}

describe("Client tools continuation", () => {
  it("should pass client tools to onChatMessage during auto-continuation", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);
    await agentStub.clearCapturedContext();

    // Step 1: Send initial chat request WITH client tools to store them
    let resolvePromise: (value: boolean) => void;
    let donePromise = new Promise<boolean>((res) => {
      resolvePromise = res;
    });

    let timeout = setTimeout(() => resolvePromise(false), 2000);

    ws.addEventListener("message", function handler(e: MessageEvent) {
      const data = JSON.parse(e.data as string);
      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(timeout);
        resolvePromise(true);
        ws.removeEventListener("message", handler);
      }
    });

    const userMessage: ChatMessage = {
      id: "msg1",
      role: "user",
      parts: [{ type: "text", text: "Hello" }]
    };

    const clientTools = [
      {
        name: "changeBackgroundColor",
        description: "Changes the background color",
        parameters: {
          type: "object",
          properties: { color: { type: "string" } }
        }
      },
      {
        name: "changeTextColor",
        description: "Changes the text color",
        parameters: {
          type: "object",
          properties: { color: { type: "string" } }
        }
      }
    ];

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req1",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMessage], clientTools })
        }
      })
    );

    let done = await donePromise;
    expect(done).toBe(true);

    // Verify initial request received client tools (captured before its
    // done frame)
    const initialClientTools = await agentStub.getCapturedClientTools();
    expect(initialClientTools).toBeDefined();
    expect(initialClientTools).toHaveLength(2);

    // Step 2: Persist a tool call in input-available state
    const toolCallId = "call_continuation_test";
    await agentStub.persistMessages([
      userMessage,
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "tool-changeBackgroundColor",
            toolCallId,
            state: "input-available",
            input: { color: "green" }
          }
        ] as ChatMessage["parts"]
      }
    ]);

    // Step 3: Clear captured state before continuation
    await agentStub.clearCapturedContext();

    // Step 4: Send tool result with autoContinue to trigger continuation
    ws.send(
      JSON.stringify({
        type: "cf_agent_tool_result",
        toolCallId,
        toolName: "changeBackgroundColor",
        output: { success: true },
        autoContinue: true
      })
    );

    // Wait for the continuation: it captures its request context again.
    await vi.waitFor(async () => {
      expect(await agentStub.getCapturedClientTools()).toBeDefined();
    }, BOUNDS);

    // Step 5: Verify continuation received client tools
    const continuationClientTools = await agentStub.getCapturedClientTools();
    expect(continuationClientTools).toBeDefined();
    expect(continuationClientTools).toHaveLength(2);
    expect(continuationClientTools).toEqual(clientTools);

    ws.close(1000);
  });

  it("does not fire a stale continuation when the active stream completes with stop", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const messages = collectMessages(ws);
    const agentStub = await getAgentByName(env.TestChatAgent, room);
    let resultSent = false;

    try {
      ws.addEventListener("message", (event: MessageEvent) => {
        const envelope = JSON.parse(event.data as string) as {
          type?: string;
          body?: string;
        };
        if (
          envelope.type !== MessageType.CF_AGENT_USE_CHAT_RESPONSE ||
          typeof envelope.body !== "string" ||
          envelope.body.length === 0
        ) {
          return;
        }
        const chunk = JSON.parse(envelope.body) as {
          type?: string;
          toolCallId?: string;
          toolName?: string;
        };
        if (
          chunk.type !== "tool-input-available" ||
          chunk.toolCallId !== "call_consumed_within_stream" ||
          resultSent
        ) {
          return;
        }
        resultSent = true;
        ws.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_TOOL_RESULT,
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            output: { ok: true },
            autoContinue: true
          })
        );
      });

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-consumed-within-stream",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "user-consumed-within-stream",
                  role: "user",
                  parts: [{ type: "text", text: "Run the fast tool" }]
                }
              ],
              consumeClientToolResultWithinStream: true
            })
          }
        })
      );

      const done = await waitForMessage(
        messages,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.id === "req-consumed-within-stream" &&
          message.done === true
      );
      expect(done).toBeDefined();
      expect(resultSent).toBe(true);

      // The result arrived while the stream was active, but the stream then
      // completed with stop. Wait beyond the 50ms re-arm window and verify
      // onChatMessage was not called for a second turn.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await agentStub.getChatMessageCallCountForTest()).toBe(1);
      expect(await agentStub.getContinuationStateForTest()).toMatchObject({
        hasPending: false,
        hasNext: false,
        activeRequestId: null
      });
    } finally {
      ws.close(1000);
    }
  });

  it("keeps the continuation when a stop leaves a sibling tool call pending", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const messages = collectMessages(ws);
    const agentStub = await getAgentByName(env.TestChatAgent, room);
    const sendResult = (toolCallId: string, autoContinue: boolean) =>
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId,
          toolName: "fastClientTool",
          output: { ok: true },
          autoContinue
        })
      );

    try {
      let sentA = false;
      ws.addEventListener("message", (event: MessageEvent) => {
        const envelope = JSON.parse(event.data as string) as {
          type?: string;
          body?: string;
        };
        if (
          sentA ||
          envelope.type !== MessageType.CF_AGENT_USE_CHAT_RESPONSE ||
          typeof envelope.body !== "string" ||
          !envelope.body.includes('"toolCallId":"call_sibling_a"')
        ) {
          return;
        }
        sentA = true;
        sendResult("call_sibling_a", true);
      });

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-stop-pending-sibling",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "user-stop-pending-sibling",
                  role: "user",
                  parts: [{ type: "text", text: "Run both tools" }]
                }
              ],
              stopWithPendingSibling: true
            })
          }
        })
      );

      await waitForMessage(
        messages,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.id === "req-stop-pending-sibling" &&
          message.done === true
      );
      expect(sentA).toBe(true);

      sendResult("call_sibling_b", false);
      const continued = await waitForMessage(
        messages,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.continuation === true &&
          message.done === true
      );
      expect(continued).toBeDefined();
      expect(await agentStub.getChatMessageCallCountForTest()).toBe(2);
    } finally {
      ws.close(1000);
    }
  });

  it("still continues when the active stream stops at the client tool call", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const messages = collectMessages(ws);
    const agentStub = await getAgentByName(env.TestChatAgent, room);
    let resultSent = false;

    try {
      ws.addEventListener("message", (event: MessageEvent) => {
        const envelope = JSON.parse(event.data as string) as {
          type?: string;
          body?: string;
        };
        if (
          envelope.type !== MessageType.CF_AGENT_USE_CHAT_RESPONSE ||
          typeof envelope.body !== "string" ||
          envelope.body.length === 0
        ) {
          return;
        }
        const chunk = JSON.parse(envelope.body) as {
          type?: string;
          toolCallId?: string;
          toolName?: string;
        };
        if (
          chunk.type !== "tool-input-available" ||
          chunk.toolCallId !== "call_unconsumed_at_stream_end" ||
          resultSent
        ) {
          return;
        }
        resultSent = true;
        ws.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_TOOL_RESULT,
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            output: { ok: true },
            autoContinue: true
          })
        );
      });

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-unconsumed-at-stream-end",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "user-unconsumed-at-stream-end",
                  role: "user",
                  parts: [{ type: "text", text: "Run the fast tool" }]
                }
              ],
              finishWithUnconsumedClientTool: true
            })
          }
        })
      );

      const done = await waitForMessage(
        messages,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.continuation === true &&
          message.done === true
      );
      expect(done).toBeDefined();
      expect(resultSent).toBe(true);
      expect(await agentStub.getChatMessageCallCountForTest()).toBe(2);
      expect(await agentStub.getContinuationStateForTest()).toMatchObject({
        hasPending: false,
        hasNext: false,
        activeRequestId: null
      });
    } finally {
      ws.close(1000);
    }
  });

  it("should allow resume requests to wait for pending auto-continuations", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const userMessage: ChatMessage = {
      id: "msg-pending",
      role: "user",
      parts: [{ type: "text", text: "Hello" }]
    };

    let initialResolvePromise: (value: boolean) => void;
    const initialDonePromise = new Promise<boolean>((res) => {
      initialResolvePromise = res;
    });

    const initialTimeout = setTimeout(() => initialResolvePromise(false), 3000);

    ws.addEventListener("message", function initialHandler(e: MessageEvent) {
      const data = JSON.parse(e.data as string);
      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(initialTimeout);
        initialResolvePromise(true);
        ws.removeEventListener("message", initialHandler);
      }
    });

    // Send an initial request with delayMs so the stored body makes the
    // continuation wait long enough for the client to request a resume.
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req-pending",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMessage], delayMs: 1000 })
        }
      })
    );

    const initialDone = await initialDonePromise;
    expect(initialDone).toBe(true);

    const agentStub = await getAgentByName(env.TestChatAgent, room);
    await agentStub.persistMessages([
      userMessage,
      {
        id: "assistant-pending",
        role: "assistant",
        parts: [
          {
            type: "tool-changeBackgroundColor",
            toolCallId: "call_pending_resume",
            state: "input-available",
            input: { color: "blue" }
          }
        ] as ChatMessage["parts"]
      }
    ]);

    const receivedMessages: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      receivedMessages.push(JSON.parse(e.data as string));
    });

    await agentStub.holdNextModelCallForTest();
    onTestFinished(() => agentStub.releaseModelCallForTest());
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_RESULT,
        toolCallId: "call_pending_resume",
        toolName: "changeBackgroundColor",
        output: { success: true },
        autoContinue: true
      })
    );

    // The continuation is held inside its model call, so the resume request
    // lands in its pre-stream window and is told to wait.
    await vi.waitFor(async () => {
      expect(await agentStub.isModelCallHeldForTest()).toBe(true);
    }, BOUNDS);

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST
      })
    );
    await vi.waitFor(() => {
      expect(
        receivedMessages.some(
          (message) => message.type === MessageType.CF_AGENT_STREAM_PENDING
        )
      ).toBe(true);
    }, BOUNDS);

    await agentStub.releaseModelCallForTest();

    const waitForMessage = async (
      predicate: (message: Record<string, unknown>) => boolean,
      timeoutMs = 3000
    ) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const match = receivedMessages.find(predicate);
        if (match) {
          return match;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return undefined;
    };

    const resumingMessage = (await waitForMessage(
      (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
    )) as { id: string } | undefined;

    const noneMessages = receivedMessages.filter(
      (message) => message.type === MessageType.CF_AGENT_STREAM_RESUME_NONE
    );
    expect(noneMessages).toHaveLength(0);
    expect(resumingMessage).toBeDefined();

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_STREAM_RESUME_ACK,
        id: resumingMessage!.id
      })
    );

    const doneMessage = await waitForMessage(
      (message) =>
        message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
        message.done === true
    );
    expect(doneMessage).toBeDefined();

    ws.close(1000);
  });

  it("should keep other tabs on live broadcast during tool-result auto-continuation", async () => {
    const room = crypto.randomUUID();
    const { ws: wsA } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const { ws: wsB } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    try {
      const userMessage: ChatMessage = {
        id: "msg-multi-tab-tool-result",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      };

      let resolveInitialDone: (value: boolean) => void;
      const initialDonePromise = new Promise<boolean>((res) => {
        resolveInitialDone = res;
      });

      const initialTimeout = setTimeout(() => resolveInitialDone(false), 3000);

      wsA.addEventListener("message", function initialHandler(e: MessageEvent) {
        const data = JSON.parse(e.data as string);
        if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
          clearTimeout(initialTimeout);
          resolveInitialDone(true);
          wsA.removeEventListener("message", initialHandler);
        }
      });

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-multi-tab-tool-result",
          init: {
            method: "POST",
            body: JSON.stringify({ messages: [userMessage], delayMs: 300 })
          }
        })
      );

      const initialDone = await initialDonePromise;
      expect(initialDone).toBe(true);

      const agentStub = await getAgentByName(env.TestChatAgent, room);
      await agentStub.persistMessages([
        userMessage,
        {
          id: "assistant-multi-tab-tool-result",
          role: "assistant",
          parts: [
            {
              type: "tool-changeBackgroundColor",
              toolCallId: "call_multi_tab_tool_result",
              state: "input-available",
              input: { color: "blue" }
            }
          ] as ChatMessage["parts"]
        }
      ]);

      const receivedMessagesA = collectMessages(wsA);
      const receivedMessagesB = collectMessages(wsB);

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_multi_tab_tool_result",
          toolName: "changeBackgroundColor",
          output: { success: true },
          autoContinue: true
        })
      );

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST
        })
      );

      wsB.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST
        })
      );

      const resumingA = (await waitForMessage(
        receivedMessagesA,
        (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
      )) as { id: string } | undefined;
      expect(resumingA).toBeDefined();

      const noneB = await waitForMessage(
        receivedMessagesB,
        (message) => message.type === MessageType.CF_AGENT_STREAM_RESUME_NONE
      );
      expect(noneB).toBeDefined();
      expect(
        receivedMessagesB.find(
          (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
        )
      ).toBeUndefined();

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_ACK,
          id: resumingA!.id
        })
      );

      const streamedChunkB = await waitForMessage(
        receivedMessagesB,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done !== true
      );
      expect(streamedChunkB).toBeDefined();

      const doneB = await waitForMessage(
        receivedMessagesB,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done === true
      );
      expect(doneB).toBeDefined();
    } finally {
      wsA.close(1000);
      wsB.close(1000);
    }
  });

  it("should keep other tabs on live broadcast during tool-approval auto-continuation", async () => {
    const room = crypto.randomUUID();
    const { ws: wsA } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const { ws: wsB } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    try {
      const userMessage: ChatMessage = {
        id: "msg-multi-tab-tool-approval",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      };

      let resolveInitialDone: (value: boolean) => void;
      const initialDonePromise = new Promise<boolean>((res) => {
        resolveInitialDone = res;
      });

      const initialTimeout = setTimeout(() => resolveInitialDone(false), 3000);

      wsA.addEventListener("message", function initialHandler(e: MessageEvent) {
        const data = JSON.parse(e.data as string);
        if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
          clearTimeout(initialTimeout);
          resolveInitialDone(true);
          wsA.removeEventListener("message", initialHandler);
        }
      });

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-multi-tab-tool-approval",
          init: {
            method: "POST",
            body: JSON.stringify({ messages: [userMessage], delayMs: 300 })
          }
        })
      );

      const initialDone = await initialDonePromise;
      expect(initialDone).toBe(true);

      const agentStub = await getAgentByName(env.TestChatAgent, room);
      await agentStub.persistMessages([
        userMessage,
        {
          id: "assistant-multi-tab-tool-approval",
          role: "assistant",
          parts: [
            {
              type: "tool-changeBackgroundColor",
              toolCallId: "call_multi_tab_tool_approval",
              state: "approval-requested",
              input: { color: "blue" },
              approval: { id: "approval_multi_tab_tool_approval" }
            }
          ] as ChatMessage["parts"]
        }
      ]);

      const receivedMessagesB = collectMessages(wsB);

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_APPROVAL,
          toolCallId: "call_multi_tab_tool_approval",
          approved: true,
          autoContinue: true
        })
      );

      wsB.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST
        })
      );

      const noneB = await waitForMessage(
        receivedMessagesB,
        (message) => message.type === MessageType.CF_AGENT_STREAM_RESUME_NONE
      );
      expect(noneB).toBeDefined();
      expect(
        receivedMessagesB.find(
          (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
        )
      ).toBeUndefined();

      const streamedChunkB = await waitForMessage(
        receivedMessagesB,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done !== true
      );
      expect(streamedChunkB).toBeDefined();

      const doneB = await waitForMessage(
        receivedMessagesB,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done === true
      );
      expect(doneB).toBeDefined();
    } finally {
      wsA.close(1000);
      wsB.close(1000);
    }
  });

  it("continues after approving a tool that shares its message with a settled tool (#2185)", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    try {
      const agentStub = await getAgentByName(env.TestChatAgent, room);
      await agentStub.persistMessages([
        {
          id: "msg-sequential-approval",
          role: "user",
          parts: [{ type: "text", text: "Hello" }]
        },
        {
          id: "assistant-sequential-approval",
          role: "assistant",
          parts: [
            { type: "step-start" },
            {
              type: "tool-lookupColor",
              toolCallId: "call_sequential_lookup",
              state: "output-available",
              input: {},
              output: { color: "red" }
            },
            { type: "step-start" },
            {
              type: "tool-changeBackgroundColor",
              toolCallId: "call_sequential_approval",
              state: "approval-requested",
              input: { color: "blue" },
              approval: { id: "approval_sequential" }
            }
          ] as ChatMessage["parts"]
        }
      ]);

      const received = collectMessages(ws);
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_APPROVAL,
          toolCallId: "call_sequential_approval",
          approved: true,
          autoContinue: true
        })
      );

      const done = await waitForMessage(
        received,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done === true
      );
      expect(done).toBeDefined();
    } finally {
      ws.close(1000);
    }
  });

  it("keeps the answering tab waiting while a sibling call of the step still awaits approval (#4198)", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    try {
      const agentStub = await getAgentByName(env.TestChatAgent, room);
      await agentStub.persistMessages([
        {
          id: "msg-two-approvals",
          role: "user",
          parts: [{ type: "text", text: "Hello" }]
        },
        {
          id: "assistant-two-approvals",
          role: "assistant",
          parts: [
            { type: "step-start" },
            {
              type: "tool-changeBackgroundColor",
              toolCallId: "call_two_approvals_first",
              state: "approval-requested",
              input: { color: "blue" },
              approval: { id: "approval_two_approvals_first" }
            },
            {
              type: "tool-changeBackgroundColor",
              toolCallId: "call_two_approvals_second",
              state: "approval-requested",
              input: { color: "red" },
              approval: { id: "approval_two_approvals_second" }
            }
          ] as ChatMessage["parts"]
        }
      ]);

      const received = collectMessages(ws);
      const updates = () =>
        received.filter(
          (message) => message.type === MessageType.CF_AGENT_MESSAGE_UPDATED
        ).length;

      // The first approval leaves its sibling waiting: no continuation yet.
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_APPROVAL,
          toolCallId: "call_two_approvals_first",
          approved: true,
          autoContinue: true
        })
      );
      await vi.waitFor(() => expect(updates()).toBe(1), BOUNDS);

      // The tab asks to resume the continuation it waits for.
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST,
          probeId: "probe-two-approvals"
        })
      );
      await vi.waitFor(
        () =>
          expect(
            received.some(
              (message) => message.type === MessageType.CF_AGENT_STREAM_PENDING
            )
          ).toBe(true),
        BOUNDS
      );

      // The second approval completes the step and starts the continuation.
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_APPROVAL,
          toolCallId: "call_two_approvals_second",
          approved: true,
          autoContinue: true
        })
      );
      const resuming = (await waitForMessage(
        received,
        (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
      )) as { id: string; probeId?: string } | undefined;
      expect(resuming).toBeDefined();
      expect(resuming!.probeId).toBe("probe-two-approvals");

      // Nothing told the tab there was no continuation to wait for.
      expect(
        received.filter(
          (message) => message.type === MessageType.CF_AGENT_STREAM_RESUME_NONE
        )
      ).toEqual([]);

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_ACK,
          id: resuming!.id
        })
      );
      const done = await waitForMessage(
        received,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done === true
      );
      expect(done).toBeDefined();
    } finally {
      ws.close(1000);
    }
  });

  async function approveFirstOfTwo(room: string) {
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const agentStub = await getAgentByName(env.TestChatAgent, room);
    await agentStub.persistMessages([
      {
        id: "msg-two-approvals",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      },
      {
        id: "assistant-two-approvals",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-changeBackgroundColor",
            toolCallId: "call_two_approvals_first",
            state: "approval-requested",
            input: { color: "blue" },
            approval: { id: "approval_two_approvals_first" }
          },
          {
            type: "tool-changeBackgroundColor",
            toolCallId: "call_two_approvals_second",
            state: "approval-requested",
            input: { color: "red" },
            approval: { id: "approval_two_approvals_second" }
          }
        ] as ChatMessage["parts"]
      }
    ]);
    const received = collectMessages(ws);
    const approveFirst = () =>
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_APPROVAL,
          toolCallId: "call_two_approvals_first",
          approved: true,
          autoContinue: true
        })
      );
    approveFirst();
    await vi.waitFor(
      () =>
        expect(
          received.filter(
            (message) => message.type === MessageType.CF_AGENT_MESSAGE_UPDATED
          ).length
        ).toBe(1),
      BOUNDS
    );
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST,
        probeId: "probe-two-approvals"
      })
    );
    await vi.waitFor(
      () =>
        expect(
          received.some(
            (message) => message.type === MessageType.CF_AGENT_STREAM_PENDING
          )
        ).toBe(true),
      BOUNDS
    );
    return { ws, agentStub, received, approveFirst };
  }

  const resumeNoneFor = (received: unknown[], probeId: string) =>
    received.some(
      (message) =>
        (message as { type?: string }).type ===
          MessageType.CF_AGENT_STREAM_RESUME_NONE &&
        (message as { probeId?: string }).probeId === probeId
    );

  it("streams a new question from a tab waiting on a sibling approval without offering it to the wait (#4198)", async () => {
    const room = crypto.randomUUID();
    const { ws, agentStub, received } = await approveFirstOfTwo(room);
    try {
      const messages =
        (await agentStub.getPersistedMessages()) as ChatMessage[];
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-new-question",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                ...messages,
                {
                  id: "msg-new-question",
                  role: "user",
                  parts: [{ type: "text", text: "Something else" }]
                }
              ]
            })
          }
        })
      );
      const done = await waitForMessage(
        received,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.id === "req-new-question" &&
          message.done === true
      );
      expect(done).toBeDefined();
      // The wait learns its continuation is not coming; the question's
      // reply is not offered to it.
      expect(resumeNoneFor(received, "probe-two-approvals")).toBe(true);
      expect(
        received.some(
          (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
        )
      ).toBe(false);
    } finally {
      ws.close(1000);
    }
  });

  it("releases a tab waiting on a sibling approval when its continuation is stopped (#4198)", async () => {
    const room = crypto.randomUUID();
    const { ws, received } = await approveFirstOfTwo(room);
    try {
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
          continuation: true
        })
      );
      await vi.waitFor(
        () => expect(resumeNoneFor(received, "probe-two-approvals")).toBe(true),
        BOUNDS
      );
    } finally {
      ws.close(1000);
    }
  });

  it("keeps a tab waiting on a sibling approval when it sends its approval again (#4198)", async () => {
    const room = crypto.randomUUID();
    const { ws, received, approveFirst } = await approveFirstOfTwo(room);
    try {
      // The repeated approval changes nothing.
      approveFirst();
      // A resume request from the tab still waits.
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST,
          probeId: "probe-two-approvals-again"
        })
      );
      await vi.waitFor(
        () =>
          expect(
            received.filter(
              (message) => message.type === MessageType.CF_AGENT_STREAM_PENDING
            ).length
          ).toBe(2),
        BOUNDS
      );
      expect(
        received.some(
          (message) => message.type === MessageType.CF_AGENT_STREAM_RESUME_NONE
        )
      ).toBe(false);
    } finally {
      ws.close(1000);
    }
  });

  it("preserves reasoning-start before reasoning-delta during approval continuation (#1480)", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    try {
      const userMessage: ChatMessage = {
        id: "msg-issue-1480",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      };

      let resolveInitialDone: (value: boolean) => void;
      const initialDonePromise = new Promise<boolean>((res) => {
        resolveInitialDone = res;
      });
      const initialTimeout = setTimeout(() => resolveInitialDone(false), 3000);

      ws.addEventListener("message", function initialHandler(e: MessageEvent) {
        const data = JSON.parse(e.data as string);
        if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
          clearTimeout(initialTimeout);
          resolveInitialDone(true);
          ws.removeEventListener("message", initialHandler);
        }
      });

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-issue-1480-initial",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [userMessage],
              reasoningContinuation: true,
              delayContinuationChunks: true
            })
          }
        })
      );
      expect(await initialDonePromise).toBe(true);

      const agentStub = await getAgentByName(env.TestChatAgent, room);
      // persistMessages broadcasts the seeded chat (one reasoning part) to
      // this socket too; collect from before it, so it can be told apart
      // from the continuation's broadcast.
      const receivedMessages = collectMessages(ws);
      await agentStub.persistMessages([
        userMessage,
        {
          id: "assistant-issue-1480",
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "initial reasoning",
              state: "done"
            },
            {
              type: "tool-changeBackgroundColor",
              toolCallId: "call_issue_1480",
              state: "approval-requested",
              input: { color: "blue" },
              approval: { id: "approval_issue_1480" }
            }
          ] as ChatMessage["parts"]
        }
      ]);

      const isSeededChat = (message: Record<string, unknown>) =>
        message.type === MessageType.CF_AGENT_CHAT_MESSAGES &&
        (message.messages as ChatMessage[]).some(
          (stored) => stored.id === "assistant-issue-1480"
        );
      expect(
        await waitForMessage(receivedMessages, isSeededChat)
      ).toBeDefined();
      const seeded = receivedMessages.findIndex(isSeededChat);

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_APPROVAL,
          toolCallId: "call_issue_1480",
          approved: true,
          autoContinue: true
        })
      );

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST
        })
      );

      const resuming = (await waitForMessage(
        receivedMessages,
        (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
      )) as { id: string } | undefined;
      expect(resuming).toBeDefined();

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_STREAM_RESUME_ACK,
          id: resuming!.id
        })
      );

      const done = await waitForMessage(
        receivedMessages,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done === true
      );
      expect(done).toBeDefined();

      const chunkTypes = receivedMessages
        .filter(
          (message) =>
            message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
            typeof message.body === "string" &&
            message.body.length > 0
        )
        .map((message) => JSON.parse(message.body as string).type as string);

      const reasoningStartIndex = chunkTypes.indexOf("reasoning-start");
      const reasoningDeltaIndex = chunkTypes.indexOf("reasoning-delta");

      expect(reasoningStartIndex).toBeGreaterThanOrEqual(0);
      expect(reasoningDeltaIndex).toBeGreaterThan(reasoningStartIndex);

      const persistedMessagesBroadcast = (await waitForMessage(
        receivedMessages,
        (message) =>
          message.type === MessageType.CF_AGENT_CHAT_MESSAGES &&
          receivedMessages.indexOf(message) > seeded
      )) as { messages: ChatMessage[] } | undefined;
      expect(persistedMessagesBroadcast).toBeDefined();

      const persistedAssistant = persistedMessagesBroadcast!.messages.find(
        (message) => message.id === "assistant-issue-1480"
      );
      expect(persistedAssistant).toBeDefined();
      const reasoningParts = persistedAssistant!.parts.filter(
        (part) => part.type === "reasoning"
      );
      expect(reasoningParts).toHaveLength(2);
      expect(reasoningParts[0]).toMatchObject({
        text: "initial reasoning",
        state: "done"
      });
      expect(reasoningParts[1]).toMatchObject({
        text: "continuation reasoning",
        state: "done"
      });

      const persistedMessages =
        (await agentStub.getPersistedMessages()) as ChatMessage[];
      const storedAssistant = persistedMessages.find(
        (message) => message.id === "assistant-issue-1480"
      );
      expect(storedAssistant).toBeDefined();
      const storedReasoningParts = storedAssistant!.parts.filter(
        (part) => part.type === "reasoning"
      );
      expect(storedReasoningParts).toHaveLength(2);
      expect(storedReasoningParts[1]).toMatchObject({
        text: "continuation reasoning",
        state: "done"
      });
    } finally {
      ws.close(1000);
    }
  });

  it("persists reasoning during tool-result continuation without delayed chunks", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    try {
      const userMessage: ChatMessage = {
        id: "msg-tool-result-reasoning",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      };

      let resolveInitialDone: (value: boolean) => void;
      const initialDonePromise = new Promise<boolean>((res) => {
        resolveInitialDone = res;
      });
      const initialTimeout = setTimeout(() => resolveInitialDone(false), 3000);

      ws.addEventListener("message", function initialHandler(e: MessageEvent) {
        const data = JSON.parse(e.data as string);
        if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
          clearTimeout(initialTimeout);
          resolveInitialDone(true);
          ws.removeEventListener("message", initialHandler);
        }
      });

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-tool-result-reasoning-initial",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [userMessage],
              reasoningContinuation: true
            })
          }
        })
      );
      expect(await initialDonePromise).toBe(true);

      const agentStub = await getAgentByName(env.TestChatAgent, room);
      await agentStub.persistMessages([
        userMessage,
        {
          id: "assistant-tool-result-reasoning",
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              text: "initial reasoning",
              state: "done"
            },
            {
              type: "tool-changeBackgroundColor",
              toolCallId: "call_tool_result_reasoning",
              state: "input-available",
              input: { color: "blue" }
            }
          ] as ChatMessage["parts"]
        }
      ]);

      const receivedMessages = collectMessages(ws);

      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_tool_result_reasoning",
          toolName: "changeBackgroundColor",
          output: { success: true },
          autoContinue: true
        })
      );

      const done = await waitForMessage(
        receivedMessages,
        (message) =>
          message.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          message.done === true
      );
      expect(done).toBeDefined();

      const persistedMessages =
        (await agentStub.getPersistedMessages()) as ChatMessage[];
      const storedAssistant = persistedMessages.find(
        (message) => message.id === "assistant-tool-result-reasoning"
      );
      expect(storedAssistant).toBeDefined();
      const storedReasoningParts = storedAssistant!.parts.filter(
        (part) => part.type === "reasoning"
      );
      expect(storedReasoningParts).toHaveLength(2);
      expect(storedReasoningParts[0]).toMatchObject({
        text: "initial reasoning",
        state: "done"
      });
      expect(storedReasoningParts[1]).toMatchObject({
        text: "continuation reasoning",
        state: "done"
      });
    } finally {
      ws.close(1000);
    }
  });

  it("should send resume-none when an auto-continuation returns no body", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const userMessage: ChatMessage = {
      id: "msg-no-body",
      role: "user",
      parts: [{ type: "text", text: "Hello" }]
    };

    let initialResolvePromise: (value: boolean) => void;
    const initialDonePromise = new Promise<boolean>((res) => {
      initialResolvePromise = res;
    });

    const initialTimeout = setTimeout(() => initialResolvePromise(false), 3000);

    ws.addEventListener("message", function initialHandler(e: MessageEvent) {
      const data = JSON.parse(e.data as string);
      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(initialTimeout);
        initialResolvePromise(true);
        ws.removeEventListener("message", initialHandler);
      }
    });

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req-no-body",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [userMessage],
            delayMs: 1000,
            emptyContinuationResponse: true
          })
        }
      })
    );

    const initialDone = await initialDonePromise;
    expect(initialDone).toBe(true);

    const agentStub = await getAgentByName(env.TestChatAgent, room);
    await agentStub.persistMessages([
      userMessage,
      {
        id: "assistant-no-body",
        role: "assistant",
        parts: [
          {
            type: "tool-changeBackgroundColor",
            toolCallId: "call_no_body_resume",
            state: "input-available",
            input: { color: "blue" }
          }
        ] as ChatMessage["parts"]
      }
    ]);

    const receivedMessages: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      receivedMessages.push(JSON.parse(e.data as string));
    });

    await agentStub.holdNextModelCallForTest();
    onTestFinished(() => agentStub.releaseModelCallForTest());
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_RESULT,
        toolCallId: "call_no_body_resume",
        toolName: "changeBackgroundColor",
        output: { success: true },
        autoContinue: true
      })
    );

    // The continuation is held inside its model call, so the resume request
    // lands in its pre-stream window and is told to wait.
    await vi.waitFor(async () => {
      expect(await agentStub.isModelCallHeldForTest()).toBe(true);
    }, BOUNDS);

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST
      })
    );
    await vi.waitFor(() => {
      expect(
        receivedMessages.some(
          (message) => message.type === MessageType.CF_AGENT_STREAM_PENDING
        )
      ).toBe(true);
    }, BOUNDS);

    await agentStub.releaseModelCallForTest();

    const waitForMessage = async (
      predicate: (message: Record<string, unknown>) => boolean,
      timeoutMs = 3000
    ) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const match = receivedMessages.find(predicate);
        if (match) {
          return match;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return undefined;
    };

    const noneMessage = await waitForMessage(
      (message) => message.type === MessageType.CF_AGENT_STREAM_RESUME_NONE
    );
    expect(noneMessage).toBeDefined();

    const resumingMessage = receivedMessages.find(
      (message) => message.type === MessageType.CF_AGENT_STREAM_RESUMING
    );
    expect(resumingMessage).toBeUndefined();

    ws.close(1000);
  });

  it("clears queued auto-continuation state after a continuation stream error", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const agentStub = await getAgentByName(env.TestChatAgent, room);

    try {
      await agentStub.setTestBody({
        continuationStreamError: "Continuation stream failed",
        continuationStreamErrorDelayMs: 250
      });

      await agentStub.persistMessages([
        {
          id: "user-stream-error",
          role: "user",
          parts: [{ type: "text", text: "Run tools" }]
        },
        {
          id: "assistant-stream-error",
          role: "assistant",
          parts: [
            {
              type: "tool-firstTool",
              toolCallId: "call_first_stream_error",
              state: "input-available",
              input: {}
            },
            {
              type: "tool-secondTool",
              toolCallId: "call_second_stream_error",
              state: "input-available",
              input: {}
            }
          ] as ChatMessage["parts"]
        }
      ]);

      // Parallel tool calls in one step: both results must arrive before the
      // continuation runs (#1649). The first alone must NOT start a turn.
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_first_stream_error",
          toolName: "firstTool",
          output: { ok: true },
          autoContinue: true
        })
      );
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_second_stream_error",
          toolName: "secondTool",
          output: { ok: true },
          autoContinue: true
        })
      );

      // The single continuation becomes active (its error stream is delayed
      // 250ms) once the batch is complete.
      let activeContinuation:
        | Awaited<ReturnType<typeof agentStub.getContinuationStateForTest>>
        | undefined;
      const start = Date.now();
      while (Date.now() - start < 3000) {
        const state = await agentStub.getContinuationStateForTest();
        if (state.activeRequestId !== null) {
          activeContinuation = state;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(activeContinuation).toBeDefined();

      await agentStub.waitForIdleForTest();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await agentStub.waitForIdleForTest();

      expect(
        await agentStub.getTurnOutcomeForTest(
          activeContinuation!.activeRequestId!
        )
      ).toBe("error");
      expect(await agentStub.getChatMessageCallCountForTest()).toBe(1);
      expect(await agentStub.getContinuationStateForTest()).toEqual({
        hasPending: false,
        hasNext: false,
        activeRequestId: null,
        activeConnectionId: null
      });
    } finally {
      ws.close(1000);
    }
  });

  it("parks a parallel-batch continuation indefinitely when a sibling never arrives, then fires once it lands (#1650)", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const agentStub = await getAgentByName(env.TestChatAgent, room);

    try {
      await agentStub.persistMessages([
        {
          id: "user-park-barrier",
          role: "user",
          parts: [{ type: "text", text: "Run two tools" }]
        },
        {
          id: "assistant-park-barrier",
          role: "assistant",
          parts: [
            {
              type: "tool-firstTool",
              toolCallId: "call_first_park",
              state: "input-available",
              input: {}
            },
            {
              type: "tool-secondTool",
              toolCallId: "call_second_park",
              state: "input-available",
              input: {}
            }
          ] as ChatMessage["parts"]
        }
      ]);

      // Only the FIRST of two parallel results arrives. The batch stays
      // incomplete, so the event-driven barrier (#1650) must PARK the
      // continuation — the old fixed 60s force-continue is gone — and must run
      // NO inference and spend NO budget while it waits for the sibling.
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_first_park",
          toolName: "firstTool",
          output: { ok: true },
          autoContinue: true
        })
      );

      // Wait well past the coalesce window (50ms) AND the barrier drain so the
      // barrier has decided to park, then assert it parked rather than fired.
      await new Promise((resolve) => setTimeout(resolve, 500));

      const parked = await agentStub.getContinuationStateForTest();
      // It never entered a turn (no force-continue). It stays armed: the
      // sibling's answer below fires exactly one continuation.
      expect(parked.activeRequestId).toBeNull();
      // Budget-free: no continuation inference ran while parked.
      expect(await agentStub.getChatMessageCallCountForTest()).toBe(0);
      // The unanswered sibling is a pending interaction — the same on-disk
      // signature a HITL/client-tool park leaves, which is what makes a
      // deploy/crash mid-park recover (park `skipped`) rather than terminalize.
      expect(await agentStub.hasPendingInteractionForTest()).toBe(true);

      // The missing sibling lands → the batch completes → the parked
      // continuation re-arms and fires exactly one continuation turn.
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_second_park",
          toolName: "secondTool",
          output: { ok: true },
          autoContinue: true
        })
      );

      // The result arrives over the socket: wait for the turn it starts.
      await vi.waitFor(async () => {
        expect(await agentStub.getChatMessageCallCountForTest()).toBe(1);
      });
      await agentStub.waitForIdleForTest();

      expect(await agentStub.getChatMessageCallCountForTest()).toBe(1);
      expect(await agentStub.getContinuationStateForTest()).toEqual({
        hasPending: false,
        hasNext: false,
        activeRequestId: null,
        activeConnectionId: null
      });
    } finally {
      ws.close(1000);
    }
  });

  it("should clear stored client tools when chat is cleared", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    // Send initial request with client tools to store them
    let resolvePromise: (value: boolean) => void;
    const donePromise = new Promise<boolean>((res) => {
      resolvePromise = res;
    });

    const timeout = setTimeout(() => resolvePromise(false), 2000);

    ws.addEventListener("message", function handler(e: MessageEvent) {
      const data = JSON.parse(e.data as string);
      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(timeout);
        resolvePromise(true);
        ws.removeEventListener("message", handler);
      }
    });

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req1",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "msg1",
                role: "user",
                parts: [{ type: "text", text: "Hi" }]
              }
            ],
            clientTools: [{ name: "testTool", description: "Test" }]
          })
        }
      })
    );

    const done = await donePromise;
    expect(done).toBe(true);

    // Clear chat
    ws.send(JSON.stringify({ type: MessageType.CF_AGENT_CHAT_CLEAR }));
    await waitUntilHandled(agentStub, MessageType.CF_AGENT_CHAT_CLEAR, 1);

    // Persist a tool call and trigger continuation
    await agentStub.persistMessages([
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Execute tool" }]
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "tool-testTool",
            toolCallId: "call_after_clear",
            state: "input-available",
            input: {}
          }
        ] as ChatMessage["parts"]
      }
    ]);

    await agentStub.clearCapturedContext();

    const callsBefore = await agentStub.getChatMessageCallCountForTest();
    ws.send(
      JSON.stringify({
        type: "cf_agent_tool_result",
        toolCallId: "call_after_clear",
        toolName: "testTool",
        output: { success: true },
        autoContinue: true
      })
    );

    await waitUntilHandled(agentStub, "cf_agent_tool_result", 1);
    // The continuation has reached the model.
    const deadline = Date.now() + 3000;
    while ((await agentStub.getChatMessageCallCountForTest()) <= callsBefore) {
      if (Date.now() > deadline) throw new Error("No continuation ran");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Client tools should be undefined after chat clear
    const continuationClientTools = await agentStub.getCapturedClientTools();
    expect(continuationClientTools).toBeUndefined();

    ws.close(1000);
  });

  it("sends STREAM_RESUME_NONE when chat clear cancels a pending tool continuation", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const userMessage: ChatMessage = {
      id: "msg-clear-pending",
      role: "user",
      parts: [{ type: "text", text: "Hello" }]
    };

    let initialResolvePromise: (value: boolean) => void;
    const initialDonePromise = new Promise<boolean>((res) => {
      initialResolvePromise = res;
    });

    const initialTimeout = setTimeout(() => initialResolvePromise(false), 3000);

    ws.addEventListener("message", function initialHandler(e: MessageEvent) {
      const data = JSON.parse(e.data as string);
      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(initialTimeout);
        initialResolvePromise(true);
        ws.removeEventListener("message", initialHandler);
      }
    });

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req-clear-pending",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMessage], delayMs: 1000 })
        }
      })
    );

    const initialDone = await initialDonePromise;
    expect(initialDone).toBe(true);

    const agentStub = await getAgentByName(env.TestChatAgent, room);
    await agentStub.persistMessages([
      userMessage,
      {
        id: "assistant-clear-pending",
        role: "assistant",
        parts: [
          {
            type: "tool-changeBackgroundColor",
            toolCallId: "call_clear_pending_resume",
            state: "input-available",
            input: { color: "blue" }
          }
        ] as ChatMessage["parts"]
      }
    ]);

    const receivedMessages: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      receivedMessages.push(JSON.parse(e.data as string));
    });

    await agentStub.holdNextModelCallForTest();
    onTestFinished(() => agentStub.releaseModelCallForTest());
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_RESULT,
        toolCallId: "call_clear_pending_resume",
        toolName: "changeBackgroundColor",
        output: { success: true },
        autoContinue: true
      })
    );

    // The continuation is held inside its model call, so the resume request
    // lands in its pre-stream window and is told to wait.
    await vi.waitFor(async () => {
      expect(await agentStub.isModelCallHeldForTest()).toBe(true);
    }, BOUNDS);

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST
      })
    );
    await vi.waitFor(() => {
      expect(
        receivedMessages.some(
          (message) => message.type === MessageType.CF_AGENT_STREAM_PENDING
        )
      ).toBe(true);
    }, BOUNDS);

    ws.send(JSON.stringify({ type: MessageType.CF_AGENT_CHAT_CLEAR }));

    const waitForMessage = async (
      predicate: (message: Record<string, unknown>) => boolean,
      timeoutMs = 3000
    ) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const match = receivedMessages.find(predicate);
        if (match) {
          return match;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return undefined;
    };

    const noneMessage = await waitForMessage(
      (message) => message.type === MessageType.CF_AGENT_STREAM_RESUME_NONE
    );
    expect(noneMessage).toBeDefined();

    ws.close(1000);
  });

  it("should clear stored client tools when new request has no client tools", async () => {
    const room = crypto.randomUUID();
    const { ws } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    const agentStub = await getAgentByName(env.TestChatAgent, room);

    // Send first request WITH client tools
    let resolvePromise: (value: boolean) => void;
    let donePromise = new Promise<boolean>((res) => {
      resolvePromise = res;
    });
    let timeout = setTimeout(() => resolvePromise(false), 2000);

    const handler1 = (e: MessageEvent) => {
      const data = JSON.parse(e.data as string);
      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(timeout);
        resolvePromise(true);
      }
    };
    ws.addEventListener("message", handler1);

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req1",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "msg1",
                role: "user",
                parts: [{ type: "text", text: "Hi" }]
              }
            ],
            clientTools: [{ name: "testTool", description: "Test" }]
          })
        }
      })
    );

    let done = await donePromise;
    expect(done).toBe(true);
    ws.removeEventListener("message", handler1);

    // Captured before the done frame.
    let capturedTools = await agentStub.getCapturedClientTools();
    expect(capturedTools).toHaveLength(1);

    // Send second request WITHOUT client tools
    donePromise = new Promise<boolean>((res) => {
      resolvePromise = res;
    });
    timeout = setTimeout(() => resolvePromise(false), 2000);

    const handler2 = (e: MessageEvent) => {
      const data = JSON.parse(e.data as string);
      if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
        clearTimeout(timeout);
        resolvePromise(true);
      }
    };
    ws.addEventListener("message", handler2);

    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "req2",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "msg1",
                role: "user",
                parts: [{ type: "text", text: "Hi" }]
              },
              {
                id: "msg2",
                role: "user",
                parts: [{ type: "text", text: "Again" }]
              }
            ]
            // No clientTools
          })
        }
      })
    );

    done = await donePromise;
    expect(done).toBe(true);
    ws.removeEventListener("message", handler2);

    capturedTools = await agentStub.getCapturedClientTools();
    expect(capturedTools).toBeUndefined();

    ws.close(1000);
  });

  it("strips messageId from continuation start chunks to prevent duplicate assistant messages (#1229)", async () => {
    const room = crypto.randomUUID();
    const { ws: wsA } = await connectChatWS(`/agents/test-chat-agent/${room}`);
    const { ws: wsB } = await connectChatWS(`/agents/test-chat-agent/${room}`);

    try {
      const userMessage: ChatMessage = {
        id: "msg-strip-msgid",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      };

      // Send an initial request with sseWithMessageId so the stored body
      // makes the continuation return an SSE response whose start chunk
      // includes a messageId (simulating real AI SDK streamText output).
      let resolveInitialDone: (value: boolean) => void;
      const initialDonePromise = new Promise<boolean>((res) => {
        resolveInitialDone = res;
      });

      const initialTimeout = setTimeout(() => resolveInitialDone(false), 3000);

      wsA.addEventListener("message", function initialHandler(e: MessageEvent) {
        const data = JSON.parse(e.data as string);
        if (data.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE && data.done) {
          clearTimeout(initialTimeout);
          resolveInitialDone(true);
          wsA.removeEventListener("message", initialHandler);
        }
      });

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-strip-msgid",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [userMessage],
              sseWithMessageId: true
            })
          }
        })
      );

      const initialDone = await initialDonePromise;
      expect(initialDone).toBe(true);

      const agentStub = await getAgentByName(env.TestChatAgent, room);
      const toolCallId = "call_strip_msgid";

      await agentStub.persistMessages([
        userMessage,
        {
          id: "assistant-strip-msgid",
          role: "assistant",
          parts: [
            {
              type: "tool-changeBackgroundColor",
              toolCallId,
              state: "input-available",
              input: { color: "red" }
            }
          ] as ChatMessage["parts"]
        }
      ]);

      // Use connection B to passively receive broadcast chunks.
      // Connection A (the originator) is excluded from live broadcasts
      // until it completes the resume handshake; B receives them directly.
      const receivedMessagesB = collectMessages(wsB);

      wsA.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId,
          toolName: "changeBackgroundColor",
          output: { success: true },
          autoContinue: true
        })
      );

      // Connection B gets RESUME_NONE (it didn't initiate the tool result)
      // and then receives broadcast chunks directly.
      await waitForMessage(
        receivedMessagesB,
        (msg) =>
          msg.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          msg.done === true
      );

      const continuationChunks = receivedMessagesB.filter(
        (msg) =>
          msg.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          msg.continuation === true
      );
      expect(continuationChunks.length).toBeGreaterThan(0);

      const startChunks = continuationChunks.filter((msg) => {
        if (!msg.body || typeof msg.body !== "string") return false;
        try {
          const parsed = JSON.parse(msg.body as string);
          return parsed.type === "start";
        } catch {
          return false;
        }
      });

      expect(startChunks.length).toBeGreaterThan(0);

      for (const chunk of startChunks) {
        const parsed = JSON.parse(chunk.body as string);
        expect(parsed.messageId).toBeUndefined();
      }
    } finally {
      wsA.close(1000);
      wsB.close(1000);
    }
  });
});
