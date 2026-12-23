import { env, exports } from "cloudflare:workers";
import { getAgentByName, getSubAgentByName } from "agents";
import { subscribe } from "agents/observability";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { UIMessage } from "ai";
import type { PendingApproval } from "../think";
import { ThinkActionsAgent } from "./agents/actions-public";

type ActionsStub = {
  offerActionsForReadsForTest(reads: number): Promise<void>;
  assistantMessagesForTest(): Promise<number>;
  say(text: string): Promise<void>;
  askForTelemetryForTest(
    spelling: "telemetry" | "experimental_telemetry"
  ): Promise<void>;
  telemetryStartsForTest(): Promise<string[]>;
  storedMessagesForTest(): Promise<
    Array<{ id: string; role: string; text: string }>
  >;
  askUnderIdForTest(
    by: "chat" | "saveMessages" | "submitMessages",
    id: string,
    text: string
  ): Promise<void>;
  loseConnectionsForTest(count: number): Promise<void>;
  failWithProvider503ForTest(count: number, message?: string): Promise<void>;
  chatOutcomesForTest(text: string | null): Promise<string[]>;
  breakMidwayForTest(count: number, how: "in band" | "throws"): Promise<void>;
  rewordErrorsForTest(as?: string): Promise<void>;
  assistantTextsAtChatErrorForTest(): Promise<string[] | undefined>;
  declineRecoveryForTest(): Promise<void>;
  saveForTest(text: string): Promise<void>;
  chatErrorsForTest(): Promise<
    Array<{
      error: string;
      stage?: string;
      requestId?: string;
      messagesPersisted?: boolean;
      thrown?: boolean;
      statusCode?: number;
      classification?: string;
    }>
  >;
  modelCallsForTest(): Promise<number>;
  classifyErrorsAsForTest(
    as: "fatal" | "transient" | "rate_limit" | "context_overflow"
  ): Promise<void>;
  seedReleasedPauseForTest(amount: number): Promise<string>;
  charged(): Promise<number>;
  toolStates(): Promise<string[]>;
  lastText(): Promise<string>;
  textAfterCallForTest(toolCallId: string): Promise<string[]>;
  messagesForTest(): Promise<UIMessage[]>;
  hydrationBudgetForTest(bytes: number): Promise<void>;
  storedOutputForTest(toolCallId: string): Promise<unknown>;
  storedTextAfterCallForTest(toolCallId: string): Promise<string[]>;
  resetForTest(): Promise<void>;
  grantForTest(permissions: string[] | undefined): Promise<void>;
  toolOutputs(): Promise<unknown[]>;
  rewriteForTest(amount: number): Promise<void>;
  sweepSettledForTest(): Promise<void>;
  ledgerRowsForTest(): Promise<number>;
  attachmentsForTest(requestId?: string): Promise<unknown[]>;
  pendingApprovals(executionId?: string): Promise<PendingApproval[]>;
  approveExecution(executionId: string): Promise<unknown>;
  grantContext(): Promise<
    { trigger: string | null; hasSignal: boolean } | undefined
  >;
  failModelForTest(): Promise<void>;
  failSystemPromptForTest(): Promise<void>;
  chatErrorsForTest(): Promise<
    Array<{ error: string; stage?: string; requestId?: string }>
  >;
  holdModelForTest(): Promise<void>;
  modelEnteredForTest(): Promise<boolean>;
  releaseModelForTest(): Promise<void>;
  idleForTest(): Promise<boolean>;
  cancelAllChats(): Promise<void>;
  abortAllRequests(): Promise<void>;
  approveThenStopForTest(executionId: string): Promise<unknown>;
  approveWaitThenCancelForTest(executionId: string): Promise<boolean>;
  approveThenClearAndSayForTest(
    executionId: string,
    text: string
  ): Promise<unknown>;
  clearMessages(): Promise<void>;
  rejectExecution(
    executionId: string,
    reason?: string,
    options?: { autoContinue?: boolean }
  ): Promise<unknown>;
};

/** The reasoning parts stored after a tool call, in its message. */
async function reasoningAfterCall(
  think: ActionsStub,
  toolCallId: string
): Promise<string[]> {
  for (const message of await think.messagesForTest()) {
    const index = message.parts.findIndex(
      (part) => "toolCallId" in part && part.toolCallId === toolCallId
    );
    if (index === -1) continue;
    return message.parts
      .slice(index + 1)
      .flatMap((part) => (part.type === "reasoning" ? [part.text] : []));
  }
  return [];
}

async function agent(name = crypto.randomUUID()): Promise<ActionsStub> {
  return (await getAgentByName(
    env.ThinkActionsAgent,
    name
  )) as unknown as ActionsStub;
}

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

