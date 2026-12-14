import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName, getSubAgentByName } from "agents";
import { ThinkUpgradeSubmissionsAgent } from "./agents/upgrade-submissions";

/**
 * Upgrade test for a released row (H11): the submissions think@0.24.0 kept
 * in `cf_think_submissions`, written as that release wrote them, then a real
 * restart. Public behaviour only.
 */
describe("Think upgraded over the submissions a release kept", () => {
  it.each(["task", "legacy-fiber"] as const)(
    "keeps the settled ones as they ended, recovers the running one, runs the pending one, and removes the release's table (the running one's turn kept as a %s run)",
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
      // recovery's to say: this seed leaves no stream behind.)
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
      // Every row moved: the release's table is gone, and its queue item.
      expect(await (await agent()).rowsLeftForTest()).toBeNull();
      expect(await (await agent()).queuedItemLeftForTest()).toBe(false);
    },
    20_000
  );

  // think@0.24.0 marked this submission interrupted though its reply
  // recovered, and dropped the table in a sub-agent.
  it.each(["legacy-fiber", "legacy-fiber-retried", "carried-fiber"] as const)(
    "in a sub-agent, the running one's turn kept as a fiber carries on as that submission, once, with what it stashed, and the release's table is left empty (%s)",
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
      // Every row moved. A sub-agent keeps the release's table, empty: it
      // does not drop a table.
      expect(await (await agent()).rowsLeftForTest()).toBe(0);
    },
    45_000
  );

  // think@0.24.0 had no such carry.
  it.each([
    // A running submission whose metadata is too large to keep: carried
    // without it, as that submission, and recovered with what it stashed.
    ["legacy-fiber-oversized-alone", [{ job: "provider-job-1" }], 3],
    // The same with a queued submission behind it: the running one is
    // carried at the start, ahead of it, and both are answered.
    ["legacy-fiber-oversized", [{ job: "provider-job-1" }], 4],
    // A plain chat turn's fiber (no submission) with a submission queued
    // behind it: the cut turn is carried at the start, ahead of the queue,
    // and recovered first with what it stashed (U29-1); the queued
    // submission then runs. Each is a reply of its own.
    ["stray-fiber", [{ job: "provider-job-1" }], 4]
  ] as const)(
    "in a sub-agent, a turn the release left as a fiber is carried once and extends no other reply (%s)",
    async (as, recoveries, replies) => {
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
            as:
              | "legacy-fiber-oversized"
              | "legacy-fiber-oversized-alone"
              | "stray-fiber"
          ): Promise<void>;
          inspectForTest(id: string): Promise<Record<string, unknown> | null>;
          transcriptForTest(): Promise<string[]>;
          recoveriesForTest(): Promise<unknown[]>;
          openFibersForTest(): Promise<number>;
          submitAndWaitForTest(text: string): Promise<string>;
        };
      await (await agent()).leaveReleasedSubmissionsForTest(as).catch(() => {});

      // The barrier: the release's fiber has been taken up, and a
      // submission sent after it has run (the session's lane goes on).
      await vi.waitFor(
        async () => {
          expect(await (await agent()).openFibersForTest()).toBe(0);
        },
        { timeout: 10_000, interval: 100 }
      );
      expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
        "completed"
      );
      expect(await (await agent()).recoveriesForTest()).toEqual(recoveries);
      if (as !== "stray-fiber") {
        // The submission itself was carried: it reads as it ended, with
        // its key, and without the metadata that could not be kept.
        const carried = await (await agent()).inspectForTest("s-running");
        expect(carried).toMatchObject({
          status: "completed",
          idempotencyKey: "order-3"
        });
        // The field that cannot fit is dropped; the rest is kept.
        expect(carried?.metadata).toEqual({ kind: "live" });
      }
      // Each answer is one reply of its own: none is extended.
      const answers = (await (await agent()).transcriptForTest()).filter(
        (line) => line.startsWith("assistant:")
      );
      expect(answers).toHaveLength(replies);
      expect(answers.slice(1)).toEqual(
        answers.slice(1).map(() => "assistant: upgraded answer")
      );
    },
    45_000
  );

  // Row A of the import's case table (H11-DIFF.md). The harness-backed
  // Think's: the class ends this submission `skipped` on this seed.
  it("at the root, a running one whose request the release's own recovery renamed is recovered once, as that submission, with what its turn stashed", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(as: "task-retried"): Promise<void>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        transcriptForTest(): Promise<string[]>;
        recoveriesForTest(): Promise<unknown[]>;
        submitAndWaitForTest(text: string): Promise<string>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task-retried")
      .catch(() => {});
    // The barrier: a submission sent after the upgrade has run, so every
    // turn carried before it has had its turn.
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
      "completed"
    );
    expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
      status: "completed",
      idempotencyKey: "order-3"
    });
    const transcript = await (await agent()).transcriptForTest();
    // The old answer, the running one's, the queued one's, the last one's.
    expect(
      transcript.filter((line) => line.startsWith("assistant:")).length
    ).toBe(4);
    expect(await (await agent()).recoveriesForTest()).toEqual([
      { job: "provider-job-1" }
    ]);
  }, 30_000);

  // Rows 3 and 8 of the import's case table.
  it.each([
    ["not-applied", "completed", undefined, 1],
    [
      "no-turn",
      "error",
      "Submission was interrupted after messages were applied.",
      0
    ]
  ] as const)(
    "a running one with no turn left (%s) ends %s",
    async (as, status, error, replies) => {
      const name = `submissions-${crypto.randomUUID()}`;
      const agent = async () =>
        (await getAgentByName(
          env.ThinkUpgradeSubmissionsAgent,
          name
        )) as unknown as {
          leaveReleasedSubmissionsForTest(
            as: "not-applied" | "no-turn"
          ): Promise<void>;
          inspectForTest(id: string): Promise<Record<string, unknown> | null>;
          transcriptForTest(): Promise<string[]>;
          submitAndWaitForTest(text: string): Promise<string>;
          statusesForTest(): Promise<string[]>;
        };
      await (await agent()).leaveReleasedSubmissionsForTest(as).catch(() => {});
      await vi.waitFor(
        async () => {
          expect(
            await (await agent()).inspectForTest("s-pending")
          ).toMatchObject({ status: "completed" });
        },
        { timeout: 10_000, interval: 100 }
      );
      expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
        "completed"
      );
      expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
        status,
        ...(error !== undefined && { error })
      });
      // The app's hook is told how it ended.
      expect(await (await agent()).statusesForTest()).toContain(
        `s-running:${status}`
      );
      // The old answer, the queued one's, the last one's, and the running
      // one's when it ran again.
      const transcript = await (await agent()).transcriptForTest();
      expect(
        transcript.filter((line) => line.startsWith("assistant:")).length
      ).toBe(3 + replies);
    },
    30_000
  );

  // Row C of the import's case table.
  it("a running one stopped at the start, before its recovery runs, ends aborted and is not answered", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        atNextStartForTest(what: "stop"): Promise<void>;
        leaveReleasedSubmissionsForTest(as: "task"): Promise<void>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        transcriptForTest(): Promise<string[]>;
        recoveriesForTest(): Promise<unknown[]>;
        submitAndWaitForTest(text: string): Promise<string>;
      };
    await (await agent()).atNextStartForTest("stop");
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
      "completed"
    );
    expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
      status: "aborted",
      error: "stopped at start"
    });
    expect(await (await agent()).recoveriesForTest()).toEqual([]);
    // The old answer, the queued one's, the last one's: none for it.
    const transcript = await (await agent()).transcriptForTest();
    expect(
      transcript.filter((line) => line.startsWith("assistant:")).length
    ).toBe(3);
  }, 30_000);

  // Row B of the import's case table.
  it("a running one whose recovery the app declines ends in an error that says so, and is not answered", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        atNextStartForTest(what: "decline"): Promise<void>;
        leaveReleasedSubmissionsForTest(as: "task"): Promise<void>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        transcriptForTest(): Promise<string[]>;
        responsesForTest(): Promise<string[]>;
        submitAndWaitForTest(text: string): Promise<string>;
      };
    await (await agent()).atNextStartForTest("decline");
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
      "completed"
    );
    expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
      status: "error",
      error:
        "Submission was interrupted and automatic continuation was declined."
    });
    // The app declined it: its response hook hears nothing of it.
    expect(
      (await (await agent()).responsesForTest()).filter((line) =>
        line.startsWith("s-running:")
      )
    ).toEqual([]);
    // The old answer, the queued one's, the last one's: none for it.
    const transcript = await (await agent()).transcriptForTest();
    expect(
      transcript.filter((line) => line.startsWith("assistant:")).length
    ).toBe(3);
  }, 30_000);

  // Row D of the import's case table.
  it("a pending one whose queue item the release had already taken still runs, once", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(as: "no-queue-item"): Promise<void>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        transcriptForTest(): Promise<string[]>;
        submitAndWaitForTest(text: string): Promise<string>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("no-queue-item")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
      "completed"
    );
    const transcript = await (await agent()).transcriptForTest();
    expect(
      transcript.filter((line) => line === "user: a queued question").length
    ).toBe(1);
    const asked = transcript.indexOf("user: a queued question");
    expect(transcript[asked + 1]).toMatch(/^assistant:/);
    expect(transcript[asked + 2]).not.toMatch(/^assistant:/);
  }, 30_000);

  // Row 7 of the import's case table.
  it.each([
    ["task-finished", "at the root"],
    ["legacy-fiber-finished", "in a sub-agent"]
  ] as const)(
    "a running one whose reply was stored and only its response hook was owed is not answered again (%s)",
    async (as, where) => {
      const name = `submissions-${crypto.randomUUID()}`;
      const agent = async () => {
        const root: unknown = await getAgentByName(
          env.ThinkUpgradeSubmissionsAgent,
          name
        );
        const found: unknown =
          where === "at the root"
            ? root
            : await getSubAgentByName(
                root as never,
                ThinkUpgradeSubmissionsAgent,
                "kid"
              );
        return found as {
          leaveReleasedSubmissionsForTest(
            as: "task-finished" | "legacy-fiber-finished"
          ): Promise<void>;
          inspectForTest(id: string): Promise<Record<string, unknown> | null>;
          transcriptForTest(): Promise<string[]>;
          responsesForTest(): Promise<string[]>;
          recoveriesForTest(): Promise<unknown[]>;
          submitAndWaitForTest(text: string): Promise<string>;
          answerKeptForTest(id: string): Promise<unknown>;
          workflowEventsForTest(): Promise<unknown[]>;
          statusesForTest(): Promise<string[]>;
          statusesBeforeStartForTest(): Promise<string[]>;
        };
      };
      await (await agent()).leaveReleasedSubmissionsForTest(as).catch(() => {});
      await vi.waitFor(
        async () => {
          expect(
            await (await agent()).inspectForTest("s-pending")
          ).toMatchObject({ status: "completed" });
        },
        { timeout: 10_000, interval: 100 }
      );
      expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
        "completed"
      );
      expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
        status: "completed",
        idempotencyKey: "order-3"
      });
      // The structured answer the release kept with its row goes with the
      // submission.
      expect(await (await agent()).answerKeptForTest("s-running")).toEqual({
        draft: "the release's answer"
      });
      // Its end is reported here, once: the workflow that waits for it is
      // told, with the answer, and the app's status hook hears it.
      await vi.waitFor(
        async () => {
          expect(await (await agent()).workflowEventsForTest()).toEqual([
            {
              type: "draft-done",
              // To the workflow that asked.
              to: "ReportWorkflow/wf-1",
              payload: {
                submissionId: "s-running",
                status: "completed",
                output: { draft: "the release's answer" }
              }
            }
          ]);
        },
        { timeout: 10_000, interval: 100 }
      );
      expect(
        (await (await agent()).statusesForTest()).filter(
          (line) => line === "s-running:completed"
        )
      ).toHaveLength(1);
      // Told after the app's `onStart`, as the owed response hook is.
      expect(await (await agent()).statusesBeforeStartForTest()).not.toContain(
        "s-running:completed"
      );
      const transcript = await (await agent()).transcriptForTest();
      const asked = transcript.indexOf("user: a running question");
      expect(transcript.slice(asked + 1, asked + 3)).toEqual([
        "assistant: answered before the upgrade",
        "user: a queued question"
      ]);
      expect(await (await agent()).recoveriesForTest()).toEqual([]);
      expect(
        (await (await agent()).responsesForTest()).filter((line) =>
          line.startsWith("s-running:")
        )
      ).toEqual(["s-running:completed:recovered"]);
    },
    30_000
  );

  it("a running one whose turn ended in an error with a partial reply stored and its response hook owed is carried as failed, and its workflow is told so", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(
          as: "task-finished-error"
        ): Promise<void>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        workflowEventsForTest(): Promise<unknown[]>;
        answerKeptForTest(id: string): Promise<unknown>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task-finished-error")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).workflowEventsForTest()).toHaveLength(1);
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).inspectForTest("s-running")).toMatchObject({
      status: "error",
      error: "the model broke"
    });
    // The workflow hears the failure, not an answer.
    expect(await (await agent()).workflowEventsForTest()).toMatchObject([
      {
        type: "draft-done",
        payload: { submissionId: "s-running", status: "error" }
      }
    ]);
    expect(await (await agent()).answerKeptForTest("s-running")).toBeNull();
  }, 30_000);

  // Row 1's throw in the import's case table.
  it("a settled one whose metadata is too large to keep is carried without the field that cannot fit, reads as it ended, and the release's table is gone", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(as: "settled-oversized"): Promise<void>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        submitAgainForTest(key: string): Promise<unknown>;
        rowsLeftForTest(): Promise<number | null>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("settled-oversized")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    const done = await (await agent()).inspectForTest("s-done");
    expect(done).toMatchObject({
      status: "completed",
      idempotencyKey: "order-1",
      messageId: "a-s-done"
    });
    // The field that cannot fit is dropped; the rest is kept.
    expect(done?.metadata).toEqual({ kind: "report" });
    // Its key still names it.
    expect(await (await agent()).submitAgainForTest("order-1")).toEqual({
      accepted: false,
      submissionId: "s-done"
    });
    // Every row moved: the release's table is gone.
    expect(await (await agent()).rowsLeftForTest()).toBeNull();
  }, 30_000);

  // Row 9 of the import's case table.
  it("a start cut off after it carried the rows and before it deleted them carries nothing twice", async () => {
    const name = `submissions-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(as: "task" | "again"): Promise<void>;
        releaseRowsForTest(): Promise<string[]>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        transcriptForTest(): Promise<string[]>;
        submitAndWaitForTest(text: string): Promise<string>;
        rowsLeftForTest(): Promise<number | null>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
      "completed"
    );
    const ids = ["s-done", "s-error", "s-aborted", "s-pending", "s-running"];
    const before = {
      transcript: await (await agent()).transcriptForTest(),
      states: await Promise.all(
        ids.map(
          async (id) => (await (await agent()).inspectForTest(id))?.status
        )
      )
    };
    // The same rows again, and another start.
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("again")
      .catch(() => {});
    // The barrier: a submission sent after that start has run.
    expect(await (await agent()).submitAndWaitForTest("and once more")).toBe(
      "completed"
    );
    expect(
      await Promise.all(
        ids.map(
          async (id) => (await (await agent()).inspectForTest(id))?.status
        )
      )
    ).toEqual(before.states);
    const after = await (await agent()).transcriptForTest();
    expect(after.slice(0, before.transcript.length)).toEqual(before.transcript);
    expect(after).toHaveLength(before.transcript.length + 2);
    // Every row moved: the release's table is gone.
    expect(await (await agent()).rowsLeftForTest()).toBeNull();
  }, 40_000);

  it("answers once a submission it holds open that the release was recovering under another request", async () => {
    const name = `renamed-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(as: "task"): Promise<void>;
        leaveOpenOneTheReleaseWasRecoveringForTest(): Promise<void>;
        heldForTest(): Promise<string>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
        transcriptForTest(): Promise<string[]>;
        submitAndWaitForTest(text: string): Promise<string>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    await (
      await agent()
    )
      .leaveOpenOneTheReleaseWasRecoveringForTest()
      .catch(() => {});
    const held = await (await agent()).heldForTest();
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest(held)).toMatchObject({
          status: "completed"
        });
      },
      { timeout: 10_000, interval: 100 }
    );
    // The barrier: a submission sent after it has run, so anything the
    // start took up has had its turn.
    expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
      "completed"
    );
    const transcript = await (await agent()).transcriptForTest();
    const at = transcript.indexOf("user: asked once");
    // One answer to it: the release's renamed turn is not a second run.
    expect(transcript.slice(at, at + 3)).toEqual([
      "user: asked once",
      "assistant: upgraded answer",
      "user: and after"
    ]);
  }, 40_000);

  it("a start that carries again removes what the release left to run the submissions it already carried (its queue item, its turn), and answers none a second time", async () => {
    const name = `again-queued-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(
          as: "task" | "again-queued"
        ): Promise<void>;
        inspectForTest(id: string): Promise<Record<string, unknown> | null>;
        transcriptForTest(): Promise<string[]>;
        submitAndWaitForTest(text: string): Promise<string>;
        queuedItemLeftForTest(): Promise<boolean>;
        releasedTurnLeftForTest(): Promise<boolean>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).submitAndWaitForTest("and after")).toBe(
      "completed"
    );
    const before = await (await agent()).transcriptForTest();
    // The rows, the release's queue item and its turn again, and another
    // start.
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("again-queued")
      .catch(() => {});
    // The barrier: a submission sent after that start has run.
    expect(await (await agent()).submitAndWaitForTest("and once more")).toBe(
      "completed"
    );
    expect(await (await agent()).queuedItemLeftForTest()).toBe(false);
    expect(await (await agent()).releasedTurnLeftForTest()).toBe(false);
    const after = await (await agent()).transcriptForTest();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 2);
  }, 40_000);

  it("a carried submission deleted here is not brought back when the release's key is there again", async () => {
    const name = `deleted-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(as: "task"): Promise<void>;
        releaseRowsForTest(): Promise<string[]>;
        releaseKeyLeftForTest(): Promise<boolean>;
        releaseRanAgainForTest(): Promise<void>;
        inspectForTest(id: string): Promise<unknown>;
        deleteOneForTest(id: string): Promise<boolean>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task")
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
        expect(await (await agent()).releaseKeyLeftForTest()).toBe(false);
      },
      { timeout: 10_000, interval: 100 }
    );
    // Nothing of the release's is left to carry from.
    expect(await (await agent()).releaseRowsForTest()).toEqual([]);
    expect(await (await agent()).deleteOneForTest("s-done")).toBe(true);
    // The migration runs again (the key is there): it stays deleted.
    await (await agent()).releaseRanAgainForTest().catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).releaseKeyLeftForTest()).toBe(false);
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await (await agent()).inspectForTest("s-done")).toBeNull();
    expect(await (await agent()).inspectForTest("s-error")).not.toBeNull();
  }, 40_000);

  it("with nothing to move, the step writes nothing in a sub-agent, and a root only drops the empty table", async () => {
    const step = async (facet: boolean) =>
      (
        (await getAgentByName(
          env.ThinkUpgradeSubmissionsAgent,
          `no-rows-${crypto.randomUUID()}`
        )) as unknown as {
          emptyMigrationWritesForTest(facet: boolean): Promise<string[]>;
        }
      ).emptyMigrationWritesForTest(facet);
    // No statement that writes: not an empty DELETE.
    expect(await step(true)).toEqual([]);
    expect(await step(false)).toEqual(["DROP TABLE cf_think_submissions"]);
  });

  it("removes the release's empty table at the first start of an object that never took a submission", async () => {
    const name = `empty-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveEmptyReleasedTableForTest(): Promise<void>;
        tableLeftForTest(): Promise<boolean>;
        releaseKeyLeftForTest(): Promise<boolean>;
        submitAndWaitForTest(text: string): Promise<string>;
      };
    await (await agent()).leaveEmptyReleasedTableForTest().catch(() => {});
    // The barrier: a submission sent after that start has run.
    expect(await (await agent()).submitAndWaitForTest("after")).toBe(
      "completed"
    );
    expect(await (await agent()).tableLeftForTest()).toBe(false);
    expect(await (await agent()).releaseKeyLeftForTest()).toBe(false);
  }, 30_000);

  it("takes what the release queued or scheduled for a submission and does nothing with it: nothing is logged about a callback that is not there, and the submission runs once", async () => {
    const name = `due-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveDueReleasedQueueItemForTest(): Promise<void>;
        missingCallbackLogsForTest(): Promise<string[]>;
        inspectForTest(id: string): Promise<{ status: string } | null>;
        transcriptForTest(): Promise<string[]>;
        submitAndWaitForTest(text: string): Promise<string>;
      };
    await (await agent()).leaveDueReleasedQueueItemForTest().catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-due")).toMatchObject({
          status: "completed"
        });
      },
      { timeout: 10_000, interval: 100 }
    );
    // The barrier: a submission sent after it has run.
    expect(await (await agent()).submitAndWaitForTest("after")).toBe(
      "completed"
    );
    expect(await (await agent()).missingCallbackLogsForTest()).toEqual([]);
    expect(await (await agent()).transcriptForTest()).toEqual([
      "user: queued by the release",
      "assistant: upgraded answer",
      "user: after",
      "assistant: upgraded answer"
    ]);
  }, 30_000);

  // What reaches the no-op method here is the release's SCHEDULE: the
  // carrier cancels the queue item before the queue dispatches it (with
  // the item alone and no method, nothing is logged in this pool). A
  // queue item dispatched in a sub-agent is measured on a deployment: the
  // line on every upgraded sub-agent without the method, on none with it.
  it("does the same in a sub-agent, whose schedule is woken through its root: nothing is logged and the submission runs once", async () => {
    const name = `due-parent-${crypto.randomUUID()}`;
    const CHILD = "due-child";
    const parent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveDueReleasedQueueItemInSubAgentForTest(name: string): Promise<void>;
        inSubAgentForTest(
          name: string,
          method: "inspectDue" | "transcript" | "submitAfter"
        ): Promise<string>;
        missingCallbackLogsForTest(): Promise<string[]>;
      };
    await (
      await parent()
    )
      .leaveDueReleasedQueueItemInSubAgentForTest(CHILD)
      .catch(() => {});
    await vi.waitFor(
      async () => {
        expect(
          JSON.parse(
            await (await parent()).inSubAgentForTest(CHILD, "inspectDue")
          )
        ).toMatchObject({ status: "completed" });
      },
      { timeout: 10_000, interval: 100 }
    );
    // The barrier: a submission sent after it has run.
    expect(
      JSON.parse(await (await parent()).inSubAgentForTest(CHILD, "submitAfter"))
    ).toBe("completed");
    expect(await (await parent()).missingCallbackLogsForTest()).toEqual([]);
    expect(
      JSON.parse(await (await parent()).inSubAgentForTest(CHILD, "transcript"))
    ).toEqual([
      "user: queued by the release",
      "assistant: upgraded answer",
      "user: after",
      "assistant: upgraded answer"
    ]);
  }, 30_000);

  it("reads the release's table only when the release ran since the last carry", async () => {
    const name = `gate-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkUpgradeSubmissionsAgent,
        name
      )) as unknown as {
        leaveReleasedSubmissionsForTest(as: "task"): Promise<void>;
        releaseRowsForTest(): Promise<string[]>;
        releaseKeyLeftForTest(): Promise<boolean>;
        leaveRowWithoutReleaseKeyForTest(): Promise<void>;
        releaseRanAgainForTest(): Promise<void>;
        inspectForTest(id: string): Promise<unknown>;
      };
    await (
      await agent()
    )
      .leaveReleasedSubmissionsForTest("task")
      .catch(() => {});
    // Carried: the open one is answered, and the release's key is gone.
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-pending")).toMatchObject(
          { status: "completed" }
        );
        expect(await (await agent()).releaseKeyLeftForTest()).toBe(false);
      },
      { timeout: 10_000, interval: 100 }
    );
    // With no key the table is not read at the next start: a row put
    // there is not carried.
    await (await agent()).leaveRowWithoutReleaseKeyForTest().catch(() => {});
    expect(await (await agent()).inspectForTest("s-pending")).not.toBeNull();
    expect(await (await agent()).inspectForTest("s-unseen")).toBeNull();
    // With the key there again the next start reads the table: the row is
    // carried.
    await (await agent()).releaseRanAgainForTest().catch(() => {});
    await vi.waitFor(
      async () => {
        expect(await (await agent()).inspectForTest("s-unseen")).not.toBeNull();
        expect(await (await agent()).releaseKeyLeftForTest()).toBe(false);
      },
      { timeout: 10_000, interval: 100 }
    );
  }, 40_000);

  it("a turn reads the chat from memory: the stored path is not walked again, however long the chat", async () => {
    const name = `held-${crypto.randomUUID()}`;
    const agent = (await getAgentByName(
      env.ThinkUpgradeSubmissionsAgent,
      name
    )) as unknown as {
      submitAndWaitForTest(text: string): Promise<string>;
      walksDuringTurnForTest(text: string): Promise<number>;
    };
    expect(await agent.submitAndWaitForTest("one")).toBe("completed");
    expect(await agent.walksDuringTurnForTest("two")).toBe(0);
    for (const text of ["three", "four", "five", "six"]) {
      expect(await agent.submitAndWaitForTest(text)).toBe("completed");
    }
    expect(await agent.walksDuringTurnForTest("seven")).toBe(0);
  }, 30_000);

  it("a regenerate reads the chat from memory too: the stored path is not walked to find the question or to answer it", async () => {
    const name = `held-regen-${crypto.randomUUID()}`;
    const agent = (await getAgentByName(
      env.ThinkUpgradeSubmissionsAgent,
      name
    )) as unknown as {
      submitAndWaitForTest(text: string): Promise<string>;
      walksDuringRegenerateForTest(): Promise<number>;
      transcriptForTest(): Promise<string[]>;
    };
    for (const text of ["one", "two", "three"]) {
      expect(await agent.submitAndWaitForTest(text)).toBe("completed");
    }
    const before = await agent.transcriptForTest();
    expect(await agent.walksDuringRegenerateForTest()).toBe(0);
    // The last question is answered again, in the same place.
    const after = await agent.transcriptForTest();
    expect(after).toHaveLength(before.length);
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
  }, 30_000);
});
