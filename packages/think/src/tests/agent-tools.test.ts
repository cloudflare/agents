import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import {
  agentToolEventDedupeKey,
  applyAgentToolEvent,
  createAgentToolEventState
} from "../../../agents/src/chat/agent-tools";
import type { UIMessage } from "ai";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import type { ThinkAgentToolParent, ThinkTestAgent } from "./agents";
import type {
  AgentToolEventMessage,
  AgentToolLifecycleResult,
  AgentToolRunInfo,
  RunAgentToolResult
} from "agents";

type AgentToolInspection = Awaited<
  ReturnType<ThinkTestAgent["inspectAgentToolRun"]>
>;

type ThinkAgentToolTestStub = {
  shapeAgentToolRunsForTest(): Promise<void>;
  getStoredMessages(): Promise<UIMessage[]>;
  stableWithinForTest(timeout: number): Promise<boolean>;
  staleRunForTest(action: "tail" | "start"): Promise<{
    tailClosed: boolean | null;
    reported: string | null;
    stored: string | null;
  }>;
  cancelQueuedRunThroughPublicApiForTest(by: "cancel" | "signal"): Promise<{
    atCancel: { status: string | undefined; error: string | undefined };
    status: string | undefined;
    error: string | undefined;
    userTexts: string[];
    steps: number;
    activeDone: boolean;
    replies: number;
  }>;
  cancelRecoveredRunForTest(): Promise<{
    recoveredTurnAborted: boolean;
    attemptAborted: boolean;
    otherTurnAborted: boolean;
    otherAttemptAborted: boolean;
    otherSubmissionAborted: boolean;
  }>;
  recoverCancelledAgentToolRunForTest(
    path: "continue" | "retry",
    cancelled?: boolean
  ): Promise<{
    incident: { status: string; reason?: string } | null;
    steps: number;
  }>;
  inspectAgentToolRun(runId: string): Promise<AgentToolInspection>;
  setAgentToolOutputForTest(runId: string, output: unknown): Promise<void>;
  clearAgentToolOutputForTest(runId: string): Promise<void>;
  setStripTextResponseForTest(strip: boolean): Promise<void>;
  holdBeforeStepForTest(): Promise<void>;
  hasEnteredBeforeStepForTest(): Promise<boolean>;
  releaseBeforeStepForTest(): Promise<void>;
  resetTurnStateForTest(): Promise<void>;
  startAgentToolRun(
    input: unknown,
    options: { runId: string; eventDelivery?: "full" | "terminal" }
  ): ReturnType<ThinkTestAgent["startAgentToolRun"]>;
  cancelAgentToolRun(
    runId: string,
    reason?: unknown
  ): ReturnType<ThinkTestAgent["cancelAgentToolRun"]>;
  getDefaultReattachBudgetsForTest(): Promise<{
    noProgressTimeoutMs: number;
    maxWindowIsFinite: boolean;
  }>;
  cancelAgentToolRunAbortsRecoveryForTest(): Promise<{
    abortedBefore: boolean;
    abortedAfter: boolean;
    childStatus: string | null;
  }>;
};

type ThinkAgentToolParentStub = DurableObjectStub & {
  runThinkChildThroughStallForTest(): Promise<{
    status: string;
    summary?: string;
    error?: string;
  }>;
  runSlowThinkChildForTest(): Promise<{
    reads: number;
    status: string;
    summary?: string;
    error?: string;
  }>;
  runThinkChild(input: string, runId?: string): Promise<RunAgentToolResult>;
  runThinkChildWithInjectedUnrelatedError(
    input: string,
    injectAfterMs: number,
    runId?: string
  ): Promise<RunAgentToolResult>;
  runThinkChildWithInBandError(
    input: string,
    errorText: string,
    runId?: string
  ): Promise<RunAgentToolResult>;
  runThinkChildWithAttachRaceForTest(
    input: string,
    raceBody: string,
    chunkDelayMs: number,
    runId?: string
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }>;
  runThinkChildWithProgressInjectionForTest(
    input: string,
    progressBody: string,
    milestoneBody: string,
    chunkDelayMs: number,
    runId?: string,
    eventDelivery?: "full" | "terminal"
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }>;
  replayAgentToolEventsForTest(): Promise<AgentToolEventMessage[]>;
  failNextChildChunkReadForTest(runId: string): Promise<void>;
  runThinkChildDetachedTerminalForTest(): Promise<string | null>;
  startThinkChildWithoutTailForTest(
    input: string,
    errorText: string,
    runId?: string
  ): Promise<NonNullable<AgentToolInspection>>;
  readCompletedChildChunksForTest(
    input: string,
    runId?: string
  ): Promise<{ status: string; chunks: number }>;
  reconcileCompletedThinkChildForTest(
    input: string,
    runId?: string
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    inspection: NonNullable<AgentToolInspection>;
    status: string | null;
  }>;
  reconcileRunningThinkChildForTest(
    input: string,
    runId?: string
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    status: string | null;
  }>;
  reattachStuckTailableThinkChildForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    elapsedMs: number;
    status: string | null;
  }>;
  reattachMaxWindowExhaustedThinkChildForTest(runId?: string): Promise<{
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    elapsedMs: number;
    status: string | null;
    childStatus: string | null;
  }>;
  getResolvedReattachBudgetsForTest(): Promise<{
    noProgressTimeoutMs: number;
    maxWindowMs: number;
  }>;
  reattachNotTailableAdapterForTest(): Promise<{
    reason?: string;
    result: boolean;
  }>;
  reattachAfterChunkStoredDuringBreakForTest(): Promise<{
    status?: string;
    events: Array<{ sequence: number; body?: string }>;
    tailedAfter: number[];
  }>;
  reattachScriptedAdapterForTest(
    scenario:
      | "rearm-then-complete"
      | "idle-after-progress"
      | "infinite-no-progress-ceiling"
  ): Promise<{ status?: string; reason?: string; tailAttempts: number }>;
  reconcileParallelThinkChildrenForTest(): Promise<{
    stuckStatus: string | null;
    fastStatus: string | null;
  }>;
  reissueInterruptedSilentThinkChildForTest(runId?: string): Promise<{
    status: string;
    reason?: string;
    elapsedMs: number;
  }>;
  abortReissuedRunWhileItWaitsForTest(runId?: string): Promise<{
    result: string;
    child: string | null;
    terminals: string[];
    waitedForCheck: boolean;
  }>;
  abortWhileReattachingThinkChildForTest(): Promise<{
    result: string;
    child: string | null;
  }>;
  reissueInterruptedThinkChildForTest(
    input: string,
    runId?: string
  ): Promise<{ status: string | null; reissueStatus: string }>;
  reconcileStuckThinkChildWithTimeoutForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    elapsedMs: number;
    status: string | null;
  }>;
  scheduleStuckThinkChildRecoveryForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    status: string | null;
  }>;
  scheduleStuckThinkChildRecoveryTwiceForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    status: string | null;
  }>;
  startupDefersStaleThinkRecoveryForTest(runId?: string): Promise<{
    statusesDuringStartup: string[];
    statusAfterStartup: string | null;
    finalStatus: string | null;
    startupElapsedMs: number;
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    events: AgentToolEventMessage[];
  }>;
  startupRecoveryIgnoresRunsCreatedDuringOnStartForTest(): Promise<{
    staleStatus: string | null;
    onStartRunStatus: string | null;
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    events: AgentToolEventMessage[];
  }>;
};

async function freshAgent(
  name = crypto.randomUUID()
): Promise<ThinkAgentToolTestStub> {
  return getAgentByName(
    env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
    name
  ) as unknown as Promise<ThinkAgentToolTestStub>;
}

async function freshParent(
  name = crypto.randomUUID()
): Promise<ThinkAgentToolParentStub> {
  return getAgentByName(
    env.ThinkAgentToolParent as unknown as DurableObjectNamespace<ThinkAgentToolParent>,
    name
  ) as unknown as Promise<ThinkAgentToolParentStub>;
}

async function waitForAgentToolRun(
  agent: ThinkAgentToolTestStub,
  runId: string
): Promise<AgentToolInspection> {
  // The child turn runs detached (`startAgentToolRun` returns immediately),
  // so terminal status is only observable by polling. Use a long deadline —
  // it costs nothing when the run is fast, and fails with a clear timeout
  // instead of handing callers a misleading non-terminal snapshot.
  return vi.waitFor(
    async () => {
      const inspection = await agent.inspectAgentToolRun(runId);
      expect(["completed", "error", "aborted"]).toContain(inspection?.status);
      return inspection;
    },
    { timeout: 8000, interval: 25 }
  );
}

/**
 * A socket delivers in order: once the answer to a resume request arrives,
 * every frame the agent sent the socket before it has arrived too.
 */
/**
 * Resolves once a tab has been sent a run's end. A tab's replay of the
 * runs comes after the handshake, so a test waits for it by its last
 * frame.
 */
