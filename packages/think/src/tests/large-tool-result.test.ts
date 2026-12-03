import { env } from "cloudflare:workers";
import { getAgentByName, getSubAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import { LoopToolTestAgent } from "./agents/assistant-agent-loop";

type LargeTurn = {
  largeToolResultTurnForTest(size: number): Promise<{
    done: boolean;
    error?: string;
    state?: string;
    stored: number;
    text: string;
  }>;
};

/**
 * A server tool whose result is larger than one stored row (a file read, a
 * search result): think@0.24.0 stored it and answered. The turn completes,
 * the reply holds the result whole and the model answers.
 */
describe("a server tool result larger than 1 MiB", () => {
  for (const where of ["root", "sub-agent"] as const) {
    it.each([1_500_000, 5_000_000])(
      `completes the turn and stores %i characters whole (${where})`,
      async (size) => {
        const parent = await getAgentByName(
          env.LoopToolTestAgent,
          crypto.randomUUID()
        );
        // Each stub is cast before the choice: the union of the two stub
        // types is too deep for the compiler.
        const agent =
          where === "root"
            ? (parent as unknown as LargeTurn)
            : ((await getSubAgentByName(
                parent,
                LoopToolTestAgent,
                crypto.randomUUID()
              )) as unknown as LargeTurn);
        expect(await agent.largeToolResultTurnForTest(size)).toEqual({
          done: true,
          state: "output-available",
          stored: size,
          text: "Tool said: pong"
        });
      }
    );
  }
});
