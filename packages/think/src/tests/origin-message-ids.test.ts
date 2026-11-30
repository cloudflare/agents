/**
 * #2280: terminal chat frames echo the user message ids the request carried,
 * so a client can settle exactly the sends a completion or error belongs to.
 */

import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import type {
  ThinkRecoveryTestAgent,
  ThinkTestAgent
} from "./agents/think-session";

const MSG_CHAT_REQUEST = "cf_agent_use_chat_request";
const MSG_CHAT_RESPONSE = "cf_agent_use_chat_response";

type TerminalFrame = {
  id: string;
  done?: boolean;
  error?: boolean;
  messageIds?: string[];
  outcome?: string;
};

async function freshAgent() {
  const room = crypto.randomUUID();
  const agent = await getAgentByName(
    env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
    room
  );
  const res = await exports.default.fetch(
    `http://example.com/agents/think-test-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  return { agent, ws };
}

function user(id: string): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text: id }] };
}

function sendAndWaitForDone(
  ws: WebSocket,
  requestId: string,
  messages: UIMessage[]
): Promise<TerminalFrame[]> {
  return new Promise((resolve, reject) => {
    const terminals: TerminalFrame[] = [];
    const timer = setTimeout(
      () => reject(new Error("Timeout waiting for done")),
      10_000
    );
    const handler = (e: MessageEvent) => {
      const msg = JSON.parse(e.data as string) as TerminalFrame & {
        type?: string;
      };
      if (msg.type !== MSG_CHAT_RESPONSE || msg.id !== requestId) return;
      if (msg.done || msg.error) terminals.push(msg);
      if (msg.done) {
        clearTimeout(timer);
        ws.removeEventListener("message", handler);
        resolve(terminals);
      }
    };
    ws.addEventListener("message", handler);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: requestId,
        init: { method: "POST", body: JSON.stringify({ messages }) }
      })
    );
  });
}

describe("Think terminal frames carry originating message ids (#2280)", () => {
  it("echoes the request's user message id on the done frame", async () => {
    const { ws } = await freshAgent();
    const terminals = await sendAndWaitForDone(ws, "req-1", [user("msg-1")]);
    expect(terminals.at(-1)).toMatchObject({
      messageIds: ["msg-1"],
      outcome: "completed"
    });
    ws.close();
  });

  it("reports a turn whose final save fails as an error", async () => {
    const room = crypto.randomUUID();
    const agent = (await getAgentByName(
      env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
      room
    )) as unknown as { failNextAssistantPersistForTest(): Promise<void> };
    await agent.failNextAssistantPersistForTest();
    const res = await exports.default.fetch(
      `http://example.com/agents/think-recovery-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const terminals = await sendAndWaitForDone(ws, "req-save", [
      user("msg-save")
    ]);
    expect(terminals.at(-1)).toMatchObject({
      error: true,
      outcome: "error",
      messageIds: ["msg-save"]
    });
    ws.close();
  });

  it("echoes every trailing user message of the request", async () => {
    const { ws } = await freshAgent();
    const terminals = await sendAndWaitForDone(ws, "req-2", [
      user("msg-a"),
      user("msg-b")
    ]);
    expect(terminals.at(-1)?.messageIds).toEqual(["msg-a", "msg-b"]);
    ws.close();
  });

  it("carries the ids onto a recovered turn's successor request", async () => {
    const { agent, ws } = await freshAgent();
    const successorTerminals: TerminalFrame[] = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      const msg = JSON.parse(e.data as string) as TerminalFrame & {
        type?: string;
      };
      if (
        msg.type === MSG_CHAT_RESPONSE &&
        msg.id !== "req-stall" &&
        msg.done
      ) {
        successorTerminals.push(msg);
      }
    });

    await agent.armStallOnceForTest(1, 50);
    const first = await sendAndWaitForDone(ws, "req-stall", [user("msg-s")]);
    expect(first.at(-1)).toMatchObject({
      messageIds: ["msg-s"],
      outcome: "recovering"
    });
    // A resume replaying this stream must report the same outcome.
    expect(await agent.getStreamOutcomeForTest("req-stall")).toBe("recovering");

    for (let i = 0; i < 50 && successorTerminals.length === 0; i++) {
      await agent.runStallContinuationForTest();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(successorTerminals.length).toBeGreaterThan(0);
    for (const frame of successorTerminals) {
      expect(frame.messageIds).toEqual(["msg-s"]);
    }
    ws.close();
  });

  it("echoes the ids on the error terminal and in the durable terminal record", async () => {
    const { agent, ws } = await freshAgent();
    await agent.setInBandErrorResponse("provider exploded");
    const terminals = await sendAndWaitForDone(ws, "req-3", [user("msg-e")]);
    expect(terminals.some((frame) => frame.error)).toBe(true);
    for (const frame of terminals) {
      expect(frame.messageIds).toEqual(["msg-e"]);
    }
    expect(terminals.at(-1)?.outcome).toBe("error");
    const pending = (await agent.getPendingChatTerminalForTest()) as {
      requestId: string;
      messageIds?: string[];
    } | null;
    expect(pending).toMatchObject({
      requestId: "req-3",
      messageIds: ["msg-e"]
    });
    ws.close();
  });

  it("carries the ids onto a turn recovered before its stream started", async () => {
    const room = crypto.randomUUID();
    const agent = (await getAgentByName(
      env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
      room
    )) as unknown as {
      persistTestMessage(msg: UIMessage): Promise<void>;
      insertInterruptedFiber(name: string, snapshot?: unknown): Promise<void>;
      triggerFiberRecovery(): Promise<unknown>;
      runScheduledRecoveryRetryForTest(): Promise<void>;
    };
    await agent.persistTestMessage(user("msg-p"));
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-pre", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-pre",
        continuation: false,
        latestMessageId: "msg-p",
        latestMessageRole: "user",
        latestUserMessageId: "msg-p",
        startedAt: Date.now(),
        originMessageIds: ["msg-p"]
      },
      user: null
    });
    const res = await exports.default.fetch(
      `http://example.com/agents/think-recovery-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const terminals: TerminalFrame[] = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      const msg = JSON.parse(e.data as string) as TerminalFrame & {
        type?: string;
      };
      if (msg.type === MSG_CHAT_RESPONSE && msg.done) terminals.push(msg);
    });

    await agent.triggerFiberRecovery();
    await agent.runScheduledRecoveryRetryForTest();
    for (let i = 0; i < 60 && terminals.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(terminals.length).toBeGreaterThan(0);
    for (const frame of terminals) {
      expect(frame.messageIds).toEqual(["msg-p"]);
    }
    ws.close();
  });

  it("keeps a recovery's ids off requests running outside its scope", async () => {
    const agent = (await getAgentByName(
      env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
      crypto.randomUUID()
    )) as unknown as {
      probeRecoveryOriginScopeForTest(ids: string[]): Promise<{
        successor: string[] | undefined;
        unrelated: string[] | undefined;
      }>;
    };
    expect(await agent.probeRecoveryOriginScopeForTest(["msg-u"])).toEqual({
      successor: ["msg-u"],
      unrelated: undefined
    });
  });

  it("carries the ids onto a pre-stream turn that exhausts on wake", async () => {
    const room = crypto.randomUUID();
    const agent = (await getAgentByName(
      env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
      room
    )) as unknown as {
      enableExhaustedCaptureForTest(maxAttempts: number): Promise<void>;
      persistTestMessage(msg: UIMessage): Promise<void>;
      insertInterruptedFiber(name: string, snapshot?: unknown): Promise<void>;
      seedIncidentForTest(incident: Record<string, unknown>): Promise<void>;
      readProgressMarkerForTest(): Promise<number>;
      triggerFiberRecovery(): Promise<unknown>;
      getPendingChatTerminalForTest(): Promise<{
        requestId: string;
        messageIds?: string[];
      } | null>;
    };
    await agent.enableExhaustedCaptureForTest(1);
    await agent.persistTestMessage(user("msg-x"));
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-x", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-x",
        continuation: false,
        latestMessageId: "msg-x",
        latestMessageRole: "user",
        latestUserMessageId: "msg-x",
        startedAt: Date.now(),
        originMessageIds: ["msg-x"]
      },
      user: null
    });
    await agent.seedIncidentForTest({
      incidentId: "req-x:msg-x",
      requestId: "req-x",
      recoveryKind: "retry",
      attempt: 1,
      maxAttempts: 1,
      status: "scheduled",
      firstSeenAt: Date.now() - 60_000,
      lastAttemptAt: Date.now() - 60_000,
      progress: await agent.readProgressMarkerForTest()
    });
    const res = await exports.default.fetch(
      `http://example.com/agents/think-recovery-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const errors: TerminalFrame[] = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      const msg = JSON.parse(e.data as string) as TerminalFrame & {
        type?: string;
      };
      if (msg.type === MSG_CHAT_RESPONSE && msg.id === "req-x" && msg.error) {
        errors.push(msg);
      }
    });

    await agent.triggerFiberRecovery();
    for (let i = 0; i < 60 && errors.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(errors.length).toBeGreaterThan(0);
    for (const frame of errors) {
      expect(frame.messageIds).toEqual(["msg-x"]);
    }
    expect(await agent.getPendingChatTerminalForTest()).toMatchObject({
      requestId: "req-x",
      messageIds: ["msg-x"]
    });
    ws.close();
  });
});

