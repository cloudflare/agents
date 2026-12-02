import { env, exports } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import type { UIMessage } from "ai";
import { Think, type ChatResponseResult } from "../think";

/** Whether this run is the class Think (not the harness-backed one). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

const MSG_CHAT_REQUEST = "cf_agent_use_chat_request";
const MSG_CHAT_RESPONSE = "cf_agent_use_chat_response";
const MSG_CHAT_CLEAR = "cf_agent_chat_clear";
const MSG_TOOL_RESULT = "cf_agent_tool_result";
const MSG_TOOL_APPROVAL = "cf_agent_tool_approval";
const MSG_MESSAGE_UPDATED = "cf_agent_message_updated";
const MSG_STREAM_RESUME_REQUEST = "cf_agent_stream_resume_request";
const MSG_STREAM_RESUME_NONE = "cf_agent_stream_resume_none";
const MSG_STREAM_RESUMING = "cf_agent_stream_resuming";
const MSG_STREAM_PENDING = "cf_agent_stream_pending";

// ── Helpers ──────────────────────────────────────────────────────

async function freshAgent(name?: string) {
  return getAgentByName(env.ThinkClientToolsAgent, name ?? crypto.randomUUID());
}

async function connectWS(room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-client-tools-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  expect(ws).toBeDefined();
  ws.accept();
  return { ws };
}

function collectMessages(
  ws: WebSocket,
  count: number,
  timeout = 3000
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve) => {
    const messages: Array<Record<string, unknown>> = [];
    const timer = setTimeout(() => resolve(messages), timeout);
    const handler = (e: MessageEvent) => {
      try {
        messages.push(JSON.parse(e.data as string) as Record<string, unknown>);
        if (messages.length >= count) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          resolve(messages);
        }
      } catch {
        // ignore
      }
    };
    ws.addEventListener("message", handler);
  });
}

function waitForDone(
  ws: WebSocket,
  timeout = 10000
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    const timer = setTimeout(
      () => reject(new Error("Timeout waiting for done")),
      timeout
    );
    const handler = (e: MessageEvent) => {
      try {
        const msg = JSON.parse(e.data as string) as Record<string, unknown>;
        messages.push(msg);
        if (msg.type === MSG_CHAT_RESPONSE && msg.done === true) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          resolve(messages);
        }
      } catch {
        // ignore
      }
    };
    ws.addEventListener("message", handler);
  });
}

function waitForDoneId(
  ws: WebSocket,
  requestId: string,
  timeout = 10000
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    const timer = setTimeout(
      () => reject(new Error(`Timeout waiting for done: ${requestId}`)),
      timeout
    );
    const handler = (e: MessageEvent) => {
      try {
        const msg = JSON.parse(e.data as string) as Record<string, unknown>;
        messages.push(msg);
        if (
          msg.type === MSG_CHAT_RESPONSE &&
          msg.id === requestId &&
          msg.done === true
        ) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          resolve(messages);
        }
      } catch {
        // ignore
      }
    };
    ws.addEventListener("message", handler);
  });
}

function waitForMessageOfType(
  ws: WebSocket,
  type: string,
  timeout = 3000
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timeout waiting for ${type}`)),
      timeout
    );
    const handler = (e: MessageEvent) => {
      try {
        const msg = JSON.parse(e.data as string) as Record<string, unknown>;
        if (msg.type === type) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          resolve(msg);
        }
      } catch {
        // ignore
      }
    };
    ws.addEventListener("message", handler);
  });
}

function sendChatRequest(
  ws: WebSocket,
  messages: UIMessage[],
  extra?: Record<string, unknown>
) {
  const id = crypto.randomUUID();
  ws.send(
    JSON.stringify({
      type: MSG_CHAT_REQUEST,
      id,
      init: {
        method: "POST",
        body: JSON.stringify({ messages, ...extra })
      }
    })
  );
  return id;
}

function makeUserMessage(text: string): UIMessage {
  return {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text }]
  };
}

function makeToolMessage(
  toolCallId: string,
  toolName: string,
  state: string,
  extra?: Record<string, unknown>
): UIMessage {
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    parts: [
      {
        type: `tool-${toolName}`,
        toolCallId,
        toolName,
        state,
        input: { action: "test" },
        ...extra
      } as unknown as UIMessage["parts"][number]
    ]
  };
}

/**
 * Wait until the agent has finished handling `count` socket messages of
 * `type`, and any tool result or approval they queued has been applied (the
 * chat protocol starts that apply without awaiting it): the event a test
 * waits for after it sends one, not a time.
 */
/**
 * What a tab has seen of the live reply's tool calls: a result the server
 * applied, or else each call's latest streamed state while the reply's
 * stream is open (undefined once it ends).
 */
function watchToolFrames(ws: WebSocket): {
  state(toolCallId: string): string | undefined;
  open(): boolean;
} {
  const states = new Map<string, string>();
  const applied = new Map<string, string>();
  let open = false;
  ws.addEventListener("message", (event: MessageEvent) => {
    const frame = JSON.parse(event.data as string) as {
      type?: string;
      body?: string;
      done?: boolean;
    };
    // A result the server applied to the reply, mid-stream or after it.
    if (frame.type === MSG_MESSAGE_UPDATED) {
      const message = (frame as { message?: UIMessage }).message;
      for (const part of (message?.parts ?? []) as Array<{
        toolCallId?: string;
        state?: string;
      }>) {
        if (part.toolCallId && part.state?.startsWith("output-")) {
          applied.set(part.toolCallId, part.state);
        }
      }
      return;
    }
    if (frame.type !== MSG_CHAT_RESPONSE) return;
    if (frame.done) {
      open = false;
      states.clear();
      return;
    }
    open = true;
    if (!frame.body) return;
    const chunk = JSON.parse(frame.body) as {
      type?: string;
      toolCallId?: string;
    };
    if (!chunk.toolCallId) return;
    if (chunk.type === "tool-input-available") {
      states.set(chunk.toolCallId, "input-available");
    } else if (chunk.type === "tool-output-available") {
      states.set(chunk.toolCallId, "output-available");
    } else if (chunk.type === "tool-output-error") {
      states.set(chunk.toolCallId, "output-error");
    }
  });
  return {
    state: (toolCallId) =>
      applied.get(toolCallId) ?? (open ? states.get(toolCallId) : undefined),
    open: () => open
  };
}

async function handled(
  agent: {
    handledMessageCountForTest(type: string): Promise<number>;
    hasPendingInteractionForTest(): Promise<boolean>;
    readsClassStateForTest(): Promise<boolean>;
  },
  type: string,
  count = 1
): Promise<void> {
  // The class applies an answer after its handler returns, and says when
  // (its pending interaction). The harness-backed Think has no such state
  // to read: there this knows only that the handler returned.
  const classState = await agent.readsClassStateForTest();
  await waitUntil(
    async () =>
      (await agent.handledMessageCountForTest(type)) >= count &&
      !(classState && (await agent.hasPendingInteractionForTest())),
    5000,
    10
  );
}

/**
 * Wait until no interaction is being applied, no turn runs and no
 * continuation waits: the state a test reads
 * after a reply's done frame, once the turn has also finished its writes.
 * A reply that waits on a client tool counts as settled.
 */
async function settled(agent: {
  isChatTurnActiveForTest(): Promise<boolean>;
  pendingContinuationRequestIdForTest(): Promise<string | null>;
  hasPendingInteractionForTest(): Promise<boolean>;
  readsClassStateForTest(): Promise<boolean>;
  getMessages(): Promise<unknown>;
  waitUntilStableForTest(options: { timeout: number }): Promise<boolean>;
}): Promise<void> {
  // The class's own state, where there is one to read; the running turn is
  // public on both.
  const classState = await agent.readsClassStateForTest();
  await waitUntil(
    async () =>
      !(await agent.isChatTurnActiveForTest()) &&
      !(
        classState &&
        ((await agent.hasPendingInteractionForTest()) ||
          (await agent.pendingContinuationRequestIdForTest()) !== null)
      ),
    8000
  );
  // A continuation that is still to start, on either Think: the public
  // wait. A reply that waits on a client is never stable, so it is not
  // asked.
  const last = ((await agent.getMessages()) as UIMessage[]).at(-1);
  const waitsOnClient = last?.parts.some(
    (part) =>
      "state" in part &&
      (part.state === "input-available" || part.state === "approval-requested")
  );
  if (
    !waitsOnClient &&
    !(await agent.waitUntilStableForTest({ timeout: 5000 }))
  ) {
    throw new Error("the agent was not stable within 5 s");
  }
}

/**
 * Wait until an incomplete parallel batch is parked: its continuation waits
 * for the missing results with no coalesce timer armed, no drain running and
 * no turn active. Nothing can continue from there without a new result.
 *
 * On the harness-backed Think this only knows that no turn runs, so a check
 * right after it can come before a continuation that is still to start.
 * Every test that uses it also counts the continuations at its end, after
 * `settled()`: one that started too early shows there as a second one.
 */
async function batchParked(agent: {
  batchParkedForTest(): Promise<boolean>;
}): Promise<void> {
  await waitUntil(() => agent.batchParkedForTest(), 8000);
}

/**
 * On the class: wait until the batch is parked, then run `check` (nothing
 * has continued so far). The harness-backed Think has no parked state to
 * read, so there `check` is not run: each test that uses this also counts
 * the continuations at its end, after `settled()`, and one that started
 * too early shows there as a second one.
 */
async function whileParked(
  agent: {
    batchParkedForTest(): Promise<boolean>;
    readsClassStateForTest(): Promise<boolean>;
  },
  check: () => Promise<void>
): Promise<void> {
  if (!(await agent.readsClassStateForTest())) return;
  await batchParked(agent);
  await check();
}

/** Wait until `count` chat turns wait in the agent's queue. */
async function queued(
  agent: { queuedChatTurnsForTest(): Promise<number> },
  count = 1
): Promise<void> {
  await waitUntil(
    async () => (await agent.queuedChatTurnsForTest()) >= count,
    5000,
    10
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
  intervalMs = 25
) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) {
      return;
    }

    await delay(intervalMs);
  }

  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function waitForActiveTurn(
  agent: { isChatTurnActiveForTest(): Promise<boolean> | boolean },
  timeoutMs = 4000
) {
  await waitUntil(() => agent.isChatTurnActiveForTest(), timeoutMs);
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

// ── Tool result application ──────────────────────────────────────

describe("Think — tool result application", () => {
  it("updates tool part to output-available", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-result-1";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "result data"
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const assistantMsg = messages.find((m) => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    const toolPart = assistantMsg!.parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-available");
    expect(toolPart.output).toBe("result data");

    await closeWS(ws);
  });

  it("sets output-error state with errorText", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-error-1";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: null,
        state: "output-error",
        errorText: "Something went wrong"
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-error");
    expect(toolPart.errorText).toBe("Something went wrong");

    await closeWS(ws);
  });

  it("uses default errorText when omitted", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-default-err";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: null,
        state: "output-error"
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-error");
    expect(toolPart.errorText).toBe("Tool execution denied by user");

    await closeWS(ws);
  });

  it("does NOT update tool in output-available state", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-already-done";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "output-available", {
        output: "original"
      })
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "overwrite attempt"
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.output).toBe("original");

    await closeWS(ws);
  });

  it("does NOT update tool in output-denied state", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-denied";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "output-denied")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "should not apply"
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-denied");

    await closeWS(ws);
  });

  it("lets a tab's tool with the name of a server tool replace it for that turn: the tab's tool is called, the server's is not, and its approval policy does not apply", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // The model calls `updateTrigger`: a server tool that needs approval
    // and counts its runs.
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const callOf = async () =>
      ((await agent.getMessages()) as UIMessage[])
        .flatMap((message) => message.parts)
        .filter(
          (part) =>
            "toolCallId" in part &&
            (part as { type?: string }).type === "tool-updateTrigger"
        )
        .at(-1) as Record<string, unknown> | undefined;

    // The tab declares a tool of that name: for this turn it is the tab's.
    const done = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")], {
      clientTools: [{ name: "updateTrigger", description: "The tab's own" }]
    });
    const frames = await done;
    // No approval is asked: the server tool's policy is not the tab's.
    expect(
      frames.some(
        (frame) =>
          typeof frame.body === "string" &&
          frame.body.includes('"tool-approval-request"')
      )
    ).toBe(false);
    // The call waits for the tab, and the server's executor has not run.
    expect((await callOf())?.state).toBe("input-available");
    expect(await agent.getServerApprovalToolExecutions()).toBe(0);

    // The tab answers its call, as it answers any client tool's.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: (await callOf())?.toolCallId,
        toolName: "updateTrigger",
        output: "done by the tab"
      })
    );
    await handled(agent, MSG_TOOL_RESULT);
    expect(await callOf()).toMatchObject({
      state: "output-available",
      output: "done by the tab"
    });
    expect(await agent.getServerApprovalToolExecutions()).toBe(0);

    await closeWS(ws);
  });

  // The class Think shows the earlier result through the server tool's
  // formatter, which throws on it, and every later turn fails: fixed for
  // the harness-backed Think, which the class becomes.
  it.skipIf(classThink)(
    "answers a later turn after the tab stops declaring a tool it had under a server tool's name: its earlier result is shown as it gave it",
    async () => {
      const room = crypto.randomUUID();
      const agent = await freshAgent(room);
      await agent.setServerApprovalToolMode(true);
      const { ws } = await connectWS(room);
      await collectMessages(ws, 3);

      // The tab's `updateTrigger` takes the call, and answers it with a
      // result the server tool's own formatter cannot read.
      const asked = waitForDone(ws, 15000);
      sendChatRequest(ws, [makeUserMessage("update my trigger")], {
        clientTools: [{ name: "updateTrigger", description: "The tab's own" }]
      });
      await asked;
      const call = ((await agent.getMessages()) as UIMessage[])
        .flatMap((message) => message.parts)
        .find(
          (part) => (part as { type?: string }).type === "tool-updateTrigger"
        ) as { toolCallId: string } | undefined;
      const continued = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: call?.toolCallId,
          toolName: "updateTrigger",
          output: null,
          autoContinue: true
        })
      );
      await continued;

      // A later request without the declaration: the server tool is back.
      const later = waitForDone(ws, 15000);
      sendChatRequest(ws, [makeUserMessage("and again")], { clientTools: [] });
      const frames = await later;
      expect(frames.filter((frame) => frame.error === true)).toEqual([]);
      const roles = ((await agent.getMessages()) as UIMessage[]).map(
        (message) => message.role
      );
      expect(roles.at(-1)).toBe("assistant");
      expect(await agent.getServerApprovalToolExecutions()).toBe(0);
      await closeWS(ws);
    }
  );

  it("still takes the tab's answer for a call left waiting on it under the name of a server tool", async () => {
    // A call an earlier version left for the tab (its client tool had the
    // name of a server tool, which that version let it shadow): it is not
    // run by the server now, and the tab's answer still settles it.
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage("tc-shadowed", "updateTrigger", "input-available")
    ]);
    const before = (await agent.getMessages()) as UIMessage[];
    const waiting = before.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(waiting.state).toBe("input-available");

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-shadowed",
        toolName: "updateTrigger",
        output: "answered by the tab"
      })
    );
    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const part = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(part).toMatchObject({
      state: "output-available",
      output: "answered by the tab"
    });
    await closeWS(ws);
  });

  it("applies to tool in approval-requested state", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-approval-req";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "approval-requested")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "approved result"
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-available");
    expect(toolPart.output).toBe("approved result");

    await closeWS(ws);
  });

  it("applies to tool in approval-responded state", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-approval-resp";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "approval-responded")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "post-approval result"
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-available");

    await closeWS(ws);
  });
});

// ── Tool approval ────────────────────────────────────────────────

describe("Think — tool approval", () => {
  it("approved=true transitions to approval-responded", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-approve";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "approval-requested")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId,
        approved: true
      })
    );

    await handled(agent, MSG_TOOL_APPROVAL);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("approval-responded");

    await closeWS(ws);
  });

  it("approved=false transitions to output-denied", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-reject";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "approval-requested")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId,
        approved: false
      })
    );

    await handled(agent, MSG_TOOL_APPROVAL);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-denied");

    await closeWS(ws);
  });

  it("non-existent toolCallId is a no-op", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage("tc-real", "client_action", "input-available")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-nonexistent",
        approved: true
      })
    );

    await handled(agent, MSG_TOOL_APPROVAL);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("input-available");

    await closeWS(ws);
  });

  it("does NOT update tool in output-available state", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-already-available";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "output-available", {
        output: "done"
      })
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId,
        approved: true
      })
    );

    await handled(agent, MSG_TOOL_APPROVAL);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-available");

    await closeWS(ws);
  });

  it("preserves approval data", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-preserve";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "approval-requested", {
        approval: { id: "approval-123" }
      })
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId,
        approved: true
      })
    );

    await handled(agent, MSG_TOOL_APPROVAL);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("approval-responded");
    const approval = toolPart.approval as Record<string, unknown>;
    expect(approval.id).toBe("approval-123");
    expect(approval.approved).toBe(true);

    await closeWS(ws);
  });
});

describe("Think — a call to a tool the client sent", () => {
  it("waits on a call to a tool the client sent in its request", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await waitUntil(async () => !(await agent.isChatTurnActiveForTest()), 5000);
    // The reply ends on the client tool's call: the client answers it.
    expect(await agent.waitsOnClientForTest()).toBe(true);
    await closeWS(ws);
  });

  it("still waits on it after a restart, before any new turn", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await waitUntil(async () => !(await agent.isChatTurnActiveForTest()), 5000);
    await closeWS(ws);
    await agent.resetIsolateForTest().catch(() => {});
    // A new isolate, with no turn run since: what the last turn recorded.
    expect(await (await freshAgent(room)).waitsOnClientForTest()).toBe(true);
  });
});

