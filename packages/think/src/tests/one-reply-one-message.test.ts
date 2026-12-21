import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";

describe("one reply, one assistant message", () => {
  it("keeps an agent tool's result and the answer after it in one message, as it streamed", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    const { stored, streamedTypes } = await (
      parent as unknown as {
        runChildToItsEndForTest(): Promise<{
          stored: UIMessage[];
          streamedTypes: string[];
        }>;
      }
    ).runChildToItsEndForTest();

    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    const reply = stored[1];
    const types = reply.parts.map((part) => part.type);
    expect(types).toContain("tool-echo");
    expect(reply.parts.find((part) => part.type === "tool-echo")).toMatchObject(
      { state: "output-available", output: "completed" }
    );
    expect(types.at(-1)).toBe("text");
    // Streamed = stored: the reply's frames started one message.
    expect(streamedTypes.filter((type) => type === "start")).toHaveLength(1);
  }, 30_000);
});
