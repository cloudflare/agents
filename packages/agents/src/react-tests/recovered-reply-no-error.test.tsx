/**
 * A reply recovered after the agent restarts, seen by the tab that asked
 * (audit P1-1, measured on a deployment through this hook). The tab's
 * socket closes mid-reply. When it is back, the tab is offered the stream,
 * sent the stored messages (the reply as far as it was stored), and then the
 * recovered attempt: a replay marked as a continuation of that message,
 * and live chunks after it.
 *
 * The hook never reports an error for the reconnect, and the app's
 * `onError` is not told of it: the reply is recovered.
 */
import type { UIMessage } from "ai";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render as _render } from "vitest-browser-react";
import { useAgentChat } from "../chat/react";
import type { useAgent } from "../react";

const render: typeof _render = async (...args) => {
  const result = await _render(...args);
  // @ts-expect-error - globalThis is not typed
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  return result;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const RESUMING = "cf_agent_stream_resuming";
const RESUME_REQUEST = "cf_agent_stream_resume_request";
const CHAT_RESPONSE = "cf_agent_use_chat_response";

function createFakeAgent(name: string) {
  const target = new EventTarget();
  const sentMessages: string[] = [];
  const url = `ws://localhost:3000/agents/chat/${name}?_pk=abc`;
  const agent = {
    _pk: name,
    _pkurl: url,
    _url: null as string | null,
    addEventListener: target.addEventListener.bind(target),
    agent: "Chat",
    close: () => {},
    dispatchEvent: target.dispatchEvent.bind(target),
    getHttpUrl: () => url.replace("ws://", "http://"),
    id: "fake-agent",
    name,
    path: [{ agent: "Chat", name }],
    removeEventListener: target.removeEventListener.bind(target),
    send: (data: string) => sentMessages.push(data)
  };
  return {
    agent: agent as unknown as ReturnType<typeof useAgent>,
    sentMessages,
    target
  };
}

function dispatch(target: EventTarget, data: Record<string, unknown>) {
  target.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify(data) })
  );
}

const baseDispatch = dispatch;

const countType = (sent: string[], type: string) =>
  sent.filter((m) => {
    try {
      return (JSON.parse(m) as { type?: string }).type === type;
    } catch {
      return false;
    }
  }).length;

const CHAT_MESSAGES = "cf_agent_chat_messages";

const frame = (
  id: string,
  chunk: Record<string, unknown>,
  more: Record<string, unknown> = {}
) => ({
  body: JSON.stringify(chunk),
  done: false,
  id,
  type: CHAT_RESPONSE,
  ...more
});

const delta = (text: string) => ({ delta: text, id: "t0", type: "text-delta" });

async function mount(name: string) {
  const { agent, sentMessages, target } = createFakeAgent(name);
  /** The assistant bubbles of every render, as their texts. */
  const renders: string[][] = [];
  /** The parts of each assistant message, at every render. */
  const shapes: string[][] = [];
  /** The hook's status at every render. */
  const statuses: string[] = [];
  /** What the app's `onError` was told. */
  const errors: string[] = [];
  function TestComponent() {
    const chat = useAgentChat({
      agent,
      getInitialMessages: null,
      messages: [] as UIMessage[],
      onError: (error) => void errors.push(error.message)
    });
    const bubbles = chat.messages
      .filter((m) => m.role === "assistant")
      .map((m) =>
        m.parts
          .filter((p) => p.type === "text")
          .map((p) => (p as { text: string }).text)
          .join("")
      );
    renders.push(bubbles);
    shapes.push(
      chat.messages
        .filter((m) => m.role === "assistant")
        .map((m) =>
          m.parts
            .map((p) => {
              const part = p as {
                type: string;
                toolCallId?: string;
                state?: string;
                text?: string;
              };
              return part.toolCallId
                ? `${part.type}#${part.toolCallId}:${part.state}`
                : part.type === "text"
                  ? `text:${part.text}`
                  : part.type;
            })
            .join(" | ")
        )
    );
    statuses.push(chat.status);
    // The fake agent is a plain object: a change to it is seen at the next
    // render.
    const [, setTick] = useState(0);
    return (
      <div>
        <div data-testid="bubbles">{JSON.stringify(bubbles)}</div>
        <div data-testid="status">{chat.status}</div>
        <button
          type="button"
          data-testid="edit"
          onClick={() =>
            chat.setMessages((current) =>
              current.map((m) =>
                m.id === "reply-1"
                  ? { ...m, parts: [{ type: "text", text: "edited " }] }
                  : m
              )
            )
          }
        >
          edit
        </button>
        <button
          type="button"
          data-testid="stop"
          onClick={() => void chat.stop()}
        >
          stop
        </button>
        <button
          type="button"
          data-testid="render"
          onClick={() => setTick((tick) => tick + 1)}
        >
          render
        </button>
        <button
          type="button"
          data-testid="send"
          onClick={() => void chat.sendMessage({ text: "go" })}
        >
          send
        </button>
      </div>
    );
  }
  const { container } = await render(<TestComponent />);
  return {
    read: (id: string) =>
      container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null,
    click: (id: string) =>
      (container.querySelector(`[data-testid="${id}"]`) as HTMLElement).click(),
    renders,
    shapes,
    statuses,
    errors,
    sentMessages,
    target,
    agent
  };
}

