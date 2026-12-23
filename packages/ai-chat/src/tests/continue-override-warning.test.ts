import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";

describe("an override of continueLastTurn", () => {
  it("is warned about once at start, naming onChatRecovery", async () => {
    const agent = await getAgentByName(
      env.ContinueOverrideAgent,
      crypto.randomUUID()
    );
    // A second object of the class says nothing more.
    const second = await getAgentByName(
      env.ContinueOverrideAgent,
      crypto.randomUUID()
    );
    await second.getWarningsForTest();
    const warnings = (await agent.getWarningsForTest()).filter((warning) =>
      warning.includes("ContinueOverrideAgent")
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("onChatRecovery");
  });

  it("is not warned about for a class that does not override it, however many objects start", async () => {
    // The capture sees every class's warning in the isolate.
    const agent = await getAgentByName(
      env.ContinueOverrideAgent,
      crypto.randomUUID()
    );
    await agent.getWarningsForTest();
    for (const room of [crypto.randomUUID(), crypto.randomUUID()]) {
      const other = await getAgentByName(env.WaitMcpFalseAgent, room);
      await other.getMcpWaitsForTest();
    }
    expect(
      (await agent.getWarningsForTest()).filter(
        (warning) => !warning.includes("ContinueOverrideAgent")
      )
    ).toEqual([]);
  });

  it("is not warned about for a class that only calls continueLastTurn", async () => {
    const agent = await getAgentByName(
      env.ContinueOverrideAgent,
      crypto.randomUUID()
    );
    // ChatRecoveryTestAgent calls `continueLastTurn` from its own methods
    // and does not override it.
    for (const room of [crypto.randomUUID(), crypto.randomUUID()]) {
      const caller = (await getAgentByName(
        env.ChatRecoveryTestAgent,
        room
      )) as unknown as { getRecoveryContexts(): Promise<unknown> };
      await caller.getRecoveryContexts();
    }
    expect(
      (await agent.getWarningsForTest()).filter((warning) =>
        warning.includes("ChatRecoveryTestAgent")
      )
    ).toEqual([]);
  });
});