describe("Think — a client tool's call while its reply streams", () => {
  /** Resolve once the socket has carried the client tool's call. */
  function callStreamed(ws: WebSocket): Promise<void> {
    return new Promise((resolve) => {
      const handler = (e: MessageEvent) => {
        if (String(e.data).includes("tool-input-available")) {
          ws.removeEventListener("message", handler);
          resolve();
        }
      };
      ws.addEventListener("message", handler);
    });
  }

  async function heldReply() {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setSlowClientToolStreamMode(true, 25, 40);
    // The reply stays open after its tool call until the test releases it.
    await agent.holdSlowClientToolStreamForTest();
    onTestFinished(() => agent.releaseSlowClientToolStreamForTest());
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const streamed = callStreamed(ws);
    const requestId = sendChatRequest(ws, [makeUserMessage("do the thing")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    const done = waitForDoneId(ws, requestId, 10000);
    await streamed;
    return { agent, ws, done };
  }

  it("waits on it before the reply is stored", async () => {
    const { agent, ws, done } = await heldReply();
    expect(await agent.waitsOnClientForTest()).toBe(true);
    await agent.releaseSlowClientToolStreamForTest();
    await done;
    await closeWS(ws);
  });
});

// ── Auto-continuation ────────────────────────────────────────────

describe("Think — auto-continuation", () => {
  it("autoContinue: true triggers continuation", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Send initial chat that produces a tool call
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;

    await settled(agent);

    // Now send tool result with autoContinue
    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await continuationDone;

    await settled(agent);
    const messages = (await agent.getMessages()) as UIMessage[];
    // Should have user + assistant (with tool) + continuation assistant
    expect(messages.length).toBeGreaterThanOrEqual(2);
    const lastAssistant = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");
    expect(lastAssistant).toBeDefined();

    await closeWS(ws);
  });

  it("without autoContinue, no continuation", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-no-continue";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "result"
      })
    );

    // Once the result is handled and nothing runs, no continuation started.
    await handled(agent, MSG_TOOL_RESULT);
    await settled(agent);
    const messages = (await agent.getMessages()) as UIMessage[];
    // Should still be 2 messages (user + original assistant)
    expect(messages).toHaveLength(2);
    // One reply is one message on the harness-backed Think, so the count
    // alone would not show a continuation: no continuation turn ran.
    expect(await agent.continuationTurnCountForTest()).toBe(0);

    await closeWS(ws);
  });

  it("approval with autoContinue triggers continuation", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Send initial chat that produces a tool call
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    await settled(agent);

    // Approve and auto-continue
    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-client-1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    await settled(agent);
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages.length).toBeGreaterThanOrEqual(2);

    await closeWS(ws);
  });

  it("names an approved server tool's result in onChunk, though its call streamed in an earlier turn", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    await initialDone;
    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;
    const parts = (await agent.getChunkPartsForTest()).map(
      (json) => JSON.parse(json) as Record<string, unknown>
    );
    const result = parts.find(
      (part) =>
        part.type === "tool-result" &&
        part.toolCallId === "tc-server-approval-1"
    );
    expect(result).toMatchObject({ toolName: "updateTrigger" });
    expect(result && "input" in result).toBe(true);
    await closeWS(ws);
  });

  it("streams and persists output from an approved server tool continuation (#1627)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    const initialFrames = await initialDone;
    const initialChunks = initialFrames
      .filter(
        (frame) =>
          frame.type === MSG_CHAT_RESPONSE &&
          typeof frame.body === "string" &&
          frame.body.length > 0
      )
      .map(
        (frame) => JSON.parse(frame.body as string) as Record<string, unknown>
      );
    expect(
      initialChunks.some(
        (chunk) =>
          chunk.type === "tool-approval-request" &&
          chunk.toolCallId === "tc-server-approval-1"
      )
    ).toBe(true);

    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: true
      })
    );
    const continuationFrames = await continuationDone;
    const outputUpdateFrame = continuationFrames.find((frame) => {
      if (frame.type !== MSG_MESSAGE_UPDATED) return false;
      const message = frame.message as UIMessage;
      return message.parts.some(
        (part) =>
          "toolCallId" in part &&
          part.toolCallId === "tc-server-approval-1" &&
          "state" in part &&
          part.state === "output-available"
      );
    });
    // Or in the continuation's own stream, as the tool's output chunk.
    const outputChunkFrame = continuationFrames.find(
      (frame) =>
        frame.type === MSG_CHAT_RESPONSE &&
        typeof frame.body === "string" &&
        frame.body.includes('"tool-output-available"') &&
        frame.body.includes("tc-server-approval-1")
    );
    const continuationComplete = continuationFrames.find(
      (frame) => frame.type === MSG_CHAT_RESPONSE && frame.done === true
    );

    expect(await agent.getServerApprovalToolExecutions()).toBe(1);
    // The tab is shown the tool's output before the turn ends.
    expect(outputUpdateFrame ?? outputChunkFrame).toBeDefined();
    expect(continuationComplete?.continuation).toBe(true);

    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find(
        (part) =>
          "toolCallId" in part && part.toolCallId === "tc-server-approval-1"
      ) as Record<string, unknown> | undefined;
    expect(toolPart).toMatchObject({
      state: "output-available",
      output: { enabled: true }
    });

    await closeWS(ws);
  });

  it.each([true, false])(
    "is stable once a client's answer (approved: %s) is applied with no continuation",
    async (approved) => {
      const room = crypto.randomUUID();
      const agent = await freshAgent(room);
      await agent.setServerApprovalToolMode(true);
      const { ws } = await connectWS(room);
      await collectMessages(ws, 3);

      const initialDone = waitForDone(ws, 15000);
      sendChatRequest(ws, [makeUserMessage("update my trigger")]);
      await initialDone;

      // The chat waits on the approval; the answer changes the transcript
      // and runs nothing, and that alone must settle the wait.
      const stable = agent.waitUntilStableForTest({ timeout: 5000 });
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_APPROVAL,
          toolCallId: "tc-server-approval-1",
          approved,
          autoContinue: false
        })
      );
      expect(await stable).toBe(true);
      await agent.setServerApprovalToolMode(false);
      await closeWS(ws);
    }
  );

  it("settles an approved tool that never ran once a new user turn moves past it (#2382)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    await initialDone;

    // Approve without a continuation, so nothing ever executes the call.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: false
      })
    );
    await vi.waitFor(async () => {
      const part = ((await agent.getMessages()) as UIMessage[])
        .flatMap((message) => message.parts)
        .find(
          (p) => "toolCallId" in p && p.toolCallId === "tc-server-approval-1"
        );
      expect(part).toMatchObject({ state: "approval-responded" });
    });

    await agent.setServerApprovalToolMode(false);
    await agent.setTextOnlyMode(true);
    const followUpDone = waitForDone(ws, 15000);
    const history = (await agent.getMessages()) as UIMessage[];
    sendChatRequest(ws, [...history, makeUserMessage("thanks")]);
    const followUpFrames = await followUpDone;
    expect(
      followUpFrames.some(
        (frame) => frame.type === MSG_CHAT_RESPONSE && frame.error === true
      )
    ).toBe(false);

    expect(await agent.getServerApprovalToolExecutions()).toBe(0);
    const toolPart = ((await agent.getMessages()) as UIMessage[])
      .flatMap((message) => message.parts)
      .find(
        (part) =>
          "toolCallId" in part && part.toolCallId === "tc-server-approval-1"
      );
    expect(toolPart).toMatchObject({
      state: "output-error",
      errorText:
        "The tool call was approved but did not run before the next turn started."
    });

    await closeWS(ws);
  });

  it("answers an approved call's result when beforeTurn returns the request's messages", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    await agent.returnMessagesFromBeforeTurnForTest();
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const asked = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    await asked;

    const continued = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: true
      })
    );
    await continued;
    await settled(agent);

    // The hook's messages were chosen before the approved call ran: the
    // model is still asked with the call's result, and answers it.
    expect(await agent.getServerApprovalToolExecutions()).toBe(1);
    const parts = ((await agent.getMessages()) as UIMessage[])
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts);
    const states = parts.flatMap((part) =>
      "toolCallId" in part ? [(part as { state?: string }).state] : []
    );
    expect(states).toEqual(["output-available"]);
    expect(parts.at(-1)?.type).toBe("text");
    // One call and one result under its id, whether or not the hook's
    // messages already held the call.
    expect(await agent.serverApprovalPromptCallsForTest()).toEqual([
      "tool-call:tc-server-approval-1",
      "tool-result:tc-server-approval-1"
    ]);
    await closeWS(ws);
  });

  it("saves a user message a tab resends edited, with its channel", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setTextOnlyMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const question = makeUserMessage("the first wording");
    const first = waitForDone(ws, 15000);
    sendChatRequest(ws, [question]);
    await first;
    await settled(agent);
    const before = (await agent.getMessages()) as UIMessage[];

    // The tab edits its question in place and asks on.
    const second = waitForDone(ws, 15000);
    sendChatRequest(ws, [
      { ...question, parts: [{ type: "text", text: "the second wording" }] },
      ...before.slice(1),
      makeUserMessage("and then?")
    ]);
    await second;
    await settled(agent);

    const stored = ((await agent.getMessages()) as UIMessage[]).find(
      (message) => message.id === question.id
    );
    expect(stored?.parts).toEqual([
      { type: "text", text: "the second wording" }
    ]);
    // The server's own stamp stays.
    expect(stored?.metadata).toMatchObject({ channel: "web" });
    await closeWS(ws);
  });

  it("keeps a stored reply's reserved metadata when a tab resends it with a tool's output", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setTextOnlyMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const question = makeUserMessage("use the tool");
    const call = {
      type: "tool-client_action",
      toolCallId: "tc-resent",
      toolName: "client_action",
      input: { action: "go" }
    };
    await agent.persistToolCallMessage([
      question,
      {
        id: "assistant-resent",
        role: "assistant",
        // A reserved key, as only the server writes one.
        metadata: { channel: "web" },
        parts: [{ ...call, state: "input-available" }]
      } as unknown as UIMessage
    ]);

    // The tab resends the reply with the tool's output, and asks on.
    const done = waitForDone(ws, 15000);
    sendChatRequest(ws, [
      question,
      {
        id: "assistant-resent",
        role: "assistant",
        parts: [{ ...call, state: "output-available", output: "done" }]
      } as unknown as UIMessage,
      makeUserMessage("and then?")
    ]);
    await done;
    await settled(agent);

    const stored = ((await agent.getMessages()) as UIMessage[]).find(
      (message) => message.id === "assistant-resent"
    );
    const answered = stored?.parts[0] as { state?: string } | undefined;
    expect(answered?.state).toBe("output-available");
    expect(stored?.metadata).toMatchObject({ channel: "web" });
    await closeWS(ws);
  });

  it("reports an approval continuation that fails before streaming (#2381)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    await initialDone;

    await agent.setFailContinuationBeforeStream(true);
    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: true
      })
    );
    const frames = await continuationDone;
    const terminal = frames.find(
      (frame) => frame.type === MSG_CHAT_RESPONSE && frame.done === true
    );
    expect(terminal).toMatchObject({
      error: true,
      continuation: true,
      body: "continuation failed before streaming"
    });

    const responseLog = async () =>
      (await agent.getResponseLog()) as ChatResponseResult[];
    await vi.waitFor(async () => {
      expect((await responseLog()).at(-1)).toMatchObject({
        requestId: terminal?.id,
        continuation: true,
        status: "error",
        error: "continuation failed before streaming"
      });
    });
    await settled(agent);
    expect(
      (await responseLog()).filter((response) => response.status === "error")
    ).toHaveLength(1);
    expect(await agent.getChatErrorLog()).toContainEqual(
      expect.objectContaining({
        requestId: terminal?.id,
        stage: "turn",
        continuation: true
      })
    );
    expect(await agent.getServerApprovalToolExecutions()).toBe(0);
    // The approved call never started: it stays approved, not errored.
    const call = ((await agent.getMessages()) as UIMessage[])
      .flatMap((message) => message.parts as Array<Record<string, unknown>>)
      .find((part) => part.toolCallId === "tc-server-approval-1");
    expect(call?.state).toBe("approval-responded");

    await closeWS(ws);
  });

  it("runs onChatResponse for a failed continuation after its turn left the queue", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    await initialDone;

    // The hook starts a turn of its own, which is only allowed once the
    // failed turn has left the queue.
    await agent.setFailContinuationBeforeStream(true);
    await agent.setSaveMessagesInFailedContinuationHookForTest(true);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: true
      })
    );

    await waitUntil(async () => {
      const messages = (await agent.getMessages()) as UIMessage[];
      return messages.some((message) =>
        message.parts.some(
          (part) => part.type === "text" && part.text === "after the failure"
        )
      );
    }, 10000);
    expect(await agent.failedContinuationHookErrorForTest()).toBeNull();

    await closeWS(ws);
  }, 25000);

  it("runs onChatResponse outside any turn for a failed continuation that another turn's settle started", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const reply: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-first",
          state: "input-available",
          input: { action: "test" }
        },
        {
          type: "tool-other_action",
          toolCallId: "tc-second",
          state: "approval-responded",
          input: { action: "test" },
          approval: { id: "approval-second", approved: true }
        }
      ] as UIMessage["parts"]
    };
    await agent.persistToolCallMessage([makeUserMessage("first"), reply]);
    await agent.holdContinuationStartForTest();
    const sendResult = (toolCallId: string) =>
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId,
          toolName: "client_action",
          output: "result",
          autoContinue: true
        })
      );

    // The second result is deferred behind the first one's continuation.
    // Both continuations fail before they stream. The second was started
    // by the first one's settle, inside that turn.
    sendResult("tc-first");
    await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);
    sendResult("tc-second");
    await waitUntil(async () => {
      const messages = (await agent.getMessages()) as UIMessage[];
      return messages[1].parts.every(
        (part) => "state" in part && part.state === "output-available"
      );
    }, 8000);
    await agent.setFailContinuationBeforeStream(true);
    await agent.setSaveMessagesInFailedContinuationHookForTest(true, 2);
    await agent.releaseContinuationStartForTest();

    // Its hook starts a turn of its own, which needs to be outside a turn.
    await waitUntil(async () => {
      const messages = (await agent.getMessages()) as UIMessage[];
      return messages.some((message) =>
        message.parts.some(
          (part) => part.type === "text" && part.text === "after the failure"
        )
      );
    }, 10000);
    expect(await agent.failedContinuationHookErrorForTest()).toBeNull();

    await closeWS(ws);
  }, 25000);

  it("sends a failed continuation's error frame before onChatResponse returns (#2381)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    await initialDone;

    await agent.setFailContinuationBeforeStream(true);
    await agent.setStallResponseHook(true);
    try {
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_APPROVAL,
          toolCallId: "tc-server-approval-1",
          approved: true,
          autoContinue: true
        })
      );
      const frames = await continuationDone;
      expect(
        frames.find(
          (frame) => frame.type === MSG_CHAT_RESPONSE && frame.done === true
        )
      ).toMatchObject({ error: true, continuation: true });
    } finally {
      await agent.setStallResponseHook(false);
    }

    await closeWS(ws);
  });

  it("continues after approving a tool that shares its message with a settled tool (#2185)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setSequentialApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update my trigger")]);
    await initialDone;

    const pending = ((await agent.getMessages()) as UIMessage[]).at(-1);
    expect(
      pending?.parts
        .filter((part) => "toolCallId" in part)
        .map((part) => ("state" in part ? part.state : undefined))
    ).toEqual(["output-available", "approval-requested"]);

    const continuationDone = waitForDone(ws, 5000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-seq-approval",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect(await agent.getServerApprovalToolExecutions()).toBe(1);
    const toolPart = ((await agent.getMessages()) as UIMessage[])
      .flatMap((message) => message.parts)
      .find(
        (part) => "toolCallId" in part && part.toolCallId === "tc-seq-approval"
      );
    expect(toolPart).toMatchObject({
      state: "output-available",
      output: { enabled: true }
    });

    await closeWS(ws);
  });

  it("treats a pending approved tool as complete — no spurious transcript-repair backstop (#1627)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);

    // While its continuation runs, the approved tool sits at
    // `approval-responded` with no result yet. It must NOT be flagged by the
    // incomplete-tool-call backstop: `convertToModelMessages` keeps and
    // executes the call, so flagging it would log a misleading "repair gap"
    // warning and emit a spurious `chat:transcript:repaired` event.
    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      const { ws } = await connectWS(room);
      await collectMessages(ws, 3);

      const initialDone = waitForDone(ws, 15000);
      sendChatRequest(ws, [makeUserMessage("update my trigger")]);
      await initialDone;

      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_APPROVAL,
          toolCallId: "tc-server-approval-1",
          approved: true,
          autoContinue: true
        })
      );
      await continuationDone;

      expect(await agent.getServerApprovalToolExecutions()).toBe(1);
      expect(
        repairedToolCallIds.some((ids) => ids?.includes("tc-server-approval-1"))
      ).toBe(false);

      await closeWS(ws);
    } finally {
      unsubscribe();
    }
  });

  it("does not execute a rejected server approval tool and retains denial", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("do not update my trigger")]);
    await initialDone;

    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: false,
        autoContinue: true
      })
    );
    const continuationFrames = await continuationDone;

    expect(await agent.getServerApprovalToolExecutions()).toBe(0);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find(
        (part) =>
          "toolCallId" in part && part.toolCallId === "tc-server-approval-1"
      ) as Record<string, unknown> | undefined;
    expect(toolPart?.state).toBe("output-denied");
    expect(
      continuationFrames.find(
        (frame) => frame.type === MSG_CHAT_RESPONSE && frame.done === true
      )?.continuation
    ).toBe(true);

    await closeWS(ws);
  });

  it("persists an approved server tool execution error as terminal output", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setServerApprovalToolMode(true);
    await agent.setServerApprovalToolFailure(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const initialDone = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("update a broken trigger")]);
    await initialDone;

    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-server-approval-1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect(await agent.getServerApprovalToolExecutions()).toBe(1);
    const messages = (await agent.getMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find(
        (part) =>
          "toolCallId" in part && part.toolCallId === "tc-server-approval-1"
      ) as Record<string, unknown> | undefined;
    expect(toolPart).toMatchObject({
      state: "output-error",
      errorText: "Trigger update failed"
    });

    await closeWS(ws);
  });

  it("rejection with autoContinue still triggers continuation", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Send initial chat
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    await settled(agent);

    // Reject and auto-continue
    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc-client-1",
        approved: false,
        autoContinue: true
      })
    );
    await continuationDone;

    await settled(agent);
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages.length).toBeGreaterThanOrEqual(2);

    await closeWS(ws);
  });

  it("waits for ALL parallel client-tool results before continuing (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Seed an assistant turn that emitted TWO parallel client tool calls — the
    // shape `addToolOutput` produces when the model fans out in a single step.
    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-parallel",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-slow",
            toolName: "client_action",
            state: "input-available",
            input: { action: "slow" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    // A premature continuation (firing on the fast result while `tc-slow` is
    // still in flight) would flip `tc-slow` to errored via transcript repair
    // and emit a repaired event for it.
    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // Fast tool resolves immediately, with autoContinue.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "client_action",
          output: "fast output",
          autoContinue: true
        })
      );

      // Without the slow result, nothing continues. The old behavior fired a
      // continuation here (it saw only the fast result and treated `tc-slow`
      // as an orphan).
      await handled(agent, MSG_TOOL_RESULT);
      await whileParked(agent, async () => {
        const parked = (await agent.getResponseLog()) as ChatResponseResult[];
        expect(parked.filter((entry) => entry.continuation).length).toBe(0);
      });
      let log: ChatResponseResult[];

      // Slow tool resolves later, with autoContinue: this completes the batch
      // and must trigger exactly ONE continuation.
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-slow",
          toolName: "client_action",
          output: "slow output",
          autoContinue: true
        })
      );
      await continuationDone;
      await settled(agent);

      log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);

      // `tc-slow` was never flipped to errored by a premature repair.
      expect(repairedToolCallIds.flat()).not.toContain("tc-slow");

      const messages = (await agent.getMessages()) as UIMessage[];
      const assistant = messages.find((m) => m.id === "assistant-parallel")!;
      const partFor = (toolCallId: string) =>
        assistant.parts.find(
          (p) => (p as Record<string, unknown>).toolCallId === toolCallId
        ) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-fast").output).toBe("fast output");
      expect(partFor("tc-slow").state).toBe("output-available");
      expect(partFor("tc-slow").output).toBe("slow output");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  });

  it("applies a tool result without reading the transcript, whatever its length", async () => {
    // The apply used to re-read the whole persisted path per tool update —
    // one full history read for every client result, approval and
    // cross-message update in a long turn. It now resolves the owning row
    // from the live cache and reads that row alone, so the billed reads are
    // the same for a short transcript and a long one.
    const short = await (await freshAgent()).measureToolUpdateRowsForTest(12);
    const long = await (await freshAgent()).measureToolUpdateRowsForTest(160);

    expect(short.state).toBe("output-available");
    expect(long.state).toBe("output-available");
    expect(short.cacheCoversPath).toBe(true);
    expect(long.cacheCoversPath).toBe(true);
    // One point read of the owner, Sessions' own no-op guard re-read, and
    // the reference bookkeeping of the rewrite — never a path walk.
    expect(long.rowsRead).toBeLessThan(20);
    expect(long.rowsRead).toBe(short.rowsRead);
    expect(long.rowsWritten).toBe(short.rowsWritten);
  });

  it("starts a turn without re-reading or re-writing the echoed transcript", async () => {
    // A chat request carries the client's whole transcript. Reconciliation
    // used to read the full path from storage, upsert every echoed message
    // (an existence read plus a full-row compare each), then read the path
    // again to refresh the cache. Now the cache is the server transcript,
    // unchanged messages are skipped before Sessions sees them, and only the
    // new user message is written.
    const short = await (await freshAgent()).measureTurnStartRowsForTest(12);
    const long = await (await freshAgent()).measureTurnStartRowsForTest(160);

    expect(short.persisted).toBe(true);
    expect(long.persisted).toBe(true);
    expect(short.cached).toBe(13);
    expect(long.cached).toBe(161);
    expect(long.rowsWritten).toBe(1);
    expect(short.rowsWritten).toBe(1);
    expect(long.rowsRead).toBeLessThan(10);
    expect(long.rowsRead).toBe(short.rowsRead);
  });

  it("serializes overlapping tool-result applies so neither clobbers the other (#1649)", async () => {
    const agent = await freshAgent();
    // Two overlapping read-modify-writes through the interaction-apply queue.
    // Without serialization the second reads the stale value before the first
    // commits and the result is 1; serialized, the second waits and it is 2.
    const result = await agent.testInteractionApplySerialization();
    expect(result).toBe(2);
  });

  it("applies a client tool result delivered before the assistant message is persisted (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // Deterministic reproduction of the streaming race: the tool call exists
    // ONLY in the in-flight accumulator (not yet persisted) when the result
    // arrives. A storage-only apply misses it, and the end-of-stream persist
    // then writes `input-available`, which transcript repair later errors with
    // "The tool call was interrupted before a result was recorded." Applying to
    // the accumulator lets the result ride into the persist.
    const result = await agent.simulateMidStreamClientToolResult({
      toolCallId: "tc-midstream-1",
      output: "mid-stream result"
    });
    expect(result.state).toBe("output-available");
    expect(result.output).toBe("mid-stream result");
  });

  it("applies a client tool approval delivered before the assistant message is persisted (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // Approvals flow through the same `_applyToolUpdateToMessages` path, so the
    // mid-stream fix must cover them too: an `approval-requested` part that
    // exists only in the in-flight accumulator must reach `approval-responded`
    // rather than being dropped and repaired as interrupted.
    const result = await agent.simulateMidStreamClientToolApproval({
      toolCallId: "tc-midstream-approval-1",
      approved: true
    });
    expect(result.state).toBe("approval-responded");
  });

  it("applies a client tool result that arrives mid-stream over the WebSocket (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // Hold the stream open after the client tool call so the result can arrive
    // before the end-of-stream persist (the real #1649 window).
    await agent.setSlowClientToolStreamMode(true, 25, 16);
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      sendChatRequest(ws, [makeUserMessage("do the thing")], {
        clientTools: [{ name: "client_action", description: "A client tool" }]
      });

      // Wait until the streaming turn has exposed the client tool call, then
      // resolve it WHILE the stream is still open — deterministic, no timing
      // guess. On `main` this result lands before the message is persisted and
      // is dropped.
      await waitUntil(async () => {
        const state = tools.state("tc-client-1");
        if (state === undefined) return false;
        if (state !== "input-available") {
          throw new Error(`unexpected streaming tool state: ${state}`);
        }
        return true;
      }, 8000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-client-1",
          toolName: "client_action",
          output: "mid-stream output",
          autoContinue: true
        })
      );

      // The continuation only runs once the result has been recorded, so
      // waiting for it confirms the result survived.
      await waitUntil(async () => {
        const log = (await agent.getResponseLog()) as ChatResponseResult[];
        return log.some((entry) => entry.continuation);
      }, 8000);
      await settled(agent);

      const messages = (await agent.getMessages()) as UIMessage[];
      const toolPart = messages
        .flatMap((m) => m.parts as Array<Record<string, unknown>>)
        .find((p) => p.toolCallId === "tc-client-1");
      expect(toolPart?.state).toBe("output-available");
      expect(toolPart?.output).toBe("mid-stream output");
      // The result was applied in time, so repair never errored the call.
      expect(repairedToolCallIds.flat()).not.toContain("tc-client-1");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  }, 25000);

  it("applies an approval that arrives while the reply that asked for it still streams (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // The reply calls the server tool that needs approval, then holds its
    // stream open: the approval can land before the reply is stored.
    await agent.setSlowApprovalToolStreamMode();
    await agent.holdSlowClientToolStreamForTest();
    onTestFinished(() => agent.releaseSlowClientToolStreamForTest());
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    let asked = false;
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(event.data as string) as {
        type?: string;
        body?: string;
        done?: boolean;
      };
      if (frame.type !== MSG_CHAT_RESPONSE || frame.done || !frame.body) return;
      const chunk = JSON.parse(frame.body) as { type?: string };
      if (chunk.type === "tool-approval-request") asked = true;
    });
    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });
    try {
      sendChatRequest(ws, [makeUserMessage("turn the trigger on")]);
      await waitUntil(() => asked, 8000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_APPROVAL,
          toolCallId: "tc-client-1",
          approved: true,
          autoContinue: true
        })
      );
      await handled(agent, MSG_TOOL_APPROVAL);
      await agent.releaseSlowClientToolStreamForTest();

      // The approved tool runs once, and its continuation answers.
      await waitUntil(async () => {
        const log = (await agent.getResponseLog()) as ChatResponseResult[];
        return log.some((entry) => entry.continuation);
      }, 8000);
      await settled(agent);
      expect(await agent.getServerApprovalToolExecutions()).toBe(1);
      const toolPart = ((await agent.getMessages()) as UIMessage[])
        .flatMap((m) => m.parts as Array<Record<string, unknown>>)
        .find((p) => p.toolCallId === "tc-client-1");
      expect(toolPart?.state).toBe("output-available");
      // The approval was applied in time, so repair never errored the call.
      expect(repairedToolCallIds.flat()).not.toContain("tc-client-1");
    } finally {
      unsubscribe();
    }
    await closeWS(ws);
  }, 25000);

  it("a tool answer's continuation runs with the body of the request it continues", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const firstDone = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }],
      language: "fr"
    });
    await firstDone;
    const continued = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    await continued;
    await settled(agent);

    // The request's own turn, then the continuation: the same body.
    expect(await agent.getTurnBodiesForTest()).toEqual([
      { language: "fr" },
      { language: "fr" }
    ]);
    await closeWS(ws);
  });

  it("a request stopped while it waited leaves the client tools as they were", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);
    await agent.setSlowStreamMode(true, 100, 15);

    // The first request declares no client tools and streams slowly.
    const first = sendChatRequest(ws, [makeUserMessage("first")]);
    const firstDone = waitForDoneId(ws, first, 10000);
    await waitForActiveTurn(agent);
    // The second declares one, waits behind the first, and is stopped.
    const second = sendChatRequest(ws, [makeUserMessage("second")], {
      clientTools: [{ name: "pick_file", description: "Pick a file" }]
    });
    const secondDone = waitForDoneId(ws, second, 10000);
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: second })
    );
    await firstDone;
    await secondDone;
    await settled(agent);

    // A turn the agent starts next is offered no tool of the stopped
    // request.
    await agent.setSlowStreamMode(false, 0, 0);
    await agent.saveMessagesForTest("and now");
    expect(await agent.getLastTurnToolNames()).not.toContain("pick_file");

    await closeWS(ws);
  }, 25000);

  it("a stop after a client tool's answer drops the continuation that answer asked for", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // The stream stays open after the client tool's call, so the answer
    // and the stop both arrive while the reply streams.
    await agent.setSlowClientToolStreamMode(true, 25, 16);
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const requestId = sendChatRequest(ws, [makeUserMessage("do the thing")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    const done = waitForDoneId(ws, requestId, 10000);
    await waitUntil(
      async () => tools.state("tc-client-1") === "input-available",
      8000
    );
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "answered before the stop",
        autoContinue: true
      })
    );
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: requestId })
    );
    await done;
    await settled(agent);

    // The stopped reply is not continued: no turn ran for the answer.
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation)).toEqual([]);
    expect(log.map((entry) => entry.status)).toEqual(["aborted"]);

    await closeWS(ws);
  }, 25000);

  // Port of ai-chat's "does not fire a stale continuation when the active
  // stream completes with stop" (#2171, #2352). There the stream consumed the
  // mid-stream result in a later step, so the held continuation was stale.
  // Think's stream cannot advance past an execute-less client tool call, so a
  // result that lands mid-stream is never consumed by that stream even when it
  // finishes with `stop`: the one continuation is owed, and its prompt ends in
  // the tool result rather than assistant text (no prefill).
  it("continues exactly once, from the tool result, when a mid-stream result's stream stops (#2352)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setSlowClientToolStreamMode(true, 25, 16, "stop");
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    sendChatRequest(ws, [makeUserMessage("do the thing")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await waitUntil(async () => {
      const state = tools.state("tc-client-1");
      return state === "input-available";
    }, 8000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "mid-stream output",
        autoContinue: true
      })
    );

    await waitUntil(async () => {
      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      return log.some((entry) => entry.continuation);
    }, 8000);
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation)).toHaveLength(1);
    expect(await agent.getSlowClientToolPromptTailsForTest()).toEqual([
      "user",
      "tool"
    ]);

    await closeWS(ws);
  }, 25000);

  it("does not clobber siblings when parallel results arrive concurrently (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Three parallel client tool calls in a single assistant step.
    await agent.persistToolCallMessage([
      makeUserMessage("use three tools"),
      {
        id: "assistant-concurrent",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-a",
            toolName: "client_action",
            state: "input-available",
            input: { action: "a" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-b",
            toolName: "client_action",
            state: "input-available",
            input: { action: "b" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-c",
            toolName: "client_action",
            state: "input-available",
            input: { action: "c" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // Fire all three results back-to-back WITHOUT awaiting between sends. Each
      // apply is a read-modify-write of the whole assistant message; without
      // serialization they read the same all-`input-available` snapshot and the
      // last write clobbers its siblings back to `input-available`.
      const continuationDone = waitForDone(ws, 15000);
      for (const id of ["tc-a", "tc-b", "tc-c"]) {
        ws.send(
          JSON.stringify({
            type: MSG_TOOL_RESULT,
            toolCallId: id,
            toolName: "client_action",
            output: `${id} output`,
            autoContinue: true
          })
        );
      }
      await continuationDone;
      await settled(agent);

      // All three results survived — none was clobbered back to input-available.
      const messages = (await agent.getMessages()) as UIMessage[];
      const assistant = messages.find((m) => m.id === "assistant-concurrent")!;
      const partFor = (toolCallId: string) =>
        assistant.parts.find(
          (p) => (p as Record<string, unknown>).toolCallId === toolCallId
        ) as Record<string, unknown>;
      for (const id of ["tc-a", "tc-b", "tc-c"]) {
        expect(partFor(id).state).toBe("output-available");
        expect(partFor(id).output).toBe(`${id} output`);
      }

      // No sibling was flipped to errored by a premature repair.
      expect(repairedToolCallIds.flat()).toEqual([]);

      // Exactly one continuation ran for the completed batch.
      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  });

  it("holds the barrier when a settled dynamic-tool sits beside a pending tool (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Parallel batch mixing a `dynamic-tool` part with a regular tool part —
    // both `input-available`. `dynamic-tool` must be recognized as a tool so a
    // settled one still counts toward the mid-batch barrier.
    await agent.persistToolCallMessage([
      makeUserMessage("use a dynamic tool and a regular tool"),
      {
        id: "assistant-dynamic",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "dyn_action",
            toolCallId: "tc-dyn",
            state: "input-available",
            input: { action: "dyn" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-reg",
            toolName: "client_action",
            state: "input-available",
            input: { action: "reg" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    // Resolve the dynamic tool first (autoContinue). The regular tool is still
    // pending, so the continuation must NOT run yet.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-dyn",
        toolName: "dyn_action",
        output: "dyn output",
        autoContinue: true
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    let log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation).length).toBe(0);

    // Resolve the regular tool: now the batch is complete → one continuation.
    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-reg",
        toolName: "client_action",
        output: "reg output",
        autoContinue: true
      })
    );
    await continuationDone;
    await settled(agent);

    log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation).length).toBe(1);

    await closeWS(ws);
  });

  it("does not fire through a human-in-the-loop tool parked beside a fast tool (#1650)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // A parallel batch mixing a fast data tool with a client-resolved tool that
    // has no `execute` (an `ask_user`-style prompt). The human tool legitimately
    // parks at `input-available` for as long as the user takes to answer. The
    // event-driven barrier must NOT fire through and error it — there is no
    // timeout, so the continuation simply waits for the human's answer event.
    await agent.persistToolCallMessage([
      makeUserMessage("look something up and ask me"),
      {
        id: "assistant-human",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-ask_user",
            toolCallId: "tc-human",
            toolName: "ask_user",
            state: "input-available",
            input: { prompt: "What is your name?" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // The fast tool resolves immediately with autoContinue; the human tool is
      // still being answered.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "client_action",
          output: "fast output",
          autoContinue: true
        })
      );

      // The barrier is event-driven: once the result is handled and nothing
      // runs, it has held, with no spurious repair.
      await handled(agent, MSG_TOOL_RESULT);
      await whileParked(agent, async () => {
        const parked = (await agent.getResponseLog()) as ChatResponseResult[];
        expect(parked.filter((entry) => entry.continuation).length).toBe(0);
        // The human tool was NOT errored / repaired while the user was
        // answering.
        expect(repairedToolCallIds.flat()).not.toContain("tc-human");
      });
      let log: ChatResponseResult[];
      let messages = (await agent.getMessages()) as UIMessage[];
      let human = (messages
        .find((m) => m.id === "assistant-human")!
        .parts.find(
          (p) => (p as Record<string, unknown>).toolCallId === "tc-human"
        ) ?? {}) as Record<string, unknown>;
      expect(human.state).toBe("input-available");

      // The human finally answers: this completes the batch and fires exactly
      // one continuation.
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-human",
          toolName: "ask_user",
          output: "Ada",
          autoContinue: true
        })
      );
      await continuationDone;
      await settled(agent);

      log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
      expect(repairedToolCallIds.flat()).not.toContain("tc-human");

      messages = (await agent.getMessages()) as UIMessage[];
      const partFor = (toolCallId: string) =>
        messages
          .find((m) => m.id === "assistant-human")!
          .parts.find(
            (p) => (p as Record<string, unknown>).toolCallId === toolCallId
          ) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      human = partFor("tc-human");
      expect(human.state).toBe("output-available");
      expect(human.output).toBe("Ada");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  }, 20000);

  it("does not pin the isolate when a sibling result never arrives — client disconnect mid-batch (#1650)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Parallel batch: the fast tool resolves with autoContinue, the slow sibling
    // never does — the client disconnects mid-batch. The event-driven barrier
    // must leave the continuation pending (so a future result could still
    // complete it) WITHOUT firing through and WITHOUT holding the isolate alive
    // on a fixed timer.
    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-orphan",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-gone",
            toolName: "client_action",
            state: "input-available",
            input: { action: "gone" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // The fast result lands and opts into continuation; then the client goes
      // away — the slow sibling's result will never arrive.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "client_action",
          output: "fast output",
          autoContinue: true
        })
      );
      await closeWS(ws);

      // Once the result is handled and nothing runs, no continuation fired.
      await handled(agent, MSG_TOOL_RESULT);
      await batchParked(agent);

      // No continuation fired and the orphaned sibling was NOT repaired to
      // errored while it was legitimately just never answered.
      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(0);
      expect(repairedToolCallIds.flat()).not.toContain("tc-gone");

      // The continuation is still pending in memory (a later result could finish
      // the batch), but nothing pins the isolate: the drain has completed
      // (barrierActive false) and no coalesce timer is armed waiting on a sibling
      // that will never come.
      const barrier = await agent.getContinuationBarrierState();
      expect(barrier.hasPending).toBe(true);
      expect(barrier.barrierActive).toBe(false);
      expect(barrier.timerArmed).toBe(false);

      // The orphaned sibling is still awaiting its client result, untouched.
      const messages = (await agent.getMessages()) as UIMessage[];
      const partFor = (toolCallId: string) =>
        messages
          .find((m) => m.id === "assistant-orphan")!
          .parts.find(
            (p) => (p as Record<string, unknown>).toolCallId === toolCallId
          ) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-gone").state).toBe("input-available");
    } finally {
      unsubscribe();
    }
  }, 20000);

  // Successor of the next test through a real batch: once the last result
  // of a parallel batch arrives, waitUntilStable reports stable only after
  // the continuation it arms has run.
  it("reports stable only after the continuation the batch's last result armed has run", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);
    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-stable-armed",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-one",
            toolName: "client_action",
            state: "input-available",
            input: { action: "one" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-two",
            toolName: "client_action",
            state: "input-available",
            input: { action: "two" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();
    const result = (toolCallId: string) =>
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "done",
        autoContinue: true
      });
    ws.send(result("tc-one"));
    await handled(agent, MSG_TOOL_RESULT);
    ws.send(result("tc-two"));
    await handled(agent, MSG_TOOL_RESULT, 2);

    // Asked the moment the batch completes: stable means the continuation
    // has run, not that it has yet to start.
    expect(await agent.waitUntilStableForTest({ timeout: 15_000 })).toBe(true);
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation)).toHaveLength(1);
    await closeWS(ws);
  });

  it("waitUntilStable does not report stable while an auto-continuation is armed (#1650)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);

    // With an auto-continuation armed (a drain in flight, barrier active) but no
    // message-level interaction pending, `waitUntilStable` must NOT report
    // stable: it has to wait out the armed window so idle eviction / recovery
    // can't act in the gap before the held continuation fires. A short deadline
    // therefore times out (stable === false) rather than returning immediately.
    const result =
      await agent.testWaitUntilStableHoldsForArmedContinuation(250);

    expect(result.hasArmedContinuation).toBe(true);
    // Proves the armed-continuation branch drove the result, not a pending HITL.
    expect(result.messageInteractionPending).toBe(false);
    expect(result.stable).toBe(false);
  });

  // #1650 through public steps: a tool answer's continuation is held before
  // it streams, and the agent is asked whether it is stable.
  it("is not stable while a tool answer's continuation waits to start, and is once it has run (#1650)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);
    await agent.persistToolCallMessage([
      makeUserMessage("use a tool"),
      {
        id: "assistant-stable-held",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-held",
            toolName: "client_action",
            state: "input-available",
            input: { action: "one" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();
    await agent.holdContinuationStartForTest();

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-held",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);

    // The answer is stored and no decision is pending: only the continuation
    // that has yet to run keeps the agent from being stable.
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(
      messages[1].parts.every(
        (part) => "state" in part && part.state === "output-available"
      )
    ).toBe(true);
    expect(await agent.waitUntilStableForTest({ timeout: 250 })).toBe(false);

    await agent.releaseContinuationStartForTest();
    expect(await agent.waitUntilStableForTest({ timeout: 15_000 })).toBe(true);
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation)).toHaveLength(1);
    await closeWS(ws);
  });

  it("continues when an errored sibling (autoContinue:false) completes the batch (#1650)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Parallel batch: one tool succeeds, the other errors. The client sends
    // `autoContinue: false` for an errored result (it declines to continue a
    // standalone error) — but the successful sibling already opted in, so once
    // the errored result completes the batch the continuation must still fire.
    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-mixed",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-ok",
            toolName: "client_action",
            state: "input-available",
            input: { action: "ok" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-err",
            toolName: "client_action",
            state: "input-available",
            input: { action: "err" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // Successful sibling opts into continuation.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-ok",
          toolName: "client_action",
          output: "ok output",
          autoContinue: true
        })
      );
      await handled(agent, MSG_TOOL_RESULT);
      expect(
        ((await agent.getResponseLog()) as ChatResponseResult[]).filter(
          (entry) => entry.continuation
        ).length
      ).toBe(0);

      // The completing result is an ERROR with autoContinue:false. It must still
      // re-arm the barrier so the batch continues exactly once.
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-err",
          toolName: "client_action",
          state: "output-error",
          errorText: "tool failed",
          autoContinue: false
        })
      );
      await continuationDone;
      await settled(agent);

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
      // No premature repair flipped a still-pending sibling.
      expect(repairedToolCallIds.flat()).toEqual([]);

      const messages = (await agent.getMessages()) as UIMessage[];
      const assistant = messages.find((m) => m.id === "assistant-mixed")!;
      const partFor = (toolCallId: string) =>
        assistant.parts.find(
          (p) => (p as Record<string, unknown>).toolCallId === toolCallId
        ) as Record<string, unknown>;
      expect(partFor("tc-ok").state).toBe("output-available");
      expect(partFor("tc-err").state).toBe("output-error");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  });

  it("does not continue a standalone errored tool (autoContinue:false, no opted-in sibling) (#1650)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.persistToolCallMessage([
      makeUserMessage("use one tool"),
      makeToolMessage("tc-solo-err", "client_action", "input-available")
    ]);
    await agent.clearResponseLog();

    // A single errored tool with autoContinue:false must NOT auto-continue —
    // the re-arm path only re-checks an EXISTING pending continuation, it never
    // creates one. (Documented single-tool error behavior is preserved.)
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-solo-err",
        toolName: "client_action",
        state: "output-error",
        errorText: "tool failed",
        autoContinue: false
      })
    );
    await handled(agent, MSG_TOOL_RESULT);
    // A continuation that started wrongly would be running or done by now.
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation).length).toBe(0);
    expect(await agent.continuationTurnCountForTest()).toBe(0);

    await closeWS(ws);
  });

  it("self-heals when the pending continuation is evicted mid-batch (#1650)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-evict",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-slow",
            toolName: "client_action",
            state: "input-available",
            input: { action: "slow" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // Fast result arrives and parks the continuation on the barrier (the slow
      // sibling is still pending).
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "client_action",
          output: "fast output",
          autoContinue: true
        })
      );
      await handled(agent, MSG_TOOL_RESULT);
      expect(
        ((await agent.getResponseLog()) as ChatResponseResult[]).filter(
          (entry) => entry.continuation
        ).length
      ).toBe(0);

      // The isolate is evicted: the in-memory pending continuation is dropped,
      // but the fast result is already persisted in the transcript.
      await agent.evictInMemoryContinuationState();

      // The slow result arrives post-eviction. With no in-memory pending, the
      // event re-creates it from the persisted transcript, sees a now-complete
      // batch, and fires exactly one continuation.
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-slow",
          toolName: "client_action",
          output: "slow output",
          autoContinue: true
        })
      );
      await continuationDone;
      await settled(agent);

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
      expect(repairedToolCallIds.flat()).toEqual([]);

      const messages = (await agent.getMessages()) as UIMessage[];
      const assistant = messages.find((m) => m.id === "assistant-evict")!;
      const partFor = (toolCallId: string) =>
        assistant.parts.find(
          (p) => (p as Record<string, unknown>).toolCallId === toolCallId
        ) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-fast").output).toBe("fast output");
      expect(partFor("tc-slow").state).toBe("output-available");
      expect(partFor("tc-slow").output).toBe("slow output");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  });

  it("continues once when a reset falls between two sibling client tool results", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-reset",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-slow",
            toolName: "client_action",
            state: "input-available",
            input: { action: "slow" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    // The fast sibling is answered; the slow one still waits, so nothing
    // continues yet.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-fast",
        toolName: "client_action",
        output: "fast output",
        autoContinue: true
      })
    );
    await handled(agent, MSG_TOOL_RESULT);
    await closeWS(ws);

    // The object resets before the slow result arrives.
    await agent.resetIsolateForTest().catch(() => {});
    const after = await freshAgent(room);
    const { ws: back } = await connectWS(room);
    await collectMessages(back, 3);

    const continuationDone = waitForDone(back, 15000);
    back.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-slow",
        toolName: "client_action",
        output: "slow output",
        autoContinue: true
      })
    );
    await continuationDone;
    await settled(after);

    const log = (await after.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation).length).toBe(1);
    const messages = (await after.getMessages()) as UIMessage[];
    const assistant = messages.find((m) => m.id === "assistant-reset")!;
    const partFor = (toolCallId: string) =>
      assistant.parts.find(
        (p) => (p as Record<string, unknown>).toolCallId === toolCallId
      ) as Record<string, unknown>;
    expect(partFor("tc-fast")).toMatchObject({
      state: "output-available",
      output: "fast output"
    });
    expect(partFor("tc-slow")).toMatchObject({
      state: "output-available",
      output: "slow output"
    });
    await closeWS(back);
  });

  it("continues once when a reset falls between a sibling that asked to continue and an errored one that did not", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-reset-mixed",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-slow",
            toolName: "client_action",
            state: "input-available",
            input: { action: "slow" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    // The fast sibling's answer asks to continue; the slow one still waits.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-fast",
        toolName: "client_action",
        output: "fast output",
        autoContinue: true
      })
    );
    await handled(agent, MSG_TOOL_RESULT);
    await closeWS(ws);

    // The object resets before the slow sibling's answer arrives.
    await agent.resetIsolateForTest().catch(() => {});
    const after = await freshAgent(room);
    const { ws: back } = await connectWS(room);
    await collectMessages(back, 3);

    // It fails, and does not ask to continue itself: the batch was asked
    // to continue before the reset, and still is.
    const continuationDone = waitForDone(back, 15000);
    back.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-slow",
        toolName: "client_action",
        state: "output-error",
        errorText: "tool failed",
        autoContinue: false
      })
    );
    await continuationDone;
    await settled(after);

    const log = (await after.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation).length).toBe(1);
    await closeWS(back);
  });

  it("documents the known gap: eviction + an errored autoContinue:false completing result drops the held continuation (#1650)", async () => {
    // Non-evicted, this combination DOES continue once: the errored
    // (autoContinue:false) result re-arms the EXISTING pending the fast sibling
    // created (see the mixed-batch test above). But the only signal that
    // continuation was requested — the fast sibling's autoContinue:true — lives
    // in the in-memory pending, not the persisted transcript. So if the isolate
    // is evicted between siblings, the errored completing result finds no
    // pending and `ChatTurns.rearmContinuation` no-ops (it never
    // CREATES a pending): the continuation is silently dropped.
    //
    // This is NOT a regression (the old in-memory timer was equally fragile to
    // eviction) and a later user message / chat recovery repairs the transcript.
    // This test pins the current behavior and the limitation; fixing it would
    // require persisting the continuation-requested intent across eviction.
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-evict-err",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-slow",
            toolName: "client_action",
            state: "input-available",
            input: { action: "slow" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // Fast result opts into continuation and parks the barrier (slow sibling
      // still pending).
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "client_action",
          output: "fast output",
          autoContinue: true
        })
      );
      await handled(agent, MSG_TOOL_RESULT);
      expect(
        ((await agent.getResponseLog()) as ChatResponseResult[]).filter(
          (entry) => entry.continuation
        ).length
      ).toBe(0);

      // Eviction drops the in-memory pending (the autoContinue:true intent is
      // lost); the fast result stays persisted in the transcript.
      await agent.evictInMemoryContinuationState();

      // The completing sibling errors with autoContinue:false. With no pending
      // to re-arm, NO continuation fires — the held continuation is dropped.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-slow",
          toolName: "client_action",
          state: "output-error",
          errorText: "tool failed",
          autoContinue: false
        })
      );
      await handled(agent, MSG_TOOL_RESULT, 2);

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(0);
      // The drop is silent — no premature transcript repair either.
      expect(repairedToolCallIds.flat()).toEqual([]);

      // Both results are still applied to the transcript; only the continuation
      // is lost (repaired later by a user message / chat recovery).
      const messages = (await agent.getMessages()) as UIMessage[];
      const assistant = messages.find((m) => m.id === "assistant-evict-err")!;
      const partFor = (toolCallId: string) =>
        assistant.parts.find(
          (p) => (p as Record<string, unknown>).toolCallId === toolCallId
        ) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-slow").state).toBe("output-error");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  });

  it("waits for a sibling tool emitted LATER in the same stream before continuing (#1649 headline / #1650)", async () => {
    // The exact race from #1649: the model emits parallel tool calls
    // sequentially within one step. A fast client tool resolves mid-stream —
    // BEFORE the slow sibling has even been streamed — so no batch check can
    // see the slow sibling yet. The old fast-path fired here, enqueuing a
    // continuation that then repaired the (later materialized) slow tool to
    // errored. The stream-active gate must hold until the stream finalizes and
    // the batch is fully materialized.
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // ~800ms of open stream after the fast tool before the slow tool is emitted.
    await agent.setMidStreamParallelToolMode(true, 40, 20);
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      sendChatRequest(ws, [makeUserMessage("delete A and modify B")], {
        clientTools: [
          { name: "fast_tool", description: "Fast client tool" },
          { name: "slow_tool", description: "Slow client tool" }
        ]
      });

      // Wait until the fast tool is streamed and still mid-stream — and assert
      // the slow tool has NOT been emitted yet (the crux of the race).
      await waitUntil(async () => {
        const fast = tools.state("tc-fast");
        if (fast === undefined) return false;
        if (fast !== "input-available") {
          throw new Error(`unexpected tc-fast state: ${fast}`);
        }
        return true;
      }, 8000);
      expect(tools.state("tc-slow")).toBeUndefined();

      // Resolve the fast tool mid-stream, before the slow sibling exists.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "fast_tool",
          output: "fast output",
          autoContinue: true
        })
      );

      // Wait for the stream to finalize and the slow tool to materialize in the
      // persisted transcript (still awaiting its client result).
      await waitUntil(async () => {
        if (tools.open()) return false; // stream still open
        const messages = (await agent.getMessages()) as UIMessage[];
        const slow = messages
          .flatMap((m) => m.parts as Array<Record<string, unknown>>)
          .find((p) => p.toolCallId === "tc-slow");
        return slow?.state === "input-available";
      }, 8000);

      // The continuation must NOT have fired — the slow sibling is unanswered,
      // and it must NOT have been repaired to errored.
      const midLog = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(midLog.filter((entry) => entry.continuation).length).toBe(0);
      expect(repairedToolCallIds.flat()).not.toContain("tc-slow");

      // The slow tool finally resolves: completes the batch → one continuation.
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-slow",
          toolName: "slow_tool",
          output: "slow output",
          autoContinue: true
        })
      );
      await continuationDone;
      await settled(agent);

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
      expect(repairedToolCallIds.flat()).not.toContain("tc-slow");

      const messages = (await agent.getMessages()) as UIMessage[];
      const partFor = (toolCallId: string) =>
        messages
          .flatMap((m) => m.parts as Array<Record<string, unknown>>)
          .find((p) => p.toolCallId === toolCallId) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-fast").output).toBe("fast output");
      expect(partFor("tc-slow").state).toBe("output-available");
      expect(partFor("tc-slow").output).toBe("slow output");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  }, 25000);

  it("fires an all-fast parallel batch resolved entirely mid-stream once the stream finalizes (#1650)", async () => {
    // All siblings resolve DURING the stream. There is no tool-result event
    // after the stream ends, so the continuation can only fire via the
    // stream-finalize re-check. Guards against the all-fast deadlock.
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setMidStreamParallelToolMode(true, 40, 20);
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      const continuationDone = waitForDone(ws, 15000);
      sendChatRequest(ws, [makeUserMessage("delete A and modify B")], {
        clientTools: [
          { name: "fast_tool", description: "Fast client tool" },
          { name: "slow_tool", description: "Slow client tool" }
        ]
      });

      // Resolve the fast tool as soon as it streams.
      await waitUntil(async () => {
        return tools.state("tc-fast") === "input-available";
      }, 8000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "fast_tool",
          output: "fast output",
          autoContinue: true
        })
      );

      // Resolve the slow tool the moment it streams — still DURING the stream,
      // so no result event survives past stream end.
      await waitUntil(async () => {
        return tools.state("tc-slow") === "input-available";
      }, 8000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-slow",
          toolName: "slow_tool",
          output: "slow output",
          autoContinue: true
        })
      );

      // Only the stream-finalize re-check can fire this; if it didn't, this
      // would time out.
      await continuationDone;
      await settled(agent);

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
      expect(repairedToolCallIds.flat()).toEqual([]);

      const messages = (await agent.getMessages()) as UIMessage[];
      const partFor = (toolCallId: string) =>
        messages
          .flatMap((m) => m.parts as Array<Record<string, unknown>>)
          .find((p) => p.toolCallId === toolCallId) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-slow").state).toBe("output-available");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  }, 25000);

  it("does not error a slow sibling answered AFTER stream end when a fast sibling auto-continued mid-stream (#1649)", async () => {
    // Distinct ordering from the headline race (ported from the #1663 attempt's
    // integration scenario): BOTH parallel tool calls are streamed up front and
    // visible in the accumulator. The fast one is answered mid-stream (its 50ms
    // barrier timer fires while the message is still only in the accumulator),
    // then the stream ends with the slow sibling still `input-available`, and
    // the slow RPC result lands only after stream end. The barrier must hold
    // across stream finalize and fire exactly once when the slow result lands —
    // never erroring the slow sibling.
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // gapsBeforeSlow=0 → both tools emitted back-to-back; gapsAfterSlow=24 keeps
    // the stream open (~960ms) so the fast result + timer land mid-stream.
    await agent.setMidStreamParallelToolMode(true, 40, 0, 24);
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      sendChatRequest(ws, [makeUserMessage("delete A and modify B")], {
        clientTools: [
          { name: "fast_tool", description: "Fast client tool" },
          { name: "slow_tool", description: "Slow client tool" }
        ]
      });

      // Wait until BOTH parallel calls are exposed in the accumulator.
      await waitUntil(async () => {
        const fast = tools.state("tc-fast");
        const slow = tools.state("tc-slow");
        return fast === "input-available" && slow === "input-available";
      }, 8000);

      // Answer the fast tool mid-stream with autoContinue.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "fast_tool",
          output: "fast output",
          autoContinue: true
        })
      );

      // Let the stream finish and persist (tc-slow still `input-available`)
      // WITHOUT answering the slow tool yet.
      await waitUntil(async () => {
        return tools.state("tc-slow") === undefined;
      }, 8000);
      // The barrier must still be holding — no continuation, no repair.
      await whileParked(agent, async () => {
        const midLog = (await agent.getResponseLog()) as ChatResponseResult[];
        expect(midLog.filter((entry) => entry.continuation).length).toBe(0);
        expect(repairedToolCallIds.flat()).not.toContain("tc-slow");
      });

      // The slow RPC resolves well after stream end → exactly one continuation.
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-slow",
          toolName: "slow_tool",
          output: "slow output",
          autoContinue: true
        })
      );
      await continuationDone;
      await settled(agent);

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
      expect(repairedToolCallIds.flat()).not.toContain("tc-slow");

      const messages = (await agent.getMessages()) as UIMessage[];
      const partFor = (toolCallId: string) =>
        messages
          .flatMap((m) => m.parts as Array<Record<string, unknown>>)
          .find((p) => p.toolCallId === toolCallId) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-slow").state).toBe("output-available");
      expect(partFor("tc-slow").output).toBe("slow output");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  }, 25000);

  it("holds the parallel barrier for an approval-requested sibling until it is approved (#1649)", async () => {
    // Approval-path variant (ported from the #1663 attempt's approval coverage):
    // a parallel batch where the slow sibling awaits an APPROVAL response rather
    // than a tool result. `_hasIncompleteToolBatch` treats `approval-requested`
    // as pending, so the fast result must not auto-continue until the sibling
    // is approved — then exactly one continuation fires.
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.persistToolCallMessage([
      makeUserMessage("use a tool and ask approval for another"),
      {
        id: "assistant-approval-batch",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-fast",
            toolName: "client_action",
            state: "input-available",
            input: { action: "fast" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-approval",
            toolName: "client_action",
            state: "approval-requested",
            input: { action: "needs-approval" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    const repairedToolCallIds: Array<string[] | undefined> = [];
    const unsubscribe = subscribe("transcript", (event) => {
      if (event.type === "chat:transcript:repaired" && event.name === room) {
        repairedToolCallIds.push(event.payload.toolCallIds);
      }
    });

    try {
      // Fast tool resolves immediately, with autoContinue.
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-fast",
          toolName: "client_action",
          output: "fast output",
          autoContinue: true
        })
      );

      // The approval sibling is still pending: the barrier holds once the
      // result is handled and nothing runs.
      await handled(agent, MSG_TOOL_RESULT);
      await whileParked(agent, async () => {
        const midLog = (await agent.getResponseLog()) as ChatResponseResult[];
        expect(midLog.filter((entry) => entry.continuation).length).toBe(0);
        expect(repairedToolCallIds.flat()).not.toContain("tc-approval");
      });

      // Approving the sibling (with autoContinue) completes the batch.
      const continuationDone = waitForDone(ws, 15000);
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_APPROVAL,
          toolCallId: "tc-approval",
          approved: true,
          autoContinue: true
        })
      );
      await continuationDone;
      await settled(agent);

      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(log.filter((entry) => entry.continuation).length).toBe(1);
      expect(repairedToolCallIds.flat()).not.toContain("tc-approval");

      const messages = (await agent.getMessages()) as UIMessage[];
      const assistant = messages.find(
        (m) => m.id === "assistant-approval-batch"
      )!;
      const partFor = (toolCallId: string) =>
        assistant.parts.find(
          (p) => (p as Record<string, unknown>).toolCallId === toolCallId
        ) as Record<string, unknown>;
      expect(partFor("tc-fast").state).toBe("output-available");
      expect(partFor("tc-approval").state).toBe("approval-responded");
    } finally {
      unsubscribe();
    }

    await closeWS(ws);
  });
});

