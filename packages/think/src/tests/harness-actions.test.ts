import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingApproval } from "../think";

type ActionsStub = {
  say(text: string): Promise<void>;
  loseConnectionsForTest(count: number): Promise<void>;
  failWithProvider503ForTest(count: number): Promise<void>;
  modelCallsForTest(): Promise<number>;
  classifyErrorsAsForTest(
    as: "fatal" | "transient" | "rate_limit"
  ): Promise<void>;
  seedReleasedPauseForTest(amount: number): Promise<string>;
  charged(): Promise<number>;
  toolStates(): Promise<string[]>;
  lastText(): Promise<string>;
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
  holdModelForTest(): Promise<void>;
  modelEnteredForTest(): Promise<boolean>;
  releaseModelForTest(): Promise<void>;
  idleForTest(): Promise<boolean>;
  abortAllRequests(): Promise<void>;
  rejectExecution(
    executionId: string,
    reason?: string,
    options?: { autoContinue?: boolean }
  ): Promise<unknown>;
};

async function agent(name = crypto.randomUUID()): Promise<ActionsStub> {
  return (await getAgentByName(
    env.ThinkHarnessActionsAgent,
    name
  )) as unknown as ActionsStub;
}

// The failing provider is one counter shared by every object in the test
// Worker. A test that turned it on and failed before turning it off would
// leave it failing for the tests after it, so every test ends with it off:
// through an object of its own, never one a test may have left mid-reset.
afterEach(async () => {
  const other = (await getAgentByName(
    env.ThinkHarnessActionsAgent,
    "provider-off"
  )) as unknown as { failWithProvider503ForTest(count: number): Promise<void> };
  await other.failWithProvider503ForTest(0);
});

