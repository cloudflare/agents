import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ThinkTestAgent } from "./agents";
import { Think } from "../think";

/** Whether this run is the class Think (not the harness-backed one). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

/**
 * #1575 parity for Think: a client reconnecting after an in-band stream error
 * must observe the same terminal outcome a live client did — the partial
 * content the model produced before the error, replayed first, then a terminal
 * `done: true, error: true` frame. This mirrors the ai-chat coverage; Think's
 * `_replayTerminalOnAck` is the same fix in a separate package, so it needs its
 * own guard.
 */

type Frame = Record<string, unknown>;

type ThinkReplayStub = {
  replayTerminalOnAckCaptureForTest(
    errorText: string
  ): Promise<{ returned: boolean; frames: Frame[] }>;
};

async function freshAgent(name: string): Promise<ThinkReplayStub> {
  return getAgentByName(
    env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
    name
  ) as unknown as Promise<ThinkReplayStub>;
}

describe("Think errored stream replay (#1575)", () => {
  it("replays pre-error partial content before the terminal error on resume-ACK", async () => {
    const agent = await freshAgent(`inband-replay-${crypto.randomUUID()}`);

    const { returned, frames } =
      await agent.replayTerminalOnAckCaptureForTest("boom");

    // The terminal was pending and handled.
    expect(returned).toBe(true);

    // The partial content is replayed (replay frames carry the buffered
    // chunk bodies) before any terminal frame.
    const replayBodies = frames
      .filter((f) => f.replay === true && typeof f.body === "string")
      .map((f) => f.body as string)
      .join("");
    expect(replayBodies).toContain("partial response");

    // The last frame is the terminal error with the recorded error text.
    const terminal = frames[frames.length - 1];
    expect(terminal?.done).toBe(true);
    expect(terminal?.error).toBe(true);
    expect(terminal?.body).toBe("boom");

    // No terminal frame appears before the replayed content.
    const terminalIndex = frames.findIndex(
      (f) => f.done === true && f.error === true
    );
    const firstReplayIndex = frames.findIndex((f) => f.replay === true);
    expect(firstReplayIndex).toBeGreaterThanOrEqual(0);
    expect(firstReplayIndex).toBeLessThan(terminalIndex);
  });
});

