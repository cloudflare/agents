import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "agents";
import type { AgentToolEventMessage } from "agents";
import {
  agentToolEventDedupeKey,
  applyAgentToolEvent,
  createAgentToolEventState
} from "../../../agents/src/chat/agent-tools";

/**
 * `reportProgress` from inside a child's agent-tool turn, through public
 * behaviour: the child's run keeps the last progress and every milestone,
 * and the parent forwards the run's reply to its clients.
 */
describe("Think — reportProgress in an agent-tool run", () => {
  it("is kept on the child's run, which its parent follows to the end", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    const runId = crypto.randomUUID();
    const { status, chunkTypes, inspection } =
      await parent.runChildForTest(runId);

    expect(status).toBe("completed");
    // The frames are sent as they come and not stored: a parent that was
    // already following the run forwards them, one that attached later
    // reads them from the run, below.
    expect(chunkTypes).toContain("text-delta");
    expect(inspection).toMatchObject({
      status: "completed",
      progress: { message: "half way", fraction: 0.5 },
      milestones: [{ name: "indexed", data: { files: 3 } }]
    });
  });
});

/** Reduce frames as `useAgentToolEvents` does: a frame seen once is applied once. */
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

describe("Think — a tab that watched a child's run and then reconnects", () => {
  it("shows the child's text, once, when the child reported progress before it", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    const runId = crypto.randomUUID();
    const { live, replay } = await parent.runChildThenReplayForTest(runId);

    const positions = (frames: AgentToolEventMessage[]) =>
      frames.flatMap((frame) =>
        frame.event.kind === "chunk" &&
        (JSON.parse(frame.event.body) as { type: string }).type === "text-delta"
          ? [frame.sequence]
          : []
      );
    const fresh = runText(reduceClient(replay), runId);
    expect(fresh).not.toBe("");
    // A stored chunk has one number, live and in a replay: the tab drops a
    // replayed chunk it already has by that number.
    expect(positions(replay)).toEqual(positions(live));
    // A tab that left right after the text started, and one that saw the
    // whole run, both show the text once after they reconnect.
    const textStarted = live.findIndex(
      (frame) =>
        frame.event.kind === "chunk" &&
        (JSON.parse(frame.event.body) as { type: string }).type === "text-start"
    );
    expect(textStarted).toBeGreaterThan(0);
    expect(
      runText(
        reduceClient([...live.slice(0, textStarted + 1), ...replay]),
        runId
      )
    ).toBe(fresh);
    expect(runText(reduceClient([...live, ...replay]), runId)).toBe(fresh);
  });
});

describe("Think — a tab that watched a DETACHED child's run and then reconnects", () => {
  it.each([undefined, "tailed", "early"] as const)(
    "shows the child's text once, numbered alike live and in a replay (progress before the reply: %s)",
    async (progressFirst) => {
      const parent = await getAgentByName(
        env.ThinkProgressParent,
        crypto.randomUUID()
      );
      const runId = crypto.randomUUID();
      await parent.startDetachedChildForTest(runId, progressFirst);
      // The run goes on after the call returned: wait for its end.
      const { live, replay } = await vi.waitFor(
        async () => {
          const frames = await parent.liveAndReplayForTest();
          expect(
            frames.replay.some((frame) => frame.event.kind === "finished")
          ).toBe(true);
          return frames;
        },
        { timeout: 20_000, interval: 50 }
      );

      const typeOf = (frame: AgentToolEventMessage) =>
        frame.event.kind === "chunk"
          ? (JSON.parse(frame.event.body) as { type: string }).type
          : frame.event.kind;
      /**
       * Every chunk of the reply, with its number and type. Not the
       * progress and milestone frames: a tab tells a milestone apart by
       * the milestone's own sequence, not by the event's number.
       */
      const stored = (frames: AgentToolEventMessage[]) =>
        frames.flatMap((frame) =>
          frame.event.kind === "chunk" &&
          !typeOf(frame).startsWith("data-agent-")
            ? [[frame.sequence, typeOf(frame)] as const]
            : []
        );
      const fresh = runText(reduceClient(replay), runId);
      expect(fresh).not.toBe("");
      // The detached follow numbers a stored chunk by its place, as a
      // replay does, the text's start and end too: a tab drops what it
      // already has by that number.
      expect(stored(live)).toEqual(stored(replay));
      expect(stored(live).map(([, type]) => type)).toContain("text-start");
      const progressAt = live.findIndex(
        (frame) => typeOf(frame) === "data-agent-progress"
      );
      const firstStoredAt = live.findIndex(
        (frame) =>
          frame.event.kind === "chunk" &&
          !typeOf(frame).startsWith("data-agent-")
      );
      if (progressFirst === "tailed") {
        // The progress frame was forwarded, before the first stored chunk.
        expect(progressAt).toBeGreaterThan(-1);
        expect(progressAt).toBeLessThan(firstStoredAt);
      }
      if (progressFirst === "early") {
        // The frame was sent before the tail opened and took place 0: the
        // first stored chunk is not number 1.
        expect(stored(live)[0]?.[0]).toBeGreaterThan(1);
      }
      expect(runText(reduceClient([...live, ...replay]), runId)).toBe(fresh);
    },
    30_000
  );
});

