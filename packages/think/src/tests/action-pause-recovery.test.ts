import type { UIMessage } from "ai";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";

async function freshPauseAgent(name: string) {
  return getAgentByName(env.ThinkToolsTestAgent, name);
}

type PausedOutput = {
  status?: string;
  executionId?: string;
  action?: string;
};

/**
 * The same through public steps, on both Thinks: a durable-pause call is
 * parked by a real turn, then a separate turn is cut off by a real reset,
 * before its stream (the retry arm) or mid-reply (the continue arm). The
 * next start recovers that turn; the parked call is still listed, and runs
 * once when approved.
 */
function toolsAgent(room: string) {
  return getAgentByName(env.ThinkToolsTestAgent, room);
}

describe("a parked durable pause beside a turn a reset cut off", () => {
  async function parkThenCut(stage: "connect" | "after-text") {
    const room = `ap-rec-public-${crypto.randomUUID()}`;
    const agent = () => toolsAgent(room);
    await (await agent()).keepDurablePauseActionForTest();
    expect((await (await agent()).testChat("call pauseAction")).done).toBe(
      true
    );
    const [parked] = JSON.parse(
      await (await agent()).pendingApprovalsForTest()
    ) as Array<{ executionId: string }>;
    expect(parked?.executionId).toBeTruthy();

    // A separate question, whose model call hangs until the reset.
    await (await agent()).hangNextModelCallForTest(stage);
    const res = await exports.default.fetch(
      `http://example.com/agents/think-tools-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    let textDeltas = 0;
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        body?: string;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.body?.includes('"text-delta"')
      ) {
        textDeltas++;
      }
    });
    const transcript = (await (
      await agent()
    ).getStoredMessages()) as UIMessage[];
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-cut",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              ...transcript,
              {
                id: "u-cut",
                role: "user",
                parts: [{ type: "text", text: "an unrelated question" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(
      async () => {
        expect(await (await agent()).nextCallHangingForTest()).toBe(true);
        if (stage === "after-text") expect(textDeltas).toBe(12);
      },
      { timeout: 10_000, interval: 10 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    ws.close();

    // The next start recovers the cut-off turn: the question gets a reply.
    await vi.waitFor(
      async () => {
        expect(await (await agent()).waitUntilStableForTest()).toBe(true);
        const stored = (await (
          await agent()
        ).getStoredMessages()) as UIMessage[];
        const asked = stored.findIndex((message) => message.id === "u-cut");
        expect(asked).toBeGreaterThan(-1);
        const reply = stored[asked + 1];
        expect(reply?.role).toBe("assistant");
        expect(
          reply?.parts.some(
            (part) =>
              part.type === "text" &&
              part.text.length > 0 &&
              (stage === "connect" || part.text !== "partial ".repeat(12))
          )
        ).toBe(true);
      },
      { timeout: 20_000, interval: 50 }
    );
    return { agent, executionId: parked.executionId };
  }

  async function stillApprovable(
    agent: () => ReturnType<typeof toolsAgent>,
    executionId: string
  ) {
    // The parked call was not swept or run by the recovery.
    const pending = JSON.parse(
      await (await agent()).pendingApprovalsForTest()
    ) as Array<{ executionId: string }>;
    expect(pending.map((approval) => approval.executionId)).toEqual([
      executionId
    ]);
    expect(await (await agent()).durablePauseRunsKeptForTest()).toBe(0);
    // And it runs once on approve.
    expect(await (await agent()).approveExecutionForTest(executionId)).toBe(
      "paused-exec: hello"
    );
    expect(await (await agent()).durablePauseRunsKeptForTest()).toBe(1);
    expect(JSON.parse(await (await agent()).pendingApprovalsForTest())).toEqual(
      []
    );
  }

  it("recovers a turn the reset cut off before its stream, and leaves the parked call approvable", async () => {
    const { agent, executionId } = await parkThenCut("connect");
    await stillApprovable(agent, executionId);
  }, 40_000);

  it("continues a turn the reset cut off mid-reply, and leaves the parked call approvable", async () => {
    const { agent, executionId } = await parkThenCut("after-text");
    await stillApprovable(agent, executionId);
  }, 40_000);
});
