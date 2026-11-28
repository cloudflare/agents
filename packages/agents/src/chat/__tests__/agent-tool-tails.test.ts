import { describe, expect, it } from "vitest";
import { AgentToolTails } from "../agent-tool-turns";
import type { ChatDeps } from "../chat-host";

/** Deps whose Tasks hold one agent-tool turn, counting the reads of it. */
function depsWith(terminalOnly: boolean) {
  let reads = 0;
  const deps = {
    tasks: {
      peek: () => {
        reads += 1;
        return {
          metadata: {
            agentTool: { runId: "r1", startMessageId: null, terminalOnly }
          }
        };
      }
    }
  } as unknown as ChatDeps;
  return { deps, reads: () => reads };
}

const chunk = (done = false) =>
  JSON.stringify({
    type: "cf_agent_use_chat_response",
    id: "agent-tool:r1",
    body: "{}",
    done
  });

describe("AgentToolTails.frame", () => {
  it("reads a turn's run once for all its chunks, and again after its end", () => {
    const tails = new AgentToolTails();
    const { deps, reads } = depsWith(true);
    expect(tails.frame(deps, chunk())).toBe("suppress");
    expect(tails.frame(deps, chunk())).toBe("suppress");
    expect(tails.frame(deps, chunk())).toBe("suppress");
    expect(reads()).toBe(1);
    // The end is for the tabs, and the turn is forgotten with it.
    expect(tails.frame(deps, chunk(true))).toBe("send");
    expect(reads()).toBe(1);
    expect(tails.frame(deps, chunk())).toBe("suppress");
    expect(reads()).toBe(2);
  });

  it("sends the chunks of a run that is not terminal-only", () => {
    const tails = new AgentToolTails();
    const { deps, reads } = depsWith(false);
    expect(tails.frame(deps, chunk())).toBe("send");
    expect(tails.frame(deps, chunk())).toBe("send");
    expect(reads()).toBe(1);
  });
});