// ── Client tool schemas ──────────────────────────────────────────

describe("Think — client tool schemas", () => {
  it("clientTools from chat request are passed to the inference loop", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [
        { name: "tool_a", description: "Tool A" },
        {
          name: "tool_b",
          description: "Tool B",
          parameters: { type: "object" }
        }
      ]
    });
    await donePromise;

    const captured = await agent.getCapturedClientTools();
    expect(captured).toBeDefined();
    expect(captured).toHaveLength(2);
    expect(captured![0].name).toBe("tool_a");
    expect(captured![1].name).toBe("tool_b");

    await closeWS(ws);
  });

  it("clientTools from TOOL_RESULT update stored tools", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-schema-update";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "result",
        clientTools: [{ name: "new_tool", description: "New tool" }]
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    const captured = await agent.getCapturedClientTools();
    expect(captured).toBeDefined();
    expect(captured).toHaveLength(1);
    expect(captured![0].name).toBe("new_tool");

    await closeWS(ws);
  });

  it("clear clears stored client tools", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Set tools via a chat request
    await agent.setTextOnlyMode(true);
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "tool_a", description: "Tool A" }]
    });
    await donePromise;

    let captured = await agent.getCapturedClientTools();
    expect(captured).toBeDefined();

    // Clear
    ws.send(JSON.stringify({ type: MSG_CHAT_CLEAR }));
    await handled(agent, MSG_CHAT_CLEAR);

    captured = await agent.getCapturedClientTools();
    expect(captured).toBeUndefined();

    await closeWS(ws);
  });

  it("new request without clientTools clears stored tools", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // First request with tools
    await agent.setTextOnlyMode(true);
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "tool_a", description: "Tool A" }]
    });
    await donePromise;

    let captured = await agent.getCapturedClientTools();
    expect(captured).toBeDefined();

    // Second request explicitly without tools
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello again")], {
      clientTools: []
    });
    await donePromise;

    captured = await agent.getCapturedClientTools();
    expect(captured).toBeUndefined();

    await closeWS(ws);
  });

  it("new request with no clientTools key clears stored tools", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // A client that runs tools sends the first request.
    await agent.setTextOnlyMode(true);
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "tool_a", description: "Tool A" }]
    });
    await donePromise;
    expect(await agent.getCapturedClientTools()).toHaveLength(1);

    // A client that runs none sends the next one, with no `clientTools` key.
    // Its turn must not offer the model the first client's tools.
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello again")]);
    await donePromise;

    expect(await agent.getCapturedClientTools()).toBeUndefined();

    await closeWS(ws);
  });
});

