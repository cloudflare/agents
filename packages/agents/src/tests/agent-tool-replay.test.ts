import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "..";
import type { AgentToolEventMessage } from "../agent-tool-types";
import {
  agentToolEventDedupeKey,
  applyAgentToolEvent,
  createAgentToolEventState
} from "../chat/agent-tools";

const textStart = JSON.stringify({ type: "text-start", id: "t" });
const textDelta = (delta: string) =>
  JSON.stringify({ type: "text-delta", id: "t", delta });

/** Reduce frames the way `useAgentToolEvents` does, deduping replay vs live. */
function reduceClient(frames: AgentToolEventMessage[]) {
  const seen = new Set<string>();
  let state = createAgentToolEventState();
  for (const frame of frames) {
    const key = agentToolEventDedupeKey(frame);
    if (seen.has(key)) continue;
    seen.add(key);
    state = applyAgentToolEvent(state, frame);
  }
  return state;
}

function runText(
  state: ReturnType<typeof createAgentToolEventState>,
  runId: string
): string {
  return (state.runsById[runId]?.parts ?? [])
    .map((part) => ("text" in part ? String(part.text) : ""))
    .join("");
}

describe("a replay of a child whose chunk log carries its milestones", () => {
  it("numbers live chunks as the child's stream does when a milestone comes first", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `live-positions-lead-${crypto.randomUUID()}`
    );
    const milestoneBody = JSON.stringify({
      type: "data-agent-milestone",
      data: { name: "begin", sequence: 0, at: 1 }
    });
    const { live, replay } = await agent.captureLiveAndReplayForTest({
      runId: "run-live-positions-lead",
      chunkBodies: [milestoneBody, textStart, textDelta("a"), textDelta("b")]
    });
    const positions = (frames: AgentToolEventMessage[]) =>
      frames
        .filter((frame) => frame.event.kind === "chunk")
        .map((frame) => frame.sequence);
    expect(new Set(positions(live)).size).toBe(4);
    expect(positions(replay)).toEqual(positions(live));
  });

  it("numbers live chunks as the child's stream does, a stored milestone included", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `live-positions-${crypto.randomUUID()}`
    );
    const milestoneBody = JSON.stringify({
      type: "data-agent-milestone",
      data: { name: "found", sequence: 0, at: 1 }
    });
    const { live, replay } = await agent.captureLiveAndReplayForTest({
      runId: "run-live-positions",
      chunkBodies: [textStart, milestoneBody, textDelta("a"), textDelta("b")]
    });
    const positions = (frames: AgentToolEventMessage[]) =>
      frames
        .filter((frame) => frame.event.kind === "chunk")
        .map((frame) => frame.sequence);
    // Each chunk at its own place, once: live as a later replay gives it.
    expect(new Set(positions(live)).size).toBe(4);
    expect(positions(replay)).toEqual(positions(live));
  });

  it("sends each milestone once", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-kept-milestone-${crypto.randomUUID()}`
    );
    const milestoneBody = JSON.stringify({
      type: "data-agent-milestone",
      data: { name: "found", sequence: 0, at: 1 }
    });
    const { replay } = await agent.captureLiveAndReplayForTest({
      runId: "run-kept-milestone",
      chunkBodies: [textStart, milestoneBody, textDelta("done")],
      milestones: [{ beforeChunk: 99, name: "found" }]
    });
    const milestones = replay.filter(
      (frame) =>
        frame.event.kind === "chunk" &&
        (frame.event as { body: string }).body.includes("data-agent-milestone")
    );
    expect(milestones).toHaveLength(1);
  });
});

describe("an awaited agent-tool run whose tail breaks, and whose child has ended", () => {
  // The parent followed nothing live. A tab that is watching must still
  // be shown the run: the stored chunks (held back under terminal
  // delivery), and the milestone the child recorded, which is not in its
  // chunk log.
  it.each([
    ["full", 1],
    ["terminal", 0]
  ] as const)(
    "shows the run's milestone live, once, and its chunks as the delivery says (%s)",
    async (eventDelivery, deltas) => {
      const agent = await getAgentByName(
        env.TestAgentToolReplayAgent,
        `tail-breaks-${crypto.randomUUID()}`
      );
      const { live } = await agent.captureLiveAndReplayForTest({
        runId: "run-tail-breaks",
        chunkBodies: [textStart, textDelta("done")],
        milestones: [{ beforeChunk: 1, name: "found" }],
        tailBreaks: true,
        eventDelivery
      });
      const bodies = live.flatMap((frame) =>
        frame.event.kind === "chunk"
          ? [(frame.event as { body: string }).body]
          : []
      );
      expect(bodies.filter((body) => body === textDelta("done"))).toHaveLength(
        deltas
      );
      expect(
        bodies.filter((body) => body.includes("data-agent-milestone"))
      ).toHaveLength(1);
    }
  );
});

describe("an awaited agent-tool run cleared while it runs", () => {
  it("resolves aborted as cleared, with its agent type, at the root", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `clear-awaited-${crypto.randomUUID()}`
    );
    expect(await agent.clearWhileAwaitedForTest()).toEqual({
      status: "aborted",
      error: "agent tool run cleared",
      agentType: "TestAgentToolStubChild"
    });
  });
});

describe("an awaited agent-tool run stopped by its caller", () => {
  // The chat module stops a turn with a `TaskCancellation`, not an Error:
  // the run's error is its reason, and the child's run is cancelled.
  it("cancels the child and reports the stop's reason when the signal carries a TaskCancellation", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `stop-cancellation-${crypto.randomUUID()}`
    );
    expect(await agent.stopRunWithTaskCancellationForTest()).toEqual({
      status: "aborted",
      error: "stopped",
      child: "aborted"
    });
  });
});

describe("agent-tool live/replay sequencing", () => {
  it("replay after a mid-stream milestone neither duplicates nor drops text (#2364)", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-milestone-${crypto.randomUUID()}`
    );
    const runId = "run-milestone";
    const { live, replay } = await agent.captureLiveAndReplayForTest({
      runId,
      chunkBodies: [textStart, textDelta("A"), textDelta("B"), textDelta("C")],
      milestones: [{ beforeChunk: 2, name: "halfway" }]
    });

    // The client disconnects right after B, so it misses C live.
    const cut = live.findIndex(
      (frame) =>
        frame.event.kind === "chunk" && frame.event.body === textDelta("B")
    );
    expect(cut).toBeGreaterThan(0);
    const state = reduceClient([...live.slice(0, cut + 1), ...replay]);

    expect(runText(state, runId)).toBe("ABC");
    expect(state.runsById[runId]?.milestones).toHaveLength(1);
    expect(state.runsById[runId]?.status).toBe("completed");
  });

  it("replay after a chunk too large to store neither duplicates nor drops text", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-unstored-${crypto.randomUUID()}`
    );
    const runId = "run-unstored";
    const { live, replay } = await agent.captureLiveAndReplayForTest({
      runId,
      chunkBodies: [textStart, textDelta("A"), textDelta("B"), textDelta("C")],
      unstoredChunks: [{ beforeChunk: 2, body: textDelta("X") }]
    });

    // The client saw X live, then disconnects right after B and misses C.
    const cut = live.findIndex(
      (frame) =>
        frame.event.kind === "chunk" && frame.event.body === textDelta("B")
    );
    expect(cut).toBeGreaterThan(0);
    const state = reduceClient([...live.slice(0, cut + 1), ...replay]);

    expect(runText(state, runId)).toBe("AXBC");
    expect(state.runsById[runId]?.status).toBe("completed");
  });

  it("recovery re-attach numbers new chunks after the ones clients already saw", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `reattach-sequence-${crypto.randomUUID()}`
    );
    const runId = "run-reattach";
    const { seen, recovery } = await agent.captureRecoveryReattachForTest({
      runId,
      storedChunkBodies: [textStart, textDelta("A")],
      pendingChunkBodies: [textDelta("B")]
    });

    const state = reduceClient([...seen, ...recovery]);
    expect(runText(state, runId)).toBe("AB");
    expect(state.runsById[runId]?.status).toBe("completed");
  });
  // The numbers are the ones a replay gives: by place from 1 for a run's
  // first stream, from the base kept with the run for a later one.
  it.each([
    ["its first stream", undefined, 0, 1],
    ["a later stream, whose base is kept", 6, 0, 6],
    // A frame that is not kept (a progress frame) took place 0.
    ["a later stream whose first stored chunk is at place 1", 6, 1, 7]
  ] as const)(
    "sends the chunks the child stored while the parent was away before the ones that follow them (%s)",
    async (_label, keptBase, firstPlace, from) => {
      const agent = await getAgentByName(
        env.TestAgentToolReplayAgent,
        `reattach-missed-${crypto.randomUUID()}`
      );
      const { between: sent, atEnd } =
        await agent.captureReattachWhileRunningForTest({
          runId: "run-reattach-missed",
          storedChunkBodies: [textStart, textDelta("A")],
          laterChunkBodies: [textDelta("B")],
          ...(keptBase !== undefined && { keptBase }),
          firstPlace
        });

      // A tab whose connect replay ran before the child stored "A" gets it
      // only from here, and a client applies chunks as they come: "A"
      // before "B", while the run goes on.
      expect(
        sent.flatMap((message) =>
          message.event.kind === "chunk"
            ? [[message.sequence, message.event.body]]
            : []
        )
      ).toEqual([
        [from, textStart],
        [from + 1, textDelta("A")],
        [from + 2, textDelta("B")]
      ]);
      // The run's end sends the stored chunks again, and under the same
      // numbers, so a client drops them.
      expect(
        atEnd.flatMap((message) =>
          message.event.kind === "chunk"
            ? [[message.sequence, message.event.body]]
            : []
        )
      ).toEqual([
        [from, textStart],
        [from + 1, textDelta("A")],
        [from + 2, textDelta("B")]
      ]);
      const numbers = new Map<string, Set<number>>();
      for (const message of [...sent, ...atEnd]) {
        if (message.event.kind !== "chunk") continue;
        const of = numbers.get(message.event.body) ?? new Set<number>();
        numbers.set(message.event.body, of.add(message.sequence));
      }
      expect([...numbers.values()].map((of) => [...of])).toEqual([
        [from],
        [from + 1],
        [from + 2]
      ]);
    }
  );
});

describe("agent-tool runs from a released version", () => {
  it("carries settled awaited rows into task runs, and leaves detached rows", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `carry-forward-${crypto.randomUUID()}`
    );
    const { reissued, replayKinds, tableLeft, childStarts } =
      await agent.carryForwardSettledReleasedRowsForTest();

    // A re-issue of a hard terminal returns the stored result; the child is
    // not run again.
    expect(childStarts).toBe(0);
    expect(reissued["released-completed"]).toEqual({
      status: "completed",
      summary: "done"
    });
    expect(reissued["released-error"]).toEqual({
      status: "error",
      error: "child failed"
    });
    // `interrupted` stays soft: a re-issue re-attaches and collects the
    // child's real result.
    expect(reissued["released-interrupted"]).toEqual({
      status: "completed",
      summary: "finished later"
    });
    // Replay still shows every carried run with its terminal.
    expect(replayKinds["released-completed"]).toEqual(["started", "finished"]);
    expect(replayKinds["released-error"]).toEqual(["started", "error"]);
    expect(replayKinds["released-interrupted"]).toEqual([
      "started",
      "interrupted"
    ]);
    // Every row was carried, the detached one too, and the table is gone.
    expect(tableLeft).toBe(false);
  });
});

describe("agent-tool runs from a released version, when the carry runs again", () => {
  it("carries nothing twice when the carry runs again", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `rollback-again-${crypto.randomUUID()}`
    );
    await agent.carryForwardSettledReleasedRowsForTest();

    // Four rows, four runs: one `started` each in a replay.
    expect(await agent.carryForwardAgainForTest()).toBe(4);
    expect(await agent.carryForwardAgainForTest()).toBe(4);
  });
});

describe("the release's agent-tool rows at a start", () => {
  /** End the isolate, so the next call starts the agent over its storage. */
  async function restart(name: string): Promise<void> {
    const stub = env.TestAgentToolReplayAgent.get(
      env.TestAgentToolReplayAgent.idFromName(name)
    );
    await runInDurableObject(stub, (_instance, state) => {
      try {
        state.abort("restart");
      } catch {
        // The abort ends this isolate; the next request starts a new one.
      }
    }).catch(() => undefined);
  }

  it("are carried when the release ran since, and its key goes", async () => {
    const name = `gate-carried-${crypto.randomUUID()}`;
    await (
      await getAgentByName(env.TestAgentToolReplayAgent, name)
    ).seedReleasedRowWithKeyForTest({ carriable: true });
    await restart(name);

    expect(
      await (
        await getAgentByName(env.TestAgentToolReplayAgent, name)
      ).releaseKeyAndRunForTest()
    ).toEqual({ key: false, run: "completed" });
  });

  it("are carried without what they kept for display when that is too large for a run, and the key goes", async () => {
    const name = `gate-not-carried-${crypto.randomUUID()}`;
    await (
      await getAgentByName(env.TestAgentToolReplayAgent, name)
    ).seedReleasedRowWithKeyForTest({ carriable: false });
    await restart(name);

    expect(
      await (
        await getAgentByName(env.TestAgentToolReplayAgent, name)
      ).releaseKeyAndRunForTest()
    ).toEqual({ key: false, run: "completed" });
  });

  it("carry a run whose output and display metadata are both too large: the output whole, without the display", async () => {
    const name = `gate-big-both-${crypto.randomUUID()}`;
    await (
      await getAgentByName(env.TestAgentToolReplayAgent, name)
    ).seedReleasedRowWithKeyForTest({
      carriable: true,
      withLargeOutputAndDisplay: true
    });
    await restart(name);

    const agent = await getAgentByName(env.TestAgentToolReplayAgent, name);
    const { status, keptBytes } =
      await agent.runAndKeptOutputForTest("released-big-both");
    expect(status).toBe("completed");
    expect(keptBytes).toBeGreaterThan(1_200_000);
    // Nothing is left of the release's: the table and its key are gone.
    expect(await agent.releasedRowsLeftForTest()).toBeNull();
    expect((await agent.releaseKeyAndRunForTest()).key).toBe(false);
  });

  it("keep a row that cannot become a run in the release's table, with its key, and carry the rest", async () => {
    const name = `gate-uncarriable-${crypto.randomUUID()}`;
    await (
      await getAgentByName(env.TestAgentToolReplayAgent, name)
    ).seedReleasedRowWithKeyForTest({ carriable: true, withUncarriable: true });
    await restart(name);

    const agent = await getAgentByName(env.TestAgentToolReplayAgent, name);
    // The row that is a run here is gone from the table; the other is its
    // only copy, and the key says the next start tries again.
    expect(await agent.releaseKeyAndRunForTest()).toEqual({
      key: true,
      run: "completed"
    });
    expect(await agent.releasedRowsLeftForTest()).toEqual([
      "released-uncarriable"
    ]);
  });
});

describe("agent-tool results the run's record cannot hold", () => {
  it("counts what the record keeps beside a result when it decides whether the result fits", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `near-limit-${crypto.randomUUID()}`
    );
    // Six bytes under the limit: the result alone fits, the record with
    // its mark does not. The output is left on the child, the mark kept,
    // and the record is within the limit (over it, the run is recorded as
    // an error).
    const value = await agent.recordValueNearTheLimitForTest(6);
    expect(value.outputOnChild).toBe(true);
    expect(value.marked).toBe(true);
    expect(value.bytes).toBeLessThanOrEqual(1_048_576);
    // With room for the mark, the result stays whole.
    expect(await agent.recordValueNearTheLimitForTest(100)).toMatchObject({
      outputOnChild: false,
      marked: true
    });
  });

  it("hands a result too large for the record to the caller, and reads it back from the child on a re-issue", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `large-output-${crypto.randomUUID()}`
    );
    const { callerBytes, recordHasOutput, reissueBytes } =
      await agent.runWithLargeOutputForTest("run-large");
    expect(callerBytes).toBeGreaterThan(1_200_000);
    expect(recordHasOutput).toBe(false);
    expect(reissueBytes).toBe(callerBytes);
  });

  it("carries a released row too large for the record with its result as the run's input, and the rows after it", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `carry-oversized-${crypto.randomUUID()}`
    );
    const { carried, tableLeft, reissueBytes } =
      await agent.carryOversizedReleasedRowForTest();
    // The large result is kept as its run's input; both rows are carried.
    expect(carried).toEqual({
      "released-big": "completed",
      "released-open-after": "running"
    });
    expect(tableLeft).toBe(false);
    // Read from the run's input, with the child gone.
    expect(reissueBytes).toBeGreaterThan(1_200_000);
  });

  it("gives a caller that joins a recovered run its large output", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `join-large-${crypto.randomUUID()}`
    );
    const { status, bytes, recordHasOutput } =
      await agent.joinRecoveredRunWithLargeOutputForTest("run-join-large");
    expect(status).toBe("completed");
    expect(recordHasOutput).toBe(false);
    expect(bytes).toBeGreaterThan(1_200_000);
  });

  it("reads the output of a carried row that has none from the child", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `carried-no-output-${crypto.randomUUID()}`
    );
    expect(
      await agent.reissueCarriedRowWithoutOutputForTest("run-no-output")
    ).toEqual({ status: "completed", output: { answer: 42 } });
  });
});

describe("a recovered agent-tool run and the alarm that runs it", () => {
  it("asks a stuck child and waits for its next check, instead of holding the alarm on the child's tail", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `recovered-stuck-${crypto.randomUUID()}`
    );
    const { elapsedMs, status, waitReason } =
      await agent.checkRecoveredRunWithStuckChildForTest("run-stuck");
    expect(status).toBe("pending");
    expect(waitReason).toBe("retry");
    // Well under the 3 s no-progress budget the old re-attach waited out.
    expect(elapsedMs).toBeLessThan(2_000);
  });
});

describe("a recovered agent-tool run following a running child", () => {
  it("counts a child's progress reports as progress, though it stores no chunk", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `recovered-progress-${crypto.randomUUID()}`
    );
    expect(
      await agent.recoveredChildReportsProgressForTest("run-progress")
    ).toBe("pending");
  });

  it("forwards what a running child stores, also from a new stream after the child's recovery, and credits the parent's progress", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `recovered-streams-${crypto.randomUUID()}`
    );
    expect(await agent.recoveredChildStreamsForTest("run-streams")).toEqual({
      whileRunning: ["d"],
      afterNewStream: ["e", "f"],
      credits: 2
    });
  });
});

describe("agent-tool connect-time replay", () => {
  it("reads milestones without asking the child to reconcile its run", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-read-only-${crypto.randomUUID()}`
    );
    const { kinds, inspectReconcile } = await agent.captureConnectReplayForTest(
      { runId: "run-read-only", chunkBodies: [textStart] }
    );

    expect(kinds).toEqual(["started", "chunk", "chunk", "finished"]);
    expect(inspectReconcile).toEqual([false]);
  });

  it(
    "bounds replay when a child's inspection stalls",
    { timeout: 20_000 },
    async () => {
      const agent = await getAgentByName(
        env.TestAgentToolReplayAgent,
        `replay-stalled-inspect-${crypto.randomUUID()}`
      );
      const { elapsedMs, kinds } = await agent.captureConnectReplayForTest({
        runId: "run-stalled",
        chunkBodies: [textStart],
        inspectDelayMs: 8_000
      });

      expect(elapsedMs).toBeLessThan(5_000);
      expect(kinds).toEqual(["started", "chunk", "finished"]);
    }
  );

  it(
    "bounds replay when resolving a child stalls and still replays later runs",
    { timeout: 20_000 },
    async () => {
      const agent = await getAgentByName(
        env.TestAgentToolReplayAgent,
        `replay-stalled-resolve-${crypto.randomUUID()}`
      );
      const { elapsedMs, frames } =
        await agent.captureConnectReplayWithStalledResolveForTest({
          stalledRunId: "run-stalled-resolve",
          healthyRunId: "run-healthy",
          resolveDelayMs: 8_000
        });

      expect(elapsedMs).toBeLessThan(5_000);
      const kindsFor = (runId: string) =>
        frames
          .filter((frame) => frame.event.runId === runId)
          .map((frame) => frame.event.kind);
      expect(kindsFor("run-stalled-resolve")).toEqual(["started", "finished"]);
      expect(kindsFor("run-healthy")).toEqual(["started", "chunk", "finished"]);
    }
  );
});

