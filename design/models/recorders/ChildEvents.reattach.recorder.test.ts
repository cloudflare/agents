// Records a parent that attaches again to a child still running, for
// `everystate conform -trace <run>.jsonl -config ChildEvents.cfg ChildEvents.tla`.
// The child stored two chunks while the parent was away and one after; a tab
// had connected again before any of them was stored.
// Copy to packages/agents/src/tests/ and run it with that directory's config:
// it fails on purpose and prints the run as its 'Received' value (the JSON
// Lines text as one JSON string). `order` is the places of the chunks in the
// order a client shows them: it applies chunks as they come and drops a
// number it already has.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "..";
import type { AgentToolEventMessage } from "../agent-tool-types";

const textStart = JSON.stringify({ type: "text-start", id: "t" });
const textDelta = (delta: string) =>
  JSON.stringify({ type: "text-delta", id: "t", delta });

describe("ChildEvents: a recorded re-attach", () => {
  it("prints it", async () => {
    const agent = await getAgentByName(
      (env as unknown as { TestAgentToolReplayAgent: DurableObjectNamespace })
        .TestAgentToolReplayAgent as never,
      `recorder-${crypto.randomUUID()}`
    );
    const { between, atEnd } = (await (
      agent as unknown as {
        captureReattachWhileRunningForTest(options: unknown): Promise<{
          between: AgentToolEventMessage[];
          atEnd: AgentToolEventMessage[];
        }>;
      }
    ).captureReattachWhileRunningForTest({
      runId: "run-recorded",
      storedChunkBodies: [textStart, textDelta("A")],
      laterChunkBodies: [textDelta("B")],
      firstPlace: 0
    })) as { between: AgentToolEventMessage[]; atEnd: AgentToolEventMessage[] };
    const numbers = (frames: AgentToolEventMessage[]) =>
      frames.flatMap((frame) =>
        frame.event.kind === "chunk" ? [frame.sequence] : []
      );
    const first = Math.min(...numbers(between), ...numbers(atEnd));
    const got = new Set<number>();
    const order: number[] = [];
    const show = (frames: AgentToolEventMessage[]) => {
      for (const number of numbers(frames)) {
        if (got.has(number)) continue;
        got.add(number);
        order.push(number - first + 1);
      }
    };
    const frames = ["chunk", "chunk", "chunk"];
    const lines = [
      { action: "ParentReset", state: { phase: "gone", away: true } },
      { action: "Replay", state: { phase: "replayed", order: [] } },
      {
        action: "Emit",
        params: ["chunk"],
        state: { frames: frames.slice(0, 1), order: [] }
      },
      {
        action: "Emit",
        params: ["chunk"],
        state: { frames: frames.slice(0, 2), order: [] }
      }
    ];
    // What the parent sent between attaching again and the run's end: its
    // first read, then the chunk the child stored afterwards.
    show(between);
    lines.push({ action: "Reattach", state: { away: false } } as never, {
      action: "Emit",
      params: ["chunk"],
      state: { frames, order: [...order] }
    });
    show(atEnd);
    lines.push({
      action: "RunEnd",
      state: { ended: true, order: [...order] }
    } as never);
    expect(
      JSON.stringify(lines.map((line) => JSON.stringify(line)).join("\n"))
    ).toBe("show");
  });
});
