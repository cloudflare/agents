/**
 * Regression test for #1913.
 *
 * Resuming a long turn replays every stored chunk as its own
 * `cf_agent_use_chat_response` frame. Before the replay batch landed, the
 * transport-owned resume path forwarded each frame into the UI-message stream
 * individually, so chat state — and therefore React — was updated once per
 * chunk. Past ~50 consecutive updates React's nested-update guard throws
 * "Maximum update depth exceeded", `useChat` catches it, and the client shows a
 * terminal `status: "error"` for a turn the server completed fine.
 *
 * These cases drive the real hook with the exact wire frames a resume produces
 * and assert the client stays healthy. They live in the react project because
 * that is the only layer where the failure is observable: the throw comes from
 * React's commit loop, not from the transport.
 */
import type { UIMessage } from "ai";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render as _render } from "vitest-browser-react";
import { useAgentChat, type OnToolCallCallback } from "../chat/react";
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

const countType = (sent: string[], type: string) =>
  sent.filter((m) => {
    try {
      return (JSON.parse(m) as { type?: string }).type === type;
    } catch {
      return false;
    }
  }).length;

/** The frames a server replays for a turn of `deltaCount` text deltas. */
function replayFrames(requestId: string, deltaCount: number) {
  const bodies: Record<string, unknown>[] = [
    { messageId: "asst-1", type: "start" },
    { type: "start-step" },
    { id: "t1", type: "text-start" },
    ...Array.from({ length: deltaCount }, (_, i) => ({
      delta: `d${i} `,
      id: "t1",
      type: "text-delta"
    }))
  ];
  return bodies.map((body) => ({
    body: JSON.stringify(body),
    done: false,
    id: requestId,
    replay: true,
    type: CHAT_RESPONSE
  }));
}

type Harness = {
  read: (id: string) => string | null | undefined;
  send: (text: string) => void;
  sentMessages: string[];
  target: EventTarget;
};

type MountOptions = {
  onToolCall?: OnToolCallCallback;
  /**
   * Called from the effects of a child of the component that calls the
   * hook, at the first render whose status is `submitted`. React runs a
   * child's effects before its parent's, so this runs after that render is
   * committed and before the hook's own effects for it.
   */
  onSubmittedCommitted?: (target: EventTarget) => void;
};

function OnSubmittedCommitted({
  status,
  run
}: {
  status: string;
  run: () => void;
}) {
  useEffect(() => {
    if (status === "submitted") run();
  }, [status, run]);
  return null;
}

async function mount(
  name: string,
  options: MountOptions = {}
): Promise<Harness> {
  const { agent, sentMessages, target } = createFakeAgent(name);
  let ranOnSubmitted = false;
  const runOnSubmitted = () => {
    if (ranOnSubmitted) return;
    ranOnSubmitted = true;
    options.onSubmittedCommitted?.(target);
  };
  let sendMessage: ((text: string) => void) | undefined;

  function TestComponent() {
    const chat = useAgentChat({
      agent,
      getInitialMessages: null,
      messages: [
        { id: "u1", parts: [{ text: "hi", type: "text" }], role: "user" }
      ] as UIMessage[],
      onToolCall: options.onToolCall
    });
    sendMessage = (text) => void chat.sendMessage({ text });
    const assistantText = chat.messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text)
      .join("");
    return (
      <div>
        <div data-testid="status">{chat.status}</div>
        <div data-testid="error">{String(chat.error?.message ?? "")}</div>
        <div data-testid="chars">{assistantText.length}</div>
        <OnSubmittedCommitted status={chat.status} run={runOnSubmitted} />
      </div>
    );
  }

  const { container } = await render(<TestComponent />);
  return {
    read: (id) =>
      container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null,
    send: (text) => sendMessage?.(text),
    sentMessages,
    target
  };
}

/** Text length the assistant message should have after `deltaCount` deltas. */
const expectedChars = (deltaCount: number) =>
  Array.from({ length: deltaCount }, (_, i) => `d${i} `).join("").length;

