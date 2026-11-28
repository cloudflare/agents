import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";

describe("an override of continueLastTurn", () => {
  it("is warned about once at start, naming onChatRecovery", async () => {
    const agent = await getAgentByName(
      env.ContinueOverrideAgent,
      crypto.randomUUID()
    );
    const warnings = await agent.getWarningsForTest();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ContinueOverrideAgent");
    expect(warnings[0]).toContain("onChatRecovery");
  });

  it("is not warned about on an agent that does not override it", async () => {
    // The same isolate's console: nothing is said for this class.
    const other = await getAgentByName(
      env.WaitMcpFalseAgent,
      crypto.randomUUID()
    );
    await other.getMcpWaitsForTest();
    const agent = await getAgentByName(
      env.ContinueOverrideAgent,
      crypto.randomUUID()
    );
    for (const warning of await agent.getWarningsForTest()) {
      expect(warning).not.toContain("WaitMcpFalseAgent");
    }
  });
});
