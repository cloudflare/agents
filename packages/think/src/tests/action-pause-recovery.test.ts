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
 * action-pause × recovery: a parked durable-pause action (awaiting human
 * approval) and an active chat-recovery incident from a SEPARATE interrupted
 * turn must coexist. A durable pause is a settled `output-available` part, NOT a
 * client interaction, so `hasPendingInteraction()` stays false and recovery
 * proceeds normally without parking-for-interaction — and it must not sweep or
 * disturb the pending approval, which stays approvable once recovery settles.
 *
 * Existing coverage tests pause and recovery SEPARATELY (and the e2e covers a
 * deploy AFTER a park); this covers a pause that is live DURING an active
 * recovery incident.
 */
describe("action-pause during an active recovery incident", () => {
  it("a parked durable-pause is not seen as a pending interaction", async () => {
    const agent = await freshPauseAgent(
      `ap-rec-pending-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();

    expect(await agent.hasPendingInteractionForTest()).toBe(false);
    await agent.parkDurablePauseForTest("world");
    // A durable pause parks as `output-available`, so recovery's
    // pending-interaction gate does NOT trip (it only fires for client tools /
    // `approval-requested`).
    expect(await agent.hasPendingInteractionForTest()).toBe(false);
  });

  it("an active recovery incident does not disturb a parked pause, which stays approvable", async () => {
    const agent = await freshPauseAgent(
      `ap-rec-survive-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();

    // Park a durable-pause action awaiting human approval.
    const parked = (await agent.parkDurablePauseForTest(
      "world"
    )) as PausedOutput;
    expect(parked.status).toBe("paused");
    const executionId = parked.executionId ?? "";
    expect(await agent.listActionPendingForTest()).toHaveLength(1);
    expect(await agent.getDurablePauseExecCount()).toBe(0);

    // Now make an active recovery incident from a SEPARATE interrupted turn: a
    // user message whose turn never produced an assistant reply (pre-stream
    // eviction → retry path).
    await agent.persistTestMessage({
      id: "u-prior-interrupted",
      role: "user",
      parts: [{ type: "text", text: "an earlier unanswered question" }]
    });
    await agent.insertInterruptedFiber("__cf_internal_chat_turn:req-ap-prior", {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: "req-ap-prior",
        continuation: false,
        latestMessageId: "u-prior-interrupted",
        latestMessageRole: "user",
        latestUserMessageId: "u-prior-interrupted",
        startedAt: Date.now()
      },
      user: null
    });

    // Assert on the counts returned from inside the trigger RPC: the
    // zero-delay recovery alarm may fire (and consume the job row) as soon as
    // the RPC releases the DO, so a follow-up count read can race it.
    const scheduled = await agent.triggerFiberRecovery();
    expect(scheduled.scheduledRetryCount).toBe(1);
    await agent.runScheduledRecoveryRetryForTest();

    // Recovery ran the interrupted turn to completion (no leaked fiber)...
    expect(await agent.getActiveFibers()).toHaveLength(0);
    // ...without touching the parked pause: still pending, still not executed.
    const pendingAfter = await agent.listActionPendingForTest();
    expect(pendingAfter).toHaveLength(1);
    expect(pendingAfter[0]?.execution_id).toBe(executionId);
    expect(await agent.getDurablePauseExecCount()).toBe(0);

    // The pause is still approvable after recovery — executes exactly once.
    const result = await agent.approveExecutionForTest(executionId);
    expect(result).toBe("paused-exec: world");
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(await agent.listActionPendingForTest()).toHaveLength(0);
  });

  it("a CONTINUE recovery incident also leaves a parked pause approvable", async () => {
    const agent = await freshPauseAgent(
      `ap-rec-continue-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();

    const parked = (await agent.parkDurablePauseForTest(
      "world"
    )) as PausedOutput;
    expect(parked.status).toBe("paused");
    const executionId = parked.executionId ?? "";
    expect(await agent.listActionPendingForTest()).toHaveLength(1);

    // A separate interrupted turn with a PARTIAL assistant reply → the
    // mid-stream `continue` recovery path (the other arm vs the retry test
    // above).
    await agent.persistTestMessage({
      id: "u-ap-continue",
      role: "user",
      parts: [{ type: "text", text: "an earlier partially-answered question" }]
    });
    await agent.persistTestMessage({
      id: "a-ap-continue",
      role: "assistant",
      parts: [{ type: "text", text: "Partial answer" }]
    });
    await agent.insertInterruptedStream(
      "stream-ap-continue",
      "req-ap-continue",
      [
        {
          body: JSON.stringify({ type: "start", messageId: "a-ap-continue" }),
          index: 0
        },
        { body: JSON.stringify({ type: "text-start" }), index: 1 },
        {
          body: JSON.stringify({ type: "text-delta", delta: "Partial answer" }),
          index: 2
        }
      ]
    );
    await agent.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-ap-continue",
      {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: "req-ap-continue",
          continuation: false,
          latestMessageId: "a-ap-continue",
          latestMessageRole: "assistant",
          latestUserMessageId: "u-ap-continue",
          startedAt: Date.now()
        },
        user: null
      }
    );

    const scheduled = await agent.triggerFiberRecovery();
    expect(scheduled.scheduledContinueCount).toBe(1);
    await agent.runScheduledRecoveryContinueForTest();

    // Recovery settled the interrupted turn without disturbing the pause.
    expect(await agent.getActiveFibers()).toHaveLength(0);
    const pendingAfter = await agent.listActionPendingForTest();
    expect(pendingAfter).toHaveLength(1);
    expect(pendingAfter[0]?.execution_id).toBe(executionId);
    expect(await agent.getDurablePauseExecCount()).toBe(0);

    const result = await agent.approveExecutionForTest(executionId);
    expect(result).toBe("paused-exec: world");
    expect(await agent.getDurablePauseExecCount()).toBe(1);
  });
});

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