describe("Think: actions that need a human", () => {
  it("lists an approval-gated call with its descriptor, and runs it once on approve", async () => {
    const think = await agent();
    await think.say("charge 5");
    expect(await think.charged()).toBe(0);
    expect(await think.toolStates()).toEqual(["approval-requested"]);

    const pending = await think.pendingApprovals();
    expect(pending).toEqual([
      {
        executionId: expect.any(String),
        source: "action",
        descriptor: expect.objectContaining({
          toolCallId: "call-1",
          action: "charge",
          summary: "Charge the customer's card",
          input: { amount: 5 },
          permissions: ["billing:charge"],
          risk: "high",
          kind: "approval-gated"
        })
      }
    ]);

    // As on Think: approving answers the action's outcome.
    expect(await think.approveExecution(pending[0].executionId)).toEqual({
      charged: 5
    });
    expect(await think.charged()).toBe(1);
    expect(await think.toolStates()).toEqual(["output-available"]);
    expect(await think.lastText()).toContain("charged");
    expect(await think.pendingApprovals()).toEqual([]);

    // Deciding it again finds nothing to decide, and runs nothing.
    expect(await think.approveExecution(pending[0].executionId)).toMatchObject({
      status: "error"
    });
    expect(await think.charged()).toBe(1);
  });

  it("parks a durable-pause call for approval, and reports a rejection without running it", async () => {
    const think = await agent();
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    expect(pending.descriptor).toMatchObject({
      action: "pauseCharge",
      summary: "Charge the card after a human approves",
      kind: "durable-pause"
    });

    expect(
      await think.rejectExecution(pending.executionId, "too much")
    ).toEqual({
      status: "rejected",
      executionId: pending.executionId,
      action: "pauseCharge",
      reason: "too much"
    });
    expect(await think.charged()).toBe(0);
    // As on Think: the rejection is the paused call's output.
    expect(await think.toolStates()).toEqual(["output-available"]);
    expect(await think.pendingApprovals()).toEqual([]);
  });

  it("answers an approved action's output even when the reply after it fails", async () => {
    const think = await agent();
    await think.say("charge 5 then fail");
    const [pending] = await think.pendingApprovals();

    expect(await think.approveExecution(pending.executionId)).toEqual({
      charged: 5
    });
    expect(await think.charged()).toBe(1);
  });

  it("answers both racing decisions with what the harness applied", async () => {
    const think = await agent();
    await think.say("charge 7");
    const [pending] = await think.pendingApprovals();

    const [approved, rejected] = await Promise.all([
      think.approveExecution(pending.executionId),
      think.rejectExecution(pending.executionId, "too late")
    ]);

    const ran = (await think.charged()) === 1;
    const answers = [approved, rejected].map((answer) =>
      (answer as { status?: string }).status === "rejected"
        ? "rejected"
        : (answer as { charged?: number }).charged !== undefined
          ? "ran"
          : "other"
    );
    // Neither answer contradicts what happened to the call, and at least
    // one states it.
    expect(answers).not.toContain(ran ? "rejected" : "ran");
    expect(answers).toContain(ran ? "ran" : "rejected");
  });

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

  it("lists the same descriptor after a restart, from the action and its input", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("charge 5");
    const [before] = await think.pendingApprovals();
    // A fresh isolate has no descriptors in memory: listing computes them.
    await think.resetForTest().catch(() => {});
    const fresh = await agent(name);
    const [after] = await fresh.pendingApprovals();
    // The same, except the asking turn's id, which only memory knew.
    expect(before.descriptor.requestId).not.toBe("");
    expect({
      ...after,
      descriptor: { ...after.descriptor, requestId: "" }
    }).toEqual({
      ...before,
      descriptor: { ...before.descriptor, requestId: "" }
    });
    await fresh.approveExecution(after.executionId);
    expect(await fresh.charged()).toBe(1);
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

  it("asks the turn's grant again for a call approved after a restart", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("charge 5");
    const [pending] = await think.pendingApprovals();
    // The grant is withdrawn while the call waits, then the object restarts.
    await think.grantForTest([]);
    await think.resetForTest().catch(() => {});
    const fresh = await agent(name);
    await fresh.approveExecution(pending.executionId);
    expect(await fresh.charged()).toBe(0);
    expect(await fresh.toolOutputs()).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ name: "ActionAuthorizationError" })
      })
    ]);
  });

  it("runs a call approved after a restart when getModel() fails and the grant does not read the model", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("charge 5");
    const [pending] = await think.pendingApprovals();
    await think.failModelForTest();
    await think.resetForTest().catch(() => {});
    const fresh = await agent(name);
    expect(await fresh.approveExecution(pending.executionId)).toEqual({
      charged: 5
    });
    expect(await fresh.charged()).toBe(1);
    // The grant of the resumed turn is told what resumed it, with a signal.
    expect(await fresh.grantContext()).toEqual({
      trigger: "auto-continuation",
      hasSignal: true
    });
  });

  it("gives a grant an aborted signal when its operation was stopped while getModel() ran", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("charge 5");
    const [pending] = await think.pendingApprovals();
    await think.resetForTest().catch(() => {});
    const fresh = await agent(name);
    await fresh.holdModelForTest();
    const approved = fresh.approveExecution(pending.executionId);
    await vi.waitFor(async () =>
      expect(await fresh.modelEnteredForTest()).toBe(true)
    );
    await fresh.abortAllRequests();
    // The stop has settled the operation before the grant is prepared.
    await vi.waitFor(async () => expect(await fresh.idleForTest()).toBe(true));
    await fresh.releaseModelForTest();
    await approved;
    expect(await fresh.grantContext()).toMatchObject({
      hasSignal: true,
      aborted: true
    });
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

  it("does not run an approved action whose input beforeToolCall changed", async () => {
    const think = await agent();
    await think.say("charge 5");
    const [pending] = await think.pendingApprovals();
    await think.rewriteForTest(500);
    await think.approveExecution(pending.executionId);
    expect(await think.charged()).toBe(0);
    expect(await think.toolOutputs()).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ name: "ActionApprovalInputError" })
      })
    ]);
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

  it("answers the approval methods over a tab's RPC", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("charge 5");
    const res = await exports.default.fetch(
      `http://example.com/agents/think-harness-actions-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const call = (method: string, args: unknown[]) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = crypto.randomUUID();
        ws.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as Record<
            string,
            unknown
          >;
          if (frame.type === "rpc" && frame.id === id) resolve(frame);
        });
        ws.send(JSON.stringify({ type: "rpc", id, method, args }));
      });
    const listed = await call("pendingApprovals", []);
    expect(listed.success).toBe(true);
    const [pending] = listed.result as PendingApproval[];
    const approved = await call("approveExecution", [pending.executionId]);
    expect(approved).toMatchObject({ success: true, result: { charged: 5 } });
    ws.close();
  });

  it("deletes settled ledger rows past their retention at start", async () => {
    const name = crypto.randomUUID();
    const think = await agent(name);
    await think.say("charge 5");
    const [pending] = await think.pendingApprovals();
    await think.approveExecution(pending.executionId);
    expect(await think.ledgerRowsForTest()).toBe(1);
    await think.sweepSettledForTest();
    await think.resetForTest().catch(() => {});
    const fresh = await agent(name);
    await fresh.pendingApprovals();
    expect(await fresh.ledgerRowsForTest()).toBe(0);
  });

  it("keeps the reply attachments an action recorded in its turn", async () => {
    const think = await agent();
    await think.say("send a receipt for 5");
    expect(await think.attachmentsForTest()).toEqual([
      { type: "receipt", amount: 5 }
    ]);
    expect(await think.attachmentsForTest("another-turn")).toEqual([]);
  });
});

describe("Think: a lost connection to the model", () => {
  it("tries the turn again when classifyChatError says nothing", async () => {
    const stub = await agent();
    await stub.loseConnectionsForTest(1);
    const before = await stub.modelCallsForTest();
    await stub.say("send a receipt");
    expect(await stub.lastText()).toMatch(/^got /);
    // The lost call, then the receipt call and the reply after it.
    expect((await stub.modelCallsForTest()) - before).toBe(3);
  });

  for (const as of ["transient", "rate_limit"] as const) {
    it(`tries the turn again when classifyChatError says ${as}`, async () => {
      const stub = await agent();
      await stub.classifyErrorsAsForTest(as);
      await stub.loseConnectionsForTest(1);
      const before = await stub.modelCallsForTest();
      await stub.say("send a receipt");
      expect(await stub.lastText()).toMatch(/^got /);
      expect((await stub.modelCallsForTest()) - before).toBe(3);
    });
  }

  it("tries the turn again after the provider's 503 when classifyChatError says nothing", async () => {
    const stub = await agent();
    await stub.failWithProvider503ForTest(1);
    const before = await stub.modelCallsForTest();
    await stub.say("send a receipt");
    expect(await stub.lastText()).toMatch(/^got /);
    expect((await stub.modelCallsForTest()) - before).toBe(3);
  });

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