// Successors of "Think — client tool schemas", through the tools each turn
// is offered (`beforeTurn`'s `ctx.tools`), not the class's stored registry.
describe("Think — the client tools a turn is offered", () => {
  async function chatTurn(
    ws: WebSocket,
    text: string,
    extra?: Record<string, unknown>
  ) {
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage(text)], extra);
    await done;
  }

  it("offers the model the client tools a tab's request declares", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);

    await chatTurn(ws, "hello", {
      clientTools: [
        { name: "tool_a", description: "Tool A" },
        {
          name: "tool_b",
          description: "Tool B",
          parameters: { type: "object" }
        }
      ]
    });

    expect(await agent.getLastTurnToolNames()).toEqual(
      expect.arrayContaining(["tool_a", "tool_b"])
    );
    await closeWS(ws);
  });

  it("offers the continuation the client tools its tool result declares", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);
    const toolCallId = "tc-offered-update";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    const done = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "result",
        autoContinue: true,
        clientTools: [{ name: "new_tool", description: "New tool" }]
      })
    );
    await done;

    expect(await agent.getLastTurnToolNames()).toContain("new_tool");
    await closeWS(ws);
  });

  it("offers a server turn the tab's client tools, and none once the chat is cleared", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);
    await chatTurn(ws, "hello", {
      clientTools: [{ name: "tool_a", description: "Tool A" }]
    });

    await agent.saveMessagesForTest("from the server");
    expect(await agent.getLastTurnToolNames()).toContain("tool_a");

    ws.send(JSON.stringify({ type: MSG_CHAT_CLEAR }));
    await handled(agent, MSG_CHAT_CLEAR);
    await agent.saveMessagesForTest("from the server, after the clear");
    expect(await agent.getLastTurnToolNames()).not.toContain("tool_a");
    await closeWS(ws);
  });

  // Successor of "a duplicate tool result from another tab leaves the stored
  // tools".
  it("offers a server turn the tools of the tab whose result settled the call, not a late duplicate's", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws: tabA } = await connectWS(room);
    await collectMessages(tabA, 3);
    const { ws: tabB } = await connectWS(room);
    await collectMessages(tabB, 3);
    await agent.setTextOnlyMode(true);
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage("tc-two-tabs-offered", "client_action", "input-available")
    ]);
    const result = (name: string) =>
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-two-tabs-offered",
        toolName: "client_action",
        output: "result",
        clientTools: [{ name, description: "A tab's tool" }]
      });

    tabA.send(result("tool_of_a"));
    await handled(agent, MSG_TOOL_RESULT);
    tabB.send(result("tool_of_b"));
    await handled(agent, MSG_TOOL_RESULT, 2);

    await agent.saveMessagesForTest("from the server");
    const offered = await agent.getLastTurnToolNames();
    expect(offered).toContain("tool_of_a");
    expect(offered).not.toContain("tool_of_b");
    await closeWS(tabA);
    await closeWS(tabB);
  });

  it.each([
    ["an empty clientTools", { clientTools: [] }],
    ["no clientTools key", undefined]
  ] as const)(
    "offers no earlier client tools to a request with %s",
    async (_label, extra) => {
      const room = crypto.randomUUID();
      const agent = await freshAgent(room);
      const { ws } = await connectWS(room);
      await collectMessages(ws, 3);
      await agent.setTextOnlyMode(true);
      await chatTurn(ws, "hello", {
        clientTools: [{ name: "tool_a", description: "Tool A" }]
      });
      expect(await agent.getLastTurnToolNames()).toContain("tool_a");

      await chatTurn(ws, "hello again", extra);
      expect(await agent.getLastTurnToolNames()).not.toContain("tool_a");
      // Nor does a server turn after it.
      await agent.saveMessagesForTest("from the server");
      expect(await agent.getLastTurnToolNames()).not.toContain("tool_a");
      await closeWS(ws);
    }
  );
});

describe("Think — before-turn repair", () => {
  it("a continuation turn keeps the client tool call its reply still waits on, and does not call the model", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The client sent the schema of `client_action`, and the latest reply
    // ended on a call to it that nobody has answered.
    await agent.setTextOnlyMode(true);
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    await agent.persistToolCallMessage([
      makeUserMessage("earlier"),
      makeToolMessage("tc-earlier", "server_action", "input-available"),
      makeUserMessage("do it"),
      makeToolMessage("tc-keep", "client_action", "input-available")
    ]);

    const modelCalls = ((await agent.getTextOnlyPromptsForTest()) as unknown[])
      .length;

    // The app continues that reply. The call is still the client's to
    // answer, so there is nothing to continue yet: the turn never calls the
    // model. The result says why, and names no request.
    expect(await agent.continueLastTurnForTest()).toEqual({
      requestId: "",
      status: "skipped",
      reason: "awaiting-client"
    });
    expect(
      ((await agent.getTextOnlyPromptsForTest()) as unknown[]).length
    ).toBe(modelCalls);

    // A skipped call leaves the chat as it found it, the reply the chat
    // moved past included.
    expect(
      await agent.probeToolPartStateForTest({ toolCallId: "tc-keep" })
    ).toEqual({ state: "input-available" });
    expect(
      await agent.probeToolPartStateForTest({ toolCallId: "tc-earlier" })
    ).toEqual({ state: "input-available" });

    await closeWS(ws);
  });

  it("an empty saveMessages still asks the model while the reply waits on a client tool call", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // As above: the latest reply ended on a call to the client's tool that
    // nobody has answered.
    await agent.setTextOnlyMode(true);
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    await agent.persistToolCallMessage([
      makeUserMessage("do it"),
      makeToolMessage("tc-pending", "client_action", "input-available")
    ]);
    const modelCalls = ((await agent.getTextOnlyPromptsForTest()) as unknown[])
      .length;

    // Only a continuation waits for the client. A new turn with no new
    // message is a new reply over the history, so it calls the model.
    expect(await agent.saveNoMessagesForTest()).toBe("completed");
    expect(
      ((await agent.getTextOnlyPromptsForTest()) as unknown[]).length
    ).toBe(modelCalls + 1);

    await closeWS(ws);
  });

  it("a repair after a continuation turn ended does not run as a continuation", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    // A continuation turn runs to its end.
    expect((await agent.continueLastTurnForTest()).status).toBe("completed");

    // Outside a turn the repair settles everything. It must not remember
    // that the last turn was a continuation and keep the client's call.
    const repaired = (await agent.repairToolTranscriptPartsForTest([
      makeUserMessage("do it"),
      makeToolMessage("tc-after", "client_action", "input-available")
    ])) as UIMessage[];
    expect(repaired[1].parts[0]).toMatchObject({ state: "output-error" });

    await closeWS(ws);
  });

  it("refuses to build a continuation's request over a call a client still owns", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    await agent.persistToolCallMessage([
      makeUserMessage("do it"),
      makeToolMessage("tc-guard", "client_action", "input-available")
    ]);

    // A continuation that reached the request builder without the check at
    // its entry: the rule holds where the request is built.
    expect(await agent.assembleAsContinuationForTest()).toContain(
      "cannot call the model while its reply waits on a client for tool call(s) tc-guard"
    );
    expect(
      await agent.probeToolPartStateForTest({ toolCallId: "tc-guard" })
    ).toEqual({ state: "input-available" });

    await closeWS(ws);
  });

  it("a continuation whose repair throws is settled and reported", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    // An earlier reply holds a call the app's `repairInterruptedToolPart`
    // override throws on. The latest reply ended on a client tool call.
    await agent.persistToolCallMessage([
      makeUserMessage("earlier"),
      makeToolMessage("tc-throws", "throwing_repair", "input-available"),
      makeUserMessage("do it"),
      makeToolMessage("tc-answered", "client_action", "input-available")
    ]);

    // The client's answer starts a continuation, whose repair throws.
    donePromise = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-answered",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    const frames = await donePromise;

    // It is reported like any continuation that failed before its stream.
    expect(
      frames.find((frame) => frame.type === MSG_CHAT_RESPONSE && frame.done)
    ).toMatchObject({ error: true, continuation: true });
    // And it is settled: left marked as running, every later tool result
    // would wait behind it for good.
    await waitUntil(
      async () => (await agent.getContinuationSlotsForTest()).pending === false
    );
    expect(await agent.getContinuationSlotsForTest()).toEqual({
      pending: false,
      next: false
    });

    await closeWS(ws);
  });

  it("a continuation whose repair throws ends its request, and a later answer's continuation still runs", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    // An earlier reply holds a call the app's `repairInterruptedToolPart`
    // override throws on. The latest reply ended on a client tool call.
    await agent.persistToolCallMessage([
      makeUserMessage("earlier"),
      makeToolMessage("tc-throws", "throwing_repair", "input-available"),
      makeUserMessage("do it"),
      makeToolMessage("tc-answered", "client_action", "input-available")
    ]);
    const answer = (toolCallId: string) =>
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId,
          toolName: "client_action",
          output: "done",
          autoContinue: true
        })
      );
    const failed = (frames: Array<Record<string, unknown>>) =>
      frames.find((frame) => frame.type === MSG_CHAT_RESPONSE && frame.done);

    // The client's answer starts a continuation, whose repair throws. It
    // ends like any continuation that failed before its stream.
    donePromise = waitForDone(ws);
    answer("tc-answered");
    expect(failed(await donePromise)).toMatchObject({
      error: true,
      continuation: true
    });

    // It is settled: a later answer's continuation runs (and, with the same
    // repair, ends the same way) instead of waiting behind it for good.
    await agent.persistToolCallMessage([
      makeUserMessage("again"),
      makeToolMessage("tc-later", "client_action", "input-available")
    ]);
    donePromise = waitForDone(ws);
    answer("tc-later");
    expect(failed(await donePromise)).toMatchObject({
      error: true,
      continuation: true
    });

    await closeWS(ws);
  });

  it("a duplicate tool result from another tab leaves the stored tools", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws: tabA } = await connectWS(room);
    await collectMessages(tabA, 3);
    const { ws: tabB } = await connectWS(room);
    await collectMessages(tabB, 3);
    const toolsOfA = [{ name: "client_action", description: "Tab A's tool" }];
    const toolsOfB = [{ name: "other_action", description: "Tab B's tool" }];

    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage("tc-two-tabs", "client_action", "input-available")
    ]);

    const result = (clientTools: unknown) =>
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-two-tabs",
        toolName: "client_action",
        output: "result",
        clientTools
      });
    // Tab A's result settles the call and lists its tools.
    tabA.send(result(toolsOfA));
    await waitUntil(
      async () =>
        (await agent.probeToolPartStateForTest({ toolCallId: "tc-two-tabs" }))
          .state === "output-available"
    );
    expect(await agent.getCapturedClientTools()).toEqual(toolsOfA);

    // Tab B answers the same call late, listing other tools. Its result
    // settles nothing, so the stored tools stay.
    tabB.send(result(toolsOfB));
    await handled(agent, MSG_TOOL_RESULT, 2);
    expect(await agent.getCapturedClientTools()).toEqual(toolsOfA);

    await closeWS(tabA);
    await closeWS(tabB);
  });

  it("leaves the reasoning a reply ends in out of the request that continues it, and keeps it stored", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    // The reply ran a tool and was cut off right after the model's reasoning
    // for the next step. Sent as it is, Anthropic rejects the request: the
    // assistant message's final block is a thinking block.
    await agent.persistToolCallMessage([
      makeUserMessage("look it up"),
      {
        id: "assistant-reasoning",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-client_action",
            toolCallId: "tc-done",
            state: "output-available",
            input: { action: "test" },
            output: "found"
          },
          { type: "step-start" },
          {
            type: "reasoning",
            text: "It was found, so",
            state: "done",
            providerMetadata: { anthropic: { signature: "sig" } }
          }
        ]
      } as unknown as UIMessage
    ]);

    expect((await agent.continueLastTurnForTest()).status).toBe("completed");

    // The stored reply keeps its reasoning and its result.
    const stored = ((await agent.getMessages()) as UIMessage[]).find(
      (message) => message.id === "assistant-reasoning"
    );
    expect(stored?.parts.map((part) => part.type).slice(0, 4)).toEqual([
      "step-start",
      "tool-client_action",
      "step-start",
      "reasoning"
    ]);
    // The continuation's answer follows it (as before this rule, in a
    // message of its own here).
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages.at(-1)?.parts.at(-1)).toMatchObject({ type: "text" });
    // And no assistant message of the model request ends in reasoning.
    const prompt = (
      (await agent.getTextOnlyPromptsForTest()) as Array<
        Array<{ role: string; content: unknown }>
      >
    ).at(-1)!;
    const lastBlocks = prompt
      .filter((message) => message.role === "assistant")
      .map((message) =>
        Array.isArray(message.content)
          ? (message.content.at(-1) as { type?: string } | undefined)?.type
          : "text"
      );
    expect(lastBlocks).not.toContain("reasoning");
    expect(prompt.at(-1)?.role).toBe("tool");

    await closeWS(ws);
  });

  it("a new question settles the client tool call an earlier reply still waits on", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    let donePromise = waitForDone(ws);
    const clientTools = [
      { name: "client_action", description: "A client tool" }
    ];
    sendChatRequest(ws, [makeUserMessage("hello")], { clientTools });
    await donePromise;
    await agent.persistToolCallMessage([
      makeUserMessage("do it"),
      makeToolMessage("tc-moved-past", "client_action", "input-available")
    ]);

    donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("never mind")], { clientTools });
    await donePromise;

    // The text tells the model the truth: the client's tool may have run.
    expect(
      await agent.probeToolPartStateForTest({ toolCallId: "tc-moved-past" })
    ).toEqual({
      state: "output-error",
      errorText:
        "The conversation moved on before this tool call was answered. The tool may still have run."
    });

    await closeWS(ws);
  });
});

// ── Broadcast and persistence ────────────────────────────────────

describe("Think — tool broadcast and persistence", () => {
  it("broadcasts MESSAGE_UPDATED after tool result", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-broadcast";
    await agent.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    const updatePromise = waitForMessageOfType(ws, MSG_MESSAGE_UPDATED);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "result"
      })
    );

    const update = await updatePromise;
    expect(update.type).toBe(MSG_MESSAGE_UPDATED);
    const message = update.message as Record<string, unknown>;
    expect(message).toBeDefined();

    await closeWS(ws);
  });

  it("tool state survives across agent instances", async () => {
    const room = crypto.randomUUID();
    const agent1 = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const toolCallId = "tc-persist";
    await agent1.persistToolCallMessage([
      makeUserMessage("hello"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "persisted result"
      })
    );

    await handled(agent1, MSG_TOOL_RESULT);
    await closeWS(ws);

    // Get a new agent instance (same room = same DO)
    const agent2 = await freshAgent(room);
    const messages = (await agent2.getMessages()) as UIMessage[];
    const toolPart = messages.find((m) => m.role === "assistant")!
      .parts[0] as Record<string, unknown>;
    expect(toolPart.state).toBe("output-available");
    expect(toolPart.output).toBe("persisted result");
  });

  it("other tabs receive continuation stream chunks", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws: ws1 } = await connectWS(room);
    const { ws: ws2 } = await connectWS(room);
    await collectMessages(ws1, 3);
    await collectMessages(ws2, 3);

    // Tab 1 sends chat
    const donePromise1 = waitForDone(ws1);
    sendChatRequest(ws1, [makeUserMessage("use tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise1;
    await settled(agent);

    // Tab 1 sends tool result with autoContinue
    const continuationDone1 = waitForDone(ws1, 15000);
    const continuationDone2 = waitForDone(ws2, 15000);
    ws1.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );

    await continuationDone1;
    // Tab 2 should also receive the continuation stream
    const tab2Messages = await continuationDone2;
    const tab2Done = tab2Messages.find(
      (m) => m.type === MSG_CHAT_RESPONSE && m.done === true
    );
    expect(tab2Done).toBeDefined();

    await closeWS(ws1);
    await closeWS(ws2);
  });
});

