import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import { Think } from "../think";

/** The released Think class is the one under test (not the harness-backed). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

/**
 * The harness-backed Think keeps a decision's run until its report has run
 * to the end: the outcome written, the reply continued. Once it has, a
 * restart finds nothing to report again: the reply was continued once.
 *
 * (A reset BETWEEN the write and the continuation has no public seam: the
 * continuation's choice is kept on the run before the write, and its
 * operation id is the execution's, so a replayed report starts it once.)
 */
type Actions = {
  say(text: string): Promise<void>;
  pendingApprovals(): Promise<Array<{ executionId: string }>>;
  approveExecution(executionId: string): Promise<unknown>;
  resetStoredForTest(): Promise<void>;
  decisionRunsKeptForTest(): Promise<number>;
  modelCallsForTest(): Promise<number>;
  storedOutputForTest(toolCallId: string): Promise<unknown>;
  textAfterCallForTest(toolCallId: string): Promise<string[]>;
  idleForTest(): Promise<boolean>;
  lastText(): Promise<string>;
};

describe("a durable pause approved after its reply answered, then a restart", () => {
  // think@0.24.0 continues a reply after an approval also when the reply
  // had gone on to an answer (release A's blocker A2 for the class).
  it("continues the answered reply once, and a restart after it continues nothing more", async () => {
    const name = crypto.randomUUID();
    // A reset stub stays broken: each call takes a new one.
    const think = async () =>
      (await getAgentByName(env.ThinkActionsAgent, name)) as unknown as Actions;
    await (await think()).say("pause and charge 5 with a receipt");
    const [pending] = await (await think()).pendingApprovals();
    const calls = await (await think()).modelCallsForTest();

    expect(await (await think()).approveExecution(pending.executionId)).toEqual(
      { charged: 5 }
    );
    // The report has run to its end: no decision run is kept.
    await vi.waitFor(
      async () =>
        expect(await (await think()).decisionRunsKeptForTest()).toBe(0),
      { timeout: 10_000, interval: 50 }
    );
    // Continued once, with the outcome in view. (The class Think queues
    // the continuation of an approval made with no tab open.)
    await vi.waitFor(
      async () =>
        expect(await (await think()).modelCallsForTest()).toBe(calls + 1),
      { timeout: 10_000, interval: 50 }
    );
    await vi.waitFor(
      async () => expect(await (await think()).idleForTest()).toBe(true),
      { timeout: 10_000, interval: 50 }
    );
    expect(await (await think()).modelCallsForTest()).toBe(calls + 1);
    const after = await (await think()).textAfterCallForTest("call-1");
    expect(after).not.toContain("Once approved, it runs.");
    expect(after).toContain("The receipt went out.");
    // The class stores the continuation as a message of its own, as
    // think@0.24.0; the harness-backed Think adds it to the reply.
    expect(
      classThink ? await (await think()).lastText() : after.join("")
    ).toContain("continued with 5");

    // A restart replays nothing: no run is kept to report again.
    await (await think()).resetStoredForTest().catch(() => {});
    await vi.waitFor(
      async () => expect(await (await think()).idleForTest()).toBe(true),
      { timeout: 10_000, interval: 50 }
    );
    expect(await (await think()).modelCallsForTest()).toBe(calls + 1);
    expect(await (await think()).pendingApprovals()).toEqual([]);
    expect(await (await think()).storedOutputForTest("call-1")).toEqual({
      charged: 5
    });
  }, 30_000);
});