/**
 * #1630 follow-up regression: the typed interrupted cause (`reason` /
 * `childStillRunning`) must be PERSISTED, so a client that reconnects and
 * replays a stored `interrupted` run sees the same fields a live client saw.
 * Before the fix the columns did not exist, so replay reconstructed the
 * terminal result with `reason`/`childStillRunning` as `undefined`, silently
 * regressing any UI told (by our docs) to branch on them instead of `error`.
 */
describe("agent-tool interrupted cause survives reconnect replay (#1630)", () => {
  it("persists + replays reason/childStillRunning for a soft no-progress interrupt", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-no-progress-${crypto.randomUUID()}`
    );

    await agent.seedInterruptedRunForTest("run-np", "no-progress", true);

    // Round-trip through the stored row (the mechanism the bug regressed).
    const persisted = await agent.readPersistedResultForTest("run-np");
    expect(persisted).toMatchObject({
      runId: "run-np",
      status: "interrupted",
      reason: "no-progress",
      childStillRunning: true
    });

    // The exact wire frames a reconnecting client receives on replay.
    const events = await agent.captureReplayTerminalEventsForTest();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "interrupted",
      runId: "run-np",
      reason: "no-progress",
      childStillRunning: true
    });
  });

  it("persists + replays a torn-down window-exceeded interrupt (childStillRunning false)", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-window-exceeded-${crypto.randomUUID()}`
    );

    await agent.seedInterruptedRunForTest("run-we", "window-exceeded", false);

    const persisted = await agent.readPersistedResultForTest("run-we");
    expect(persisted).toMatchObject({
      runId: "run-we",
      status: "interrupted",
      reason: "window-exceeded",
      childStillRunning: false
    });

    const events = await agent.captureReplayTerminalEventsForTest();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "interrupted",
      runId: "run-we",
      reason: "window-exceeded",
      childStillRunning: false
    });
  });

  it("persists + replays a reason without childStillRunning (the reconcile path)", async () => {
    // recovery-deadline / inspect-* / not-tailable seals set `reason` but never
    // `childStillRunning`, so the two NULL branches must clear independently.
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-reason-only-${crypto.randomUUID()}`
    );

    await agent.seedInterruptedRunForTest("run-deadline", "recovery-deadline");

    const persisted = await agent.readPersistedResultForTest("run-deadline");
    expect(persisted).toMatchObject({
      runId: "run-deadline",
      status: "interrupted",
      reason: "recovery-deadline"
    });
    expect(persisted).not.toHaveProperty("childStillRunning");

    const events = await agent.captureReplayTerminalEventsForTest();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "interrupted",
      runId: "run-deadline",
      reason: "recovery-deadline"
    });
    expect(events[0]).not.toHaveProperty("childStillRunning");
  });

  it("replays a legacy interrupted row (no persisted cause) without crashing", async () => {
    // Rows stranded before the migration have both columns NULL; replay must
    // reconstruct a bare `interrupted` event (falling back to the error prose)
    // rather than fabricate a reason/childStillRunning.
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-legacy-${crypto.randomUUID()}`
    );

    await agent.seedInterruptedRunForTest("run-legacy");

    const persisted = await agent.readPersistedResultForTest("run-legacy");
    expect(persisted).toMatchObject({
      runId: "run-legacy",
      status: "interrupted"
    });
    expect(persisted).not.toHaveProperty("reason");
    expect(persisted).not.toHaveProperty("childStillRunning");

    const events = await agent.captureReplayTerminalEventsForTest();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "interrupted",
      runId: "run-legacy"
    });
    expect(events[0]).not.toHaveProperty("reason");
    expect(events[0]).not.toHaveProperty("childStillRunning");
  });

  it("clears the persisted cause when a soft interrupt is later repaired to completed", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `replay-repaired-${crypto.randomUUID()}`
    );

    // Soft interrupt first (child left running), then a re-attach collects it.
    await agent.seedInterruptedRunForTest("run-fix", "no-progress", true);
    await agent.completeRunForTest("run-fix", "child finished after re-attach");

    const persisted = await agent.readPersistedResultForTest("run-fix");
    expect(persisted).toMatchObject({
      runId: "run-fix",
      status: "completed",
      summary: "child finished after re-attach"
    });
    // The stale interrupted cause must NOT leak onto the repaired terminal.
    expect(persisted).not.toHaveProperty("reason");
    expect(persisted).not.toHaveProperty("childStillRunning");

    const events = await agent.captureReplayTerminalEventsForTest();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "finished", runId: "run-fix" });
    expect(events[0]).not.toHaveProperty("reason");
    expect(events[0]).not.toHaveProperty("childStillRunning");
  });
});