// ── Resume coordination during pending continuation ──────────────

describe("resume coordination during pending continuation", () => {
  it("does not send STREAM_RESUME_NONE for an immediate resume request after tool output", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const userMsg: UIMessage = {
      id: "msg-immediate-resume-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;

    const initialDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-immediate-resume",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;

    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-immediate-resume",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-immediate-resume",
            state: "input-available",
            input: { action: "test" }
          }
        ]
      } as unknown as UIMessage
    ]);

    const resumeResponse = Promise.race([
      waitForMessageOfType(ws, MSG_STREAM_RESUMING, 5000).then(
        () => "resuming" as const
      ),
      waitForMessageOfType(ws, MSG_STREAM_RESUME_NONE, 5000).then(
        () => "none" as const
      )
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-immediate-resume",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    ws.send(JSON.stringify({ type: MSG_STREAM_RESUME_REQUEST }));

    // The tab takes the stream it is offered, as a tab does: the end
    // follows the replay.
    const offered = waitForMessageOfType(ws, MSG_STREAM_RESUMING, 5000).then(
      (frame) => {
        ws.send(
          JSON.stringify({
            type: "cf_agent_stream_resume_ack",
            id: (frame as { id?: string }).id
          })
        );
      },
      () => undefined
    );
    const done = waitForDone(ws, 10000);
    const result = await resumeResponse;
    expect(result).toBe("resuming");
    await offered;

    await done;
    await closeWS(ws);
  });

  it("tells a tab that asks to resume while a tool result is still being applied to wait for its continuation", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const userMsg: UIMessage = {
      id: "msg-resume-during-apply-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;
    const initialDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-resume-during-apply",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;
    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-resume-during-apply",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-resume-during-apply",
            state: "input-available",
            input: { action: "test" }
          }
        ]
      } as unknown as UIMessage
    ]);

    // Every frame the tab gets from here on, in order.
    const frames: Array<{ type?: string; probeId?: string; id?: string }> = [];
    ws.addEventListener("message", (event: MessageEvent) => {
      try {
        frames.push(JSON.parse(event.data as string));
      } catch {
        // Not a protocol frame.
      }
    });
    const answersToProbe = () =>
      frames.filter((frame) => frame.probeId === "p-apply");

    // The result's apply is slow (storage): it is still running when the
    // tab asks whether there is a stream to resume.
    await agent.holdNextInteractionApplyForTest();
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-resume-during-apply",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    await vi.waitFor(async () => {
      expect(await agent.interactionApplyHeldForTest()).toBe(true);
    });
    ws.send(
      JSON.stringify({ type: MSG_STREAM_RESUME_REQUEST, probeId: "p-apply" })
    );

    // While the apply is still held, the probe is told to keep waiting, and
    // is not told there is nothing to resume.
    await vi.waitFor(() => {
      expect(answersToProbe().map((frame) => frame.type)).toEqual([
        MSG_STREAM_PENDING
      ]);
    });
    expect(await agent.interactionApplyHeldForTest()).toBe(true);

    await agent.releaseInteractionApplyForTest();
    await waitForDone(ws, 10000);
    // The probe is then told which continuation it waits for, and that
    // continuation's stream is the one offered: never "nothing to resume".
    const resumeFrames = frames.filter(
      (frame) =>
        frame.type === MSG_STREAM_PENDING ||
        frame.type === MSG_STREAM_RESUMING ||
        frame.type === MSG_STREAM_RESUME_NONE
    );
    const continuationId = resumeFrames[1]?.id;
    expect(continuationId).toEqual(expect.any(String));
    expect(resumeFrames).toEqual([
      { type: MSG_STREAM_PENDING, probeId: "p-apply" },
      { type: MSG_STREAM_PENDING, probeId: "p-apply", id: continuationId },
      { type: MSG_STREAM_RESUMING, id: continuationId }
    ]);
    await closeWS(ws);
  });

  // The test above holds the answer's apply with a latch on the class's
  // apply queue. This one is the same moment as a tab meets it: the answer
  // and the resume request sent one after the other.
  it("tells a tab that answers a tool call and asks to resume in the same breath to wait for the continuation, never that nothing streams", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const userMsg: UIMessage = {
      id: "msg-resume-during-apply-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;
    const initialDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-resume-during-apply",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;
    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-resume-during-apply",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-resume-during-apply",
            state: "input-available",
            input: { action: "test" }
          }
        ]
      } as unknown as UIMessage
    ]);

    // Every frame the tab gets from here on, in order.
    const frames: Array<{ type?: string; probeId?: string; id?: string }> = [];
    ws.addEventListener("message", (event: MessageEvent) => {
      try {
        frames.push(JSON.parse(event.data as string));
      } catch {
        // Not a protocol frame.
      }
    });
    const answersToProbe = () =>
      frames.filter((frame) => frame.probeId === "p-apply");

    // The continuation's model is held before its first chunk, so nothing
    // streams yet when the tab's resume request is handled: it follows the
    // answer on the same socket, with nothing in between.
    await agent.setSlowStreamMode(true, 10, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-resume-during-apply",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    ws.send(
      JSON.stringify({ type: MSG_STREAM_RESUME_REQUEST, probeId: "p-apply" })
    );

    // The probe is told to keep waiting, not that there is nothing to
    // resume.
    await vi.waitFor(() => {
      expect(answersToProbe().map((frame) => frame.type)).toContain(
        MSG_STREAM_PENDING
      );
    });
    const done = waitForDone(ws, 10000);
    await agent.releaseSlowStreamForTest();
    await done;
    // Then it is offered the continuation's stream: the one it was told to
    // wait for, when it was told which.
    const resumeFrames = frames.filter(
      (frame) =>
        frame.type === MSG_STREAM_PENDING ||
        frame.type === MSG_STREAM_RESUMING ||
        frame.type === MSG_STREAM_RESUME_NONE
    );
    expect(resumeFrames.map((frame) => frame.type)).not.toContain(
      MSG_STREAM_RESUME_NONE
    );
    expect(resumeFrames[0]?.type).toBe(MSG_STREAM_PENDING);
    const offered = resumeFrames.at(-1);
    expect(offered?.type).toBe(MSG_STREAM_RESUMING);
    expect(offered?.id).toEqual(expect.any(String));
    for (const frame of resumeFrames) {
      if (frame.id !== undefined) expect(frame.id).toBe(offered?.id);
    }
    await closeWS(ws);
  });

  it("continues when the initiating connection closes before coalescing finishes", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const userMsg: UIMessage = {
      id: "msg-close-before-coalesce-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;

    const initialDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-close-before-coalesce",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;

    await agent.clearResponseLog();
    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-close-before-coalesce",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-close-before-coalesce",
            state: "input-available",
            input: { action: "test" }
          }
        ]
      } as unknown as UIMessage
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-close-before-coalesce",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );

    await handled(agent, MSG_TOOL_RESULT);
    await closeWS(ws);

    await waitUntil(async () => {
      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      return log.some((entry) => entry.continuation);
    }, 10000);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.some((entry) => entry.continuation)).toBe(true);
  });

  it("holds STREAM_RESUME_REQUEST while continuation is pending", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const userMsg: UIMessage = {
      id: "msg-resume-hold-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;

    const initialDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-resume-hold",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;

    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-resume-hold",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-resume-hold",
            state: "input-available",
            input: { action: "test" }
          }
        ]
      } as unknown as UIMessage
    ]);

    // Park the continuation before its stream starts: the resume request
    // must arrive while it is pending, whatever the machine's speed.
    await agent.holdContinuationStartForTest();
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-resume-hold",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);

    // Held: the client is told a stream is pending, not that there is none.
    const pending = waitForMessageOfType(ws, MSG_STREAM_PENDING, 3000);
    const resuming = waitForMessageOfType(ws, MSG_STREAM_RESUMING, 10000);
    const done = waitForDone(ws, 10000);
    // Awaited below; a failure before then must not surface unhandled.
    resuming.catch(() => {});
    done.catch(() => {});
    try {
      ws.send(JSON.stringify({ type: MSG_STREAM_RESUME_REQUEST }));
      await pending;
    } finally {
      // Once the continuation streams, the held request resumes it.
      await agent.releaseContinuationStartForTest();
    }
    expect(await resuming).toMatchObject({ type: MSG_STREAM_RESUMING });
    await done;
    await closeWS(ws);
  });

  it("releases a held STREAM_RESUME_REQUEST when the continuation fails before streaming", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const userMsg: UIMessage = {
      id: "msg-resume-fail-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;

    const initialDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-resume-fail",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;

    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-resume-fail",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-resume-fail",
            state: "input-available",
            input: { action: "test" }
          }
        ]
      } as unknown as UIMessage
    ]);

    // Park the continuation before its stream starts, so the resume request
    // is held against it rather than racing the failure.
    await agent.setFailContinuationBeforeStream(true);
    await agent.holdContinuationStartForTest();
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-resume-fail",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );
    await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);

    const pendingPromise = waitForMessageOfType(ws, MSG_STREAM_PENDING, 3000);
    ws.send(
      JSON.stringify({
        type: MSG_STREAM_RESUME_REQUEST,
        probeId: "probe-failed-continuation"
      })
    );
    await pendingPromise;

    // Without STREAM_RESUME_NONE the client keeps waiting for a stream that
    // never starts.
    const nonePromise = waitForMessageOfType(ws, MSG_STREAM_RESUME_NONE, 3000);
    await agent.releaseContinuationStartForTest();
    expect(await nonePromise).toMatchObject({ type: MSG_STREAM_RESUME_NONE });

    await closeWS(ws);
  });

  it("correlates idle STREAM_RESUME_NONE after a continuation completes", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws: ws1 } = await connectWS(room);
    const { ws: ws2 } = await connectWS(room);
    await collectMessages(ws2, 3);

    const userMsg: UIMessage = {
      id: "msg-resume-none-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;

    const initialDone = waitForDone(ws1, 10000);
    ws1.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-resume-none",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;

    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-resume-none",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-resume-none",
            state: "input-available",
            input: { action: "test" }
          }
        ]
      } as unknown as UIMessage
    ]);

    ws1.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-resume-none",
        toolName: "client_action",
        output: "done",
        autoContinue: true
      })
    );

    await waitForDone(ws1, 10000);
    await settled(agent);

    const nonePromise = waitForMessageOfType(ws2, MSG_STREAM_RESUME_NONE, 3000);
    ws2.send(
      JSON.stringify({
        type: MSG_STREAM_RESUME_REQUEST,
        probeId: "probe-idle-continuation"
      })
    );

    const noneMsg = await nonePromise;
    expect(noneMsg).toMatchObject({
      type: MSG_STREAM_RESUME_NONE,
      reason: "idle",
      probeId: "probe-idle-continuation"
    });

    await closeWS(ws1);
    await closeWS(ws2);
  });
});

// ── Deferred continuation ────────────────────────────────────────

describe("deferred continuation", () => {
  it("coalesces parallel tool results into a single continuation regardless of arrival order (#1649)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const userMsg: UIMessage = {
      id: "msg-deferred-user",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    } as UIMessage;

    const initialDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-deferred",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [userMsg] })
        }
      })
    );
    await initialDone;

    await agent.persistToolCallMessage([
      userMsg,
      {
        id: "assistant-deferred-1",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-deferred-1",
            state: "input-available",
            input: { action: "first" }
          },
          {
            type: "tool-client_action",
            toolCallId: "tc-deferred-2",
            state: "input-available",
            input: { action: "second" }
          }
        ]
      } as unknown as UIMessage
    ]);
    await agent.clearResponseLog();

    // First result arrives and auto-continues — but the second tool call is
    // still in flight, so no continuation may run yet (it would error the
    // sibling via transcript repair).
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-deferred-1",
        toolName: "client_action",
        output: "first done",
        autoContinue: true
      })
    );

    // The batch is still incomplete: once the result is handled and nothing
    // runs, no continuation has started.
    await handled(agent, MSG_TOOL_RESULT);
    await whileParked(agent, async () => {
      const parked = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(parked.filter((entry) => entry.continuation).length).toBe(0);
    });
    let log: ChatResponseResult[];

    // Second result completes the batch: exactly one continuation runs.
    const continuationDone = waitForDone(ws, 10000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-deferred-2",
        toolName: "client_action",
        output: "second done",
        autoContinue: true
      })
    );
    await continuationDone;
    await settled(agent);

    log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.filter((entry) => entry.continuation).length).toBe(1);

    const stored = await agent.getMessages();
    const assistantMessages = (stored as UIMessage[]).filter(
      (m: UIMessage) => m.role === "assistant"
    );
    expect(assistantMessages.length).toBeGreaterThanOrEqual(2);

    await closeWS(ws);
  });
});

// ── Chained client tools (#2443) ─────────────────────────────────

describe("Think — chained client tools across continuations (#2443)", () => {
  type ChainAgent = Awaited<ReturnType<typeof freshAgent>>;

  function sendToolResult(ws: WebSocket, toolCallId: string, output: string) {
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output,
        autoContinue: true
      })
    );
  }

  async function waitForIdle(agent: ChainAgent) {
    await waitUntil(async () => !(await agent.isChatTurnActiveForTest()), 8000);
  }

  // The user turn ends on `tc-chain-1`, waiting for the client.
  async function startChain(agent: ChainAgent, room: string) {
    await agent.setChainedClientToolMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    sendChatRequest(ws, [makeUserMessage("do two steps")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await waitUntil(
      async () => (await agent.getChainedModelCallsForTest()).length === 1
    );
    await waitForIdle(agent);
    return ws;
  }

  // A fast client tool answers `tc-chain-2` while the continuation that
  // called it still streams, and the coalesce timer fires only after that
  // turn has settled: the ordering that stalled the chat.
  async function answerMidStreamThenSettle(agent: ChainAgent, ws: WebSocket) {
    await waitUntil(() => agent.isChainedStreamHeldForTest(), 8000);
    await agent.holdCoalesceTimerForTest();
    sendToolResult(ws, "tc-chain-2", "step two");
    await waitUntil(
      async () => (await agent.getContinuationSlotsForTest()).pending
    );
    await agent.releaseChainedStreamForTest();
    await waitForIdle(agent);
    await agent.releaseCoalesceTimerForTest();
  }

  async function expectOneContinuationPerStep(agent: ChainAgent) {
    await waitUntil(
      async () => (await agent.getChainedModelCallsForTest()).length >= 3,
      4000
    );
    await waitForIdle(agent);
    await settled(agent);
    expect(await agent.getChainedModelCallsForTest()).toEqual([0, 1, 2]);
  }

  it("runs the next continuation when a client tool result lands while a continuation streams", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const ws = await startChain(agent, room);
    sendToolResult(ws, "tc-chain-1", "step one");

    await answerMidStreamThenSettle(agent, ws);

    await expectOneContinuationPerStep(agent);
    await closeWS(ws);
  }, 30000);

  it("asks the model a third time when a tab answers the second client tool while the first continuation streams", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const ws = await startChain(agent, room);
    const tools = watchToolFrames(ws);
    sendToolResult(ws, "tc-chain-1", "step one");

    // The first continuation calls `tc-chain-2` and its stream is held open.
    // The tab answers that call before the stream ends.
    await waitUntil(() => agent.isChainedStreamHeldForTest(), 8000);
    sendToolResult(ws, "tc-chain-2", "step two");
    await waitUntil(
      async () => tools.state("tc-chain-2") === "output-available",
      8000
    );
    await agent.releaseChainedStreamForTest();

    // The model is asked once per step: the user turn, then one
    // continuation for each answered call.
    await expectOneContinuationPerStep(agent);
    await closeWS(ws);
  }, 30000);

  it("runs one continuation, not two, when a result repeats before the stream", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const ws = await startChain(agent, room);

    // A second result for `tc-chain-1` lands after the first continuation
    // took its pending but before its stream starts. The call is already
    // answered, so it schedules no next one.
    await agent.holdContinuationStartForTest();
    sendToolResult(ws, "tc-chain-1", "step one");
    await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);
    sendToolResult(ws, "tc-chain-1", "step one (retried)");
    await handled(agent, MSG_TOOL_RESULT, 2);
    expect((await agent.getContinuationSlotsForTest()).next).toBe(false);
    await agent.releaseContinuationStartForTest();

    await answerMidStreamThenSettle(agent, ws);

    // Running a second continuation would call the model again with a
    // transcript ending in text.
    await expectOneContinuationPerStep(agent);
    await closeWS(ws);
  }, 30000);
});

// ── Tool results that have nothing left to continue ──────────────

describe("Think — a tool result while the reply is being stored", () => {
  it("is stored with the reply, and the model answers it", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    // The turn ends on a client tool call. Its store is held open after the
    // reply was built and before it is written.
    await agent.holdReplyStoreForTest();
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await waitUntil(() => agent.isReplyStoreHeldForTest(), 8000);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await waitUntil(
      async () => tools.state("tc-client-1") === "output-available"
    );
    await handled(agent, MSG_TOOL_RESULT);
    await agent.releaseReplyStoreForTest();

    // The continuation answers after the tool call's reply.
    await waitUntil(async () => {
      const stored = (await agent.getMessages()) as UIMessage[];
      return stored.length >= 3;
    }, 8000);
    const stored = (await agent.getMessages()) as UIMessage[];
    const part = stored
      .flatMap((m) => m.parts as Array<Record<string, unknown>>)
      .find((p) => p.toolCallId === "tc-client-1");
    expect(part?.state).toBe("output-available");
    expect(part?.output).toBe("tool output");
    expect(stored.at(-1)?.role).toBe("assistant");
    expect(await agent.waitUntilStableForTest({ timeout: 2000 })).toBe(true);
    await closeWS(ws);
  });
});

describe("Think — a subclass that wraps tool result applies", () => {
  it("sees a client tool result", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.persistToolCallMessage([
      makeUserMessage("use client tool"),
      makeToolMessage("tc-hook", "client_action", "input-available")
    ]);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-hook",
        toolName: "client_action",
        output: "done",
        autoContinue: false
      })
    );
    await waitUntil(async () => {
      const stored = (await agent.getMessages()) as UIMessage[];
      return JSON.stringify(stored).includes("output-available");
    });

    expect(await agent.getInteractionAppliesSeenForTest()).toBe(1);
    await closeWS(ws);
  });
});

describe("Think — a client copy of a reply that is behind", () => {
  it("does not shorten the stored reply", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const question = makeUserMessage("count");
    // A reply stopped mid-text. The server stored every chunk it streamed.
    const stored: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "One, two, three", state: "streaming" }
      ]
    };
    await agent.persistToolCallMessage([question, stored]);

    // The tab that pressed stop drew one chunk fewer, and sends that copy
    // with its next question.
    const behind: UIMessage = {
      ...stored,
      parts: [
        { type: "step-start" },
        { type: "text", text: "One, two", state: "done" }
      ]
    };
    const done = waitForDone(ws);
    sendChatRequest(ws, [question, behind, makeUserMessage("go on")]);
    await done;

    const after = (await agent.getMessages()) as UIMessage[];
    expect(after.find((m) => m.id === stored.id)?.parts).toEqual(stored.parts);
    await closeWS(ws);
  });
});

describe("Think — waiting on a client after an upgrade", () => {
  it("does not wait on a server tool call an older release stored in the latest reply", async () => {
    const agent = await freshAgent();
    // An older release stored a stopped reply as it was, with its server
    // tool call unanswered. Nothing will ever answer it.
    await agent.persistToolCallMessage([
      makeUserMessage("search for it"),
      makeToolMessage("tc-dead", "serverSearch", "input-available")
    ]);

    expect(await agent.waitUntilStableForTest({ timeout: 500 })).toBe(true);
  });

  it("still waits on a tool the server declares and a client answers", async () => {
    const agent = await freshAgent();
    await agent.setDeclaredClientToolForTest(true);
    await agent.persistToolCallMessage([
      makeUserMessage("ask me"),
      makeToolMessage("tc-ask", "askUser", "input-available")
    ]);

    expect(await agent.waitUntilStableForTest({ timeout: 500 })).toBe(false);
  });
});

describe("Think — tool results with nothing to continue", () => {
  it("a tool result is stored, not continued, once a message was appended without a turn", async () => {
    const room = crypto.randomUUID();
    const dropped: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:continuation:dropped" && event.name === room) {
        dropped.push(event.payload.reason);
      }
    });
    onTestFinished(unsubscribe);
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Turn 1 ends on a client tool call.
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await settled(agent);

    // While the tool runs in the tab, the app appends a status message.
    const note = (await agent.appendNoteForTest(
      "Background job finished."
    )) as unknown as UIMessage;
    const beforeResult = (await agent.getMessages()) as UIMessage[];
    expect(beforeResult.at(-1)?.id).toBe(note.id);

    // The tool result arrives. It is stored, and the conversation moved
    // on, so the model is not asked: the request would end in the note.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await handled(agent, MSG_TOOL_RESULT);
    // The continuation is decided after the message is handled.
    await vi.waitFor(() => expect(dropped).toEqual(["moved_on"]), {
      timeout: 5000,
      interval: 10
    });

    const stored = (await agent.getMessages()) as UIMessage[];
    expect(stored.map((m) => m.id)).toEqual(beforeResult.map((m) => m.id));
    expect(stored.at(-1)).toEqual(note);
    const call = stored
      .flatMap((m) => m.parts)
      .find(
        (part) => "toolCallId" in part && part.toolCallId === "tc-client-1"
      );
    expect(call).toMatchObject({ state: "output-available" });
    expect(dropped).toEqual(["moved_on"]);
    await closeWS(ws);
  });

  it("a second tab's result for an answered call does not continue again", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws: tabA } = await connectWS(room);
    const { ws: tabB } = await connectWS(room);
    await collectMessages(tabA, 3);

    // Turn 1 ends on a client tool call; both tabs run the tool.
    const done = waitForDone(tabA);
    sendChatRequest(tabA, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await settled(agent);

    // Tab A's result continues the reply.
    const continued = waitForDone(tabA, 15000);
    tabA.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await continued;
    await settled(agent);
    const afterFirst = (await agent.getMessages()) as UIMessage[];

    // Tab B's result for the same call arrives.
    tabB.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await handled(agent, MSG_TOOL_RESULT, 2);

    expect(await agent.getMessages()).toEqual(afterFirst);
    await closeWS(tabA);
    await closeWS(tabB);
  });

  it("a recovery still continues a reply whose answer's turn ended before the model call", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Turn 1 ends on a client tool call.
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await settled(agent);

    // A recovery continue for that reply starts and waits for the client.
    await agent.startRecoveryContinueForTest();
    await delay(300);

    // The client answers. The answer's turn throws in a hook, before any
    // model call: it never continued the reply.
    await agent.failNextContinuationBeforeStreamForTest();
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );

    // The recovery was not superseded by a turn that did nothing.
    const incident = await agent.finishRecoveryContinueForTest();
    expect(incident.reason).not.toBe("continued_by_interaction");
    await closeWS(ws);
  });

  it("a tool result's continuation runs onChatResponse with its connection", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await settled(agent);
    const continued = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await continued;
    await settled(agent);

    const connections = await agent.getResponseConnectionsForTest();
    const log = (await agent.getResponseLog()) as unknown as Array<{
      continuation?: boolean;
    }>;
    const at = log.findIndex((result) => result.continuation);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(connections[at]).not.toBeNull();
    await closeWS(ws);
  });

  it("a clear while the reply is being stored keeps it out of the cleared chat", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setTextOnlyMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.clearDuringNextReplyStoreForTest();

    const done = waitForDone(ws, 15000);
    sendChatRequest(ws, [makeUserMessage("hello")]);
    await done;
    await settled(agent);

    expect(await agent.getMessages()).toEqual([]);
    expect(await agent.getResponseLog()).toEqual([]);
    await closeWS(ws);
  });

  it("a clear while the reply streams keeps it out of the cleared chat", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setSlowStreamMode(true, 20, 6);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The app clears the chat once the tab has been sent some of the reply.
    const sentSome = new Promise<void>((resolve) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(event.data as string) as {
          type?: string;
          body?: string;
        };
        if (
          frame.type === MSG_CHAT_RESPONSE &&
          frame.body?.includes('"text-delta"')
        ) {
          resolve();
        }
      });
    });
    sendChatRequest(ws, [makeUserMessage("hello")]);
    await sentSome;
    await agent.clearMessages();
    await settled(agent);

    expect(await agent.getMessages()).toEqual([]);
    expect(await agent.getResponseLog()).toEqual([]);
    await closeWS(ws);
  });
  it("a recovery still continues a reply whose answer's model call failed in its stream", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await settled(agent);

    await agent.startRecoveryContinueForTest();
    await delay(300);

    // The answer's turn calls the model, and the provider fails inside the
    // stream, before any content: it never continued the reply.
    await agent.failNextModelCallInStreamForTest();
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );

    const incident = await agent.finishRecoveryContinueForTest();
    expect(incident.reason).not.toBe("continued_by_interaction");
    await closeWS(ws);
  });

  it("a recovered turn runs with the interrupted request's body and leaves the stored one", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")]);
    await done;
    await settled(agent);

    const result = await agent.runRecoveryContinueWithContextForTest(
      { chat: true },
      { agentToolInput: "the run's input" }
    );

    expect(JSON.parse(result.ranWith)).toEqual({
      agentToolInput: "the run's input"
    });
    // The chat's next turn does not inherit it.
    expect(JSON.parse(result.storedAfter)).toEqual({ chat: true });
    await closeWS(ws);
  });

  it("a recovery waiting on the client does not continue the reply the answer continued", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Turn 1 ends on a client tool call.
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    await settled(agent);

    // A recovery continue for that reply starts and waits for the client.
    await agent.startRecoveryContinueForTest();
    await delay(300);

    // The client answers. The answer's turn continues the reply.
    const continued = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await continued;
    await settled(agent);
    const afterAnswer = (await agent.getMessages()) as UIMessage[];

    // The chat settles and the attempt ends without asking the model again.
    expect(await agent.finishRecoveryContinueForTest()).toEqual({
      status: "skipped",
      reason: "continued_by_interaction"
    });
    expect(await agent.getMessages()).toEqual(afterAnswer);
    await closeWS(ws);
  });

  it("a result for an older reply does not continue the newer reply", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Turn 1 ended on a client tool call; a second question was answered
    // before the tool's result came back.
    const toolCallId = "tc-older-reply";
    const reply2: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "Answer to the second question" }]
    };
    await agent.persistToolCallMessage([
      makeUserMessage("first"),
      makeToolMessage(toolCallId, "client_action", "input-available"),
      makeUserMessage("second"),
      reply2
    ]);

    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "late result",
        autoContinue: true
      })
    );
    await handled(agent, MSG_TOOL_RESULT);
    // A continuation that started wrongly would be running or done by now.
    await settled(agent);

    expect(await agent.continuationTurnCountForTest()).toBe(0);
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages).toHaveLength(4);
    expect(messages[1].parts[0]).toMatchObject({ state: "output-available" });
    expect(messages[3]).toEqual(reply2);
    await closeWS(ws);
  });
});

