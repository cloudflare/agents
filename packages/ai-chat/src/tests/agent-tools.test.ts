import { env } from "cloudflare:workers";
import {
  agentToolEventDedupeKey,
  applyAgentToolEvent,
  createAgentToolEventState
} from "../../../agents/src/chat/agent-tools";
import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import type {
  AgentToolEventMessage,
  AgentToolLifecycleResult,
  AgentToolRunInfo,
  AgentToolRunInspection,
  AgentToolStoredChunk,
  RunAgentToolResult
} from "agents";
import type { UIMessage as ChatMessage } from "ai";
import {
  AGENT_TOOL_MILESTONE_PART,
  AGENT_TOOL_PROGRESS_PART,
  getAgentByName
} from "agents";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import type { Env } from "./worker";

type ParentStub = DurableObjectStub & {
  childFacetCarryForTest(): Promise<{
    status: string | undefined;
    tablesLeft: string[];
    rowsLeft: number;
  }>;
  resetChildForTest(childName: string): Promise<void>;
  seedChildLegacyRequestContextForTest(childName: string): Promise<void>;
  childLegacyRequestContextForTest(childName: string): Promise<{
    tableLeft: boolean;
    rowsLeft: number;
    stored: string | null;
  }>;
  seedChildLegacyChatTablesForTest(childName: string): Promise<void>;
  childLegacyChatTablesForTest(
    childName: string
  ): Promise<{ tables: string[]; rowsLeft: number; importedChunks: number }>;
  runChild(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
      toolThenText?: boolean;
      milestoneAfterMs?: number;
    },
    runId?: string
  ): Promise<RunAgentToolResult>;
  runChildWithDelayedAbort(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    abortAfterMs: number,
    runId?: string
  ): Promise<RunAgentToolResult>;
  getEventsForTest(): Promise<AgentToolEventMessage[]>;
  childStoredChunkTypesForTest(runId: string): Promise<string[]>;
  reconcileCompletedChildForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    inspection: AgentToolRunInspection;
  }>;
  reconcileRunningChildForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    status: string | null;
  }>;
  reattachStuckTailableChildForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    elapsedMs: number;
    status: string | null;
  }>;
  reconcileMissingChildForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
  }>;
  reconcileStuckChildWithTimeoutForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    elapsedMs: number;
    status: string | null;
  }>;
  scheduleStuckChildRecoveryForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    status: string | null;
  }>;
  scheduleStuckChildRecoveryTwiceForTest(runId?: string): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    status: string | null;
  }>;
  reconcileCompletedChildWithDeferredFinishForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    finishesBeforeDrain: number;
    lifecycleOrder: string[];
  }>;
  reconcileCompletedChildWithFailedStartupForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    lifecycleOrder: string[];
    statusAfterFailedStart: string | null;
    finishesAfterFailedStart: number;
  }>;
  reconcileCompletedChildWithReplayFailureForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
  }>;
  reconcileTwoCompletedChildrenWithThrowingFinishForTest(): Promise<{
    finishes: { run: AgentToolRunInfo; result: AgentToolLifecycleResult }[];
    lifecycleOrder: string[];
  }>;
  releaseChildInjectionHoldForTest(runId: string): Promise<void>;
  runChildWithAttachRaceForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    raceBody: string,
    runId?: string
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }>;
  runChildWithProgressInjectionForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    progressBody: string,
    milestoneBody: string,
    runId?: string
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }>;
  inspectChild(runId: string): Promise<AgentToolRunInspection | null>;
  getChildChunks(
    runId: string,
    afterSequence?: number
  ): Promise<AgentToolStoredChunk[]>;
  getChildMessages(runId: string): Promise<ChatMessage[]>;
  startAndCancelChild(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<AgentToolRunInspection | null>;
  runChildWithTrackedAbortListener(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<{
    result: RunAgentToolResult;
    abortListenerAdded: number;
    abortListenerRemoved: number;
  }>;
  testPreAbortedForwardStreamReleasesReaderLock(): Promise<boolean>;
  forwardMalformedAgentToolStreamForTest(): Promise<AgentToolEventMessage[]>;
  runChildWithInjectedUnrelatedError(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    injectAfterMs: number,
    runId?: string
  ): Promise<RunAgentToolResult>;
  startThreeChildRunsForTest(): Promise<AgentToolRunInspection>;
  startChildWithoutTailForTest(
    input: {
      prompt: string;
      delayMs?: number;
      chunkDelayMs?: number;
      structured?: boolean;
      streamError?: string;
    },
    runId?: string
  ): Promise<AgentToolRunInspection>;
  childRunWithDateInputForTest(): Promise<unknown>;
  childRunWithCircularOutputForTest(): Promise<{
    status: string | undefined;
    output: unknown;
  }>;
  childResetWhileRunStreamsForTest(): Promise<AgentToolRunInspection | null>;
  childCancelQueuedRunForTest(thenReset: boolean): Promise<{
    queued: AgentToolRunInspection | null;
    userTexts: string[];
    chatCalls: string[];
  }>;
  childCancelFinishedRunForTest(): Promise<{
    status: string | undefined;
    after: string | undefined;
    nextTurn: string;
  }>;
  childSignalCancelsQueuedRunForTest(): Promise<{
    atAbort: AgentToolRunInspection | null;
    userTexts: string[];
    chatCalls: string[];
  }>;
  childQueuedRunsKeepTheirOwnBodyForTest(): Promise<{
    storedWhileQueued: unknown;
    second: { status: string | undefined; error: string | undefined };
  }>;
  driveFacetRecoveryOomSealForTest(
    executing: { childName: string; incidentId: string },
    pending: { childName: string; incidentId: string }
  ): Promise<string[]>;
  facetRecoveryIncidentStatusForTest(
    childName: string,
    incidentId: string
  ): Promise<string | null>;
  childHasTaskWakeForTest(childName: string, runId: string): Promise<boolean>;
  driveFacetRecoveryOomBackoffForTest(executing: {
    childName: string;
    incidentId: string;
  }): Promise<string>;
  facetRecoveryOomRunStateForTest(
    childName: string,
    runId: string
  ): Promise<{
    status: string;
    generation: string | null;
    next_at: number | null;
  } | null>;
  driveFacetRecoverySlowOomSealForTest(executing: {
    childName: string;
    incidentId: string;
  }): Promise<string>;
  runChildTurnStoresForTest(): Promise<{
    status: string;
    stores: Array<{ taskRuns: number; fibers: number }>;
  }>;
  seedInterruptedFacetTurnForTest(childName: string): Promise<string>;
  facetWakeTimeForTest(childName: string): Promise<number | null>;
  childOomStrikesForTest(childName: string): Promise<number | null>;
  facetRunStateForTest(
    childName: string,
    runId: string
  ): Promise<string | null>;
  facetOrphanTurnReplayForTest(childName: string): Promise<{
    mirrored: number;
    recoveries: string[];
    state: string | null;
  }>;
  carryReleasedTurnInFacetForTest(childName: string): Promise<{
    roles: string[];
    lastText: string;
    releasedRuns: number;
  }>;
};

function getParent(name = crypto.randomUUID()) {
  return getAgentByName(
    (env as Env).AIChatAgentToolParent,
    name
  ) as Promise<ParentStub>;
}

describe("AIChatAgent as an agent-tool child", () => {
  it("a chat sub-agent moves the old request context at its next start and empties the table, without dropping it", async () => {
    const parent = await getParent();
    const childName = `legacy-context-${crypto.randomUUID()}`;
    await parent.seedChildLegacyRequestContextForTest(childName);
    await parent.resetChildForTest(childName);
    const state = await parent.childLegacyRequestContextForTest(childName);
    // A sub-agent does not drop a table at its first start after an
    // upgrade: it empties it.
    expect(state.tableLeft).toBe(true);
    expect(state.rowsLeft).toBe(0);
    expect(JSON.parse(state.stored ?? "null")).toEqual({
      body: { theme: "dark" }
    });
  });

  it("a chat sub-agent empties the old chat stream tables at its next start instead of dropping them", async () => {
    // A facet that drops old indexed tables at its first start after an
    // upgrade can reset its tree's storage on a deployment. The facet is
    // known only from storage this early: its Agent start has not restored
    // its parent path yet when the stream adapter is built.
    const parent = await getParent();
    const childName = `legacy-${crypto.randomUUID()}`;
    await parent.seedChildLegacyChatTablesForTest(childName);
    await parent.resetChildForTest(childName);
    expect(await parent.childLegacyChatTablesForTest(childName)).toEqual({
      tables: ["cf_ai_chat_stream_chunks", "cf_ai_chat_stream_metadata"],
      rowsLeft: 0,
      importedChunks: 1
    });
  });

  it("returns an error, and settles its row, when the start call fails and the child has no such run", async () => {
    const parent = await getAgentByName(
      env.AIChatAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runChildWhoseStartCallFailsForTest(childHasRun: boolean): Promise<{
          result: unknown;
          parentRow: string | null;
        }>;
      }
    ).runChildWhoseStartCallFailsForTest(false);
    expect(outcome).toEqual({
      result: { status: "error", error: "test: forced reset" },
      parentRow: "error"
    });
  });

  it("waits for the run when the start call fails but the child did start it", async () => {
    const parent = await getAgentByName(
      env.AIChatAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runChildWhoseStartCallFailsForTest(childHasRun: boolean): Promise<{
          result: unknown;
          parentRow: string | null;
        }>;
      }
    ).runChildWhoseStartCallFailsForTest(true);
    expect(outcome).toEqual({
      result: { status: "completed" },
      parentRow: "completed"
    });
  });

  it("numbers the chunks it forwards after a re-attach past the ones it already sent, so clients do not drop them as repeats", async () => {
    const parent = await getAgentByName(
      env.AIChatAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runChildRecoveredOnAShorterStreamForTest(): Promise<{
          status: string;
          sequences: number[];
        }>;
      }
    ).runChildRecoveredOnAShorterStreamForTest();
    expect(outcome.status).toBe("completed");
    // Five chunks before the break, the two the recovered turn had stored
    // when the parent asked again, and two after. A client keys a chunk by
    // its sequence, so each of the nine needs its own.
    expect(outcome.sequences).toHaveLength(9);
    expect(new Set(outcome.sequences).size).toBe(9);
    expect(outcome.sequences).toEqual(
      [...outcome.sequences].sort((a, b) => a - b)
    );
  });

  it("shows a tab every chunk of a child's recovered reply once, when the reply was recovered into a new stream", async () => {
    const parent = await getAgentByName(
      env.AIChatAgentToolParent,
      crypto.randomUUID()
    );
    const { status, runId, live, replay } = await (
      parent as unknown as {
        runChildRecoveredOnANewStreamThenReplayForTest(): Promise<{
          status: string;
          runId: string;
          live: AgentToolEventMessage[];
          replay: AgentToolEventMessage[];
        }>;
      }
    ).runChildRecoveredOnANewStreamThenReplayForTest();
    expect(status).toBe("completed");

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
    // Live, a tab is sent the recovered reply whole: also the two chunks
    // the child stored before the parent asked again.
    expect(shown(live)).toBe("a0a1a2a3a4r0r1r2r3");
    // A tab that saw it all and reconnects shows nothing twice.
    expect(shown([...live, ...replay])).toBe("a0a1a2a3a4r0r1r2r3");
    // A tab that left after a2 and reconnects has the recovered reply
    // whole, after what it had seen.
    const left = live.findIndex(
      (frame) =>
        frame.event.kind === "chunk" && frame.event.body.includes('"a2"')
    );
    expect(left).toBeGreaterThan(0);
    expect(shown([...live.slice(0, left + 1), ...replay])).toBe(
      "a0a1a2r0r1r2r3"
    );
  });

  // With a name for its stream the child's names decide; with none, only
  // the store's length against the last STORED chunk delivered does, and a
  // progress frame must not count as one.
  it.each([
    ["names its stream", true],
    ["gives its stream no name", false]
  ] as const)(
    "does not send a child's stored chunks again when its tail broke right after a progress frame (the child %s)",
    async (_label, named) => {
      const parent = await getAgentByName(
        env.AIChatAgentToolParent,
        crypto.randomUUID()
      );
      const { status, live } = await (
        parent as unknown as {
          runChildCutAfterAProgressFrameForTest(named: boolean): Promise<{
            status: string;
            runId: string;
            live: AgentToolEventMessage[];
          }>;
        }
      ).runChildCutAfterAProgressFrameForTest(named);
      expect(status).toBe("completed");
      // A progress frame has a place in the stream and is not stored: it must
      // not make the store look like another stream's, whose chunks would
      // all be sent again under new numbers.
      const deltas = live.flatMap((frame) =>
        frame.event.kind === "chunk" && frame.event.body.includes("text-delta")
          ? [
              `${frame.sequence}:${(JSON.parse(frame.event.body) as { delta: string }).delta}`
            ]
          : []
      );
      // By place: a0 and a1 at 0 and 1, the progress frame at 2, a2 and a3
      // at 3 and 4 (`started` is event 0).
      expect(deltas).toEqual(["1:a0", "2:a1", "4:a2", "5:a3"]);
    }
  );

  it("does not wait for good on a tail the child never closes: it asks the child, and returns the run's status", async () => {
    const parent = await getAgentByName(
      env.AIChatAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runChildWhoseTailNeverClosesForTest(): Promise<{
          status: string;
          inspections: number;
          parentRow: string | null;
        }>;
      }
    ).runChildWhoseTailNeverClosesForTest();
    expect(outcome.status).toBe("aborted");
    expect(outcome.parentRow).toBe("aborted");
  });

  it("gives up as interrupted, not error, when the run stays open past the parent's no-progress budget", async () => {
    const parent = await getAgentByName(
      env.AIChatAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runChildThatNeverRecoversForTest(): Promise<{
          status: string;
          reason?: string;
          childStillRunning?: boolean;
          parentRow: string | null;
        }>;
      }
    ).runChildThatNeverRecoversForTest();
    expect(outcome).toEqual({
      status: "interrupted",
      reason: "no-progress",
      childStillRunning: true,
      parentRow: "interrupted"
    });
  });

  it("waits for a run whose child isolate reset, and returns the status the child's recovery reached", async () => {
    const parent = await getAgentByName(
      env.AIChatAgentToolParent,
      crypto.randomUUID()
    );
    const outcome = await (
      parent as unknown as {
        runChildThroughResetForTest(): Promise<{
          result: { status: string; error?: string };
          parentRow: string | null;
          child: { status: string; error?: string } | null;
        }>;
      }
    ).runChildThroughResetForTest();
    // The reset broke the parent's tail. The child's chat recovery finished
    // the turn, and that is what the parent's model is told.
    expect(outcome.child?.status).toBe("completed");
    expect(outcome.result.status).toBe("completed");
    expect(outcome.result.error).toBeUndefined();
    expect(outcome.parentRow).toBe("completed");
  }, 30_000);

  it("seals the executing facet's recovery incident when the root alarm breaker seals", async () => {
    const parentName = crypto.randomUUID();
    const parent = await getParent(parentName);
    const executing = {
      childName: crypto.randomUUID(),
      incidentId: `facet-oom-${crypto.randomUUID()}`
    };
    const pending = {
      childName: crypto.randomUUID(),
      incidentId: `facet-pending-${crypto.randomUUID()}`
    };

    const [executingRunId, pendingRunId] =
      await parent.driveFacetRecoveryOomSealForTest(executing, pending);
    // The breaker resets the alarm-owning root after its writes settle. Read
    // through a fresh stub so the assertion does not race the condemned RPC
    // session.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const freshParent = await getParent(parentName);

    // The struck run's wake is gone, by the breaker in the sub-agent that
    // owns the run.
    expect(
      await freshParent.childHasTaskWakeForTest(
        executing.childName,
        executingRunId
      )
    ).toBe(false);

    // Tasks backs off per struck run instead of Scheduler's old blanket
    // purge-on-seal: a pending incident that never came due this cycle
    // keeps its wake and stays scheduled.
    expect(
      await freshParent.childHasTaskWakeForTest(pending.childName, pendingRunId)
    ).toBe(true);
  });

  it("backs off a routed facet's own claim on a non-sealing strike, not just the root's mirror", async () => {
    const parentName = crypto.randomUUID();
    const parent = await getParent(parentName);
    const executing = {
      childName: crypto.randomUUID(),
      incidentId: `facet-backoff-${crypto.randomUUID()}`
    };

    const runId = await parent.driveFacetRecoveryOomBackoffForTest(executing);
    // Same deferred-reset caution as the sealing test above.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const freshParent = await getParent(parentName);

    const runState = await freshParent.facetRecoveryOomRunStateForTest(
      executing.childName,
      runId
    );
    // The facet's own claim is cleared and its deadline backed off — not
    // just the root's mirror job, which the platform breaker already
    // backs off on its own. A claim left untouched here would let any
    // facet startup before the backoff elapses read it as an interrupted
    // attempt and reconcile it due again now, resurrecting the run through
    // the breaker.
    expect(runState?.status).toBe("running");
    expect(runState?.generation).toBeNull();
    expect(runState?.next_at).toBeGreaterThan(Date.now());
  });

  it("does not wake a struck facet run early when the root restarts, so its strikes stand", async () => {
    const parentName = crypto.randomUUID();
    const parent = await getParent(parentName);
    const executing = {
      childName: crypto.randomUUID(),
      incidentId: `facet-backoff-restart-${crypto.randomUUID()}`
    };
    await parent.driveFacetRecoveryOomBackoffForTest(executing);
    // The strike resets the root's isolate. A request then restarts it,
    // during the breaker's backoff.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const restarted = await getParent(parentName);
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The struck run keeps the backoff deadline: the root's wake for the
    // sub-agent may drive it, but the run is not due, so no early attempt
    // reads as a clean pass that clears the strike.
    expect(
      await restarted.facetWakeTimeForTest(executing.childName)
    ).toBeGreaterThan(Date.now() + 1_000);
    expect(await restarted.childOomStrikesForTest(executing.childName)).toBe(1);

    // The facet starts again and re-sends its deadline, which knows nothing
    // of the strike. A second root restart must still leave the run alone.
    await restarted.facetRecoveryIncidentStatusForTest(
      executing.childName,
      executing.incidentId
    );
    // A root eviction takes its sub-agents with it; the test runtime keeps
    // them, so reset the sub-agent here as the platform would.
    await restarted.resetChildForTest(executing.childName);
    await evictDurableObject(restarted as unknown as DurableObjectStub);
    const again = await getParent(parentName);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      await again.facetWakeTimeForTest(executing.childName)
    ).toBeGreaterThan(Date.now() + 1_000);
    expect(await again.childOomStrikesForTest(executing.childName)).toBe(1);
  });

  it("seals a routed run whose failure lands after root detaches at the dispatch budget", async () => {
    const parentName = crypto.randomUUID();
    const parent = await getParent(parentName);
    const executing = {
      childName: crypto.randomUUID(),
      incidentId: `facet-slow-oom-${crypto.randomUUID()}`
    };

    // Root's own dispatch budget (5s) elapses well before the facet's
    // ~6.5s delayed failure — this call returns once root detaches, not
    // once the run actually fails.
    const runId = await parent.driveFacetRecoverySlowOomSealForTest(executing);
    // The failure that arrives after root detached must still be seen:
    // this is exactly the gap a routed dispatch that discards its
    // still-pending call (instead of tracking it) would miss entirely.
    await vi.waitFor(
      async () => {
        const freshParent = await getParent(parentName);
        expect(
          await freshParent.childHasTaskWakeForTest(executing.childName, runId)
        ).toBe(false);
      },
      { timeout: 12_000, interval: 200 }
    );
  }, 20_000);

  it("keeps a routed run's claim mirrored on root after root detaches at the dispatch budget", async () => {
    // Its own root: the run's late failure seals that root's breaker and
    // resets its isolate, which must not land in a later test.
    const parentName = crypto.randomUUID();
    const parent = await getParent(parentName);
    const executing = {
      childName: crypto.randomUUID(),
      incidentId: `facet-slow-oom-mirror-${crypto.randomUUID()}`
    };

    // Returns once root's own budget wins (~5s), well before the facet's
    // ~6.5s delayed failure. If root's own stale outcome deletes the
    // mirror job here — instead of the facet's claim-time push already
    // having overwritten it — a hung or interrupted attempt has no alarm
    // left to resume it at all, regardless of whether this specific
    // attempt eventually settles cleanly.
    const runId = await parent.driveFacetRecoverySlowOomSealForTest(executing);

    expect(
      await parent.childHasTaskWakeForTest(executing.childName, runId)
    ).toBe(true);

    // The delayed failure lands and seals inside this test.
    await vi.waitFor(
      async () => {
        const freshParent = await getParent(parentName);
        expect(
          await freshParent.childHasTaskWakeForTest(executing.childName, runId)
        ).toBe(false);
      },
      { timeout: 12_000, interval: 200 }
    );
  }, 20_000);

  it("runs a facet's chat turn as a Task run on the facet, not a legacy fiber", async () => {
    const parent = await getParent();

    const { status, stores } = await parent.runChildTurnStoresForTest();

    expect(status).toBe("completed");
    // Read while the child's turn ran: its durable record is the chat-turn
    // Task run, so an interrupted turn replays like a root agent's.
    expect(stores).toEqual([{ taskRuns: 1, fibers: 0 }]);
  });

  it("recovers a facet's chat turn soon after the root restarts, not at its claim deadline", async () => {
    const name = crypto.randomUUID();
    const childName = crypto.randomUUID();
    const parent = await getParent(name);
    const runId = await parent.seedInterruptedFacetTurnForTest(childName);
    expect(await parent.facetWakeTimeForTest(childName)).toBeGreaterThan(
      Date.now() + 300_000
    );

    // The root resets and takes its facets with it. Nothing calls the facet,
    // nor the root: its own alarm (keep-alive or deadman, well before the
    // claim deadline) starts it and drives what is due in one invocation.
    await evictDurableObject(parent as unknown as DurableObjectStub);
    const namespace = (env as Env).AIChatAgentToolParent;
    // The alarm ran: the start came from it, not from the request below.
    expect(
      await runDurableObjectAlarm(namespace.get(namespace.idFromName(name)))
    ).toBe(true);
    const restarted = await getParent(name);

    // The restarted root re-drives the facet's wake at once: the facet starts,
    // reclaims the interrupted attempt and settles the run, which removes the
    // mirror. Read only the root until then: a call to the facet would start
    // it and hide a wake left at the claim deadline.
    const deadline = Date.now() + 5_000;
    let wake = await restarted.facetWakeTimeForTest(childName);
    while (wake !== null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      wake = await restarted.facetWakeTimeForTest(childName);
    }
    expect(wake).toBeNull();
    expect(await restarted.facetRunStateForTest(childName, runId)).toBe(
      "completed"
    );
  }, 15_000);

  it("replays a facet's interrupted chat-turn Task run from the root alarm into chat recovery", async () => {
    const parent = await getParent();
    const result = await parent.facetOrphanTurnReplayForTest(
      crypto.randomUUID()
    );
    expect(result).toEqual({
      mirrored: 1,
      recoveries: ["req-orphan"],
      state: "completed"
    });
  });

  it("carries a chat turn an earlier version left cut off in a sub-agent onto that sub-agent's chat lane", async () => {
    const parent = await getParent();
    const childName = crypto.randomUUID();

    const carried = await parent.carryReleasedTurnInFacetForTest(childName);

    // The sub-agent's own lane ran the turn: the reply is continued in
    // place, and nothing of the earlier version's is left to run.
    expect(carried.roles).toEqual(["user", "assistant"]);
    expect(carried.lastText).toContain("Partial");
    expect(carried.lastText.length).toBeGreaterThan("Partial".length);
    expect(carried.releasedRuns).toBe(0);
  });

  it("in a sub-agent, carries released rows and empties their table instead of dropping it", async () => {
    const result = await (await getParent()).childFacetCarryForTest();
    expect(result).toEqual({
      status: "completed",
      tablesLeft: ["cf_ai_chat_agent_tool_runs"],
      rowsLeft: 0
    });
  });

  it("runs an AIChatAgent child and returns summary, output, events, and chunks", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const result = await parent.runChild({ prompt: "write the report" }, runId);

    expect(result).toMatchObject({
      runId,
      agentType: "AIChatAgentToolChild",
      status: "completed",
      summary: "AIChat child handled: write the report",
      output: "AIChat child handled: write the report"
    });

    const events = await parent.getEventsForTest();
    // The reply's own start (with its message id) comes first, then the
    // model's five chunks: what a live parent gets, also when the run
    // settled before its parent followed it (its stream is kept).
    expect(events.map((event) => event.event.kind)).toEqual([
      "started",
      "chunk",
      "chunk",
      "chunk",
      "chunk",
      "chunk",
      "chunk",
      "finished"
    ]);

    const inspection = await parent.inspectChild(runId);
    expect(inspection).toMatchObject({
      runId,
      status: "completed",
      summary: "AIChat child handled: write the report",
      output: "AIChat child handled: write the report"
    });
    expect(inspection?.requestId).toBeTruthy();
    expect(inspection?.streamId).toBeTruthy();

    const chunks = await parent.getChildChunks(runId);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]?.sequence).toBe(0);
    expect(
      chunks.some((chunk) => chunk.body.includes("write the report"))
    ).toBe(true);

    // Each forwarded chunk must be an individual, unpacked chunk event — never
    // a packed segment array — and sequences must be contiguous per chunk so a
    // tailing parent can switch from stored replay to the live counter without
    // gaps. Guards the chunk-packing storage format (segment rows are unpacked
    // back into per-chunk bodies before forwarding).
    chunks.forEach((chunk, i) => {
      expect(chunk.sequence).toBe(i);
      const parsed = JSON.parse(chunk.body) as unknown;
      expect(Array.isArray(parsed)).toBe(false);
      expect(parsed).toMatchObject({ type: expect.any(String) });
    });

    const laterChunks = await parent.getChildChunks(runId, 0);
    expect(laterChunks.every((chunk) => chunk.sequence > 0)).toBe(true);
    // afterSequence is a per-chunk cursor: everything past sequence 0.
    expect(laterChunks).toEqual(chunks.slice(1));
  });

  // With no delay the turn writes its last chunks as it ends: the parent
  // still gets every one.
  it.each([30, 0])(
    "forwards every step of a multi-step reply to its parent (%i ms between chunks)",
    async (chunkDelayMs) => {
      const parent = await getParent();
      const runId = crypto.randomUUID();
      const result = await parent.runChild(
        {
          prompt: "look it up",
          chunkDelayMs,
          toolThenText: true,
          milestoneAfterMs: 50
        },
        runId
      );
      expect(result.status).toBe("completed");
      const chunks = (await parent.getEventsForTest())
        .filter((event) => event.event.kind === "chunk")
        .map(
          (event) =>
            (
              JSON.parse(
                (event.event as { kind: "chunk"; body: string }).body
              ) as { type: string }
            ).type
        );
      // The tool step (with the milestone reported meanwhile), then the
      // text step, then the finish.
      expect(chunks).toContain("data-agent-milestone");
      expect(chunks).toContain("tool-output-available");
      expect(chunks).toContain("text-delta");
      expect(chunks.filter((type) => type === "finish-step")).toHaveLength(2);
      expect(chunks.at(-1)).toBe("finish");
    }
  );

  it("forwards the reply's finish to a parent that follows the run live", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();
    // Slow chunks: the parent follows the run while it streams.
    const result = await parent.runChild(
      { prompt: "stream slowly", chunkDelayMs: 30 },
      runId
    );
    expect(result.status).toBe("completed");
    const chunks = (await parent.getEventsForTest())
      .filter((event) => event.event.kind === "chunk")
      .map(
        (event) =>
          (
            JSON.parse(
              (event.event as { kind: "chunk"; body: string }).body
            ) as { type: string }
          ).type
      );
    // Live: the model's two deltas (a replay of the stored reply has one),
    // and the message ends with its finish.
    expect(chunks.filter((type) => type === "text-delta")).toHaveLength(2);
    expect(chunks.at(-1)).toBe("finish");
  });

  it("forwards a chunk that lands in the tail attach window (#1589)", async () => {
    // A sub-agent that proxies a remote `toUIMessageStreamResponse()` streams
    // chunks at network pace, so a chunk routinely lands in the window between
    // the parent draining the stored backlog and attaching its live forwarder.
    // Before the fix that chunk was stored but never forwarded — it vanished
    // from the parent's stream, leaving tool parts stuck at `input-available`.
    const parent = await getParent();
    const runId = crypto.randomUUID();
    const raceBody = JSON.stringify({
      type: "tool-output-available",
      toolCallId: "race-1589",
      output: "race-output-1589"
    });

    onTestFinished(() => parent.releaseChildInjectionHoldForTest(runId));
    const { result, events } = await parent.runChildWithAttachRaceForTest(
      { prompt: "proxy remote tool output", chunkDelayMs: 30 },
      raceBody,
      runId
    );

    expect(result.status).toBe("completed");

    const chunkBodies = events
      .filter((event) => event.event.kind === "chunk")
      .map((event) => (event.event as { kind: "chunk"; body: string }).body);
    expect(chunkBodies).toContain(raceBody);
  });

  it("hands a later reader a finished run's milestone, not its transient progress", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();
    const result = await parent.runChild(
      {
        prompt: "look it up",
        chunkDelayMs: 30,
        toolThenText: true,
        milestoneAfterMs: 50
      },
      runId
    );
    expect(result.status).toBe("completed");
    // While the run ran, its parent was sent both.
    const live = (await parent.getEventsForTest())
      .filter((event) => event.event.kind === "chunk")
      .map(
        (event) =>
          (
            JSON.parse(
              (event.event as { kind: "chunk"; body: string }).body
            ) as { type: string }
          ).type
      );
    expect(live).toContain("data-agent-progress");
    expect(live).toContain("data-agent-milestone");
    // What is read of the run afterwards (a tab that connects later is
    // replayed these) holds the milestone and no progress.
    const stored = await parent.childStoredChunkTypesForTest(runId);
    expect(stored).toContain("data-agent-milestone");
    expect(stored).not.toContain("data-agent-progress");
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
    // parent. This lands both frames in the same drain↔register attach window
    // the #1589 fix addresses and asserts they arrive verbatim.
    const parent = await getParent();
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

    onTestFinished(() => parent.releaseChildInjectionHoldForTest(runId));
    const { result, events } =
      await parent.runChildWithProgressInjectionForTest(
        { prompt: "report progress while proxied", chunkDelayMs: 30 },
        progressBody,
        milestoneBody,
        runId
      );

    expect(result.status).toBe("completed");

    const chunkBodies = events
      .filter((event) => event.event.kind === "chunk")
      .map((event) => (event.event as { kind: "chunk"; body: string }).body);
    expect(chunkBodies).toContain(progressBody);
    expect(chunkBodies).toContain(milestoneBody);
  });

  it("finalizes lifecycle hooks and terminal events during parent recovery reconciliation", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes, inspection } =
      await parent.reconcileCompletedChildForTest(
        { prompt: "recover completed child" },
        runId
      );

    expect(inspection).toMatchObject({
      runId,
      status: "completed",
      summary: "AIChat child handled: recover completed child",
      output: "AIChat child handled: recover completed child"
    });
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "test-tool-call",
          agentType: "AIChatAgentToolChild",
          status: "completed",
          inputPreview: "recover completed child",
          display: { name: "test child" }
        }),
        result: expect.objectContaining({
          status: "completed",
          summary: "AIChat child handled: recover completed child"
        })
      }
    ]);
    expect(events.map((event) => event.event.kind)).toContain("finished");
    expect(events.at(-1)).toMatchObject({
      parentToolCallId: "test-tool-call",
      event: {
        kind: "finished",
        runId,
        summary: "AIChat child handled: recover completed child"
      }
    });
  });

  it("re-attaches a still-running recovered child and finalizes it completed (#1630)", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes, status } =
      await parent.reconcileRunningChildForTest(
        { prompt: "child completes during reattach" },
        runId
      );

    expect(status).toBe("completed");
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "test-tool-call",
          agentType: "AIChatAgentToolChild",
          status: "completed",
          inputPreview: "child completes during reattach"
        }),
        result: expect.objectContaining({
          status: "completed"
        })
      }
    ]);
    expect(events.map((event) => event.event.kind)).toContain("finished");
    expect(events.at(-1)).toMatchObject({
      parentToolCallId: "test-tool-call",
      event: {
        kind: "finished",
        runId
      }
    });
  });

  it("bounds re-attach when a tail-able child never reaches terminal (#1630)", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { finishes, elapsedMs, status } =
      await parent.reattachStuckTailableChildForTest(runId);

    expect(elapsedMs).toBeLessThan(5000);
    expect(status).toBe("interrupted");
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "test-tool-call",
          agentType: "AIChatAgentToolChild",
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

  it("marks uninspectable recovered children interrupted and emits lifecycle events", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes } =
      await parent.reconcileMissingChildForTest(runId);

    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "test-tool-call",
          agentType: "MissingAgentToolChild",
          status: "interrupted",
          inputPreview: "missing child"
        }),
        result: expect.objectContaining({
          status: "interrupted",
          error: "Agent tool run could not be inspected during parent recovery."
        })
      }
    ]);
    expect(events.at(-1)).toMatchObject({
      parentToolCallId: "test-tool-call",
      event: {
        kind: "interrupted",
        runId,
        error: "Agent tool run could not be inspected during parent recovery."
      }
    });
  });

  it("bounds recovery when child facet startup never completes", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes, elapsedMs, status } =
      await parent.reconcileStuckChildWithTimeoutForTest(runId);

    // The parent asks an unreachable child for at most 2 s.
    expect(elapsedMs).toBeLessThan(4000);
    expect(status).toBe("interrupted");
    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          parentToolCallId: "test-tool-call",
          agentType: "StuckAgentToolChild",
          status: "interrupted",
          inputPreview: "stuck child"
        }),
        result: expect.objectContaining({
          status: "interrupted",
          error: "Agent tool run inspection timed out during parent recovery."
        })
      }
    ]);
    expect(events.at(-1)).toMatchObject({
      parentToolCallId: "test-tool-call",
      event: {
        kind: "interrupted",
        runId,
        error: "Agent tool run inspection timed out during parent recovery."
      }
    });
  });

  it("runs scheduled startup recovery in the background and finalizes stale rows", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes, status } =
      await parent.scheduleStuckChildRecoveryForTest(runId);

    expect(status).toBe("interrupted");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({
      run: expect.objectContaining({
        runId,
        agentType: "StuckAgentToolChild",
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

  it("keeps scheduled startup recovery single-flight", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes, status } =
      await parent.scheduleStuckChildRecoveryTwiceForTest(runId);

    expect(status).toBe("interrupted");
    expect(finishes).toHaveLength(1);
    expect(
      events.filter((event) => event.event.kind === "interrupted")
    ).toHaveLength(1);
  });

  it("defers recovered finish hooks until after startup work", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes, finishesBeforeDrain, lifecycleOrder } =
      await parent.reconcileCompletedChildWithDeferredFinishForTest(
        { prompt: "deferred finish child" },
        runId
      );

    expect(finishesBeforeDrain).toBe(0);
    expect(events.at(-1)).toMatchObject({
      event: { kind: "finished", runId }
    });
    expect(finishes).toHaveLength(1);
    expect(lifecycleOrder).toEqual(["after-on-start", `finish:${runId}`]);
  });

  it("runs a recovered run's finish hook only after a start that succeeds", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const {
      events,
      finishes,
      lifecycleOrder,
      statusAfterFailedStart,
      finishesAfterFailedStart
    } = await parent.reconcileCompletedChildWithFailedStartupForTest(
      { prompt: "failed startup child" },
      runId
    );

    expect(statusAfterFailedStart).toBe("running");
    expect(finishesAfterFailedStart).toBe(0);
    expect(finishes).toHaveLength(1);
    expect(lifecycleOrder).toEqual(["on-start-error", `finish:${runId}`]);
    expect(events.at(-1)).toMatchObject({
      event: {
        kind: "finished",
        runId,
        summary: "AIChat child handled: failed startup child"
      }
    });
  });

  it("still finalizes recovery when stored chunk replay fails", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const { events, finishes } =
      await parent.reconcileCompletedChildWithReplayFailureForTest(
        { prompt: "replay failure child" },
        runId
      );

    expect(finishes).toEqual([
      {
        run: expect.objectContaining({
          runId,
          status: "completed",
          inputPreview: "replay failure child"
        }),
        result: expect.objectContaining({
          status: "completed",
          summary: "AIChat child handled: replay failure child"
        })
      }
    ]);
    expect(events.map((event) => event.event.kind)).toEqual(["finished"]);
    expect(events.at(-1)).toMatchObject({
      event: {
        kind: "finished",
        runId,
        summary: "AIChat child handled: replay failure child"
      }
    });
  });

  it("continues draining recovered finish hooks when one hook throws", async () => {
    const parent = await getParent();

    const { finishes, lifecycleOrder } =
      await parent.reconcileTwoCompletedChildrenWithThrowingFinishForTest();

    expect(finishes).toHaveLength(2);
    expect(lifecycleOrder).toEqual(
      finishes.map(({ run }) => `finish:${run.runId}`)
    );
  });

  it("returns the retained parent registry result without re-running the child", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const first = await parent.runChild({ prompt: "only once" }, runId);
    const second = await parent.runChild({ prompt: "changed input" }, runId);

    expect(first.status).toBe("completed");
    expect(second).toMatchObject({
      runId,
      status: "completed",
      summary: "AIChat child handled: only once"
    });

    const messages = await parent.getChildMessages(runId);
    expect(messages.filter((message) => message.role === "user")).toHaveLength(
      1
    );
    expect(
      messages
        .filter((message) => message.role === "user")
        .flatMap((message) => message.parts)
        .some((part) => part.type === "text" && part.text === "only once")
    ).toBe(true);
  });

  it("persists structured output for idempotent runId reads", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const first = await parent.runChild(
      { prompt: "structured output", structured: true },
      runId
    );
    const second = await parent.runChild(
      { prompt: "changed input", structured: true },
      runId
    );

    expect(first).toMatchObject({
      runId,
      status: "completed",
      summary: "structured:structured output",
      output: { handledPrompt: "structured output", messageCount: 2 }
    });
    expect(second).toEqual(first);
  });

  // A run's input goes with its turn. Three runs started together: the
  // second used to read whatever body was stored when its turn started.
  it("runs each of three queued runs with its own input", async () => {
    const parent = await getParent();
    const inspection = await parent.startThreeChildRunsForTest();
    expect(inspection).toMatchObject({ status: "error", error: "boom" });
  });

  it("marks AIChatAgent stream error chunks as failed agent-tool runs", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const result = await parent.runChild(
      { prompt: "fail please", streamError: "model stream failed" },
      runId
    );

    expect(result).toMatchObject({
      runId,
      status: "error",
      error: "model stream failed"
    });

    const events = await parent.getEventsForTest();
    expect(events.map((event) => event.event.kind)).toContain("error");
  });

  it("does not contaminate a run's terminal status with an unrelated turn's error frame (#1575)", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    // While the child run streams, an error frame from an UNRELATED turn (a
    // request id that belongs to no run) is broadcast on the child. Before
    // #1575 the error was stamped onto every active forwarder's run and this
    // healthy run finalized as `error`.
    const result = await parent.runChildWithInjectedUnrelatedError(
      { prompt: "stay healthy", chunkDelayMs: 60 },
      100,
      runId
    );

    expect(result).toMatchObject({ runId, status: "completed" });
  });

  it("marks an in-band stream error as error with no tailer attached (#1575)", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    // The run is started directly and never tailed — terminal status must
    // come from the child turn's own result, not forwarding side effects.
    const inspection = await parent.startChildWithoutTailForTest(
      { prompt: "fail untailed", streamError: "untailed failure" },
      runId
    );

    expect(inspection).toMatchObject({
      runId,
      status: "error",
      error: "untailed failure"
    });
  });

  it("keeps concurrent child runs' error state isolated (#1575)", async () => {
    const parent = await getParent();
    const runA = crypto.randomUUID();
    const runB = crypto.randomUUID();

    const [a, b] = await Promise.all([
      parent.runChild(
        {
          prompt: "failing run",
          streamError: "run A failed",
          chunkDelayMs: 40
        },
        runA
      ),
      parent.runChild({ prompt: "healthy run", chunkDelayMs: 40 }, runB)
    ]);

    expect(a).toMatchObject({
      runId: runA,
      status: "error",
      error: "run A failed"
    });
    expect(b).toMatchObject({ runId: runB, status: "completed" });
  });

  it("propagates parent abort signals into AIChatAgent agent-tool runs", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const result = await parent.runChildWithDelayedAbort(
      { prompt: "abort over parent signal", chunkDelayMs: 30 },
      40,
      runId
    );

    expect(result).toMatchObject({
      runId,
      status: "aborted",
      error: "test abort"
    });
  });

  it("removes the parent abort listener after a normal agent-tool run", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const result = await parent.runChildWithTrackedAbortListener(
      { prompt: "listener cleanup" },
      runId
    );

    expect(result.result).toMatchObject({
      runId,
      status: "completed"
    });
    expect(result.abortListenerAdded).toBeGreaterThan(0);
    expect(result.abortListenerRemoved).toBe(result.abortListenerAdded);
  });

  it("does not leave a reader lock when stream forwarding starts pre-aborted", async () => {
    const parent = await getParent();

    await expect(
      parent.testPreAbortedForwardStreamReleasesReaderLock()
    ).resolves.toBe(true);
  });

  it("skips malformed agent-tool stream frames without failing forwarding", async () => {
    const parent = await getParent();

    const events = await parent.forwardMalformedAgentToolStreamForTest();

    expect(events.map((event) => event.event)).toEqual([
      expect.objectContaining({
        kind: "chunk",
        body: "first good frame"
      }),
      expect.objectContaining({
        kind: "chunk",
        body: "second good frame"
      })
    ]);
  });

  it("cancels a running AIChatAgent child run", async () => {
    const parent = await getParent();
    const runId = crypto.randomUUID();

    const inspection = await parent.startAndCancelChild(
      { prompt: "too slow", delayMs: 250 },
      runId
    );

    expect(inspection).toMatchObject({
      runId,
      status: "aborted"
    });
  });

  it("hands a live run's output hook the input as it was passed, not its stored copy", async () => {
    await expect(
      (await getParent()).childRunWithDateInputForTest()
    ).resolves.toEqual({ inputIsDate: true });
  });

  it("completes a run whose output JSON cannot hold, storing it as its string", async () => {
    await expect(
      (await getParent()).childRunWithCircularOutputForTest()
    ).resolves.toEqual({ status: "completed", output: "[object Object]" });
  });

  it("records a chat reset while the run streams as an error, like a reset in the queue", async () => {
    const inspection = await (
      await getParent()
    ).childResetWhileRunStreamsForTest();
    expect(inspection).toMatchObject({
      status: "error",
      error: "Agent tool run was skipped because the chat was cleared."
    });
  });

  it("never starts a run cancelled while its turn waited in the queue", async () => {
    const result = await (await getParent()).childCancelQueuedRunForTest(false);
    expect(result.queued).toMatchObject({ status: "aborted", error: "stop" });
    // Its input was not stored and the model was not called for it.
    expect(result.userTexts).toEqual(["first run"]);
    expect(result.chatCalls).toEqual(["first run"]);
  });

  it("keeps a cancelled run aborted when a chat reset then skips its queued turn", async () => {
    const result = await (await getParent()).childCancelQueuedRunForTest(true);
    expect(result.queued).toMatchObject({ status: "aborted", error: "stop" });
  });

  it("a cancel for a run that already finished aborts no other turn", async () => {
    const result = await (await getParent()).childCancelFinishedRunForTest();
    expect(result.status).toBe("completed");
    // The finished run is left as it was, and the next turn runs.
    expect(result.after).toBe("completed");
    expect(result.nextTurn).toBe("completed");
  });

  it("the parent's signal cancels a queued run at once, and the run never starts", async () => {
    const result = await (
      await getParent()
    ).childSignalCancelsQueuedRunForTest();
    // Recorded while the run ahead of it still held the queue.
    expect(result.atAbort).toMatchObject({
      status: "aborted",
      error: "parent stopped"
    });
    expect(result.userTexts).toEqual(["first run"]);
    expect(result.chatCalls).toEqual(["first run"]);
  });

  it("runs each queued run with its own input, and never stores it as the request context", async () => {
    const result = await (
      await getParent()
    ).childQueuedRunsKeepTheirOwnBodyForTest();
    // A run's input goes to its own turn only: it is never the stored
    // request context, while the run waits or while it runs.
    expect(result.storedWhileQueued).toBeUndefined();
    expect(result.second).toEqual({ status: "error", error: "boom" });
  });
});
