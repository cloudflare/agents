/**
 * A tab that reconnects, through the chat protocol only: while a turn
 * streams, after it ended, and waiting on two requests that ended. Every
 * frame names the request by the id the tab sent. At the root and in a
 * sub-agent.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { ThinkProgrammaticTestAgent } from "./agents/think-session";
import type { UIMessage } from "ai";

const CHAT_REQUEST = "cf_agent_use_chat_request";
const CHAT_RESPONSE = "cf_agent_use_chat_response";
const RESUME_REQUEST = "cf_agent_stream_resume_request";
const RESUMING = "cf_agent_stream_resuming";
const RESUME_ACK = "cf_agent_stream_resume_ack";

type Frame = Record<string, unknown>;

type Fixture = {
  setDelayedChunkResponse(chunks: string[], delayMs: number): Promise<void>;
  holdChunksAfterForTest(after: number): Promise<void>;
  isChunkStreamHeldForTest(): Promise<boolean>;
  releaseChunksForTest(): Promise<void>;
  isTasksIdleForTest(): Promise<boolean>;
  getMessages(): Promise<UIMessage[]>;
  testSaveMessages(
    messages: UIMessage[]
  ): Promise<{ requestId: string; status: string }>;
};

/** A tab: its socket, and every frame it has received, in order. */
type Tab = {
  frames: Frame[];
  send(frame: Frame): void;
  /** The first frame `match` accepts, received before or after the call. */
  next(match: (frame: Frame) => boolean): Promise<Frame>;
  close(): Promise<void>;
};

async function connect(path: string): Promise<Tab> {
  const res = await exports.default.fetch(`http://example.com${path}`, {
    headers: { Upgrade: "websocket" }
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const frames: Frame[] = [];
  const waiters = new Set<() => void>();
  ws.addEventListener("message", (event: MessageEvent) => {
    try {
      frames.push(JSON.parse(event.data as string) as Frame);
    } catch {
      return;
    }
    for (const wake of waiters) wake();
  });
  return {
    frames,
    send: (frame) => ws.send(JSON.stringify(frame)),
    next: (match) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `No such frame; received ${JSON.stringify(frames.map((f) => [f.type, f.id, f.done]))}`
            )
          );
        }, 8000);
        const check = () => {
          const found = frames.find(match);
          if (!found) return;
          clearTimeout(timer);
          waiters.delete(check);
          resolve(found);
        };
        waiters.add(check);
        check();
      }),
    close: () =>
      new Promise((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close(1000);
      })
  };
}

function ask(tab: Tab, requestId: string, text: string): void {
  tab.send({
    type: CHAT_REQUEST,
    id: requestId,
    init: {
      method: "POST",
      body: JSON.stringify({
        messages: [
          {
            id: `user-${requestId}`,
            role: "user",
            parts: [{ type: "text", text }]
          }
        ]
      })
    }
  });
}

const ended = (requestId: string) => (frame: Frame) =>
  frame.type === CHAT_RESPONSE && frame.id === requestId && frame.done === true;

/**
 * The text the tab was sent for `requestId`, from its stream frames: all of
 * them, or those after `since`.
 */
function textOf(tab: Tab, requestId: string, since?: Frame): string {
  let text = "";
  const from = since ? tab.frames.indexOf(since) + 1 : 0;
  for (const frame of tab.frames.slice(from)) {
    if (frame.type !== CHAT_RESPONSE || frame.id !== requestId) continue;
    if (typeof frame.body !== "string" || frame.body === "") continue;
    const chunk = JSON.parse(frame.body) as { type?: string; delta?: string };
    if (chunk.type === "text-delta") text += chunk.delta ?? "";
  }
  return text;
}

/** The texts of the stored assistant messages, in order. */
async function replies(agent: Fixture): Promise<string[]> {
  return (await agent.getMessages())
    .filter((message) => message.role === "assistant")
    .map((message) =>
      message.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
    );
}

const places = [
  {
    where: "at the root",
    losesLiveChunks: false,
    async open() {
      const room = crypto.randomUUID();
      const agent = (await getAgentByName(
        env.ThinkProgrammaticTestAgent,
        room
      )) as unknown as Fixture;
      return {
        agent,
        path: `/agents/think-programmatic-test-agent/${room}`
      };
    }
  },
  {
    where: "in a sub-agent",
    losesLiveChunks: false,
    async open() {
      const parentRoom = crypto.randomUUID();
      const childRoom = crypto.randomUUID();
      const parent = await getAgentByName(
        env.ThinkProgrammaticTestAgent,
        parentRoom
      );
      const agent = (await getSubAgentByName(
        parent,
        ThinkProgrammaticTestAgent,
        childRoom
      )) as unknown as Fixture;
      return {
        agent,
        path: `/agents/think-programmatic-test-agent/${parentRoom}/sub/think-programmatic-test-agent/${childRoom}`
      };
    }
  }
];