describe("Think — the continuation turn", () => {
  it("a continuation stopped while it waits in the queue never calls the model", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const toolCallId = "tc-stopped-in-queue";
    await agent.persistToolCallMessage([
      makeUserMessage("first"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    // Another turn holds the queue, so the continuation the tool result
    // fires has to wait behind it.
    await agent.holdTurnQueueForTest();
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "result",
        autoContinue: true
      })
    );
    await waitUntil(
      async () => (await agent.pendingContinuationRequestIdForTest()) !== null
    );
    const continuationId = await agent.pendingContinuationRequestIdForTest();
    expect(continuationId).not.toBeNull();

    // A stop for the continuation arrives while it waits.
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: continuationId
      })
    );
    await handled(agent, "cf_agent_chat_request_cancel");
    await agent.releaseTurnQueueForTest();
    await settled(agent);

    expect(await agent.continuationTurnCountForTest()).toBe(0);
    expect(await agent.pendingContinuationRequestIdForTest()).toBeNull();
    expect(await agent.getMessages()).toHaveLength(2);
    await closeWS(ws);
  });

  async function stopParkedContinuation(siblingContinues: boolean) {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-pair",
        role: "assistant",
        parts: ["tc-a", "tc-b"].map((toolCallId) => ({
          type: "tool-client_action",
          toolCallId,
          toolName: "client_action",
          state: "input-available",
          input: {}
        }))
      } as unknown as UIMessage
    ]);
    const result = (toolCallId: string, autoContinue: boolean) =>
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "done",
        autoContinue
      });

    // The first result opts in; its continuation parks on the unanswered
    // sibling, so it cannot fire before the stop.
    ws.send(result("tc-a", true));
    await handled(agent, MSG_TOOL_RESULT);
    const continuationId = await agent.pendingContinuationRequestIdForTest();
    expect(continuationId).not.toBeNull();
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: continuationId
      })
    );
    await handled(agent, "cf_agent_chat_request_cancel");
    expect(await agent.pendingContinuationRequestIdForTest()).toBeNull();

    const done = siblingContinues ? waitForDone(ws, 15000) : null;
    ws.send(result("tc-b", siblingContinues));
    await handled(agent, MSG_TOOL_RESULT, 2);
    await done;
    await settled(agent);
    const turns = await agent.continuationTurnCountForTest();
    await closeWS(ws);
    return turns;
  }

  /**
   * The same through public steps only: two client tool calls wait, the
   * first answer asks to continue (its continuation waits on the sibling),
   * the app stops everything, then the sibling answers.
   */
  async function stopAllThenAnswerSibling(siblingContinues: boolean) {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-pair",
        role: "assistant",
        parts: ["tc-a", "tc-b"].map((toolCallId) => ({
          type: "tool-client_action",
          toolCallId,
          toolName: "client_action",
          state: "input-available",
          input: {}
        }))
      } as unknown as UIMessage
    ]);
    const result = (toolCallId: string, autoContinue: boolean) =>
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "done",
        autoContinue
      });
    ws.send(result("tc-a", true));
    await handled(agent, MSG_TOOL_RESULT);
    await agent.cancelAllChats();

    const done = siblingContinues ? waitForDone(ws, 15000) : null;
    ws.send(result("tc-b", siblingContinues));
    await handled(agent, MSG_TOOL_RESULT, 2);
    await done;
    await settled(agent);
    const turns = await agent.continuationTurnCountForTest();
    const stored = (await agent.getMessages()) as UIMessage[];
    await closeWS(ws);
    return {
      turns,
      // Both answers are stored, whatever continued.
      answered: stored
        .flatMap((message) => message.parts)
        .filter(
          (part) =>
            "state" in part &&
            (part as { state?: string }).state === "output-available"
        ).length
    };
  }

  /**
   * The same with a tab's stop: the first answer's continuation waits on
   * the sibling, and the tab, which has no request id for it, stops it by
   * its connection.
   */
  async function tabStopsParkedContinuation(siblingContinues: boolean) {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.persistToolCallMessage([
      makeUserMessage("use two tools"),
      {
        id: "assistant-pair",
        role: "assistant",
        parts: ["tc-a", "tc-b"].map((toolCallId) => ({
          type: "tool-client_action",
          toolCallId,
          toolName: "client_action",
          state: "input-available",
          input: {}
        }))
      } as unknown as UIMessage
    ]);
    const result = (toolCallId: string, autoContinue: boolean) =>
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "done",
        autoContinue
      });
    ws.send(result("tc-a", true));
    await handled(agent, MSG_TOOL_RESULT);
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        continuation: true
      })
    );
    await handled(agent, "cf_agent_chat_request_cancel");

    const done = siblingContinues ? waitForDone(ws, 15000) : null;
    ws.send(result("tc-b", siblingContinues));
    await handled(agent, MSG_TOOL_RESULT, 2);
    await done;
    await settled(agent);
    const turns = await agent.continuationTurnCountForTest();
    await closeWS(ws);
    return turns;
  }

  it("a tab's stop drops a continuation waiting on a sibling: the sibling's answer alone does not continue", async () => {
    expect(await tabStopsParkedContinuation(false)).toBe(0);
  });

  it("a tab's stop drops a continuation waiting on a sibling: the sibling's own opt-in continues once", async () => {
    expect(await tabStopsParkedContinuation(true)).toBe(1);
  });

  it("a stop of everything drops a continuation waiting on a sibling: the sibling's answer alone does not continue", async () => {
    expect(await stopAllThenAnswerSibling(false)).toEqual({
      turns: 0,
      answered: 2
    });
  });

  it("a stop of everything drops a continuation waiting on a sibling: the sibling's own opt-in continues once", async () => {
    expect(await stopAllThenAnswerSibling(true)).toEqual({
      turns: 1,
      answered: 2
    });
  });

  it("a stop for a continuation parked on a sibling drops it: the sibling's result alone does not continue", async () => {
    expect(await stopParkedContinuation(false)).toBe(0);
  });

  it("a stop for a continuation parked on a sibling drops it: the sibling's own opt-in continues once", async () => {
    expect(await stopParkedContinuation(true)).toBe(1);
  });

  // One reply is one assistant message (Matt, 30 Nov): the continuation
  // goes into the reply that asked. The class Think still splits it in two,
  // which goes with the class.
  it.skipIf(classThink)(
    "names the message a continuation is stored in on its chunk frames",
    async () => {
      const room = crypto.randomUUID();
      const agent = await freshAgent(room);
      // A second tab that only watches: it gets the continuation as a plain
      // broadcast and draws it from these frames.
      const { ws } = await connectWS(room);
      const { ws: watcher } = await connectWS(room);
      await collectMessages(ws, 3);
      await collectMessages(watcher, 3);
      const toolCallId = "tc-named-message";
      await agent.persistToolCallMessage([
        makeUserMessage("first"),
        makeToolMessage(toolCallId, "client_action", "input-available")
      ]);
      const frames: Array<Record<string, unknown>> = [];
      watcher.addEventListener("message", (event: MessageEvent) => {
        const frame = JSON.parse(event.data as string) as Record<
          string,
          unknown
        >;
        if (frame.type === "cf_agent_use_chat_response") frames.push(frame);
      });

      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId,
          toolName: "client_action",
          output: "result",
          autoContinue: true
        })
      );
      await waitUntil(() => frames.some((frame) => frame.done === true));

      const stored = (await agent.getMessages()) as UIMessage[];
      // The reply that held the tool call holds the continuation too.
      expect(stored.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      expect(
        stored[1].parts.some(
          (part) => (part as { toolCallId?: string }).toolCallId === toolCallId
        )
      ).toBe(true);
      expect(
        stored[1].parts.some(
          (part) => part.type === "text" && part.text.length > 0
        )
      ).toBe(true);
      const chunks = frames.filter(
        (frame) => frame.done !== true && frame.body !== ""
      );
      expect(chunks.length).toBeGreaterThan(0);
      // Every chunk says it continues a reply, and names that message.
      for (const chunk of chunks) {
        expect(chunk.continuation).toBe(true);
        expect(chunk.messageId).toBe(stored[1].id);
      }
      await closeWS(ws);
      await closeWS(watcher);
    }
  );

  it("a result for a call the reply already answered past does not continue it", async () => {
    const room = crypto.randomUUID();
    const dropped: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:continuation:dropped" && event.name === room) {
        dropped.push(event.payload.reason);
      }
    });
    onTestFinished(unsubscribe);
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The reply called a client tool and then went on to its answer in a
    // later step. Continuing it would send a transcript that ends in
    // assistant text.
    const toolCallId = "tc-answered-past";
    const reply: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-client_action",
          toolCallId,
          state: "input-available",
          input: { action: "test" }
        },
        { type: "step-start" },
        { type: "text", text: "Here is the answer." }
      ] as UIMessage["parts"]
    };
    await agent.persistToolCallMessage([makeUserMessage("first"), reply]);

    const released = waitForMessageOfType(ws, "cf_agent_stream_resume_none");
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "late result",
        autoContinue: true
      })
    );
    await released;
    await delay(300);

    // The app is told the continuation was dropped, and why.
    expect(dropped).toEqual(["answered"]);
    expect(await agent.continuationTurnCountForTest()).toBe(0);
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[1].parts[1]).toMatchObject({ state: "output-available" });
    await closeWS(ws);
  });
});

describe("Think — stop means stop for continuations", () => {
  it("a stopped reply does not continue for a tool result answered while it streamed", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // The reply streams a client tool call and keeps the stream open.
    await agent.setSlowClientToolStreamMode(true, 25, 40);
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const requestId = sendChatRequest(ws, [makeUserMessage("do the thing")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    const done = waitForDoneId(ws, requestId, 10000);
    await waitUntil(async () => {
      const state = tools.state("tc-client-1");
      return state === "input-available";
    }, 8000);
    // The tab answers the call while the reply streams, then the user stops
    // the reply.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "mid-stream output",
        autoContinue: true
      })
    );
    await waitUntil(async () => {
      const state = tools.state("tc-client-1");
      return state === "output-available";
    }, 8000);
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: requestId })
    );
    expect((await done).at(-1)?.outcome).toBe("aborted");
    await settled(agent);

    // The barrier: turns run in order, so once a request sent after the
    // stop has ended, a continuation queued behind the stopped reply has
    // had its turn.
    await agent.setSlowClientToolStreamMode(false);
    const after = sendChatRequest(ws, [makeUserMessage("and then?")]);
    await waitForDoneId(ws, after, 10000);
    await settled(agent);

    // Stop means stop: no continuation turn starts.
    expect(await agent.continuationTurnCountForTest()).toBe(0);
    // The class's own record of a queued continuation, where there is one
    // to read; the count above is the proof on both.
    if (await agent.readsClassStateForTest()) {
      expect(await agent.pendingContinuationRequestIdForTest()).toBeNull();
    }
    // The answer is kept for the next turn.
    const messages = (await agent.getMessages()) as UIMessage[];
    const call = messages
      .flatMap((m) => m.parts)
      .find(
        (part) => "toolCallId" in part && part.toolCallId === "tc-client-1"
      );
    expect(call).toMatchObject({ state: "output-available" });
    await closeWS(ws);
  }, 25000);

  // The two tests around this one hold the class's turn queue. Through
  // public steps: the continuation is held in `beforeTurn`, and the tab
  // stops it there.
  it.each([
    ["stops it", true],
    ["leaves it", false]
  ] as const)(
    "a continuation held before its reply starts: a tab that %s",
    async (_name, stops) => {
      const room = crypto.randomUUID();
      const agent = await freshAgent(room);
      const { ws } = await connectWS(room);
      await collectMessages(ws, 3);
      await agent.setTextOnlyMode(true);
      const toolCallId = "tc-stop-held";
      await agent.persistToolCallMessage([
        makeUserMessage("first"),
        makeToolMessage(toolCallId, "client_action", "input-available")
      ]);
      await agent.clearResponseLog();
      await agent.holdContinuationStartForTest();
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId,
          toolName: "client_action",
          output: "result",
          autoContinue: true
        })
      );
      await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);

      if (stops) {
        // The tab has no request id for the continuation yet: its stop
        // names the continuation it waits for.
        ws.send(
          JSON.stringify({
            type: "cf_agent_chat_request_cancel",
            continuation: true
          })
        );
        await handled(agent, "cf_agent_chat_request_cancel");
      }
      await agent.releaseContinuationStartForTest();
      expect(await agent.waitUntilStableForTest({ timeout: 15_000 })).toBe(
        true
      );

      // Stopped, it ends as aborted and stores nothing; left alone, it
      // answers.
      const log = (await agent.getResponseLog()) as ChatResponseResult[];
      expect(
        log.filter((entry) => entry.continuation).map((entry) => entry.status)
      ).toEqual([stops ? "aborted" : "completed"]);
      const answered = ((await agent.getMessages()) as UIMessage[]).some(
        (message) =>
          message.role === "assistant" &&
          message.parts.some((part) => part.type === "text")
      );
      expect(answered).toBe(!stops);
      await closeWS(ws);
    }
  );

  it("a tab's stop while it waits for a continuation to start reaches the server", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const toolCallId = "tc-tab-stop";
    await agent.persistToolCallMessage([
      makeUserMessage("first"),
      makeToolMessage(toolCallId, "client_action", "input-available")
    ]);

    await agent.holdTurnQueueForTest();
    const released = waitForMessageOfType(ws, "cf_agent_stream_resume_none");
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId,
        toolName: "client_action",
        output: "result",
        autoContinue: true
      })
    );
    await waitUntil(
      async () => (await agent.pendingContinuationRequestIdForTest()) !== null
    );
    await handled(agent, MSG_TOOL_RESULT);

    // The tab has no request id for the continuation yet: the transport
    // sends a cancel that names the continuation by its connection.
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        continuation: true
      })
    );
    await released;
    await agent.releaseTurnQueueForTest();
    await delay(400);

    expect(await agent.continuationTurnCountForTest()).toBe(0);
    expect(await agent.pendingContinuationRequestIdForTest()).toBeNull();
    expect(await agent.getMessages()).toHaveLength(2);
    await closeWS(ws);
  });

  it("cancelAllChats drops a continuation parked on an unanswered sibling, with no turn running", async () => {
    const room = crypto.randomUUID();
    const dropped: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:continuation:dropped" && event.name === room) {
        dropped.push(event.payload.reason);
      }
    });
    onTestFinished(unsubscribe);
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const reply: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-client_action",
          toolCallId: "tc-parked-1",
          state: "input-available",
          input: { action: "one" }
        },
        {
          type: "tool-client_action",
          toolCallId: "tc-parked-2",
          state: "input-available",
          input: { action: "two" }
        }
      ] as UIMessage["parts"]
    };
    await agent.persistToolCallMessage([makeUserMessage("first"), reply]);

    // The first result asks to continue and parks on its sibling.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-parked-1",
        toolName: "client_action",
        output: "one",
        autoContinue: true
      })
    );
    await waitUntil(
      async () => (await agent.pendingContinuationRequestIdForTest()) !== null
    );
    await handled(agent, MSG_TOOL_RESULT);

    // The user stops everything. No turn is running.
    await agent.cancelAllChats();
    expect(await agent.pendingContinuationRequestIdForTest()).toBeNull();
    // The sibling answers later, without asking to continue.
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-parked-2",
        toolName: "client_action",
        output: "two",
        autoContinue: false
      })
    );
    await handled(agent, MSG_TOOL_RESULT, 2);

    expect(await agent.continuationTurnCountForTest()).toBe(0);
    expect(dropped).toEqual(["stopped"]);
    await closeWS(ws);
  });

  it("cancelAllChats also drops the continuation of a result answered while the reply streamed", async () => {
    const room = crypto.randomUUID();
    const dropped: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:continuation:dropped" && event.name === room) {
        dropped.push(event.payload.reason);
      }
    });
    onTestFinished(unsubscribe);
    const agent = await freshAgent(room);
    await agent.setSlowClientToolStreamMode(true, 25, 40);
    // The reply stays open after its tool call until the stop has landed, so
    // the continuation is still held by the stream gate when it does (std
    // race 5: a late stop used to land after the continuation had started).
    await agent.holdSlowClientToolStreamForTest();
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const requestId = sendChatRequest(ws, [makeUserMessage("do the thing")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    const done = waitForDoneId(ws, requestId, 10000);
    await waitUntil(async () => {
      const state = tools.state("tc-client-1");
      return state === "input-available";
    }, 8000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "mid-stream output",
        autoContinue: true
      })
    );
    await waitUntil(
      async () => (await agent.pendingContinuationRequestIdForTest()) !== null,
      8000
    );
    // The app stops everything, not through the WebSocket cancel.
    await agent.cancelAllChats();
    // Its effect: the held continuation is dropped.
    await waitUntil(async () => dropped.length > 0, 8000);
    await agent.releaseSlowClientToolStreamForTest();
    await done;
    await settled(agent);

    expect(await agent.continuationTurnCountForTest()).toBe(0);
    expect(dropped).toEqual(["stopped"]);
    await closeWS(ws);
  }, 25000);

  /**
   * A reply with two calls a tab answers, and a continuation whose model
   * waits before its first chunk: the first answer's continuation is
   * running, and the tab has its request id from its first frame.
   */
  async function runningContinuation() {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const reply: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-first",
          state: "input-available",
          input: { action: "test" }
        },
        {
          type: "tool-other_action",
          toolCallId: "tc-second",
          state: "approval-responded",
          input: { action: "test" },
          approval: { id: "approval-second", approved: true }
        }
      ] as UIMessage["parts"]
    };
    await agent.persistToolCallMessage([makeUserMessage("first"), reply]);
    await agent.setSlowStreamMode(true, 10, 2);
    await agent.holdSlowStreamForTest();
    const started = new Promise<string>((resolve) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(event.data as string) as {
          type?: string;
          id?: string;
        };
        // Its first frame to the tab that answered: the offer to follow it
        // (or, on a host that streams to that tab at once, a chunk).
        if (
          (frame.type === MSG_STREAM_RESUMING ||
            frame.type === MSG_CHAT_RESPONSE) &&
          typeof frame.id === "string"
        ) {
          resolve(frame.id);
        }
      });
    });
    const sendResult = (toolCallId: string) =>
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId,
          toolName: "client_action",
          output: "result",
          autoContinue: true
        })
      );
    const bothAnswered = () =>
      waitUntil(async () => {
        const messages = (await agent.getMessages()) as UIMessage[];
        // Its two calls: the reply may hold more (a stopped
        // continuation's step start) on a Think that stores one message.
        return messages[1].parts
          .filter((part) => "toolCallId" in part)
          .every(
            (part) => "state" in part && part.state === "output-available"
          );
      }, 8000);
    sendResult("tc-first");
    const continuationId = await started;
    // The continuation's turn has begun, and its model waits.
    await waitUntil(
      async () => (await agent.continuationTurnCountForTest()) === 1,
      8000
    );
    const stop = async () => {
      ws.send(
        JSON.stringify({
          type: "cf_agent_chat_request_cancel",
          id: continuationId
        })
      );
      await handled(agent, "cf_agent_chat_request_cancel");
    };
    return { agent, ws, sendResult, bothAnswered, stop };
  }

  it("a tab's stop of a running continuation drops the answer that arrived while it ran", async () => {
    const { agent, ws, sendResult, bothAnswered, stop } =
      await runningContinuation();
    // A second answer lands while the continuation runs; then the tab
    // stops the continuation.
    sendResult("tc-second");
    await bothAnswered();
    await stop();
    await agent.releaseSlowStreamForTest();
    await settled(agent);

    // Stop means stop: the second answer does not start a continuation.
    expect(await agent.continuationTurnCountForTest()).toBe(1);
    await closeWS(ws);
  }, 25000);

  it("an answer that arrives after a tab stopped a running continuation still continues", async () => {
    const { agent, ws, sendResult, bothAnswered, stop } =
      await runningContinuation();
    // The tab stops the continuation; a second answer after that is a new
    // action.
    await stop();
    sendResult("tc-second");
    await bothAnswered();
    await agent.releaseSlowStreamForTest();

    await waitUntil(
      async () => (await agent.continuationTurnCountForTest()) === 2,
      8000
    );
    await settled(agent);
    expect(await agent.continuationTurnCountForTest()).toBe(2);
    await closeWS(ws);
  }, 25000);
  it("cancelAllChats drops the continuation of an answer the server took while the reply streamed", async () => {
    const room = crypto.randomUUID();
    const dropped: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type === "chat:continuation:dropped" && event.name === room) {
        dropped.push(event.payload.reason);
      }
    });
    onTestFinished(unsubscribe);
    const agent = await freshAgent(room);
    await agent.setSlowClientToolStreamMode(true, 25, 40);
    // The reply stays open after its tool call until the stop has landed, so
    // the continuation is still held by the stream gate when it does (std
    // race 5: a late stop used to land after the continuation had started).
    await agent.holdSlowClientToolStreamForTest();
    const { ws } = await connectWS(room);
    const tools = watchToolFrames(ws);
    await collectMessages(ws, 3);

    const requestId = sendChatRequest(ws, [makeUserMessage("do the thing")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    const done = waitForDoneId(ws, requestId, 10000);
    await waitUntil(async () => {
      const state = tools.state("tc-client-1");
      return state === "input-available";
    }, 8000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "mid-stream output",
        autoContinue: true
      })
    );
    // The server has taken the answer; its continuation waits on the reply.
    await handled(agent, MSG_TOOL_RESULT);
    // The app stops everything, not through the WebSocket cancel.
    await agent.cancelAllChats();
    // Its effect: the held continuation is dropped.
    await waitUntil(async () => dropped.length > 0, 8000);
    await agent.releaseSlowClientToolStreamForTest();
    await done;
    await settled(agent);

    expect(await agent.continuationTurnCountForTest()).toBe(0);
    expect(dropped).toEqual(["stopped"]);
    await closeWS(ws);
  }, 25000);

  it("a stopped continuation does not run the result that arrived while it ran", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const reply: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-first",
          state: "input-available",
          input: { action: "test" }
        },
        {
          type: "tool-other_action",
          toolCallId: "tc-second",
          state: "approval-responded",
          input: { action: "test" },
          approval: { id: "approval-second", approved: true }
        }
      ] as UIMessage["parts"]
    };
    await agent.persistToolCallMessage([makeUserMessage("first"), reply]);
    await agent.holdContinuationStartForTest();

    const sendResult = (toolCallId: string) =>
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId,
          toolName: "client_action",
          output: "result",
          autoContinue: true
        })
      );
    // The first result's continuation waits before the model. A second
    // result lands meanwhile, and then the user stops the continuation.
    sendResult("tc-first");
    await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);
    const continuationId = await agent.pendingContinuationRequestIdForTest();
    expect(continuationId).not.toBeNull();
    sendResult("tc-second");
    await waitUntil(async () => {
      const messages = (await agent.getMessages()) as UIMessage[];
      return messages[1].parts.every(
        (part) => "state" in part && part.state === "output-available"
      );
    }, 8000);
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: continuationId
      })
    );
    await delay(50);
    await agent.releaseContinuationStartForTest();
    await delay(700);

    // Stop means stop: the second result does not start a continuation.
    expect(await agent.continuationTurnCountForTest()).toBe(1);
    expect(await agent.pendingContinuationRequestIdForTest()).toBeNull();
    await closeWS(ws);
  }, 25000);

  it("a result that arrives after a continuation was stopped still continues", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const reply: UIMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-first",
          state: "input-available",
          input: { action: "test" }
        },
        {
          type: "tool-other_action",
          toolCallId: "tc-second",
          state: "approval-responded",
          input: { action: "test" },
          approval: { id: "approval-second", approved: true }
        }
      ] as UIMessage["parts"]
    };
    await agent.persistToolCallMessage([makeUserMessage("first"), reply]);
    await agent.holdContinuationStartForTest();

    const sendResult = (toolCallId: string) =>
      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId,
          toolName: "client_action",
          output: "result",
          autoContinue: true
        })
      );
    // The first result's continuation waits before the model, and the user
    // stops it. The stopped turn is still winding down when a second result
    // arrives: that is a new action.
    sendResult("tc-first");
    await waitUntil(() => agent.isContinuationStartHeldForTest(), 8000);
    const continuationId = await agent.pendingContinuationRequestIdForTest();
    ws.send(
      JSON.stringify({
        type: "cf_agent_chat_request_cancel",
        id: continuationId
      })
    );
    await delay(50);
    sendResult("tc-second");
    await waitUntil(async () => {
      const messages = (await agent.getMessages()) as UIMessage[];
      return messages[1].parts.every(
        (part) => "state" in part && part.state === "output-available"
      );
    }, 8000);
    await agent.releaseContinuationStartForTest();

    await waitUntil(
      async () => (await agent.continuationTurnCountForTest()) === 2,
      8000
    );
    await closeWS(ws);
  }, 25000);
});

