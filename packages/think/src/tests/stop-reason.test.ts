import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import type { ThinkTestAgent } from "./agents";

type StopOptions = {
  entry:
    | "chat"
    | "saveMessages"
    | "continueLastTurn"
    | "abortRequest"
    | "agentTool";
  phase: "hook" | "connect" | "stream";
  reason: "none" | "string" | "error";
};

type StopResult = {
  status: string | null;
  done: boolean;
  error: string | null;
  responses: string[];
  chatErrors: string[];
  agentErrors: string[];
  failedEvents: number;
  run: { status: string | null; error: string | null } | null;
};

type Frame = Record<string, unknown>;

/**
 * Stop a turn with a tab connected, and return what the tab saw with the
 * fixture's result. The stream-resume request is answered after every frame
 * sent before it, so once its answer is in, the tab has seen the turn's.
 */
async function stopTurn(
  options: StopOptions
): Promise<StopResult & { errorFrames: number; terminalOutcomes: string[] }> {
  const name = crypto.randomUUID();
  const res = await exports.default.fetch(
    `http://example.com/agents/think-test-agent/${name}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") frames.push(JSON.parse(event.data));
  });
  try {
    const agent = (await getAgentByName(
      env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
      name
    )) as unknown as {
      stopWithReasonForTest(o: StopOptions): Promise<StopResult>;
    };
    const result = await agent.stopWithReasonForTest(options);
    const seen = frames.length;
    ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
    await vi.waitFor(
      () => {
        expect(
          frames
            .slice(seen)
            .some(
              (frame) =>
                frame.type === "cf_agent_stream_resume_none" ||
                frame.type === "cf_agent_stream_resuming"
            )
        ).toBe(true);
      },
      { timeout: 5000, interval: 10 }
    );
    const replies = frames.filter(
      (frame) => frame.type === "cf_agent_use_chat_response"
    );
    return {
      ...result,
      errorFrames: replies.filter((frame) => frame.error === true).length,
      terminalOutcomes: replies
        .filter(
          (frame) => frame.done === true && typeof frame.outcome === "string"
        )
        .map((frame) => String(frame.outcome))
    };
  } finally {
    ws.close();
  }
}

// A turn whose own signal aborted ends aborted, whatever the abort's reason
// was and whatever the model call threw because of it.
describe("a stopped turn ends aborted, whatever reason the stop carried", () => {
  const entries = [
    "chat",
    "abortRequest",
    "saveMessages",
    "continueLastTurn",
    "agentTool"
  ] as const;
  const phases = ["hook", "connect", "stream"] as const;
  const reasons = ["none", "string", "error"] as const;
  for (const entry of entries) {
    for (const phase of phases) {
      for (const reason of reasons) {
        it(`${entry}, stopped at ${phase}, reason: ${reason}`, async () => {
          const result = await stopTurn({ entry, phase, reason });
          expect(result).toMatchObject({
            done: false,
            error: null,
            chatErrors: [],
            agentErrors: [],
            errorFrames: 0,
            failedEvents: 0
          });
          if (entry === "saveMessages" || entry === "continueLastTurn") {
            expect(result.status).toBe("aborted");
          }
          if (entry === "agentTool") {
            // The reason is on the run's row as the abort's reason.
            expect(result.run).toEqual({
              status: "aborted",
              error: reason === "none" ? null : "caller-stop"
            });
          }
          expect(result.responses.filter((s) => s === "error")).toEqual([]);
          expect(result.terminalOutcomes.filter((o) => o === "error")).toEqual(
            []
          );
          // Once the reply has begun, the tab is told it ended aborted. A
          // turn stopped in `beforeTurn` sent the tab nothing to end.
          if (phase !== "hook") {
            expect(result.terminalOutcomes).toContain("aborted");
          }
        });
      }
    }
  }
});

describe("a stop right after a stall, as an app sees it", () => {
  it.each(["chat", "save", "submit"] as const)(
    "is a stop: the stalled reply is not recovered (%s)",
    async (via) => {
      const room = crypto.randomUUID();
      const agent = (await getAgentByName(
        env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
        room
      )) as unknown as {
        stopRightAfterStallSeenForTest(
          via: "chat" | "save" | "submit"
        ): Promise<{
          stepsAfterStop: number;
          done: boolean;
          error: string | null;
          responses: string[];
          stable: boolean;
          stops: number;
          saved?: string;
          submitted?: string;
        }>;
      };
      const result = await agent.stopRightAfterStallSeenForTest(via);
      expect(result.stops).toBe(1);
      // The watchdog had already aborted the turn for the stall; the stop
      // that followed wins: no further model step, and the chat settles.
      expect(result.stepsAfterStop).toBe(0);
      expect(result.stable).toBe(true);
      expect(result).toMatchObject({ done: false, error: null });
      expect(result.responses.filter((status) => status === "error")).toEqual(
        []
      );
      if (via === "save") expect(result.saved).toBe("aborted");
      // A stopped submission ends aborted, never completed.
      if (via === "submit") expect(result.submitted).toBe("aborted");
    }
  );
});
