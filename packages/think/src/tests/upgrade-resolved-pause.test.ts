import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";

describe("Think upgraded over a durable pause a release resolved but had not written", () => {
  it("records the decided outcome once at the next interaction, without running the action again", async () => {
    const name = `upgrade-resolved-pause-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkToolsTestAgent, name);
    await (await agent()).useDurablePauseActionForTest();
    // As think@0.24.0 left it: the reply with its paused call, and the
    // resolved pause it had not written yet, in its own KV key.
    await (
      await agent()
    ).persistTestMessage({
      id: "a-old",
      role: "assistant",
      parts: [
        {
          type: "tool-pauseAction",
          toolCallId: "tc-old",
          state: "output-available",
          input: { message: "old" },
          output: {
            status: "paused",
            executionId: "actpause_old",
            action: "pauseAction"
          }
        } as unknown as UIMessage["parts"][number]
      ]
    });
    await (
      await agent()
    ).insertLegacyDeferredPauseForTest({
      toolCallId: "tc-old",
      executionId: "actpause_old",
      output: "paused-exec: old"
    });
    // The upgrade's deploy ends the isolate.
    await (await agent()).resetIsolateForTest().catch(() => undefined);

    // The next interaction: a new question.
    await (await agent()).useDurablePauseActionForTest();
    await (await agent()).testChat("what now?");

    const calls = ((await (await agent()).getMessages()) as UIMessage[])
      .flatMap((message) => message.parts)
      .filter(
        (part) => "toolCallId" in part && part.toolCallId === "tc-old"
      ) as Array<{ state?: string; output?: unknown }>;
    // Its outcome is in the transcript, once, and the action did not run.
    expect(calls).toEqual([
      expect.objectContaining({
        state: "output-available",
        output: "paused-exec: old"
      })
    ]);
    expect(await (await agent()).getDurablePauseExecCount()).toBe(0);
  });
});