describe("Think: actions that need a human, through its turns", () => {
  it("parks a durable-pause call from a turn, runs nothing while it waits, and lists it with its descriptor", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    expect(await think.charged()).toBe(0);
    const pending = await think.pendingApprovals();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      executionId: expect.any(String),
      descriptor: {
        action: "pauseCharge",
        summary: "Charge the card after a human approves",
        input: { amount: 5 },
        kind: "durable-pause"
      }
    });
  });

  it("runs a parked durable-pause call once on approve, and a second approve runs nothing", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();

    await think.approveExecution(pending.executionId);
    expect(await think.charged()).toBe(1);
    expect(await think.pendingApprovals()).toEqual([]);

    expect(await think.approveExecution(pending.executionId)).toMatchObject({
      status: "error"
    });
    expect(await think.charged()).toBe(1);
  });

  it("refuses an approval for an action the app no longer offers when the approval is taken: nothing runs and the approval is consumed", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    // The app stops offering its actions before the approval arrives.
    await think.offerActionsForReadsForTest(0);

    expect(await think.approveExecution(pending.executionId)).toMatchObject({
      status: "error",
      action: "pauseCharge",
      error: expect.stringMatching(
        /no longer registered.*The approval was consumed/
      )
    });
    expect(await think.charged()).toBe(0);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("runs an approved action the app offered when the approval was taken, though it stops offering it before the action runs", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    // Offered for the one read the approval's check makes, and not after:
    // the check is when the approval is taken.
    await think.offerActionsForReadsForTest(1);

    expect(await think.approveExecution(pending.executionId)).toEqual({
      charged: 5
    });
    expect(await think.charged()).toBe(1);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("runs nothing for a parked durable-pause call that is rejected, and leaves nothing pending", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();

    expect(
      await think.rejectExecution(pending.executionId, "too much")
    ).toMatchObject({
      status: "rejected",
      executionId: pending.executionId,
      reason: "too much"
    });
    expect(await think.charged()).toBe(0);
    expect(await think.pendingApprovals()).toEqual([]);
    // Approving after the rejection runs nothing either.
    expect(await think.approveExecution(pending.executionId)).toMatchObject({
      status: "error"
    });
    expect(await think.charged()).toBe(0);
  });

  it("runs a parked durable-pause call once when two approvals race", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();

    const results = await Promise.all([
      think.approveExecution(pending.executionId),
      think.approveExecution(pending.executionId)
    ]);
    // One approval runs it and gets its result; the other is refused.
    expect(results).toContainEqual({ charged: 5 });
    expect(results).toContainEqual(
      expect.objectContaining({
        executionId: pending.executionId,
        error: expect.stringContaining("no longer pending")
      })
    );
    expect(await think.charged()).toBe(1);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("runs a durable-pause call at once when its approval predicate says no", async () => {
    const think = await agent();
    await think.say("maybe charge 5");
    expect(await think.charged()).toBe(1);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("parks a durable-pause call when its approval predicate says yes", async () => {
    const think = await agent();
    await think.say("maybe charge big");
    expect(await think.charged()).toBe(0);
    const [pending] = await think.pendingApprovals();
    expect(pending.descriptor).toMatchObject({
      action: "maybePauseCharge",
      input: { amount: 50 },
      kind: "durable-pause"
    });
  });

  it("runs a keyed durable-pause action once across two approved calls with the same key", async () => {
    const think = await agent();
    await think.say("keyed charge 5");
    const [first] = await think.pendingApprovals();
    await think.approveExecution(first.executionId);
    expect(await think.charged()).toBe(1);

    await think.say("keyed charge 5 again");
    const [second] = await think.pendingApprovals();
    expect(second.executionId).not.toBe(first.executionId);
    // The second approval gets the first run's result back, not a refusal.
    expect(await think.approveExecution(second.executionId)).toEqual({
      charged: 5
    });
    expect(await think.charged()).toBe(1);
  });

  it("lists nothing for a call that ran and finished in its turn", async () => {
    const think = await agent();
    await think.say("send a receipt");
    expect(await think.toolStates()).toEqual(["output-available"]);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("continues a parked call approved after every chat was stopped", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    const before = await think.modelCallsForTest();

    await think.cancelAllChats();
    await think.approveExecution(pending.executionId);
    await vi.waitFor(
      async () => expect(await think.modelCallsForTest()).toBe(before + 1),
      { timeout: 5_000, interval: 20 }
    );
    expect(await think.idleForTest()).toBe(true);
    expect(await think.charged()).toBe(1);
    // The reply after the outcome answers the action's result (the
    // waiting reply answered the paused one).
    expect(await think.lastText()).toContain('{"charged":5}');
  });

  it("lists every call parked across turns past the first hundred, and finds one by its id", async () => {
    const think = await agent();
    for (let i = 0; i < 101; i++) {
      await think.say(`pause and charge 5, turn ${i}`);
    }
    const all = await think.pendingApprovals();
    expect(all).toHaveLength(101);
    const newest = all.at(-1)?.executionId ?? "";
    const one = await think.pendingApprovals(newest);
    expect(one.map((approval) => approval.executionId)).toEqual([newest]);
  }, 60_000);

  it("gives two racing rejections the reason of the one that was applied", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();

    const answers = (await Promise.all([
      think.rejectExecution(pending.executionId, "first reason"),
      think.rejectExecution(pending.executionId, "second reason")
    ])) as Array<{ status?: string; reason?: string }>;

    const rejected = answers.filter((answer) => answer.status === "rejected");
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    const applied = rejected[0].reason;
    expect(["first reason", "second reason"]).toContain(applied);
    for (const answer of rejected) expect(answer.reason).toBe(applied);
  });

  it("reports the reason of the rejection that was applied", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();

    const answer = await think.rejectExecution(pending.executionId, "too much");
    expect(answer).toMatchObject({ status: "rejected", reason: "too much" });
  });

  it("tells authorizeTurn what started the turn, and gives it the turn's signal", async () => {
    const think = await agent();
    await think.say("charge 5");
    expect(await think.grantContext()).toEqual({
      trigger: "rpc",
      hasSignal: true
    });
  });

  it("refuses an action whose permission the turn was not granted, without asking", async () => {
    const think = await agent();
    await think.grantForTest([]);
    await think.say("charge 5");
    expect(await think.pendingApprovals()).toEqual([]);
    expect(await think.charged()).toBe(0);
    expect(await think.toolOutputs()).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({
          name: "ActionAuthorizationError",
          permissions: ["billing:charge"]
        })
      })
    ]);
  });

  it("carries a released durable-pause forward: listed, and run once on approve", async () => {
    const think = await agent();
    const executionId = await think.seedReleasedPauseForTest(7);

    const [pending] = await think.pendingApprovals();
    expect(pending).toMatchObject({
      executionId,
      descriptor: { action: "pauseCharge", kind: "durable-pause" }
    });
    expect(await think.approveExecution(executionId)).toEqual({ charged: 7 });
    expect(await think.charged()).toBe(1);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("carries a released durable-pause forward: a rejection runs nothing", async () => {
    const think = await agent();
    const executionId = await think.seedReleasedPauseForTest(7);

    expect(await think.rejectExecution(executionId, "no")).toMatchObject({
      status: "rejected",
      executionId
    });
    expect(await think.charged()).toBe(0);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("lists permissions computed from the input, also after a restart", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("pause and charge 5");
    const [before] = await think.pendingApprovals();
    expect(before.descriptor.permissions).toEqual(["billing:charge:5"]);
    await think.resetForTest().catch(() => {});
    const [after] = await (await agent(name)).pendingApprovals();
    expect(after.descriptor.permissions).toEqual(["billing:charge:5"]);
  });

  it("names the request that asked in a waiting action's descriptor, also after a restart", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-charge",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-charge",
                role: "user",
                parts: [{ type: "text", text: "charge 5" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(
      async () => expect(await think.pendingApprovals()).toHaveLength(1),
      { timeout: 8000, interval: 20 }
    );
    const [before] = await think.pendingApprovals();
    expect(before.descriptor.requestId).toBe("req-charge");
    ws.close();
    await think.resetForTest().catch(() => {});
    const [after] = await (await agent(name)).pendingApprovals();
    expect(after.descriptor.requestId).toBe("req-charge");
  });

  it("keeps the reply attachments an action recorded in its turn", async () => {
    const think = await agent();
    await think.say("send a receipt for 5");
    expect(await think.attachmentsForTest()).toEqual([
      { type: "receipt", amount: 5 }
    ]);
    expect(await think.attachmentsForTest("another-turn")).toEqual([]);
  });

  it("ends a tab's request with the error when the turn fails preparing its model call", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.failSystemPromptForTest();
    const failed: Array<{ requestId?: string; stage?: string }> = [];
    onTestFinished(
      subscribe("chat", (event) => {
        if (event.type === "chat:request:failed" && event.name === name) {
          failed.push(event.payload);
        }
      })
    );
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const ends: Array<{ error?: boolean; body?: string }> = [];
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
        error?: boolean;
        body?: string;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.id === "req-prep" &&
        frame.done
      ) {
        ends.push(frame);
      }
    });
    try {
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "req-prep",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-prep",
                  role: "user",
                  parts: [{ type: "text", text: "just talk" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(() => expect(ends).toHaveLength(1), {
        timeout: 5000,
        interval: 20
      });
      expect(ends[0].error).toBe(true);
      expect(ends[0].body).toContain("no prompt today");
      // The app's error hook hears it, with the turn it failed in.
      expect(await think.chatErrorsForTest()).toEqual([
        expect.objectContaining({
          error: expect.stringContaining("no prompt today"),
          stage: "turn",
          requestId: "req-prep"
        })
      ]);
      expect(failed).toEqual([
        expect.objectContaining({ requestId: "req-prep", stage: "turn" })
      ]);
    } finally {
      ws.close();
    }
  });

  it("continues once for a tab's tool result that asks to, beside a rejection that did not", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    // Model calls are counted per isolate: count from here.
    const before = await think.modelCallsForTest();
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const done: Array<{ id?: string; continuation?: boolean }> = [];
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
        continuation?: boolean;
      };
      if (frame.type === "cf_agent_use_chat_response" && frame.done) {
        done.push(frame);
      }
    });
    try {
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "req-both",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-both",
                  role: "user",
                  parts: [
                    { type: "text", text: "pause and charge 5 and ask the tab" }
                  ]
                }
              ],
              clientTools: [
                { name: "client_action", description: "The tab's own" }
              ]
            })
          }
        })
      );
      await vi.waitFor(
        async () => {
          // The reply ends on both calls: one parked, one the tab answers.
          expect(done.some((frame) => frame.id === "req-both")).toBe(true);
          expect(await think.pendingApprovals()).toHaveLength(1);
        },
        { timeout: 5000, interval: 20 }
      );
      const [pending] = await think.pendingApprovals();
      await think.rejectExecution(pending.executionId, "not this one", {
        autoContinue: false
      });
      expect(await think.modelCallsForTest()).toBe(before + 1);

      ws.send(
        JSON.stringify({
          type: "cf_agent_tool_result",
          toolCallId: "client-1",
          toolName: "client_action",
          output: "done",
          autoContinue: true
        })
      );
      await vi.waitFor(
        async () => {
          expect(done.some((frame) => frame.continuation)).toBe(true);
          expect(await think.idleForTest()).toBe(true);
        },
        { timeout: 5000, interval: 20 }
      );
      expect(await think.modelCallsForTest()).toBe(before + 2);
      expect(done.filter((frame) => frame.continuation)).toHaveLength(1);
      const parts = (await think.messagesForTest()).flatMap(
        (message) => message.parts
      ) as Array<Record<string, unknown>>;
      expect(
        parts.find((part) => part.toolCallId === "call-1")?.output
      ).toMatchObject({ status: "rejected" });
      expect(parts.find((part) => part.toolCallId === "client-1")?.output).toBe(
        "done"
      );
      expect(await think.charged()).toBe(0);
    } finally {
      ws.close();
    }
  });

  it("answers with both outcomes once two calls parked by one reply are approved", async () => {
    const think = await agent();
    await think.say("pause twice");
    // Model calls are counted per isolate: count from here.
    const before = await think.modelCallsForTest();
    const pending = await think.pendingApprovals();
    expect(pending).toHaveLength(2);
    for (const approval of pending) {
      await think.approveExecution(approval.executionId);
    }
    // The reply goes on to an answer the model wrote with both outcomes.
    await vi.waitFor(
      async () => {
        const text = await think.lastText();
        expect(text).toContain('{"charged":5}');
        expect(text).toContain('{"charged":7}');
        expect(await think.idleForTest()).toBe(true);
      },
      { timeout: 5000, interval: 20 }
    );
    expect(await think.pendingApprovals()).toEqual([]);
    expect(await think.charged()).toBe(2);
    expect(await think.toolStates()).toEqual([
      "output-available",
      "output-available"
    ]);
    // One call when the second approval joins the first's continuation,
    // two when it arrives after that continuation began.
    const calls = (await think.modelCallsForTest()) - before;
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(2);
  });

  it("does not continue an approval when every chat is stopped before its continuation runs", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    // Model calls are counted per isolate: count from here.
    const before = await think.modelCallsForTest();
    // The approval queues its continuation; the stop lands in the same
    // event, before that continuation can run.
    expect(await think.approveThenStopForTest(pending.executionId)).toEqual({
      charged: 5
    });
    await vi.waitFor(async () => expect(await think.idleForTest()).toBe(true), {
      timeout: 5000,
      interval: 20
    });
    // The action ran and its outcome is kept; the model was not asked again.
    expect(await think.charged()).toBe(1);
    expect(await think.toolStates()).toEqual(["output-available"]);
    expect(await think.toolOutputs()).toEqual([{ charged: 5 }]);
    expect(await think.modelCallsForTest()).toBe(before);
    const texts = (await think.messagesForTest()).flatMap((message) =>
      message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
    );
    for (const text of texts) expect(text).not.toContain('"charged":5');
  });

  it("does not continue an approval into a chat that was cleared and begun again before its continuation ran", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    // Model calls are counted per isolate: count from here.
    const before = await think.modelCallsForTest();
    // The approval queues its continuation; the clear and a new question
    // land in the same event, before that continuation can run.
    expect(
      await think.approveThenClearAndSayForTest(
        pending.executionId,
        "just talk"
      )
    ).toEqual({ charged: 5 });
    await vi.waitFor(async () => expect(await think.idleForTest()).toBe(true), {
      timeout: 5000,
      interval: 20
    });
    // The action ran. The new chat holds its one question and answer: the
    // old approval's continuation did not ask the model about it.
    expect(await think.charged()).toBe(1);
    expect(await think.modelCallsForTest()).toBe(before + 1);
    expect(
      (await think.messagesForTest()).map((message) => message.role)
    ).toEqual(["user", "assistant"]);
    expect(await think.lastText()).toBe("ok");
  });

  it("continues an approval given after the chat was cleared", async () => {
    const think = await agent();
    await think.say("just talk");
    await think.clearMessages();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    const before = await think.modelCallsForTest();
    await think.approveExecution(pending.executionId);
    // The clear came before the approval: its continuation runs.
    await vi.waitFor(
      async () => {
        expect(await think.modelCallsForTest()).toBe(before + 1);
        expect(await think.idleForTest()).toBe(true);
      },
      { timeout: 5000, interval: 20 }
    );
    expect(await think.lastText()).toContain('"charged":5');
    expect(await think.charged()).toBe(1);
  });

  it("goes on after one of two parked calls is approved, and leaves the other approvable", async () => {
    const think = await agent();
    await think.say("pause twice");
    // Model calls are counted per isolate: count from here.
    const before = await think.modelCallsForTest();
    const [first, second] = await think.pendingApprovals();
    await think.approveExecution(first.executionId);
    // The reply continues with the one outcome; the other call still waits.
    await vi.waitFor(
      async () => {
        expect(await think.modelCallsForTest()).toBe(before + 1);
        expect(await think.idleForTest()).toBe(true);
      },
      { timeout: 5000, interval: 20 }
    );
    expect(await think.charged()).toBe(1);
    expect(
      (await think.pendingApprovals()).map((approval) => approval.executionId)
    ).toEqual([second.executionId]);
    // The answer names the one outcome decided so far (the list of
    // approvals has no promised order, so either call may be the first).
    const afterFirst = await think.lastText();
    expect([
      afterFirst.includes('{"charged":5}'),
      afterFirst.includes('{"charged":7}')
    ]).toContain(true);

    await think.approveExecution(second.executionId);
    await vi.waitFor(
      async () => {
        expect(await think.modelCallsForTest()).toBe(before + 2);
        expect(await think.idleForTest()).toBe(true);
      },
      { timeout: 5000, interval: 20 }
    );
    expect(await think.charged()).toBe(2);
    expect(await think.pendingApprovals()).toEqual([]);
    const afterBoth = await think.lastText();
    expect(afterBoth).toContain('{"charged":5}');
    expect(afterBoth).toContain('{"charged":7}');
  });

  it("starts another continuation for an approval that arrives while the first one runs", async () => {
    const think = await agent();
    await think.say("pause twice");
    const before = await think.modelCallsForTest();
    const [first, second] = await think.pendingApprovals();
    // The first approval's continuation waits at its model call.
    await think.holdModelForTest();
    const approvedFirst = think.approveExecution(first.executionId);
    await vi.waitFor(
      async () => expect(await think.modelEnteredForTest()).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    const approvedSecond = think.approveExecution(second.executionId);
    await vi.waitFor(async () => expect(await think.charged()).toBe(2), {
      timeout: 5000,
      interval: 20
    });
    await think.releaseModelForTest();
    await Promise.all([approvedFirst, approvedSecond]);
    await vi.waitFor(
      async () => {
        expect(await think.modelCallsForTest()).toBe(before + 2);
        expect(await think.idleForTest()).toBe(true);
      },
      { timeout: 5000, interval: 20 }
    );
    const text = await think.lastText();
    expect(text).toContain('{"charged":5}');
    expect(text).toContain('{"charged":7}');
  });

  it("writes nothing from an approval's continuation once every chat was stopped", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    // The continuation the approval starts waits before its model call.
    await think.holdModelForTest();
    const approved = think.approveExecution(pending.executionId);
    await vi.waitFor(
      async () => expect(await think.modelEnteredForTest()).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    await think.abortAllRequests();
    // The held call does not hear the stop: let it go, then settle.
    await think.releaseModelForTest();
    expect(await approved).toEqual({ charged: 5 });
    await vi.waitFor(async () => expect(await think.idleForTest()).toBe(true), {
      timeout: 5000,
      interval: 20
    });
    expect(await think.toolStates()).toEqual(["output-available"]);
    expect(await think.charged()).toBe(1);
    // The stopped continuation wrote no answer to the outcome, in any message.
    const texts = (await think.messagesForTest()).flatMap((message) =>
      message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
    );
    for (const text of texts) expect(text).not.toContain('"charged":5');
  });
});