// ── onChatResponse from WebSocket path ───────────────────────────

describe("Think — onChatResponse via WebSocket", () => {
  it("fires onChatResponse after WebSocket chat request", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello from ws")]);
    await donePromise;

    await settled(agent);
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.length).toBeGreaterThanOrEqual(1);
    expect(log[0].status).toBe("completed");
    expect(log[0].continuation).toBe(false);
    expect(log[0].message.role).toBe("assistant");

    await closeWS(ws);
  });

  it("fires onChatResponse with continuation=true after auto-continuation", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Initial chat produces a tool call
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("use client tool")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await donePromise;
    await settled(agent);

    // Tool result with autoContinue triggers continuation
    const continuationDone = waitForDone(ws, 15000);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_RESULT,
        toolCallId: "tc-client-1",
        toolName: "client_action",
        output: "tool output",
        autoContinue: true
      })
    );
    await continuationDone;
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.length).toBeGreaterThanOrEqual(2);

    const initialHook = log[0];
    expect(initialHook.status).toBe("completed");
    expect(initialHook.continuation).toBe(false);

    const continuationHook = log[log.length - 1];
    expect(continuationHook.status).toBe("completed");
    expect(continuationHook.continuation).toBe(true);

    await closeWS(ws);
  });
});

// ── Custom body via WebSocket ─────────────────────────────────────

describe("Think — custom body via WebSocket", () => {
  it("body fields persist and are available after turn", async () => {
    const room = crypto.randomUUID();
    await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // Send request with custom body fields
    const donePromise = waitForDone(ws);
    const id = crypto.randomUUID();
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id,
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [makeUserMessage("hello")],
            model: "fast-model",
            temperature: 0.7
          })
        }
      })
    );
    await donePromise;

    // Verify turn completed, once its writes are done
    const agent = await freshAgent(room);
    await settled(agent);
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages.length).toBeGreaterThanOrEqual(2);
    // The turn ran with the request's custom fields.
    expect(await agent.getTurnBodiesForTest()).toEqual([
      { model: "fast-model", temperature: 0.7 }
    ]);

    await closeWS(ws);
  });

  it("body is cleared when request has no custom fields", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    // First request with custom body
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("with body")], {
      model: "fast"
    });
    await donePromise;

    // Second request without custom body — should clear
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("no body")]);
    await donePromise;

    await settled(agent);
    await closeWS(ws);
  });
});

// ── Regeneration (branching) ─────────────────────────────────────

describe("Think — regeneration", () => {
  it("regenerate-message creates a sibling branch, not a replacement", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    // First turn: user + assistant
    const userMsg = makeUserMessage("explain monads");
    const donePromise1 = waitForDone(ws);
    sendChatRequest(ws, [userMsg]);
    await donePromise1;
    await settled(agent);

    const messagesAfterFirst = (await agent.getMessages()) as UIMessage[];
    expect(messagesAfterFirst).toHaveLength(2);
    const firstAssistant = messagesAfterFirst[1];
    expect(firstAssistant.role).toBe("assistant");

    // Regenerate: send truncated list (just the user message) with trigger
    const donePromise2 = waitForDone(ws);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await donePromise2;
    await settled(agent);

    // getHistory follows latest leaf — should see the NEW response
    const messagesAfterRegen = (await agent.getMessages()) as UIMessage[];
    expect(messagesAfterRegen).toHaveLength(2);
    expect(messagesAfterRegen[0].id).toBe(userMsg.id);
    const secondAssistant = messagesAfterRegen[1];
    expect(secondAssistant.role).toBe("assistant");
    // The new response has a different ID (different branch)
    expect(secondAssistant.id).not.toBe(firstAssistant.id);

    // Both responses are accessible via getBranches
    const branches = (await agent.getBranches(userMsg.id)) as UIMessage[];
    expect(branches).toHaveLength(2);
    expect(branches.map((b: UIMessage) => b.id)).toContain(firstAssistant.id);
    expect(branches.map((b: UIMessage) => b.id)).toContain(secondAssistant.id);

    await closeWS(ws);
  });

  it("multiple regenerations create multiple branches", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    const userMsg = makeUserMessage("write a poem");

    // First turn
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg]);
    await donePromise;
    await settled(agent);

    // Regenerate twice
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    // History shows latest branch (2 messages: user + latest assistant)
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);

    // All three versions are in the tree as branches
    const branches = (await agent.getBranches(userMsg.id)) as UIMessage[];
    expect(branches).toHaveLength(3);
    expect(branches.every((b: UIMessage) => b.role === "assistant")).toBe(true);

    await closeWS(ws);
  });

  it("regeneration preserves conversation history before the branch point", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    // Build a multi-turn conversation
    const user1 = makeUserMessage("hello");
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1]);
    await donePromise;
    await settled(agent);

    const afterTurn1 = (await agent.getMessages()) as UIMessage[];
    const assistant1 = afterTurn1[1];

    const user2 = makeUserMessage("tell me more");
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1, assistant1, user2]);
    await donePromise;
    await settled(agent);

    // Now regenerate the second response — send [user1, assistant1, user2]
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1, assistant1, user2], {
      trigger: "regenerate-message"
    });
    await donePromise;
    await settled(agent);

    // History should be: user1 -> assistant1 -> user2 -> new_assistant2
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages).toHaveLength(4);
    expect(messages[0].id).toBe(user1.id);
    expect(messages[1].id).toBe(assistant1.id);
    expect(messages[2].id).toBe(user2.id);
    expect(messages[3].role).toBe("assistant");

    // user2 should have 2 branches (old + new assistant)
    const branches = (await agent.getBranches(user2.id)) as UIMessage[];
    expect(branches).toHaveLength(2);

    await closeWS(ws);
  });

  it("regeneration prompts the model from the parent user message, not the old response (#2028)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    const userMsg = makeUserMessage("explain monads");
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg]);
    await donePromise;
    await settled(agent);
    expect(await agent.getStreamParentsForTest()).toEqual([null]);

    donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    const prompts = await agent.getTextOnlyPromptTextsForTest();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toEqual(prompts[0]);
    expect(prompts[1].map((m) => m.role)).toEqual(["system", "user"]);
    expect(prompts[1][1].text).toBe("explain monads");
    // Recovery after a restart appends the partial under this parent.
    expect(await agent.getStreamParentsForTest()).toEqual([null, userMsg.id]);

    await closeWS(ws);
  });

  // The test above also reads the class's stream rows; this one is what an
  // app sees.
  it("regeneration prompts the model from the parent user message, and its reply replaces the old one under that message (#2028)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    const userMsg = makeUserMessage("explain monads");
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg]);
    await donePromise;
    await settled(agent);
    const first = (await agent.getMessages()) as UIMessage[];
    expect(first.map((m) => m.role)).toEqual(["user", "assistant"]);

    donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    const prompts = await agent.getTextOnlyPromptTextsForTest();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toEqual(prompts[0]);
    expect(prompts[1].map((m) => m.role)).toEqual(["system", "user"]);
    expect(prompts[1][1].text).toBe("explain monads");
    // The new reply answers the same question, in place of the old one.
    const second = (await agent.getMessages()) as UIMessage[];
    expect(second.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(second[0].id).toBe(userMsg.id);
    expect(second[1].id).not.toBe(first[1].id);

    await closeWS(ws);
  });

  it("regenerating an earlier response drops everything after its user message (#2028)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    const user1 = makeUserMessage("hello");
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1]);
    await donePromise;
    await settled(agent);
    const assistant1 = ((await agent.getMessages()) as UIMessage[])[1];

    const user2 = makeUserMessage("tell me more");
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1, assistant1, user2]);
    await donePromise;
    await settled(agent);

    // Regenerate the second response.
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1, assistant1, user2], {
      trigger: "regenerate-message"
    });
    await donePromise;
    await settled(agent);

    // Regenerate the first response while the second turn is still stored.
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    const prompts = await agent.getTextOnlyPromptTextsForTest();
    expect(prompts).toHaveLength(4);
    const conversation = (prompt: (typeof prompts)[number]) =>
      prompt.slice(1).map((m) => `${m.role}: ${m.text}`);
    expect(prompts[2]).toEqual(prompts[1]);
    expect(conversation(prompts[2])).toEqual([
      "user: hello",
      "assistant: Hello",
      "user: tell me more"
    ]);
    expect(prompts[3]).toEqual(prompts[0]);
    expect(conversation(prompts[3])).toEqual(["user: hello"]);

    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[0].id).toBe(user1.id);
    expect((await agent.getBranches(user1.id)) as UIMessage[]).toHaveLength(2);

    await closeWS(ws);
  });

  it("regenerating an earlier response leaves later stored answers untouched (#2028)", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    const user1 = makeUserMessage("hello");
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1]);
    await donePromise;
    await settled(agent);

    // A later answer still waiting on a client tool result. Transcript
    // repair would record it as failed if it reached the regeneration.
    const user2 = makeUserMessage("run the tool");
    await agent.persistToolCallMessage([
      user2,
      makeToolMessage("tc-later", "client_action", "input-available")
    ]);

    donePromise = waitForDone(ws);
    sendChatRequest(ws, [user1], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    const [later] = (await agent.getBranches(user2.id)) as UIMessage[];
    expect((later.parts[0] as Record<string, unknown>).state).toBe(
      "input-available"
    );

    await closeWS(ws);
  });

  it("regeneration fires onChatResponse", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    const userMsg = makeUserMessage("test regen hook");
    let donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg]);
    await donePromise;
    await settled(agent);

    // Regenerate
    donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log).toHaveLength(2);
    expect(log[0].status).toBe("completed");
    expect(log[1].status).toBe("completed");

    await closeWS(ws);
  });

  it("regeneration with empty message list is a normal submit", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);

    // Send regenerate with a user message but no prior context — treated as normal
    const userMsg = makeUserMessage("fresh start");
    const donePromise = waitForDone(ws);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await donePromise;
    await settled(agent);

    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[1].role).toBe("assistant");

    await closeWS(ws);
  });
});

// ── Message concurrency strategies ───────────────────────────────

describe("Think — messageConcurrency", () => {
  it("queue: processes all overlapping submits in order", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The first turn's stream is held, so it runs until the test lets it go.
    await agent.setSlowStreamMode(true, 30, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());

    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    // The second overlaps the first: the agent has it while the first turn
    // runs. The held stream keeps that turn running, so this wait can't miss
    // it; its bound covers the turn's start under load (4 s ran out once in
    // a full run).
    await waitForActiveTurn(agent, 15_000);
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")]);
    const done2 = waitForDoneId(ws, request2, 10000);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 2,
      5000,
      10
    );
    await agent.releaseSlowStreamForTest();

    await done1;
    await done2;
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.length).toBe(2);

    await closeWS(ws);
  });

  it("latest: only newest overlapping submit runs", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 15);
    await agent.setMessageConcurrency("latest");
    // The first turn is held until the agent has the overlapping requests.
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());

    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);
    sendChatRequest(ws, [makeUserMessage("Second")]);
    sendChatRequest(ws, [makeUserMessage("Third")]);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 3,
      5000,
      10
    );
    await agent.releaseSlowStreamForTest();

    await done1;
    await waitForDone(ws, 10000);
    await settled(agent);

    const messages = (await agent.getMessages()) as UIMessage[];
    const userMessages = messages.filter((m: UIMessage) => m.role === "user");
    expect(userMessages.length).toBe(3);
    // Two turns ran: the first, and the newest of the two that overlapped it.
    // The superseded one is stored and never answered.
    expect(
      ((await agent.getResponseLog()) as ChatResponseResult[]).length
    ).toBe(2);
    expect(
      messages.filter((m: UIMessage) => m.role === "assistant")
    ).toHaveLength(2);

    await closeWS(ws);
  });

  it("drop: rejects overlapping submits", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 15);
    await agent.setMessageConcurrency("drop");

    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);

    const request2 = sendChatRequest(ws, [makeUserMessage("Second")]);
    const done2 = waitForDoneId(ws, request2, 3000);
    expect((await done2).at(-1)?.outcome).toBe("skipped");

    expect((await done1).at(-1)?.outcome).toBe("completed");
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.length).toBe(1);

    const messages = (await agent.getMessages()) as UIMessage[];
    const userMessages = messages.filter((m: UIMessage) => m.role === "user");
    expect(userMessages.length).toBe(1);

    await closeWS(ws);
  });

  it("reports a cancelled running turn as aborted", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 15);
    const requestId = sendChatRequest(ws, [makeUserMessage("Cancel me")]);
    const done = waitForDoneId(ws, requestId, 10000);
    await waitForActiveTurn(agent);
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: requestId })
    );

    expect((await done).at(-1)?.outcome).toBe("aborted");
    await closeWS(ws);
  });

  it("never runs a request cancelled while it waited in the queue", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The first turn's stream is held, so it runs until the test lets it go.
    await agent.setSlowStreamMode(true, 10, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());
    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);

    // The second request queues behind the first; the user stops it there.
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")]);
    const done2 = waitForDoneId(ws, request2, 10000);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 2,
      5000,
      10
    );
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: request2 })
    );
    await handled(agent, "cf_agent_chat_request_cancel");
    await agent.releaseSlowStreamForTest();

    expect((await done1).at(-1)?.outcome).toBe("completed");
    expect((await done2).at(-1)?.outcome).toBe("aborted");
    await settled(agent);

    // Only the first request reached the model.
    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.map((entry) => entry.requestId)).toEqual([request1]);
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(1);

    await closeWS(ws);
  });

  it("offers a server turn the running request's tools, not those of a request cancelled in the queue", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The first turn's stream is held, so it runs until the test lets it go.
    await agent.setSlowStreamMode(true, 10, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());
    const request1 = sendChatRequest(ws, [makeUserMessage("First")], {
      clientTools: [{ name: "first_tool", description: "From request 1" }]
    });
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);

    // A second request with other tools waits in the queue, and is
    // cancelled there, so it never runs.
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")], {
      clientTools: [{ name: "second_tool", description: "From request 2" }]
    });
    const done2 = waitForDoneId(ws, request2, 10000);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 2,
      5000,
      10
    );
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: request2 })
    );
    await handled(agent, "cf_agent_chat_request_cancel");
    await agent.releaseSlowStreamForTest();
    await done1;
    expect((await done2).at(-1)?.outcome).toBe("aborted");
    await settled(agent);

    // A server turn after it is offered the tools of the request that ran.
    await agent.setSlowStreamMode(false);
    await agent.setTextOnlyMode(true);
    await agent.saveMessagesForTest("from the server");
    const offered = await agent.getLastTurnToolNames();
    expect(offered).toContain("first_tool");
    expect(offered).not.toContain("second_tool");
    await closeWS(ws);
  });

  it("stores a request's tools when its turn starts, not while it waits in the queue", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    const { ws: otherTab } = await connectWS(room);
    await collectMessages(ws, 3);
    const otherTabFrames: Array<Record<string, unknown>> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      otherTabFrames.push(JSON.parse(event.data as string));
    });

    // The first turn's stream is held, so it runs until the test lets it go.
    await agent.setSlowStreamMode(true, 10, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());
    const request1 = sendChatRequest(ws, [makeUserMessage("First")], {
      clientTools: [{ name: "first_tool", description: "From request 1" }]
    });
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);

    // The second request waits in the queue with different tools. A
    // continuation of the running turn must still get the first request's.
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")], {
      clientTools: [{ name: "second_tool", description: "From request 2" }]
    });
    const done2 = waitForDoneId(ws, request2, 10000);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 2,
      5000,
      10
    );
    expect(
      (await agent.getCapturedClientTools())?.map((tool) => tool.name)
    ).toEqual(["first_tool"]);

    // Cancelled in the queue, it never ran: its tools are never stored, and
    // only the tab that sent it hears how it ended.
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: request2 })
    );
    await handled(agent, "cf_agent_chat_request_cancel");
    await agent.releaseSlowStreamForTest();
    await done1;
    expect((await done2).at(-1)?.outcome).toBe("aborted");
    await settled(agent);
    expect(
      (await agent.getCapturedClientTools())?.map((tool) => tool.name)
    ).toEqual(["first_tool"]);
    expect(otherTabFrames.filter((frame) => frame.id === request2)).toEqual([]);

    await closeWS(ws);
    await closeWS(otherTab);
  });

  // The test above reads the class's stored client tools. This one shows
  // them by what the next turn's model is offered.
  it("a request cancelled while it waits its turn leaves the client tools of the request before it for the next turn", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    const { ws: otherTab } = await connectWS(room);
    await collectMessages(ws, 3);
    const otherTabFrames: Array<Record<string, unknown>> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      otherTabFrames.push(JSON.parse(event.data as string));
    });

    // The first turn's stream is held, so it runs until the test lets it go.
    await agent.setSlowStreamMode(true, 10, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());
    const request1 = sendChatRequest(ws, [makeUserMessage("First")], {
      clientTools: [{ name: "first_tool", description: "From request 1" }]
    });
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);

    // The second request waits in the queue with different tools. A
    // continuation of the running turn must still get the first request's.
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")], {
      clientTools: [{ name: "second_tool", description: "From request 2" }]
    });
    const done2 = waitForDoneId(ws, request2, 10000);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 2,
      5000,
      10
    );
    // Cancelled in the queue, it never ran: its tools are never stored, and
    // only the tab that sent it hears how it ended.
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: request2 })
    );
    await handled(agent, "cf_agent_chat_request_cancel");
    await agent.releaseSlowStreamForTest();
    await done1;
    expect((await done2).at(-1)?.outcome).toBe("aborted");
    await settled(agent);
    // A turn that brings no tools of its own is offered the first
    // request's: the cancelled one's were never the chat's.
    expect(await agent.saveMessagesForTest("Server follow-up")).toBe(
      "completed"
    );
    const offered = await agent.getLastTurnToolNames();
    expect(offered).toContain("first_tool");
    expect(offered).not.toContain("second_tool");
    expect(otherTabFrames.filter((frame) => frame.id === request2)).toEqual([]);

    await closeWS(ws);
    await closeWS(otherTab);
  });

  it("a saveMessages turn queued behind a request runs with that request's body", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The first turn's stream is held, so it runs until the test lets it go.
    await agent.setSlowStreamMode(true, 10, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());
    const request1 = sendChatRequest(ws, [makeUserMessage("First")], {
      marker: "first"
    });
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);

    // Queued behind the first request. Its body becomes the stored body
    // when its turn starts.
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")], {
      marker: "second"
    });
    const done2 = waitForDoneId(ws, request2, 10000);
    await queued(agent);

    // Called while the stored body is still the first request's. The turn
    // runs after the second request and reads the stored body then.
    const saved = agent.saveMessagesForTest("Server follow-up");
    await queued(agent, 2);
    await agent.releaseSlowStreamForTest();
    const status = await saved;
    await done1;
    await done2;

    expect(status).toBe("completed");
    expect(await agent.getTurnBodiesForTest()).toEqual([
      { marker: "first" },
      { marker: "second" },
      { marker: "second" }
    ]);

    await closeWS(ws);
  });

  // The test above counts the class's queued task runs. This one orders the
  // same steps by what the agent has taken in.
  it("a saveMessages call made after a request that waits its turn runs with that request's body", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    // The first turn's stream is held, so it runs until the test lets it go.
    await agent.setSlowStreamMode(true, 10, 3);
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());
    const request1 = sendChatRequest(ws, [makeUserMessage("First")], {
      marker: "first"
    });
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);

    // Queued behind the first request. Its body becomes the stored body
    // when its turn starts.
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")], {
      marker: "second"
    });
    const done2 = waitForDoneId(ws, request2, 10000);
    // The agent has the second request: it waits behind the first.
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 2,
      5000,
      10
    );

    // Called while the stored body is still the first request's. The turn
    // runs after the second request and reads the stored body then.
    // Calls to the agent arrive in the order they are made: the save is
    // taken in before the release.
    const saved = agent.saveMessagesForTest("Server follow-up");
    await agent.releaseSlowStreamForTest();
    const status = await saved;
    await done1;
    await done2;

    expect(status).toBe("completed");
    expect(await agent.getTurnBodiesForTest()).toEqual([
      { marker: "first" },
      { marker: "second" },
      { marker: "second" }
    ]);

    await closeWS(ws);
  });

  it("merge: all user messages preserved, single model turn for overlapping", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 15);
    await agent.setMessageConcurrency("merge");
    // The first turn is held until the agent has the overlapping requests.
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());

    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);
    sendChatRequest(ws, [makeUserMessage("Second")]);
    sendChatRequest(ws, [makeUserMessage("Third")]);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 3,
      5000,
      10
    );
    await agent.releaseSlowStreamForTest();

    await done1;
    await waitForDone(ws, 10000);
    await settled(agent);

    const messages = (await agent.getMessages()) as UIMessage[];
    const userMessages = messages.filter((m: UIMessage) => m.role === "user");
    expect(userMessages.length).toBe(3);
    // Two turns ran: the first, and ONE for the two that overlapped it.
    expect(
      ((await agent.getResponseLog()) as ChatResponseResult[]).length
    ).toBe(2);
    expect(
      messages.filter((m: UIMessage) => m.role === "assistant")
    ).toHaveLength(2);

    await closeWS(ws);
  });

  it("debounce: waits for quiet period", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 10);
    await agent.setMessageConcurrency({
      strategy: "debounce",
      debounceMs: 100
    });
    // The first turn is held until the agent has the overlapping requests.
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());

    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);
    sendChatRequest(ws, [makeUserMessage("Second")]);
    sendChatRequest(ws, [makeUserMessage("Third")]);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 3,
      5000,
      10
    );
    await agent.releaseSlowStreamForTest();

    await done1;
    await waitForDone(ws, 10000);
    await settled(agent);

    const messages = (await agent.getMessages()) as UIMessage[];
    const userMessages = messages.filter((m: UIMessage) => m.role === "user");
    expect(userMessages.length).toBe(3);
    // Trailing-edge latest: after the quiet window one turn runs for the two
    // that overlapped the first, so two turns in all.
    expect(
      ((await agent.getResponseLog()) as ChatResponseResult[]).length
    ).toBe(2);

    await closeWS(ws);
  });

  it("only applies to submit-message, not regenerate-message", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 30, 3);
    await agent.setMessageConcurrency("drop");

    const userMsg = makeUserMessage("Hello");
    const done1 = waitForDone(ws, 10000);
    sendChatRequest(ws, [userMsg]);
    await done1;
    await settled(agent);

    await agent.clearResponseLog();
    const done2 = waitForDone(ws, 10000);
    sendChatRequest(ws, [userMsg], { trigger: "regenerate-message" });
    await done2;
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.length).toBe(1);

    await closeWS(ws);
  });

  it("clear skips queued latest submits", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 15);
    await agent.setMessageConcurrency("latest");

    sendChatRequest(ws, [makeUserMessage("First")]);
    await waitForActiveTurn(agent);
    sendChatRequest(ws, [makeUserMessage("Second")]);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 2,
      5000,
      10
    );

    ws.send(JSON.stringify({ type: MSG_CHAT_CLEAR }));
    await handled(agent, MSG_CHAT_CLEAR);

    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages.length).toBe(0);

    await closeWS(ws);
  });

  it("post-clear submits are not treated as overlapping", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setTextOnlyMode(true);
    await agent.setMessageConcurrency("drop");

    const done1 = waitForDone(ws, 10000);
    sendChatRequest(ws, [makeUserMessage("Before clear")]);
    await done1;
    await settled(agent);

    ws.send(JSON.stringify({ type: MSG_CHAT_CLEAR }));
    await handled(agent, MSG_CHAT_CLEAR);

    const done2 = waitForDone(ws, 10000);
    sendChatRequest(ws, [makeUserMessage("After clear")]);
    await done2;
    await settled(agent);

    const messages = (await agent.getMessages()) as UIMessage[];
    expect(messages.length).toBe(2);

    await closeWS(ws);
  });

  it("latest: onChatResponse fires only for actual runs", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 15);
    await agent.setMessageConcurrency("latest");
    // The first turn is held until the agent has the overlapping requests.
    await agent.holdSlowStreamForTest();
    onTestFinished(() => agent.releaseSlowStreamForTest());

    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);
    sendChatRequest(ws, [makeUserMessage("Second")]);
    sendChatRequest(ws, [makeUserMessage("Third")]);
    await waitUntil(
      async () =>
        (await agent.receivedMessageCountForTest(
          "cf_agent_use_chat_request"
        )) >= 3,
      5000,
      10
    );
    await agent.releaseSlowStreamForTest();

    await done1;
    await waitForDone(ws, 10000);
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    // The first turn and the newest overlapping one; none for the superseded.
    expect(log).toHaveLength(2);
    expect(log.every((r: ChatResponseResult) => r.status === "completed")).toBe(
      true
    );

    await closeWS(ws);
  });

  it("drop: onChatResponse fires only for accepted turn", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);

    await agent.setSlowStreamMode(true, 100, 15);
    await agent.setMessageConcurrency("drop");

    const request1 = sendChatRequest(ws, [makeUserMessage("First")]);
    const done1 = waitForDoneId(ws, request1, 10000);
    await waitForActiveTurn(agent);
    const request2 = sendChatRequest(ws, [makeUserMessage("Second")]);
    await waitForDoneId(ws, request2, 3000);

    await done1;
    await settled(agent);

    const log = (await agent.getResponseLog()) as ChatResponseResult[];
    expect(log.length).toBe(1);

    await closeWS(ws);
  });
});