describe("Think — a tab that reconnects when a child's first frame was a progress frame", () => {
  it("shows the child's text once: a stored chunk is numbered by its place, not from the first stored chunk", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    const runId = crypto.randomUUID();
    const { live, replay } = await parent.runChildThenReplayForTest(
      runId,
      true
    );
    const typeOf = (frame: AgentToolEventMessage) =>
      frame.event.kind === "chunk"
        ? (JSON.parse(frame.event.body) as { type: string }).type
        : frame.event.kind;
    // The progress frame was the first frame the parent's tail handed
    // over: the stream's place 0, ahead of `start`.
    const chunks = live.filter((frame) => frame.event.kind === "chunk");
    expect(typeOf(chunks[0])).toBe("data-agent-progress");
    // Every stored chunk has the number it had live.
    const numbered = (frames: AgentToolEventMessage[]) =>
      frames
        .filter(
          (frame) =>
            frame.event.kind === "chunk" &&
            !typeOf(frame).startsWith("data-agent-")
        )
        .map((frame) => `${frame.sequence}:${typeOf(frame)}`);
    expect(numbered(replay)).toEqual(numbered(live));
    // A tab that left right after the text started shows it whole.
    const fresh = runText(reduceClient(replay), runId);
    expect(fresh).not.toBe("");
    const textStarted = live.findIndex(
      (frame) => typeOf(frame) === "text-start"
    );
    expect(
      runText(
        reduceClient([...live.slice(0, textStarted + 1), ...replay]),
        runId
      )
    ).toBe(fresh);
  });
});

describe("Think — a tab that reconnects when a child's progress frame came before its parent's tail", () => {
  it("numbers the stored chunks alike live and in a replay when the tail starts past the frame's place", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    const runId = crypto.randomUUID();
    const { live, replay } = await parent.runChildThenReplayForTest(
      runId,
      "early"
    );
    const typeOf = (frame: AgentToolEventMessage) =>
      frame.event.kind === "chunk"
        ? (JSON.parse(frame.event.body) as { type: string }).type
        : frame.event.kind;
    const numbered = (frames: AgentToolEventMessage[]) =>
      frames
        .filter(
          (frame) =>
            frame.event.kind === "chunk" &&
            !typeOf(frame).startsWith("data-agent-")
        )
        .map((frame) => `${frame.sequence}:${typeOf(frame)}`);
    // The frame took the stream's place 0 and never reached the tail: the
    // first stored chunk is past it, live and in a replay alike.
    expect(numbered(live)[0]).not.toBe("1:start");
    expect(numbered(replay)).toEqual(numbered(live));
    const fresh = runText(reduceClient(replay), runId);
    expect(fresh).not.toBe("");
    expect(runText(reduceClient([...live, ...replay]), runId)).toBe(fresh);
  });
});

describe("Think — a tab that reconnects after a child's run was recovered", () => {
  it("shows the child's text as a replay alone does, whether the tab saw the run live or left before the child's reset", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    const runId = crypto.randomUUID();
    const { status, live, replay, resetAt } =
      await parent.runChildThroughItsResetThenReplayForTest(runId);
    expect(status).toBe("completed");
    // The child was reset mid-reply and its reply recovered: the parent
    // forwarded a second `start`, after the frames it had at the reset.
    const starts = live.flatMap((frame, index) =>
      frame.event.kind === "chunk" &&
      (JSON.parse(frame.event.body) as { type: string }).type === "start"
        ? [index]
        : []
    );
    expect(starts).toHaveLength(2);
    expect(starts[1]).toBeGreaterThanOrEqual(resetAt);

    // The child's stored chunks, by body: each has one number, live and in
    // a replay, so a tab drops a replayed chunk it already has.
    const numbers = (frames: AgentToolEventMessage[]) =>
      frames.flatMap((frame) =>
        frame.event.kind === "chunk" &&
        (JSON.parse(frame.event.body) as { type: string }).type === "text-delta"
          ? [frame.sequence]
          : []
      );
    expect(numbers(live)).toEqual(numbers(replay));

    const fresh = runText(reduceClient(replay), runId);
    expect(fresh).not.toBe("");
    // A tab that saw the whole run, the child's recovery included.
    expect(runText(reduceClient([...live, ...replay]), runId)).toBe(fresh);
    // A tab that left when the child was reset.
    expect(
      runText(reduceClient([...live.slice(0, resetAt), ...replay]), runId)
    ).toBe(fresh);
  }, 30_000);
});

describe("Think — an app's broadcast override", () => {
  it("is handed a turn's reply frames, with no tab connected", async () => {
    const agent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    expect(await agent.replyFramesBroadcastForTest()).toBeGreaterThan(0);
  });
});

describe("Think — a turn stopped while its child runs as a tool", () => {
  it("stops the child's run as a plain abort, with no text of its own", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    expect(await parent.stopTurnWithChildRunningForTest()).toMatchObject({
      status: "aborted",
      error: "The operation was aborted"
    });
  }, 20_000);
});
