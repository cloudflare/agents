/**
 * A Clear from the tab while a reply streams. A chunk of that reply can
 * still be on its way when the tab clears: it belongs to the chat that is
 * gone, and is not drawn into the empty one. The fake agent stands in for
 * the socket; the hook and the AI SDK are the real ones.
 */
import type { UIMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render as _render } from "vitest-browser-react";
import { useAgentChat } from "../chat/react";
import type { useAgent } from "../react";

const render: typeof _render = async (...args) => {
  const result = await _render(...args);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return result;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

afterEach(() => cleanup());

describe("a Clear while a reply streams", () => {
  it("does not draw a chunk of the cleared reply that arrives after the clear", async () => {
    const { agent, sentMessages, target } = createFakeAgent(
      `clear-${crypto.randomUUID()}`
    );
    let api!: ReturnType<typeof useAgentChat>;
    function TestComponent() {
      api = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      return null;
    }
    await render(<TestComponent />);

    void api.sendMessage({ text: "a question" });
    let requestId = "";
    await vi.waitFor(() => {
      const request = sentMessages
        .map((m) => JSON.parse(m) as { type?: string; id?: string })
        .find((m) => m.type === "cf_agent_use_chat_request");
      expect(request?.id).toBeTruthy();
      requestId = request?.id ?? "";
    });
    const send = (chunk: Record<string, unknown>, done = false) =>
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            body: JSON.stringify(chunk),
            done,
            id: requestId,
            type: CHAT_RESPONSE
          })
        })
      );
    send({ type: "start", messageId: "reply-1" });
    send({ type: "text-start", id: "t0" });
    send({ type: "text-delta", id: "t0", delta: "one two three " });
    await vi.waitFor(() =>
      expect(api.messages.filter((m) => m.role === "assistant")).toHaveLength(1)
    );

    api.clearHistory();
    // The chunk that was on its way, and the stream's end.
    send({ type: "text-delta", id: "t0", delta: "four " });
    await sleep(20);
    send({ type: "text-delta", id: "t0", delta: "five " });
    send({ type: "text-end", id: "t0" });
    send({ type: "finish" }, true);

    await vi.waitFor(() => expect(api.status).toBe("ready"));
    await sleep(200);
    expect(api.messages).toEqual([]);
    expect(api.status).toBe("ready");
  });
});