describe("a reply recovered after a restart, on the tab that asked", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    cleanup();
  });

  it("is not an error while the reply is recovered: the status and the app's onError", async () => {
    const h = await mount("recovered-one-bubble");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);
    h.click("send");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, "cf_agent_use_chat_request")).toBe(1)
    );
    const sent = h.sentMessages
      .map(
        (m) =>
          JSON.parse(m) as {
            type?: string;
            id?: string;
            init?: { body?: string };
          }
      )
      .find((m) => m.type === "cf_agent_use_chat_request");
    const requestId = sent?.id as string;
    const question = (
      JSON.parse(sent?.init?.body ?? "{}") as { messages: UIMessage[] }
    ).messages.at(-1) as UIMessage;

    // The reply streams: three words reach the tab.
    for (const [seq, chunk] of [
      { messageId: "reply-1", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 "),
      delta("w2 "),
      delta("w3 ")
    ].entries()) {
      dispatch(h.target, frame(requestId, chunk, { seq }));
    }
    await vi.waitFor(() =>
      expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w3 "]))
    );

    // The agent restarts: the socket closes and comes back.
    h.target.dispatchEvent(new Event("close"));
    await sleep(20);
    h.target.dispatchEvent(new Event("open"));
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(2)
    );
    // The server offers the stream at the connect, and again in answer to
    // the tab's own question (which names its probe).
    const probeId = h.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; probeId?: string })
      .filter((m) => m.type === RESUME_REQUEST)
      .at(-1)?.probeId;
    // As measured on a deployment: the offer at the connect, the stored
    // messages, the offer again in answer to the tab's own question, the
    // stored messages again and, in the same instant, the recovered
    // attempt's replay.
    const stored = {
      type: CHAT_MESSAGES,
      messages: [
        question,
        {
          id: "reply-1",
          role: "assistant",
          parts: [{ type: "step-start" }, { type: "text", text: "w1 w2 " }]
        }
      ]
    };
    dispatch(h.target, { id: requestId, type: RESUMING });
    await sleep(43);
    dispatch(h.target, stored);
    await sleep(57);
    dispatch(h.target, { id: requestId, type: RESUMING, probeId });
    dispatch(h.target, stored);
    // The recovered attempt, replayed: it continues that message, in a new
    // step, and its text part has the first attempt's id again.
    const continued = { continuation: true, messageId: "reply-1" };
    for (const [index, chunk] of [
      { type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" }
    ].entries()) {
      dispatch(
        h.target,
        frame(requestId, chunk, { replay: true, seq: 26 + index, ...continued })
      );
    }
    dispatch(h.target, {
      body: "",
      done: false,
      id: requestId,
      replay: true,
      replayComplete: true,
      continuation: true,
      type: CHAT_RESPONSE
    });
    await sleep(8);
    dispatch(
      h.target,
      frame(requestId, delta("w3 "), { seq: 29, ...continued })
    );
    await sleep(25);
    // And live from there, to its end.
    dispatch(
      h.target,
      frame(requestId, delta("w4 "), { seq: 30, ...continued })
    );
    await sleep(60);
    for (const [index, chunk] of [
      { id: "t0", type: "text-end" },
      { type: "finish-step" },
      { finishReason: "stop", type: "finish" }
    ].entries()) {
      dispatch(
        h.target,
        frame(requestId, chunk, { seq: 31 + index, ...continued })
      );
    }
    dispatch(h.target, {
      body: "",
      done: true,
      id: requestId,
      outcome: "completed",
      type: CHAT_RESPONSE
    });
    dispatch(h.target, {
      type: CHAT_MESSAGES,
      messages: [
        question,
        {
          id: "reply-1",
          role: "assistant",
          parts: [
            { type: "step-start" },
            { type: "text", text: "w1 w2 " },
            { type: "step-start" },
            { type: "text", text: "w3 w4 " }
          ]
        }
      ]
    });
    await vi.waitFor(() => expect(h.read("status")).toBe("ready"));
    await sleep(60);

    // The socket's close mid-reply is a reconnect, not a failure: the hook
    // never reports `error` while the reply can still be resumed.
    expect(h.statuses).not.toContain("error");
    // Nor is the app's `onError` told of it: the reply was recovered.
    expect(h.errors).toEqual([]);
  });

  it("shows one bubble throughout when each frame arrives as its own event, as on a socket", async () => {
    const h = await mount("recovered-one-bubble-events");
    // A socket delivers each frame as its own event: whatever a frame
    // set going runs before the next frame is handled.
    const dispatch = async (
      target: EventTarget,
      data: Record<string, unknown>
    ) => {
      baseDispatch(target, data);
      await sleep(0);
    };
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    await dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);
    h.click("send");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, "cf_agent_use_chat_request")).toBe(1)
    );
    const sent = h.sentMessages
      .map(
        (m) =>
          JSON.parse(m) as {
            type?: string;
            id?: string;
            init?: { body?: string };
          }
      )
      .find((m) => m.type === "cf_agent_use_chat_request");
    const requestId = sent?.id as string;
    const question = (
      JSON.parse(sent?.init?.body ?? "{}") as { messages: UIMessage[] }
    ).messages.at(-1) as UIMessage;

    // The reply streams: three words reach the tab.
    for (const [seq, chunk] of [
      { messageId: "reply-1", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 "),
      delta("w2 "),
      delta("w3 ")
    ].entries()) {
      await dispatch(h.target, frame(requestId, chunk, { seq }));
    }
    await vi.waitFor(() =>
      expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w3 "]))
    );

    // The agent restarts: the socket closes and comes back.
    h.target.dispatchEvent(new Event("close"));
    await sleep(20);
    h.target.dispatchEvent(new Event("open"));
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(2)
    );
    // The server offers the stream at the connect, and again in answer to
    // the tab's own question (which names its probe).
    const probeId = h.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; probeId?: string })
      .filter((m) => m.type === RESUME_REQUEST)
      .at(-1)?.probeId;
    // As measured on a deployment: the offer at the connect, the stored
    // messages, the offer again in answer to the tab's own question, the
    // stored messages again and, in the same instant, the recovered
    // attempt's replay.
    const stored = {
      type: CHAT_MESSAGES,
      messages: [
        question,
        {
          id: "reply-1",
          role: "assistant",
          parts: [{ type: "step-start" }, { type: "text", text: "w1 w2 " }]
        }
      ]
    };
    await dispatch(h.target, { id: requestId, type: RESUMING });
    await sleep(43);
    await dispatch(h.target, stored);
    await sleep(57);
    await dispatch(h.target, { id: requestId, type: RESUMING, probeId });
    await dispatch(h.target, stored);
    // The recovered attempt, replayed: it continues that message, in a new
    // step, and its text part has the first attempt's id again.
    const continued = { continuation: true, messageId: "reply-1" };
    for (const [index, chunk] of [
      { type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" }
    ].entries()) {
      await dispatch(
        h.target,
        frame(requestId, chunk, { replay: true, seq: 26 + index, ...continued })
      );
    }
    await dispatch(h.target, {
      body: "",
      done: false,
      id: requestId,
      replay: true,
      replayComplete: true,
      continuation: true,
      type: CHAT_RESPONSE
    });
    await sleep(8);
    await dispatch(
      h.target,
      frame(requestId, delta("w3 "), { seq: 29, ...continued })
    );
    await sleep(25);
    // And live from there, to its end.
    await dispatch(
      h.target,
      frame(requestId, delta("w4 "), { seq: 30, ...continued })
    );
    await sleep(60);
    for (const [index, chunk] of [
      { id: "t0", type: "text-end" },
      { type: "finish-step" },
      { finishReason: "stop", type: "finish" }
    ].entries()) {
      await dispatch(
        h.target,
        frame(requestId, chunk, { seq: 31 + index, ...continued })
      );
    }
    await dispatch(h.target, {
      body: "",
      done: true,
      id: requestId,
      outcome: "completed",
      type: CHAT_RESPONSE
    });
    await dispatch(h.target, {
      type: CHAT_MESSAGES,
      messages: [
        question,
        {
          id: "reply-1",
          role: "assistant",
          parts: [
            { type: "step-start" },
            { type: "text", text: "w1 w2 " },
            { type: "step-start" },
            { type: "text", text: "w3 w4 " }
          ]
        }
      ]
    });
    await vi.waitFor(() => expect(h.read("status")).toBe("ready"));
    await sleep(60);

    // One reply, one bubble, at every render.
    expect(Math.max(...h.renders.map((bubbles) => bubbles.length))).toBe(1);
    // And it keeps what was stored of it while the recovered attempt
    // streams: no render shows the continuation without the first part.
    const afterStored = h.renders.slice(
      h.renders.findIndex((bubbles) => bubbles[0] === "w1 w2 ")
    );
    expect(
      afterStored.filter((bubbles) => !bubbles[0]?.startsWith("w1 w2 "))
    ).toEqual([]);
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w3 w4 "]));
  });

  /** A reply streams three words, then the socket closes and comes back. */
  async function dropMidReply(name: string) {
    const h = await mount(name);
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);
    h.click("send");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, "cf_agent_use_chat_request")).toBe(1)
    );
    const requestId = h.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; id?: string })
      .find((m) => m.type === "cf_agent_use_chat_request")?.id as string;
    for (const [seq, chunk] of [
      { messageId: "reply-1", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 ")
    ].entries()) {
      dispatch(h.target, frame(requestId, chunk, { seq }));
    }
    await vi.waitFor(() =>
      expect(h.read("bubbles")).toBe(JSON.stringify(["w1 "]))
    );
    h.target.dispatchEvent(new Event("close"));
    await sleep(20);
    expect(h.errors).toEqual([]);
    h.target.dispatchEvent(new Event("open"));
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(2)
    );
    const probeId = h.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; probeId?: string })
      .filter((m) => m.type === RESUME_REQUEST)
      .at(-1)?.probeId;
    return { h, probeId };
  }

  it("tells the app's onError once when the resume answers that nothing streams", async () => {
    const { h, probeId } = await dropMidReply("recovered-idle");
    dispatch(h.target, {
      type: "cf_agent_stream_resume_none",
      reason: "idle",
      probeId
    });
    await vi.waitFor(() =>
      expect(h.errors).toEqual(["WebSocket closed mid-stream"])
    );
  });

  it("tells the app's onError once when the resume is never answered: the tab does not wait for good", async () => {
    const { h } = await dropMidReply("recovered-silent");
    // The tab's question times out with no answer at all.
    await vi.waitFor(
      () => expect(h.errors).toEqual(["WebSocket closed mid-stream"]),
      { timeout: 9_000 }
    );
    // The error shows: the tab is not left reading `submitted`.
    await vi.waitFor(() => expect(h.read("status")).toBe("error"));
  }, 15_000);

  it("tells the app's onError once when the connection gives up: the reply will not be resumed", async () => {
    const h = await mount("recovered-gave-up");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);
    h.click("send");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, "cf_agent_use_chat_request")).toBe(1)
    );
    const requestId = h.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; id?: string })
      .find((m) => m.type === "cf_agent_use_chat_request")?.id as string;
    for (const [seq, chunk] of [
      { messageId: "reply-1", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 ")
    ].entries()) {
      dispatch(h.target, frame(requestId, chunk, { seq }));
    }
    await vi.waitFor(() =>
      expect(h.read("bubbles")).toBe(JSON.stringify(["w1 "]))
    );
    h.target.dispatchEvent(new Event("close"));
    await vi.waitFor(() => expect(h.read("status")).toBe("submitted"));
    expect(h.errors).toEqual([]);
    // The socket will not come back.
    (h.agent as unknown as { connectionError: unknown }).connectionError = {
      code: 1008,
      reason: "gone"
    };
    h.click("render");
    await vi.waitFor(() =>
      expect(h.errors).toEqual(["WebSocket closed mid-stream"])
    );
    expect(h.read("status")).toBe("error");
  });

  it("does not tell the app's onError, or show an error, when the user stops while the tab is reconnecting", async () => {
    const { h } = await dropMidReply("recovered-stopped");
    h.click("stop");
    // The stop settles the tab's question at once: nothing is an error,
    // to the app or on the screen.
    await vi.waitFor(() => expect(h.read("status")).toBe("ready"));
    await sleep(50);
    expect(h.errors).toEqual([]);
    expect(h.statuses).not.toContain("error");
  });

  it("does the same when the server had said the turn's next stream is still to start", async () => {
    const { h, probeId } = await dropMidReply("recovered-stopped-pending");
    const requestId = h.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; id?: string })
      .find((m) => m.type === "cf_agent_use_chat_request")?.id as string;
    // The turn is accepted and its next stream has not started: the tab
    // keeps waiting, and offers Stop.
    dispatch(h.target, {
      type: "cf_agent_stream_pending",
      id: requestId,
      probeId
    });
    await sleep(20);
    expect(h.errors).toEqual([]);
    h.click("stop");
    // The turn is cancelled on the server, and the tab stops waiting.
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, "cf_agent_chat_request_cancel")).toBe(1)
    );
    await vi.waitFor(() => expect(h.read("status")).toBe("ready"));
    // The stop settles the tab's question at once: nothing is left waiting
    // for the minute the server's "pending" allowed, so an error kept for
    // that question would have reached the app by now.
    await sleep(50);
    expect(h.errors).toEqual([]);
    expect(h.read("status")).toBe("ready");
    expect(h.statuses).not.toContain("error");
  });
});

