import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { Think } from "../think";
import { ThinkUpgradeSubmissionsAgent } from "./agents/upgrade-submissions";

/** Whether this run is the class Think (not the harness-backed one). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

/**
 * Upgrade test for a released row (H11): the submissions think@0.24.0 kept
 * in `cf_think_submissions`, written as that release wrote them, then a real
 * restart. Public behaviour only, so it runs on Think and on the
 * harness-backed Think alike.
 */
describe("Think upgraded over the submissions a release kept", () => {
  it.each(["task", "legacy-fiber"] as const)(
    "keeps the settled ones as they ended, recovers the running one, runs the pending one, and drops the table (the running one's turn kept as a %s run)",
    async (as) => {
      const name = `submissions-${crypto.randomUUID()}`;
      // A reset stub stays broken: each call takes a new one.
      const agent = () =>
        getAgentByName(env.ThinkUpgradeSubmissionsAgent, name);
      // Ends the isolate itself, as the deploy does.
      await (await agent()).leaveReleasedSubmissionsForTest(as).catch(() => {});

      // The pending one runs after the upgrade.
      await vi.waitFor(
        async () => {
          expect(
            await (await agent()).inspectForTest("s-pending")
          ).toMatchObject({ status: "completed" });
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
          ).inspectForTest("s-running")) as unknown as {
            status?: string;
          } | null;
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
    },
    20_000
  );

  // The harness-backed Think's: the class marks this submission interrupted
  // though its reply recovers, and drops the table in a sub-agent.
  it
    .skipIf(classThink)
    .each(["legacy-fiber", "legacy-fiber-retried", "carried-fiber"] as const)(
    "in a sub-agent, the running one's turn kept as a fiber carries on as that submission, once, with what it stashed, and the table is emptied, not dropped (%s)",
    async (as) => {
      const name = `submissions-${crypto.randomUUID()}`;
      const agent = async () =>
        (await getSubAgentByName(
          (await getAgentByName(
            env.ThinkUpgradeSubmissionsAgent,
            name
          )) as never,
          ThinkUpgradeSubmissionsAgent,
          "kid"
        )) as unknown as {
          leaveReleasedSubmissionsForTest(
            as: "legacy-fiber" | "legacy-fiber-retried" | "carried-fiber"
          ): Promise<void>;
          recoveriesForTest(): Promise<unknown[]>;
          openFibersForTest(): Promise<number>;
          submitAndWaitForTest(text: string): Promise<string>;
          inspectForTest(id: string): Promise<Record<string, unknown> | null>;
          transcriptForTest(): Promise<string[]>;
          rowsLeftForTest(): Promise<number | null>;
        };
      await (await agent()).leaveReleasedSubmissionsForTest(as).catch(() => {});

      // The pending one runs after the running one: it is the barrier.
      await vi.waitFor(
        async () => {
          expect(
            await (await agent()).inspectForTest("s-pending")
          ).toMatchObject({ status: "completed" });
        },
        { timeout: 10_000, interval: 100 }
      );
      // The submission settles with the reply its turn recovered.
      await vi.waitFor(
        async () => {
          expect(
            (await (await agent()).inspectForTest("s-running"))?.status
          ).not.toBe("running");
        },
        { timeout: 25_000, interval: 200 }
      );
      expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
        status: "completed",
        idempotencyKey: "order-3",
        metadata: { kind: "live" }
      });
      const transcript = await (await agent()).transcriptForTest();
      const asked = transcript.indexOf("user: a running question");
      expect(
        transcript
          .slice(asked + 1, transcript.indexOf("user: a queued question"))
          .filter((line) => line.startsWith("assistant:")).length
      ).toBe(1);
      // The barrier: the release's fiber has been taken up, and a
      // submission sent after it has run, so any turn the fiber started has
      // had its turn too.
      await vi.waitFor(
        async () => {
          expect(await (await agent()).openFibersForTest()).toBe(0);
        },
        { timeout: 10_000, interval: 100 }
      );
      expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
        "completed"
      );
      const after = await (await agent()).transcriptForTest();
      expect(
        after
          .slice(
            after.indexOf("user: a running question") + 1,
            after.indexOf("user: a queued question")
          )
          .filter((line) => line.startsWith("assistant:")).length
      ).toBe(1);
      expect(after.filter((line) => line.startsWith("assistant:")).length).toBe(
        // The old answer, the running one's, the queued one's, this one's.
        4
      );
      // One recovery, given what the turn stashed. (The fiber the release's
      // own recovery renamed is the one with a stash in this seed.)
      expect(await (await agent()).recoveriesForTest()).toEqual([
        as === "legacy-fiber" ? null : { job: "provider-job-1" }
      ]);
      // A sub-agent keeps the release's table, with nothing in it.
      expect(await (await agent()).rowsLeftForTest()).toBe(0);
    },
    45_000
  );

  // The harness-backed Think's (the class has no such carry).
  it.skipIf(classThink)(
    "in a sub-agent, a running one whose row cannot be carried still has its fiber's turn recovered, with what it stashed",
    async () => {
      const name = `submissions-${crypto.randomUUID()}`;
      const agent = async () =>
        (await getSubAgentByName(
          (await getAgentByName(
            env.ThinkUpgradeSubmissionsAgent,
            name
          )) as never,
          ThinkUpgradeSubmissionsAgent,
          "kid"
        )) as unknown as {
          leaveReleasedSubmissionsForTest(
            as: "legacy-fiber-oversized"
          ): Promise<void>;
          transcriptForTest(): Promise<string[]>;
          recoveriesForTest(): Promise<unknown[]>;
          openFibersForTest(): Promise<number>;
          submitAndWaitForTest(text: string): Promise<string>;
        };
      await (
        await agent()
      )
        .leaveReleasedSubmissionsForTest("legacy-fiber-oversized")
        .catch(() => {});

      // The barrier: the release's fiber has been taken up, and a
      // submission sent after it has run.
      await vi.waitFor(
        async () => {
          expect(await (await agent()).openFibersForTest()).toBe(0);
        },
        { timeout: 10_000, interval: 100 }
      );
      expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
        "completed"
      );
      // Its submission's operation could not be written (its metadata is
      // over what a run holds), so the fiber's turn is carried on its own,
      // behind what was already waiting: it is recovered once, with the
      // stash, and the session's turns go on after it.
      expect(await (await agent()).recoveriesForTest()).toEqual([
        { job: "provider-job-1" }
      ]);
    },
    45_000
  );
});
