/**
 * A second reader on the same socket (a new resume probe) is offered a
 * request that ended, acknowledges it, and is sent its end, as the first
 * reader was. Think 0.24.0 does this; without it the second reader waits
 * for good.
 */
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";

type Frame = Record<string, unknown>;

const RESPONSE = "cf_agent_use_chat_response";

async function tab(room: string, agent = "think-test-agent") {
  const res = await exports.default.fetch(
    `http://example.com/agents/${agent}/${room}`,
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
        await agent.failEveryModelCallForTest();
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
      // The turn really ended the way the case says, on either host.
      expect(Boolean(live.error)).toBe(ending === "an error end");
      first.ws.close();

      const back = await tab(room);
      const once = await read(back, id, "p1");
      const again = await read(back, id, "p2");
      expect(Boolean(once.error)).toBe(Boolean(live.error));
      expect(Boolean(again.error)).toBe(Boolean(live.error));
      back.ws.close();
    }, 20_000);
  }

  it("is sent the end of a failed turn a release kept, after an upgrade", async () => {
    const room = `second-reader-upgrade-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkProgrammaticTestAgent.get(
        env.ThinkProgrammaticTestAgent.idFromName(room)
      );
    // think@0.24.0 kept the last failed turn's end under this key.
    await (
      await getAgentByName(env.ThinkProgrammaticTestAgent, room)
    ).isTasksIdleForTest();
    await runInDurableObject(stub(), async (_instance, state) => {
      await state.storage.put("cf:chat:last-terminal", {
        requestId: "req-before-upgrade",
        body: "it failed before the upgrade"
      });
    });
    await runInDurableObject(stub(), (_instance, state) => {
      try {
        state.abort("upgrade");
      } catch {
        // The abort ends this isolate; the next request starts a new one.
      }
    }).catch(() => undefined);

    const back = await tab(room, "think-programmatic-test-agent");
    const kept = {
      id: "req-before-upgrade",
      body: "it failed before the upgrade",
      error: true
    };
    expect(await read(back, "req-before-upgrade", "p1")).toMatchObject(kept);
    // The second reader's end repeats one the tab was sent: it says so,
    // and a client reports it as a replay, not as a turn ending now.
    expect(await read(back, "req-before-upgrade", "p2")).toMatchObject({
      ...kept,
      replay: true
    });
    back.ws.close();
  }, 20_000);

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
    // Whatever it is offered it acknowledges (the listener above).
    back.send({ type: "cf_agent_stream_resume_request", requestIds: [id] });
    // Two later probes, each answered once the server has handled all the
    // tab sent before it: the first's answer comes after any offer to the
    // repeated request, so the ACK is out; the second's after that ACK.
    for (const probeId of ["after-the-offer", "after-the-ack"]) {
      back.send({
        type: "cf_agent_stream_resume_request",
        requestIds: [],
        probeId
      });
      await back.next((frame) => frame.probeId === probeId);
    }
    expect(back.ends(id)).toBe(1);
    back.ws.close();
  }, 30_000);
});