describe("#1913 — resume replay burst", () => {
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

  // 400 deltas is ~8x React's nested-update ceiling; 60 is just past it, and
  // was the smallest burst that failed before the fix.
  it.each([{ deltas: 60 }, { deltas: 400 }])(
    "applies a $deltas-delta replay burst without exceeding React's update depth",
    async ({ deltas }) => {
      const h = await mount(`replay-${deltas}`);
      await vi.waitFor(() =>
        expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
      );

      dispatch(h.target, { id: "req-1", type: RESUMING });
      await sleep(10);

      // The whole burst arrives in one task, exactly as replayChunks() sends it.
      for (const frame of replayFrames("req-1", deltas)) {
        dispatch(h.target, frame);
      }
      dispatch(h.target, {
        body: "",
        done: true,
        id: "req-1",
        type: CHAT_RESPONSE
      });
      await sleep(60);

      expect({
        chars: h.read("chars"),
        error: h.read("error"),
        status: h.read("status")
      }).toEqual({
        chars: String(expectedChars(deltas)),
        error: "",
        status: "ready"
      });
    }
  );

  it("shows a replayed burst that is not followed by a terminator", async () => {
    // A burst is coalesced only for the turn of the event loop that delivers
    // it. Nothing may wait on `replayComplete` or `done` to become visible,
    // and no content may be held across the frames that drive the hook's own
    // replay bookkeeping.
    const h = await mount("replay-no-terminator");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );

    dispatch(h.target, { id: "req-open", type: RESUMING });
    await sleep(10);

    for (const frame of replayFrames("req-open", 120)) {
      dispatch(h.target, frame);
    }
    await sleep(60);

    expect({
      chars: h.read("chars"),
      error: h.read("error")
    }).toEqual({
      chars: String(expectedChars(120)),
      error: ""
    });
  });

  it("keeps replayed content when the socket closes during the burst", async () => {
    // A second disconnect can arrive before the coalescing window closes.
    // Content already received must not be lost — it was visible before the
    // batch existed, because each chunk was enqueued on arrival and a closed
    // stream still yields whatever it has queued. The close itself is a
    // reconnect while the reply can be resumed, not an error (#2013 still
    // ends the local stream; the hook holds the error back).
    const h = await mount("replay-close");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );

    dispatch(h.target, { id: "req-close", type: RESUMING });
    await sleep(10);

    for (const frame of replayFrames("req-close", 120)) {
      dispatch(h.target, frame);
    }
    h.target.dispatchEvent(new Event("close"));
    await sleep(60);

    expect({
      chars: h.read("chars"),
      error: h.read("error")
    }).toEqual({
      chars: String(expectedChars(120)),
      error: ""
    });
  });

  it("keeps replayed content when the socket closes after the resume's status is drawn", async () => {
    // On a slow browser the close can arrive after React draws the resume's
    // `submitted` status and before the hook's effects for that render run.
    // It is still a reconnect, not an error. This puts the close exactly
    // there, so the test does not depend on the machine's speed.
    const h = await mount("replay-close-before-effects", {
      onSubmittedCommitted: (target) => {
        for (const frame of replayFrames("req-late", 120)) {
          dispatch(target, frame);
        }
        target.dispatchEvent(new Event("close"));
      }
    });
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );

    dispatch(h.target, { id: "req-late", type: RESUMING });
    // The socket is back. The tab asks again only once the cut resume has
    // ended, so by then the close has had its full effect.
    await vi.waitFor(() => expect(h.read("chars")).not.toBe("0"));
    h.target.dispatchEvent(new Event("open"));
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(2)
    );

    expect({
      chars: h.read("chars"),
      error: h.read("error"),
      status: h.read("status")
    }).toEqual({
      chars: String(expectedChars(120)),
      error: "",
      status: "submitted"
    });
  });

  it("keeps replayed content when the resumed turn ends in an error", async () => {
    const h = await mount("replay-error");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );

    dispatch(h.target, { id: "req-err", type: RESUMING });
    await sleep(10);

    for (const frame of replayFrames("req-err", 120)) {
      dispatch(h.target, frame);
    }
    // #1575: partial content is replayed, then the terminal error frame.
    dispatch(h.target, {
      body: "model exploded",
      done: true,
      error: true,
      id: "req-err",
      type: CHAT_RESPONSE
    });
    await sleep(60);

    expect({
      chars: h.read("chars"),
      error: h.read("error"),
      status: h.read("status")
    }).toEqual({
      chars: String(expectedChars(120)),
      error: "model exploded",
      status: "error"
    });
  });

  it("delivers live chunks after a replayed burst in order", async () => {
    const h = await mount("replay-then-live");
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );

    dispatch(h.target, { id: "req-live", type: RESUMING });
    await sleep(10);

    for (const frame of replayFrames("req-live", 80)) {
      dispatch(h.target, frame);
    }
    dispatch(h.target, {
      body: "",
      done: false,
      id: "req-live",
      replay: true,
      replayComplete: true,
      type: CHAT_RESPONSE
    });
    // Replayed prefix is applied at the boundary, before any live chunk is
    // sent. It renders on the chat throttle's schedule, so wait for it.
    await vi.waitFor(() =>
      expect(h.read("chars")).toBe(String(expectedChars(80)))
    );

    dispatch(h.target, {
      body: JSON.stringify({ delta: "LIVE", id: "t1", type: "text-delta" }),
      done: false,
      id: "req-live",
      type: CHAT_RESPONSE
    });
    dispatch(h.target, {
      body: "",
      done: true,
      id: "req-live",
      type: CHAT_RESPONSE
    });
    await sleep(60);

    expect({
      chars: h.read("chars"),
      error: h.read("error"),
      status: h.read("status")
    }).toEqual({
      chars: String(expectedChars(80) + "LIVE".length),
      error: "",
      status: "ready"
    });
  });
});

