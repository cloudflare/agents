/**
 * With `hydrationByteBudget` set, what a tab is sent is the agent's window
 * of the chat (the newest messages that fit), not the whole chat: at
 * connect, and with a turn's own message lists.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";

type Frame = Record<string, unknown>;

async function tab(room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-windowed-hydration-agent/${room}`,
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
    // turn it is that window with the reply: what the class Think holds,
    // turn by turn (and think@0.24.0 on a deployment: ten messages, where
    // re-windowing at the turn's end held nine).
    expect(views).toEqual([
      2, 4, 6, 8, 10, 12, 14, 16, 16, 16, 16, 15, 15, 15, 15, 15, 15, 15, 15, 15
    ]);
    // And the model is asked with that window: the view before the reply.
    expect(await agent.requestSizesForTest()).toEqual(
      views.map((held) => held - 1)
    );
  });

  it("sends the window at connect and with a turn's lists", async () => {
    // Ten stored messages of ~30 KB under a 64 KB budget: two fit.
    const room = `seeded-window-frames-${crypto.randomUUID()}`;
    const agent = await getAgentByName(env.ThinkWindowedHydrationAgent, room);
    const window = await agent.getCachedMessageIdsForTest();
    expect(window.length).toBeGreaterThan(0);
    expect(window.length).toBeLessThan(10);

    const client = await tab(room);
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

    const sent = lists(client.frames);
    // The tab that asked is sent one list with its turn, as on Think: the
    // connect's, then the turn's end.
    expect(sent).toHaveLength(2);
    for (const ids of sent) {
      // Never the whole chat: the oldest seeds are in no list.
      expect(ids).not.toContain("seed-0");
      expect(ids.length).toBeLessThanOrEqual(window.length + 2);
    }
  });
});
