import { describe, expect, it, onTestFinished, vi } from "vitest";
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import type { UIMessage } from "ai";
import { z } from "zod";
import { action } from "../think";

const MSG_CHAT_RESPONSE = "cf_agent_use_chat_response";

async function freshPauseAgent(name: string) {
  return getAgentByName(env.ThinkToolsTestAgent, name);
}

/** End the isolate as an upgrade from the release does, and start again. */
async function upgradedPauseAgent(
  before: Awaited<ReturnType<typeof freshPauseAgent>>,
  name: string
) {
  await before.markReleaseRanForTest();
  const stub = env.ThinkToolsTestAgent.get(
    env.ThinkToolsTestAgent.idFromName(name)
  );
  await runInDurableObject(stub, (_instance, state) => {
    try {
      state.abort("the upgrade");
    } catch {
      // The abort ends this isolate; the next request starts a new one.
    }
  }).catch(() => undefined);
  return freshPauseAgent(name);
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

  it("keeps a parked approval an earlier version stored approvable", async () => {
    const name = `dp-legacy-${crypto.randomUUID()}`;
    const before = await freshPauseAgent(name);
    await before.insertLegacyActionPendingRowForTest({
      executionId: "actpause_legacy",
      message: "old"
    });
    const agent = await upgradedPauseAgent(before, name);
    await agent.useDurablePauseActionForTest();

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
    const name = `dp-legacy-null-${crypto.randomUUID()}`;
    const before = await freshPauseAgent(name);
    await before.insertLegacyActionPendingRowForTest({
      executionId: "actpause_null",
      message: "unused",
      inputJson: "null"
    });
    const agent = await upgradedPauseAgent(before, name);

    const [pending] = await agent.listActionPendingForTest();
    expect(pending.input_json).toBe("null");
  });
});

/**
 * The parked calls an app lists (`pendingApprovals()`), by the id it decides
 * them with.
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
  it("continues an approval that arrives over RPC after the conversation moved on", async () => {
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

    const approved = await agent.approveExecutionForTest(pending.execution_id);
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
  });

  it("continues an approval on an open connection after the conversation moved on", async () => {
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