describe("Think errored stream replay (#1575), through a real turn", () => {
  const CHAT_RESPONSE = "cf_agent_use_chat_response";
  type Tab = {
    frames: Frame[];
    send(frame: Frame): void;
    next(match: (frame: Frame) => boolean): Promise<Frame>;
    close(): void;
  };

  async function tab(path: string): Promise<Tab> {
    const res = await exports.default.fetch(`http://example.com${path}`, {
      headers: { Upgrade: "websocket" }
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const frames: Frame[] = [];
    const waiters = new Set<() => void>();
    ws.addEventListener("message", (event: MessageEvent) => {
      frames.push(JSON.parse(event.data as string) as Frame);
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
                `No such frame; received ${JSON.stringify(frames.map((f) => [f.type, f.id, f.done, f.error]))}`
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
      close: () => ws.close(1000)
    };
  }

  it("replays what the reply streamed before its error, then the error, to a tab that resumes while it is held", async () => {
    const room = crypto.randomUUID();
    const agent = (await getAgentByName(
      env.ThinkProgrammaticTestAgent,
      room
    )) as unknown as {
      setInBandStreamErrorResponse(
        errorText: string,
        textChunks?: string[]
      ): Promise<void>;
      holdChunksAfterForTest(after: number): Promise<void>;
      isChunkStreamHeldForTest(): Promise<boolean>;
      releaseChunksForTest(): Promise<void>;
    };
    const path = `/agents/think-programmatic-test-agent/${room}`;
    await agent.setInBandStreamErrorResponse("boom", ["partial response"]);
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());
    const asker = await tab(path);
    asker.send({
      type: "cf_agent_use_chat_request",
      id: "req-boom",
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: "user-boom",
              role: "user",
              parts: [{ type: "text", text: "hello" }]
            }
          ]
        })
      }
    });
    await vi.waitUntil(() => agent.isChunkStreamHeldForTest(), {
      timeout: 8000
    });

    const back = await tab(path);
    back.send({ type: "cf_agent_stream_resume_request" });
    await back.next(
      (frame) =>
        frame.type === "cf_agent_stream_resuming" && frame.id === "req-boom"
    );
    back.send({ type: "cf_agent_stream_resume_ack", id: "req-boom" });
    await back.next(
      (frame) =>
        frame.type === CHAT_RESPONSE &&
        frame.replay === true &&
        typeof frame.body === "string" &&
        frame.body.includes("partial response")
    );
    await agent.releaseChunksForTest();
    const terminal = await back.next(
      (frame) =>
        frame.type === CHAT_RESPONSE &&
        frame.id === "req-boom" &&
        frame.error === true
    );
    expect(terminal.body).toBe("boom");
    const frames = back.frames.filter(
      (frame) => frame.type === CHAT_RESPONSE && frame.id === "req-boom"
    );
    const firstReplay = frames.findIndex((frame) => frame.replay === true);
    expect(firstReplay).toBeGreaterThanOrEqual(0);
    expect(firstReplay).toBeLessThan(frames.indexOf(terminal));
    await back.next(
      (frame) =>
        frame.type === CHAT_RESPONSE &&
        frame.id === "req-boom" &&
        frame.done === true
    );
    back.close();
    asker.close();
  });

  /**
   * The reply ends in its in-band error, the asking tab leaves, and a tab
   * comes back: it asks to resume, is offered the request and takes it up.
   */
  async function backAfterTheError(options?: { asksAgain?: boolean }) {
    const room = crypto.randomUUID();
    const agent = (await getAgentByName(
      env.ThinkProgrammaticTestAgent,
      room
    )) as unknown as {
      setInBandStreamErrorResponse(
        errorText: string,
        textChunks?: string[]
      ): Promise<void>;
    };
    const path = `/agents/think-programmatic-test-agent/${room}`;
    await agent.setInBandStreamErrorResponse("boom", ["partial response"]);
    const asker = await tab(path);
    asker.send({
      type: "cf_agent_use_chat_request",
      id: "req-boom",
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: "user-boom",
              role: "user",
              parts: [{ type: "text", text: "hello" }]
            }
          ]
        })
      }
    });
    await asker.next(
      (frame) =>
        frame.type === CHAT_RESPONSE &&
        frame.id === "req-boom" &&
        frame.error === true
    );
    asker.close();

    const back = await tab(path);
    back.send({ type: "cf_agent_stream_resume_request" });
    const offer = await back.next(
      (frame) =>
        frame.type === "cf_agent_stream_resuming" && frame.id === "req-boom"
    );
    back.send({ type: "cf_agent_stream_resume_ack", id: "req-boom" });
    const terminal = await back.next(
      (frame) =>
        frame.type === CHAT_RESPONSE &&
        frame.id === "req-boom" &&
        frame.error === true
    );
    // Asked for: the tab asks to resume once more.
    let again: { offer: Frame } | undefined;
    if (options?.asksAgain) {
      back.send({ type: "cf_agent_stream_resume_request" });
      const secondOffer = await back.next(
        (frame) =>
          back.frames.indexOf(frame) > back.frames.indexOf(terminal) &&
          (frame.type === "cf_agent_stream_resuming" ||
            frame.type === "cf_agent_stream_resume_none")
      );
      again = { offer: secondOffer };
    }
    // The tab stays on its socket until the agent has ended one more
    // request of its own, so a second error end for the first request, sent
    // after the first, would have reached it by then.
    back.send({
      type: "cf_agent_use_chat_request",
      id: "req-after",
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: "user-after",
              role: "user",
              parts: [{ type: "text", text: "and again" }]
            }
          ]
        })
      }
    });
    await back.next(
      (frame) =>
        frame.type === CHAT_RESPONSE &&
        frame.id === "req-after" &&
        (frame.done === true || frame.error === true)
    );
    back.close();
    return { frames: back.frames, offer, terminal, again };
  }

  /** Whether a frame shows the reply's partial: in a list, or as a chunk. */
  const showsThePartial = (frame: Frame) =>
    (frame.type === "cf_agent_chat_messages" ||
      (frame.type === CHAT_RESPONSE && frame.replay === true)) &&
    JSON.stringify(frame).includes("partial response");

  // What both Thinks promise a tab that comes back after the error (#1575):
  // it is shown what the reply had streamed, and then told the error.
  it("shows a tab that comes back after the error ended the reply what it had streamed, then tells it the error", async () => {
    const { frames, offer, terminal } = await backAfterTheError();

    expect(terminal.done).toBe(true);
    expect(terminal.body).toBe("boom");
    // Between the offer it took up and the error: the partial, in a list
    // or as replayed chunks (the list sent at connect does not count).
    const between = frames.slice(
      frames.indexOf(offer) + 1,
      frames.indexOf(terminal)
    );
    expect(between.some(showsThePartial)).toBe(true);
    // The error is told once.
    expect(
      frames.filter(
        (frame) =>
          frame.type === CHAT_RESPONSE &&
          frame.id === "req-boom" &&
          frame.error === true
      )
    ).toHaveLength(1);
    // And it is the last the tab hears of that request: nothing of it is
    // replayed after its end.
    expect(
      frames
        .slice(frames.indexOf(terminal) + 1)
        .filter((frame) => frame.id === "req-boom")
    ).toEqual([]);
  });

  // A tab may ask again, as a client does when its first resume did not
  // finish on its side. Every ask is answered: here with the same offer.
  it("answers a tab that asks to resume again after the error end was replayed to it", async () => {
    const { again } = await backAfterTheError({ asksAgain: true });

    expect(again?.offer).toMatchObject({
      type: "cf_agent_stream_resuming",
      id: "req-boom"
    });
  });

  // The frames it comes in (the lead, 1 Dec 19:25, #1575 = (a)): once the
  // tab takes up the offer it is sent the stored messages, which hold the
  // partial, and then the error end; the reply's chunks are not replayed.
  // The class replays the chunks instead, until the flip.
  it.skipIf(classThink)(
    "sends a tab that comes back after the error the stored messages holding the partial, then the error end",
    async () => {
      const { frames, offer, terminal } = await backAfterTheError();

      // Up to the error end; what the tab's second ask is answered with
      // comes after it.
      const afterOffer = frames.slice(
        frames.indexOf(offer) + 1,
        frames.indexOf(terminal) + 1
      );
      expect(afterOffer.map((frame) => frame.type)).toEqual([
        "cf_agent_chat_messages",
        CHAT_RESPONSE
      ]);
      expect(JSON.stringify(afterOffer[0])).toContain("partial response");
      expect(afterOffer[1]).toBe(terminal);
      // No chunk of the reply is replayed after its error end either: the
      // error end is the one response frame the tab gets for the request.
      expect(
        frames.filter(
          (frame) => frame.type === CHAT_RESPONSE && frame.id === "req-boom"
        )
      ).toEqual([terminal]);
      expect(terminal).toMatchObject({
        id: "req-boom",
        done: true,
        error: true,
        body: "boom"
      });
    }
  );
});
