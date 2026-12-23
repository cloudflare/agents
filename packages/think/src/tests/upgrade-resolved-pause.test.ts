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

  it("writes it into the paused call it names, not an earlier call that reused its id, and drops the waiting text", async () => {
    const name = `upgrade-resolved-pause-reused-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkToolsTestAgent, name);
    await (await agent()).useDurablePauseActionForTest();
    // An earlier reply's finished call, then the paused one: the provider
    // reused the tool-call id.
    await (
      await agent()
    ).persistTestMessage({
      id: "a-earlier",
      role: "assistant",
      parts: [
        {
          type: "tool-pauseAction",
          toolCallId: "tc-reused",
          state: "output-available",
          input: { message: "earlier" },
          output: "earlier result"
        } as unknown as UIMessage["parts"][number]
      ]
    });
    await (
      await agent()
    ).persistTestMessage({
      id: "a-paused",
      role: "assistant",
      parts: [
        {
          type: "tool-pauseAction",
          toolCallId: "tc-reused",
          state: "output-available",
          input: { message: "old" },
          output: {
            status: "paused",
            executionId: "actpause_reused",
            action: "pauseAction"
          }
        } as unknown as UIMessage["parts"][number],
        {
          type: "text",
          text: "Once approved, the change will be applied."
        } as UIMessage["parts"][number]
      ]
    });
    await (
      await agent()
    ).insertLegacyDeferredPauseForTest({
      toolCallId: "tc-reused",
      executionId: "actpause_reused",
      output: "paused-exec: old"
    });
    await (await agent()).resetIsolateForTest().catch(() => undefined);

    await (await agent()).useDurablePauseActionForTest();
    await (await agent()).testChat("what now?");

    const messages = (await (await agent()).getMessages()) as UIMessage[];
    const byId = (id: string) => messages.find((message) => message.id === id);
    expect(byId("a-earlier")?.parts).toEqual([
      expect.objectContaining({ output: "earlier result" })
    ]);
    const paused = byId("a-paused");
    expect(paused?.parts).toEqual([
      expect.objectContaining({
        state: "output-available",
        output: "paused-exec: old"
      })
    ]);
    expect(await (await agent()).getDurablePauseExecCount()).toBe(0);
  });
});
