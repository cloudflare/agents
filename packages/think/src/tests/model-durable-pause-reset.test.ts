// Records a reset in the middle of an approved action for models/DurablePause.tla.
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { recorded } from "./model-traces";
import { describe, expect, it, vi } from "vitest";
const open = (name: string) => getAgentByName(env.ThinkActionsAgent, name);
describe("DurablePause: a reset mid-action", () => {
  it("reset-mid-action", async () => {
    const name = crypto.randomUUID();
    const think = await open(name);
    await think.say("pause and charge 5");
    const [pending] = (await think.pendingApprovals()) as Array<{
      executionId: string;
    }>;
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
    void Promise.resolve(think.approveExecution(pending.executionId)).catch(
      () => {}
    );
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
    await recorded("DurablePause.reset-mid-action", trace);
  }, 40_000);
});
