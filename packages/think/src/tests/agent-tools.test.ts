import { env, exports } from "cloudflare:workers";
import {
  AGENT_TOOL_MILESTONE_PART,
  AGENT_TOOL_PROGRESS_PART,
  getAgentByName
} from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { Think } from "../think";
import type { ThinkAgentToolParent, ThinkTestAgent } from "./agents";
import type {
  AgentToolEventMessage,
  AgentToolLifecycleResult,
  AgentToolRunInfo,
  RunAgentToolResult
} from "agents";

/** The released Think class is the one under test (not the harness-backed). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

type AgentToolInspection = Awaited<
  ReturnType<ThinkTestAgent["inspectAgentToolRun"]>
>;

type ThinkAgentToolTestStub = {
  shapeAgentToolRunsForTest(): Promise<void>;
  getStoredMessages(): Promise<UIMessage[]>;
  stableWithinForTest(timeout: number): Promise<boolean>;
  agentToolRunWithStallForTest(): Promise<{
    afterCutOff: string | null;
    scheduled: number;
    final: string | undefined;
    summary: string | undefined;
  }>;
  signalCancelsQueuedAgentToolRunForTest(): Promise<{
    atAbort: { status: string | undefined; error: string | undefined };
    userTexts: string[];
    steps: number;
  }>;
  chunksOfRunningRunForTest(): Promise<number>;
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
  cancelQueuedAgentToolRunForTest(): Promise<{
    status: string | null;
    userTexts: string[];
    steps: number;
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
  broadcastRecoveredAgentToolChunkForTest(
    eventDelivery: "full" | "terminal"
  ): Promise<void>;
  seedAgentToolLastErrorForTest(runId: string, error: string): Promise<void>;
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
  getAgentToolCleanupMapSizesForTest(): Promise<{
    lastErrors: number;
    preTurnAssistantIds: number;
  }>;
  reconcileStaleChildRunViaRecoveryForTest(
    path: "continue" | "retry",
    withAssistantTurn: boolean
  ): Promise<{ before: string | null; after: string | null }>;
  resolveAgentToolRunAfterRestartForTest(
    runId: string,
    requestId: string
  ): Promise<{ running: string | null; unknown: string | null }>;
  inspectStaleRunReadOnlyForTest(): Promise<{
    reported: string | undefined;
    stored: string | undefined;
  }>;
  reconcileEvictedErroredRunForTest(): Promise<{
    before: string | null;
    assistantText: string;
    inspection: AgentToolInspection;
  }>;
  coldCounterReattachForTest(afterSequence: number): Promise<{
    liveSequenceAfterDrain: number | undefined;
    postRestart: { sequence: number; body: string } | null;
  }>;
  progressDuringDrainForTest(): Promise<string[]>;
  skippedChunkReattachForTest(): Promise<
    Array<{ sequence: number; delta: string; unstored: boolean }>
  >;
  broadcastDuringDrainForTest(): Promise<{
    drained: number[];
    postRestart: { sequence: number; body: string } | null;
  }>;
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
  persistChildMilestoneForTest(
    runId: string,
    name: string,
    data: unknown
  ): Promise<number>;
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
    // Every event once, in order: no chunk is lost to, or repeated by, the
    // re-attach after the reset.
    expect(out.events.map((event) => event.sequence)).toEqual(
      out.events.map((_event, index) => index)
    );
    // The recovered reply the child stored is what the parent forwarded,
    // delta by delta, after the reply's last start.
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
    const forwarded = bodies
      .slice(lastStart)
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

  it("ends a run whose child reset after its recovered turn ended, before the recovery recorded it", async () => {
    const parent = await getAgentByName(
      env.ThinkAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runThinkChildThroughResetAtOutcomeForTest(): Promise<{
          child: { status: string; error?: string } | null;
          incidents: Array<{ status: string; reason?: string }>;
          assistantMessages: number;
          resetAtOutcome: boolean;
          modelCallsAfterReset: number;
        }>;
      }
    ).runThinkChildThroughResetAtOutcomeForTest();
    // The recovered turn's run was still open at the reset: its replay
    // found the reply already streamed to its end and settled the
    // recovery. Nothing is left scheduled with nothing to run it.
    expect(outcome.resetAtOutcome).toBe(true);
    expect(outcome.incidents).toEqual([]);
    expect(outcome.child).toEqual({ status: "completed", error: undefined });
    // The reply was finished: the isolate after the reset does not ask the
    // model to continue it.
    expect(outcome.modelCallsAfterReset).toBe(0);
    expect(outcome.assistantMessages).toBe(1);
  }, 40_000);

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

  it("never starts a run cancelled while its turn waited in the queue", async () => {
    const agent = await freshAgent();
    const result = await agent.cancelQueuedAgentToolRunForTest();
    expect(result.status).toBe("aborted");
    // Its input was not stored and the model ran for the first turn only.
    expect(result.userTexts).toEqual(["active turn"]);
    expect(result.steps).toBe(1);
  });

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

  it("a cancel of a run being recovered stops the requests on its row and nothing else", async () => {
    const agent = await freshAgent();
    await expect(agent.cancelRecoveredRunForTest()).resolves.toEqual({
      recoveredTurnAborted: true,
      attemptAborted: true,
      otherTurnAborted: false,
      otherAttemptAborted: false,
      otherSubmissionAborted: false
    });
  });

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

  for (const path of ["continue", "retry"] as const) {
    it(`does not ${path} the turn of a run cancelled before the isolate died, and says why`, async () => {
      const agent = await freshAgent();
      await expect(
        agent.recoverCancelledAgentToolRunForTest(path)
      ).resolves.toEqual({
        incident: { status: "skipped", reason: "user_cancelled" },
        steps: 0
      });
    });
  }

  it("reads the stored chunks of a run that is still running", async () => {
    const agent = await freshAgent();
    await expect(agent.chunksOfRunningRunForTest()).resolves.toBe(3);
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
    // And the run has ended: carried on and finished by the harness-backed
    // Think; an error on the class, whose seed leaves no stream behind.
    const ended = await (await child()).inspectAgentToolRun("run-tail");
    expect(["completed", "error"]).toContain(ended?.status);
    if (!classThink) expect(ended?.status).toBe("completed");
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

  it("settles and closes the tail of a stale run nothing is recovering", async () => {
    const agent = await freshAgent();
    await expect(agent.staleRunForTest("tail")).resolves.toEqual({
      tailClosed: true,
      reported: null,
      stored: "error"
    });
  });

  it("reconciles a stale run before reporting it to a parent that starts it again", async () => {
    const agent = await freshAgent();
    await expect(agent.staleRunForTest("start")).resolves.toEqual({
      tailClosed: null,
      reported: "error",
      stored: "error"
    });
  });

  it("recovers the turn of a run that is aborted but that no parent cancelled", async () => {
    const agent = await freshAgent();
    const result = await agent.recoverCancelledAgentToolRunForTest(
      "continue",
      false
    );
    expect(result.steps).toBe(1);
    expect(result.incident?.reason).not.toBe("user_cancelled");
  });

  it("a run whose reply is cut off stays open while chat recovery finishes its turn, then ends completed", async () => {
    const agent = await freshAgent();
    const result = await agent.agentToolRunWithStallForTest();
    // Nobody cancelled the run: it is not aborted, and recovery is not
    // skipped as a cancel.
    expect(result.afterCutOff).toBe("running");
    expect(result.scheduled).toBe(1);
    expect(result.final).toBe("completed");
    expect(result.summary).not.toBe("");
  });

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

  // The stop cancels the turn's recovery, so nothing is left to finish the
  // run: the stop is its outcome, and the parent's tail closes.
  for (const how of [
    "cancelChat",
    "abortRequest",
    "abortAllRequests",
    "client-cancel"
  ] as const) {
    it(`a run left open for recovery is settled aborted when its request is stopped (${how})`, async () => {
      const agent = await freshAgent();
      const result = await (
        agent as unknown as {
          stopLeftOpenAgentToolRunForTest(how: string): Promise<{
            beforeStop: string | null;
            status: string | undefined;
            error: string | undefined;
            tailClosed: boolean;
            recoveryRan: number;
            steps: number;
          }>;
        }
      ).stopLeftOpenAgentToolRunForTest(how);
      expect(result.beforeStop).toBe("running");
      expect(result.status).toBe("aborted");
      expect(result.tailClosed).toBe(true);
      // The model is not called again for the stopped run.
      expect(result.steps).toBe(0);
      if (how === "cancelChat" || how === "abortRequest") {
        expect(result.error).toBe("stopped");
      }
    });
  }

  // Successors of the 'left open for recovery' cases above, through the
  // public API on both configs.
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

  it("the parent's signal cancels a queued run at once, and the run never starts", async () => {
    const agent = await freshAgent();
    const result = await agent.signalCancelsQueuedAgentToolRunForTest();
    expect(result.atAbort).toEqual({
      status: "aborted",
      error: "parent stopped"
    });
    expect(result.userTexts).toEqual(["active turn"]);
    expect(result.steps).toBe(1);
  });

  it("cleans in-memory agent-tool bookkeeping after a run completes", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();

    await agent.seedAgentToolLastErrorForTest(runId, "seeded stream error");
    await agent.startAgentToolRun("cleanup probe", { runId });
    const inspection = await waitForAgentToolRun(agent, runId);

    expect(inspection?.status).toBe("error");
    expect(await agent.getAgentToolCleanupMapSizesForTest()).toEqual({
      lastErrors: 0,
      preTurnAssistantIds: 0
    });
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
    // with nothing to wait on backs off instead of spinning). 0 on the class.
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

  it("forwards a chunk that lands in the tail attach window (#1589)", async () => {
    const parent = await freshParent();
    const runId = crypto.randomUUID();
    const raceBody = JSON.stringify({
      type: "tool-output-available",
      toolCallId: "race-1589",
      output: "race-output-1589"
    });

    // The injected chunk is broadcast from inside the child's
    // `getAgentToolChunks` — after the stored backlog snapshot, in the window
    // the buggy ordering left without a live forwarder. Pre-fix this chunk is
    // silently dropped (tool part stuck at `input-available`); post-fix the
    // forwarder is already attached and the chunk is replayed in order.
    const { result, events } = await parent.runThinkChildWithAttachRaceForTest(
      "proxy remote tool output",
      raceBody,
      30,
      runId
    );

    expect(result.status).toBe("completed");
    const chunkBodies = events
      .filter((event) => event.event.kind === "chunk")
      .map((event) => (event.event as { kind: "chunk"; body: string }).body);
    expect(chunkBodies).toContain(raceBody);
  });

  it("forwards non-stored progress + milestone frames through the replay→live handoff", async () => {
    // `reportProgress()` progress + milestone frames ride the chat-response
    // wire and are forwarded to a tailing parent, but are NOT durably stored —
    // they carry no `chunk_index`. They therefore rely on the in-memory live
    // sequence counter to be forwarded: that counter is intentionally separate
    // from the resumable store's chunk_index. If forwards were sequenced off the
    // stored chunk count instead, these non-stored frames would collide with the
    // last stored chunk's sequence and the tail's high-water dedupe would
    // silently drop them — live progress/milestones would never reach the
    // parent. Lands both frames in the same drain↔register attach window the
    // #1589 fix addresses and asserts they arrive verbatim.
    const parent = await freshParent();
    const runId = crypto.randomUUID();
    const progressBody = JSON.stringify({
      type: AGENT_TOOL_PROGRESS_PART,
      transient: true,
      data: { message: "halfway", fraction: 0.5 }
    });
    const milestoneBody = JSON.stringify({
      type: AGENT_TOOL_MILESTONE_PART,
      data: { name: "phase-1", sequence: 0, at: 1, data: { sources: 2 } }
    });

    const { result, events } =
      await parent.runThinkChildWithProgressInjectionForTest(
        "report progress while proxied",
        progressBody,
        milestoneBody,
        30,
        runId
      );

    expect(result.status).toBe("completed");
    const chunkBodies = events
      .filter((event) => event.event.kind === "chunk")
      .map((event) => (event.event as { kind: "chunk"; body: string }).body);
    expect(chunkBodies).toContain(progressBody);
    expect(chunkBodies).toContain(milestoneBody);
  });

  // Think's tools gain `recovery: "rerun"` at the flip (V1's migration
  // note); until then only the harness-backed Think can await a child across
  // the parent's resets, so these run there (V20's pattern).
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

    it.skipIf(classThink)(
      "is not given up while the child streams: its forwarded chunks are progress",
      async () => {
        // Resets past the budget of 2, each after the rerun forwarded a
        // chunk of the child: the turn is not given up, and the tool gets
        // the child's result. (How many resets fit before the child ends
        // is timing: more than the budget is the point.)
        const { givenUp, runs } = await resetWhileAwaiting("streams");
        expect(givenUp).toBe(false);
        expect(runs).toBeGreaterThan(2);
      },
      120_000
    );

    it.skipIf(classThink)(
      "is given up within its budget when the child is silent",
      async () => {
        // A budget of 2: the tool runs the child, and again after a reset;
        // the next reset leaves it reported interrupted to the model.
        const { givenUp, runs } = await resetWhileAwaiting("silent");
        expect({ givenUp, runs }).toEqual({ givenUp: true, runs: 2 });
      },
      120_000
    );
  });

  describe("a child's reportProgress reaches the parent's clients live (LC-11)", () => {
    for (const from of ["execute", "onChunk"] as const) {
      for (const eventDelivery of ["full", "terminal"] as const) {
        it(`forwards its progress and milestone once each, reported from ${from === "execute" ? "a tool's execute" : "onChunk"} (eventDelivery: ${eventDelivery})`, async () => {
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
          expect(count("data-agent-progress")).toBe(1);
          expect(count("data-agent-milestone")).toBe(1);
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
          ws.accept();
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
    const progressBody = JSON.stringify({
      type: AGENT_TOOL_PROGRESS_PART,
      transient: true,
      data: { message: "halfway", fraction: 0.5 }
    });
    const milestoneBody = JSON.stringify({
      type: AGENT_TOOL_MILESTONE_PART,
      data: { name: "phase-1", sequence: 0, at: 1, data: { sources: 2 } }
    });

    it("forwards only lifecycle events to the parent's clients, live and on replay", async () => {
      const parent = await freshParent();
      const runId = crypto.randomUUID();

      const { result, events } =
        await parent.runThinkChildWithProgressInjectionForTest(
          "headless parent",
          progressBody,
          milestoneBody,
          10,
          runId,
          "terminal"
        );

      expect(result).toMatchObject({
        status: "completed",
        summary: "Hello from the assistant!"
      });
      const kinds = events.map((event) => event.event.kind);
      expect(kinds[0]).toBe("started");
      expect(kinds.at(-1)).toBe("finished");
      const chunkBodies = events
        .filter((event) => event.event.kind === "chunk")
        .map((event) => (event.event as { body: string }).body);
      expect(chunkBodies.sort()).toEqual([milestoneBody, progressBody].sort());

      const replayed = await parent.replayAgentToolEventsForTest();
      const replayedBodies = replayed
        .filter((event) => event.event.kind === "chunk")
        .map((event) => (event.event as { body: string }).body);
      expect(replayed[0]?.event.kind).toBe("started");
      expect(
        replayedBodies.filter(
          (body) => body !== progressBody && body !== milestoneBody
        )
      ).toEqual([]);
      expect(replayed.at(-1)?.event.kind).toBe("finished");
    });

    it("replays the child's persisted milestones to a fresh connection", async () => {
      const parent = await freshParent();
      const runId = crypto.randomUUID();
      await parent.runThinkChildWithProgressInjectionForTest(
        "headless parent",
        progressBody,
        milestoneBody,
        10,
        runId,
        "terminal"
      );
      const sequence = await parent.persistChildMilestoneForTest(
        runId,
        "sources-gathered",
        { sources: 3 }
      );

      const replayed = await parent.replayAgentToolEventsForTest();
      const milestones = replayed.flatMap((event) => {
        if (event.event.kind !== "chunk") return [];
        const body = JSON.parse((event.event as { body: string }).body) as {
          type: string;
          data?: { name: string; sequence: number; data?: unknown };
        };
        return body.type === AGENT_TOOL_MILESTONE_PART && body.data
          ? [body.data]
          : [];
      });
      expect(milestones).toContainEqual(
        expect.objectContaining({
          name: "sources-gathered",
          sequence,
          data: { sources: 3 }
        })
      );
      // Milestone and progress frames reuse the current sequence; clients
      // dedupe milestones by their own sequence instead.
      const sequences = replayed
        .filter((event) => {
          if (event.event.kind !== "chunk") return true;
          const body = event.event.body;
          return (
            !body.includes(AGENT_TOOL_MILESTONE_PART) &&
            !body.includes(AGENT_TOOL_PROGRESS_PART)
          );
        })
        .map((event) => event.sequence);
      expect(new Set(sequences).size).toBe(sequences.length);
      const milestoneSequences = milestones.map((m) => m.sequence);
      expect(new Set(milestoneSequences).size).toBe(milestoneSequences.length);
      expect(replayed.at(-1)?.event.kind).toBe("finished");
    });

    it("replays persisted milestones when the child's chunk read fails", async () => {
      const parent = await freshParent();
      const runId = crypto.randomUUID();
      await parent.runThinkChildWithProgressInjectionForTest(
        "headless parent",
        progressBody,
        milestoneBody,
        10,
        runId,
        "terminal"
      );
      await parent.persistChildMilestoneForTest(runId, "sources-gathered", {
        sources: 3
      });
      await parent.failNextChildChunkReadForTest(runId);

      const replayed = await parent.replayAgentToolEventsForTest();
      expect(
        replayed.some((event) => {
          if (event.event.kind !== "chunk") return false;
          const body = JSON.parse((event.event as { body: string }).body) as {
            type: string;
            data?: { name?: string };
          };
          return (
            body.type === AGENT_TOOL_MILESTONE_PART &&
            body.data?.name === "sources-gathered"
          );
        })
      ).toBe(true);
      expect(replayed.at(-1)?.event.kind).toBe("finished");
    });

    it("still forwards every chunk by default", async () => {
      const parent = await freshParent();
      const { events } = await parent.runThinkChildWithProgressInjectionForTest(
        "watched parent",
        progressBody,
        milestoneBody,
        10
      );
      const chunkBodies = events
        .filter((event) => event.event.kind === "chunk")
        .map((event) => (event.event as { body: string }).body);
      expect(
        chunkBodies.some(
          (body) => body !== progressBody && body !== milestoneBody
        )
      ).toBe(true);

      const replayed = await parent.replayAgentToolEventsForTest();
      expect(
        replayed.some((event) => {
          if (event.event.kind !== "chunk") return false;
          const body = (event.event as { body: string }).body;
          return body !== progressBody && body !== milestoneBody;
        })
      ).toBe(true);
    });

    it("rejects terminal delivery for a detached run", async () => {
      const parent = await freshParent();
      await expect(
        parent.runThinkChildDetachedTerminalForTest()
      ).resolves.toMatch(/not supported for detached runs/);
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
      ): Promise<{ status: string; deltas: number }> {
        const room = crypto.randomUUID();
        const runId = crypto.randomUUID();
        const parent = (await freshParent(room)) as unknown as {
          followThinkChildThroughResetForTest(
            eventDelivery: "full" | "terminal",
            heldRun: string
          ): Promise<{ status: string }>;
          childResetForTest(): Promise<void>;
          releaseChildRecoveredTurnForTest(runId: string): Promise<void>;
        };
        const following = parent.followThinkChildThroughResetForTest(
          eventDelivery,
          runId
        );
        await parent.childResetForTest();
        // The child's new isolate: its recovered turn is held for this tab.
        const res = await exports.default.fetch(
          `http://example.com/agents/think-agent-tool-parent/${room}/sub/think-test-agent/${runId}`,
          { headers: { Upgrade: "websocket" } }
        );
        const ws = res.webSocket as WebSocket;
        let deltas = 0;
        const connected = new Promise<void>((resolve) => {
          ws.addEventListener("message", (e: MessageEvent) => {
            const frame = JSON.parse(e.data as string) as {
              type?: string;
              id?: string;
              body?: string;
            };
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
        await parent.releaseChildRecoveredTurnForTest(runId);
        const { status } = await following;
        // Everything sent before this answer has arrived.
        await socketBarrier(ws);
        ws.close();
        return { status, deltas };
      }

      const full = await recoveredDeltasOnChildTab("full");
      expect(full.status).toBe("completed");
      expect(full.deltas).toBeGreaterThan(0);
      const terminal = await recoveredDeltasOnChildTab("terminal");
      expect(terminal.status).toBe("completed");
      expect(terminal.deltas).toBe(0);
    }, 60_000);

    it("keeps suppressing a recovered child's chunks after a restart", async () => {
      async function recoveredChunksBroadcast(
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
          const frame = JSON.parse(e.data as string) as { id?: string };
          if (frame.id === "recovered-request") chunks++;
        });
        const agent = await freshAgent(room);
        await agent.broadcastRecoveredAgentToolChunkForTest(eventDelivery);
        await socketBarrier(ws);
        ws.close();
        return chunks;
      }

      expect(await recoveredChunksBroadcast("full")).toBe(1);
      expect(await recoveredChunksBroadcast("terminal")).toBe(0);
    });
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

  it("attributes frames via the persisted request id after a DO restart (#1575)", async () => {
    const agent = await freshAgent();
    const runId = crypto.randomUUID();
    const requestId = crypto.randomUUID();

    // The child-run row persisted request_id at turn start; after a restart
    // the in-memory map is empty, so attribution must fall back to SQL.
    const resolved = await agent.resolveAgentToolRunAfterRestartForTest(
      runId,
      requestId
    );

    expect(resolved.running).toBe(runId);
    expect(resolved.unknown).toBeNull();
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

  it("inspects a stale run read-only when asked not to reconcile", async () => {
    const agent = await freshAgent();
    expect(await agent.inspectStaleRunReadOnlyForTest()).toEqual({
      reported: "running",
      stored: "running"
    });
  });

  it("reconciles a child evicted after a stream error as error, not completed", async () => {
    // The turn broadcast an error chunk and persisted an assistant reply, but
    // the child was evicted before the finalizer sealed the row `error`.
    const agent = await freshAgent();
    const { before, assistantText, inspection } =
      await agent.reconcileEvictedErroredRunForTest();

    expect(before).toBe("running");
    expect(assistantText).toContain("Sorry, something went wrong.");
    expect(inspection).toMatchObject({
      status: "error",
      error: "model exploded"
    });
  });

  it("realigns a cold live counter when re-attaching after the last stored chunk", async () => {
    // Parent recovery re-attaches with `afterSequence` = the last stored index,
    // so nothing drains; a new chunk must still forward past the backlog.
    const agent = await freshAgent();
    const { liveSequenceAfterDrain, postRestart } =
      await agent.coldCounterReattachForTest(2);

    expect(liveSequenceAfterDrain).toBe(3);
    expect(postRestart).toMatchObject({ sequence: 3 });
  });

  it("forwards progress and stored chunks exactly once across a tail's drain", async () => {
    // Progress frames aren't stored, so they must not shift the live numbering
    // of later stored chunks or be deduped against a stored position.
    const agent = await freshAgent();
    const parsed = (await agent.progressDuringDrainForTest()).map(
      (body) =>
        JSON.parse(body) as {
          type: string;
          delta?: string;
          data?: { message?: string };
        }
    );

    expect(
      parsed.filter((chunk) => chunk.type === "text-delta").map((c) => c.delta)
    ).toEqual(["a", "b", "c"]);
    expect(
      parsed
        .filter((chunk) => chunk.type === "data-agent-progress")
        .map((chunk) => chunk.data?.message)
    ).toEqual(["during-drain"]);
  });

  it("keeps stored numbering across a re-attach after a chunk too large to store", async () => {
    const agent = await freshAgent();
    expect(await agent.skippedChunkReattachForTest()).toEqual([
      { sequence: 0, delta: "a", unstored: false },
      { sequence: 1, delta: "b", unstored: false },
      { sequence: 2, delta: "c", unstored: false },
      { sequence: 3, delta: "<oversized>", unstored: true },
      { sequence: 3, delta: "d", unstored: false }
    ]);
  });

  it("forwards a chunk broadcast while a cold re-attach drains", async () => {
    const agent = await freshAgent();
    const { drained, postRestart } = await agent.broadcastDuringDrainForTest();

    expect(drained).toEqual([0, 1, 2]);
    expect(postRestart).toMatchObject({ sequence: 3 });
  });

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

  it("finalizes a stranded child run row when its own recovery CONTINUES (#1630)", async () => {
    // A recovered assistant turn → the reconcile in `_chatRecoveryContinue`'s
    // finally seals the stranded row `completed` so a re-attached parent
    // collects immediately instead of waiting out a no-progress window.
    const completed = await (
      await freshAgent()
    ).reconcileStaleChildRunViaRecoveryForTest("continue", true);
    expect(completed.before).toBe("running");
    expect(completed.after).toBe("completed");

    // No recovered assistant turn → the same finally seals it `error`.
    const errored = await (
      await freshAgent()
    ).reconcileStaleChildRunViaRecoveryForTest("continue", false);
    expect(errored.before).toBe("running");
    expect(errored.after).toBe("error");
  });

  it("finalizes a stranded child run row when its own recovery RETRIES a pre-stream turn (#1630)", async () => {
    // The pre-stream-eviction path settles via `_chatRecoveryRetry`, which
    // (like continue) never hits `startAgentToolRun`'s finalizer — so its
    // finally must run the same reconcile. This is the path the earlier review
    // flagged as missing.
    const completed = await (
      await freshAgent()
    ).reconcileStaleChildRunViaRecoveryForTest("retry", true);
    expect(completed.before).toBe("running");
    expect(completed.after).toBe("completed");

    const errored = await (
      await freshAgent()
    ).reconcileStaleChildRunViaRecoveryForTest("retry", false);
    expect(errored.before).toBe("running");
    expect(errored.after).toBe("error");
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

  it("cancelAgentToolRun aborts an in-flight recovery turn and seals the child aborted (#1630)", async () => {
    const result = await (
      await freshAgent()
    ).cancelAgentToolRunAbortsRecoveryForTest();
    expect(result.abortedBefore).toBe(false);
    expect(result.abortedAfter).toBe(true);
    expect(result.childStatus).toBe("aborted");
  });
});