describe("Think terminal frames carry originating message ids (#2280), through real resets", () => {
  type Frame = TerminalFrame & {
    type?: string;
    body?: string;
    replay?: boolean;
  };

  function frames(ws: WebSocket): Frame[] {
    const seen: Frame[] = [];
    ws.addEventListener("message", (e: MessageEvent) => {
      seen.push(JSON.parse(e.data as string) as Frame);
    });
    return seen;
  }

  async function tabOf(room: string): Promise<WebSocket> {
    const res = await exports.default.fetch(
      `http://example.com/agents/think-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket as WebSocket;
    ws.accept();
    return ws;
  }

  it("carries the ids onto the end of a turn a reset cut off mid-reply, for a tab that comes back", async () => {
    const room = crypto.randomUUID();
    const agent = () =>
      getAgentByName(
        env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
        room
      ) as unknown as Promise<{
        useSlowModelForTest(chunks: string[], delayMs: number): Promise<void>;
        resetIsolateForTest(): Promise<void>;
      }>;
    await (
      await agent()
    ).useSlowModelForTest(["one ", "two ", "three ", "four "], 100);
    const first = await tabOf(room);
    const seen = frames(first);
    first.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-reset",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [user("msg-r")] })
        }
      })
    );
    await vi.waitFor(
      () =>
        expect(
          seen.some(
            (f) =>
              f.type === MSG_CHAT_RESPONSE &&
              f.id === "req-reset" &&
              typeof f.body === "string" &&
              f.body.includes("text-delta")
          )
        ).toBe(true),
      { timeout: 10_000, interval: 10 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    first.close();

    // A tab that comes back resumes the request it sent, and its end names
    // the message it came from.
    const back = await tabOf(room);
    const after = frames(back);
    back.send(
      JSON.stringify({
        type: "cf_agent_stream_resume_request",
        requestIds: ["req-reset"]
      })
    );
    await vi.waitFor(
      () =>
        expect(after.some((f) => f.type === "cf_agent_stream_resuming")).toBe(
          true
        ),
      { timeout: 15_000, interval: 20 }
    );
    const offer = after.find((f) => f.type === "cf_agent_stream_resuming");
    back.send(
      JSON.stringify({ type: "cf_agent_stream_resume_ack", id: offer?.id })
    );
    await vi.waitFor(
      () =>
        expect(
          after.some((f) => f.type === MSG_CHAT_RESPONSE && f.done === true)
        ).toBe(true),
      { timeout: 20_000, interval: 20 }
    );
    const ends = after.filter(
      (f) => f.type === MSG_CHAT_RESPONSE && f.done === true
    );
    for (const end of ends) expect(end.messageIds).toEqual(["msg-r"]);

    // A request after the recovered turn names only its own message.
    const next = await sendAndWaitForDone(back, "req-next", [
      user("msg-r"),
      { id: "a-r", role: "assistant", parts: [{ type: "text", text: "x" }] },
      user("msg-n")
    ]);
    for (const frame of next) expect(frame.messageIds).toEqual(["msg-n"]);
    back.close();
  });

  it("echoes the ids on the error frames, and on the end a tab that comes back is told", async () => {
    const room = crypto.randomUUID();
    const agent = (await getAgentByName(
      env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
      room
    )) as unknown as { setInBandErrorResponse(text: string): Promise<void> };
    await agent.setInBandErrorResponse("provider exploded");
    const first = await tabOf(room);
    const terminals = await sendAndWaitForDone(first, "req-err", [
      user("msg-err")
    ]);
    expect(terminals.some((frame) => frame.error)).toBe(true);
    for (const frame of terminals) {
      expect(frame.messageIds).toEqual(["msg-err"]);
    }
    first.close();

    const back = await tabOf(room);
    const after = frames(back);
    back.send(
      JSON.stringify({
        type: "cf_agent_stream_resume_request",
        requestIds: ["req-err"]
      })
    );
    await vi.waitFor(
      () =>
        expect(
          after.some(
            (f) => f.type === "cf_agent_stream_resuming" && f.id === "req-err"
          )
        ).toBe(true),
      { timeout: 8000, interval: 20 }
    );
    back.send(
      JSON.stringify({ type: "cf_agent_stream_resume_ack", id: "req-err" })
    );
    await vi.waitFor(
      () =>
        expect(
          after.some(
            (f) => f.type === MSG_CHAT_RESPONSE && f.id === "req-err" && f.done
          )
        ).toBe(true),
      { timeout: 8000, interval: 20 }
    );
    const told = after.filter(
      (f) => f.type === MSG_CHAT_RESPONSE && f.id === "req-err" && f.done
    );
    for (const end of told) expect(end.messageIds).toEqual(["msg-err"]);
    back.close();
  });

  /** A tab comes back, asks to resume `requestId` and acks what it is offered. */
  async function comeBack(room: string, requestId: string) {
    const back = await tabOf(room);
    const after = frames(back);
    back.addEventListener("message", (e: MessageEvent) => {
      const frame = JSON.parse(e.data as string) as Frame & { id?: string };
      if (frame.type === "cf_agent_stream_resuming") {
        back.send(
          JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
        );
      }
    });
    back.send(
      JSON.stringify({
        type: "cf_agent_stream_resume_request",
        requestIds: [requestId]
      })
    );
    return { back, after };
  }

  it("carries the ids onto the end of a turn a reset cut off before its stream started, for a tab that comes back", async () => {
    const room = crypto.randomUUID();
    const agent = () =>
      getAgentByName(
        env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
        room
      ) as unknown as Promise<{
        hangModelAtConnectForTest(): Promise<void>;
        modelConnectingForTest(): Promise<boolean>;
        resetIsolateForTest(): Promise<void>;
        stableWithinForTest(timeout: number): Promise<boolean>;
      }>;
    // Only this isolate's model hangs at its connect: after the reset the
    // recovered turn is answered.
    await (await agent()).hangModelAtConnectForTest();
    const first = await tabOf(room);
    first.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-pre",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [user("msg-p")] })
        }
      })
    );
    await vi.waitFor(
      async () =>
        expect(await (await agent()).modelConnectingForTest()).toBe(true),
      { timeout: 10_000, interval: 10 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    first.close();

    const { back, after } = await comeBack(room, "req-pre");
    await vi.waitFor(
      () =>
        expect(
          after.some((f) => f.type === MSG_CHAT_RESPONSE && f.done === true)
        ).toBe(true),
      { timeout: 20_000, interval: 20 }
    );
    const ends = after.filter(
      (f) => f.type === MSG_CHAT_RESPONSE && f.done === true
    );
    expect(ends.some((end) => end.error)).toBe(false);
    for (const end of ends) expect(end.messageIds).toEqual(["msg-p"]);
    back.close();
  }, 40_000);

  it("carries the ids onto the error end of a turn the resets cut off before its stream started until recovery gives up", async () => {
    const room = crypto.randomUUID();
    const agent = () =>
      getAgentByName(
        env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
        room
      ) as unknown as Promise<{
        hangAcrossResetsForTest(config: {
          maxAttempts?: number;
          maxInterruptedAttempts?: number;
        }): Promise<void>;
        modelConnectingForTest(): Promise<boolean>;
        resetIsolateForTest(): Promise<void>;
      }>;
    // Every model call waits on the provider, across resets, and recovery
    // has one interrupted attempt to give.
    await (
      await agent()
    ).hangAcrossResetsForTest({ maxInterruptedAttempts: 1 });
    let ws = await tabOf(room);
    ws.send(
      JSON.stringify({
        type: MSG_CHAT_REQUEST,
        id: "req-x",
        init: {
          method: "POST",
          body: JSON.stringify({ messages: [user("msg-x")] })
        }
      })
    );
    let errors: Frame[] = [];
    let resuming: WebSocket | undefined;
    for (let resets = 0; resets < 5 && errors.length === 0; resets++) {
      await vi.waitFor(
        async () =>
          expect(await (await agent()).modelConnectingForTest()).toBe(true),
        { timeout: 15_000, interval: 20 }
      );
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      ws.close();
      resuming?.close();
      // Two tabs come back: one that only connects, and one that asks to
      // resume the request, as useChat does. Either may be the one told.
      ws = await tabOf(room);
      const after = frames(ws);
      const resumed = await comeBack(room, "req-x");
      resuming = resumed.back;
      // The wake either tries the turn again (its model call waits on the
      // provider again) or gives it up (a tab is told the error end).
      await vi.waitFor(
        async () => {
          errors = [...after, ...resumed.after].filter(
            (f) => f.type === MSG_CHAT_RESPONSE && f.done === true && f.error
          );
          expect(
            errors.length > 0 ||
              (await (await agent()).modelConnectingForTest())
          ).toBe(true);
        },
        { timeout: 15_000, interval: 20 }
      );
    }
    expect(errors.length).toBeGreaterThan(0);
    for (const frame of errors) expect(frame.messageIds).toEqual(["msg-x"]);
    ws.close();
    resuming?.close();
  }, 90_000);
});