describe("Think: approvals of calls parked in separate steps of one reply", () => {
  const idle = (think: ActionsStub) =>
    vi.waitFor(async () => expect(await think.idleForTest()).toBe(true), {
      timeout: 5000,
      interval: 20
    });

  // As think@0.24.0: Think continues after each approval; it does not wait
  // for every pause first.
  it("continues after each approval, with the outcomes so far", async () => {
    const think = await agent();
    await think.say("pause in two steps");
    const before = await think.modelCallsForTest();
    const pending = await think.pendingApprovals();
    expect(pending).toHaveLength(2);

    // One approved, one left undecided: the reply goes on.
    expect(await think.approveExecution(pending[0].executionId)).toEqual({
      charged: 5
    });
    await idle(think);
    expect(await think.modelCallsForTest()).toBe(before + 1);
    expect(await think.pendingApprovals()).toHaveLength(1);
    expect(await think.lastText()).toContain("continued with 5");

    // The other, approved later: it continues again, with both.
    expect(await think.approveExecution(pending[1].executionId)).toEqual({
      charged: 7
    });
    await idle(think);
    expect(await think.modelCallsForTest()).toBe(before + 2);
    expect(await think.pendingApprovals()).toHaveLength(0);
    expect(await think.lastText()).toContain("continued with 5,7");
    expect(await think.charged()).toBe(2);
    // One reply, however many continuations.
    expect(await think.assistantMessagesForTest()).toBe(1);
  });

  it("a wait for a stable chat ends when every chat is cancelled before an approval's continuation starts", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    const before = await think.modelCallsForTest();
    // The wait saw the queued continuation as work owed; the cancel
    // removed it, and the wait is told.
    expect(await think.approveWaitThenCancelForTest(pending.executionId)).toBe(
      true
    );
    expect(await think.modelCallsForTest()).toBe(before);
  });

  it("joins approvals that arrive before the continuation has started", async () => {
    const think = await agent();
    await think.say("pause in two steps");
    const before = await think.modelCallsForTest();
    const pending = await think.pendingApprovals();
    expect(pending).toHaveLength(2);
    // Both at once: neither waits for the other's continuation.
    await Promise.all(
      pending.map((approval) => think.approveExecution(approval.executionId))
    );
    await idle(think);
    // One continuation for both (the model's request held both
    // outcomes: each call has its result in the reply it continued).
    expect(await think.modelCallsForTest()).toBe(before + 1);
    expect(await think.toolOutputs()).toEqual([{ charged: 5 }, { charged: 7 }]);
    expect(await think.charged()).toBe(2);
    expect(await think.assistantMessagesForTest()).toBe(1);
  });
});