function replayEnded(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    ws.addEventListener("message", (e: MessageEvent) => {
      try {
        const frame = JSON.parse(e.data as string) as {
          type?: string;
          event?: { kind?: string };
        };
        if (
          frame.type === "agent-tool-event" &&
          ["finished", "error", "aborted", "interrupted"].includes(
            frame.event?.kind ?? ""
          )
        ) {
          resolve();
        }
      } catch {
        // Not JSON: not an agent-tool event.
      }
    });
  });
}

async function socketBarrier(ws: WebSocket): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error("no answer to the resume request"));
    }, 5000);
    const onMessage = (e: MessageEvent) => {
      let type: string | undefined;
      try {
        type = (JSON.parse(e.data as string) as { type?: string }).type;
      } catch {
        return; // Not JSON: not the answer.
      }
      if (
        type === "cf_agent_stream_resume_none" ||
        type === "cf_agent_stream_resuming"
      ) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve();
      }
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
  });
}

describe("Think agent tools", () => {
  it("uses assistant text as the default agent-tool summary", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();

    await agent.startAgentToolRun("chat-like probe", { runId });
    const inspection = await waitForAgentToolRun(agent, runId);

    expect(inspection).toMatchObject({
      runId,
      status: "completed",
      summary: "Hello from the assistant!"
    });
    expect(inspection?.error).toBeUndefined();
  });

  it("a subclass's formatAgentToolInput and getAgentToolSummary shape a run's first message and its summary", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();
    await agent.shapeAgentToolRunsForTest();

    await agent.startAgentToolRun("shaped probe", { runId });
    const inspection = await waitForAgentToolRun(agent, runId);

    expect(inspection).toMatchObject({
      runId,
      status: "completed",
      summary: `APP SUMMARY of ${runId}`
    });
    const first = (await agent.getStoredMessages())[0];
    expect(first?.role).toBe("user");
    expect(first?.parts).toEqual([
      { type: "text", text: 'APP INPUT: "shaped probe"' }
    ]);
  });

  it("completes when a non-chat agent-tool run emits no assistant text", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();

    await agent.setStripTextResponseForTest(true);
    await agent.startAgentToolRun("non-chat probe", { runId });
    const inspection = await waitForAgentToolRun(agent, runId);

    expect(inspection).toMatchObject({
      runId,
      status: "completed",
      summary: ""
    });
    expect(inspection?.error).toBeUndefined();
  });

  it("returns structured output for a non-chat agent-tool run", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();

    await agent.setStripTextResponseForTest(true);
    await agent.setAgentToolOutputForTest(runId, {
      ok: true,
      value: "workflow-result"
    });
    await agent.startAgentToolRun("structured non-chat probe", { runId });
    const inspection = await waitForAgentToolRun(agent, runId);

    expect(inspection).toMatchObject({
      runId,
      status: "completed",
      output: { ok: true, value: "workflow-result" },
      summary: '{"ok":true,"value":"workflow-result"}'
    });

    await agent.clearAgentToolOutputForTest(runId);
    await expect(agent.inspectAgentToolRun(runId)).resolves.toMatchObject({
      runId,
      status: "completed",
      output: { ok: true, value: "workflow-result" },
      summary: '{"ok":true,"value":"workflow-result"}'
    });
  });

  it("marks skipped agent-tool turns as errors", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();

    // Park the child turn inside `beforeStep` on a promise gate so the reset
    // deterministically lands while the turn is in flight (a wall-clock sleep
    // here could lose the race and observe a completed turn instead).
    await agent.holdBeforeStepForTest();
    await agent.startAgentToolRun("skipped probe", { runId });
    await vi.waitFor(
      async () => {
        expect(await agent.hasEnteredBeforeStepForTest()).toBe(true);
      },
      { timeout: 8000, interval: 25 }
    );
    await agent.resetTurnStateForTest();
    // Release AFTER the reset so the resumed turn observes the generation
    // bump and seals the child run promptly.
    await agent.releaseBeforeStepForTest();

    const inspection = await waitForAgentToolRun(agent, runId);

    expect(inspection).toMatchObject({
      runId,
      status: "error",
      error: "Agent tool run was skipped before the child could finish."
    });
  });

  it("forwards a child's chunks to its parent once each, in order, across a reset and re-attach", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const out = await (
      parent as unknown as {
        followThinkChildThroughResetForTest(): Promise<{
          status: string;
          events: Array<{
            sequence: number;
            event: { kind: string; body?: string };
          }>;
          reply: string;
        }>;
      }
    ).followThinkChildThroughResetForTest();
    expect(out.status).toBe("completed");
    // Every event once, in order: no chunk is repeated by the re-attach
    // after the reset. A stored chunk's number is the child's own place
    // for it, so the numbers rise without being dense: the recovered
    // reply's places follow what the child's recovery discarded.
    const sequences = out.events.map((event) => event.sequence);
    expect(sequences[0]).toBe(0);
    expect(sequences).toEqual(
      [...new Set(sequences)].sort((left, right) => left - right)
    );
    // The reply the child stored is what the parent forwarded, delta by
    // delta, over both attempts.
    const bodies = out.events
      .filter((event) => event.event.kind === "chunk")
      .map(
        (event) =>
          JSON.parse(event.event.body ?? "{}") as {
            type?: string;
            delta?: string;
          }
      );
    const lastStart = bodies.map((body) => body.type).lastIndexOf("start");
    // The attempt the reset cut off reached the parent before it: its start
    // came first, so the re-attach had something to keep and nothing to lose.
    expect(bodies.map((body) => body.type).indexOf("start")).toBeLessThan(
      lastStart
    );
    // The child's stored reply is every delta the parent forwarded, in
    // order. The reset can fall after the cut attempt's first text: the
    // child's recovery keeps that text and goes on from it, so it is part
    // of the reply, and it reached the parent before the reset, not after
    // the reply's last start.
    const forwarded = bodies
      .filter((body) => body.type === "text-delta")
      .map((body) => body.delta)
      .join("");
    expect(out.reply).not.toBe("");
    expect(forwarded).toBe(out.reply);
  }, 30_000);

  it("waits for a run whose child isolate reset, and returns the status the child's recovery reached", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runThinkChildThroughResetForTest(): Promise<{
          result: { status: string; error?: string };
          parentRow: string | null;
          child: { status: string; error?: string } | null;
        }>;
      }
    ).runThinkChildThroughResetForTest();
    // The reset broke the parent's tail. The child's chat recovery finished
    // the turn, and that is what the parent's model is told.
    expect(outcome.child?.status).toBe("completed");
    expect(outcome.result.status).toBe("completed");
    expect(outcome.result.error).toBeUndefined();
    expect(outcome.parentRow).toBe("completed");
  }, 30_000);

  for (const { kind, beforeFirstChunk } of [
    { kind: "continues", beforeFirstChunk: false },
    { kind: "retries", beforeFirstChunk: true }
  ]) {
    it(`ends a run whose child's own recovery ${kind} its turn after a reset: completed when it answers, error when it declines (#1630)`, async () => {
      async function through(declined: boolean) {
        const parent = await getAgentByName(
          env.ThinkAgentToolParent,
          crypto.randomUUID()
        );
        return (
          parent as unknown as {
            runThinkChildThroughResetForTest(options: {
              beforeFirstChunk: boolean;
              declined: boolean;
            }): Promise<{
              result: { status: string; error?: string };
              child: { status: string; error?: string } | null;
            }>;
          }
        ).runThinkChildThroughResetForTest({ beforeFirstChunk, declined });
      }
      const answered = await through(false);
      expect(answered.child?.status).toBe("completed");
      expect(answered.result.status).toBe("completed");
      // The child's recovery is declined: no recovered turn, and the run's
      // row is not left running.
      const declined = await through(true);
      expect(declined.child?.status).toBe("error");
      expect(declined.result.status).toBe("error");
    }, 40_000);
  }

  it("does not run a finished reply again when its child resets after the run ended", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runThinkChildThenResetForTest(): Promise<{
          result: string;
          child: { status: string; error?: string } | null;
          assistantMessages: number;
          modelCallsAfterReset: number;
        }>;
      }
    ).runThinkChildThenResetForTest();
    expect(outcome.result).toBe("completed");
    expect(outcome.child).toEqual({ status: "completed", error: undefined });
    expect(outcome.assistantMessages).toBe(1);
    expect(outcome.modelCallsAfterReset).toBe(0);
  }, 30_000);

  it("reads a run whose reply ended in an error as error after its child resets", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runThinkChildThenResetForTest(errorText: string): Promise<{
          result: string;
          child: { status: string; error?: string } | null;
          assistantMessages: number;
          modelCallsAfterReset: number;
        }>;
      }
    ).runThinkChildThenResetForTest("model exploded");
    expect(outcome.result).toBe("error");
    expect(outcome.child?.status).toBe("error");
    expect(outcome.modelCallsAfterReset).toBe(0);
  }, 30_000);

  it("preserves explicit agent-tool cancellation as aborted", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();

    // Park the child turn inside `beforeStep` so the cancel deterministically
    // lands while the run is still cancellable (a wall-clock sleep here could
    // lose the race and observe a completed turn instead).
    await agent.holdBeforeStepForTest();
    await agent.startAgentToolRun("cancelled probe", { runId });
    await vi.waitFor(
      async () => {
        expect(await agent.hasEnteredBeforeStepForTest()).toBe(true);
      },
      { timeout: 8000, interval: 25 }
    );
    await agent.cancelAgentToolRun(runId, "stop");

    const inspection = await waitForAgentToolRun(agent, runId);
    expect(inspection).toMatchObject({
      runId,
      status: "aborted",
      error: "stop"
    });

    // Let the parked turn resume and run its finish path to the end (the
    // agent is stable only once it has), then re-assert: the finish must
    // NOT clobber the aborted seal.
    await agent.releaseBeforeStepForTest();
    await vi.waitFor(
      async () => {
        expect(await agent.stableWithinForTest(1000)).toBe(true);
      },
      { timeout: 8000, interval: 25 }
    );
    await expect(agent.inspectAgentToolRun(runId)).resolves.toMatchObject({
      runId,
      status: "aborted",
      error: "stop"
    });
  });

  it.each([
    ["cancelAgentToolRun", "cancel", "stop"],
    ["its caller's signal", "signal", "parent stopped"]
  ] as const)(
    "a run cancelled by %s while it waits behind a running turn ends aborted before that turn ends, and never runs",
    async (_name, by, error) => {
      const agent = await freshAgent();
      const result = await agent.cancelQueuedRunThroughPublicApiForTest(by);
      expect(result).toMatchObject({
        atCancel: { status: "aborted", error },
        status: "aborted",
        error
      });
      // Only the running turn reached the model.
      expect(result.userTexts).toEqual(["active turn"]);
      expect(result.steps).toBe(1);
      // The turn ahead still answered.
      expect(result.activeDone).toBe(true);
      expect(result.replies).toBe(1);
    }
  );

  it("does not run a cancelled run's turn again when its child resets right after the cancel", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        cancelThinkChildThenResetForTest(): Promise<{
          result: { status: string; error?: string };
          child: { status: string; error?: string } | null;
          modelCallsAfterReset: number;
        }>;
      }
    ).cancelThinkChildThenResetForTest();
    // It says why: the run's error is the cancel's reason.
    expect(outcome.child).toEqual({ status: "aborted", error: "stop" });
    expect(outcome.result.status).toBe("aborted");
    expect(outcome.modelCallsAfterReset).toBe(0);
  }, 30_000);

  it("ends a cancelled run aborted when its child cannot be asked right after its reset", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        cancelThinkChildThenResetForTest(options: {
          inspectionFails: boolean;
        }): Promise<{
          result: { status: string; error?: string };
          child: { status: string; error?: string } | null;
          modelCallsAfterReset: number;
        }>;
      }
    ).cancelThinkChildThenResetForTest({ inspectionFails: true });
    // The tail broke under the reset, and the child could not say at once
    // how its run ended: the parent asks again, and reports the cancel.
    expect(outcome.child).toEqual({ status: "aborted", error: "stop" });
    expect(outcome.result).toEqual({ status: "aborted", error: "stop" });
    expect(outcome.modelCallsAfterReset).toBe(0);
  }, 30_000);

  it("ends a cancelled run aborted when its child resets as the parent asks how it ended", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        cancelThinkChildThenResetForTest(options: {
          resetWhenAsked: boolean;
        }): Promise<{
          result: { status: string; error?: string };
          child: { status: string; error?: string } | null;
          modelCallsAfterReset: number;
        }>;
      }
    ).cancelThinkChildThenResetForTest({ resetWhenAsked: true });
    // The cancel ended the run and its tail; the child then went away under
    // the parent's question. The parent asks again, and reports the cancel.
    expect(outcome.child).toEqual({ status: "aborted", error: "stop" });
    expect(outcome.result).toEqual({ status: "aborted", error: "stop" });
    expect(outcome.modelCallsAfterReset).toBe(0);
  }, 30_000);

  it("cancels a run while its recovery waits, and answers the message sent behind it", async () => {
    const agent = await freshAgent();
    const result = await (
      agent as unknown as {
        cancelRecoveringRunBesideAnotherForTest(): Promise<{
          status: string | undefined;
          error: string | undefined;
          otherAnswered: boolean;
          runModelCallsAfterCancel: number;
        }>;
      }
    ).cancelRecoveringRunBesideAnotherForTest();
    expect(result).toEqual({
      status: "aborted",
      error: "cancelled",
      otherAnswered: true,
      runModelCallsAfterCancel: 0
    });
  });

  // Public successor of the test below. A stale run in its real form: a
  // run think@0.24.0 left `running`, met again after a restart.
  it("closes a parent's tail of a run a release left running, and the run has ended", async () => {
    const name = `agent-tool-stale-tail-${crypto.randomUUID()}`;
    type Child = {
      leaveReleasedOpenRunForTest(runId: string, as: "task"): Promise<void>;
      tailAgentToolRun(
        runId: string,
        options?: { afterSequence?: number }
      ): Promise<ReadableStream<Uint8Array>>;
      inspectAgentToolRun(runId: string): Promise<{ status?: string } | null>;
    };
    // A reset stub stays broken: each call takes a new one.
    const child = async () =>
      (await getAgentByName(env.ThinkProgressChild, name)) as unknown as Child;
    // Ends the isolate itself, as the deploy does.
    await (
      await child()
    )
      .leaveReleasedOpenRunForTest("run-tail", "task")
      .catch(() => {});

    // The parent's tail is not left open: it ends.
    const reader = (
      await (await child()).tailAgentToolRun("run-tail", { afterSequence: -1 })
    ).getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    // And the run has ended: Think carried it on and finished it.
    const ended = await (await child()).inspectAgentToolRun("run-tail");
    expect(["completed", "error"]).toContain(ended?.status);
    expect(ended?.status).toBe("completed");
  }, 20_000);

  // What crosses the sub-agent's RPC boundary, as think 0.24.0 sent it:
  // bytes of newline-delimited JSON, one stored chunk a line. (The method is
  // typed as a stream of those chunks; a stream over RPC can only be bytes.)
  it("tails a run as newline-delimited JSON, one chunk with its sequence and body a line", async () => {
    const name = `agent-tool-tail-lines-${crypto.randomUUID()}`;
    type Child = {
      leaveReleasedOpenRunForTest(runId: string, as: "task"): Promise<void>;
      tailAgentToolRun(
        runId: string,
        options?: { afterSequence?: number }
      ): Promise<ReadableStream<Uint8Array>>;
    };
    const child = async () =>
      (await getAgentByName(env.ThinkProgressChild, name)) as unknown as Child;
    await (
      await child()
    )
      .leaveReleasedOpenRunForTest("run-lines", "task")
      .catch(() => {});

    const reader = (
      await (await child()).tailAgentToolRun("run-lines", { afterSequence: -1 })
    ).getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      expect(value).toBeInstanceOf(Uint8Array);
      text += decoder.decode(value, { stream: true });
    }
    const lines = text.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    const chunks = lines.map(
      (line) => JSON.parse(line) as { sequence?: unknown; body?: unknown }
    );
    for (const chunk of chunks) {
      expect(typeof chunk.body).toBe("string");
    }
    // Stored chunks carry their place, in order.
    const sequences = chunks
      .map((chunk) => chunk.sequence)
      .filter((sequence): sequence is number => typeof sequence === "number");
    expect(sequences.length).toBeGreaterThan(0);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  }, 20_000);

  it("closes a parent's tail of a run a release left running with no turn to carry on, and the run ends in an error", async () => {
    const name = `agent-tool-orphan-tail-${crypto.randomUUID()}`;
    type Child = {
      leaveReleasedOpenRunForTest(runId: string, as: "orphan"): Promise<void>;
      tailAgentToolRun(
        runId: string,
        options?: { afterSequence?: number }
      ): Promise<ReadableStream<Uint8Array>>;
      inspectAgentToolRun(
        runId: string
      ): Promise<{ status?: string; error?: string } | null>;
    };
    // A reset stub stays broken: each call takes a new one.
    const child = async () =>
      (await getAgentByName(env.ThinkProgressChild, name)) as unknown as Child;
    await (
      await child()
    )
      .leaveReleasedOpenRunForTest("run-orphan", "orphan")
      .catch(() => {});

    // The parent's tail is not left open: it ends.
    const reader = (
      await (
        await child()
      ).tailAgentToolRun("run-orphan", { afterSequence: -1 })
    ).getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    // Nothing recovers the run, so it is not left running, nor called done.
    const ended = await (await child()).inspectAgentToolRun("run-orphan");
    expect(ended?.status).toBe("error");
  }, 20_000);

  // The turn `onChatResponse` starts is not the run's, whether the run's
  // reply completed live or was recovered.
  for (const recovered of [false, true]) {
    it(`does not bind a turn started from onChatResponse to the run (${recovered ? "recovered" : "live"} reply)`, async () => {
      const agent = await freshAgent();
      const result = await (
        agent as unknown as {
          agentToolRunWithFollowUpTurnForTest(recovered: boolean): Promise<{
            status: string | undefined;
            followUp: string;
            rowIsFollowUp: boolean;
          }>;
        }
      ).agentToolRunWithFollowUpTurnForTest(recovered);
      expect(result.status).toBe("completed");
      expect(result.followUp).toBe("completed");
      expect(result.rowIsFollowUp).toBe(false);
    });
  }

  // The 'left open for recovery' cases, through the public API.
  for (const how of [
    "cancelChat",
    "abortRequest",
    "abortAllRequests"
  ] as const) {
    it(`ends a stalled run aborted when its request is stopped while it recovers (${how}), and asks the model nothing more`, async () => {
      const agent = await freshAgent();
      const result = await (
        agent as unknown as {
          stopStalledAgentToolRunWhileRecoveringForTest(how: string): Promise<{
            status: string | undefined;
            error: string | undefined;
            modelCallsAfterStop: number;
          }>;
        }
      ).stopStalledAgentToolRunWhileRecoveringForTest(how);
      expect(result.status).toBe("aborted");
      expect(result.modelCallsAfterStop).toBe(0);
      if (how !== "abortAllRequests") expect(result.error).toBe("stopped");
    });
  }

  it("cancelAgentToolRun returns at once while the run's recovery waits in onChatRecovery, and the run reads aborted", async () => {
    const agent = await freshAgent();
    const held = agent as unknown as {
      holdStalledAgentToolRunRecoveryForTest(): Promise<{ requestId: string }>;
      cancelHeldStalledRunForTest(): Promise<{
        status: string | undefined;
        error: string | undefined;
      }>;
      finishStalledRunAfterTabCancelForTest(): Promise<{
        status: string | undefined;
        modelCallsAfterStop: number;
      }>;
    };
    await held.holdStalledAgentToolRunRecoveryForTest();
    // The recovery hook is still held: the cancel does not wait for it.
    expect(await held.cancelHeldStalledRunForTest()).toEqual({
      status: "aborted",
      error: "stop"
    });
    // Let go, the recovery ends the turn without asking the model again.
    const result = await held.finishStalledRunAfterTabCancelForTest();
    expect(result.status).toBe("aborted");
    expect(result.modelCallsAfterStop).toBe(0);
  }, 15_000);

  it("ends a stalled run aborted when a tab cancels its request while it recovers, and asks the model nothing more", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    const ws = (
      await exports.default.fetch(
        `http://example.com/agents/think-test-agent/${room}`,
        { headers: { Upgrade: "websocket" } }
      )
    ).webSocket as WebSocket;
    ws.accept();
    const held = agent as unknown as {
      holdStalledAgentToolRunRecoveryForTest(): Promise<{ requestId: string }>;
      finishStalledRunAfterTabCancelForTest(): Promise<{
        status: string | undefined;
        error: string | undefined;
        modelCallsAfterStop: number;
      }>;
    };
    const { requestId } = await held.holdStalledAgentToolRunRecoveryForTest();
    // The tab stops the request, as useAgentChat's stop does.
    ws.send(
      JSON.stringify({ type: "cf_agent_chat_request_cancel", id: requestId })
    );
    await socketBarrier(ws);
    const result = await held.finishStalledRunAfterTabCancelForTest();
    ws.close();
    expect(result.status).toBe("aborted");
    // A tab's cancel carries no reason, so the run reports no error.
    expect(result.error).toBeUndefined();
    expect(result.modelCallsAfterStop).toBe(0);
  });

  it("runs a Think child through the parent agent-tool API", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const result = await parent.runThinkChild("parent Think probe", runId);

    expect(result).toMatchObject({
      runId,
      agentType: "ThinkTestAgent",
      status: "completed",
      summary: "Hello from the assistant!"
    });
  });

  it("follows a Think child that is still streaming when the parent attaches, to its result", async () => {
    const parent = await freshParent();
    const result = await parent.runSlowThinkChildForTest();
    expect(result).toMatchObject({
      status: "completed",
      summary: "one two three "
    });
    // Following it reads the run's state a few times, not in a loop (a tail
    // with nothing to wait on backs off instead of spinning).
    expect(result.reads).toBeLessThan(50);
  });

  it("follows a Think child whose reply stalls and is retried, to its result", async () => {
    const parent = await freshParent();
    const result = await parent.runThinkChildThroughStallForTest();
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    // The recovered reply reaches the parent, not an empty summary.
    expect(result.summary).toBeTruthy();
  });

  // Think's tools have `recovery: "rerun"` (V1's migration note), so a
  // parent awaits its child across its own resets (V20's pattern).
  describe("a parent reset again and again while it awaits a child (N9)", () => {
    /**
     * A parent's turn runs the child through a tool marked to run again after
     * a reset; the parent is reset each time the tool has run the child
     * again, up to four times, while the child works (or stays silent).
     */
    async function resetWhileAwaiting(child: "streams" | "silent") {
      const room = crypto.randomUUID();
      type Message = {
        role: string;
        parts: Array<{ type: string; state?: string }>;
      };
      type Parent = {
        runChildThroughResetsForTest(options: {
          child: "streams" | "silent";
          maxAttempts: number;
        }): Promise<string>;
        childReplyStartedForTest(runId: string): Promise<void>;
        childRunsForTest(): Promise<number>;
        turnCreditForTest(): Promise<number>;
        resetIsolateForTest(): Promise<void>;
        getMessages(): Promise<Message[]>;
      };
      // A fresh stub each time: a reset ends the old one.
      const parent = async () =>
        (await getAgentByName(
          env.ThinkProgressParent,
          room
        )) as unknown as Parent;
      const answered = async () => {
        const last = (await (await parent()).getMessages()).at(-1);
        return (
          last?.role === "assistant" &&
          last.parts.some((part) => part.type === "text")
        );
      };
      const runId = await (
        await parent()
      ).runChildThroughResetsForTest({ child, maxAttempts: 2 });
      const res = await exports.default.fetch(
        `http://example.com/agents/think-progress-parent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket as WebSocket;
      ws.accept();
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
                  parts: [{ type: "text", text: "run the child" }]
                }
              ]
            })
          }
        })
      );
      try {
        await (await parent()).childReplyStartedForTest(runId);
        // Reset the parent each time its tool has run the child again
        // (or until its turn has answered), four times at most.
        let credited = 0;
        for (let resets = 0; resets < 4; resets++) {
          await vi.waitFor(
            async () =>
              expect(
                (await (await parent()).childRunsForTest()) > resets ||
                  (await answered())
              ).toBe(true),
            { timeout: 15_000, interval: 20 }
          );
          if (await answered()) break;
          if (child === "streams") {
            // The rerun has forwarded a chunk of the child: that, not the
            // rerun alone, is the progress a reset must not throw away.
            await vi.waitFor(
              async () =>
                expect(
                  (await (await parent()).turnCreditForTest()) > credited ||
                    (await answered())
                ).toBe(true),
              { timeout: 15_000, interval: 20 }
            );
            if (await answered()) break;
            credited = await (await parent()).turnCreditForTest();
          }
          await (await parent()).resetIsolateForTest().catch(() => undefined);
        }
        await vi.waitFor(async () => expect(await answered()).toBe(true), {
          timeout: 30_000,
          interval: 100
        });
        const reply = (await (await parent()).getMessages()).at(-1);
        return {
          // Given up: the call is reported interrupted to the model.
          givenUp:
            reply?.parts.find((part) => part.type === "tool-echo")?.state ===
            "output-error",
          runs: await (await parent()).childRunsForTest()
        };
      } finally {
        ws.close();
      }
    }

    it("is not given up while the child streams: its forwarded chunks are progress", async () => {
      // Resets past the budget of 2, each after the rerun forwarded a
      // chunk of the child: the turn is not given up, and the tool gets
      // the child's result. (How many resets fit before the child ends
      // is timing: more than the budget is the point.)
      const { givenUp, runs } = await resetWhileAwaiting("streams");
      expect(givenUp).toBe(false);
      expect(runs).toBeGreaterThan(2);
    }, 120_000);

    it("is given up within its budget when the child is silent", async () => {
      // A budget of 2: the tool runs the child, and again after a reset;
      // the next reset leaves it reported interrupted to the model.
      const { givenUp, runs } = await resetWhileAwaiting("silent");
      expect({ givenUp, runs }).toEqual({ givenUp: true, runs: 2 });
    }, 120_000);

    it("shows a tab every chunk of the child once when the parent is reset while the child streams and the tab reconnects", async () => {
      const room = crypto.randomUUID();
      type Parent = {
        runChildThroughResetsForTest(options: {
          child: "streams" | "silent";
          maxAttempts: number;
        }): Promise<string>;
        childReplyStartedForTest(runId: string): Promise<void>;
        turnCreditForTest(): Promise<number>;
        resetIsolateForTest(): Promise<void>;
        getMessages(): Promise<
          Array<{ role: string; parts: Array<{ type: string }> }>
        >;
      };
      // A fresh stub each time: a reset ends the old one.
      const parent = async () =>
        (await getAgentByName(
          env.ThinkProgressParent,
          room
        )) as unknown as Parent;
      const answered = async () => {
        const last = (await (await parent()).getMessages()).at(-1);
        return (
          last?.role === "assistant" &&
          last.parts.some((part) => part.type === "text")
        );
      };
      /** A tab: every agent-tool frame it is sent, in order. */
      const tab = async () => {
        const res = await exports.default.fetch(
          `http://example.com/agents/think-progress-parent/${room}`,
          { headers: { Upgrade: "websocket" } }
        );
        const ws = res.webSocket as WebSocket;
        const frames: AgentToolEventMessage[] = [];
        ws.addEventListener("message", (event) => {
          if (typeof event.data !== "string") return;
          try {
            const message = JSON.parse(event.data) as AgentToolEventMessage;
            if (message.type === "agent-tool-event") frames.push(message);
          } catch {
            // Not JSON: not an agent-tool frame.
          }
        });
        ws.accept();
        return { ws, frames };
      };
      const runId = await (
        await parent()
      ).runChildThroughResetsForTest({ child: "streams", maxAttempts: 4 });
      const first = await tab();
      first.ws.send(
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
                  parts: [{ type: "text", text: "run the child" }]
                }
              ]
            })
          }
        })
      );
      const text = (frames: AgentToolEventMessage[]) =>
        frames.filter(
          (frame) =>
            frame.event.kind === "chunk" &&
            frame.event.body.includes('"text-delta"')
        );
      let second: Awaited<ReturnType<typeof tab>> | undefined;
      let third: Awaited<ReturnType<typeof tab>> | undefined;
      try {
        await (await parent()).childReplyStartedForTest(runId);
        // The tab has some of the child's text live, and the parent's turn
        // is credited with it.
        await vi.waitFor(
          async () => {
            expect(text(first.frames).length).toBeGreaterThan(1);
            expect(await (await parent()).turnCreditForTest()).toBeGreaterThan(
              0
            );
          },
          { timeout: 15_000, interval: 20 }
        );
        await (await parent()).resetIsolateForTest().catch(() => undefined);
        // The tab reconnects: it is sent a replay, then what the restarted
        // parent forwards as it follows the child again.
        second = await tab();
        await vi.waitFor(async () => expect(await answered()).toBe(true), {
          timeout: 60_000,
          interval: 100
        });
        // What a tab that connects after the run is sent: the replay alone.
        third = await tab();
        const replayOnly = third.frames;
        await vi.waitFor(
          () =>
            expect(
              replayOnly.some((frame) => frame.event.kind === "finished")
            ).toBe(true),
          { timeout: 10_000, interval: 20 }
        );

        /** Reduce frames as `useAgentToolEvents` does. */
        const shown = (frames: AgentToolEventMessage[]) => {
          const seen = new Set<string>();
          let state = createAgentToolEventState();
          for (const frame of frames) {
            const key = agentToolEventDedupeKey(frame);
            if (seen.has(key)) continue;
            seen.add(key);
            state = applyAgentToolEvent(state, frame);
          }
          return (state.runsById[runId]?.parts ?? [])
            .map((part) => ("text" in part ? String(part.text) : ""))
            .join("");
        };
        const whole = shown(replayOnly);
        expect(whole).not.toBe("");
        // The reconnecting tab shows the child's text once, whole.
        expect(shown([...first.frames, ...second.frames])).toBe(whole);
        // A stored chunk has ONE number: live before the reset, in the
        // replay, and live after it.
        const numbers = new Map<string, Set<number>>();
        for (const frame of [
          ...text(first.frames),
          ...text(second.frames),
          ...text(replayOnly)
        ]) {
          if (frame.event.kind !== "chunk") continue;
          const of = numbers.get(frame.event.body) ?? new Set<number>();
          of.add(frame.sequence);
          numbers.set(frame.event.body, of);
        }
        expect([...numbers.values()].filter((of) => of.size > 1)).toHaveLength(
          0
        );
      } finally {
        first.ws.close();
        second?.ws.close();
        third?.ws.close();
      }
    }, 120_000);
  });

  describe("a child's reportProgress reaches the parent's clients live (LC-11)", () => {
    for (const from of ["execute", "onChunk"] as const) {
      for (const eventDelivery of ["full", "terminal"] as const) {
        it(`forwards its milestone once and its progress at most once, reported from ${from === "execute" ? "a tool's execute" : "onChunk"} (eventDelivery: ${eventDelivery})`, async () => {
          const room = crypto.randomUUID();
          const parent = await getAgentByName(env.ThinkProgressParent, room);
          const out = await (
            parent as unknown as {
              runChildDeliveringForTest(
                eventDelivery: "full" | "terminal",
                from: "execute" | "onChunk"
              ): Promise<{ status: string; chunkTypes: string[] }>;
            }
          ).runChildDeliveringForTest(eventDelivery, from);
          expect(out.status).toBe("completed");
          const count = (type: string) =>
            out.chunkTypes.filter((chunkType) => chunkType === type).length;
          // A milestone is stored: it reaches the parent's clients once,
          // even when the parent's tail of the run broke and it caught up
          // from what the child stored. Progress is a passing frame, never
          // stored: once, or not at all when the tail broke before it.
          // (That progress is forwarded live at all is asserted in
          // agent-tool-progress.test.ts.)
          expect(count("data-agent-milestone")).toBe(1);
          expect(count("data-agent-progress")).toBeLessThanOrEqual(1);
          // Under terminal delivery the reply's own chunks stay back.
          if (eventDelivery === "terminal") {
            expect(count("text-delta")).toBe(0);
          } else {
            expect(count("text-delta")).toBeGreaterThan(0);
          }
          // A tab that connects afterwards is replayed the same: under
          // terminal, no chunk of the reply.
          const res = await exports.default.fetch(
            `http://example.com/agents/think-progress-parent/${room}`,
            { headers: { Upgrade: "websocket" } }
          );
          const ws = res.webSocket as WebSocket;
          const replayed: string[] = [];
          const kinds: string[] = [];
          ws.addEventListener("message", (e: MessageEvent) => {
            try {
              const frame = JSON.parse(e.data as string) as {
                type?: string;
                event?: { kind: string; body?: string };
              };
              if (frame.type !== "agent-tool-event") return;
              if (frame.event?.kind !== "chunk") {
                if (frame.event?.kind) kinds.push(frame.event.kind);
                return;
              }
              replayed.push(
                (JSON.parse(frame.event.body ?? "{}") as { type: string }).type
              );
            } catch {
              // Not JSON: not an agent-tool event.
            }
          });
          const ended = replayEnded(ws);
          ws.accept();
          await ended;
          await socketBarrier(ws);
          ws.close();
          // The run is replayed from its start to its end, under either.
          expect(kinds[0]).toBe("started");
          expect(kinds.at(-1)).toBe("finished");
          expect(replayed).toContain("data-agent-milestone");
          if (eventDelivery === "terminal") {
            // Only the run's own events: no chunk of the reply at all.
            expect(
              replayed.filter(
                (type) =>
                  type !== "data-agent-progress" &&
                  type !== "data-agent-milestone"
              )
            ).toEqual([]);
          } else {
            // The whole reply: its text, and from execute the tool's
            // result with the answer after it.
            expect(replayed).toContain("text-delta");
            if (from === "execute") {
              expect(replayed.indexOf("tool-output-available")).toBeGreaterThan(
                -1
              );
              expect(replayed.lastIndexOf("text-delta")).toBeGreaterThan(
                replayed.indexOf("tool-output-available")
              );
            }
          }
        });
      }
    }
  });

  describe('eventDelivery: "terminal", through a child that reports progress', () => {
    /** Run the child from a parent, then what a tab connecting afterwards is replayed. */
    async function deliver(eventDelivery?: "full" | "terminal") {
      const room = crypto.randomUUID();
      const parent = await getAgentByName(env.ThinkProgressParent, room);
      const live = await (
        parent as unknown as {
          runChildDeliveringForTest(
            eventDelivery?: "full" | "terminal"
          ): Promise<{
            status: string;
            kinds: string[];
            chunkTypes: string[];
            text: string;
          }>;
        }
      ).runChildDeliveringForTest(eventDelivery);
      const res = await exports.default.fetch(
        `http://example.com/agents/think-progress-parent/${room}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket as WebSocket;
      const ended = replayEnded(ws);
      ws.accept();
      const replayed: Array<{
        kind: string;
        type?: string;
        data?: unknown;
        delta?: string;
      }> = [];
      ws.addEventListener("message", (e: MessageEvent) => {
        try {
          const frame = JSON.parse(e.data as string) as {
            type?: string;
            event?: { kind: string; body?: string };
          };
          if (frame.type !== "agent-tool-event" || !frame.event) return;
          const body =
            frame.event.kind === "chunk"
              ? (JSON.parse(frame.event.body ?? "{}") as {
                  type?: string;
                  data?: unknown;
                  delta?: string;
                })
              : undefined;
          replayed.push({
            kind: frame.event.kind,
            ...(body && { type: body.type, data: body.data, delta: body.delta })
          });
        } catch {
          // Not JSON: not an agent-tool event.
        }
      });
      await ended;
      await socketBarrier(ws);
      ws.close();
      return { live, replayed };
    }

    it("replays the child's milestone to a tab that connects afterwards, under terminal delivery", async () => {
      const { live, replayed } = await deliver("terminal");
      expect(live.status).toBe("completed");
      expect(replayed[0]?.kind).toBe("started");
      // The milestone the child reported, as it reported it.
      expect(
        replayed
          .filter((event) => event.type === "data-agent-milestone")
          .map((event) => event.data)
      ).toContainEqual(
        expect.objectContaining({ name: "indexed", data: { files: 3 } })
      );
      // Once: the replay does not repeat it.
      expect(
        replayed.filter((event) => event.type === "data-agent-milestone")
      ).toHaveLength(1);
      expect(replayed.at(-1)?.kind).toBe("finished");
    });

    it.each(["terminal", "full"] as const)(
      "does not replay the child's transient progress to a tab that connects afterwards (%s delivery)",
      async (eventDelivery) => {
        const { live, replayed } = await deliver(eventDelivery);
        expect(live.status).toBe("completed");
        // Progress is transient: it reached the tabs that were there, and
        // only the milestone is kept for one that comes later.
        expect(
          replayed.filter((event) => event.type === "data-agent-progress")
        ).toEqual([]);
        expect(
          replayed.filter((event) => event.type === "data-agent-milestone")
        ).toHaveLength(1);
      }
    );

    it("forwards every chunk of the reply by default, live and on replay", async () => {
      // No eventDelivery given: the default.
      const { live, replayed } = await deliver();
      expect(live.status).toBe("completed");
      // Every delta of the child's reply, so its whole text, live and on replay.
      expect(live.text).toBe("the child's answer");
      expect(
        replayed
          .filter((event) => event.type === "text-delta")
          .map((event) => event.delta)
          .join("")
      ).toBe("the child's answer");
    });
  });

  describe('eventDelivery: "terminal" (#2298)', () => {
    it("takes terminal delivery for a detached run", async () => {
      const parent = await freshParent();
      // No error: the run is started.
      await expect(
        parent.runThinkChildDetachedTerminalForTest()
      ).resolves.toBeNull();
    });

    it("stops the child broadcasting its own chunks", async () => {
      async function chatChunksBroadcast(
        eventDelivery: "full" | "terminal"
      ): Promise<number> {
        const room = crypto.randomUUID();
        const res = await exports.default.fetch(
          `http://example.com/agents/think-test-agent/${room}`,
          { headers: { Upgrade: "websocket" } }
        );
        const ws = res.webSocket as WebSocket;
        ws.accept();
        let chunks = 0;
        ws.addEventListener("message", (e: MessageEvent) => {
          try {
            const frame = JSON.parse(e.data as string) as {
              type?: string;
              body?: string;
            };
            if (frame.type === "cf_agent_use_chat_response" && frame.body) {
              chunks++;
            }
          } catch {
            // Non-JSON frames are not chat chunks.
          }
        });
        const agent = await freshAgent(room);
        const runId = crypto.randomUUID();
        await agent.startAgentToolRun("child probe", { runId, eventDelivery });
        await waitForAgentToolRun(agent, runId);
        await socketBarrier(ws);
        ws.close();
        return chunks;
      }

      expect(await chatChunksBroadcast("full")).toBeGreaterThan(0);
      expect(await chatChunksBroadcast("terminal")).toBe(0);
    });

    it("forwards none of a child's reply under terminal delivery across its reset and recovery, and all of it under full", async () => {
      const follow = async (eventDelivery: "full" | "terminal") => {
        const parent = await getAgentByName(
          env.ThinkAgentToolParent,
          crypto.randomUUID()
        );
        return (
          parent as unknown as {
            followThinkChildThroughResetForTest(
              eventDelivery: "full" | "terminal"
            ): Promise<{
              status: string;
              events: Array<{ event: { kind: string; body?: string } }>;
              reply: string;
            }>;
          }
        ).followThinkChildThroughResetForTest(eventDelivery);
      };
      const replyChunks = (
        events: Array<{ event: { kind: string; body?: string } }>
      ) =>
        events.filter(
          ({ event }) =>
            event.kind === "chunk" &&
            (JSON.parse(event.body ?? "{}") as { type?: string }).type ===
              "text-delta"
        ).length;

      const terminal = await follow("terminal");
      expect(terminal.status).toBe("completed");
      // The child recovered its reply after the reset, and none of it
      // reached the parent.
      expect(terminal.reply.length).toBeGreaterThan(0);
      expect(replyChunks(terminal.events)).toBe(0);
      expect(terminal.events.map(({ event }) => event.kind)).toContain(
        "finished"
      );

      const full = await follow("full");
      expect(full.status).toBe("completed");
      // Under full, the recovered reply itself reaches the parent: so the
      // recovery did stream chunks that terminal delivery held back.
      const forwarded = full.events
        .filter(({ event }) => event.kind === "chunk")
        .map(
          ({ event }) =>
            (JSON.parse(event.body ?? "{}") as { delta?: string }).delta ?? ""
        )
        .join("");
      expect(forwarded).toContain(full.reply.slice(-8));
    }, 30_000);

    // Public successor of the test below: a tab on the CHILD, connected
    // after the child's reset and before its recovered reply streams.
    it("streams a child's recovered reply to the child's own tab under full delivery, and not under terminal", async () => {
      async function recoveredDeltasOnChildTab(
        eventDelivery: "full" | "terminal"
      ): Promise<{ status: string; deltas: number; live: boolean }> {
        const room = crypto.randomUUID();
        const runId = crypto.randomUUID();
        const parent = (await freshParent(room)) as unknown as {
          followThinkChildThroughResetForTest(
            eventDelivery: "full" | "terminal",
            heldRun: string
          ): Promise<{ status: string }>;
          childResetForTest(): Promise<void>;
          childRecoveredTurnHeldForTest(runId: string): Promise<boolean>;
          releaseChildRecoveredTurnForTest(runId: string): Promise<void>;
        };
        const following = parent.followThinkChildThroughResetForTest(
          eventDelivery,
          runId
        );
        // Whatever fails below, the held turn is let go and the run
        // followed to its end: nothing is left waiting on this test.
        onTestFinished(async () => {
          await parent.releaseChildRecoveredTurnForTest(runId).catch(() => {});
          await following.catch(() => {});
        });
        await parent.childResetForTest();
        // The tab connects once the recovered turn is at its hold, its
        // stream open: a tab that connects before that is offered nothing
        // to take up, and the turn is held until this tab is on the stream.
        await vi.waitFor(
          async () =>
            expect(await parent.childRecoveredTurnHeldForTest(runId)).toBe(
              true
            ),
          { timeout: 15_000, interval: 20 }
        );
        // The child's new isolate: its recovered turn is held for this tab.
        const res = await exports.default.fetch(
          `http://example.com/agents/think-agent-tool-parent/${room}/sub/think-test-agent/${runId}`,
          { headers: { Upgrade: "websocket" } }
        );
        const ws = res.webSocket as WebSocket;
        let deltas = 0;
        let replayed = () => {};
        // The tab took the offer up and was replayed what had streamed: it
        // is on the live stream from here.
        const onLiveStream = new Promise<boolean>((resolve) => {
          replayed = () => resolve(true);
        });
        const connected = new Promise<void>((resolve) => {
          ws.addEventListener("message", (e: MessageEvent) => {
            const frame = JSON.parse(e.data as string) as {
              type?: string;
              id?: string;
              body?: string;
              replayComplete?: boolean;
            };
            if (
              frame.type === "cf_agent_use_chat_response" &&
              frame.replayComplete === true
            ) {
              replayed();
            }
            // As useAgentChat does: take the stream the child offers.
            if (frame.type === "cf_agent_stream_resuming") {
              ws.send(
                JSON.stringify({
                  type: "cf_agent_stream_resume_ack",
                  id: frame.id
                })
              );
            }
            if (frame.type === "cf_agent_identity") resolve();
            if (
              frame.type === "cf_agent_use_chat_response" &&
              frame.body?.includes('"text-delta"')
            ) {
              deltas++;
            }
          });
        });
        ws.accept();
        await connected;
        // Let the turn go only once the tab is on the live stream. Let go
        // earlier, the reply can end while the tab's acknowledgement is on
        // its way, and the tab is then sent the stored messages and the
        // end: another path, with no chunk to count.
        const live = await Promise.race([
          onLiveStream,
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 5000)
          )
        ]);
        await parent.releaseChildRecoveredTurnForTest(runId);
        const { status } = await following;
        // Everything sent before this answer has arrived.
        await socketBarrier(ws);
        ws.close();
        return { status, deltas, live };
      }

      const full = await recoveredDeltasOnChildTab("full");
      expect(full.live).toBe(true);
      expect(full.status).toBe("completed");
      expect(full.deltas).toBeGreaterThan(0);
      const terminal = await recoveredDeltasOnChildTab("terminal");
      // On the live stream too: a tab still waiting for its replay is sent
      // no chunk under either delivery, so zero would prove nothing.
      expect(terminal.live).toBe(true);
      expect(terminal.status).toBe("completed");
      expect(terminal.deltas).toBe(0);
    }, 60_000);
  });

  it("does not contaminate a run's terminal status with an unrelated turn's error frame (#1575)", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    // While the tailed child run streams, an error frame from an UNRELATED
    // turn (a request id that belongs to no run) is broadcast on the child.
    // Before #1575 the error was stamped onto every active forwarder's run
    // and this healthy run finalized as `error`.
    const result = await parent.runThinkChildWithInjectedUnrelatedError(
      "stay healthy probe",
      20,
      runId
    );

    expect(result).toMatchObject({
      runId,
      agentType: "ThinkTestAgent",
      status: "completed"
    });
    expect(result.error).toBeUndefined();
  });

  it("marks an in-band stream error as error with no tailer attached (#1575)", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    // The run is started directly and never tailed — terminal status must
    // come from the child turn's own result, not forwarding side effects.
    const inspection = await parent.startThinkChildWithoutTailForTest(
      "fail untailed",
      "untailed failure",
      runId
    );

    expect(inspection.status).toBe("error");
    expect(inspection.error).toContain("untailed failure");
  });

  it("keeps concurrent Think child runs' error state isolated (#1575)", async () => {
    const parent = await freshParent();
    const runA = crypto.randomUUID();
    const runB = crypto.randomUUID();

    const [a, b] = await Promise.all([
      parent.runThinkChildWithInBandError("failing run", "run A failed", runA),
      parent.runThinkChild("healthy run", runB)
    ]);

    expect(a).toMatchObject({ runId: runA, status: "error" });
    expect(a.error).toContain("run A failed");
    expect(b).toMatchObject({ runId: runB, status: "completed" });
    expect(b.error).toBeUndefined();
  });

  // `reconcile: false` on a live run: it reads `running` and leaves the run
  // running. (Not the successor of the test below, whose promise is about
  // a STALE run: that one is owed until the lead rules.)
  it("reads a running run as running with reconcile: false, and leaves it running", async () => {
    const name = `agent-tool-read-only-${crypto.randomUUID()}`;
    type Child = {
      waitForStopForTest(): Promise<void>;
      replyStartedForTest(): Promise<void>;
      startAgentToolRun(
        input: string,
        options: { runId: string }
      ): Promise<{ status?: string }>;
      inspectAgentToolRun(
        runId: string,
        options?: { reconcile?: boolean }
      ): Promise<{ status?: string } | null>;
      cancelAgentToolRun(runId: string, reason?: string): Promise<void>;
    };
    const child = (await getAgentByName(
      env.ThinkProgressChild,
      name
    )) as unknown as Child;
    // Its reply waits until it is stopped: the run stays running.
    await child.waitForStopForTest();
    await child.startAgentToolRun("work until stopped", { runId: "run-ro" });
    await child.replyStartedForTest();

    expect(
      (await child.inspectAgentToolRun("run-ro", { reconcile: false }))?.status
    ).toBe("running");
    // Read-only: a plain inspection after it still finds the run running.
    expect((await child.inspectAgentToolRun("run-ro"))?.status).toBe("running");
    await child.cancelAgentToolRun("run-ro", "test over");
    await vi.waitFor(
      async () =>
        expect(
          (await child.inspectAgentToolRun("run-ro", { reconcile: false }))
            ?.status
        ).toBe("aborted"),
      { timeout: 10_000, interval: 50 }
    );
  }, 20_000);

  it("keeps a completed Think child's stored chunks for a parent attaching afterwards", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    // The child's cutover used to discard its stream rows with its message,
    // so a parent re-attaching after completion (recovery, a late tail)
    // replayed nothing. The rows now outlive the cutover, as in ai-chat.
    const result = await parent.readCompletedChildChunksForTest(
      "late attach",
      runId
    );
    expect(result.status).toBe("completed");
    expect(result.chunks).toBeGreaterThan(0);
  });

  it("recovers completed Think child runs into terminal parent rows", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { events, finishes, inspection, status } =
      await parent.reconcileCompletedThinkChildForTest(
        "recover completed Think child",
        runId
      );

    expect(status).toBe("completed");
    expect(inspection).toMatchObject({
      runId,
      status: "completed",
      summary: "Hello from the assistant!"
    });
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "think-tool-call",
          agentType: "ThinkTestAgent",
          status: "completed",
          inputPreview: "recover completed Think child"
        }),
        result: expect.objectContaining({
          status: "completed",
          summary: "Hello from the assistant!"
        })
      }
    ]);
    expect(events.at(-1)).toMatchObject({
      parentToolCallId: "think-tool-call",
      event: {
        kind: "finished",
        runId,
        summary: "Hello from the assistant!"
      }
    });
  });

  it("re-attaches a still-running Think child and finalizes it completed (#1630)", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { events, finishes, status } =
      await parent.reconcileRunningThinkChildForTest(
        "child completes during reattach",
        runId
      );

    expect(status).toBe("completed");
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "think-tool-call",
          agentType: "ThinkTestAgent",
          status: "completed",
          inputPreview: "child completes during reattach"
        }),
        result: expect.objectContaining({
          status: "completed"
        })
      }
    ]);
    expect(events.at(-1)).toMatchObject({
      event: {
        kind: "finished",
        runId
      }
    });
  });

  it("bounds re-attach when a tail-able Think child never reaches terminal (#1630)", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { finishes, elapsedMs, status } =
      await parent.reattachStuckTailableThinkChildForTest(runId);

    // Sealed after the (small) bounded re-attach budget, not immediately and
    // not never: a genuinely hung child can't block recovery forever.
    expect(elapsedMs).toBeLessThan(5000);
    expect(status).toBe("interrupted");
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "think-tool-call",
          agentType: "ThinkTestAgent",
          status: "interrupted"
        }),
        result: expect.objectContaining({
          status: "interrupted",
          // Typed cause (#1630 follow-up) so callers don't parse the prose: the
          // child made no forward progress within the no-progress budget. This
          // seal is SOFT — the child is NOT torn down (`childStillRunning: true`)
          // so a re-issue can still re-attach and repair it if it self-heals.
          // Only the `window-exceeded` hard ceiling tears the child down.
          reason: "no-progress",
          childStillRunning: true,
          error:
            "Agent tool run was still running but made no forward progress within the re-attach no-progress budget; the parent gave up."
        })
      }
    ]);
  });

  it("tears down a child given up at the window-exceeded ceiling (#1630)", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { finishes, elapsedMs, status, childStatus } =
      await parent.reattachMaxWindowExhaustedThinkChildForTest(runId);

    // Ceiling (200ms) ends the wait well before the 5s no-progress budget.
    expect(elapsedMs).toBeLessThan(5000);
    expect(status).toBe("interrupted");
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          agentType: "ThinkTestAgent",
          status: "interrupted"
        }),
        result: expect.objectContaining({
          status: "interrupted",
          // The hard ceiling is the one give-up that TEARS THE CHILD DOWN — the
          // child had its full window and is truly exhausted.
          reason: "window-exceeded",
          childStillRunning: false
        })
      }
    ]);
    // Teardown actually cancelled the child run (not just sealed the parent).
    expect(childStatus).toBe("aborted");
  });

  it("forwards a chunk the child stored between its tail breaking and the parent asking again, under the number of its place", async () => {
    const parent = await freshParent();
    const { status, events, tailedAfter } =
      await parent.reattachAfterChunkStoredDuringBreakForTest();

    expect(status).toBe("completed");
    // The recovered attempt's first chunk is the child's 14: event 15, the
    // number a replay of the child's store gives it (`started` is 0 and
    // the store's first chunk, the child's 0, is 1). It was never sent.
    expect(events).toEqual([
      { sequence: 15, body: "chunk-14" },
      { sequence: 16, body: "chunk-15" },
      { sequence: 17, body: "chunk-16" }
    ]);
    // The tail still starts after the last stored chunk: nothing twice.
    expect(tailedAfter).toEqual([14]);
  });

  it("re-arms across a clean mid-flight stream-close and follows an advancing child to completed (#1630)", async () => {
    const parent = await freshParent();

    const { status, reason, tailAttempts } =
      await parent.reattachScriptedAdapterForTest("rearm-then-complete");

    // The child's stream closed once (re-eviction) while still advancing, so
    // re-attach re-armed (a second tail) and collected the real terminal result
    // rather than sealing interrupted.
    expect(status).toBe("completed");
    expect(reason).toBeUndefined();
    expect(tailAttempts).toBe(2);
  });

  it("does not re-arm after a full no-progress window even if the child progressed earlier (#1630)", async () => {
    const parent = await freshParent();

    const { status, reason, tailAttempts } =
      await parent.reattachScriptedAdapterForTest("idle-after-progress");

    // Progress then a full idle window is an honest stall: seal `no-progress`
    // after a SINGLE tail (no bonus window, no per-cycle abandoned reader).
    expect(status).toBeUndefined();
    expect(reason).toBe("no-progress");
    expect(tailAttempts).toBe(1);
  });

  it("an Infinity no-progress budget never seals on silence — only the hard ceiling ends the wait (#1630/#1672)", async () => {
    const parent = await freshParent();

    const { status, reason, tailAttempts } =
      await parent.reattachScriptedAdapterForTest(
        "infinite-no-progress-ceiling"
      );

    // Pre-fix, `Infinity` short-circuited to an immediate `no-progress` seal
    // with ZERO tail attempts. Now it tails the silent child and, because the
    // no-progress idle timer is disabled, only the finite hard ceiling ends the
    // wait — sealing `window-exceeded`, never `no-progress`.
    expect(status).toBeUndefined();
    expect(reason).toBe("window-exceeded");
    expect(reason).not.toBe("no-progress");
    expect(tailAttempts).toBe(1);
  });

  it("re-attach returns not-tailable for an adapter without a live-tail (#1630)", async () => {
    const parent = await freshParent();

    // An adapter missing `tailAgentToolRun` cannot be re-attached: the re-attach
    // returns no terminal result and the typed `not-tailable` cause. (Real RPC
    // children always pass the `typeof` guard, so this defensive branch is
    // exercised via a plain in-process adapter — see the seam doc.)
    const reattach = await parent.reattachNotTailableAdapterForTest();

    expect(reattach.reason).toBe("not-tailable");
    expect(reattach.result).toBe(false);
  });

  it("honors the public AgentStaticOptions re-attach budgets (#1630)", async () => {
    const parent = await freshParent();

    // `ThinkAgentToolParent` sets distinctive static options; this proves they
    // are resolved (and therefore used as the recovery defaults), not just
    // type-checked.
    const budgets = await parent.getResolvedReattachBudgetsForTest();

    expect(budgets).toEqual({
      noProgressTimeoutMs: 4242,
      maxWindowMs: 54_321
    });
  });

  it("a hung child does not make a sibling recovered with it end interrupted (#1630)", async () => {
    const parent = await freshParent();

    const { stuckStatus, fastStatus } =
      await parent.reconcileParallelThinkChildrenForTest();

    // Each recovered run follows its own child: the stuck one gives up on its
    // own budget and does not take the fast one down with it.
    expect(fastStatus).toBe("completed");
    expect(stuckStatus).toBe("interrupted");
  });

  it("repairs an interrupted run by re-attaching on re-issue (#1630)", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { status, reissueStatus } =
      await parent.reissueInterruptedThinkChildForTest(
        "repair after interrupt",
        runId
      );

    // `interrupted` is soft: a re-issue re-attaches and collects the child's
    // real (completed) result, repairing the parent row instead of returning
    // the stale interrupted.
    expect(reissueStatus).toBe("completed");
    expect(status).toBe("completed");
  });

  it("re-issues an interrupted run within the re-attach budget while its child is silent", async () => {
    const parent = await freshParent();
    const { status, reason, elapsedMs } =
      await parent.reissueInterruptedSilentThinkChildForTest();
    expect(status).toBe("interrupted");
    expect(reason).toBe("no-progress");
    expect(elapsedMs).toBeLessThan(10_000);
  }, 30_000);

  it("cancels a re-issued run and its child when the caller stops while it waits for its next check", async () => {
    const parent = await freshParent();
    const { result, child, terminals, waitedForCheck } =
      await parent.abortReissuedRunWhileItWaitsForTest();
    expect(waitedForCheck).toBe(true);
    expect(result).toBe("aborted");
    expect(child).toBe("aborted");
    // Connected clients see the run end, once.
    expect(terminals).toEqual(["aborted"]);
  }, 30_000);

  it("cancels the child when the caller stops while the parent re-attaches", async () => {
    const parent = await freshParent();
    const { result, child } =
      await parent.abortWhileReattachingThinkChildForTest();
    expect(result).toBe("aborted");
    expect(child).toBe("aborted");
  }, 30_000);

  it("bounds Think recovery when child facet startup never completes", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { events, finishes, elapsedMs, status } =
      await parent.reconcileStuckThinkChildWithTimeoutForTest(runId);

    // The parent asks an unreachable child for at most 2 s.
    expect(elapsedMs).toBeLessThan(4000);
    expect(status).toBe("interrupted");
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "think-tool-call",
          agentType: "StuckThinkAgentToolChild",
          status: "interrupted",
          inputPreview: "stuck Think child"
        }),
        result: expect.objectContaining({
          status: "interrupted",
          error: "Agent tool run inspection timed out during parent recovery."
        })
      }
    ]);
    expect(events.at(-1)).toMatchObject({
      event: {
        kind: "interrupted",
        runId,
        error: "Agent tool run inspection timed out during parent recovery."
      }
    });
  });

  it("runs scheduled Think startup recovery and finalizes stale rows", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { events, finishes, status } =
      await parent.scheduleStuckThinkChildRecoveryForTest(runId);

    expect(status).toBe("interrupted");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({
      run: expect.objectContaining({
        runId,
        agentType: "StuckThinkAgentToolChild",
        status: "interrupted"
      }),
      result: expect.objectContaining({
        status: "interrupted",
        error: "Agent tool run inspection timed out during parent recovery."
      })
    });
    expect(events.at(-1)).toMatchObject({
      event: { kind: "interrupted", runId }
    });
  });

  it("keeps scheduled Think startup recovery single-flight", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const { events, finishes, status } =
      await parent.scheduleStuckThinkChildRecoveryTwiceForTest(runId);

    expect(status).toBe("interrupted");
    expect(finishes).toHaveLength(1);
    expect(
      events.filter((event) => event.event.kind === "interrupted")
    ).toHaveLength(1);
  });

  it("lets Think startup return before stale child recovery finalizes", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();

    const {
      statusesDuringStartup,
      statusAfterStartup,
      finalStatus,
      startupElapsedMs,
      finishes,
      events
    } = await parent.startupDefersStaleThinkRecoveryForTest(runId);

    expect(startupElapsedMs).toBeLessThan(1000);
    expect(statusesDuringStartup).toContain("running");
    expect(statusAfterStartup).toBe("running");
    expect(finalStatus).toBe("interrupted");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({
      run: expect.objectContaining({
        runId,
        agentType: "StuckThinkAgentToolChild",
        status: "interrupted"
      }),
      result: expect.objectContaining({
        status: "interrupted",
        error: "Agent tool run inspection timed out during parent recovery."
      })
    });
    expect(events.at(-1)).toMatchObject({
      event: { kind: "interrupted", runId }
    });
  });

  it("only recovers rows that were stale before Think startup began", async () => {
    const parent = await freshParent();

    const { staleStatus, onStartRunStatus, finishes, events } =
      await parent.startupRecoveryIgnoresRunsCreatedDuringOnStartForTest();

    expect(staleStatus).toBe("interrupted");
    // A row written during onStart is not this start's to carry: it waits,
    // untouched, for the next start.
    expect(onStartRunStatus).toBeNull();
    expect(finishes).toHaveLength(1);
    expect(finishes[0]?.run.inputPreview).toBe("startup snapshot stale child");
    expect(
      events.filter((event) => event.event.kind === "interrupted")
    ).toHaveLength(1);
  });

  it("defaults the re-attach hard ceiling to uncapped (Infinity) when unset (#1630/#1672)", async () => {
    // No re-attach override on `ThinkTestAgent` ⇒ SDK defaults. The ceiling must
    // stay uncapped so a healthy long-running child is never cut off; a finite
    // default would reintroduce the bug #1672 removed at the child layer.
    const budgets = await (
      await freshAgent()
    ).getDefaultReattachBudgetsForTest();
    expect(budgets.noProgressTimeoutMs).toBe(120_000);
    expect(budgets.maxWindowIsFinite).toBe(false);
  });
});
