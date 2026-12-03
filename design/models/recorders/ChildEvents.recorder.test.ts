// Records a child agent's run as its parent forwarded it live and as it
// replays it to a tab that connects afterwards, for
// `everystate conform -trace <run>.jsonl -config ChildEvents.cfg ChildEvents.tla`.
// Copy to packages/think/src/tests/ and run it with that directory's config:
// it fails on purpose and prints the run as its 'Received' value (the JSON
// Lines text as one JSON string).
// A place the tab was sent live and the replay also holds is a "chunk"; one
// only sent live is a "progress" frame; one only in the replay is a "note".
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { AgentToolEventMessage } from "agents";

type Parent = {
  runChildThenReplayForTest(runId: string): Promise<{
    live: AgentToolEventMessage[];
    replay: AgentToolEventMessage[];
  }>;
};

describe("ChildEvents: a recorded run", () => {
  it("prints it", async () => {
    const parent = (await getAgentByName(
      (env as unknown as { ThinkProgressParent: DurableObjectNamespace })
        .ThinkProgressParent as never,
      crypto.randomUUID()
    )) as unknown as Parent;
    const { live, replay } = await parent.runChildThenReplayForTest(
      crypto.randomUUID()
    );
    const numbers = (frames: AgentToolEventMessage[]) =>
      frames.flatMap((frame) =>
        frame.event.kind === "chunk" ? [frame.sequence] : []
      );
    const sent = numbers(live);
    const replayed = numbers(replay);
    const lines: string[] = [];
    const frames: string[] = [];
    const liveNums: number[] = [];
    for (let place = 1; place <= Math.max(...sent, ...replayed); place++) {
      const kind = !replayed.includes(place)
        ? "progress"
        : sent.includes(place)
          ? "chunk"
          : "note";
      frames.push(kind);
      if (kind !== "note") liveNums.push(place);
      lines.push(
        JSON.stringify({
          action: "Emit",
          params: [kind],
          state: { frames: [...frames], phase: "live", liveNums: [...liveNums] }
        })
      );
    }
    lines.push(
      JSON.stringify({
        action: "Disconnect",
        state: { phase: "gone", liveNums }
      }),
      JSON.stringify({
        action: "Replay",
        state: { phase: "replayed", replayNums: replayed, liveNums }
      })
    );
    expect(JSON.stringify(lines.join("\n"))).toBe("show");
  });
});