describe("Think: a lost connection to the model, through its turns", () => {
  it("ends the turn when classifyChatError says fatal", async () => {
    const stub = await agent();
    await stub.classifyErrorsAsForTest("fatal");
    await stub.loseConnectionsForTest(1);
    const before = await stub.modelCallsForTest();
    await stub.say("send a receipt");
    expect((await stub.modelCallsForTest()) - before).toBe(1);
    expect(await stub.toolStates()).toEqual([]);
  });
});

// docs/think/sub-agents.md: "Each call ends with exactly one of `onDone`,
// `onError`, or `onInterrupted`." The stalled reply's case (`onInterrupted`)
// is in think-session.test.ts.
describe("Think: what a chat() callback hears at the end of its turn", () => {
  it("hears onDone only for a plain turn", async () => {
    const stub = await agent();
    expect(await stub.chatOutcomesForTest("just talk")).toEqual([
      "start",
      "done"
    ]);
  });

  it.each(["transient", "rate_limit"] as const)(
    "hears onDone only when a model call that failed before it streamed (%s) is tried again and answers",
    async (kind) => {
      const stub = await agent();
      await stub.classifyErrorsAsForTest(kind);
      await stub.loseConnectionsForTest(1);
      const before = await stub.modelCallsForTest();
      // As think@0.24.0: a failure before the stream is retried inside the
      // turn, which is not an interruption.
      expect(await stub.chatOutcomesForTest("just talk")).toEqual([
        "start",
        "done"
      ]);
      expect((await stub.modelCallsForTest()) - before).toBe(2);
    }
  );

  it.each(["in band", "throws"] as const)(
    "hears onInterrupted only, once, when the model call fails after part of the reply (%s) and is tried again: one reply is stored",
    async (how) => {
      const stub = await agent();
      await stub.classifyErrorsAsForTest("transient");
      await stub.breakMidwayForTest(1, how);
      const before = await stub.modelCallsForTest();
      // As think@0.24.0 for a reply cut mid-stream by a failure worth
      // another try: the caller is told once, and the recovered reply is
      // stored and sent to the tabs, not to this callback. However the
      // stream failed: with an error part, or by breaking.
      expect(await stub.chatOutcomesForTest("break midway")).toEqual([
        "start",
        "interrupted"
      ]);
      await stub.idleForTest();
      expect((await stub.modelCallsForTest()) - before).toBe(2);
      expect(await stub.assistantMessagesForTest()).toBe(1);
      // The half the caller was sent is kept, and the next call goes on
      // from it.
      expect(await stub.lastText()).toMatch(/^half continued/);
    }
  );

  it("hears onInterrupted only, once, for a reply asked for with no new message", async () => {
    const stub = await agent();
    // A question whose reply failed for good: the history ends with it.
    await stub.classifyErrorsAsForTest("fatal");
    await stub.loseConnectionsForTest(1);
    expect(await stub.chatOutcomesForTest("break midway")).toEqual([
      "start",
      "error"
    ]);
    // Asked again with nothing new; this reply is cut after its half.
    await stub.classifyErrorsAsForTest("transient");
    await stub.breakMidwayForTest(1, "in band");
    expect(await stub.chatOutcomesForTest(null)).toEqual([
      "start",
      "interrupted"
    ]);
    await stub.idleForTest();
    expect(await stub.assistantMessagesForTest()).toBe(1);
  });

  it("hears onError only when the turn fails", async () => {
    const stub = await agent();
    await stub.classifyErrorsAsForTest("fatal");
    await stub.loseConnectionsForTest(1);
    expect(await stub.chatOutcomesForTest("just talk")).toEqual([
      "start",
      "error"
    ]);
  });
});

describe("Think: actions that need a human, in a sub-agent", () => {
  /** A Think that runs as a sub-agent of another. */
  async function facet(): Promise<ActionsStub> {
    const parent = await getAgentByName(
      env.ThinkActionsAgent,
      crypto.randomUUID()
    );
    return (await getSubAgentByName(
      parent,
      ThinkActionsAgent,
      crypto.randomUUID()
    )) as unknown as ActionsStub;
  }

  it("parks a durable-pause call, runs it once on approve, and replays a keyed one", async () => {
    const think = await facet();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    await think.approveExecution(pending.executionId);
    expect(await think.charged()).toBe(1);
    expect(await think.approveExecution(pending.executionId)).toMatchObject({
      status: "error"
    });
    expect(await think.charged()).toBe(1);

    // Two approved calls with the same key: the second replays the first.
    await think.say("keyed charge 5");
    const [first] = await think.pendingApprovals();
    await think.approveExecution(first.executionId);
    expect(await think.charged()).toBe(2);
    await think.say("keyed charge 5 again");
    const [second] = await think.pendingApprovals();
    expect(await think.approveExecution(second.executionId)).toEqual({
      charged: 5
    });
    expect(await think.charged()).toBe(2);
  });
});