describe("a recovered reply keeps what the tab held of it", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    cleanup();
  });

  /**
   * A reply streams, the socket closes and comes back, the stored reply
   * arrives and the recovered attempt continues it. `how` varies what a
   * server may do: send the replay's first chunks and text in one burst,
   * send the completed messages before the request's end frame, change the
   * stored reply with a single-message update before the continuation.
   */
  async function recover(
    name: string,
    how: {
      burst?: boolean;
      listBeforeEnd?: boolean;
      updatedText?: string;
      /** The recovered attempt begins with the very words the tab holds. */
      sameWords?: boolean;
      /** ... and then opens a second step before it goes on. */
      thenAnotherStep?: boolean;
      /** The server updates the stored message while the replay streams. */
      updateWhileStreaming?: boolean;
      /**
       * The tab loses its socket AGAIN once a live chunk of the recovered
       * attempt is on screen: the stored list (which predates the attempt)
       * and the attempt's replay come a second time.
       */
      secondReconnect?: boolean;
      /** The request ends and no completed list follows. */
      noFinalList?: boolean;
    }
  ) {
    const h = await mount(name);
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);
    h.click("send");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, "cf_agent_use_chat_request")).toBe(1)
    );
    const sent = h.sentMessages
      .map(
        (m) =>
          JSON.parse(m) as {
            type?: string;
            id?: string;
            init?: { body?: string };
          }
      )
      .find((m) => m.type === "cf_agent_use_chat_request");
    const requestId = sent?.id as string;
    const question = (
      JSON.parse(sent?.init?.body ?? "{}") as { messages: UIMessage[] }
    ).messages.at(-1) as UIMessage;
    for (const [seq, chunk] of [
      { messageId: "reply-1", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 "),
      delta("w2 ")
    ].entries()) {
      dispatch(h.target, frame(requestId, chunk, { seq }));
    }
    await vi.waitFor(() =>
      expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 "]))
    );
    h.target.dispatchEvent(new Event("close"));
    await sleep(20);
    h.target.dispatchEvent(new Event("open"));
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(2)
    );
    const probeId = h.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; probeId?: string })
      .filter((m) => m.type === RESUME_REQUEST)
      .at(-1)?.probeId;
    const reply = (
      text: string,
      more: Array<Record<string, unknown>> = []
    ) => ({
      id: "reply-1",
      role: "assistant",
      parts: [{ type: "step-start" }, { type: "text", text }, ...more]
    });
    const step = async () => {
      if (!how.burst) await sleep(0);
    };
    dispatch(h.target, { id: requestId, type: RESUMING, probeId });
    await sleep(0);
    dispatch(h.target, {
      type: CHAT_MESSAGES,
      messages: [question, reply("w1 w2 ")]
    });
    await sleep(0);
    const held = how.updatedText ?? "w1 w2 ";
    if (how.updatedText !== undefined) {
      dispatch(h.target, {
        type: "cf_agent_message_updated",
        message: reply(how.updatedText)
      });
      await sleep(0);
    }
    const continued = { continuation: true, messageId: "reply-1" };
    for (const [index, chunk] of [
      { type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      ...(how.sameWords ? [delta("w1 "), delta("w2 ")] : []),
      ...(how.thenAnotherStep
        ? [
            { id: "t0", type: "text-end" },
            { type: "finish-step" },
            { type: "start-step" },
            { id: "t0", type: "text-start" }
          ]
        : []),
      // (A deployed server's replay right after a reset holds the
      // attempt's opening alone; its words follow live.)
      ...(how.secondReconnect ? [] : [delta("w3 ")])
    ].entries()) {
      dispatch(
        h.target,
        frame(requestId, chunk, { replay: true, seq: 26 + index, ...continued })
      );
      await step();
    }
    dispatch(h.target, {
      body: "",
      done: false,
      id: requestId,
      replay: true,
      replayComplete: true,
      continuation: true,
      type: CHAT_RESPONSE
    });
    await sleep(10);
    if (how.secondReconnect) {
      dispatch(
        h.target,
        frame(requestId, delta("w3 "), { seq: 29, ...continued })
      );
      await sleep(5);
      dispatch(
        h.target,
        frame(requestId, delta("w3b "), { seq: 30, ...continued })
      );
      await vi.waitFor(() => expect(h.read("bubbles")).toContain("w3b "));
      h.target.dispatchEvent(new Event("close"));
      await sleep(20);
      h.target.dispatchEvent(new Event("open"));
      await vi.waitFor(() =>
        expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(3)
      );
      const secondProbeId = h.sentMessages
        .map((m) => JSON.parse(m) as { type?: string; probeId?: string })
        .filter((m) => m.type === RESUME_REQUEST)
        .at(-1)?.probeId;
      // As a deployed server sends it: the offer made to every socket
      // that connects, then the answer to the tab's own question.
      dispatch(h.target, { id: requestId, type: RESUMING });
      await sleep(0);
      dispatch(h.target, {
        id: requestId,
        type: RESUMING,
        probeId: secondProbeId
      });
      await sleep(0);
      dispatch(h.target, {
        type: CHAT_MESSAGES,
        messages: [question, reply("w1 w2 ")]
      });
      await sleep(0);
      for (const [index, chunk] of [
        { type: "start" },
        { type: "start-step" },
        { id: "t0", type: "text-start" },
        delta("w3 "),
        delta("w3b ")
      ].entries()) {
        dispatch(
          h.target,
          frame(requestId, chunk, {
            replay: true,
            seq: 26 + index,
            ...continued
          })
        );
        await step();
      }
      dispatch(h.target, {
        body: "",
        done: false,
        id: requestId,
        replay: true,
        replayComplete: true,
        continuation: true,
        type: CHAT_RESPONSE
      });
      await sleep(10);
    }
    if (how.updateWhileStreaming) {
      // The stored message so far: what the tab held and what streamed.
      dispatch(h.target, {
        type: "cf_agent_message_updated",
        message: reply("w1 w2 w3 (as stored) ")
      });
      // The update is drawn, as it is: the kept part once.
      await vi.waitFor(() =>
        expect(h.read("bubbles")).toBe(
          JSON.stringify(["w1 w2 w3 (as stored) "])
        )
      );
    }
    for (const [index, chunk] of [
      delta("w4 "),
      { id: "t0", type: "text-end" },
      { type: "finish-step" },
      { finishReason: "stop", type: "finish" }
    ].entries()) {
      dispatch(
        h.target,
        frame(requestId, chunk, {
          seq: (how.secondReconnect ? 31 : 30) + index,
          ...continued
        })
      );
      await sleep(5);
    }
    const end = () =>
      dispatch(h.target, {
        body: "",
        done: true,
        id: requestId,
        outcome: "completed",
        type: CHAT_RESPONSE
      });
    const list = () =>
      dispatch(h.target, {
        type: CHAT_MESSAGES,
        messages: [
          question,
          reply(
            held,
            how.thenAnotherStep
              ? [
                  { type: "step-start" },
                  { type: "text", text: "w1 w2 " },
                  { type: "step-start" },
                  { type: "text", text: "w3 w4 " }
                ]
              : [
                  { type: "step-start" },
                  {
                    type: "text",
                    text: `${how.sameWords ? "w1 w2 " : ""}w3 ${how.secondReconnect ? "w3b " : ""}w4 `
                  }
                ]
          )
        ]
      });
    if (how.noFinalList) {
      end();
      await sleep(40);
      return { h, held };
    }
    if (how.listBeforeEnd) {
      list();
      await sleep(5);
      end();
    } else {
      end();
      await sleep(5);
      list();
    }
    await vi.waitFor(() => expect(h.read("status")).toBe("ready"));
    await sleep(60);
    return { h, held };
  }

  /** What every render after the held reply was shown must satisfy. */
  function expectKept(h: Awaited<ReturnType<typeof mount>>, held: string) {
    expect(Math.max(...h.renders.map((bubbles) => bubbles.length))).toBe(1);
    const after = h.renders.slice(
      h.renders.findIndex((bubbles) => bubbles[0] === held)
    );
    expect(after.length).toBeGreaterThan(0);
    // The held part first, once, in every render; then the continuation.
    expect(
      after.filter(
        (bubbles) =>
          !bubbles[0]?.startsWith(held) || bubbles[0].indexOf(held, 1) !== -1
      )
    ).toEqual([]);
    expect(h.read("bubbles")).toBe(JSON.stringify([`${held}w3 w4 `]));
  }

  it("when the replay's first chunks and its text arrive in one burst", async () => {
    const { h, held } = await recover("kept-burst", { burst: true });
    expectKept(h, held);
  });

  it("when the completed messages arrive before the request's end frame", async () => {
    const { h, held } = await recover("kept-list-first", {
      listBeforeEnd: true
    });
    expectKept(h, held);
  });

  it("when the recovered attempt begins with the very words the tab holds", async () => {
    const { h } = await recover("kept-same-words", { sameWords: true });
    expect(Math.max(...h.renders.map((bubbles) => bubbles.length))).toBe(1);
    // From the held reply on, the text never gets shorter: for one chunk
    // the continuation's own text equals the held text.
    const lengths = h.renders
      .slice(h.renders.findIndex((bubbles) => bubbles[0] === "w1 w2 "))
      .map((bubbles) => bubbles[0]?.length ?? 0);
    expect(
      lengths.filter((length, i) => i > 0 && length < lengths[i - 1])
    ).toEqual([]);
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w1 w2 w3 w4 "]));
  });

  it("when the recovered attempt repeats those words and then opens another step", async () => {
    const { h } = await recover("kept-same-words-step", {
      sameWords: true,
      thenAnotherStep: true
    });
    expect(Math.max(...h.renders.map((bubbles) => bubbles.length))).toBe(1);
    // The text never gets shorter from the held reply on: the held words
    // stay in front when the continuation, which said them again, goes on
    // in a second step.
    const lengths = h.renders
      .slice(h.renders.findIndex((bubbles) => bubbles[0] === "w1 w2 "))
      .map((bubbles) => bubbles[0]?.length ?? 0);
    expect(
      lengths.filter((length, i) => i > 0 && length < lengths[i - 1])
    ).toEqual([]);
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w1 w2 w3 w4 "]));
  });

  it("and lets it go after the end: an edit of the reply the continuation left, then another reply stored under its id, show no old part", async () => {
    // The request ends and no completed list follows: the tab still shows
    // the continuation's own message behind the held parts.
    const { h } = await recover("kept-then-edited", { noFinalList: true });
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w3 w4 "]));
    const from = h.renders.length;
    // The app replaces the reply's parts.
    h.click("edit");
    await vi.waitFor(() =>
      expect(h.read("bubbles")).toBe(JSON.stringify(["edited "]))
    );
    // Then the server's stored list holds another reply under that id (it
    // was written again elsewhere).
    dispatch(h.target, {
      type: CHAT_MESSAGES,
      messages: [
        { id: "u-other", role: "user", parts: [{ type: "text", text: "go" }] },
        {
          id: "reply-1",
          role: "assistant",
          parts: [{ type: "text", text: "written again " }]
        }
      ]
    });
    await vi.waitFor(() =>
      expect(h.read("bubbles")).toBe(JSON.stringify(["written again "]))
    );
    // Nothing held was in front of the edit or of the new reply.
    expect(
      h.renders
        .slice(from)
        .filter((bubbles) => (bubbles[0] ?? "").startsWith("w1 w2 "))
    ).toEqual([]);
  });

  it("through a second reconnect during the recovered attempt: one message, each word once", async () => {
    const { h } = await recover("kept-reconnected-again", {
      secondReconnect: true
    });
    expect(Math.max(...h.renders.map((bubbles) => bubbles.length))).toBe(1);
    const after = h.renders.slice(
      h.renders.findIndex((bubbles) => bubbles[0] === "w1 w2 ")
    );
    // The kept part first, once, in every render, and no word twice.
    expect(
      after.filter(
        (bubbles) =>
          !bubbles[0]?.startsWith("w1 w2 ") ||
          new Set(bubbles[0].trim().split(" ")).size !==
            bubbles[0].trim().split(" ").length
      )
    ).toEqual([]);
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w3 w3b w4 "]));
  });

  it("once, when the server updates the stored message while the continuation streams", async () => {
    const { h, held } = await recover("kept-updated-midway", {
      updateWhileStreaming: true
    });
    // The update holds the kept part itself: nothing goes in front of it.
    expectKept(h, held);
  });

  it("as a single-message update left it, when no full list follows the update", async () => {
    const { h, held } = await recover("kept-updated", {
      updatedText: "w1 w2 w2b "
    });
    expectKept(h, held);
  });
});

