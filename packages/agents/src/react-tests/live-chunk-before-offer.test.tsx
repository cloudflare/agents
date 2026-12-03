/**
 * A tab that attaches to a sub-agent's chat while a reply streams can be
 * sent one chunk of it live before it is offered the stream: the agent's
 * broadcast reaches, through the root, a socket the agent does not know yet.
 * The offer's replay then sends the stream again from its first chunk.
 *
 * The hook must show each chunk once. It showed two assistant messages: the
 * live chunk as a fragment under an id of the tab's own, and the reply.
 * Measured on deployments through this hook (5 to 6 of 30 in a sub-agent).
 *
 * These cases drive the real hook with the frames the tab was sent.
 */
import type { UIMessage } from "ai";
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
const RESUME_ACK = "cf_agent_stream_resume_ack";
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

const countType = (sent: string[], type: string) =>
  sent.filter((m) => {
    try {
      return (JSON.parse(m) as { type?: string }).type === type;
    } catch {
      return false;
    }
  }).length;

const chunk = (
  id: string,
  body: Record<string, unknown>,
  more: Record<string, unknown> = {}
) => ({
  body: JSON.stringify(body),
  done: false,
  id,
  type: CHAT_RESPONSE,
  ...more
});

const delta = (text: string) => ({ delta: text, id: "t0", type: "text-delta" });

async function mount(name: string, resume: boolean) {
  const { agent, sentMessages, target } = createFakeAgent(name);

  function TestComponent() {
    const chat = useAgentChat({
      agent,
      getInitialMessages: null,
      resume,
      messages: [
        { id: "u1", parts: [{ text: "hi", type: "text" }], role: "user" }
      ] as UIMessage[]
    });
    // Each assistant message's text, as a screen draws them: one per bubble.
    const bubbles = chat.messages
      .filter((m) => m.role === "assistant")
      .map((m) =>
        m.parts
          .filter((p) => p.type === "text")
          .map((p) => (p as { text: string }).text)
          .join("")
      );
    return (
      <div>
        <div data-testid="status">{chat.status}</div>
        <div data-testid="bubbles">{JSON.stringify(bubbles)}</div>
        <div data-testid="count">{bubbles.length}</div>
      </div>
    );
  }

  const { container } = await render(<TestComponent />);
  return {
    read: (id: string) =>
      container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null,
    sentMessages,
    target
  };
}

describe("a chunk sent live before the stream is offered", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    cleanup();
  });

  it("is shown once: the replay's message is the only one", async () => {
    const h = await mount("live-before-offer", true);
    // The first frame the tab is sent: a chunk from the middle of the
    // reply (its fourth), live, with no `start` before it.
    dispatch(h.target, chunk("req-1", delta("w1 "), { seq: 3 }));
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );

    // Then the offer, which the hook acknowledges, and the replay from the
    // stream's first chunk, which holds that chunk too.
    dispatch(h.target, { id: "req-1", type: RESUMING });
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_ACK)).toBe(1)
    );
    for (const [seq, body] of [
      { messageId: "reply-1", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 "),
      delta("w2 ")
    ].entries()) {
      dispatch(h.target, chunk("req-1", body, { replay: true, seq }));
    }
    dispatch(h.target, {
      body: "",
      done: false,
      id: "req-1",
      replay: true,
      replayComplete: true,
      type: CHAT_RESPONSE
    });
    // Live from here, to its end.
    dispatch(h.target, chunk("req-1", delta("w3 "), { seq: 5 }));
    dispatch(h.target, {
      body: "",
      done: true,
      id: "req-1",
      type: CHAT_RESPONSE
    });

    await vi.waitFor(() => expect(h.read("status")).toBe("ready"));
    await sleep(60);
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w3 "]));
  });

  it("is shown once to a tab that takes the offer without having asked", async () => {
    // The offer reaches a tab that is not waiting on a resume of its own
    // (the server offers a stream at connect as well): it acknowledges and
    // follows the replay as an observer.
    const h = await mount("live-before-unasked-offer", true);
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    // Its own question is answered first: nothing streamed then.
    dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);

    dispatch(h.target, chunk("req-2", delta("w1 "), { seq: 3 }));
    dispatch(h.target, { id: "req-2", type: RESUMING });
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_ACK)).toBe(1)
    );
    for (const [seq, body] of [
      { messageId: "reply-2", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 "),
      delta("w2 ")
    ].entries()) {
      dispatch(h.target, chunk("req-2", body, { replay: true, seq }));
    }
    dispatch(h.target, {
      body: "",
      done: false,
      id: "req-2",
      replay: true,
      replayComplete: true,
      type: CHAT_RESPONSE
    });
    dispatch(h.target, chunk("req-2", delta("w3 "), { seq: 5 }));
    dispatch(h.target, {
      body: "",
      done: true,
      id: "req-2",
      type: CHAT_RESPONSE
    });

    await sleep(100);
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 w3 "]));
  });
  it("leaves no empty message when the live chunk held no content", async () => {
    // The chunk that slipped through can be one that adds no part, such as
    // the end of a text part: the hook then held an empty message.
    const h = await mount("live-empty-before-offer", true);
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );
    dispatch(h.target, { type: "cf_agent_stream_resume_none" });
    await sleep(20);

    dispatch(
      h.target,
      chunk("req-3", { id: "t0", type: "text-end" }, { seq: 5 })
    );
    await sleep(20);
    dispatch(h.target, { id: "req-3", type: RESUMING });
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_ACK)).toBe(1)
    );
    // No message of the tab's own is left from the moment of the offer.
    await vi.waitFor(() => expect(h.read("count")).toBe("0"));
    for (const [seq, body] of [
      { messageId: "reply-3", type: "start" },
      { type: "start-step" },
      { id: "t0", type: "text-start" },
      delta("w1 "),
      delta("w2 "),
      { id: "t0", type: "text-end" }
    ].entries()) {
      dispatch(h.target, chunk("req-3", body, { replay: true, seq }));
    }
    dispatch(h.target, {
      body: "",
      done: false,
      id: "req-3",
      replay: true,
      replayComplete: true,
      type: CHAT_RESPONSE
    });
    dispatch(h.target, {
      body: "",
      done: true,
      id: "req-3",
      type: CHAT_RESPONSE
    });

    await sleep(100);
    expect(h.read("bubbles")).toBe(JSON.stringify(["w1 w2 "]));
    expect(h.read("count")).toBe("1");
  });
});