describe("a request this tab sends while it reconnects to a cut reply", () => {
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

  it("gets its tool calls to onToolCall before the reconnect is answered", async () => {
    // The tab holds `onToolCall` while the reply that was cut may still be
    // running on the server. Server turns run one at a time, so a request
    // the tab sends runs after it, and the new reply's tool calls are the
    // page's to run, also while the reconnect waits for its answer.
    const toolCalls: string[] = [];
    const h = await mount("send-while-reconnecting", {
      onToolCall: ({ toolCall }) => {
        toolCalls.push(toolCall.toolCallId);
      }
    });
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(1)
    );

    dispatch(h.target, { id: "req-cut", type: RESUMING });
    for (const frame of replayFrames("req-cut", 3)) {
      dispatch(h.target, frame);
    }
    await vi.waitFor(() =>
      expect(h.read("chars")).toBe(String(expectedChars(3)))
    );
    h.target.dispatchEvent(new Event("close"));
    h.target.dispatchEvent(new Event("open"));
    // The reconnect asks for the cut reply; no answer comes in this test.
    await vi.waitFor(() =>
      expect(countType(h.sentMessages, RESUME_REQUEST)).toBe(2)
    );

    h.send("where am I?");
    let requestId: string | undefined;
    await vi.waitFor(() => {
      const request = h.sentMessages
        .map((m) => JSON.parse(m) as { id?: string; type?: string })
        .find((m) => m.type === "cf_agent_use_chat_request");
      expect(request?.id).toBeDefined();
      requestId = request?.id;
    });
    const respond = (body: Record<string, unknown> | null) =>
      dispatch(h.target, {
        body: body ? JSON.stringify(body) : "",
        done: body === null,
        id: requestId,
        type: CHAT_RESPONSE
      });
    respond({ messageId: "asst-2", type: "start" });
    respond({
      input: {},
      toolCallId: "tc-client",
      toolName: "getLocation",
      type: "tool-input-available"
    });
    respond({ type: "finish" });
    respond(null);

    await vi.waitFor(() => expect(toolCalls).toEqual(["tc-client"]));
  });
});