describe("a continuation of a stored message that is not a recovery", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    cleanup();
  });

  const question = {
    id: "u1",
    role: "user",
    parts: [{ type: "text", text: "charge 5" }]
  };

  /**
   * A tab that holds a stored reply ending in a tool call, then watches
   * that reply's continuation, started elsewhere: the chunks, the request's
   * end, the stored messages. Returns what every render showed.
   */
  async function watchContinuation(
    name: string,
    toolPart: Record<string, unknown>,
    chunks: Array<Record<string, unknown>>,
    finalParts: Array<Record<string, unknown>>
  ) {
    const h = await mount(name);
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    dispatch(h.target, {
      type: CHAT_MESSAGES,
      messages: [
        question,
        {
          id: "reply-1",
          role: "assistant",
          parts: [{ type: "step-start" }, toolPart]
        }
      ]
    });
    await vi.waitFor(() => expect(h.shapes.at(-1)).toHaveLength(1));
    const continued = { continuation: true, messageId: "reply-1" };
    for (const [seq, chunk] of chunks.entries()) {
      dispatch(h.target, frame("req-continue", chunk, { seq, ...continued }));
      await sleep(5);
    }
    dispatch(h.target, {
      body: "",
      done: true,
      id: "req-continue",
      outcome: "completed",
      type: CHAT_RESPONSE
    });
    dispatch(h.target, {
      type: CHAT_MESSAGES,
      messages: [
        question,
        { id: "reply-1", role: "assistant", parts: finalParts }
      ]
    });
    await sleep(60);
    return h;
  }

  const toolParts = (h: { shapes: string[][] }) =>
    h.shapes.map(
      (messages) =>
        (messages[0] ?? "").split(" | ").filter((p) => p.includes("#c1")).length
    );

  it("an approval's continuation settles the call in place: the call is drawn once in every render", async () => {
    const h = await watchContinuation(
      "continued-approval",
      {
        type: "tool-charge",
        toolCallId: "c1",
        state: "approval-responded",
        input: { amount: 5 },
        approval: { id: "ap1", approved: true }
      },
      [
        { type: "start" },
        {
          type: "tool-output-available",
          toolCallId: "c1",
          output: { ok: true }
        },
        { type: "start-step" },
        { id: "t0", type: "text-start" },
        delta("charged"),
        { id: "t0", type: "text-end" },
        { type: "finish-step" },
        { finishReason: "stop", type: "finish" }
      ],
      [
        { type: "step-start" },
        {
          type: "tool-charge",
          toolCallId: "c1",
          state: "output-available",
          input: { amount: 5 },
          output: { ok: true },
          approval: { id: "ap1", approved: true }
        },
        { type: "step-start" },
        { type: "text", text: "charged" }
      ]
    );
    // One message, and the call once in it, at every render.
    expect(Math.max(...h.shapes.map((messages) => messages.length))).toBe(1);
    expect(Math.max(...toolParts(h))).toBe(1);
    expect(h.shapes.at(-1)).toEqual([
      "step-start | tool-charge#c1:output-available | step-start | text:charged"
    ]);
  });

  it("a client tool answer's continuation adds its step after the answered call: the call is drawn once in every render", async () => {
    const answered = {
      type: "tool-whereAmI",
      toolCallId: "c1",
      state: "output-available",
      input: {},
      output: { city: "Lisbon" }
    };
    const h = await watchContinuation(
      "continued-client-tool",
      answered,
      [
        { type: "start" },
        { type: "start-step" },
        { id: "t0", type: "text-start" },
        delta("Lisbon it is"),
        { id: "t0", type: "text-end" },
        { type: "finish-step" },
        { finishReason: "stop", type: "finish" }
      ],
      [
        { type: "step-start" },
        answered,
        { type: "step-start" },
        { type: "text", text: "Lisbon it is" }
      ]
    );
    expect(Math.max(...h.shapes.map((messages) => messages.length))).toBe(1);
    expect(Math.max(...toolParts(h))).toBe(1);
    expect(h.shapes.at(-1)).toEqual([
      "step-start | tool-whereAmI#c1:output-available | step-start | text:Lisbon it is"
    ]);
  });
});

