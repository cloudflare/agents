// Records a reset in the middle of an approved action for design/models/DurablePause.tla.
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
// oxlint-disable-next-line no-explicit-any
const open = async (name: string) =>
  // oxlint-disable-next-line typescript/no-explicit-any -- a recorder calls fixture methods by name
  (await getAgentByName((env as any).ThinkActionsAgent, name)) as any;
describe("DurablePause: a reset mid-action", () => {
  it("reset-mid-action", async () => {
    const name = crypto.randomUUID();
    const think = await open(name);
    await think.say("pause and charge 5");
    const [pending] = await think.pendingApprovals();
    const trace: unknown[] = [
      {
        state: {
          st: { "1": "parked", "...": 0 },
          exec: { "1": 0, "...": 0 },
          resets: 0,
          messages: 0
        }
      }
    ];
    // Held after the side effect, before the action returns.
    await think.holdNextRunForTest("after");
    void think.approveExecution(pending.executionId).catch(() => {});
    await vi.waitFor(
      async () => expect(await think.runHeldForTest()).toBe(true),
      { timeout: 5000, interval: 20 }
    );
    trace.push({
      state: {
        st: { "1": "running", "...": 0 },
        exec: { "1": await think.charged(), "...": 0 },
        resets: 0,
        messages: 0
      }
    });
    await think.resetForTest().catch(() => {});
    const restarted = await open(name);
    await vi.waitFor(
      async () =>
        expect(await restarted.toolOutputs()).toEqual([
          { error: expect.objectContaining({ name: "ActionPendingError" }) }
        ]),
      { timeout: 10_000, interval: 50 }
    );
    expect(await restarted.pendingApprovals()).toEqual([]);
    trace.push({
      state: {
        st: { "1": "pendingError", "...": 0 },
        exec: { "1": await restarted.charged(), "...": 0 },
        resets: 1,
        messages: 0
      }
    });
    expect(JSON.stringify(trace)).toBe("TRACE reset-mid-action");
  }, 40_000);
});