describe("Think: what the model wrote while a durable pause waited (#2054)", () => {
  // One reply is one assistant message: the continuation after the outcome
  // is appended to the same message, so these look for the waiting text
  // itself, not for an empty tail.
  it("keeps it while the call waits, and drops it once the call is approved", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const waiting = await think.textAfterCallForTest("call-1");
    expect(waiting).not.toEqual([]);
    const [pending] = await think.pendingApprovals();
    await think.approveExecution(pending.executionId);
    await vi.waitFor(
      async () => {
        const after = await think.textAfterCallForTest("call-1");
        for (const text of waiting) expect(after).not.toContain(text);
      },
      { timeout: 5000, interval: 20 }
    );
    expect(await think.toolOutputs()).toContainEqual({ charged: 5 });
  });

  it("drops it once the call is rejected", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const waiting = await think.textAfterCallForTest("call-1");
    const [pending] = await think.pendingApprovals();
    await think.rejectExecution(pending.executionId, "no");
    await vi.waitFor(
      async () => {
        const after = await think.textAfterCallForTest("call-1");
        for (const text of waiting) expect(after).not.toContain(text);
      },
      { timeout: 5000, interval: 20 }
    );
    expect(await think.charged()).toBe(0);
  });

  it("drops it after a reset that came between the approval and the next turn", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("pause and charge 5");
    const waiting = await think.textAfterCallForTest("call-1");
    const [pending] = await think.pendingApprovals();
    await think.approveExecution(pending.executionId);
    await think.resetForTest().catch(() => {});
    const restarted = await agent(name);
    await restarted.say("what is the status?");
    const after = await restarted.textAfterCallForTest("call-1");
    for (const text of waiting) expect(after).not.toContain(text);
    expect(await restarted.toolOutputs()).toContainEqual({ charged: 5 });
  });

  it("keeps the outcome when a tab that missed it resends the transcript from before the approval", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("pause and charge 5");
    const waiting = await think.textAfterCallForTest("call-1");
    const stale = await think.messagesForTest();
    const [pending] = await think.pendingApprovals();
    await think.approveExecution(pending.executionId);
    await vi.waitFor(
      async () =>
        expect(await think.toolOutputs()).toContainEqual({ charged: 5 }),
      { timeout: 5000, interval: 20 }
    );

    // A tab that still holds the paused call sends its next question.
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    let done = false;
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.id === "req-stale" &&
        frame.done
      ) {
        done = true;
      }
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-stale",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              ...stale,
              {
                id: "u-stale",
                role: "user",
                parts: [{ type: "text", text: "is it done?" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(() => expect(done).toBe(true), {
      timeout: 5000,
      interval: 20
    });
    ws.close();

    // The first call keeps its outcome; the stale paused output is not
    // brought back (the mock model may park a new call for the new question).
    expect((await think.toolOutputs())[0]).toEqual({ charged: 5 });
    const after = await think.textAfterCallForTest("call-1");
    for (const text of waiting) expect(after).not.toContain(text);
    expect(await think.charged()).toBe(1);
  });

  it("does not resolve a later paused call that reuses the call id of one already decided (#1992)", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [first] = await think.pendingApprovals();
    await think.approveExecution(first.executionId);
    await vi.waitFor(
      async () =>
        expect(await think.toolOutputs()).toContainEqual({ charged: 5 }),
      { timeout: 5000, interval: 20 }
    );

    // The provider gives the next call the same id.
    await think.say("pause and charge 5 again, reuse ids");
    const pending = await think.pendingApprovals();
    expect(pending).toHaveLength(1);
    expect(pending[0].executionId).not.toBe(first.executionId);
    const outputs = await think.toolOutputs();
    expect(outputs[0]).toEqual({ charged: 5 });
    expect(outputs.at(-1)).toMatchObject({ status: "paused" });
    expect(await think.charged()).toBe(1);
  });

  it("writes the outcome in place when the paused call is older than the hydrated window", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    // Later turns push the paused call out of the recent window, and the
    // next start hydrates only that window.
    for (const turn of ["one", "two", "three", "four"]) {
      await think.say(`just talk, ${turn}`);
    }
    // The paused call's message holds what the model wrote while it waited.
    expect(await think.storedTextAfterCallForTest("call-1")).not.toEqual([]);
    await think.hydrationBudgetForTest(1);
    await think.resetForTest().catch(() => {});
    const restarted = await agent(name);
    // The hydrated transcript no longer holds the paused call.
    expect(
      JSON.stringify(await restarted.messagesForTest()).includes('"call-1"')
    ).toBe(false);

    await restarted.approveExecution(pending.executionId);
    await vi.waitFor(
      async () =>
        expect(await restarted.storedOutputForTest("call-1")).toEqual({
          charged: 5
        }),
      { timeout: 5000, interval: 20 }
    );
    expect(await restarted.charged()).toBe(1);
    expect(await restarted.pendingApprovals()).toEqual([]);
    // What the model wrote while the call waited is gone from that message,
    // though the message was outside the window when the outcome was written.
    expect(await restarted.storedTextAfterCallForTest("call-1")).toEqual([]);
  });

  it("keeps a parked call parked when another turn settled a call under the same id and a tab resends a transcript without it (#1992)", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("pause and charge 5");
    const stale = await think.messagesForTest();
    const [pending] = await think.pendingApprovals();
    // Another turn's call, under the same id, runs and settles.
    await think.say("send a held-free receipt, reuse ids");

    // A tab that never saw that turn sends its next question.
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    let done = false;
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.id === "req-own-row" &&
        frame.done
      ) {
        done = true;
      }
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-own-row",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              ...stale,
              {
                id: "u-own-row",
                role: "user",
                parts: [{ type: "text", text: "just talk: still waiting?" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(() => expect(done).toBe(true), {
      timeout: 5000,
      interval: 20
    });
    ws.close();

    // The parked call is still parked (listed, its stored output paused):
    // the other turn's settled row did not settle it.
    expect(
      (await think.pendingApprovals()).map((entry) => entry.executionId)
    ).toEqual([pending.executionId]);
    expect(await think.storedOutputForTest("call-1")).toMatchObject({
      status: "paused"
    });
    expect(await think.charged()).toBe(0);
  });

  it("keeps what the model wrote before the call and the later step's tool and file, and drops only what it wrote while the call waited", async () => {
    const think = await agent();
    await think.say("check first, then pause and charge 5 with a receipt");
    const [pending] = await think.pendingApprovals();
    // While the call waits, the reply holds what the model thought and wrote.
    expect(await reasoningAfterCall(think, "call-1")).toEqual([
      "Waiting on a human."
    ]);
    await think.approveExecution(pending.executionId);
    await vi.waitFor(
      async () =>
        expect(await think.textAfterCallForTest("call-1")).not.toContain(
          "Once approved, it runs."
        ),
      { timeout: 5000, interval: 20 }
    );
    const owner = (await think.messagesForTest()).find((message) =>
      message.parts.some(
        (part) => "toolCallId" in part && part.toolCallId === "call-1"
      )
    );
    const parts = owner?.parts ?? [];
    const callAt = parts.findIndex(
      (part) => "toolCallId" in part && part.toolCallId === "call-1"
    );
    expect(
      parts
        .slice(0, callAt)
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
    ).toEqual(["Checking first."]);
    expect(
      parts
        .slice(callAt + 1)
        .some((part) => "toolCallId" in part && part.toolCallId === "receipt-1")
    ).toBe(true);
    expect(parts.slice(callAt + 1).some((part) => part.type === "file")).toBe(
      true
    );
    // The reasoning written while the call waited went with the text.
    expect(await reasoningAfterCall(think, "call-1")).toEqual([]);
    expect(await think.textAfterCallForTest("call-1")).toContain(
      "The receipt went out."
    );
    expect(await think.toolOutputs()).toContainEqual({ charged: 5 });
  });

  it("drops what the model wrote while the call waited, and keeps a later step that answered another tool", async () => {
    const think = await agent();
    await think.say("pause and charge 5 with a receipt");
    expect(await think.textAfterCallForTest("call-1")).toEqual([
      "Once approved, it runs.",
      "The receipt went out."
    ]);
    const [pending] = await think.pendingApprovals();
    await think.approveExecution(pending.executionId);
    await vi.waitFor(
      async () => {
        const after = await think.textAfterCallForTest("call-1");
        expect(after).not.toContain("Once approved, it runs.");
        expect(after).toContain("The receipt went out.");
      },
      { timeout: 5000, interval: 20 }
    );
    expect(await think.toolOutputs()).toContainEqual({ charged: 5 });
    expect(await think.toolOutputs()).toContainEqual({ sent: true });
  });

  it("does not resolve a later identical paused call a tab echoes under its own message (#1992)", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("pause and charge 5");
    const parkedMessages = await think.messagesForTest();
    const parked = parkedMessages.find((message) =>
      message.parts.some(
        (part) => "toolCallId" in part && part.toolCallId === "call-1"
      )
    );
    expect(parked).toBeDefined();
    const [pending] = await think.pendingApprovals();
    await think.approveExecution(pending.executionId);
    await vi.waitFor(
      async () =>
        expect(await think.toolOutputs()).toContainEqual({ charged: 5 }),
      { timeout: 5000, interval: 20 }
    );
    const settled = await think.messagesForTest();

    // The tab sends the settled transcript, a new question, and the paused
    // call echoed under its own message id: the same call id and input.
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    let done = false;
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.id === "req-echo" &&
        frame.done
      ) {
        done = true;
      }
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-echo",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              ...settled,
              {
                id: "u-echo",
                role: "user",
                parts: [{ type: "text", text: "just talk: do it again" }]
              },
              { ...parked, id: "a-echoed" }
            ]
          })
        }
      })
    );
    await vi.waitFor(() => expect(done).toBe(true), {
      timeout: 5000,
      interval: 20
    });
    ws.close();

    const stored = await think.messagesForTest();
    const first = stored.find((message) => message.id === parked?.id);
    const echoed = stored.find((message) => message.id === "a-echoed");
    const outputOf = (message: UIMessage | undefined) =>
      (
        message?.parts.find(
          (part) => "toolCallId" in part && part.toolCallId === "call-1"
        ) as { output?: unknown } | undefined
      )?.output;
    expect(outputOf(first)).toEqual({ charged: 5 });
    expect(outputOf(echoed)).toMatchObject({ status: "paused" });
    expect(await think.charged()).toBe(1);
  });
});

