import { describe, expect, it, onTestFinished, vi } from "vitest";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import type { UIMessage } from "ai";
import { z } from "zod";
import { action, Think } from "../think";

/** The released Think class is the one under test (not the harness-backed). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

const MSG_CHAT_RESPONSE = "cf_agent_use_chat_response";
const MSG_TOOL_RESULT = "cf_agent_tool_result";

async function freshPauseAgent(name: string) {
  return getAgentByName(env.ThinkToolsTestAgent, name);
}

async function connectWS(room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-tools-test-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  return ws;
}

/** Chat response frames the connection receives from now on. */
function collectChatResponses(ws: WebSocket): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  ws.addEventListener("message", (event: MessageEvent) => {
    try {
      const frame = JSON.parse(event.data as string) as Record<string, unknown>;
      if (frame.type === MSG_CHAT_RESPONSE) frames.push(frame);
    } catch {
      // ignore non-JSON frames
    }
  });
  return frames;
}

type PausedOutput = {
  status?: string;
  executionId?: string;
  action?: string;
  message?: string;
  reason?: string;
  error?: string;
};

describe("durable-pause actions", () => {
  it("parks for approval without running the side effect", async () => {
    const agent = await freshPauseAgent(`dp-park-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();

    const output = (await agent.parkDurablePauseForTest(
      "hello"
    )) as PausedOutput;

    expect(output.status).toBe("paused");
    expect(output.executionId).toMatch(/^actpause_/);
    expect(output.action).toBe("pauseAction");
    // The rich descriptor must NOT leak into the model-visible output.
    expect(output).not.toHaveProperty("descriptor");
    expect(output).not.toHaveProperty("permissions");

    expect(await agent.getDurablePauseExecCount()).toBe(0);

    const pending = await agent.listActionPendingForTest();
    expect(pending).toHaveLength(1);
    expect(pending[0].action_name).toBe("pauseAction");
    expect(pending[0].execution_id).toBe(output.executionId);
    expect(pending[0].descriptor_json).toBeTruthy();
  });

  it("lists the parked action via pendingApprovals with its descriptor", async () => {
    const agent = await freshPauseAgent(`dp-list-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const output = (await agent.parkDurablePauseForTest("hi")) as PausedOutput;

    const approvals = JSON.parse(
      await agent.pendingApprovalsForTest()
    ) as Array<{
      executionId: string;
      source: string;
      descriptor: Record<string, unknown>;
    }>;
    expect(approvals).toHaveLength(1);
    expect(approvals[0].executionId).toBe(output.executionId);
    expect(approvals[0].source).toBe("action");
    const descriptor = approvals[0].descriptor;
    expect(descriptor.action).toBe("pauseAction");
    expect(descriptor.summary).toBe("Approve pause action");
    expect(descriptor.kind).toBe("durable-pause");
    expect(descriptor.risk).toBe("high");
    expect(descriptor.permissions).toEqual(["pause:run"]);
    expect(descriptor.input).toEqual({ message: "hi" });
  });

  it("runs the action exactly once on approve and clears the pending row", async () => {
    const agent = await freshPauseAgent(`dp-approve-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const parked = (await agent.parkDurablePauseForTest(
      "world"
    )) as PausedOutput;

    const result = await agent.approveExecutionForTest(
      parked.executionId ?? ""
    );

    expect(result).toBe("paused-exec: world");
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(await agent.listActionPendingForTest()).toHaveLength(0);
  });

  it("rejects without running the action and clears the pending row", async () => {
    const agent = await freshPauseAgent(`dp-reject-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const parked = (await agent.parkDurablePauseForTest(
      "nope"
    )) as PausedOutput;

    const result = (await agent.rejectExecutionForTest(
      parked.executionId ?? "",
      "not now"
    )) as PausedOutput;

    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("not now");
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await agent.listActionPendingForTest()).toHaveLength(0);
  });

  it("errors on a second approve and never double-executes (claim-by-delete)", async () => {
    const agent = await freshPauseAgent(`dp-double-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const parked = (await agent.parkDurablePauseForTest(
      "once"
    )) as PausedOutput;
    const id = parked.executionId ?? "";

    const first = await agent.approveExecutionForTest(id);
    const second = (await agent.approveExecutionForTest(id)) as PausedOutput;

    expect(first).toBe("paused-exec: once");
    expect(second.status).toBe("error");
    expect(second.error).toMatch(/no longer pending/);
    expect(await agent.getDurablePauseExecCount()).toBe(1);
  });

  it("errors on approve-after-reject", async () => {
    const agent = await freshPauseAgent(`dp-rejapp-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const parked = (await agent.parkDurablePauseForTest("x")) as PausedOutput;
    const id = parked.executionId ?? "";

    await agent.rejectExecutionForTest(id);
    const approve = (await agent.approveExecutionForTest(id)) as PausedOutput;

    expect(approve.status).toBe("error");
    expect(await agent.getDurablePauseExecCount()).toBe(0);
  });

  it("picks a single winner under concurrent approves", async () => {
    const agent = await freshPauseAgent(`dp-race-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const parked = (await agent.parkDurablePauseForTest(
      "race"
    )) as PausedOutput;

    const [a, b] = (await agent.approveExecutionTwiceForTest(
      parked.executionId ?? ""
    )) as PausedOutput[];

    const outcomes = [a, b];
    const succeeded = outcomes.filter(
      (o) => o === ("paused-exec: race" as unknown)
    );
    const errored = outcomes.filter(
      (o) => (o as PausedOutput)?.status === "error"
    );
    expect(succeeded).toHaveLength(1);
    expect(errored).toHaveLength(1);
    expect(await agent.getDurablePauseExecCount()).toBe(1);
  });

  it("runs an approved action with its whole timeout, however long its approval predicate takes", async () => {
    const agent = await freshPauseAgent(`dp-slow-pred-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest({ approval: "slow-predicate" });
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const [pending] = JSON.parse(
      await agent.pendingApprovalsForTest()
    ) as Array<{
      executionId: string;
    }>;
    // The predicate (60 ms) is slower than the action's timeout (20 ms):
    // it does not use up the action's time.
    expect(await agent.approveExecutionForTest(pending.executionId)).toBe(
      "paused-exec: hello"
    );
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    // It ran within its time, not past a deadline already spent.
    expect(await agent.durablePauseSignalAbortedAtRunForTest()).toBe(false);
  });

  it("runs inline (no park) when the approval predicate returns false", async () => {
    const agent = await freshPauseAgent(`dp-inline-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest({ approval: "predicate-hello" });

    // message !== "hello" → predicate false → inline execution, no park.
    const output = await agent.parkDurablePauseForTest("other");

    expect(output).toBe("paused-exec: other");
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(await agent.listActionPendingForTest()).toHaveLength(0);
  });

  it("parks when the approval predicate returns true", async () => {
    const agent = await freshPauseAgent(`dp-predtrue-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest({ approval: "predicate-hello" });

    const output = (await agent.parkDurablePauseForTest(
      "hello"
    )) as PausedOutput;

    expect(output.status).toBe("paused");
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await agent.listActionPendingForTest()).toHaveLength(1);
  });

  it("returns a structured error when the action was removed before approve", async () => {
    const agent = await freshPauseAgent(`dp-removed-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    // Parked from a turn, found as an app finds it.
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const [parked] = await pendingOf(agent);

    await agent.removeDurablePauseActionForTest();
    const result = (await agent.approveExecutionForTest(
      parked.execution_id
    )) as PausedOutput;

    expect(result.status).toBe("error");
    expect(result.error).toMatch(/no longer registered/);
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    // The approval was consumed (claim-by-delete) even though it couldn't run.
    expect(await pendingOf(agent)).toHaveLength(0);
  });

  it("does not double-execute across a duplicate approve when idempotency-keyed", async () => {
    const agent = await freshPauseAgent(`dp-idem-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest({ idempotencyKey: "dp-key" });
    const parked = (await agent.parkDurablePauseForTest(
      "keyed"
    )) as PausedOutput;

    const first = await agent.approveExecutionForTest(parked.executionId ?? "");
    expect(first).toBe("paused-exec: keyed");

    // Park + approve a SECOND time with the same idempotency key: the ledger
    // replays the settled result rather than re-running the side effect.
    const parked2 = (await agent.parkDurablePauseForTest(
      "keyed"
    )) as PausedOutput;
    const second = await agent.approveExecutionForTest(
      parked2.executionId ?? ""
    );

    expect(second).toBe("paused-exec: keyed");
    expect(await agent.getDurablePauseExecCount()).toBe(1);
  });

  it("keeps a parked approval an earlier version stored approvable", async () => {
    const agent = await freshPauseAgent(`dp-legacy-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    await agent.insertLegacyActionPendingRowForTest({
      executionId: "actpause_legacy",
      message: "old"
    });

    expect(await agent.migrateLegacyPauseRecordsForTest()).toBe(false);

    const approvals = JSON.parse(
      await agent.pendingApprovalsForTest()
    ) as Array<{
      executionId: string;
      descriptor: { summary: string };
    }>;
    expect(approvals).toMatchObject([
      {
        executionId: "actpause_legacy",
        descriptor: { summary: "Approve pause action" }
      }
    ]);
    await expect(
      agent.approveExecutionForTest("actpause_legacy")
    ).resolves.toBe("paused-exec: old");
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    await expect(
      agent.approveExecutionForTest("actpause_legacy")
    ).resolves.toMatchObject({ status: "error" });
  });

  it("keeps a parked approval's JSON null input when it moves forward", async () => {
    const agent = await freshPauseAgent(
      `dp-legacy-null-${crypto.randomUUID()}`
    );
    await agent.insertLegacyActionPendingRowForTest({
      executionId: "actpause_null",
      message: "unused",
      inputJson: "null"
    });

    await agent.migrateLegacyPauseRecordsForTest();

    const [pending] = await agent.listActionPendingForTest();
    expect(pending.input_json).toBe("null");
  });

  it("lists and finds every parked approval, past the first hundred", async () => {
    const agent = await freshPauseAgent(`dp-many-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    let newest = "";
    for (let i = 0; i < 101; i++) {
      newest =
        ((await agent.parkDurablePauseForTest(`m${i}`)) as PausedOutput)
          .executionId ?? "";
    }

    const all = JSON.parse(await agent.pendingApprovalsForTest()) as unknown[];
    expect(all).toHaveLength(101);
    const one = JSON.parse(
      await agent.pendingApprovalsForTest(newest)
    ) as Array<{ executionId: string }>;
    expect(one.map((approval) => approval.executionId)).toEqual([newest]);
  });

  it("keeps a resolved pause an earlier version had not written yet", async () => {
    const agent = await freshPauseAgent(`dp-legacy-kv-${crypto.randomUUID()}`);
    await agent.insertLegacyDeferredPauseForTest({
      toolCallId: "tc-old",
      executionId: "actpause_old",
      output: "paused-exec: old"
    });

    await agent.migrateLegacyPauseRecordsForTest();

    expect(await agent.listDeferredResolvedPausesForTest()).toEqual([
      { toolCallId: "tc-old", executionId: "actpause_old" }
    ]);
  });

  it("sweeps abandoned pending rows past the TTL but keeps fresh ones", async () => {
    const agent = await freshPauseAgent(`dp-sweep-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const stale = (await agent.parkDurablePauseForTest(
      "stale"
    )) as PausedOutput;
    const fresh = (await agent.parkDurablePauseForTest(
      "fresh"
    )) as PausedOutput;

    await agent.setActionPendingApprovalTtlForTest(60_000);
    await agent.backdateActionPendingForTest(
      stale.executionId ?? "",
      Date.now() - 120_000
    );

    const { swept } = await agent.sweepActionPendingApprovalsForTest();
    expect(swept).toBe(1);

    const remaining = await agent.listActionPendingForTest();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].execution_id).toBe(fresh.executionId);
  });
});

describe("durable-pause actions in a facet", () => {
  it("parks, approves once, replays a keyed effect and finishes a reset-cut decision", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      `dp-facet-${crypto.randomUUID()}`
    );
    const result = await parent.durablePauseInFacetForTest();
    expect(result).toEqual({
      first: "paused-exec: facet",
      second: "paused-exec: facet",
      execCountAfterApprovals: 1,
      execCountAfterReplay: 2,
      decisionLeft: false
    });
  });
});

/**
 * The parked calls an app lists (`pendingApprovals()`), by the id it decides
 * them with; the shape the class's own pending rows had, so the assertions
 * read the same.
 */
async function pendingOf(agent: {
  pendingApprovals(): Promise<unknown>;
}): Promise<Array<{ execution_id: string }>> {
  const pending = (await agent.pendingApprovals()) as Array<{
    executionId: string;
  }>;
  return pending.map((entry) => ({ execution_id: entry.executionId }));
}

describe("durable-pause actions (turn-driven, connection-less)", () => {
  it("attaches the descriptor to the paused part and continues with no open connection on approve", async () => {
    const agent = await freshPauseAgent(`dp-turn-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();

    // Drive a real (connection-less) turn: the model calls the durable-pause
    // action, which parks.
    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);

    expect(await agent.getDurablePauseExecCount()).toBe(0);
    const pending = await pendingOf(agent);
    expect(pending).toHaveLength(1);
    const executionId = pending[0].execution_id;

    // The paused tool part carries the approval descriptor (single source);
    // the model-visible output stays minimal.
    const findPart = (messages: UIMessage[]) =>
      messages
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            "toolCallId" in part &&
            (part as Record<string, unknown>).toolCallId === "dp1"
        ) as Record<string, unknown> | undefined;

    let messages = (await agent.getStoredMessages()) as UIMessage[];
    const pausedPart = findPart(messages);
    expect(pausedPart?.state).toBe("output-available");
    // The descriptor rides on a sibling field (not `part.approval`, which the
    // AI SDK reserves for live approval requests).
    expect(pausedPart?.approvalDescriptor).toMatchObject({
      action: "pauseAction",
      kind: "durable-pause",
      summary: "Approve pause action",
      risk: "high",
      permissions: ["pause:run"]
    });
    expect(pausedPart?.output).toMatchObject({ status: "paused" });
    expect(pausedPart?.output).not.toHaveProperty("permissions");

    const assistantTexts = (msgs: UIMessage[]) =>
      msgs
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.parts)
        .flatMap((part) => (part.type === "text" ? [part.text] : []));
    expect(assistantTexts(messages)).not.toContain("acknowledged");

    // Approve with NO open connection → must still run + continue the model.
    const approved = await agent.approveExecutionForTest(executionId);
    expect(approved).toBe("paused-exec: hello");
    expect(await agent.getDurablePauseExecCount()).toBe(1);

    // Output replacement is applied synchronously within approve.
    messages = (await agent.getStoredMessages()) as UIMessage[];
    expect(findPart(messages)?.output).toBe("paused-exec: hello");

    // The connection-independent continuation runs async (fire-and-forget):
    // wait for the model to produce new assistant text off the resolved result.
    await vi.waitFor(
      async () => {
        const latest = (await agent.getStoredMessages()) as UIMessage[];
        expect(assistantTexts(latest)).toContain("acknowledged");
      },
      { timeout: 5000, interval: 50 }
    );

    expect(await pendingOf(agent)).toHaveLength(0);
  });

  it("reports a connection-less continuation that fails before streaming (#2381)", async () => {
    const agent = await freshPauseAgent(`dp-fail-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();

    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);
    const [pending] = await pendingOf(agent);

    await agent.failContinuationBeforeStreamForTest();
    await agent.approveExecutionForTest(pending.execution_id);

    await vi.waitFor(
      async () => {
        expect((await agent.getResponseStatusesForTest()).at(-1)).toEqual({
          status: "error",
          continuation: true,
          error: "continuation failed before streaming"
        });
      },
      { timeout: 5000, interval: 50 }
    );
  });

  it("labels orphaned durable-pause outcomes without re-invoking the action", async () => {
    const agent = await freshPauseAgent(`dp-orphan-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();

    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);

    const pending = await pendingOf(agent);
    expect(pending).toHaveLength(1);
    const executionId = pending[0].execution_id;
    await agent.stripDurablePausePartsForTest();

    const messagesBefore = (await agent.getStoredMessages()) as UIMessage[];
    const textPartsBefore = messagesBefore
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "text").length;

    const rejected = (await agent.rejectExecutionForTest(
      executionId,
      "not now"
    )) as PausedOutput;
    expect(rejected.status).toBe("rejected");

    await vi.waitFor(
      async () => {
        const messages = (await agent.getStoredMessages()) as UIMessage[];
        const note = messages.find((message) =>
          message.id.startsWith(`exec-outcome-${executionId}-`)
        );
        const noteText = note?.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        expect(note?.role).toBe("system");
        expect(noteText).toContain("[durable action]");
        expect(noteText).not.toContain("[execute tool]");
        expect(noteText).toContain('"action":"pauseAction"');

        const textPartsAfter = messages
          .filter((message) => message.role === "assistant")
          .flatMap((message) => message.parts)
          .filter((part) => part.type === "text").length;
        expect(textPartsAfter).toBeGreaterThan(textPartsBefore);
        expect(await pendingOf(agent)).toHaveLength(0);
      },
      { timeout: 5000, interval: 50 }
    );
  });

  it("rejects without starting a connection-less continuation when disabled", async () => {
    const agent = await freshPauseAgent(
      `dp-reject-pause-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();

    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);

    const pending = await pendingOf(agent);
    expect(pending).toHaveLength(1);
    const modelCallsBefore = await agent.getDurablePauseModelCallCount();

    const rejected = (await agent.rejectExecutionForTest(
      pending[0].execution_id,
      "pause here",
      { autoContinue: false }
    )) as PausedOutput;

    expect(rejected.status).toBe("rejected");
    expect(rejected.reason).toBe("pause here");
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await pendingOf(agent)).toHaveLength(0);

    expect(await agent.waitUntilStableForTest()).toBe(true);
    expect(await agent.getDurablePauseModelCallCount()).toBe(modelCallsBefore);
  });

  it("rejects without continuing on an open WebSocket connection when disabled", async () => {
    const room = `dp-reject-ws-${crypto.randomUUID()}`;
    const agent = await freshPauseAgent(room);
    await agent.useDurablePauseActionForTest();
    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);
    const [pending] = await pendingOf(agent);
    const modelCallsBefore = await agent.getDurablePauseModelCallCount();

    const ws = await connectWS(room);
    const frames = collectChatResponses(ws);
    try {
      await agent.rejectExecutionForTest(pending.execution_id, "pause here", {
        autoContinue: false
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await agent.waitUntilStableForTest()).toBe(true);

      expect(await agent.getDurablePauseModelCallCount()).toBe(
        modelCallsBefore
      );
      expect(frames).toEqual([]);
    } finally {
      ws.close();
    }
  });

  it("continues once for a sibling that opted in beside a rejection that did not", async () => {
    const room = `dp-reject-batch-${crypto.randomUUID()}`;
    const agent = await freshPauseAgent(room);
    await agent.useDurablePauseActionForTest();
    const paused = (await agent.parkDurablePauseForTest(
      "hello",
      "tc-batch-pause"
    )) as PausedOutput;
    await agent.appendMessagesForTest([
      {
        id: "u-batch",
        role: "user",
        parts: [{ type: "text", text: "do both" }]
      },
      {
        id: "a-batch",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-client_action",
            toolCallId: "tc-batch-client",
            state: "input-available",
            input: { action: "go" }
          },
          {
            type: "tool-pauseAction",
            toolCallId: "tc-batch-pause",
            state: "output-available",
            input: { message: "hello" },
            output: paused
          }
        ]
      } as UIMessage
    ]);

    const ws = await connectWS(room);
    const frames = collectChatResponses(ws);
    try {
      await agent.rejectExecutionForTest(
        paused.executionId as string,
        "not this one",
        { autoContinue: false }
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await agent.getDurablePauseModelCallCount()).toBe(0);

      ws.send(
        JSON.stringify({
          type: MSG_TOOL_RESULT,
          toolCallId: "tc-batch-client",
          toolName: "client_action",
          output: "done",
          autoContinue: true
        })
      );
      await vi.waitFor(
        () => {
          expect(frames.some((frame) => frame.done === true)).toBe(true);
        },
        { timeout: 5000, interval: 50 }
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await agent.waitUntilStableForTest()).toBe(true);

      expect(await agent.getDurablePauseModelCallCount()).toBe(1);
      expect(
        frames.filter((frame) => frame.done === true && frame.continuation)
      ).toHaveLength(1);
      const messages = (await agent.getStoredMessages()) as UIMessage[];
      const parts = messages.flatMap((message) => message.parts) as Array<
        Record<string, unknown>
      >;
      expect(
        parts.find((part) => part.toolCallId === "tc-batch-pause")?.output
      ).toMatchObject({ status: "rejected" });
      expect(
        parts.find((part) => part.toolCallId === "tc-batch-client")?.output
      ).toBe("done");
    } finally {
      ws.close();
    }
  });
});

describe("a resolved pause continues like any other result", () => {
  const movedOn: UIMessage[] = [
    {
      id: "user-next",
      role: "user",
      parts: [{ type: "text", text: "Never mind, what time is it?" }]
    },
    {
      id: "assistant-next",
      role: "assistant",
      parts: [{ type: "text", text: "It is noon." }]
    }
  ];
  const pausedOutput = (messages: UIMessage[]) =>
    (
      messages
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            "toolCallId" in part &&
            (part as Record<string, unknown>).toolCallId === "dp1"
        ) as Record<string, unknown> | undefined
    )?.output;
  const droppedFor = (room: string) => {
    const dropped: string[] = [];
    onTestFinished(
      subscribe("chat", (event) => {
        if (event.type === "chat:continuation:dropped" && event.name === room) {
          dropped.push(event.payload.reason);
        }
      })
    );
    return dropped;
  };

  // think@0.24.0 continues after every approval: a person's decision gets
  // a reply, whatever was said since.
  // The class Think on main drops this continuation; it is not shipped.
  it.skipIf(classThink)(
    "continues an approval that arrives over RPC after the conversation moved on",
    async () => {
      const room = `dp-moved-on-${crypto.randomUUID()}`;
      const dropped = droppedFor(room);
      const agent = await freshPauseAgent(room);
      await agent.useDurablePauseActionForTest();
      const first = await agent.testChat("call pauseAction");
      expect(first.done).toBe(true);
      const [pending] = await pendingOf(agent);
      // The user kept chatting while the action waited for approval.
      await agent.appendMessagesForTest(movedOn);
      const modelCallsBefore = await agent.getDurablePauseModelCallCount();

      const approved = await agent.approveExecutionForTest(
        pending.execution_id
      );
      expect(approved).toBe("paused-exec: hello");

      await vi.waitFor(
        async () =>
          expect(await agent.getDurablePauseModelCallCount()).toBe(
            modelCallsBefore + 1
          ),
        { timeout: 5000, interval: 50 }
      );
      expect(await agent.waitUntilStableForTest()).toBe(true);
      expect(dropped).toEqual([]);
      const messages = (await agent.getStoredMessages()) as UIMessage[];
      expect(pausedOutput(messages)).toBe("paused-exec: hello");
      // The later reply is not the one that paused: it stays as it was,
      // and the continuation is a message of its own after it.
      const later = messages.findIndex(
        (message) => message.id === "assistant-next"
      );
      expect(messages[later].parts).toEqual(movedOn[1].parts);
      expect(messages.slice(later + 1).map((message) => message.role)).toEqual([
        "assistant"
      ]);
    }
  );

  // The class Think on main drops this continuation; it is not shipped.
  it.skipIf(classThink)(
    "continues an approval on an open connection after the conversation moved on",
    async () => {
      const room = `dp-moved-on-ws-${crypto.randomUUID()}`;
      const dropped = droppedFor(room);
      const agent = await freshPauseAgent(room);
      await agent.useDurablePauseActionForTest();
      const first = await agent.testChat("call pauseAction");
      expect(first.done).toBe(true);
      const [pending] = await pendingOf(agent);
      await agent.appendMessagesForTest(movedOn);
      const modelCallsBefore = await agent.getDurablePauseModelCallCount();

      const ws = await connectWS(room);
      const frames = collectChatResponses(ws);
      try {
        const approved = await agent.approveExecutionForTest(
          pending.execution_id
        );
        expect(approved).toBe("paused-exec: hello");

        await vi.waitFor(
          async () =>
            expect(await agent.getDurablePauseModelCallCount()).toBe(
              modelCallsBefore + 1
            ),
          { timeout: 5000, interval: 50 }
        );
        expect(await agent.waitUntilStableForTest()).toBe(true);
        expect(dropped).toEqual([]);
        // The later reply is not the one that paused, so the model's
        // answer is a message of its own: streamed as it is stored, not
        // as a continuation of the later reply.
        const ends = frames.filter((frame) => frame.done === true);
        expect(ends).toHaveLength(1);
        expect(ends[0].continuation).toBeFalsy();
        const messages = (await agent.getStoredMessages()) as UIMessage[];
        expect(pausedOutput(messages)).toBe("paused-exec: hello");
      } finally {
        ws.close();
      }
    }
  );

  it("records the message each coalesced approval answers on the queued continuation", async () => {
    const agent = await freshPauseAgent(`dp-targets-${crypto.randomUUID()}`);
    expect(
      await agent.queueConnectionlessContinuationsForTest(["m1", "m2", "m1"])
    ).toEqual(["m1", "m2"]);
  });

  it("a queued connection-less continuation does not run once every chat was stopped", async () => {
    const agent = await freshPauseAgent(`dp-stop-${crypto.randomUUID()}`);
    expect(await agent.runConnectionlessAfterStopForTest()).toBe(false);
  });

  it("a connection-less continuation queued after a stop of every chat runs", async () => {
    const agent = await freshPauseAgent(`dp-stop-after-${crypto.randomUUID()}`);
    expect(await agent.runConnectionlessAfterStopForTest(true)).toBe(true);
  });
});

/** A Think whose actions run from real turns (agents/actions-public.ts). */
type ActionsStub = {
  say(text: string): Promise<void>;
  pendingApprovals(): Promise<Array<{ executionId: string }>>;
  approveExecution(executionId: string): Promise<unknown>;
  holdNextRunForTest(at: "before" | "after"): Promise<void>;
  holdEveryRunForTest(): Promise<void>;
  runHeldForTest(): Promise<boolean>;
  retryLeaseForTest(ms: number): Promise<void>;
  resetForTest(): Promise<void>;
  charged(): Promise<number>;
  toolOutputs(): Promise<unknown[]>;
};

async function actionsAgent(name: string): Promise<ActionsStub> {
  return (await getAgentByName(
    env.ThinkActionsAgent,
    name
  )) as unknown as ActionsStub;
}

/**
 * The outcome of an approved durable pause when a real reset cuts its
 * action off, as docs/think/actions.md ("Pending rows and the retry lease")
 * states it. A reset from outside can land only while the action runs.
 */
describe("an approved durable pause whose action a reset cuts off", () => {
  /** Park a call from a turn, approve it, and reset while its action waits. */
  async function cutOff(
    prompt: string,
    at: "before" | "after",
    setUp?: (think: ActionsStub) => Promise<void>
  ): Promise<ActionsStub> {
    const name = crypto.randomUUID();
    const think = await actionsAgent(name);
    await setUp?.(think);
    await think.say(prompt);
    const [pending] = await think.pendingApprovals();
    await think.holdNextRunForTest(at);
    void think.approveExecution(pending.executionId).catch(() => {});
    await vi.waitFor(
      async () => expect(await think.runHeldForTest()).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    await think.resetForTest().catch(() => {});
    return actionsAgent(name);
  }

  const pendingError = [
    { error: expect.objectContaining({ name: "ActionPendingError" }) }
  ];

  it("ends the call in a pending error, and does not run it again, when the reset came before the side effect", async () => {
    const restarted = await cutOff("pause and charge 5", "before");
    await vi.waitFor(
      async () => expect(await restarted.toolOutputs()).toEqual(pendingError),
      { timeout: 10_000, interval: 50 }
    );
    expect(await restarted.charged()).toBe(0);
    expect(await restarted.pendingApprovals()).toEqual([]);
  }, 20_000);

  it("ends the call in a pending error, and does not run it again, when the reset came after the side effect", async () => {
    const restarted = await cutOff("pause and charge 5", "after");
    await vi.waitFor(
      async () => expect(await restarted.toolOutputs()).toEqual(pendingError),
      { timeout: 10_000, interval: 50 }
    );
    expect(await restarted.charged()).toBe(1);
    expect(await restarted.pendingApprovals()).toEqual([]);
  }, 20_000);

  it("gives up on a keyed action whose every run a reset cuts off, after three tries", async () => {
    const name = crypto.randomUUID();
    let think = await actionsAgent(name);
    await think.retryLeaseForTest(0);
    await think.say("keyed charge 5");
    const [pending] = await think.pendingApprovals();
    await think.holdEveryRunForTest();
    void think.approveExecution(pending.executionId).catch(() => {});
    // Each try is cut off while it runs.
    for (let tries = 0; tries < 3; tries++) {
      const held = think;
      await vi.waitFor(
        async () => expect(await held.runHeldForTest()).toBe(true),
        { timeout: 5000, interval: 20 }
      );
      await held.resetForTest().catch(() => {});
      think = await actionsAgent(name);
    }
    const restarted = think;
    await vi.waitFor(
      async () =>
        expect(await restarted.toolOutputs()).toEqual([
          expect.objectContaining({
            status: "error",
            error: expect.stringContaining("3 tries")
          })
        ]),
      { timeout: 10_000, interval: 50 }
    );
    expect(await restarted.charged()).toBe(0);
    expect(await restarted.pendingApprovals()).toEqual([]);
  }, 60_000);

  it("runs a keyed action again once its retry lease lets it, and records its outcome", async () => {
    const restarted = await cutOff("keyed charge 5", "before", (think) =>
      think.retryLeaseForTest(0)
    );
    await vi.waitFor(
      async () =>
        expect(await restarted.toolOutputs()).toEqual([{ charged: 5 }]),
      { timeout: 10_000, interval: 50 }
    );
    expect(await restarted.charged()).toBe(1);
    expect(await restarted.pendingApprovals()).toEqual([]);
  }, 20_000);
});

describe("resolving a durable pause drops pending-state generation (#2054)", () => {
  const PENDING_REASONING = "reasoning:The action is waiting for approval.";
  const PENDING_TEXT = "text:Once approved, the change will be applied.";

  function ownerOf(messages: UIMessage[], toolCallId: string) {
    return messages.find(
      (message) =>
        message.role === "assistant" &&
        message.parts.some(
          (part) => "toolCallId" in part && part.toolCallId === toolCallId
        )
    );
  }

  /** `type:text` for each text/reasoning part after the tool call's part. */
  function generatedAfter(
    message: UIMessage | undefined,
    toolCallId: string
  ): string[] {
    const parts = message?.parts ?? [];
    const index = parts.findIndex(
      (part) => "toolCallId" in part && part.toolCallId === toolCallId
    );
    return parts
      .slice(index + 1)
      .flatMap((part) =>
        part.type === "text" || part.type === "reasoning"
          ? [`${part.type}:${part.text}`]
          : []
      );
  }

  function toolOutput(message: UIMessage | undefined, toolCallId: string) {
    const part = message?.parts.find(
      (p) => "toolCallId" in p && p.toolCallId === toolCallId
    ) as { output?: unknown } | undefined;
    return part?.output;
  }

  async function parkInTurn(name: string) {
    const agent = await freshPauseAgent(`${name}-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);
    // What an app lists: the parked call and the id it decides it by.
    const [pending] = (await agent.pendingApprovals()) as Array<{
      executionId: string;
    }>;
    return { agent, executionId: pending.executionId };
  }

  async function continuationPrompt(
    agent: Awaited<ReturnType<typeof parkInTurn>>["agent"]
  ): Promise<string> {
    // Two model calls park the turn (tool call, then pending-state text);
    // the third is the continuation after the outcome.
    let prompts: string[] = [];
    await vi.waitFor(
      async () => {
        prompts = await agent.getDurablePausePromptsForTest();
        expect(prompts.length).toBeGreaterThanOrEqual(3);
      },
      { timeout: 5000, interval: 50 }
    );
    return prompts[2];
  }

  it("drops text and reasoning written after the paused part on approve", async () => {
    const { agent, executionId } = await parkInTurn("dp-stale-approve");
    const parked = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(generatedAfter(parked, "dp1")).toEqual([
      PENDING_REASONING,
      PENDING_TEXT
    ]);

    await agent.approveExecutionForTest(executionId);

    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(resolved?.id).toBe(parked?.id);
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
    // One reply is one message: a continuation may follow the outcome in
    // it; the text written while the call waited does not.
    expect(generatedAfter(resolved, "dp1")).not.toContain(PENDING_REASONING);
    expect(generatedAfter(resolved, "dp1")).not.toContain(PENDING_TEXT);

    const prompt = await continuationPrompt(agent);
    expect(prompt).toContain("paused-exec: hello");
    expect(prompt).not.toContain("Once approved");
    expect(prompt).not.toContain("waiting for approval");
  });

  it("drops text and reasoning written after the paused part on reject", async () => {
    const { agent, executionId } = await parkInTurn("dp-stale-reject");

    await agent.rejectExecutionForTest(executionId, "not now");

    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(resolved, "dp1")).toMatchObject({ status: "rejected" });
    // One reply is one message: a continuation may follow the outcome in
    // it; the text written while the call waited does not.
    expect(generatedAfter(resolved, "dp1")).not.toContain(PENDING_REASONING);
    expect(generatedAfter(resolved, "dp1")).not.toContain(PENDING_TEXT);

    const prompt = await continuationPrompt(agent);
    expect(prompt).not.toContain("Once approved");
  });

  it("keeps earlier content and later non-generated parts", async () => {
    const agent = await freshPauseAgent(`dp-stale-keep-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    const toolCallId = "tc-seeded";
    const paused = (await agent.parkDurablePauseForTest(
      "hello",
      toolCallId
    )) as PausedOutput;
    await agent.appendMessagesForTest([
      {
        id: "u-seeded",
        role: "user",
        parts: [{ type: "text", text: "do the thing" }]
      },
      {
        id: "a-seeded",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: "Checking first." },
          {
            type: "tool-pauseAction",
            toolCallId,
            state: "output-available",
            input: { message: "hello" },
            output: paused
          },
          { type: "step-start" },
          { type: "reasoning", text: "Waiting on a human." },
          { type: "text", text: "Once approved, it runs." },
          {
            type: "tool-lookup",
            toolCallId: "tc-lookup",
            state: "output-available",
            input: {},
            output: "42"
          },
          { type: "file", mediaType: "text/plain", url: "data:,42" }
        ]
      } as UIMessage
    ]);

    await agent.approveExecutionForTest(paused.executionId as string);

    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      toolCallId
    );
    expect(resolved?.parts.map((part) => part.type)).toEqual([
      "step-start",
      "text",
      "tool-pauseAction",
      "step-start",
      "tool-lookup",
      "file"
    ]);
    expect(resolved?.parts[1]).toMatchObject({ text: "Checking first." });
    expect(toolOutput(resolved, toolCallId)).toBe("paused-exec: hello");
    expect(toolOutput(resolved, "tc-lookup")).toBe("42");
  });

  it("keeps text in later steps that answer other tools", async () => {
    const agent = await freshPauseAgent(
      `dp-stale-steps-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.holdConnectionlessContinuationForTest();
    const toolCallId = "tc-seeded-steps";
    const paused = (await agent.parkDurablePauseForTest(
      "hello",
      toolCallId
    )) as PausedOutput;
    await agent.appendMessagesForTest([
      {
        id: "u-seeded-steps",
        role: "user",
        parts: [{ type: "text", text: "do the thing" }]
      },
      {
        id: "a-seeded-steps",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-pauseAction",
            toolCallId,
            state: "output-available",
            input: { message: "hello" },
            output: paused
          },
          { type: "step-start" },
          { type: "text", text: "Once approved, it runs." },
          {
            type: "tool-lookup",
            toolCallId: "tc-lookup-steps",
            state: "output-available",
            input: {},
            output: "42"
          },
          { type: "step-start" },
          { type: "reasoning", text: "The lookup finished." },
          { type: "text", text: "The lookup returned 42." }
        ]
      } as UIMessage
    ]);

    await agent.approveExecutionForTest(paused.executionId as string);

    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      toolCallId
    );
    expect(generatedAfter(resolved, toolCallId)).toEqual([
      "reasoning:The lookup finished.",
      "text:The lookup returned 42."
    ]);
    expect(toolOutput(resolved, toolCallId)).toBe("paused-exec: hello");
  });

  it("drops the generation once the parking turn ends when rejected mid-stream without continuing", async () => {
    const agent = await freshPauseAgent(
      `dp-stale-live-reject-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.rejectParkedInNextStepForTest({ autoContinue: false });

    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);

    await vi.waitFor(
      async () => {
        const resolved = ownerOf(
          (await agent.getStoredMessages()) as UIMessage[],
          "dp1"
        );
        expect(toolOutput(resolved, "dp1")).toMatchObject({
          status: "rejected"
        });
        expect(generatedAfter(resolved, "dp1")).toEqual([]);
      },
      { timeout: 5000, interval: 50 }
    );
    const durable = ownerOf(await agent.getDurableMessagesForTest(), "dp1");
    expect(generatedAfter(durable, "dp1")).toEqual([]);
    expect(await agent.waitUntilStableForTest()).toBe(true);
    // The parking turn's two model calls, and no continuation.
    expect(await agent.getDurablePauseModelCallCount()).toBe(2);
  });

  it("drops the generation once the parking turn ends when approved mid-stream", async () => {
    const agent = await freshPauseAgent(`dp-stale-live-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    await agent.approveParkedInNextStepForTest();

    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);

    const prompt = await continuationPrompt(agent);
    expect(prompt).toContain("paused-exec: hello");
    expect(prompt).not.toContain("Once approved");
    expect(prompt).not.toContain("waiting for approval");

    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
    // One reply is one message: a continuation may follow the outcome in
    // it; the text written while the call waited does not.
    expect(generatedAfter(resolved, "dp1")).not.toContain(PENDING_REASONING);
    expect(generatedAfter(resolved, "dp1")).not.toContain(PENDING_TEXT);
  });

  async function approvedMidStreamWithoutContinuation(name: string) {
    const agent = await freshPauseAgent(`${name}-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest();
    await agent.holdConnectionlessContinuationForTest();
    await agent.approveParkedInNextStepForTest();
    const first = await agent.testChat("call pauseAction");
    expect(first.done).toBe(true);
    return agent;
  }

  it("drops the generation before a user turn that runs ahead of the continuation", async () => {
    const agent = await approvedMidStreamWithoutContinuation("dp-stale-user");

    await agent.testChat("what is the status?");

    const prompts = await agent.getDurablePausePromptsForTest();
    expect(prompts[2]).toContain("paused-exec: hello");
    expect(prompts[2]).not.toContain("Once approved");
    expect(prompts[2]).not.toContain("waiting for approval");
  });

  it("drops the generation after an eviction between the pause resolving and the next turn", async () => {
    const agent = await approvedMidStreamWithoutContinuation("dp-stale-evict");
    await agent.forgetDeferredResolvedPausesForTest();

    await agent.testChat("what is the status?");

    const prompts = await agent.getDurablePausePromptsForTest();
    expect(prompts[2]).not.toContain("Once approved");
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(generatedAfter(resolved, "dp1")).toEqual([]);
  });

  it("drops the generation after a restart between writing the outcome and the drop", async () => {
    const { agent, executionId } = await parkInTurn("dp-stale-restart");
    await agent.holdConnectionlessContinuationForTest();
    await agent.skipNextResolvedPauseDropForTest();
    await agent.approveExecutionForTest(executionId);
    await agent.forgetDeferredResolvedPausesForTest();
    const written = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(written, "dp1")).toBe("paused-exec: hello");

    await agent.testChat("what is the status?");

    const prompts = await agent.getDurablePausePromptsForTest();
    expect(prompts[2]).toContain("paused-exec: hello");
    expect(prompts[2]).not.toContain("Once approved");
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(generatedAfter(resolved, "dp1")).toEqual([]);
  });

  it("finishes a decision a reset cut off after its verdict, running the action once", async () => {
    const { agent, executionId } = await parkInTurn("dp-reset-decided");
    await agent.decideWithoutReportForTest(executionId);
    expect(await agent.getDurablePauseExecCount()).toBe(0);

    // The report job a start pushes delivers the decision.
    await agent.restartTasksForTest();

    await vi.waitFor(
      async () => {
        expect(await agent.hasDecisionRunForTest(executionId)).toBe(false);
      },
      { timeout: 5000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
  });

  it("hands an outcome off again when writing it throws, and the approval still returns it", async () => {
    const { agent, executionId } = await parkInTurn("dp-handoff-throws");
    await agent.failNextToolUpdateForTest();

    await expect(agent.approveExecutionForTest(executionId)).resolves.toBe(
      "paused-exec: hello"
    );
    // The decision waits for its report job; nothing is lost.
    expect(await agent.hasDecisionRunForTest(executionId)).toBe(true);
    expect(await agent.hasAlarmForTest()).toBe(true);

    await agent.restartTasksForTest();

    await vi.waitFor(
      async () => {
        expect(await agent.hasDecisionRunForTest(executionId)).toBe(false);
      },
      { timeout: 5000, interval: 50 }
    );
    // The side effect replayed from its effect run.
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
  });

  it("does not run a failed approved action again when writing its outcome is retried", async () => {
    const agent = await freshPauseAgent(
      `dp-throw-retry-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest({ execThrows: true });
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const [pending] = await pendingOf(agent);
    await agent.failNextToolUpdateForTest();

    await agent.approveExecutionForTest(pending.execution_id);
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    await agent.restartTasksForTest();

    await vi.waitFor(
      async () => {
        expect(await agent.hasDecisionRunForTest(pending.execution_id)).toBe(
          false
        );
      },
      { timeout: 5000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(await agent.decisionOutputCountForTest()).toBe(0);
  });

  it("writes a large error from an approved action, capped, when writing it is retried", async () => {
    const agent = await freshPauseAgent(
      `dp-large-error-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest({ execThrows: "large" });
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const [pending] = await pendingOf(agent);
    await agent.failNextToolUpdateForTest();

    await agent.approveExecutionForTest(pending.execution_id);
    await agent.restartTasksForTest();

    await vi.waitFor(
      async () => {
        expect(await agent.hasDecisionRunForTest(pending.execution_id)).toBe(
          false
        );
      },
      { timeout: 5000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(JSON.stringify(toolOutput(resolved, "dp1")).length).toBeLessThan(
      30_000
    );
  });

  it("caps a large approved output once, counting what the action returned", async () => {
    const agent = await freshPauseAgent(
      `dp-large-output-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest({ largeOutput: true });
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const [pending] = await pendingOf(agent);

    const output = (await agent.approveExecutionForTest(
      pending.execution_id
    )) as string;

    const returned = `paused-exec: hello ${"y".repeat(25_000)}`.length;
    expect(output.split("[truncated").length).toBe(2);
    expect(output.endsWith(`[truncated ${returned - 20_000} chars]`)).toBe(
      true
    );
  });

  it("gives up on a decided action that keeps ending the isolate", async () => {
    const { agent, executionId } = await parkInTurn("dp-reset-give-up");
    await agent.decideWithoutReportForTest(executionId, 3);

    await agent.restartTasksForTest();

    await vi.waitFor(
      async () => {
        expect(await agent.hasDecisionRunForTest(executionId)).toBe(false);
      },
      { timeout: 5000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(resolved, "dp1")).toMatchObject({
      status: "error",
      error: expect.stringContaining("3 tries")
    });
  });

  it("runs an approval whose action claim a reset left behind once the lease lets it", async () => {
    const agent = await freshPauseAgent(`dp-claim-${crypto.randomUUID()}`);
    await agent.useDurablePauseActionForTest({ idempotencyKey: "dp-key" });
    await agent.setActionLedgerPendingRetryLeaseForTest(60_000);
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const [pending] = await pendingOf(agent);
    await agent.insertActionLedgerRowForTest({
      key: "action:pauseAction:dp-key",
      actionName: "pauseAction",
      input: { message: "hello" },
      status: "pending"
    });

    const answer = (await agent.approveExecutionForTest(
      pending.execution_id
    )) as PausedOutput;

    // Recorded, not settled with ActionPendingError.
    expect(answer.status).toBe("error");
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await agent.hasDecisionRunForTest(pending.execution_id)).toBe(true);

    await agent.ageEffectClaimsForTest();
    await agent.restartTasksForTest();

    await vi.waitFor(
      async () => {
        expect(await agent.hasDecisionRunForTest(pending.execution_id)).toBe(
          false
        );
      },
      { timeout: 5000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
  });

  it("writes the outcome after a restart before it reached the transcript", async () => {
    const { agent, executionId } = await parkInTurn("dp-stale-unwritten");
    await agent.holdConnectionlessContinuationForTest();
    await agent.skipNextToolUpdateForTest();
    await agent.skipNextResolvedPauseDropForTest();
    await agent.approveExecutionForTest(executionId);
    await agent.forgetDeferredResolvedPausesForTest();
    const unwritten = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(unwritten, "dp1")).toMatchObject({ status: "paused" });

    await agent.testChat("what is the status?");

    const prompts = await agent.getDurablePausePromptsForTest();
    expect(prompts[2]).toContain("paused-exec: hello");
    expect(prompts[2]).not.toContain("Once approved");
    const resolved = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
    expect(generatedAfter(resolved, "dp1")).toEqual([]);
  });

  it("keeps the outcome when a stale client resubmits the paused message", async () => {
    const { agent, executionId } = await parkInTurn("dp-stale-client");
    await agent.holdConnectionlessContinuationForTest();
    const stale = (await agent.getStoredMessages()) as UIMessage[];
    await agent.approveExecutionForTest(executionId);

    await agent.persistClientMessagesForTest([
      ...stale,
      {
        id: "u-stale-client",
        role: "user",
        parts: [{ type: "text", text: "is it done?" }]
      }
    ]);

    const resolved = ownerOf(await agent.getDurableMessagesForTest(), "dp1");
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
    expect(generatedAfter(resolved, "dp1")).toEqual([]);
  });

  it("does not resolve a later paused call that reuses the toolCallId (#1992)", async () => {
    const { agent, executionId } = await parkInTurn("dp-reused-id");
    await agent.holdConnectionlessContinuationForTest();
    const parked = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    await agent.approveExecutionForTest(executionId);
    const settled = (await agent.getStoredMessages()) as UIMessage[];

    // A later turn from a provider that reuses toolCallIds: same id, new
    // input, still paused.
    const reused: UIMessage = {
      ...parked!,
      id: "a-reused",
      parts: parked!.parts.map((part) =>
        "toolCallId" in part && part.toolCallId === "dp1"
          ? ({ ...part, input: { reused: true } } as typeof part)
          : part
      )
    };
    await agent.persistClientMessagesForTest([
      ...settled,
      {
        id: "u-reused",
        role: "user",
        parts: [{ type: "text", text: "do it again" }]
      },
      reused
    ]);

    const durable = (await agent.getDurableMessagesForTest()) as UIMessage[];
    const first = durable.find((message) => message.id === parked!.id);
    const later = durable.find((message) => message.id === "a-reused");
    expect(toolOutput(first, "dp1")).toBe("paused-exec: hello");
    expect(toolOutput(later, "dp1")).toMatchObject({ status: "paused" });
    expect(generatedAfter(later, "dp1")).toEqual(generatedAfter(parked, "dp1"));
  });

  it("keeps a stored paused call paused when an unsubmitted row settled the same call (#1992)", async () => {
    const { agent } = await parkInTurn("dp-own-row-paused");
    await agent.holdConnectionlessContinuationForTest();
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    const parked = ownerOf(stored, "dp1")!;

    // Another stored turn settled an identical call under the reused ID. The
    // client does not submit it, so it stays unclaimed.
    await agent.appendMessagesForTest([
      {
        ...parked,
        id: "a-other-turn",
        parts: parked.parts.flatMap((part) =>
          "toolCallId" in part && part.toolCallId === "dp1"
            ? [
                {
                  ...part,
                  state: "output-available",
                  output: "other turn's result"
                } as typeof part
              ]
            : []
        )
      }
    ]);

    await agent.persistClientMessagesForTest([
      ...stored,
      {
        id: "u-own-row",
        role: "user",
        parts: [{ type: "text", text: "still waiting?" }]
      }
    ]);

    const durable = (await agent.getDurableMessagesForTest()) as UIMessage[];
    const own = durable.find((message) => message.id === parked.id);
    expect(toolOutput(own, "dp1")).toMatchObject({ status: "paused" });
    expect(generatedAfter(own, "dp1")).toEqual(generatedAfter(parked, "dp1"));
  });

  it("does not resolve a later identical paused call from an echoed row (#1992)", async () => {
    const { agent, executionId } = await parkInTurn("dp-reused-same-input");
    await agent.holdConnectionlessContinuationForTest();
    const parked = ownerOf(
      (await agent.getStoredMessages()) as UIMessage[],
      "dp1"
    );
    await agent.approveExecutionForTest(executionId);
    const settled = (await agent.getStoredMessages()) as UIMessage[];

    // Same toolCallId and same input, but the resolved row is echoed under
    // its own ID, so this is a separate call and must stay paused.
    await agent.persistClientMessagesForTest([
      ...settled,
      {
        id: "u-reused",
        role: "user",
        parts: [{ type: "text", text: "do it again" }]
      },
      { ...parked!, id: "a-reused-same" }
    ]);

    const durable = (await agent.getDurableMessagesForTest()) as UIMessage[];
    const first = durable.find((message) => message.id === parked!.id);
    const later = durable.find((message) => message.id === "a-reused-same");
    expect(toolOutput(first, "dp1")).toBe("paused-exec: hello");
    expect(toolOutput(later, "dp1")).toMatchObject({ status: "paused" });
    expect(generatedAfter(later, "dp1")).toEqual(generatedAfter(parked, "dp1"));
  });

  it("resolves a paused part outside the hydrated window in place", async () => {
    const { agent, executionId } = await parkInTurn("dp-stale-window-approve");
    await agent.holdConnectionlessContinuationForTest();
    await agent.appendMessagesForTest([
      {
        id: "u-later",
        role: "user",
        parts: [{ type: "text", text: "anything else?" }]
      },
      {
        id: "a-later",
        role: "assistant",
        parts: [{ type: "text", text: "Not yet." }]
      }
    ]);
    await agent.windowCachedMessagesForTest(1);

    await agent.approveExecutionForTest(executionId);

    const durable = (await agent.getDurableMessagesForTest()) as UIMessage[];
    const resolved = ownerOf(durable, "dp1");
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
    expect(generatedAfter(resolved, "dp1")).toEqual([]);
    expect(durable.filter((message) => message.role === "system")).toEqual([]);
  });

  it("writes the outcome after a restart when the paused part is outside the hydrated window", async () => {
    const { agent, executionId } = await parkInTurn("dp-stale-windowed");
    await agent.holdConnectionlessContinuationForTest();
    await agent.skipNextToolUpdateForTest();
    await agent.skipNextResolvedPauseDropForTest();
    await agent.approveExecutionForTest(executionId);
    await agent.appendMessagesForTest([
      {
        id: "u-later",
        role: "user",
        parts: [{ type: "text", text: "anything else?" }]
      },
      {
        id: "a-later",
        role: "assistant",
        parts: [{ type: "text", text: "Not yet." }]
      }
    ]);
    await agent.forgetDeferredResolvedPausesForTest();
    await agent.windowCachedMessagesForTest(1);

    await agent.testChat("what is the status?");

    const resolved = ownerOf(await agent.getDurableMessagesForTest(), "dp1");
    expect(toolOutput(resolved, "dp1")).toBe("paused-exec: hello");
    expect(generatedAfter(resolved, "dp1")).toEqual([]);
  });
});

describe("paused-output descriptor derivation", () => {
  it("derives a codemode descriptor from pending[0]", async () => {
    const agent = await freshPauseAgent(`dp-codemode-${crypto.randomUUID()}`);
    const descriptor = (await agent.descriptorForPausedOutputForTest(
      "req-1",
      "tc-1",
      {
        status: "paused",
        executionId: "exec-123",
        pending: [
          {
            executionId: "exec-123",
            seq: 0,
            connector: "tools",
            method: "writeFile",
            args: { path: "/tmp/x" }
          }
        ]
      }
    )) as Record<string, unknown>;

    expect(descriptor.action).toBe("tools.writeFile");
    expect(descriptor.summary).toBe("tools.writeFile");
    expect(descriptor.input).toEqual({ path: "/tmp/x" });
    expect(descriptor.kind).toBe("durable-pause");
    expect(descriptor.requestId).toBe("req-1");
    expect(descriptor.toolCallId).toBe("tc-1");
  });

  it("lets describePausedExecution override codemode descriptor fields", async () => {
    const agent = await freshPauseAgent(`dp-override-${crypto.randomUUID()}`);
    await agent.setDescribePausedExecutionForTest({
      summary: "Write a file",
      permissions: ["fs:write"],
      risk: "medium"
    });

    const descriptor = (await agent.descriptorForPausedOutputForTest(
      "req-2",
      "tc-2",
      {
        status: "paused",
        executionId: "exec-456",
        pending: [
          {
            executionId: "exec-456",
            seq: 0,
            connector: "tools",
            method: "writeFile",
            args: { path: "/tmp/y" }
          }
        ]
      }
    )) as Record<string, unknown>;

    expect(descriptor.summary).toBe("Write a file");
    expect(descriptor.permissions).toEqual(["fs:write"]);
    expect(descriptor.risk).toBe("medium");
    // Identity fields stay ours even with an override.
    expect(descriptor.requestId).toBe("req-2");
    expect(descriptor.toolCallId).toBe("tc-2");
  });

  it("returns undefined for non-paused output", async () => {
    const agent = await freshPauseAgent(`dp-nonpaused-${crypto.randomUUID()}`);
    const descriptor = await agent.descriptorForPausedOutputForTest("r", "t", {
      status: "completed"
    });
    expect(descriptor).toBeUndefined();
  });
});

describe("action() durable-pause validation", () => {
  it("rejects kind durable-pause with approval: false", () => {
    expect(() =>
      action({
        name: "bad",
        description: "invalid",
        inputSchema: z.object({ message: z.string() }),
        kind: "durable-pause",
        approval: false,
        execute: async () => "x"
      })
    ).toThrow(/durable-pause.*approval: false/s);
  });

  it("allows kind durable-pause without an approval policy", () => {
    expect(() =>
      action({
        name: "ok",
        description: "valid",
        inputSchema: z.object({ message: z.string() }),
        kind: "durable-pause",
        execute: async () => "x"
      })
    ).not.toThrow();
  });
});