describe.each(places)("Think — a tab that reconnects, $where", (place) => {
  const { open } = place;
  // On the class Think in a sub-agent the pool sometimes loses the live
  // chunks and sometimes doesn't, so neither `it` nor `it.fails` holds
  // there; a deployment checks that case (verify's O8). It runs on the
  // harness-backed Think in both places.
  const midTurn = place.losesLiveChunks ? it.skip : it;
  midTurn(
    "is offered the turn that streams under the id its tab sent, replays what it missed and gets the rest",
    async () => {
      const { agent, path } = await open();
      await agent.setDelayedChunkResponse(["one ", "two ", "three"], 0);
      await agent.holdChunksAfterForTest(1);
      onTestFinished(() => agent.releaseChunksForTest());
      const first = await connect(path);
      ask(first, "req-mid", "hello");
      await vi.waitUntil(() => agent.isChunkStreamHeldForTest(), {
        timeout: 8000
      });

      const second = await connect(path);
      second.send({ type: RESUME_REQUEST });
      const offer = await second.next((frame) => frame.type === RESUMING);
      expect(offer.id).toBe("req-mid");
      second.send({ type: RESUME_ACK, id: "req-mid" });
      // What streamed before it connected is replayed to it. The frame is
      // the replay's own: a tab may also have been sent that chunk live,
      // before its offer, when it connected as the chunk went out.
      await second.next(
        (frame) =>
          frame.type === CHAT_RESPONSE &&
          frame.id === "req-mid" &&
          frame.replay === true &&
          typeof frame.body === "string" &&
          frame.body.includes("one ")
      );
      // The replay is over and the tab is on the live stream again, before
      // the turn goes on. Let go earlier, the turn can end while the ack is
      // still on its way: the tab is then sent the stored messages and the
      // end, which is another path.
      await second.next(
        (frame) =>
          frame.type === CHAT_RESPONSE &&
          frame.id === "req-mid" &&
          frame.replayComplete === true
      );
      await agent.releaseChunksForTest();
      const end = await second.next(ended("req-mid"));
      expect(end.error).toBeUndefined();
      // From its offer on: the replay, then the rest as it streams.
      expect(textOf(second, "req-mid", offer)).toBe("one two three");
      // No frame names the turn by another id.
      expect(
        second.frames
          .filter((frame) => frame.type === CHAT_RESPONSE)
          .map((frame) => frame.id)
          .filter((id) => id !== "req-mid")
      ).toEqual([]);
      // The tab is told the end once: none has followed by the time the
      // agent has ended one more request of the tab's own, named by its id.
      ask(second, "req-after-mid", "and again");
      // Its turn ran: an end with an error can be sent without one.
      expect((await second.next(ended("req-after-mid"))).error).toBeUndefined();
      expect(second.frames.filter(ended("req-mid"))).toHaveLength(1);
      await first.next(ended("req-mid"));
      await first.close();
      await second.close();
    }
  );

  // The other path of the same handshake: the turn ends between the offer
  // and the tab's acknowledgement. No replay will come, so the tab is sent
  // the stored messages, which hold the whole reply, and then the end.
  it("is sent the stored reply and the end when the turn ends before it takes the offer up", async () => {
    const { agent, path } = await open();
    await agent.setDelayedChunkResponse(["one ", "two ", "three"], 0);
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());
    const first = await connect(path);
    ask(first, "req-late", "hello");
    await vi.waitUntil(() => agent.isChunkStreamHeldForTest(), {
      timeout: 8000
    });

    const second = await connect(path);
    second.send({ type: RESUME_REQUEST });
    const offer = await second.next((frame) => frame.type === RESUMING);
    expect(offer.id).toBe("req-late");
    // Not acknowledged yet: the turn goes on and ends.
    await agent.releaseChunksForTest();
    const end = await second.next(ended("req-late"));
    expect(end.error).toBeUndefined();

    // Between the offer and the end: the list with the reply as stored.
    const between = second.frames.slice(
      second.frames.indexOf(offer) + 1,
      second.frames.indexOf(end)
    );
    const lists = between.filter(
      (frame) => frame.type === "cf_agent_chat_messages"
    );
    expect(JSON.stringify(lists.at(-1))).toContain("one two three");
    // An offered tab is held back from the live stream until it takes the
    // offer up: none of the reply's chunks reached it after the offer.
    expect(
      between.filter(
        (frame) => frame.type === CHAT_RESPONSE && frame.id === "req-late"
      )
    ).toEqual([]);
    // And its late acknowledgement replays nothing: the request has ended
    // for this tab. One more request of its own, named by its id, has ended
    // by the time this is read, so the acknowledgement was handled.
    const told = second.frames.length;
    second.send({ type: RESUME_ACK, id: "req-late" });
    ask(second, "req-after-late", "and again");
    // Its turn ran: an end with an error can be sent without one.
    expect((await second.next(ended("req-after-late"))).error).toBeUndefined();
    expect(
      second.frames
        .slice(told)
        .filter(
          (frame) => frame.type === CHAT_RESPONSE && frame.id === "req-late"
        )
    ).toEqual([]);
    // So the tab was told the end exactly once.
    expect(second.frames.filter(ended("req-late"))).toHaveLength(1);
    await first.next(ended("req-late"));
    await first.close();
    await second.close();
  });

  it("is told the end of a request that ended while it was away", async () => {
    const { agent, path } = await open();
    await agent.setDelayedChunkResponse(["done ", "already"], 0);
    const first = await connect(path);
    ask(first, "req-ended", "hello");
    await first.next(ended("req-ended"));
    await first.close();

    const second = await connect(path);
    second.send({ type: RESUME_REQUEST, requestIds: ["req-ended"] });
    const offer = await second.next((frame) => frame.type === RESUMING);
    expect(offer.id).toBe("req-ended");
    second.send({ type: RESUME_ACK, id: "req-ended" });
    const end = await second.next(ended("req-ended"));
    expect(end.error).toBeUndefined();
    await second.close();
  });

  it("is told the end of a request whose turn ended with no tab connected", async () => {
    const { agent, path } = await open();
    await agent.setDelayedChunkResponse(["while ", "away"], 0);
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());
    const first = await connect(path);
    ask(first, "req-alone", "hello");
    await vi.waitUntil(() => agent.isChunkStreamHeldForTest(), {
      timeout: 8000
    });
    await first.close();
    await agent.releaseChunksForTest();
    await vi.waitUntil(() => agent.isTasksIdleForTest(), { timeout: 8000 });

    const second = await connect(path);
    second.send({ type: RESUME_REQUEST, requestIds: ["req-alone"] });
    const offer = await second.next((frame) => frame.type === RESUMING);
    expect(offer.id).toBe("req-alone");
    second.send({ type: RESUME_ACK, id: "req-alone" });
    const end = await second.next(ended("req-alone"));
    expect(end.error).toBeUndefined();
    await second.close();
  });

  it("answers a request that resends the stored list with nothing new", async () => {
    const { agent, path } = await open();
    await agent.setDelayedChunkResponse(["an ", "answer"], 0);
    const tab = await connect(path);
    ask(tab, "req-first", "hello");
    await tab.next(ended("req-first"));
    // The same question, under the id it is stored with, and nothing else.
    tab.send({
      type: CHAT_REQUEST,
      id: "req-again",
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: "user-req-first",
              role: "user",
              parts: [{ type: "text", text: "hello" }]
            }
          ]
        })
      }
    });
    const end = await tab.next(ended("req-again"));
    expect(end).toMatchObject({ outcome: "completed" });
    expect(textOf(tab, "req-again")).toBe("an answer");
    // The new reply follows the one the transcript held.
    expect(await replies(agent)).toEqual(["an answer", "an answer"]);
    await tab.close();
  });

  it("sees a turn the agent started itself under the request id its result names", async () => {
    const { agent, path } = await open();
    await agent.setDelayedChunkResponse(["from ", "the agent"], 0);
    const tab = await connect(path);
    const result = await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "a question the agent asks itself" }]
      }
    ]);
    expect(result.status).toBe("completed");
    await tab.next(ended(result.requestId));
    // Every frame of the reply names that request, and no other id.
    expect([
      ...new Set(
        tab.frames
          .filter((frame) => frame.type === CHAT_RESPONSE)
          .map((frame) => frame.id)
      )
    ]).toEqual([result.requestId]);
    expect(textOf(tab, result.requestId)).toBe("from the agent");
    await tab.close();
  });
  it.each([
    ["a stored question", 1],
    ["the whole stored list", 2]
  ] as const)(
    "answers again a request that resends %s exactly as it is stored",
    async (_what, count) => {
      const { agent, path } = await open();
      await agent.setDelayedChunkResponse(["an ", "answer"], 0);
      const tab = await connect(path);
      ask(tab, "req-first", "hello");
      await tab.next(ended("req-first"));
      // As the transcript holds them, byte for byte: nothing in the request
      // differs from what is stored.
      const stored = (await agent.getMessages()).slice(0, count);
      tab.send({
        type: CHAT_REQUEST,
        id: "req-same",
        init: { method: "POST", body: JSON.stringify({ messages: stored }) }
      });
      const end = await tab.next(ended("req-same"));
      expect(end).toMatchObject({ outcome: "completed" });
      expect(await replies(agent)).toEqual(["an answer", "an answer"]);
      await tab.close();
    }
  );

  it("is told the end of each of two requests that ended while it was away", async () => {
    const { agent, path } = await open();
    await agent.setDelayedChunkResponse(["an ", "answer"], 0);
    const first = await connect(path);
    ask(first, "req-a", "first");
    await first.next(ended("req-a"));
    ask(first, "req-b", "second");
    await first.next(ended("req-b"));
    await first.close();

    const second = await connect(path);
    second.send({ type: RESUME_REQUEST, requestIds: ["req-a", "req-b"] });
    // The newest is offered as a stream; the older one is ended outright.
    const offer = await second.next((frame) => frame.type === RESUMING);
    expect(offer.id).toBe("req-b");
    second.send({ type: RESUME_ACK, id: "req-b" });
    await second.next(ended("req-a"));
    await second.next(ended("req-b"));
    await second.close();
  });
});