describe("Think: what onChatError is handed when the model's call fails", () => {
  /** The failed requests the agent published, with what each says. */
  function failures(name: string) {
    const failed: Array<{
      requestId?: string;
      stage?: string;
      error?: string;
    }> = [];
    onTestFinished(
      subscribe("chat", (event) => {
        if (event.type === "chat:request:failed" && event.name === name) {
          failed.push(event.payload);
        }
      })
    );
    return failed;
  }

  /** An agent whose next model call gets a 503 the app calls fatal. */
  async function failing(name: Parameters<typeof agent>[0]) {
    const think = await agent(name);
    await think.classifyErrorsAsForTest("fatal");
    await think.rewordErrorsForTest();
    await think.failWithProvider503ForTest(1);
    return think;
  }

  const drive = {
    "a chat() call": (think: ActionsStub) => think.say("charge 5"),
    "a saveMessages() call": (think: ActionsStub) =>
      think.saveForTest("charge 5"),
    "a tab's request": async (think: ActionsStub, name: string) => {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-actions-agent/${name}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket as WebSocket;
      ws.accept();
      onTestFinished(() => ws.close());
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: "req-fails",
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: "u-fails",
                  role: "user",
                  parts: [{ type: "text", text: "charge 5" }]
                }
              ]
            })
          }
        })
      );
      await vi.waitFor(
        async () => expect(await think.chatErrorsForTest()).not.toEqual([]),
        { timeout: 5000, interval: 20 }
      );
    }
  };

  it.each(Object.keys(drive) as Array<keyof typeof drive>)(
    "for %s: the error the model threw, the request, where it failed, and the event says what the hook returned",
    async (path) => {
      const name = crypto.randomUUID();
      const failed = failures(name);
      const think = await failing(name);
      await drive[path](think, name).catch(() => {});
      await vi.waitFor(async () => expect(failed).toHaveLength(1), {
        timeout: 5000,
        interval: 20
      });
      const seen = await think.chatErrorsForTest();
      expect(seen).toEqual([
        {
          error: "Service Unavailable",
          // The object itself: its class and fields are the app's to read.
          thrown: true,
          statusCode: 503,
          requestId: failed[0].requestId,
          stage: "turn",
          messagesPersisted: true
        }
      ]);
      expect(seen[0].requestId).toEqual(expect.any(String));
      expect(failed[0]).toMatchObject({
        stage: "turn",
        error: "the app says: Service Unavailable"
      });
    }
  );

  /** A tab on the agent `name`, and the frames it receives. */
  const open = async (name: string) => {
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    const frames: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (event) => {
      try {
        frames.push(JSON.parse(String(event.data)));
      } catch {
        // Not JSON.
      }
    });
    ws.accept();
    onTestFinished(() => ws.close());
    return { ws, frames };
  };
  /** Ask "charge 5" from the tab under request `id`. */
  const ask = (ws: WebSocket, id: string) =>
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id,
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: `u-${id}`,
                role: "user",
                parts: [{ type: "text", text: "charge 5" }]
              }
            ]
          })
        }
      })
    );
  const ended = (frames: Array<Record<string, unknown>>) =>
    frames.filter(
      (f) => f.type === "cf_agent_use_chat_response" && f.done === true
    );
  const bodies = (frames: Array<Record<string, unknown>>) =>
    frames
      .filter((f) => f.type === "cf_agent_use_chat_response" && f.error)
      .map((f) => f.body);

  it("tells a tab, live and on resume, what onChatError returned, not the provider's text", async () => {
    const name = crypto.randomUUID();
    const think = await failing(name);
    const first = await open(name);
    ask(first.ws, "req-reworded");
    await vi.waitFor(() => expect(ended(first.frames)).not.toEqual([]), {
      timeout: 5000,
      interval: 20
    });
    expect(bodies(first.frames)).toEqual(["the app says: Service Unavailable"]);

    const second = await open(name);
    second.ws.send(
      JSON.stringify({
        type: "cf_agent_stream_resume_request",
        probeId: "probe-1",
        requestIds: ["req-reworded"]
      })
    );
    await vi.waitFor(
      () =>
        expect(
          second.frames.some((f) => f.type === "cf_agent_stream_resuming")
        ).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    const resuming = second.frames.find(
      (f) => f.type === "cf_agent_stream_resuming"
    )!;
    second.ws.send(
      JSON.stringify({ type: "cf_agent_stream_resume_ack", id: resuming.id })
    );
    await vi.waitFor(() => expect(bodies(second.frames)).not.toEqual([]), {
      timeout: 5000,
      interval: 20
    });
    expect(bodies(second.frames)).toEqual([
      "the app says: Service Unavailable"
    ]);
    expect(await think.chatErrorsForTest()).toHaveLength(1);
  });

  it("tells a tab what onChatError returned when onChatRecovery declines to retry a transient failure", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.classifyErrorsAsForTest("transient");
    await think.declineRecoveryForTest();
    await think.rewordErrorsForTest();
    await think.failWithProvider503ForTest(1);
    const tab = await open(name);
    ask(tab.ws, "req-declined");
    await vi.waitFor(() => expect(ended(tab.frames)).not.toEqual([]), {
      timeout: 15_000,
      interval: 20
    });
    expect(bodies(tab.frames)).toEqual(["the app says: Service Unavailable"]);
    // Once, with the object the provider threw.
    const seen = await think.chatErrorsForTest();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      error: "Service Unavailable",
      thrown: true
    });
  }, 30_000);

  it("tells a tab, live and on resume, what onChatError returned for a context overflow recovery did not fix", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.classifyErrorsAsForTest("context_overflow");
    await think.rewordErrorsForTest();
    await think.failWithProvider503ForTest(1, "prompt is too long");
    const first = await open(name);
    ask(first.ws, "req-overflow");
    await vi.waitFor(() => expect(ended(first.frames)).not.toEqual([]), {
      timeout: 5000,
      interval: 20
    });
    expect(bodies(first.frames)).toEqual(["the app says: prompt is too long"]);

    const second = await open(name);
    second.ws.send(
      JSON.stringify({
        type: "cf_agent_stream_resume_request",
        probeId: "probe-overflow",
        requestIds: ["req-overflow"]
      })
    );
    await vi.waitFor(
      () =>
        expect(
          second.frames.some((f) => f.type === "cf_agent_stream_resuming")
        ).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    const resuming = second.frames.find(
      (f) => f.type === "cf_agent_stream_resuming"
    )!;
    second.ws.send(
      JSON.stringify({ type: "cf_agent_stream_resume_ack", id: resuming.id })
    );
    await vi.waitFor(() => expect(bodies(second.frames)).not.toEqual([]), {
      timeout: 5000,
      interval: 20
    });
    expect(bodies(second.frames)).toEqual(["the app says: prompt is too long"]);
    // Once, classified, after the turn's end too.
    expect(await think.idleForTest()).toBe(true);
    const seen = await think.chatErrorsForTest();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      error: "prompt is too long",
      stage: "stream",
      messagesPersisted: true,
      classification: "context_overflow"
    });
  });

  it("still tells a chat() caller of the failure when onChatError's text reads like a stop", async () => {
    const think = await agent(crypto.randomUUID());
    await think.classifyErrorsAsForTest("fatal");
    await think.rewordErrorsForTest("aborted");
    await think.failWithProvider503ForTest(1);
    expect(await think.chatOutcomesForTest("charge 5")).toEqual([
      "start",
      "error"
    ]);
  });

  it("has stored the partial reply by the time onChatError runs", async () => {
    const think = await agent(crypto.randomUUID());
    await think.classifyErrorsAsForTest("fatal");
    await think.rewordErrorsForTest();
    await think.breakMidwayForTest(1, "in band");
    expect(await think.chatOutcomesForTest("break midway")).toEqual([
      "start",
      "error"
    ]);
    expect(await think.assistantTextsAtChatErrorForTest()).toEqual(["half"]);
  });
});

