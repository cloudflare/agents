import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import type { UIMessage } from "ai";
import type { ThinkRecoveryTestAgent } from "./agents/think-session";

async function freshRecoveryAgent(name: string) {
  return getAgentByName(
    env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
    name
  );
}

function channelMeta(message: UIMessage | undefined): unknown {
  return (message?.metadata as { channel?: unknown } | undefined)?.channel;
}

/**
 * The same invariant through public behaviour and a real reset, so it runs
 * on Think and on the harness-backed Think alike: a turn on a channel that a
 * reset cuts off is recovered with that channel's policy.
 */
describe("recovery × channels, after a real reset", () => {
  /** Run a turn whose model waits on its connect, then reset the object. */
  async function resetBeforeStream(channel: string | undefined) {
    const room = `channel-reset-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (await agent()).hangModelAtConnectForTest();
    const turn = (await agent())
      .runChannelTurnForTest({ input: "hi", channel })
      .catch(() => undefined);
    await vi.waitFor(
      async () =>
        expect(await (await agent()).modelConnectingForTest()).toBe(true),
      { timeout: 10_000, interval: 10 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    await turn;
    // The recovered turn runs in the new isolate, whose capture starts empty.
    await vi.waitFor(
      async () =>
        expect(
          (await (await agent()).getCapturedTurnChannelsForTest()).length
        ).toBeGreaterThan(0),
      { timeout: 15_000, interval: 50 }
    );
    return agent();
  }

  it("re-applies a channel's policy to a turn a reset cut off", async () => {
    const agent = await resetBeforeStream("voice");
    expect(await agent.getCapturedTurnChannelsForTest()).toEqual(["voice"]);
    const log = await agent.getBeforeTurnLog();
    expect(log.at(-1)?.system).toContain("VOICE MODE");
    // The voice channel's tool policy removes every tool.
    expect(log.at(-1)?.toolNames).toEqual([]);
  });

  it("recovers a turn with no channel stamp on no channel", async () => {
    const agent = await resetBeforeStream(undefined);
    expect(await agent.getCapturedTurnChannelsForTest()).toEqual([""]);
    expect((await agent.getBeforeTurnLog()).at(-1)?.system).not.toContain(
      "VOICE MODE"
    );
  });

  it("re-applies the channel's policy to a continuation a reset cut off mid-reply", async () => {
    const room = `channel-reset-mid-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      await agent()
    ).useSlowModelForTest(["one ", "two ", "three ", "four ", "five "], 150);
    // A browser's turn runs on the web channel.
    const res = await exports.default.fetch(
      `http://example.com/agents/think-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    let chunks = 0;
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        body?: string;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.body?.includes("text-delta")
      ) {
        chunks++;
      }
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: crypto.randomUUID(),
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: crypto.randomUUID(),
                role: "user",
                parts: [{ type: "text", text: "cut me off" }]
              }
            ]
          })
        }
      })
    );
    // Mid-reply: after some text.
    await vi.waitFor(() => expect(chunks).toBeGreaterThanOrEqual(2), {
      timeout: 10_000,
      interval: 10
    });
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    await vi.waitFor(
      async () =>
        expect(
          (await (await agent()).getCapturedTurnChannelsForTest()).length
        ).toBeGreaterThan(0),
      { timeout: 15_000, interval: 50 }
    );
    // Recovery continued the partial reply; it did not retry the turn.
    expect(
      (await (await agent()).recoveryCallsForTest()).map(
        (call) => call.recoveryKind
      )
    ).toEqual(["continue"]);
    expect(await (await agent()).getCapturedTurnChannelsForTest()).toEqual([
      "web"
    ]);
    expect((await (await agent()).getBeforeTurnLog()).at(-1)?.system).toContain(
      "WEB MODE"
    );
  });
});
