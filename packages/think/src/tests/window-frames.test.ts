/**
 * With `hydrationByteBudget` set, what a tab is sent is the agent's window
 * of the chat (the newest messages that fit), not the whole chat: at
 * connect, and with a turn's own message lists.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { ThinkWindowedHydrationAgent } from "./agents/think-session";

type Frame = Record<string, unknown>;

async function tab(room: string, sub?: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-windowed-hydration-agent/${room}${
      sub ? `/sub/think-windowed-hydration-agent/${sub}` : ""
    }`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  const frames: Frame[] = [];
  let wake: (() => void) | undefined;
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Frame);
    wake?.();
  });
  ws.accept();
  let read = 0;
  return {
    ws,
    frames,
    send: (frame: object) => ws.send(JSON.stringify(frame)),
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

/** The message lists a tab was sent: each one's ids. */
const lists = (frames: Frame[]) =>
  frames
    .filter((frame) => frame.type === "cf_agent_chat_messages")
    .map((frame) =>
      (frame.messages as Array<{ id: string }>).map((message) => message.id)
    );

describe("a windowed agent's tabs are sent its window, not the whole chat", () => {
  it("sends a connecting tab the agent's view as it stands, with what this lifetime appended", async () => {
    const room = `seeded-window-warm-${crypto.randomUUID()}`;
    const agent = await getAgentByName(env.ThinkWindowedHydrationAgent, room);
    const window = await agent.getCachedMessageIdsForTest();
    expect(window.length).toBeLessThan(10);
    // Appended through the session, with no turn: the view holds them
    // with its window until its next re-window. A connect is not one.
    const appended = await agent.appendThroughSessionForTest(3);
    const view = await agent.getCachedMessageIdsForTest();
    expect(view).toEqual([...window, ...appended]);

    const client = await tab(room);
    const first = await client.next(
      (frame) => frame.type === "cf_agent_chat_messages"
    );
    client.ws.close();
    expect(
      (first.messages as Array<{ id: string }>).map((message) => message.id)
    ).toEqual(view);
  });

  it("holds the same view as Think after twenty turns in one lifetime", async () => {
    const room = `window-warm-turns-${crypto.randomUUID()}`;
    const agent = await getAgentByName(env.ThinkWindowedHydrationAgent, room);
    await agent.setHydrationByteBudgetForTest(2000);
    const client = await tab(room);
    const views: number[] = [];
    for (let turn = 0; turn < 20; turn++) {
      client.send({
        type: "cf_agent_use_chat_request",
        id: `req-${turn}`,
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: `u-${turn}`,
                role: "user",
                parts: [{ type: "text", text: `question ${turn}` }]
              }
            ]
          })
        }
      });
      await client.next(
        (frame) =>
          frame.type === "cf_agent_use_chat_response" &&
          frame.id === `req-${turn}` &&
          frame.done === true
      );
      views.push((await agent.getCachedMessageIdsForTest()).length);
    }
    client.ws.close();
    // The view re-windows after a turn's question is stored, so after the
    // turn it is that window with the reply: what think@0.24.0 holds,
    // turn by turn (on a deployment: ten messages, where re-windowing at
    // the turn's end held nine).
    expect(views).toEqual([
      2, 4, 6, 8, 10, 12, 14, 16, 16, 16, 16, 15, 15, 15, 15, 15, 15, 15, 15, 15
    ]);
    // And the model is asked with that window: the view before the reply.
    expect(await agent.requestSizesForTest()).toEqual(
      views.map((held) => held - 1)
    );
  });

  it.each(["at the root", "in a sub-agent"] as const)(
    "sends the window at connect and with a turn's lists, %s",
    async (where) => {
      // Ten stored messages of ~30 KB under a 64 KB budget: two fit.
      const room = `seeded-window-frames-${crypto.randomUUID()}`;
      const sub = where === "in a sub-agent" ? "seeded-kid" : undefined;
      const root = await getAgentByName(env.ThinkWindowedHydrationAgent, room);
      const agent = sub
        ? ((await getSubAgentByName(
            root as never,
            ThinkWindowedHydrationAgent,
            sub
          )) as unknown as typeof root)
        : root;
      const window = await agent.getCachedMessageIdsForTest();
      expect(window.length).toBeGreaterThan(0);
      expect(window.length).toBeLessThan(10);

      const client = await tab(room, sub);
      const first = await client.next(
        (frame) => frame.type === "cf_agent_chat_messages"
      );
      // At connect: the window, as the agent holds it.
      expect(
        (first.messages as Array<{ id: string }>).map((message) => message.id)
      ).toEqual(window);

      // A turn: every list the tab is sent with it stays inside the budget's
      // window (the window's messages, the question and the reply).
      client.send({
        type: "cf_agent_use_chat_request",
        id: "req-window",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-window",
                role: "user",
                parts: [{ type: "text", text: "next" }]
              }
            ]
          })
        }
      });
      await client.next(
        (frame) =>
          frame.type === "cf_agent_use_chat_response" && frame.done === true
      );
      client.ws.close();

      // A tab that comes back and asks after that request, which ended
      // while it was away: the list it is sent with the recorded end is the
      // window too, never the whole chat.
      // Messages appended with no turn: the view holds them with its
      // window until its next re-window, so it is larger than a fresh one.
      await agent.appendThroughSessionForTest(3);
      const back = await tab(room, sub);
      back.send({
        type: "cf_agent_stream_resume_request",
        requestIds: ["req-window"]
      });
      const offer = await back.next(
        (frame) =>
          frame.type === "cf_agent_stream_resuming" ||
          frame.type === "cf_agent_stream_resume_none"
      );
      expect(offer.type).toBe("cf_agent_stream_resuming");
      back.send({ type: "cf_agent_stream_resume_ack", id: offer.id });
      await back.next(
        (frame) =>
          frame.type === "cf_agent_use_chat_response" &&
          frame.id === "req-window" &&
          frame.done === true
      );
      back.ws.close();
      // Two lists: the connect's, and the stored messages sent with the
      // recorded end.
      expect(lists(back.frames)).toHaveLength(2);
      // The replay's list is the agent's view as it stands: what the tab
      // was sent at connect, not a shorter window read again.
      expect(lists(back.frames)[1]).toEqual(lists(back.frames)[0]);
      expect(lists(back.frames)[1]).toEqual(
        await agent.getCachedMessageIdsForTest()
      );
      for (const ids of lists(back.frames)) {
        expect(ids).not.toContain("seed-0");
        expect(ids.length).toBeLessThanOrEqual(window.length + 5);
      }

      const sent = lists(client.frames);
      // The tab that asked is sent one list with its turn, as on Think: the
      // connect's, then the turn's end.
      expect(sent).toHaveLength(2);
      for (const ids of sent) {
        // Never the whole chat: the oldest seeds are in no list.
        expect(ids).not.toContain("seed-0");
        expect(ids.length).toBeLessThanOrEqual(window.length + 2);
      }
    }
  );
});
