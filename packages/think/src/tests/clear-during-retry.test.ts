import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

type Frame = Record<string, unknown>;

async function tab(room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-actions-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  const frames: Frame[] = [];
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Frame);
  });
  ws.accept();
  return {
    ws,
    send: (frame: object) => ws.send(JSON.stringify(frame)),
    /** The ends of `id` this tab was sent. */
    ends: (id: string) =>
      frames.filter(
        (frame) =>
          frame.type === "cf_agent_use_chat_response" &&
          frame.id === id &&
          frame.done === true
      )
  };
}

/**
 * A request whose model call the app classifies as rate limited waits to be
 * tried again. Another tab clears the chat during that wait: the request is
 * over, so every tab is told so, once, and the model is not asked again.
 * (think@0.24.0 had ended the tab's stream when the wait began.)
 */
// The failing provider is one counter shared by every object in the test
// Worker. A test that turned it on and failed before turning it off would
// leave it failing for the tests after it, so every test ends with it off:
// through an object of its own, never one a test may have left mid-reset.
afterEach(async () => {
  const other = (await getAgentByName(
    env.ThinkActionsAgent,
    "provider-off"
  )) as unknown as { failWithProvider503ForTest(count: number): Promise<void> };
  await other.failWithProvider503ForTest(0);
});

describe("Think: a clear while a request waits out a rate-limit retry", () => {
  it("ends the request once on every tab, and nothing is tried again", async () => {
    const room = crypto.randomUUID();
    const agent = (await getAgentByName(
      env.ThinkActionsAgent,
      room
    )) as unknown as {
      classifyErrorsAsForTest(as: "rate_limit"): Promise<void>;
      failWithProvider503ForTest(count: number): Promise<void>;
      modelCallsForTest(): Promise<number>;
      idleForTest(): Promise<boolean>;
    };
    await agent.classifyErrorsAsForTest("rate_limit");
    // Every attempt would fail: the request only ever waits to try again.
    await agent.failWithProvider503ForTest(50);
    let scheduled = 0;
    onTestFinished(
      subscribe("chat", (event) => {
        if (event.type === "chat:recovery:scheduled" && event.name === room) {
          scheduled++;
        }
      })
    );
    const sender = await tab(room);
    const other = await tab(room);
    try {
      sender.send({
        type: "cf_agent_use_chat_request",
        id: "req-limited",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-limited",
                role: "user",
                parts: [{ type: "text", text: "just talk" }]
              }
            ]
          })
        }
      });
      // It waits to be tried again.
      await vi.waitFor(() => expect(scheduled).toBeGreaterThan(0), {
        timeout: 8000,
        interval: 20
      });
      // The model has been asked once for each attempt so far; the clear
      // must not let another attempt through.
      const calls = await agent.modelCallsForTest();
      other.send({ type: "cf_agent_chat_clear" });
      await vi.waitFor(
        () => {
          expect(sender.ends("req-limited")).toHaveLength(1);
          expect(other.ends("req-limited")).toHaveLength(1);
        },
        { timeout: 8000, interval: 20 }
      );
      // Nothing is tried after the clear: no run is left to try, and no
      // further wait was scheduled.
      const waits = scheduled;
      await vi.waitFor(
        async () => expect(await agent.idleForTest()).toBe(true),
        { timeout: 8000, interval: 20 }
      );
      expect(scheduled).toBe(waits);
      expect(await agent.modelCallsForTest()).toBe(calls);
      expect(sender.ends("req-limited")).toHaveLength(1);
      expect(other.ends("req-limited")).toHaveLength(1);
    } finally {
      sender.ws.close();
      other.ws.close();
    }
  }, 30_000);
});