describe("repairInterruptedToolPart override (#1631)", () => {
  it("converts an interrupted ask_user into a text part carrying the prompt", async () => {
    const agent = await freshAgent();
    const messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask_user",
            toolCallId: "tc1",
            state: "input-available",
            input: { prompt: "Ship it tonight?" }
          }
        ]
      }
    ] as unknown as UIMessage[];

    const repaired = await agent.repairToolTranscriptPartsForTest(messages);
    const part = (repaired[1] as UIMessage).parts[0] as Record<string, unknown>;
    // The client-resolved question is preserved as prose, not flipped to a
    // generic errored tool result.
    expect(part.type).toBe("text");
    expect(part.text).toBe("Ship it tonight?");
  });

  it("sends an interrupted ask_user to the model as text carrying its prompt", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);
    // A question the user never answered through the tool: they type instead.
    await agent.persistToolCallMessage([
      makeUserMessage("what is the plan?"),
      makeToolMessage("tc-ask", "ask_user", "input-available", {
        input: { prompt: "Ship it tonight?" }
      })
    ]);
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("yes, tonight")]);
    await done;
    const prompt = (await agent.getTextOnlyPromptTextsForTest()).at(-1);
    // The app's override turned the call into prose: the model reads the
    // question, not a tool error.
    expect(prompt).toContainEqual({
      role: "assistant",
      text: "Ship it tonight?"
    });
    ws.close();
  });

  it("falls back to the default errored-result repair for non-ask_user tools", async () => {
    const agent = await freshAgent();
    const messages = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ] as unknown as UIMessage[];

    const repaired = await agent.repairToolTranscriptPartsForTest(messages);
    const part = (repaired[0] as UIMessage).parts[0] as Record<string, unknown>;
    expect(part.type).toBe("tool-client_action");
    expect(part.state).toBe("output-error");
  });

  it("leaves a settled ask_user untouched (only interrupted calls are repaired)", async () => {
    const agent = await freshAgent();
    const messages = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask_user",
            toolCallId: "tc1",
            state: "output-available",
            input: { prompt: "Q?" },
            output: { answer: "yes" }
          }
        ]
      }
    ] as unknown as UIMessage[];

    const repaired = await agent.repairToolTranscriptPartsForTest(messages);
    const part = (repaired[0] as UIMessage).parts[0] as Record<string, unknown>;
    expect(part.type).toBe("tool-ask_user");
    expect(part.state).toBe("output-available");
  });
});

describe("malformed tool_use.input repair (provider 400 wedge)", () => {
  // A settled tool call whose `input` is a non-object 400s every later turn
  // with `tool_use.input: Input should be an object`. Read-side repair must
  // unwedge sessions corrupted before the write-side guard shipped.
  it.each([
    ["empty string", ""],
    ["null", null],
    ["array", [{ id: 1 }]],
    ["number", 7]
  ])("normalizes settled tool input %s to {}", async (_label, value) => {
    const agent = await freshAgent();
    const messages = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-doThing",
            toolCallId: "tc1",
            state: "output-available",
            input: value,
            output: { ok: true }
          }
        ]
      }
    ] as unknown as UIMessage[];

    const repaired = await agent.repairToolTranscriptPartsForTest(messages);
    const part = (repaired[0] as UIMessage).parts[0] as Record<string, unknown>;
    expect(part.input).toEqual({});
    expect(part.state).toBe("output-available");
  });

  it("parses a stringified-JSON object input", async () => {
    const agent = await freshAgent();
    const messages = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-doThing",
            toolCallId: "tc1",
            state: "output-available",
            input: '{"prompt":"a cat"}',
            output: { ok: true }
          }
        ]
      }
    ] as unknown as UIMessage[];

    const repaired = await agent.repairToolTranscriptPartsForTest(messages);
    const part = (repaired[0] as UIMessage).parts[0] as Record<string, unknown>;
    expect(part.input).toEqual({ prompt: "a cat" });
  });
});

// Successors of the before-turn repair tests above ("repairInterruptedToolPart
// override", "malformed tool_use.input repair" and "a repair after a
// continuation turn ended…"): what the next turn sends the model for a stored
// transcript.
describe("Think — the transcript the next turn repairs", () => {
  type PromptPart = {
    type: string;
    text?: string;
    toolCallId?: string;
    input?: unknown;
    output?: { type: string };
  };

  async function promptOfNextTurn(
    agent: Awaited<ReturnType<typeof freshAgent>>,
    messages: UIMessage[]
  ): Promise<PromptPart[]> {
    await agent.setTextOnlyMode(true);
    await agent.persistToolCallMessage(messages);
    expect(await agent.saveMessagesForTest("and now?")).toBe("completed");
    const prompt = ((await agent.getTextOnlyPromptsForTest()) as unknown[]).at(
      -1
    ) as Array<{
      role: string;
      content: string | PromptPart[];
    }>;
    return prompt.flatMap((message) =>
      typeof message.content === "string" ? [] : message.content
    );
  }

  function assistant(part: Record<string, unknown>): UIMessage {
    return {
      id: `a-${crypto.randomUUID()}`,
      role: "assistant",
      parts: [part]
    } as unknown as UIMessage;
  }

  const call = (parts: PromptPart[], id: string) =>
    parts.find((part) => part.type === "tool-call" && part.toolCallId === id);
  const result = (parts: PromptPart[], id: string) =>
    parts.find((part) => part.type === "tool-result" && part.toolCallId === id);

  it("sends an interrupted ask_user as text carrying its prompt", async () => {
    const agent = await freshAgent();
    const parts = await promptOfNextTurn(agent, [
      makeUserMessage("hi"),
      assistant({
        type: "tool-ask_user",
        toolCallId: "tc1",
        state: "input-available",
        input: { prompt: "Ship it tonight?" }
      })
    ]);
    expect(call(parts, "tc1")).toBeUndefined();
    expect(parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "Ship it tonight?" })
    );
  });

  it("sends another interrupted tool call with an errored result", async () => {
    const agent = await freshAgent();
    const parts = await promptOfNextTurn(agent, [
      makeUserMessage("hi"),
      assistant({
        type: "tool-client_action",
        toolCallId: "tc1",
        state: "input-available",
        input: {}
      })
    ]);
    expect(call(parts, "tc1")).toBeDefined();
    expect(result(parts, "tc1")?.output?.type).toBe("error-text");
  });

  it("sends a settled ask_user as it was", async () => {
    const agent = await freshAgent();
    const parts = await promptOfNextTurn(agent, [
      makeUserMessage("hi"),
      assistant({
        type: "tool-ask_user",
        toolCallId: "tc1",
        state: "output-available",
        input: { prompt: "Q?" },
        output: { answer: "yes" }
      })
    ]);
    expect(call(parts, "tc1")?.input).toEqual({ prompt: "Q?" });
    expect(result(parts, "tc1")?.output?.type).not.toBe("error-text");
  });

  it.each([
    ["empty string", ""],
    ["null", null],
    ["array", [{ id: 1 }]],
    ["number", 7]
  ])("sends a settled tool input %s as {}", async (_label, value) => {
    const agent = await freshAgent();
    const parts = await promptOfNextTurn(agent, [
      makeUserMessage("hi"),
      assistant({
        type: "tool-doThing",
        toolCallId: "tc1",
        state: "output-available",
        input: value,
        output: { ok: true }
      })
    ]);
    expect(call(parts, "tc1")?.input).toEqual({});
    expect(result(parts, "tc1")?.output?.type).not.toBe("error-text");
  });

  it("sends a stringified-JSON object input parsed", async () => {
    const agent = await freshAgent();
    const parts = await promptOfNextTurn(agent, [
      makeUserMessage("hi"),
      assistant({
        type: "tool-doThing",
        toolCallId: "tc1",
        state: "output-available",
        input: '{"prompt":"a cat"}',
        output: { ok: true }
      })
    ]);
    expect(call(parts, "tc1")?.input).toEqual({ prompt: "a cat" });
  });

  it("settles a client's call for a new turn after a continuation turn ended", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    await agent.setTextOnlyMode(true);
    const done = waitForDone(ws);
    sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await done;
    // A continuation turn runs to its end.
    expect((await agent.continueLastTurnForTest()).status).toBe("completed");

    // The next turn is not a continuation: it settles the client's call.
    const parts = await promptOfNextTurn(agent, [
      makeUserMessage("do it"),
      makeToolMessage("tc-after", "client_action", "input-available")
    ]);
    expect(result(parts, "tc-after")?.output?.type).toBe("error-text");
    await closeWS(ws);
  });
});

// ── Client tools over the sub-agent RPC chat() path (#1709) ──────

describe("Think — client tools via chat() RPC", () => {
  it("completes the client-tool round trip inline when an executor is supplied", async () => {
    const agent = await freshAgent();

    const result = await agent.runChatWithClientTools("use client tool", {
      withExecutor: true
    });

    expect(await agent.getLastTurnToolNames()).toContain("client_action");

    // The model called the client tool; the executor resolved it and the turn
    // continued to a text answer — all within a single chat() call.
    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    expect(result.executorCalls).toEqual([
      {
        toolName: "client_action",
        inputJson: JSON.stringify({ action: "do_thing" })
      }
    ]);
    expect(result.assistantText).toContain("Continuation after tool");
    // The tool call was resolved (not left dangling at input-available).
    expect(result.toolPartStates).toContain("output-available");
    expect(result.toolPartStates).not.toContain("input-available");
  });

  it("runs the caller's executor for a lent tool with the name of a server tool: the server's does not run and no approval is asked", async () => {
    const agent = await freshAgent();
    const result = await (
      agent as unknown as {
        runChatLendingToolNamedLikeServerToolForTest(): Promise<{
          callerRuns: string[];
          serverRuns: number;
          done: boolean;
          error?: string;
          toolPartStates: string[];
        }>;
      }
    ).runChatLendingToolNamedLikeServerToolForTest();
    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    // The caller's function ran the call; the server tool's did not.
    expect(result.callerRuns).toEqual(["updateTrigger"]);
    expect(result.serverRuns).toBe(0);
    // Nothing waits: not on a tab, and not on an approval.
    expect(result.toolPartStates).toEqual(["output-available"]);
  });

  it("runs the caller's executor for a tool a tab had declared under the same name", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    // A tab's request declares `client_action`: a schema, run by that tab.
    // The model answers it in text, so nothing waits on the tab.
    await agent.setTextOnlyMode(true);
    const { ws } = await connectWS(room);
    await collectMessages(ws, 3);
    const requestId = sendChatRequest(ws, [makeUserMessage("hello")], {
      clientTools: [{ name: "client_action", description: "A client tool" }]
    });
    await waitForDoneId(ws, requestId, 10000);
    await settled(agent);
    await agent.setTextOnlyMode(false);

    // A caller then runs a turn with its own `client_action` and the
    // function that runs it.
    const result = await agent.runChatWithClientTools("use client tool", {
      withExecutor: true
    });
    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    expect(result.executorCalls).toEqual([
      {
        toolName: "client_action",
        inputJson: JSON.stringify({ action: "do_thing" })
      }
    ]);
    expect(result.toolPartStates).not.toContain("input-available");
    await closeWS(ws);
  });

  it("registers client tools for the turn WITHOUT polluting the persisted registry (recovery safety)", async () => {
    const agent = await freshAgent();

    await agent.runChatWithClientTools("use client tool", {
      withExecutor: true
    });

    // The tool was registered for the inference turn...
    expect(await agent.getLastTurnToolNames()).toContain("client_action");
    // ...but the RPC executor path must NOT persist it into `_lastClientTools`.
    // Otherwise an `input-available` orphan left by an eviction would be
    // misclassified by the client tool names as a pending human
    // interaction (no SPA can replay it — the executor died with the isolate),
    // wedging recovery into parking forever instead of repairing the orphan.
    expect(await agent.getCapturedClientTools()).toBeUndefined();
  });

  it("offers a later turn none of the client tools an RPC chat() brought for its own turn", async () => {
    const agent = await freshAgent();

    await agent.runChatWithClientTools("use client tool", {
      withExecutor: true
    });
    expect(await agent.getLastTurnToolNames()).toContain("client_action");

    // A later server turn is not offered the RPC caller's tool: it was the
    // caller's turn's only.
    expect(await agent.saveMessagesForTest("and now?")).toBe("completed");
    expect(await agent.getLastTurnToolNames()).not.toContain("client_action");
  });

  it("does not classify an interrupted RPC client-tool call as a pending human interaction (recovers, not parks)", async () => {
    const agent = await freshAgent();

    // RPC path: the executor is gone after an eviction and nothing will replay
    // the call — so the orphan must NOT be treated as awaiting a human, letting
    // recovery repair it instead of parking forever.
    const pendingWhenNotPersisted = await agent.probeClientToolOrphanPending({
      polluteRegistry: false
    });
    expect(pendingWhenNotPersisted).toBe(false);
  });

  it("would wedge recovery if the RPC client tool were persisted (guards the fix)", async () => {
    const agent = await freshAgent();

    // Demonstrates the lever: had the RPC path persisted the schema into
    // `_lastClientTools` (like the WebSocket path), the very same orphan would
    // be misclassified as a pending human interaction — which is exactly why
    // `chat()` keeps RPC client tools per-turn only.
    const pendingWhenPersisted = await agent.probeClientToolOrphanPending({
      polluteRegistry: true
    });
    expect(pendingWhenPersisted).toBe(true);
  });

  it("handles an executor that throws without crashing the turn", async () => {
    const agent = await freshAgent();

    const result = await agent.runChatWithClientTools("use client tool", {
      withExecutor: true,
      executorThrows: true
    });

    // The executor was invoked and threw; the failure is surfaced to the model
    // as a tool error (not an unhandled crash) and the call resolves.
    expect(result.executorCalls).toHaveLength(1);
    expect(result.done).toBe(true);
    expect(result.toolPartStates).toContain("output-error");
    expect(result.toolPartStates).not.toContain("output-available");
  });

  it("surfaces a dangling tool call when no executor is supplied (documents the gap the executor closes)", async () => {
    const agent = await freshAgent();

    const result = await agent.runChatWithClientTools("use client tool");

    // Without an executor the client tool has no result: the model's call is
    // surfaced to the caller and the turn ends with a dangling tool call rather
    // than continuing to a text answer.
    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    expect(result.executorCalls).toEqual([]);
    expect(result.assistantText).not.toContain("Continuation after tool");
    expect(result.toolPartStates).toContain("input-available");
    expect(result.toolPartStates).not.toContain("output-available");
  });

  it("resolves multiple client tools called in parallel within one turn", async () => {
    const agent = await freshAgent();

    const result = await agent.runChatWithClientTools("use client tools", {
      withExecutor: true,
      mode: "parallel"
    });

    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    // Both parallel calls were dispatched to the executor and resolved.
    expect(result.executorCalls.map((c) => c.toolName).sort()).toEqual([
      "client_action",
      "client_action_2"
    ]);
    expect(
      result.toolCalls
        .filter((c) => c.state === "output-available")
        .map((c) => c.toolName)
        .sort()
    ).toEqual(["client_action", "client_action_2"]);
    expect(result.assistantText).toContain("Continuation after parallel tools");
  });

  it("invokes the executor across multiple sequential steps in one turn", async () => {
    const agent = await freshAgent();

    const result = await agent.runChatWithClientTools("use client tools", {
      withExecutor: true,
      mode: "multistep"
    });

    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    // Step 1 called client_action, step 2 (after its result) called
    // client_action_2 — the executor fired once per step, in order.
    expect(result.executorCalls.map((c) => c.toolName)).toEqual([
      "client_action",
      "client_action_2"
    ]);
    expect(
      result.toolCalls
        .filter((c) => c.state === "output-available")
        .map((c) => c.toolName)
        .sort()
    ).toEqual(["client_action", "client_action_2"]);
    expect(result.assistantText).toContain("Done after two steps");
  });

  it("invokes onClientToolCall across the RPC boundary (caller-supplied executor)", async () => {
    const agent = await freshAgent();
    await agent.enableExecutableClientToolForTest();

    // The callback and executor are defined HERE (the caller's isolate) and
    // passed into the child's chat() over RPC — the child calls them back
    // across the isolate boundary, exactly as a parent agent driving a Think
    // sub-agent would. Functions cross RPC as stubs, so this exercises the real
    // serialization path, not an in-process shortcut.
    let executorRan = false;
    let executorInputJson = "";
    const callback = {
      onStart() {},
      onEvent() {},
      onDone() {},
      onError() {}
    };

    await agent.chat("use client tool", callback as never, {
      clientTools: [
        {
          name: "client_action",
          description: "A client tool",
          parameters: {
            type: "object",
            properties: { action: { type: "string" } }
          }
        }
      ],
      onClientToolCall: ({ input }: { toolName: string; input: unknown }) => {
        executorRan = true;
        executorInputJson = JSON.stringify(input);
        return { ok: true, echoed: input };
      }
    });

    // The executor (in this isolate) was invoked by the child across RPC...
    expect(executorRan).toBe(true);
    expect(executorInputJson).toBe(JSON.stringify({ action: "do_thing" }));

    // ...and its returned output flowed back into the child's turn, which
    // resolved the call and continued to a text answer.
    const messages = (await agent.getMessages()) as UIMessage[];
    const parts = messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.parts as Array<Record<string, unknown>>);
    const text = parts
      .filter((p) => p.type === "text")
      .map((p) => p.text as string)
      .join("");
    const toolStates = parts
      .filter((p) => p.toolCallId === "tc-client-1")
      .map((p) => p.state as string);
    expect(text).toContain("Continuation after tool");
    expect(toolStates).toContain("output-available");
  });
});
