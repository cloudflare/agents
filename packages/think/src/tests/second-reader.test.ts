/**
 * A second reader on the same socket (a new resume probe) is offered a
 * request that ended, acknowledges it, and is sent its end, as the first
 * reader was. Think 0.24.0 does this; without it the second reader waits
 * for good.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import { Think } from "../think";

/** The armed error ends the turn on the class; the shell retries it. */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

type Frame = Record<string, unknown>;

const RESPONSE = "cf_agent_use_chat_response";

async function tab(room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-test-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  const frames: Frame[] = [];
  let wake: (() => void) | undefined;
  const listeners: Array<(frame: Frame) => void> = [];
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Frame;
    frames.push(frame);
    for (const listen of listeners) listen(frame);
    wake?.();
  });
  ws.accept();
  let read = 0;
  return {
    ws,
    send: (frame: object) => ws.send(JSON.stringify(frame)),
    onFrame: (listen: (frame: Frame) => void) => listeners.push(listen),
    /** How many ends of `id` this tab was sent. */
    ends: (id: string) =>
      frames.filter(
        (frame) =>
          frame.type === RESPONSE && frame.id === id && frame.done === true
      ).length,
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

/** Ask to resume `id` as reader `probeId`, ACK the offer, and read the end. */
async function read(
  reader: Awaited<ReturnType<typeof tab>>,
  id: string,
  probeId: string
): Promise<Frame> {
  reader.send({
    type: "cf_agent_stream_resume_request",
    requestIds: [id],
    probeId
  });
  const offer = await reader.next(
    (frame) =>
      frame.type === "cf_agent_stream_resuming" && frame.probeId === probeId
  );
  expect(offer.id).toBe(id);
  reader.send({ type: "cf_agent_stream_resume_ack", id });
  return reader.next(
    (frame) => frame.type === RESPONSE && frame.id === id && frame.done === true
  );
}

describe("a second reader on the same socket", () => {
  for (const ending of ["a good end", "an error end"] as const) {
    it(`is sent the end of a request that ended with ${ending}`, async () => {
      const room = crypto.randomUUID();
      if (ending === "an error end") {
        const agent = await getAgentByName(env.ThinkTestAgent, room);
        await agent.armTransientErrorForTest({ classification: undefined });
      }
      const first = await tab(room);
      const id = crypto.randomUUID();
      first.send({
        type: "cf_agent_use_chat_request",
        id,
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: crypto.randomUUID(),
                role: "user",
                parts: [{ type: "text", text: "go" }]
              }
            ]
          })
        }
      });
      const live = await first.next(
        (frame) =>
          frame.type === RESPONSE && frame.id === id && frame.done === true
      );
      if (ending === "an error end" && classThink) {
        expect(live.error).toBe(true);
      }
      first.ws.close();

      const back = await tab(room);
      const once = await read(back, id, "p1");
      const again = await read(back, id, "p2");
      expect(Boolean(once.error)).toBe(Boolean(live.error));
      expect(Boolean(again.error)).toBe(Boolean(live.error));
      back.ws.close();
    }, 20_000);
  }

  it("a tab told a recovered reply's end, that asks for it again without a new reader, is not sent it twice", async () => {
    const room = crypto.randomUUID();
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      await agent()
    ).useSlowModelForTest(["one ", "two ", "three ", "four ", "five "], 150);
    const first = await tab(room);
    const id = crypto.randomUUID();
    first.send({
      type: "cf_agent_use_chat_request",
      id,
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
    });
    await first.next(
      (frame) =>
        frame.type === RESPONSE &&
        frame.id === id &&
        typeof frame.body === "string" &&
        frame.body.includes('"text-delta"')
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    first.ws.close();

    // The tab comes back, acknowledges every offer it is sent (as
    // useAgentChat does), and follows the recovered reply to its end.
    const back = await tab(room);
    back.onFrame((frame) => {
      if (frame.type === "cf_agent_stream_resuming") {
        back.send({ type: "cf_agent_stream_resume_ack", id: frame.id });
      }
    });
    back.send({ type: "cf_agent_stream_resume_request", requestIds: [id] });
    await back.next(
      (frame) =>
        frame.type === RESPONSE && frame.id === id && frame.done === true
    );
    expect(await (await agent()).stableWithinForTest(8_000)).toBe(true);

    // It asks for the request again, as the same reader (no new probe).
    back.send({ type: "cf_agent_stream_resume_request", requestIds: [id] });
    // A later request it can only be told nothing about: answered after
    // the server has handled everything sent before it.
    back.send({
      type: "cf_agent_stream_resume_request",
      requestIds: [],
      probeId: "after"
    });
    await back.next(
      (frame) =>
        frame.type === "cf_agent_stream_resume_none" &&
        frame.probeId === "after"
    );
    expect(back.ends(id)).toBe(1);
    back.ws.close();
  }, 30_000);
});
