import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "agents";

/**
 * Upgrade test for a released row (H11): the submissions think@0.24.0 kept
 * in `cf_think_submissions`, written as that release wrote them, then a real
 * restart. Public behaviour only, so it runs on Think and on the
 * harness-backed Think alike.
 */
describe("Think upgraded over the submissions a release kept", () => {
  it("keeps the settled ones as they ended, recovers the running one, runs the pending one, and drops the table", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkUpgradeSubmissionsAgent, name);
    // Ends the isolate itself, as the deploy does.
    await (await agent()).leaveReleasedSubmissionsForTest().catch(() => {});

    // The pending one runs after the upgrade.
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    // The one whose turn was running settles with its key and metadata,
    // and its question is answered at most once. (How it ends is the
    // recovery's to say: the two Thinks differ on this seed, which leaves
    // no stream behind.)
    await vi.waitFor(
      async () => {
        const running = (await (
          await agent()
        ).inspectForTest("s-running")) as unknown as { status?: string } | null;
        expect(["completed", "error", "aborted", "skipped"]).toContain(
          running?.status
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
      idempotencyKey: "order-3",
      metadata: { kind: "live" }
    });
    const transcript = await (await agent()).transcriptForTest();
    expect(transcript).toContain("user: a queued question");
    const asked = transcript.indexOf("user: a running question");
    expect(asked).toBeGreaterThan(-1);
    // One reply to it at most, before the next question.
    expect(
      transcript
        .slice(asked + 1, transcript.indexOf("user: a queued question"))
        .filter((line) => line.startsWith("assistant:")).length
    ).toBeLessThanOrEqual(1);
    expect(await (await agent()).inspectForTest("s-done")).toMatchObject({
      submissionId: "s-done",
      status: "completed",
      idempotencyKey: "order-1",
      metadata: { kind: "report" },
      messageId: "a-s-done"
    });
    // Its key still names it: a retry of the same order is not run again.
    expect(await (await agent()).submitAgainForTest("order-1")).toEqual({
      accepted: false,
      submissionId: "s-done"
    });
    expect(await (await agent()).submitAgainForTest("order-2")).toEqual({
      accepted: false,
      submissionId: "s-pending"
    });
    expect(await (await agent()).inspectForTest("s-error")).toMatchObject({
      status: "error",
      error: "boom"
    });
    expect(await (await agent()).inspectForTest("s-aborted")).toMatchObject({
      status: "aborted",
      error: "user cancelled"
    });
    expect(await (await agent()).tableLeftForTest()).toBe(false);
    expect(await (await agent()).queuedItemLeftForTest()).toBe(false);
  }, 20_000);
});