describe("a failed reply's error is its chat's", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    cleanup();
  });

  it("is not reported for another chat the same hook is pointed at next", async () => {
    const a = createFakeAgent("kept-chat-a");
    const b = createFakeAgent("kept-chat-b");
    function TestComponent() {
      const [which, setWhich] = useState<"a" | "b">("a");
      const chat = useAgentChat({
        agent: which === "a" ? a.agent : b.agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      return (
        <div>
          <div data-testid="status">{chat.status}</div>
          <div data-testid="error">{chat.error?.message ?? ""}</div>
          <button
            type="button"
            data-testid="send"
            onClick={() => void chat.sendMessage({ text: "go" })}
          >
            send
          </button>
          <button
            type="button"
            data-testid="switch"
            onClick={() => setWhich("b")}
          >
            switch
          </button>
        </div>
      );
    }
    const { container } = await render(<TestComponent />);
    const read = (id: string) =>
      container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
    const click = (id: string) =>
      (container.querySelector(`[data-testid="${id}"]`) as HTMLElement).click();

    await vi.waitFor(() =>
      expect(countType(a.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(a.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);
    click("send");
    await vi.waitFor(() =>
      expect(countType(a.sentMessages, "cf_agent_use_chat_request")).toBe(1)
    );
    const requestId = a.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; id?: string })
      .find((m) => m.type === "cf_agent_use_chat_request")?.id as string;
    // The reply fails in chat A.
    dispatch(a.target, {
      body: "the model failed",
      done: true,
      error: true,
      id: requestId,
      type: CHAT_RESPONSE
    });
    await vi.waitFor(() => expect(read("status")).toBe("error"));

    // The hook is pointed at chat B, where nothing has failed.
    click("switch");
    await vi.waitFor(() =>
      expect(countType(b.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(b.target, { type: "cf_agent_stream_resume_none" });
    await sleep(60);
    expect(read("status")).toBe("ready");
    expect(read("error")).toBe("");
  });

  /**
   * A chat whose reply failed, then a resume that finds nothing: the
   * status is `error`, kept by the hook where the SDK would say `ready`.
   */
  async function failedThenIdle(name: string) {
    const fake = createFakeAgent(name);
    let chat!: ReturnType<typeof useAgentChat>;
    function TestComponent() {
      chat = useAgentChat({
        agent: fake.agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      return (
        <div>
          <div data-testid="status">{chat.status}</div>
          <div data-testid="error">{chat.error?.message ?? ""}</div>
          <div data-testid="count">{chat.messages.length}</div>
        </div>
      );
    }
    const { container } = await render(<TestComponent />);
    const read = (id: string) =>
      container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
    const idleResume = async (count: number) => {
      await vi.waitFor(() =>
        expect(countType(fake.sentMessages, RESUME_REQUEST)).toBe(count)
      );
      dispatch(fake.target, { type: "cf_agent_stream_resume_none" });
      await sleep(20);
    };
    await idleResume(1);
    void chat.sendMessage({ text: "go" });
    await vi.waitFor(() =>
      expect(countType(fake.sentMessages, "cf_agent_use_chat_request")).toBe(1)
    );
    const requestId = fake.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; id?: string })
      .find((m) => m.type === "cf_agent_use_chat_request")?.id as string;
    dispatch(fake.target, {
      body: "the model failed",
      done: true,
      error: true,
      id: requestId,
      type: CHAT_RESPONSE
    });
    await vi.waitFor(() => expect(read("status")).toBe("error"));
    return { fake, read, idleResume, chat: () => chat };
  }

  it("goes with the chat when the app clears it: the empty chat is ready, and stays ready after a reconnect finds nothing", async () => {
    const h = await failedThenIdle("kept-cleared-here");
    h.chat().clearHistory();
    await vi.waitFor(() => expect(h.read("count")).toBe("0"));
    expect(h.read("status")).toBe("ready");
    expect(h.read("error")).toBe("");
    // The tab reconnects; the server has nothing to resume.
    h.fake.target.dispatchEvent(new Event("close"));
    h.fake.target.dispatchEvent(new Event("open"));
    await h.idleResume(2);
    await sleep(40);
    expect(h.read("status")).toBe("ready");
    expect(h.read("error")).toBe("");
  });

  it("goes with the chat when another tab clears it", async () => {
    const h = await failedThenIdle("kept-cleared-elsewhere");
    dispatch(h.fake.target, { type: "cf_agent_chat_clear" });
    await vi.waitFor(() => expect(h.read("count")).toBe("0"));
    expect(h.read("status")).toBe("ready");
    h.fake.target.dispatchEvent(new Event("close"));
    h.fake.target.dispatchEvent(new Event("open"));
    await h.idleResume(2);
    await sleep(40);
    expect(h.read("status")).toBe("ready");
    expect(h.read("error")).toBe("");
  });

  it("is gone from the screen when the app dismisses it after a reconnect found nothing", async () => {
    const h = await failedThenIdle("kept-dismissed");
    h.fake.target.dispatchEvent(new Event("close"));
    h.fake.target.dispatchEvent(new Event("open"));
    await h.idleResume(2);
    await sleep(40);
    // Still the failed reply's error: nothing was sent or cleared.
    expect(h.read("status")).toBe("error");
    h.chat().clearError();
    await vi.waitFor(() => expect(h.read("status")).toBe("ready"));
    expect(h.read("error")).toBe("");
  });
});