describe("Think: a new turn whose message carries an id the conversation already holds", () => {
  const ways = ["chat", "saveMessages", "submitMessages", "a tab"] as const;
  const places = [
    // Older than what a restarted agent hydrates.
    { which: "its first message, older than the hydrated window", at: 0 },
    // In the window, with messages after it.
    { which: "a message in the window that is not the latest", at: -4 }
  ] as const;

  /** Ask under `id`, by `way`, and wait for the turn to end. */
  async function ask(
    way: (typeof ways)[number],
    think: ActionsStub,
    name: string,
    id: string
  ) {
    if (way !== "a tab") {
      await think.askUnderIdForTest(way, id, "just talk, rewritten");
      return;
    }
    const res = await exports.default.fetch(
      `http://example.com/agents/think-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    onTestFinished(() => ws.close());
    let done = false;
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        id?: string;
        done?: boolean;
      };
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.id === "req-reused" &&
        frame.done
      ) {
        done = true;
      }
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-reused",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id,
                role: "user",
                parts: [{ type: "text", text: "just talk, rewritten" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(() => expect(done).toBe(true), {
      timeout: 5000,
      interval: 20
    });
  }

  for (const place of places) {
    it.each(ways)(
      `by %s, under the id of ${place.which}: nothing leaves the conversation, the stored message stands (a tab's copy updates it in place), and the reply comes at its end`,
      async (way) => {
        const name = crypto.randomUUID();
        const think = await agent(name);
        for (const turn of ["one", "two", "three", "four", "five"]) {
          await think.say(`just talk, ${turn}`);
        }
        await think.hydrationBudgetForTest(1);
        await think.resetForTest().catch(() => {});
        const restarted = await agent(name);
        const before = await restarted.storedMessagesForTest();
        expect(before).toHaveLength(10);
        const reused = before.at(place.at);
        expect(reused?.role).toBe("user");
        // The window a restarted agent holds: without the first message.
        expect(
          (await restarted.messagesForTest()).some(
            (message) => message.id === before[0].id
          )
        ).toBe(false);

        await ask(way, restarted, name, reused?.id ?? "");
        await vi.waitFor(
          async () => expect(await restarted.idleForTest()).toBe(true),
          { timeout: 5000, interval: 20 }
        );

        const after = await restarted.storedMessagesForTest();
        // Every message the conversation held is still in it, in order.
        // A programmatic message leaves the stored one as it was; a tab's
        // copy of a message is taken as that message's content, in place
        // (think@0.24.0 upserts what a tab sends).
        expect(after.slice(0, before.length)).toEqual(
          way === "a tab"
            ? before.map((message) =>
                message.id === reused?.id
                  ? { ...message, text: "just talk, rewritten" }
                  : message
              )
            : before
        );
        // The turn was answered, at the end of the conversation.
        expect(
          after.slice(before.length).map((message) => message.role)
        ).toEqual(["assistant"]);
      }
    );
  }
});

describe("Think: the telemetry a turn asks for in beforeTurn", () => {
  it.each(["telemetry", "experimental_telemetry"] as const)(
    "reaches the model call when beforeTurn returns it as %s: the app's integration hears the call start under the app's function id",
    async (spelling) => {
      const think = await agent();
      await think.askForTelemetryForTest(spelling);
      await think.say("just talk");
      expect(await think.lastText()).toBe("ok");
      expect(await think.telemetryStartsForTest()).toEqual(["billing-turn"]);
    }
  );
});

describe("Think: what the app's hooks are told when a reply is given up", () => {
  const SORRY = "Sorry, try again later.";

  async function givingUpAfterTwo() {
    const think = await getAgentByName(
      env.ThinkActionsAgent,
      `give-up-${crypto.randomUUID()}`
    );
    await think.classifyErrorsAsForTest("transient");
    await think.giveUpAfterForTest(2, SORRY);
    return think;
  }

  // think@0.24.0 gave a reply up out of band: the tab got the configured
  // `terminalMessage`, `onExhausted` the reason, and neither hook below was
  // called. Here both are, as for any failed turn, and what they are told
  // is what went wrong, never the harness's own word for it.
  it("says the provider's error, as the object it threw, when every attempt failed with it", async () => {
    const think = await givingUpAfterTwo();
    await think.failWithProvider503ForTest(50);
    await think.saveForTest("just talk");
    await think.failWithProvider503ForTest(0);

    expect(await think.chatErrorsForTest()).toEqual([
      // The status is on the object the provider's client threw: the
      // hook was handed that object, not an error made from its text.
      expect.objectContaining({ error: "Service Unavailable", statusCode: 503 })
    ]);
    expect(await think.chatResponsesForTest()).toEqual([
      { status: "error", error: "Service Unavailable" }
    ]);
  });

  it("says the provider's error when the object that gives the reply up is not the one that saw the calls fail", async () => {
    const name = `give-up-${crypto.randomUUID()}`;
    const think = await getAgentByName(env.ThinkActionsAgent, name);
    // The object is reset once, inside `onExhausted`: the give-up is made
    // again by an object that made no model call. Its settings are stored,
    // so that object has them from its start.
    await think.giveUpAcrossAResetForTest(2, SORRY);
    await think.failWithProvider503ForTest(50);
    onTestFinished(async () => {
      // The failing provider is shared by every object in the test Worker.
      // It is turned off through another object: this test's own may be
      // in the middle of its reset, and a cleanup that throws would leave
      // the provider failing for the tests that follow.
      const other = await getAgentByName(
        env.ThinkActionsAgent,
        `give-up-cleanup-${crypto.randomUUID()}`
      );
      await other.failWithProvider503ForTest(0);
    });
    await think.submitForTest("just talk").catch(() => undefined);

    const responses = async () => {
      const woken = await getAgentByName(env.ThinkActionsAgent, name);
      return {
        reset: await woken.resetAtGiveUpDoneForTest(),
        responses: await woken.chatResponsesForTest(),
        errors: await woken.chatErrorsForTest()
      };
    };
    await vi.waitFor(
      async () => expect((await responses()).responses).toHaveLength(1),
      // Two failed attempts, a reset and the give-up made again: 8 s ran
      // out on a loaded runner with the hook told half a second later.
      { timeout: 30_000, interval: 50 }
    );
    const told = await responses();
    // The hooks ran in the object that started after the reset.
    expect(told.reset).toBe(true);
    expect(told.responses).toEqual([
      { status: "error", error: "Service Unavailable" }
    ]);
    expect(told.errors).toEqual([
      expect.objectContaining({ error: "Service Unavailable" })
    ]);
  }, 45_000);

  it("says the sentence the tab is shown when no model call failed: every attempt stalled", async () => {
    const think = await givingUpAfterTwo();
    await think.staySilentForTest(50, 50);
    await think.saveForTest("just talk");
    await think.staySilentForTest(0, 0);

    expect(await think.chatErrorsForTest()).toEqual([
      expect.objectContaining({ error: SORRY, thrown: false })
    ]);
    expect(await think.chatResponsesForTest()).toEqual([
      { status: "error", error: SORRY }
    ]);
  });

  it("says the sentence, not an earlier attempt's failure, when the last attempt stalled", async () => {
    const think = await givingUpAfterTwo();
    // The first call fails with the provider's 503; the ones after it say
    // nothing.
    await think.failWithProvider503ForTest(1);
    await think.staySilentForTest(50, 50);
    await think.saveForTest("just talk");
    await think.staySilentForTest(0, 0);

    expect(await think.chatResponsesForTest()).toEqual([
      { status: "error", error: SORRY }
    ]);
  });

  it("reports a given-up submission with the same text, never the word 'interrupted'", async () => {
    const think = await givingUpAfterTwo();
    await think.failWithProvider503ForTest(50);
    const failed = await think.submissionErrorForTest("just talk");
    await think.failWithProvider503ForTest(0);
    expect(failed).toBe("Service Unavailable");

    await think.staySilentForTest(50, 50);
    const stalled = await think.submissionErrorForTest("just talk again");
    await think.staySilentForTest(0, 0);
    expect(stalled).toBe(SORRY);
  });

  it("tells the caller of saveMessages() the same text as the hooks", async () => {
    const think = await givingUpAfterTwo();
    // Every attempt stalls, then every attempt gets the provider's 503.
    await think.staySilentForTest(50, 50);
    expect(await think.saveResultForTest("just talk")).toEqual({
      status: "error",
      error: SORRY
    });
    await think.staySilentForTest(0, 0);
    await think.failWithProvider503ForTest(50);
    expect(await think.saveResultForTest("just talk again")).toEqual({
      status: "error",
      error: "Service Unavailable"
    });
    await think.failWithProvider503ForTest(0);
    expect((await think.chatErrorsForTest()).map((seen) => seen.error)).toEqual(
      [SORRY, "Service Unavailable"]
    );
  });

  it("tells the caller of chat() the same text as the hooks, in one hook call", async () => {
    const think = await givingUpAfterTwo();
    await think.failWithProvider503ForTest(50);
    expect(await think.chatErrorTextForTest("just talk")).toBe(
      "Service Unavailable"
    );
    await think.failWithProvider503ForTest(0);
    expect(await think.chatErrorsForTest()).toEqual([
      expect.objectContaining({ error: "Service Unavailable", statusCode: 503 })
    ]);
  });

  it("tells the caller of chat() the same text for a reply asked for with no new message", async () => {
    const think = await givingUpAfterTwo();
    // A question whose reply failed for good: the history ends with it.
    await think.classifyErrorsAsForTest("fatal");
    await think.loseConnectionsForTest(1);
    expect(await think.chatErrorTextForTest("just talk")).toBe(
      "Network connection lost."
    );
    // Asked again with nothing new; every attempt gets the provider's 503.
    await think.classifyErrorsAsForTest("transient");
    await think.failWithProvider503ForTest(50);
    expect(await think.chatErrorTextForTest(null)).toBe("Service Unavailable");
    await think.failWithProvider503ForTest(0);
  });

  it("hands onChatError the provider's object when its message is longer than what the result keeps", async () => {
    const think = await givingUpAfterTwo();
    const long = `Service Unavailable: ${"x".repeat(2100)}`;
    await think.failWithProvider503ForTest(50, long);
    await think.saveForTest("just talk");
    await think.failWithProvider503ForTest(0);

    // The hook gets the object, whole; the result's text is cut.
    expect(await think.chatErrorsForTest()).toEqual([
      expect.objectContaining({ error: long, statusCode: 503 })
    ]);
    expect(await think.chatResponsesForTest()).toEqual([
      { status: "error", error: long.slice(0, 2000) }
    ]);
  });

  it("says Think's sentence for a turn cut by a reset and not taken up again", async () => {
    const name = `give-up-${crypto.randomUUID()}`;
    const think = await getAgentByName(env.ThinkActionsAgent, name);
    // The turn waits at its model call when the object is reset, and a
    // running submission of any age is too old to recover.
    await think.holdModelForTest();
    const submissionId = await think.submitForTest("just talk");
    await vi.waitFor(
      async () => expect(await think.modelEnteredForTest()).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    const before = await think.submissionsGoStaleAfterForTest(-1);
    onTestFinished(async () => {
      const again = await getAgentByName(env.ThinkActionsAgent, name);
      await again.submissionsGoStaleAfterForTest(before);
    });
    await think.resetStoredForTest().catch(() => undefined);

    const woken = await getAgentByName(env.ThinkActionsAgent, name);
    await vi.waitFor(
      async () =>
        expect((await woken.submissionForTest(submissionId)).status).toBe(
          "error"
        ),
      { timeout: 10_000, interval: 50 }
    );
    const sentence = "Submission was interrupted after messages were applied.";
    expect((await woken.submissionForTest(submissionId)).error).toBe(sentence);
    await vi.waitFor(
      async () =>
        expect(await woken.chatResponsesForTest()).toEqual([
          { status: "error", error: sentence }
        ]),
      { timeout: 5000, interval: 50 }
    );
    expect(await woken.chatErrorsForTest()).toEqual([
      expect.objectContaining({ error: sentence })
    ]);
  });
});
