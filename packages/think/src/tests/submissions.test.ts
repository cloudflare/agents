import { env, exports } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { UIMessage } from "ai";
import type { ThinkProgrammaticTestAgent } from "./agents/think-session";
import type {
  CancelSubmissionResult,
  SubmitMessagesResult,
  ThinkSubmissionInspection,
  ThinkSubmissionStatus
} from "../think";

type ThinkSubmissionTestStub = {
  failNextModelCallTransientlyForTest(message: string): Promise<void>;
  transientFailureModelCallsForTest(): Promise<number>;
  holdRecoveryOnceForTest(): Promise<void>;
  releaseRecoveryForTest(): Promise<void>;
  answerRecoveryForTest(answer: {
    continue?: boolean;
    persist?: boolean;
  }): Promise<void>;
  recoveryHeldForTest(): Promise<boolean>;
  holdChunksAfterResetForTest(
    chunks: string[],
    delayMs: number,
    after: number
  ): Promise<void>;
  resetIsolateForTest(): Promise<void>;
  setDelayedChunkResponse(chunks: string[], delayMs: number): Promise<void>;
  holdChunksAfterForTest(after: number): Promise<void>;
  holdFinalAnswerMidInputForTest(): Promise<void>;
  addMessagesForTest(messages: UIMessage[]): Promise<void>;
  deleteMessagesForTest(ids: string[]): Promise<void>;
  testContinueLastTurn(): Promise<unknown>;
  isChunkStreamHeldForTest(): Promise<boolean>;
  setStallTimeoutForTest(timeoutMs: number): Promise<void>;
  failInBandAfterResetForTest(errorText: string): Promise<void>;
  abandonChunkHoldForTest(): Promise<void>;
  releaseChunksForTest(): Promise<void>;
  setInBandStreamErrorResponse(
    errorText: string,
    textChunks?: string[]
  ): Promise<void>;
  setThrowingStreamError(message: string | null): Promise<void>;
  notifyDetachedFinishForTest(options?: {
    runId?: string;
    notifySource?: string;
  }): Promise<void>;
  wordDetachedMessagesForTest(): Promise<void>;
  notifyDetachedMilestoneForTest(options?: {
    runId?: string;
    name?: string;
    notifySource?: string;
    times?: number;
    mode?: "react" | "narrate";
  }): Promise<void>;
  waitFromWorkATurnLeftRunningForTest(): Promise<string>;
  runNestedAdmissionScenario(
    mode: "detachedNotify" | "submitThenWait"
  ): Promise<{
    attempted: boolean;
    succeeded: boolean;
    error: string | null;
  }>;
  waitInSubmissionStatusHookForTest(): Promise<void>;
  getSubmissionStatusHookWaitsForTest(): Promise<string[]>;
  testRunTurnWait(options: {
    continuation?: boolean;
    channel?: string;
  }): Promise<{ status: string }>;
  getCapturedOptions(): Promise<
    Array<{ continuation?: boolean; channel?: string }>
  >;
  setSubmissionStatusDelayForTest(delayMs: number): Promise<void>;
  holdSubmissionStatusHookForTest(
    status?: ThinkSubmissionInspection["status"]
  ): Promise<void>;
  hookCancelResultForTest(): Promise<unknown>;
  waitFromHeldHookForTest(submissionId: string): Promise<string>;
  cancelInSubmissionStatusHookForTest(): Promise<void>;
  waitForIdleForTest(): Promise<void>;
  isTasksIdleForTest(): Promise<boolean>;
  isSubmissionStatusHookHeldForTest(): Promise<boolean>;
  statusReportsQueuedForTest(submissionId: string): Promise<number>;
  releaseSubmissionStatusHookForTest(): Promise<void>;
  setProgrammaticResponseForTest(response: string): Promise<void>;
  echoNeedsApprovalForTest(): Promise<void>;
  claimFinalAnswerNameForTest(): Promise<void>;
  setBeforeTurnOutputForTest(): Promise<void>;
  useRecoveryToolModelForTest(options?: {
    resetAfterTool?: boolean;
  }): Promise<void>;
  getRecoveryToolExecutionsForTest(): Promise<number>;
  getMessagesForTest(): Promise<UIMessage[]>;
  setFinalAnswerResponseForTest(args: unknown): Promise<void>;
  keepFinalAnswerResponseForTest(args: unknown): Promise<void>;
  resetInNextResponseHookForTest(): Promise<void>;
  workflowEventsKeptForTest(): Promise<
    Array<{
      workflowName: string;
      workflowId: string;
      event: { type: string; payload?: unknown };
    }>
  >;
  getFinalAnswerCallsForTest(): Promise<string>;
  giveUpRecoveryForTest(): Promise<void>;
  holdChunksAfterForTest(after: number): Promise<void>;
  isChunkStreamHeldForTest(): Promise<boolean>;
  getAfterToolNamesForTest(): Promise<string[]>;
  getBeforeToolNamesForTest(): Promise<string[]>;
  setTurnConfigOverride(config: Record<string, unknown> | null): Promise<void>;
  setSubmissionRecoveryStaleMsForTest(ms: number): Promise<void>;
  keepSubmissionRecoveryStaleMsForTest(ms: number): Promise<void>;
  setWorkflowEventFailuresForTest(count: number): Promise<void>;
  workflowEventFailuresLeftForTest(): Promise<number>;
  repeatSubmissionReportForTest(submissionId: string): Promise<void>;
  getErrorsForTest(): Promise<string[]>;
  getWorkflowEventsForTest(): Promise<
    Array<{
      workflowName: string;
      workflowId: string;
      event: { type: string; payload?: unknown };
    }>
  >;
  cancelSynchronouslyForTest(requestId: string): Promise<boolean>;
  testSubmitTwoUnderOneIdForTest(
    id: string,
    submissionId: string
  ): Promise<unknown>;

  saveNothingForTest(): Promise<string>;
  testRunTurnSubmitMessage(
    id: string,
    text: string,
    submissionId: string
  ): Promise<unknown>;
  testSubmitMessages(
    text: string,
    options?: {
      submissionId?: string;
      idempotencyKey?: string;
      metadata?: Record<string, unknown>;
      messageId?: string;
    }
  ): Promise<SubmitMessagesResult>;
  testSubmitOnChannel(
    text: string,
    channel: string,
    options?: { submissionId?: string; metadata?: Record<string, unknown> }
  ): Promise<SubmitMessagesResult>;
  cancelSubmissionWaitingBehindTurnForTest(options?: {
    submissionId?: string;
    metadata?: Record<string, unknown>;
    messageTexts?: string[];
    channel?: string;
  }): Promise<{
    waitingAs: ThinkSubmissionStatus;
    submission: ThinkSubmissionInspection | null;
    messages: Array<{ id: string; role: string; parts?: unknown[] }>;
    responses: Array<{ status: string; requestId: string }>;
    submissionLog: ThinkSubmissionInspection[];
    workflowEvents: Array<{
      workflowName: string;
      workflowId: string;
      event: { type: string; payload?: unknown };
    }>;
  }>;
  testSubmitMessagesError(
    text: string,
    options?: {
      submissionId?: string;
      idempotencyKey?: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<string>;
  testSubmitMessagesEmptyError(): Promise<string>;
  holdNextResponseHookForTest(): Promise<void>;
  isResponseHookHeldForTest(): Promise<boolean>;
  releaseResponseHookForTest(): Promise<void>;
  inspectSubmissionForTest(
    submissionId: string
  ): Promise<ThinkSubmissionInspection | null>;
  listSubmissionsForTest(options?: {
    status?: ThinkSubmissionStatus | ThinkSubmissionStatus[];
    limit?: number;
  }): Promise<ThinkSubmissionInspection[]>;
  keepAliveHoldsForTest(): Promise<number>;
  cancelSubmissionForTest(
    submissionId: string,
    reason?: string
  ): Promise<CancelSubmissionResult>;
  waitForSubmissionForTest(
    submissionId: string,
    options?: { timeoutMs?: number }
  ): Promise<ThinkSubmissionInspection | null>;
  deleteSubmissionForTest(submissionId: string): Promise<boolean>;
  deleteSubmissionsForTest(options?: {
    status?: ThinkSubmissionStatus | ThinkSubmissionStatus[];
    completedBefore?: Date;
    limit?: number;
  }): Promise<number>;
  drainSubmissionsForTest(): Promise<void>;
  seedLegacySubmissionTableForTest(
    rows: Array<{
      submissionId: string;
      status: ThinkSubmissionStatus;
      idempotencyKey?: string;
      text?: string;
      messagesJson?: string;
      createdAt: number;
      startedAt?: number | null;
      completedAt?: number | null;
      errorMessage?: string | null;
      messageId?: string | null;
      metadataJson?: string;
      outputJson?: string;
    }>
  ): Promise<void>;
  getLegacySubmissionAtStartForTest(): Promise<string | null>;
  hasLegacySubmissionTableForTest(): Promise<boolean>;
  resetTurnStateForTest(): Promise<void>;
  refuseNextTaskRunForTest(): Promise<void>;
  insertSubmissionForTest(options: {
    submissionId: string;
    status?: ThinkSubmissionStatus;
    requestId?: string;
    metadata?: Record<string, unknown>;
    errorMessage?: string | null;
    messagesAppliedAt?: number | null;
    completedAt?: number | null;
    createdAt?: number;
    messageIds?: string[];
  }): Promise<void>;
  drainWorkflowNotificationsForTest(): Promise<void>;
  scheduleReleasedWorkflowRetryForTest(options: {
    submissionId: string;
    workflowId: string;
    eventType: string;
    attempts: number;
    firstFailedAt: number;
  }): Promise<void>;
  insertWorkflowNotificationForTest(options: {
    notificationId: string;
    submissionId: string;
    workflowName?: string;
    workflowId?: string;
    eventType?: string;
    payload?: unknown;
    firstFailedAt?: number;
  }): Promise<void>;
  listWorkflowNotificationsForTest(): Promise<
    Array<{
      notificationId: string;
      workflowName: string;
      workflowId: string;
      eventType: string;
      payload: unknown;
    }>
  >;
  getStoredMessages(): Promise<
    Array<{
      id: string;
      role: string;
      parts?: unknown[];
      metadata?: unknown;
    }>
  >;
  getResponseLog(): Promise<Array<{ status: string; requestId: string }>>;
  getSubmissionLog(): Promise<ThinkSubmissionInspection[]>;
};

async function freshAgent(
  name = crypto.randomUUID()
): Promise<ThinkSubmissionTestStub> {
  return getAgentByName(
    env.ThinkProgrammaticTestAgent as unknown as DurableObjectNamespace<ThinkProgrammaticTestAgent>,
    name
  ) as unknown as Promise<ThinkSubmissionTestStub>;
}

const terminalStatuses = new Set<ThinkSubmissionStatus>([
  "completed",
  "aborted",
  "skipped",
  "error"
]);
const workflowPromptMetadataKey = "__thinkWorkflowPrompt";

/** Wait until the held delayed-chunk stream has sent its chunks. */
async function chunkStreamHeld(agent: ThinkSubmissionTestStub): Promise<void> {
  await vi.waitFor(
    async () => expect(await agent.isChunkStreamHeldForTest()).toBe(true),
    { timeout: 5000, interval: 10 }
  );
}

/**
 * Wait until no Tasks run is open: every turn, recovery and status report
 * has ended. Think has no turn queue to wait on.
 */
async function tasksIdle(agent: ThinkSubmissionTestStub): Promise<void> {
  await vi.waitFor(
    async () => expect(await agent.isTasksIdleForTest()).toBe(true),
    { timeout: 10_000, interval: 20 }
  );
}

/** Wait until the held `onSubmissionStatus` call is running. */
async function statusHookHeld(agent: ThinkSubmissionTestStub): Promise<void> {
  await vi.waitFor(
    async () =>
      expect(await agent.isSubmissionStatusHookHeldForTest()).toBe(true),
    { timeout: 5000, interval: 10 }
  );
}

async function waitForSubmission(
  agent: ThinkSubmissionTestStub,
  submissionId: string,
  predicate: (submission: ThinkSubmissionInspection) => boolean
): Promise<ThinkSubmissionInspection> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const submission = await agent.inspectSubmissionForTest(submissionId);
    if (submission && predicate(submission)) return submission;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const submission = await agent.inspectSubmissionForTest(submissionId);
  if (!submission) {
    throw new Error(`Submission ${submissionId} was not found`);
  }
  return submission;
}

async function waitForSubmissionByKey(
  agent: ThinkSubmissionTestStub,
  idempotencyKey: string,
  predicate: (submission: ThinkSubmissionInspection) => boolean
): Promise<ThinkSubmissionInspection> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const submission = (await agent.listSubmissionsForTest({ limit: 20 })).find(
      (item) => item.idempotencyKey === idempotencyKey
    );
    if (submission && predicate(submission)) return submission;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const submission = (await agent.listSubmissionsForTest({ limit: 20 })).find(
    (item) => item.idempotencyKey === idempotencyKey
  );
  if (!submission) {
    throw new Error(`Submission with key ${idempotencyKey} was not found`);
  }
  return submission;
}

async function waitForWorkflowEvent(
  agent: ThinkSubmissionTestStub,
  predicate: (
    event: Awaited<
      ReturnType<ThinkSubmissionTestStub["getWorkflowEventsForTest"]>
    >[number]
  ) => boolean
): Promise<
  Awaited<
    ReturnType<ThinkSubmissionTestStub["getWorkflowEventsForTest"]>
  >[number]
> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const event = (await agent.getWorkflowEventsForTest()).find(predicate);
    if (event) return event;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Workflow event was not delivered");
}

function textParts(messages: Array<{ parts?: unknown[] }>): string[] {
  return messages.flatMap((message) =>
    (message.parts ?? []).flatMap((part) => {
      if (
        part !== null &&
        typeof part === "object" &&
        "type" in part &&
        "text" in part &&
        part.type === "text" &&
        typeof part.text === "string"
      ) {
        return [part.text];
      }
      return [];
    })
  );
}

async function finalAnswerCalls(
  agent: Awaited<ReturnType<typeof freshAgent>>,
  id: string,
  channel?: string
) {
  await agent.setFinalAnswerResponseForTest({ title: "t" });
  const submit = (options: Parameters<typeof agent.testSubmitMessages>[1]) =>
    channel
      ? agent.testSubmitOnChannel("answer", channel, options)
      : agent.testSubmitMessages("answer", options);
  const accepted = await submit({
    submissionId: `sub-${id}`,
    metadata: {
      [workflowPromptMetadataKey]: {
        workflow: {
          name: "TEST_WORKFLOW",
          id: `workflow-${id}`,
          stepName: "draft-report",
          eventType: `think-prompt-${id}`
        },
        output: {
          schema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
            additionalProperties: false
          }
        },
        fingerprint: "fingerprint"
      }
    }
  });
  const settled = await waitForSubmission(
    agent,
    accepted.submissionId,
    (submission) => submission.status === "completed"
  );
  expect(settled.status).toBe("completed");
  return JSON.parse(await agent.getFinalAnswerCallsForTest()) as Array<{
    toolChoice: unknown;
    tools: string[];
  }>;
}

describe("Think durable submissions", () => {
  it("joins a submission sent again under its id with a key it did not have, also when the id reads as a session and an operation", async () => {
    const agent = await freshAgent();
    // An app's own id, in the shape the harness names its own runs by.
    const submissionId = '["billing","message-42"]';
    const first = await agent.testSubmitMessages("answer", { submissionId });
    expect(first.accepted).toBe(true);
    // The repeat joins it: it is not refused for the key the first lacked.
    const again = await agent.testSubmitMessages("answer", {
      submissionId,
      idempotencyKey: "invoice-42"
    });
    expect(again).toMatchObject({
      submissionId: first.submissionId,
      accepted: false
    });
  });

  it("never marks a live turn stale, however long it runs past the stale window (#2498)", async () => {
    const agent = await freshAgent();
    // The window only judges an interrupted turn's recovery evidence; a
    // turn whose isolate lives holds its run and is never reconciled.
    await agent.setSubmissionRecoveryStaleMsForTest(50);
    try {
      await agent.setDelayedChunkResponse(["a", "b", "c", "d"], 300);
      await agent.testSubmitMessages("a long turn", {
        submissionId: "sub-long-live"
      });
      const done = await agent.waitForSubmissionForTest("sub-long-live", {
        timeoutMs: 10_000
      });
      expect(done?.status).toBe("completed");
      expect(done!.completedAt! - done!.startedAt!).toBeGreaterThan(1_000);
    } finally {
      await agent.setSubmissionRecoveryStaleMsForTest(15 * 60 * 1000);
    }
  });

  it("takes no keep-alive hold when it starts with no stored requests to replay", async () => {
    const agent = await freshAgent();
    await expect(agent.keepAliveHoldsForTest()).resolves.toBe(0);
  });

  it("ignores an app's own __cf_progress field and still records the turn's progress", async () => {
    const agent = await freshAgent();
    await agent.testSubmitMessages("with a clashing field", {
      submissionId: "sub-progress-clash",
      metadata: { __cf_progress: "draft", source: "app" }
    });
    const done = await agent.waitForSubmissionForTest("sub-progress-clash", {
      timeoutMs: 10_000
    });
    expect(done).toMatchObject({
      status: "completed",
      metadata: { source: "app" }
    });
    expect(done?.messageId).toBeDefined();
  });

  it("refuses metadata that leaves no room for the turn's progress, and keeps the progress of metadata that fits", async () => {
    const agent = await freshAgent();
    await expect(
      agent.testSubmitMessagesError("too much metadata", {
        submissionId: "sub-meta-full",
        metadata: { big: "m".repeat(1_850_000) }
      })
    ).resolves.toMatch(/fit beside the submission's progress/);
    await agent.testSubmitMessages("metadata that fits", {
      submissionId: "sub-meta-fits",
      metadata: { big: "m".repeat(1_700_000) }
    });
    const done = await agent.waitForSubmissionForTest("sub-meta-fits", {
      timeoutMs: 10_000
    });
    expect(done?.status).toBe("completed");
    expect(done?.messageId).toBeDefined();
  });

  // With a submission that is really running (its reply held), not a row
  // written as `running`: the successors of the tests below that seed one.
  describe("while a submission runs", () => {
    /** A submission whose reply waits after its first chunk. */
    async function running(agent: ThinkSubmissionTestStub, id: string) {
      await agent.setDelayedChunkResponse(["a ", "b ", "c "], 50);
      await agent.holdChunksAfterForTest(1);
      onTestFinished(() => agent.releaseChunksForTest());
      await agent.testSubmitMessages(`run ${id}`, { submissionId: id });
      await chunkStreamHeld(agent);
    }

    it("ends a submission whose model stream fails as an error", async () => {
      const agent = await freshAgent();
      await agent.setInBandStreamErrorResponse("stream failed", ["partial "]);
      await agent.testSubmitMessages("fail", {
        submissionId: "sub-stream-error"
      });

      await expect(
        agent.waitForSubmissionForTest("sub-stream-error", {
          timeoutMs: 10_000
        })
      ).resolves.toMatchObject({ status: "error" });
    });

    it("keeps a submission cancelled while it streams aborted when its stream then fails", async () => {
      const agent = await freshAgent();
      await agent.setInBandStreamErrorResponse("abort surfaced", [
        "partial ",
        "more "
      ]);
      await agent.holdChunksAfterForTest(1);
      onTestFinished(() => agent.releaseChunksForTest());
      await agent.testSubmitMessages("cancel me", {
        submissionId: "sub-cancel-then-error"
      });
      await chunkStreamHeld(agent);

      await agent.cancelSubmissionForTest("sub-cancel-then-error", "stop");
      // The stream goes on to its error after the cancel.
      await agent.releaseChunksForTest();

      await expect(
        agent.waitForSubmissionForTest("sub-cancel-then-error", {
          timeoutMs: 10_000
        })
      ).resolves.toMatchObject({ status: "aborted" });
    });

    it("reports no error for a submission cancelled with no reason", async () => {
      const agent = await freshAgent();
      await agent.setDelayedChunkResponse(["partial ", "more "], 50);
      await agent.holdChunksAfterForTest(1);
      onTestFinished(() => agent.releaseChunksForTest());
      await agent.testSubmitMessages("cancel me", {
        submissionId: "sub-cancel-no-reason"
      });
      await chunkStreamHeld(agent);

      await agent.cancelSubmissionForTest("sub-cancel-no-reason");
      await agent.releaseChunksForTest();

      const aborted = await agent.waitForSubmissionForTest(
        "sub-cancel-no-reason",
        { timeoutMs: 10_000 }
      );
      // As think@0.24.0: aborted is the status, not an error.
      expect(aborted).toMatchObject({ status: "aborted" });
      expect(aborted?.error).toBeUndefined();
    });

    it("lists it as running, and the one that waits behind it as pending", async () => {
      const agent = await freshAgent();
      await running(agent, "sub-really-running");
      await agent.testSubmitMessages("wait behind it", {
        submissionId: "sub-really-queued"
      });

      await expect(
        agent.listSubmissionsForTest({ status: "running", limit: 1 })
      ).resolves.toMatchObject([{ submissionId: "sub-really-running" }]);
      await expect(
        agent.listSubmissionsForTest({ status: "pending", limit: 1 })
      ).resolves.toMatchObject([{ submissionId: "sub-really-queued" }]);
    });

    it("a bulk delete that asks for every status deletes only the finished one", async () => {
      const agent = await freshAgent();
      await agent.testSubmitMessages("finish first", {
        submissionId: "sub-bulk-completed"
      });
      await expect(
        agent.waitForSubmissionForTest("sub-bulk-completed", {
          timeoutMs: 10_000
        })
      ).resolves.toMatchObject({ status: "completed" });
      await running(agent, "sub-bulk-running");
      await agent.testSubmitMessages("wait behind it", {
        submissionId: "sub-bulk-pending"
      });

      await expect(
        agent.deleteSubmissionsForTest({
          status: ["pending", "running", "completed"],
          limit: 10
        })
      ).resolves.toBe(1);
      await expect(
        agent.inspectSubmissionForTest("sub-bulk-completed")
      ).resolves.toBeNull();
      await expect(
        agent.inspectSubmissionForTest("sub-bulk-running")
      ).resolves.toMatchObject({ status: "running" });
      await expect(
        agent.inspectSubmissionForTest("sub-bulk-pending")
      ).resolves.toMatchObject({ status: "pending" });
    });

    it("a cancel says its messages were not stored while it starts, and were once its reply streams", async () => {
      const agent = await freshAgent();
      // Its `running` report waits, before the turn stores its question.
      await agent.holdSubmissionStatusHookForTest("running");
      onTestFinished(() => agent.releaseSubmissionStatusHookForTest());
      await agent.testSubmitMessages("cancel me early", {
        submissionId: "sub-cancel-starting"
      });
      await statusHookHeld(agent);
      // The cancel is asked while it starts; it answers once the report
      // has run.
      const early = agent.cancelSubmissionForTest("sub-cancel-starting");
      await agent.releaseSubmissionStatusHookForTest();
      await expect(early).resolves.toMatchObject({
        outcome: "cancelled",
        previousStatus: "running",
        messagesApplied: false
      });
      await tasksIdle(agent);

      await running(agent, "sub-cancel-streaming");
      await expect(
        agent.cancelSubmissionForTest("sub-cancel-streaming")
      ).resolves.toMatchObject({
        outcome: "cancelled",
        previousStatus: "running",
        messagesApplied: true
      });
    }, 30_000);

    it("a reused id is not settled with the result of the submission deleted before it", async () => {
      const agent = await freshAgent();
      await running(agent, "sub-reused");
      // Its terminal report waits while it is deleted and the id reused.
      await agent.holdSubmissionStatusHookForTest("aborted");
      onTestFinished(() => agent.releaseSubmissionStatusHookForTest());
      const cancel = agent.cancelSubmissionForTest("sub-reused", "stop");
      await statusHookHeld(agent);
      await expect(agent.deleteSubmissionForTest("sub-reused")).resolves.toBe(
        true
      );
      await agent.releaseChunksForTest();
      // The id is submitted again, and waited on, before the deleted
      // one's report ends. The wait starts once the new submission is
      // stored (its acceptance waits for the held report), so it waits on
      // that one.
      const resubmitted = agent.testSubmitMessages("the second one", {
        submissionId: "sub-reused"
      });
      await vi.waitFor(
        async () =>
          expect(
            await agent.inspectSubmissionForTest("sub-reused")
          ).not.toBeNull(),
        { timeout: 5000, interval: 10 }
      );
      const waiting = agent.waitForSubmissionForTest("sub-reused", {
        timeoutMs: 20_000
      });
      await agent.releaseSubmissionStatusHookForTest();
      await cancel;
      await resubmitted;
      // The deleted one's end is not the reused id's: it runs to its own.
      await expect(waiting).resolves.toMatchObject({ status: "completed" });
    }, 30_000);

    it("a wait on a submission deleted after it completed, before its report ran, resolves with its end", async () => {
      const agent = await freshAgent();
      // Its `completed` report waits while the wait starts and the
      // submission is deleted.
      await agent.holdSubmissionStatusHookForTest("completed");
      onTestFinished(() => agent.releaseSubmissionStatusHookForTest());
      await agent.testSubmitMessages("finish, then go", {
        submissionId: "sub-wait-deleted-live"
      });
      const waiting = agent.waitForSubmissionForTest("sub-wait-deleted-live", {
        timeoutMs: 10_000
      });
      let early = false;
      void waiting.then(() => {
        early = true;
      });
      await statusHookHeld(agent);
      // The wait is still open while the report is held: the delete comes
      // before the status the wait would hear.
      await agent.inspectSubmissionForTest("sub-wait-deleted-live");
      expect(early).toBe(false);
      await expect(
        agent.deleteSubmissionForTest("sub-wait-deleted-live")
      ).resolves.toBe(true);
      await agent.releaseSubmissionStatusHookForTest();
      await expect(waiting).resolves.toMatchObject({ status: "completed" });
    }, 30_000);

    /** A submission that has completed, and when. */
    async function completed(agent: ThinkSubmissionTestStub, id: string) {
      await agent.testSubmitMessages(`finish ${id}`, { submissionId: id });
      await expect(
        agent.waitForSubmissionForTest(id, { timeoutMs: 10_000 })
      ).resolves.toMatchObject({ status: "completed" });
      const done = await agent.inspectSubmissionForTest(id);
      // The next one completes at a later millisecond.
      await vi.waitFor(() =>
        expect(Date.now()).toBeGreaterThan(done?.completedAt ?? 0)
      );
      return done?.completedAt ?? 0;
    }

    it("a status filter applies before the limit and the cutoff, to list and to delete", async () => {
      const agent = await freshAgent();
      await completed(agent, "sub-older-completed");
      const newer = await completed(agent, "sub-newer-completed");
      await running(agent, "sub-filter-running");
      await agent.testSubmitMessages("wait behind it", {
        submissionId: "sub-filter-pending"
      });

      // The newest completed one, though two newer submissions exist.
      const listed = await agent.listSubmissionsForTest({
        status: "completed",
        limit: 1
      });
      expect(listed.map((submission) => submission.submissionId)).toEqual([
        "sub-newer-completed"
      ]);
      await expect(
        agent.deleteSubmissionsForTest({
          status: "completed",
          completedBefore: new Date(newer),
          limit: 10
        })
      ).resolves.toBe(1);
      await expect(
        agent.inspectSubmissionForTest("sub-older-completed")
      ).resolves.toBeNull();
      await expect(
        agent.inspectSubmissionForTest("sub-newer-completed")
      ).resolves.toMatchObject({ status: "completed" });
    });

    it("a limit over several statuses takes the newest of them all", async () => {
      const agent = await freshAgent();
      await completed(agent, "sub-several-older");
      await completed(agent, "sub-several-newer");
      await running(agent, "sub-several-running");
      await agent.testSubmitMessages("wait behind it", {
        submissionId: "sub-several-pending"
      });

      const listed = await agent.listSubmissionsForTest({
        status: ["pending", "completed"],
        limit: 2
      });
      expect(listed.map((submission) => submission.submissionId)).toEqual([
        "sub-several-pending",
        "sub-several-newer"
      ]);
    });

    it("a turn reset ends it skipped, and the one that waits behind it", async () => {
      const agent = await freshAgent();
      await running(agent, "sub-reset-running");
      await agent.testSubmitMessages("wait behind it", {
        submissionId: "sub-reset-queued"
      });

      await agent.resetTurnStateForTest();

      for (const id of ["sub-reset-running", "sub-reset-queued"]) {
        await expect(
          agent.waitForSubmissionForTest(id, { timeoutMs: 10_000 })
        ).resolves.toMatchObject({
          status: "skipped",
          error: "Submission was skipped by turn reset."
        });
      }
      // A filter for skipped finds them, to list and to delete.
      const listed = await agent.listSubmissionsForTest({ status: "skipped" });
      expect(
        listed.map((submission) => submission.submissionId).sort()
      ).toEqual(["sub-reset-queued", "sub-reset-running"]);
      await expect(
        agent.deleteSubmissionsForTest({ status: "skipped" })
      ).resolves.toBe(2);
      await expect(
        agent.listSubmissionsForTest({ status: "skipped" })
      ).resolves.toEqual([]);
    });

    it("a turn reset while it starts ends it skipped, with its messages never stored", async () => {
      const agent = await freshAgent();
      // Its `running` report waits, before the turn stores its question.
      await agent.holdSubmissionStatusHookForTest("running");
      onTestFinished(() => agent.releaseSubmissionStatusHookForTest());
      await agent.testSubmitMessages("reset before I am stored", {
        submissionId: "sub-reset-starting"
      });
      await statusHookHeld(agent);

      const reset = agent.resetTurnStateForTest();
      await agent.releaseSubmissionStatusHookForTest();
      await reset;
      await expect(
        agent.waitForSubmissionForTest("sub-reset-starting", {
          timeoutMs: 10_000
        })
      ).resolves.toMatchObject({ status: "skipped" });
      await tasksIdle(agent);
      expect(textParts(await agent.getStoredMessages())).not.toContain(
        "reset before I am stored"
      );
    });

    it("stays running while a transient model error is tried again, then completes once", async () => {
      const agent = await freshAgent();
      await agent.failNextModelCallTransientlyForTest("upstream reset");
      await agent.testSubmitMessages("fail once, then answer", {
        submissionId: "sub-transient"
      });

      await expect(
        agent.waitForSubmissionForTest("sub-transient", { timeoutMs: 15_000 })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(agent);
      // Its status went to `completed` and nowhere else.
      const reported = (await agent.getSubmissionLog())
        .filter((entry) => entry.submissionId === "sub-transient")
        .map((entry) => entry.status);
      expect(reported).not.toContain("error");
      expect(reported.at(-1)).toBe("completed");
      // The question was asked again, and answered once.
      expect(await agent.transientFailureModelCallsForTest()).toBe(2);
      expect(
        (await agent.getStoredMessages()).map((message) => message.role)
      ).toEqual(["user", "assistant"]);
    });

    it("a cancel says its messages were applied", async () => {
      const agent = await freshAgent();
      await running(agent, "sub-really-applied");

      await expect(
        agent.cancelSubmissionForTest("sub-really-applied")
      ).resolves.toMatchObject({
        outcome: "cancelled",
        previousStatus: "running",
        messagesApplied: true
      });
    });
  });

  // Through a real eviction, as an app sees it.
  describe("a submission whose isolate is evicted while it runs", () => {
    /** Submit, hold the reply after its first chunk, and evict. */
    async function evictedMidReply(submissionId: string) {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("interrupt me", { submissionId });
      await chunkStreamHeld(agent);
      await agent.resetIsolateForTest().catch(() => {});
      return freshAgent(name);
    }

    it("stays aborted when it is cancelled while its recovery waits", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.holdRecoveryOnceForTest();
      await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("cancel my recovery", {
        submissionId: "sub-cancel-recovering"
      });
      await chunkStreamHeld(agent);
      await agent.resetIsolateForTest().catch(() => {});
      const recovering = await freshAgent(name);
      await vi.waitFor(
        async () => expect(await recovering.recoveryHeldForTest()).toBe(true),
        { timeout: 10_000, interval: 20 }
      );

      await recovering.cancelSubmissionForTest(
        "sub-cancel-recovering",
        "stop before retry"
      );
      await recovering.releaseRecoveryForTest();
      await tasksIdle(recovering);
      await expect(
        recovering.inspectSubmissionForTest("sub-cancel-recovering")
      ).resolves.toMatchObject({
        status: "aborted",
        error: "stop before retry"
      });
    }, 30_000);

    it("finishes it once: one question, one reply, and the submission completed", async () => {
      const restarted = await evictedMidReply("sub-evicted");

      const done = await restarted.waitForSubmissionForTest("sub-evicted", {
        timeoutMs: 20_000
      });
      expect(done).toMatchObject({ status: "completed" });
      const stored = await restarted.getStoredMessages();
      expect(stored.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      // The submission names the reply it ended with.
      expect(done?.messageId).toBe(stored[1].id);
      // And it is terminal for good: nothing runs it again.
      await tasksIdle(restarted);
      expect(
        (await restarted.getStoredMessages()).map((message) => message.role)
      ).toEqual(["user", "assistant"]);
    }, 30_000);

    it("runs it again, its question stored once, when the reset comes before its messages are stored", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      // Its `running` report waits: the turn has not stored its messages.
      await agent.holdSubmissionStatusHookForTest("running");
      await agent.testSubmitMessages("run me again", {
        submissionId: "sub-before-placement"
      });
      await statusHookHeld(agent);
      await expect(agent.getStoredMessages()).resolves.toEqual([]);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);

      await expect(
        restarted.waitForSubmissionForTest("sub-before-placement", {
          timeoutMs: 20_000
        })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      const stored = await restarted.getStoredMessages();
      expect(stored.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
    }, 30_000);

    it("is never reported as failed while its reply is being recovered", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("interrupt me", {
        submissionId: "sub-evicted-running"
      });
      await chunkStreamHeld(agent);
      await agent.holdChunksAfterResetForTest(["e ", "f ", "g "], 50, 1);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      onTestFinished(() => restarted.releaseChunksForTest());
      // The recovered reply is streaming, and waits.
      await chunkStreamHeld(restarted);

      await expect(
        restarted.inspectSubmissionForTest("sub-evicted-running")
      ).resolves.toMatchObject({ status: "running" });
      await restarted.releaseChunksForTest();
      await expect(
        restarted.waitForSubmissionForTest("sub-evicted-running", {
          timeoutMs: 20_000
        })
      ).resolves.toMatchObject({ status: "completed" });
      // Its status went to `completed` and nowhere else since the reset.
      const reported = (await restarted.getSubmissionLog())
        .filter((entry) => entry.submissionId === "sub-evicted-running")
        .map((entry) => entry.status);
      expect(reported).not.toContain("error");
      expect(reported).not.toContain("aborted");
      expect(reported.at(-1)).toBe("completed");
    }, 30_000);

    it("is never reported as failed while a reply a reset cut off before any text is recovered", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.setDelayedChunkResponse(["a ", "b ", "c "], 50);
      // The reply's stream opens and waits before its first text.
      await agent.holdChunksAfterForTest(0);
      await agent.testSubmitMessages("interrupt me before I answer", {
        submissionId: "sub-evicted-before-text"
      });
      await chunkStreamHeld(agent);
      await agent.holdChunksAfterResetForTest(["e ", "f ", "g "], 50, 1);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      onTestFinished(() => restarted.releaseChunksForTest());
      // The recovered reply is streaming, and waits.
      await chunkStreamHeld(restarted);

      await expect(
        restarted.inspectSubmissionForTest("sub-evicted-before-text")
      ).resolves.toMatchObject({ status: "running" });
      await restarted.releaseChunksForTest();
      await expect(
        restarted.waitForSubmissionForTest("sub-evicted-before-text", {
          timeoutMs: 20_000
        })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      // Its status went to `completed` and nowhere else since the reset.
      const reported = (await restarted.getSubmissionLog())
        .filter((entry) => entry.submissionId === "sub-evicted-before-text")
        .map((entry) => entry.status);
      expect(reported).not.toContain("error");
      expect(reported).not.toContain("aborted");
      expect(reported.at(-1)).toBe("completed");
      // One question, one reply: the recovered one.
      const stored = await restarted.getStoredMessages();
      expect(stored.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
    }, 30_000);

    it("keeps a tool's result and does not run the tool again", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      // The isolate resets as the model is asked again with the result.
      await agent.useRecoveryToolModelForTest({ resetAfterTool: true });
      await agent.testSubmitMessages("run the tool", {
        submissionId: "sub-evicted-tool"
      });

      // Whichever isolate answers: the reset may still be under way.
      const done = await vi.waitFor(
        async () => {
          const submission = await (
            await freshAgent(name)
          ).inspectSubmissionForTest("sub-evicted-tool");
          expect(submission).toMatchObject({ status: "completed" });
          return submission;
        },
        { timeout: 20_000, interval: 50 }
      );
      const restarted = await freshAgent(name);
      expect(await restarted.getRecoveryToolExecutionsForTest()).toBe(1);
      const stored = await restarted.getStoredMessages();
      expect(stored.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
      // One reply: the tool's call with its result, then the text that
      // followed the reset.
      const parts = stored[1].parts as Array<{
        type: string;
        state?: string;
        text?: string;
      }>;
      expect(
        parts.filter((part) => part.type.startsWith("tool-"))
      ).toMatchObject([{ state: "output-available", output: "echo: hello" }]);
      expect(
        parts.some(
          (part) => part.type === "text" && part.text === "Done with tools"
        )
      ).toBe(true);
      expect(done?.messageId).toBe(stored[1].id);
    }, 30_000);

    // Successor of think-session's "leaves the recovered submission
    // `running` on a deferral so the re-run picks it up": the platform cuts
    // the recovery attempt (a reset while onChatRecovery runs).
    it("stays running when a reset also cuts its recovery, then completes once", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.holdRecoveryOnceForTest();
      await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("interrupt me twice", {
        submissionId: "sub-cut-twice"
      });
      await chunkStreamHeld(agent);
      await agent.resetIsolateForTest().catch(() => {});
      const recovering = await freshAgent(name);
      await vi.waitFor(
        async () => expect(await recovering.recoveryHeldForTest()).toBe(true),
        { timeout: 10_000, interval: 20 }
      );
      await expect(
        recovering.inspectSubmissionForTest("sub-cut-twice")
      ).resolves.toMatchObject({ status: "running" });
      await recovering.resetIsolateForTest().catch(() => {});

      const restarted = await freshAgent(name);
      await expect(
        restarted.waitForSubmissionForTest("sub-cut-twice", {
          timeoutMs: 15_000
        })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      // Completed once: one question, one reply.
      const stored = (await restarted.getStoredMessages()) as Array<{
        role: string;
      }>;
      expect(stored.map((message) => message.role)).toEqual([
        "user",
        "assistant"
      ]);
    }, 40_000);

    // #3989: the stale window runs from the turn's last activity. A turn
    // that was still working when it was cut is continued, however long
    // ago it started.
    it("is continued when its turn started longer ago than the stale window but stored a chunk just before the reset", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      // The reply takes longer than the window to reach its held chunk:
      // seven chunks, 200 ms apart, against a 1 s window.
      await agent.keepSubmissionRecoveryStaleMsForTest(1_000);
      onTestFinished(async () =>
        (await freshAgent(name)).keepSubmissionRecoveryStaleMsForTest(
          15 * 60 * 1000
        )
      );
      await agent.setDelayedChunkResponse(
        ["c1 ", "c2 ", "c3 ", "c4 ", "c5 ", "c6 ", "c7 ", "c8 "],
        200
      );
      await agent.holdChunksAfterForTest(7);
      const started = Date.now();
      await agent.testSubmitMessages("busy until the cut", {
        submissionId: "sub-busy-at-cut"
      });
      await chunkStreamHeld(agent);
      // The turn is older than the window; its last chunk is not.
      expect(Date.now() - started).toBeGreaterThan(1_000);

      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      await expect(
        restarted.waitForSubmissionForTest("sub-busy-at-cut", {
          timeoutMs: 15_000
        })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      // Its app was never told it failed.
      const reported = (await restarted.getSubmissionLog()) as Array<{
        submissionId: string;
        status: string;
      }>;
      expect(
        reported
          .filter((entry) => entry.submissionId === "sub-busy-at-cut")
          .map((entry) => entry.status)
      ).not.toContain("error");
    }, 40_000);

    it("ends in error, without asking the model again, when its turn stored nothing for longer than the stale window", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      // The window is shorter than a restart takes: by the time the turn
      // is looked at again, the chunk it stored is older than that.
      await agent.keepSubmissionRecoveryStaleMsForTest(1);
      onTestFinished(async () =>
        (await freshAgent(name)).keepSubmissionRecoveryStaleMsForTest(
          15 * 60 * 1000
        )
      );
      await agent.setDelayedChunkResponse(["alpha ", "beta ", "gamma "], 200);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("too old to recover", {
        submissionId: "sub-evicted-stale"
      });
      await chunkStreamHeld(agent);

      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      await tasksIdle(restarted);

      await expect(
        restarted.inspectSubmissionForTest("sub-evicted-stale")
      ).resolves.toMatchObject({
        status: "error",
        error: "Submission was interrupted after messages were applied."
      });
      // The reply was not produced again: only what was streamed before
      // the reset is stored, if anything.
      const replies = (await restarted.getStoredMessages())
        .filter((message) => message.role === "assistant")
        .map((message) => JSON.stringify(message));
      expect(replies.length).toBeLessThanOrEqual(1);
      for (const reply of replies) {
        expect(reply).toContain("alpha");
        expect(reply).not.toContain("beta");
      }
    }, 30_000);

    it("retries a stalled reply in the same isolate, however long ago its turn started", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      // The stale window judges a turn a reset cut off, not a stalled one.
      await agent.keepSubmissionRecoveryStaleMsForTest(20);
      onTestFinished(async () =>
        (await freshAgent(name)).keepSubmissionRecoveryStaleMsForTest(
          15 * 60 * 1000
        )
      );
      await agent.setStallTimeoutForTest(300);
      onTestFinished(async () =>
        (await freshAgent(name)).setStallTimeoutForTest(0)
      );
      await agent.setDelayedChunkResponse(["alpha ", "beta "], 0);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("stalls once", {
        submissionId: "sub-stalled-old"
      });
      // The reply goes quiet after its first chunk and never continues.
      await chunkStreamHeld(agent);
      await agent.abandonChunkHoldForTest();

      await vi.waitFor(
        async () =>
          expect(
            (await agent.inspectSubmissionForTest("sub-stalled-old"))?.status
          ).toBe("completed"),
        { timeout: 20_000, interval: 50 }
      );
    }, 30_000);

    // Successor of think-session's "marks the root submission errored when a
    // chained continuation is abandoned": the second reset cuts the
    // recovery's own continuation, whose request is not the submission's.
    it("ends failed, not running, when a reset cuts its recovered reply and the next recovery declines", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("interrupt me twice", {
        submissionId: "sub-chain-declined"
      });
      await chunkStreamHeld(agent);
      // The recovered reply streams, and waits after its first chunk.
      await agent.holdChunksAfterResetForTest(["e ", "f ", "g "], 50, 1);
      await agent.resetIsolateForTest().catch(() => {});
      const recovering = await freshAgent(name);
      await chunkStreamHeld(recovering);
      await recovering.answerRecoveryForTest({ continue: false });
      await recovering.resetIsolateForTest().catch(() => {});

      const restarted = await freshAgent(name);
      await expect(
        restarted.waitForSubmissionForTest("sub-chain-declined", {
          timeoutMs: 15_000
        })
      ).resolves.toMatchObject({ status: "error" });
      await tasksIdle(restarted);
      await expect(
        restarted.inspectSubmissionForTest("sub-chain-declined")
      ).resolves.toMatchObject({ status: "error" });
    }, 40_000);

    // A request sent while a recovery runs waits behind it on the chat lane:
    // the recovery is never overtaken by a newer question (the evidence for
    // the ruled-out "a genuinely superseding user turn…" row).
    it("answers a question sent during its recovery after the recovered reply, in order", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.holdRecoveryOnceForTest();
      await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("interrupt me", {
        submissionId: "sub-recovering"
      });
      await chunkStreamHeld(agent);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      await vi.waitFor(
        async () => expect(await restarted.recoveryHeldForTest()).toBe(true),
        { timeout: 10_000, interval: 20 }
      );
      await restarted.testSubmitMessages("a newer question", {
        submissionId: "sub-newer"
      });
      // While the recovery holds the lane, the newer question has not run.
      expect(
        (await restarted.inspectSubmissionForTest("sub-newer"))?.status
      ).not.toBe("completed");
      await restarted.releaseRecoveryForTest();

      await expect(
        restarted.waitForSubmissionForTest("sub-recovering", {
          timeoutMs: 15_000
        })
      ).resolves.toMatchObject({ status: "completed" });
      await expect(
        restarted.waitForSubmissionForTest("sub-newer", { timeoutMs: 15_000 })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      // The recovered reply comes before the newer question.
      const stored = (await restarted.getStoredMessages()) as Array<{
        role: string;
        parts: Array<{ type: string; text?: string }>;
      }>;
      const text = (message: (typeof stored)[number]) =>
        message.parts.map((part) => part.text ?? "").join("");
      expect(stored.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant"
      ]);
      expect(text(stored[0])).toBe("interrupt me");
      expect(text(stored[2])).toBe("a newer question");
    }, 40_000);

    it("ends in error with the model's own error text when its recovered reply fails", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.setDelayedChunkResponse(["alpha ", "beta "], 200);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("fails once recovered", {
        submissionId: "sub-recovered-fails"
      });
      await chunkStreamHeld(agent);
      // The next model call, the recovered one, fails in its stream.
      await agent.failInBandAfterResetForTest("recovered in-band failure");

      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      await tasksIdle(restarted);

      await expect(
        restarted.inspectSubmissionForTest("sub-recovered-fails")
      ).resolves.toMatchObject({
        status: "error",
        error: "recovered in-band failure"
      });
    }, 30_000);

    it("ends in error with the model's own error text when a reply a reset cut off before any text fails recovered", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.setDelayedChunkResponse(["alpha ", "beta "], 200);
      // The reply's stream opens and waits before its first text.
      await agent.holdChunksAfterForTest(0);
      await agent.testSubmitMessages("fails once recovered before any text", {
        submissionId: "sub-recovered-before-text-fails"
      });
      await chunkStreamHeld(agent);
      // The next model call, the recovered one, fails in its stream.
      await agent.failInBandAfterResetForTest("recovered in-band failure");

      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      await tasksIdle(restarted);

      await expect(
        restarted.inspectSubmissionForTest("sub-recovered-before-text-fails")
      ).resolves.toMatchObject({
        status: "error",
        error: "recovered in-band failure"
      });
    }, 30_000);

    it("stays aborted when it is cancelled while its reply is being recovered", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("interrupt me", {
        submissionId: "sub-evicted-cancel"
      });
      await chunkStreamHeld(agent);
      // The recovered reply waits after its first chunk too.
      await agent.holdChunksAfterResetForTest(["e ", "f ", "g "], 50, 1);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);
      onTestFinished(() => restarted.releaseChunksForTest());
      await chunkStreamHeld(restarted);

      await expect(
        restarted.cancelSubmissionForTest("sub-evicted-cancel", "stop")
      ).resolves.toMatchObject({ outcome: "cancelled" });
      // The recovered reply ends after the cancel: it must not write a
      // completion over it.
      await restarted.releaseChunksForTest();
      await tasksIdle(restarted);
      await expect(
        restarted.inspectSubmissionForTest("sub-evicted-cancel")
      ).resolves.toMatchObject({ status: "aborted", error: "stop" });
    }, 30_000);
  });

  it("accepts a submission quickly and completes it through the normal turn path", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["slow ", "response"], 50);

    const accepted = await agent.testSubmitMessages("queued work", {
      submissionId: "sub-basic",
      idempotencyKey: "job-basic",
      metadata: { source: "test" }
    });

    expect(accepted).toMatchObject({
      accepted: true,
      submissionId: "sub-basic",
      requestId: "sub-basic",
      status: "pending",
      metadata: { source: "test" }
    });

    const completed = await waitForSubmission(
      agent,
      "sub-basic",
      (submission) => submission.status === "completed"
    );

    expect(completed.requestId).toBe("sub-basic");
    expect(completed.startedAt).toBeDefined();
    expect(completed.completedAt).toBeDefined();
    const stored = await agent.getStoredMessages();
    expect(stored).toHaveLength(2);
    expect(stored[1].role).toBe("assistant");
    expect(completed.messageId).toBe(stored[1].id);

    const responses = await agent.getResponseLog();
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      requestId: "sub-basic",
      status: "completed"
    });

    const lifecycle = (await agent.getSubmissionLog()).map(
      (submission) => submission.status
    );
    expect(lifecycle).toContain("pending");
    expect(lifecycle).toContain("running");
    expect(lifecycle).toContain("completed");
  });

  it("reads a submission as completed once its turn has ended, while the app's onChatResponse still runs", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["ok"], 1);
    await agent.holdNextResponseHookForTest();
    onTestFinished(() => agent.releaseResponseHookForTest());

    await agent.testSubmitMessages("hello", { submissionId: "sub-in-hook" });
    await vi.waitFor(
      async () => expect(await agent.isResponseHookHeldForTest()).toBe(true),
      { timeout: 10_000, interval: 10 }
    );

    // The hook has the reply and has not returned: the outcome is recorded.
    expect(await agent.inspectSubmissionForTest("sub-in-hook")).toMatchObject({
      status: "completed",
      completedAt: expect.any(Number)
    });

    await agent.releaseResponseHookForTest();
    await tasksIdle(agent);
    expect(await agent.inspectSubmissionForTest("sub-in-hook")).toMatchObject({
      status: "completed"
    });
  });

  it("stores a submitted message over 1.8 MB whole", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["ok"], 1);
    const text = "y".repeat(2_000_000);

    await agent.testSubmitMessages(text, { submissionId: "sub-large" });
    await waitForSubmission(
      agent,
      "sub-large",
      (submission) => submission.status === "completed"
    );

    const stored = await agent.getStoredMessages();
    const part = stored[0]?.parts?.[0] as { text?: string } | undefined;
    expect(part?.text).toBe(text);
    expect(stored[0]?.metadata).toBeUndefined();
  });

  it("detached notify submits a follow-up turn that drains to a model response", async () => {
    const agent = await freshAgent();
    await agent.setProgrammaticResponseForTest("Background follow-up");

    await agent.notifyDetachedFinishForTest({
      runId: "notify-run",
      notifySource: "agents-as-tools-background"
    });

    const completed = await waitForSubmissionByKey(
      agent,
      "detached-finish:notify-run:completed",
      (submission) => submission.status === "completed"
    );

    expect(completed).toMatchObject({
      idempotencyKey: "detached-finish:notify-run:completed",
      metadata: {
        source: "agents-as-tools-background",
        runId: "notify-run",
        agentType: "Researcher",
        status: "completed"
      }
    });
    expect(textParts(await agent.getStoredMessages())).toEqual([
      'Background task "Researcher" (run notify-run) finished:\n\n' +
        "detached summary",
      "Background follow-up"
    ]);
  });

  it("a subclass's formatDetachedCompletion words the message a finished detached run puts into the chat", async () => {
    const agent = await freshAgent();
    await agent.setProgrammaticResponseForTest("Background follow-up");
    await agent.wordDetachedMessagesForTest();

    await agent.notifyDetachedFinishForTest({ runId: "worded-run" });
    await waitForSubmissionByKey(
      agent,
      "detached-finish:worded-run:completed",
      (submission) => submission.status === "completed"
    );

    expect(textParts(await agent.getStoredMessages())).toEqual([
      "APP: Researcher worded-run ended completed",
      "Background follow-up"
    ]);
  });

  it("a subclass's formatDetachedMilestone words the line a narrated milestone puts into the chat", async () => {
    const agent = await freshAgent();
    await agent.wordDetachedMessagesForTest();

    await agent.notifyDetachedMilestoneForTest({
      runId: "worded-ms",
      name: "sources-gathered",
      mode: "narrate"
    });

    expect(textParts(await agent.getStoredMessages())).toEqual([
      "APP: worded-ms reached sources-gathered"
    ]);
  });

  it("detached milestone notify submits once and is idempotent across re-delivery", async () => {
    const agent = await freshAgent();
    await agent.setProgrammaticResponseForTest("Reacting to the milestone");

    // Called twice (warm tail + backbone reconcile re-delivery); the
    // idempotency key must collapse them to a single synthetic turn.
    await agent.notifyDetachedMilestoneForTest({
      runId: "ms-run",
      name: "sources-gathered",
      notifySource: "agents-as-tools-background",
      times: 2
    });

    const completed = await waitForSubmissionByKey(
      agent,
      "detached-ms:ms-run:sources-gathered",
      (submission) => submission.status === "completed"
    );

    expect(completed).toMatchObject({
      idempotencyKey: "detached-ms:ms-run:sources-gathered",
      metadata: {
        source: "agents-as-tools-background",
        runId: "ms-run",
        milestone: "sources-gathered"
      }
    });

    // Exactly one milestone message injected despite two delivery attempts.
    const milestoneMessages = textParts(await agent.getStoredMessages()).filter(
      (text) => text.includes('reached milestone "sources-gathered"')
    );
    expect(milestoneMessages).toHaveLength(1);
  });

  it("detached milestone narrate injects a synthetic assistant line with no model turn", async () => {
    const agent = await freshAgent();
    // If narrate were to trigger inference, this would surface as a second
    // assistant message — it must NOT.
    await agent.setProgrammaticResponseForTest("SHOULD NOT APPEAR");

    await agent.notifyDetachedMilestoneForTest({
      runId: "ms-narrate",
      name: "sources-gathered",
      notifySource: "agents-as-tools-background",
      mode: "narrate",
      times: 2
    });

    const stored = await agent.getStoredMessages();
    const texts = textParts(stored);
    const milestoneLines = texts.filter((text) =>
      text.includes('reached milestone "sources-gathered"')
    );
    // Idempotent (deterministic id) → exactly one line despite two deliveries.
    expect(milestoneLines).toHaveLength(1);
    // No inference ran, so the programmatic model response never appears.
    expect(texts).not.toContain("SHOULD NOT APPEAR");
    // It is the assistant speaking, not a synthetic "user" turn.
    const milestoneMessage = stored.find((message) =>
      (message.parts ?? []).some(
        (part) =>
          (part as { type?: string }).type === "text" &&
          ((part as { text?: string }).text ?? "").includes(
            'reached milestone "sources-gathered"'
          )
      )
    );
    expect(milestoneMessage?.role).toBe("assistant");
  });

  it("detached notify created during an active turn drains after that turn", async () => {
    const agent = await freshAgent();
    await agent.setProgrammaticResponseForTest("Model response");

    await expect(
      agent.runNestedAdmissionScenario("detachedNotify")
    ).resolves.toEqual({
      attempted: true,
      succeeded: true,
      error: null
    });

    const completed = await waitForSubmissionByKey(
      agent,
      "detached-finish:nested-detached-notify:completed",
      (submission) => submission.status === "completed"
    );

    expect(completed.error).toBeUndefined();
    expect(completed.metadata).toMatchObject({
      source: "nested-detached-source",
      runId: "nested-detached-notify",
      agentType: "Researcher",
      status: "completed"
    });
    expect(textParts(await agent.getStoredMessages())).toContain(
      'Background task "Researcher" (run nested-detached-notify) finished:\n\n' +
        "detached summary"
    );
  });

  it("deduplicates retries by idempotency key without appending duplicate messages", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["a", "b", "c"], 40);

    const first = await agent.testSubmitMessages("same job", {
      idempotencyKey: "external-job-1"
    });
    const retry = await agent.testSubmitMessages("same job", {
      idempotencyKey: "external-job-1"
    });

    expect(first.accepted).toBe(true);
    expect(retry.accepted).toBe(false);
    expect(retry.submissionId).toBe(first.submissionId);
    expect(retry.requestId).toBe(first.requestId);

    await waitForSubmission(agent, first.submissionId, (submission) =>
      terminalStatuses.has(submission.status)
    );

    const messages = await agent.getStoredMessages();
    expect(messages.filter((message) => message.role === "user")).toHaveLength(
      1
    );
  });

  it("deduplicates concurrent first submissions with the same idempotency key", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["slow"], 40);

    const results = await Promise.all([
      agent.testSubmitMessages("concurrent one", {
        idempotencyKey: "external-job-concurrent"
      }),
      agent.testSubmitMessages("concurrent two", {
        idempotencyKey: "external-job-concurrent"
      })
    ]);

    expect(results.map((result) => result.accepted).sort()).toEqual([
      false,
      true
    ]);
    expect(results[0].submissionId).toBe(results[1].submissionId);

    await waitForSubmission(agent, results[0].submissionId, (submission) =>
      terminalStatuses.has(submission.status)
    );
    const messages = await agent.getStoredMessages();
    expect(messages.filter((message) => message.role === "user")).toHaveLength(
      1
    );
  });

  it("awaits submission status hooks before returning acceptance", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["slow"], 50);
    await agent.setSubmissionStatusDelayForTest(25);

    const accepted = await agent.testSubmitMessages("hook wait", {
      submissionId: "sub-hook-wait"
    });

    expect(accepted.accepted).toBe(true);
    expect(
      (await agent.getSubmissionLog()).map((entry) => entry.status)
    ).toContain("pending");
  });

  it("deduplicates by submission id", async () => {
    const agent = await freshAgent();

    const first = await agent.testSubmitMessages("stable id", {
      submissionId: "sub-idempotent",
      idempotencyKey: "key-a"
    });
    const retry = await agent.testSubmitMessages("different payload ignored", {
      submissionId: "sub-idempotent",
      idempotencyKey: "key-a"
    });

    expect(retry.accepted).toBe(false);
    expect(retry.submissionId).toBe(first.submissionId);
  });

  it("rejects empty submissions before persistence", async () => {
    const agent = await freshAgent();

    await expect(agent.testSubmitMessagesEmptyError()).resolves.toBe(
      "submitMessages requires at least one message"
    );
    await expect(agent.listSubmissionsForTest()).resolves.toEqual([]);
  });

  it("rejects conflicting submission id and idempotency key pairs", async () => {
    const agent = await freshAgent();
    await agent.testSubmitMessages("original", {
      submissionId: "sub-conflict-original",
      idempotencyKey: "conflict-key"
    });

    await expect(
      agent.testSubmitMessagesError("conflict", {
        submissionId: "sub-conflict-other",
        idempotencyKey: "conflict-key"
      })
    ).resolves.toBe(
      "submissionId and idempotencyKey refer to different submissions"
    );
  });

  it("does not take a tab's workflow-shaped request body as a later submission's workflow", async () => {
    const room = crypto.randomUUID();
    const agent = await freshAgent(room);
    await agent.setProgrammaticResponseForTest("plain text response");

    // A tab's chat request carries workflow-shaped fields in its body.
    const res = await exports.default.fetch(
      `http://example.com/agents/think-programmatic-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const done = new Promise<void>((resolve) => {
      ws.addEventListener("message", (event: MessageEvent) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          id?: string;
          done?: boolean;
        };
        if (
          frame.type === "cf_agent_use_chat_response" &&
          frame.id === "req-body" &&
          frame.done
        ) {
          resolve();
        }
      });
    });
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-body",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "user-body",
                role: "user",
                parts: [{ type: "text", text: "hello" }]
              }
            ],
            workflow: {
              name: "TEST_WORKFLOW",
              id: "client-controlled",
              stepName: "not-a-workflow-step",
              eventType: "think-prompt-client-body"
            },
            workflowPrompt: {
              output: {
                schema: {
                  type: "object",
                  properties: { title: { type: "string" } },
                  required: ["title"],
                  additionalProperties: false
                }
              },
              fingerprint: "client-body"
            }
          })
        }
      })
    );
    await done;
    ws.close();

    // A submission after it runs as a plain prompt: no workflow event.
    const accepted = await agent.testSubmitMessages("normal body", {
      submissionId: "sub-tab-body-workflow-shape"
    });
    const completed = await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => terminalStatuses.has(submission.status)
    );

    expect(completed.status).toBe("completed");
    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([]);
  });

  it("does not treat public workflow-shaped metadata as workflow configuration", async () => {
    const agent = await freshAgent();
    await agent.setProgrammaticResponseForTest("plain text response");

    const accepted = await agent.testSubmitMessages("normal metadata", {
      submissionId: "sub-public-metadata-workflow-shape",
      metadata: {
        workflow: {
          name: "TEST_WORKFLOW",
          id: "metadata-controlled",
          stepName: "not-a-workflow-step",
          eventType: "think-prompt-metadata"
        },
        workflowPrompt: {
          output: {
            schema: {
              type: "object",
              properties: {
                title: { type: "string" }
              },
              required: ["title"],
              additionalProperties: false
            }
          },
          fingerprint: "metadata"
        }
      }
    });
    const completed = await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => terminalStatuses.has(submission.status)
    );

    expect(completed.status).toBe("completed");
    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([]);
  });

  it("links the partial persisted after cancellation to the aborted submission", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(
      Array.from({ length: 40 }, (_, i) => `w${i} `),
      50
    );

    // The stream sends two chunks and waits, so there is a partial to keep.
    await agent.holdChunksAfterForTest(2);
    onTestFinished(() => agent.releaseChunksForTest());

    const accepted = await agent.testSubmitMessages("cancel me", {
      submissionId: "sub-cancel-partial"
    });
    await vi.waitFor(
      async () => expect(await agent.isChunkStreamHeldForTest()).toBe(true),
      { timeout: 5000, interval: 10 }
    );
    await agent.cancelSubmissionForTest(accepted.submissionId, "stop");
    // The mock model ignores the abort; let it run on so the turn sees it.
    await agent.releaseChunksForTest();
    await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "aborted"
    );

    let assistant: { id: string; role: string } | undefined;
    await vi.waitFor(
      async () => {
        assistant = (await agent.getStoredMessages()).find(
          (message) => message.role === "assistant"
        );
        expect(assistant).toBeDefined();
      },
      { timeout: 5000, interval: 10 }
    );
    await expect(
      agent.inspectSubmissionForTest(accepted.submissionId)
    ).resolves.toMatchObject({ status: "aborted", messageId: assistant?.id });
  });

  it("does not link a cancelled turn's partial to a reused submission id", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(
      Array.from({ length: 40 }, (_, i) => `w${i} `),
      50
    );

    // The first stream sends two chunks and waits, so its turn has a partial.
    await agent.holdChunksAfterForTest(2);
    onTestFinished(() => agent.releaseChunksForTest());

    const first = await agent.testSubmitMessages("cancel me", {
      submissionId: "sub-reused"
    });
    await vi.waitFor(
      async () => expect(await agent.isChunkStreamHeldForTest()).toBe(true),
      { timeout: 5000, interval: 10 }
    );
    // Deleted, reused and the reuse cancelled while the first turn's stream
    // is still held, so its partial lands after the reuse exists.
    await agent.cancelSubmissionForTest(first.submissionId, "stop");
    await agent.deleteSubmissionForTest(first.submissionId);
    const second = await agent.testSubmitMessages("again", {
      submissionId: "sub-reused"
    });
    await agent.cancelSubmissionForTest(second.submissionId, "stop");
    // The mock model ignores the abort; let it run on so the turn sees it.
    await agent.releaseChunksForTest();
    await waitForSubmission(
      agent,
      second.submissionId,
      (submission) => submission.status === "aborted"
    );
    // The first turn's partial is stored: the write that must not link to
    // the reused id has happened.
    await vi.waitFor(
      async () =>
        expect(
          (await agent.getStoredMessages()).some(
            (message) => message.role === "assistant"
          )
        ).toBe(true),
      { timeout: 5000, interval: 10 }
    );

    const submission = await agent.inspectSubmissionForTest("sub-reused");
    expect(submission?.status).toBe("aborted");
    expect(submission?.messageId).toBeUndefined();
  });

  it("aborts a running submission without letting late completion overwrite it", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
    // The stream waits after one chunk, so the cancel lands mid-turn.
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());

    const accepted = await agent.testSubmitMessages("cancel me", {
      submissionId: "sub-cancel"
    });
    await chunkStreamHeld(agent);
    await agent.cancelSubmissionForTest(accepted.submissionId, "stop");

    const aborted = await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "aborted"
    );

    expect(aborted.error).toBe("stop");
    // The stream finishes after the abort; once the turn has ended, a late
    // completion would have been written.
    await agent.releaseChunksForTest();
    await agent.waitForIdleForTest();
    await expect(
      agent.inspectSubmissionForTest(accepted.submissionId)
    ).resolves.toMatchObject({ status: "aborted" });
  });

  // Through public steps: the submission waits behind a
  // turn parked in `beforeTurn` and is cancelled there. While it waits it
  // is `pending`, as docs/think/programmatic-submissions.md documents
  // ('Accepted and waiting for its turn'). The class reads `running` there,
  // which contradicts those docs and goes with the flip (H11-DIFF V20,
  // lead 20:50), so the status itself is checked on the harness-backed
  // Think only.
  describe("a submission cancelled while it waits behind a turn", () => {
    it("is not appended, ends aborted with the reason, and gets no response", async () => {
      const agent = await freshAgent();

      const result = await agent.cancelSubmissionWaitingBehindTurnForTest({
        submissionId: "sub-waiting-cancel"
      });

      expect(result.submission).toMatchObject({
        status: "aborted",
        error: "cancelled before queue slot"
      });
      expect(textParts(result.messages)).toContain("active turn");
      expect(textParts(result.messages)).not.toContain("queued then cancelled");
      expect(
        result.messages.filter((message) => message.role === "user")
      ).toHaveLength(1);
      expect(
        result.responses.map((response) => response.requestId)
      ).not.toContain("sub-waiting-cancel");
    }, 30_000);

    it("reads pending while it waits, as documented, and reports pending then aborted", async () => {
      const agent = await freshAgent();

      const result = await agent.cancelSubmissionWaitingBehindTurnForTest({
        submissionId: "sub-waiting-documented"
      });

      expect(result.waitingAs).toBe("pending");
      expect(
        result.submissionLog
          .filter(
            (submission) => submission.submissionId === "sub-waiting-documented"
          )
          .map((submission) => submission.status)
      ).toEqual(["pending", "aborted"]);
    }, 30_000);

    it("appends none of a multi-message submission", async () => {
      const agent = await freshAgent();

      const result = await agent.cancelSubmissionWaitingBehindTurnForTest({
        submissionId: "sub-waiting-multi-cancel",
        messageTexts: [
          "queued cancelled first",
          "queued cancelled second",
          "queued cancelled third"
        ]
      });

      const persistedTexts = textParts(result.messages);
      expect(result.submission).toMatchObject({
        status: "aborted",
        error: "cancelled before queue slot"
      });
      expect(persistedTexts).toContain("active turn");
      expect(persistedTexts).not.toContain("queued cancelled first");
      expect(persistedTexts).not.toContain("queued cancelled second");
      expect(persistedTexts).not.toContain("queued cancelled third");
      expect(
        result.messages.filter((message) => message.role === "user")
      ).toHaveLength(1);
    }, 30_000);

    it("tells its workflow it was aborted, and appends nothing", async () => {
      const agent = await freshAgent();

      const result = await agent.cancelSubmissionWaitingBehindTurnForTest({
        submissionId: "sub-waiting-workflow-cancel",
        metadata: {
          [workflowPromptMetadataKey]: {
            workflow: {
              name: "TEST_WORKFLOW",
              id: "workflow-waiting-cancel",
              stepName: "draft-report",
              eventType: "think-prompt-waiting-cancel"
            },
            output: { schema: { type: "object" } },
            fingerprint: "waiting-cancel"
          }
        }
      });

      expect(result.submission).toMatchObject({
        status: "aborted",
        error: "cancelled before queue slot"
      });
      expect(textParts(result.messages)).not.toContain("queued then cancelled");
      expect(
        result.workflowEvents.filter(
          (entry) => entry.workflowId === "workflow-waiting-cancel"
        )
      ).toEqual([
        {
          workflowName: "TEST_WORKFLOW",
          workflowId: "workflow-waiting-cancel",
          event: {
            type: "think-prompt-waiting-cancel",
            payload: {
              submissionId: "sub-waiting-workflow-cancel",
              status: "aborted",
              error: "cancelled before queue slot"
            }
          }
        }
      ]);
    }, 30_000);

    it("does not give a later continuation its channel", async () => {
      const agent = await freshAgent();

      await agent.cancelSubmissionWaitingBehindTurnForTest({
        submissionId: "sub-waiting-channel",
        channel: "voice"
      });
      await agent.testRunTurnWait({ continuation: true });

      const captured = await agent.getCapturedOptions();
      expect(captured.at(-1)).toMatchObject({ continuation: true });
      expect(captured.at(-1)?.channel).toBeUndefined();
    }, 30_000);
  });

  it("queues a submission's workflow event on a later report when its first accept failed", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-workflow-refused",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-refused",
            stepName: "draft-report",
            eventType: "think-prompt-refused"
          }
        }
      }
    });
    // The event's delivery is refused when the submission ends.
    await agent.refuseNextTaskRunForTest();
    await agent.cancelSubmissionForTest("sub-workflow-refused", "stop");
    await agent.drainWorkflowNotificationsForTest();
    const events = async () =>
      (await agent.getWorkflowEventsForTest()).filter(
        (entry) => entry.workflowId === "workflow-refused"
      );
    expect(await events()).toHaveLength(0);
    // The report runs again: the event was never accepted, so it is sent.
    await agent.repeatSubmissionReportForTest("sub-workflow-refused");
    await agent.drainWorkflowNotificationsForTest();
    expect(await events()).toHaveLength(1);
  });

  it("queues a submission's workflow event once, even when its terminal report repeats", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-workflow-once",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-once",
            stepName: "draft-report",
            eventType: "think-prompt-once"
          }
        }
      }
    });
    await agent.cancelSubmissionForTest("sub-workflow-once", "stop");
    await agent.drainWorkflowNotificationsForTest();
    // The report runs again, as after a reset during onSubmissionStatus.
    await agent.repeatSubmissionReportForTest("sub-workflow-once");
    await agent.drainWorkflowNotificationsForTest();
    const events = (await agent.getWorkflowEventsForTest()).filter(
      (entry) => entry.workflowId === "workflow-once"
    );
    expect(events).toHaveLength(1);
    expect(
      (await agent.getSubmissionLog()).filter(
        (entry) =>
          entry.submissionId === "sub-workflow-once" &&
          entry.status === "aborted"
      )
    ).toHaveLength(2);
  });

  it("waitForSubmission resolves when a running submission completes", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["slow ", "response"], 50);
    const accepted = await agent.testSubmitMessages("wait for me", {
      submissionId: "sub-wait"
    });
    expect(accepted.status).not.toBe("completed");

    const settled = await agent.waitForSubmissionForTest(accepted.submissionId);

    expect(settled).toMatchObject({ status: "completed" });
    expect(settled?.messageId).toBeTruthy();
    await expect(
      agent.waitForSubmissionForTest(accepted.submissionId)
    ).resolves.toEqual(settled);
    await expect(
      agent.waitForSubmissionForTest("sub-missing")
    ).resolves.toBeNull();
  });

  it("waitForSubmission resolves on cancellation and on reset", async () => {
    // Two agents: on one, the cancel would make the second submission the
    // head of its lane and wake it, so it could start before the reset.
    const agent = await freshAgent();
    const resetAgent = await freshAgent();
    await agent.insertSubmissionForTest({ submissionId: "sub-wait-cancel" });
    await resetAgent.insertSubmissionForTest({
      submissionId: "sub-wait-reset"
    });

    const cancelled = agent.waitForSubmissionForTest("sub-wait-cancel");
    const reset = resetAgent.waitForSubmissionForTest("sub-wait-reset");
    await agent.cancelSubmissionForTest("sub-wait-cancel", "stop");
    await expect(cancelled).resolves.toMatchObject({
      status: "aborted",
      error: "stop"
    });
    await resetAgent.resetTurnStateForTest();
    await expect(reset).resolves.toMatchObject({ status: "skipped" });
  });

  it("waitForSubmission returns the current state when it times out", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({ submissionId: "sub-wait-timeout" });

    await expect(
      agent.waitForSubmissionForTest("sub-wait-timeout", { timeoutMs: 50 })
    ).resolves.toMatchObject({ status: "pending" });
  });

  it("waitForSubmission waits for onSubmissionStatus after the terminal write", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({ submissionId: "sub-wait-hook" });
    await agent.holdSubmissionStatusHookForTest();
    onTestFinished(() => agent.releaseSubmissionStatusHookForTest());

    // The terminal row is written and its hook is running.
    const cancel = agent.cancelSubmissionForTest("sub-wait-hook", "stop");
    await statusHookHeld(agent);
    let waitSettled = false;
    const waiting = agent.waitForSubmissionForTest("sub-wait-hook");
    waiting.then(
      () => {
        waitSettled = true;
      },
      () => {
        // A rejected wait fails the test where it is awaited below.
      }
    );
    // After a round trip to the agent, the wait still waits for the hook.
    await agent.isSubmissionStatusHookHeldForTest();
    expect(waitSettled).toBe(false);
    await agent.releaseSubmissionStatusHookForTest();
    await expect(waiting).resolves.toMatchObject({ status: "aborted" });
    const hookRan = (await agent.getSubmissionLog()).some(
      (entry) =>
        entry.submissionId === "sub-wait-hook" && entry.status === "aborted"
    );
    await cancel;
    expect(hookRan).toBe(true);
  });

  it("holds a wait until the hook finishes when the submission is deleted during it", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({ submissionId: "sub-del-hook" });
    await agent.holdSubmissionStatusHookForTest();
    onTestFinished(() => agent.releaseSubmissionStatusHookForTest());

    const waiting = agent.waitForSubmissionForTest("sub-del-hook");
    const cancel = agent.cancelSubmissionForTest("sub-del-hook", "stop");
    // Deleted while its terminal hook runs.
    await statusHookHeld(agent);
    let waitSettled = false;
    waiting.then(
      () => {
        waitSettled = true;
      },
      () => {
        // A rejected wait fails the test where it is awaited below.
      }
    );
    await expect(agent.deleteSubmissionForTest("sub-del-hook")).resolves.toBe(
      true
    );
    // Deleted, but the hook still runs: the wait has not settled.
    await agent.isSubmissionStatusHookHeldForTest();
    expect(waitSettled).toBe(false);
    await agent.releaseSubmissionStatusHookForTest();
    // The waiter gets it as it settled, with the cancel's reason, though
    // the record is gone by now.
    await expect(waiting).resolves.toMatchObject({
      status: "aborted",
      error: "stop"
    });
    const hookRan = (await agent.getSubmissionLog()).some(
      (entry) =>
        entry.submissionId === "sub-del-hook" && entry.status === "aborted"
    );
    await cancel;
    expect(hookRan).toBe(true);
  });

  it("waitForSubmission throws inside the turn that submitted it instead of deadlocking", async () => {
    const agent = await freshAgent();

    const result = await agent.runNestedAdmissionScenario("submitThenWait");

    expect(result.attempted).toBe(true);
    expect(result.succeeded).toBe(false);
    expect(result.error).toContain(
      "waitForSubmission() cannot be called from inside an active turn"
    );
  });

  it("waitForSubmission waits for work a turn left running, while a later turn runs", async () => {
    const agent = await freshAgent();
    // The work was started inside a turn, but it is not inside one now.
    await expect(agent.waitFromWorkATurnLeftRunningForTest()).resolves.toBe(
      "completed"
    );
  });

  it("waitForSubmission throws from onSubmissionStatus for its own submission", async () => {
    const agent = await freshAgent();
    await agent.waitInSubmissionStatusHookForTest();
    await agent.insertSubmissionForTest({ submissionId: "sub-hook-self" });

    await agent.cancelSubmissionForTest("sub-hook-self", "stop");

    const waits = await agent.getSubmissionStatusHookWaitsForTest();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toContain(
      "error:waitForSubmission() cannot be called from onSubmissionStatus"
    );
    await expect(
      agent.waitForSubmissionForTest("sub-hook-self")
    ).resolves.toMatchObject({ status: "aborted" });
  });

  it("emits a cancelled running submission's terminal status once", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
    // The stream waits after one chunk, so the cancel lands mid-turn.
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());
    const accepted = await agent.testSubmitMessages("cancel me once", {
      submissionId: "sub-cancel-once"
    });
    await chunkStreamHeld(agent);

    await agent.cancelSubmissionForTest(accepted.submissionId, "stop");
    await expect(
      agent.waitForSubmissionForTest(accepted.submissionId)
    ).resolves.toMatchObject({ status: "aborted" });
    // Once the turn has ended, a second terminal status would have been
    // emitted.
    await agent.releaseChunksForTest();
    await agent.waitForIdleForTest();

    const statuses = (await agent.getSubmissionLog())
      .filter((entry) => entry.submissionId === accepted.submissionId)
      .map((entry) => entry.status);
    expect(statuses).toEqual(["pending", "running", "aborted"]);
  });

  it("runs a submission's status hooks in order: a held one holds the next", async () => {
    const agent = await freshAgent();
    // Its own id each run: the queue counts are per isolate, and a retry
    // may share it.
    const id = `sub-status-order-${crypto.randomUUID()}`;
    await agent.holdSubmissionStatusHookForTest();
    // The first report (pending) is held, so acceptance waits on it.
    const accepting = agent.testSubmitMessages("held status", {
      submissionId: id
    });
    await vi.waitFor(async () => {
      expect(await agent.isSubmissionStatusHookHeldForTest()).toBe(true);
    });
    // Reported while the pending hook is still running: the submission is
    // aborted before the held hook returns, so the reports overlap.
    const cancelling = agent.cancelSubmissionForTest(id, "stop");
    await vi.waitFor(async () => {
      // The aborted report has reached the queue: pending, then aborted.
      expect(await agent.statusReportsQueuedForTest(id)).toBeGreaterThanOrEqual(
        2
      );
    });
    await agent.releaseSubmissionStatusHookForTest();
    await accepting;
    await cancelling;
    await agent.waitForSubmissionForTest(id);

    const statuses = (await agent.getSubmissionLog())
      .filter((entry) => entry.submissionId === id)
      .map((entry) => entry.status);
    expect(statuses[0]).toBe("pending");
    expect(statuses.at(-1)).toBe("aborted");
  });

  it("says a submission cancelled from its running hook applied no messages", async () => {
    const agent = await freshAgent();
    await agent.cancelInSubmissionStatusHookForTest();
    const accepted = await agent.testSubmitMessages("cancel before applying", {
      submissionId: "sub-hook-cancel-applied"
    });
    await agent.waitForSubmissionForTest(accepted.submissionId);
    expect(await agent.hookCancelResultForTest()).toMatchObject({
      outcome: "cancelled",
      messagesApplied: false
    });
    expect(textParts(await agent.getStoredMessages())).not.toContain(
      "cancel before applying"
    );
  });

  it("throws from a submission's own status hook when it waits for it, and outside waits still end", async () => {
    const agent = await freshAgent();
    await agent.waitInSubmissionStatusHookForTest();
    const accepted = await agent.testSubmitMessages("wait in my hook", {
      submissionId: `sub-self-wait-${crypto.randomUUID()}`
    });
    const settled = await agent.waitForSubmissionForTest(accepted.submissionId);
    expect(settled?.status).toBe("completed");
    const waits = await agent.getSubmissionStatusHookWaitsForTest();
    expect(waits[0]).toContain(
      "error:waitForSubmission() cannot be called from onSubmissionStatus"
    );
  });

  it("hands a waiter the result when the terminal hook deletes the submission", async () => {
    const agent = await freshAgent();
    await agent.holdSubmissionStatusHookForTest("completed");
    const accepted = await agent.testSubmitMessages("deleted in my hook", {
      submissionId: `sub-deleted-${crypto.randomUUID()}`
    });
    const waiting = agent.waitForSubmissionForTest(accepted.submissionId);
    await vi.waitFor(async () => {
      expect(await agent.isSubmissionStatusHookHeldForTest()).toBe(true);
    });
    expect(await agent.deleteSubmissionForTest(accepted.submissionId)).toBe(
      true
    );
    await agent.releaseSubmissionStatusHookForTest();
    const settled = await waiting;
    expect(settled).toMatchObject({ status: "completed" });
    expect(settled?.completedAt).toBeDefined();
  });

  it("refuses a wait from a status hook on a submission still open", async () => {
    const agent = await freshAgent();
    await agent.holdSubmissionStatusHookForTest("running");
    const first = await agent.testSubmitMessages("first", {
      submissionId: `sub-hook-first-${crypto.randomUUID()}`
    });
    await vi.waitFor(async () => {
      expect(await agent.isSubmissionStatusHookHeldForTest()).toBe(true);
    });
    const second = await agent.testSubmitMessages("second", {
      submissionId: `sub-hook-second-${crypto.randomUUID()}`
    });
    // From inside the held hook of the first, the second cannot settle.
    expect(await agent.waitFromHeldHookForTest(second.submissionId)).toContain(
      "waitForSubmission() cannot be called from onSubmissionStatus"
    );
    await agent.releaseSubmissionStatusHookForTest();
    await agent.waitForSubmissionForTest(first.submissionId);
    await agent.waitForSubmissionForTest(second.submissionId);
  });

  it("lets a status hook cancel its own submission", async () => {
    const agent = await freshAgent();
    await agent.cancelInSubmissionStatusHookForTest();
    const accepted = await agent.testSubmitMessages("cancel myself", {
      submissionId: "sub-self-cancel"
    });
    const settled = await agent.waitForSubmissionForTest(accepted.submissionId);
    expect(settled).toMatchObject({ status: "aborted" });
    const statuses = (await agent.getSubmissionLog())
      .filter((entry) => entry.submissionId === "sub-self-cancel")
      .map((entry) => entry.status);
    expect(statuses).toEqual(["pending", "running", "aborted"]);
  });

  it("aborts a submission cancelled while its running hook is in flight", async () => {
    const agent = await freshAgent();
    // Its `running` report waits until the cancel has been asked.
    await agent.holdSubmissionStatusHookForTest("running");
    onTestFinished(() => agent.releaseSubmissionStatusHookForTest());
    const accepted = await agent.testSubmitMessages("cancel in hook", {
      submissionId: "sub-cancel-hook"
    });
    await statusHookHeld(agent);

    const cancelled = agent.cancelSubmissionForTest(
      accepted.submissionId,
      "stop"
    );
    await agent.releaseSubmissionStatusHookForTest();
    await expect(cancelled).resolves.toMatchObject({
      outcome: "cancelled",
      previousStatus: "running",
      messagesApplied: false
    });
    const settled = await agent.waitForSubmissionForTest(accepted.submissionId);
    expect(settled).toMatchObject({ status: "aborted", error: "stop" });
    // Once the turn queue is idle and no Tasks run is open (the claim and
    // its status reports run as a task, not a turn), a late status would
    // have been reported.
    await agent.waitForIdleForTest();
    await vi.waitFor(
      async () => expect(await agent.isTasksIdleForTest()).toBe(true),
      { timeout: 5000, interval: 10 }
    );

    const statuses = (await agent.getSubmissionLog())
      .filter((entry) => entry.submissionId === accepted.submissionId)
      .map((entry) => entry.status);
    expect(statuses).toEqual(["pending", "running", "aborted"]);
    expect(textParts(await agent.getStoredMessages())).not.toContain(
      "cancel in hook"
    );
  });

  it("waitForSubmission on a skipped submission waits for its own status hook", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({ submissionId: "sub-reset-a" });
    await agent.insertSubmissionForTest({ submissionId: "sub-reset-b" });
    await agent.setSubmissionStatusDelayForTest(150);

    await agent.resetTurnStateForTest();
    const settled = await agent.waitForSubmissionForTest("sub-reset-b");

    expect(settled).toMatchObject({ status: "skipped" });
    const hookRan = (await agent.getSubmissionLog()).some(
      (entry) =>
        entry.submissionId === "sub-reset-b" && entry.status === "skipped"
    );
    expect(hookRan).toBe(true);
  });

  it("forgets the last turn's channel on reset", async () => {
    const agent = await freshAgent();
    await agent.testSubmitMessages("before reset", {
      submissionId: "sub-before-reset"
    });
    await waitForSubmission(
      agent,
      "sub-before-reset",
      (submission) => submission.status === "completed"
    );
    await agent.testRunTurnWait({ continuation: true, channel: "voice" });
    expect((await agent.getCapturedOptions()).at(-1)?.channel).toBe("voice");

    await agent.resetTurnStateForTest();
    await agent.testRunTurnWait({ continuation: true });

    const captured = await agent.getCapturedOptions();
    expect(captured.at(-1)).toMatchObject({ continuation: true });
    expect(captured.at(-1)?.channel).toBeUndefined();
  });

  // The documented value, through public steps: `messagesApplied` says
  // whether the submission wrote any of its messages, so a message under the
  // same id that was already in the conversation does not count
  // (docs/think/programmatic-submissions.md:116 and the type comment). The
  // class reports `true` here, against its docs, until the flip (H11-DIFF
  // V29, lead via the conductor, 1 Dec), so this runs on the harness-backed
  // Think only.
  it("a cancel while it starts says its messages were not applied, though a message under the same id was already in the conversation", async () => {
    const agent = await freshAgent();
    await agent.addMessagesForTest([
      {
        id: "sub-existing-a",
        role: "user",
        parts: [{ type: "text", text: "earlier" }]
      }
    ]);
    // Its `running` report waits, before the turn stores anything.
    await agent.holdSubmissionStatusHookForTest("running");
    onTestFinished(() => agent.releaseSubmissionStatusHookForTest());
    await agent.testSubmitMessages("the same id again", {
      submissionId: "sub-existing",
      messageId: "sub-existing-a"
    });
    await statusHookHeld(agent);
    const cancel = agent.cancelSubmissionForTest("sub-existing");
    await agent.releaseSubmissionStatusHookForTest();
    await expect(cancel).resolves.toMatchObject({
      outcome: "cancelled",
      previousStatus: "running",
      messagesApplied: false
    });
    // And the cancel was real: the submission ended aborted, and its turn
    // neither stored its message nor answered it.
    expect(await agent.waitForSubmissionForTest("sub-existing")).toMatchObject({
      status: "aborted"
    });
    await agent.waitForIdleForTest();
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored.map((message) => message.role)).toEqual(["user"]);
    expect(textParts(stored)).toEqual(["earlier"]);
  }, 30_000);

  it("leaves a stored message as it is when a submission reuses its id, and answers at the end of the conversation", async () => {
    const agent = await freshAgent();
    await agent.addMessagesForTest([
      {
        id: "reused-first",
        role: "user",
        parts: [{ type: "text", text: "first question" }]
      },
      {
        id: "reused-first-reply",
        role: "assistant",
        parts: [{ type: "text", text: "first answer" }]
      },
      {
        id: "reused-later",
        role: "user",
        parts: [{ type: "text", text: "later question" }]
      },
      {
        id: "reused-later-reply",
        role: "assistant",
        parts: [{ type: "text", text: "later answer" }]
      }
    ]);
    // A job that retries with its stable message id, after the chat went on.
    await agent.testSubmitMessages("first question, sent again", {
      submissionId: "sub-reused-id",
      messageId: "reused-first"
    });
    expect(await agent.waitForSubmissionForTest("sub-reused-id")).toMatchObject(
      { status: "completed" }
    );
    await agent.waitForIdleForTest();
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    // Nothing left the conversation, the stored message is as it was, and
    // the reply is at the end.
    expect(stored.slice(0, 4).map((message) => message.id)).toEqual([
      "reused-first",
      "reused-first-reply",
      "reused-later",
      "reused-later-reply"
    ]);
    expect(textParts(stored).slice(0, 4)).toEqual([
      "first question",
      "first answer",
      "later question",
      "later answer"
    ]);
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "assistant"
    ]);
  }, 30_000);

  it("leaves a stored message as it is when runTurn in submit mode reuses its id", async () => {
    const agent = await freshAgent();
    await agent.addMessagesForTest([
      {
        id: "rt-first",
        role: "user",
        parts: [{ type: "text", text: "first question" }]
      },
      {
        id: "rt-first-reply",
        role: "assistant",
        parts: [{ type: "text", text: "first answer" }]
      },
      {
        id: "rt-later",
        role: "user",
        parts: [{ type: "text", text: "later question" }]
      },
      {
        id: "rt-later-reply",
        role: "assistant",
        parts: [{ type: "text", text: "later answer" }]
      }
    ]);
    await agent.testRunTurnSubmitMessage(
      "rt-first",
      "first question, sent again",
      "sub-rt-reused-id"
    );
    expect(
      await agent.waitForSubmissionForTest("sub-rt-reused-id")
    ).toMatchObject({ status: "completed" });
    await agent.waitForIdleForTest();
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    expect(stored.slice(0, 4).map((message) => message.id)).toEqual([
      "rt-first",
      "rt-first-reply",
      "rt-later",
      "rt-later-reply"
    ]);
    expect(textParts(stored)[0]).toBe("first question");
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "assistant"
    ]);
  }, 30_000);

  it("stops a running turn through cancelAllChats called without awaiting, as on think 0.24.0", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());
    await agent.testSubmitMessages("stop me", {
      submissionId: "sub-cancel-sync"
    });
    await chunkStreamHeld(agent);

    // Both calls return nothing: there is no promise to await.
    expect(await agent.cancelSynchronouslyForTest("no-such-request")).toBe(
      true
    );
    await agent.releaseChunksForTest();
    expect(
      await agent.waitForSubmissionForTest("sub-cancel-sync", {
        timeoutMs: 10_000
      })
    ).toMatchObject({ status: "aborted" });
  });

  it("keeps the first of two new messages sent under one id in one call", async () => {
    const agent = await freshAgent();
    await agent.testSubmitTwoUnderOneIdForTest("twice", "sub-one-id-twice");
    expect(
      await agent.waitForSubmissionForTest("sub-one-id-twice")
    ).toMatchObject({ status: "completed" });
    await agent.waitForIdleForTest();
    const stored = (await agent.getStoredMessages()) as UIMessage[];
    // As think@0.24.0: one message under the id, the first one sent.
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(textParts(stored)[0]).toBe("the first");
  }, 30_000);

  it("fails saveMessages with nothing to send in Think's words", async () => {
    const agent = await freshAgent();
    // As think@0.24.0: an empty chat and no message given.
    expect(await agent.saveNothingForTest()).toBe(
      "THROWS No messages to send to the model. This usually means the chat request arrived before any messages were persisted."
    );
    expect(await agent.getStoredMessages()).toEqual([]);
  });

  it("reports no error for a submission cancelled with no reason while it waited", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());
    await agent.testSubmitMessages("first", { submissionId: "sub-runs" });
    await chunkStreamHeld(agent);
    await agent.testSubmitMessages("second", { submissionId: "sub-waits" });

    await agent.cancelSubmissionForTest("sub-waits");
    const waited = await agent.waitForSubmissionForTest("sub-waits", {
      timeoutMs: 10_000
    });
    // The status alone: no word of the harness's reaches the app.
    expect(waited).toMatchObject({ status: "aborted" });
    expect(waited?.error).toBeUndefined();
    await agent.releaseChunksForTest();
  });

  it("reports what cancelSubmission did", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["a ", "b ", "c ", "d "], 50);

    await expect(agent.cancelSubmissionForTest("sub-missing")).resolves.toEqual(
      { outcome: "not_found", submissionId: "sub-missing" }
    );

    await agent.insertSubmissionForTest({
      submissionId: "sub-outcome-pending"
    });
    await expect(
      agent.cancelSubmissionForTest("sub-outcome-pending", "not needed")
    ).resolves.toMatchObject({
      outcome: "cancelled",
      previousStatus: "pending",
      messagesApplied: false,
      submission: { status: "aborted", error: "not needed" }
    });
    await expect(
      agent.cancelSubmissionForTest("sub-outcome-pending")
    ).resolves.toMatchObject({
      outcome: "already_terminal",
      submission: { status: "aborted", error: "not needed" }
    });

    // The stream waits after one chunk, so the cancel finds it running.
    await agent.holdChunksAfterForTest(1);
    onTestFinished(() => agent.releaseChunksForTest());
    const running = await agent.testSubmitMessages("cancel me", {
      submissionId: "sub-outcome-running"
    });
    await chunkStreamHeld(agent);
    const cancelled = await agent.cancelSubmissionForTest(
      running.submissionId,
      "stop"
    );
    await agent.releaseChunksForTest();
    expect(cancelled).toMatchObject({
      outcome: "cancelled",
      previousStatus: "running",
      submission: { status: "aborted", error: "stop" }
    });
    expect(
      cancelled.outcome === "cancelled" && cancelled.submission.startedAt
    ).toBeTruthy();

    const other = await freshAgent();
    const completed = await other.testSubmitMessages("finish", {
      submissionId: "sub-outcome-completed"
    });
    await waitForSubmission(
      other,
      completed.submissionId,
      (submission) => submission.status === "completed"
    );
    await expect(
      other.cancelSubmissionForTest(completed.submissionId)
    ).resolves.toMatchObject({
      outcome: "already_terminal",
      submission: { status: "completed" }
    });
  });

  it("aborts a pending submission without running it", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-pending-cancel"
    });

    await agent.cancelSubmissionForTest("sub-pending-cancel", "not needed");
    await agent.drainSubmissionsForTest();

    await expect(
      agent.inspectSubmissionForTest("sub-pending-cancel")
    ).resolves.toMatchObject({
      status: "aborted",
      error: "not needed"
    });
    await expect(agent.getStoredMessages()).resolves.toHaveLength(0);
  });

  it("queues the aborted notification atomically when a pending workflow submission is cancelled", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-workflow-cancel",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-cancel",
            stepName: "draft-report",
            eventType: "think-prompt-cancel"
          },
          output: { schema: { type: "object" } },
          fingerprint: "fingerprint"
        }
      }
    });

    await agent.cancelSubmissionForTest("sub-workflow-cancel", "not needed");
    await agent.drainWorkflowNotificationsForTest();

    await expect(agent.listWorkflowNotificationsForTest()).resolves.toEqual([]);
    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([
      {
        workflowName: "TEST_WORKFLOW",
        workflowId: "workflow-cancel",
        event: {
          type: "think-prompt-cancel",
          payload: {
            submissionId: "sub-workflow-cancel",
            status: "aborted",
            error: "not needed"
          }
        }
      }
    ]);
  });

  it("tells the workflow once when its submission completes", async () => {
    const agent = await freshAgent();
    await agent.testSubmitMessages("draft the report", {
      submissionId: "sub-workflow-completed",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-completed",
            stepName: "draft-report",
            eventType: "think-prompt-completed"
          }
        }
      }
    });
    await expect(
      agent.waitForSubmissionForTest("sub-workflow-completed", {
        timeoutMs: 10_000
      })
    ).resolves.toMatchObject({ status: "completed" });
    await agent.drainWorkflowNotificationsForTest();

    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([
      {
        workflowName: "TEST_WORKFLOW",
        workflowId: "workflow-completed",
        event: {
          type: "think-prompt-completed",
          payload: {
            submissionId: "sub-workflow-completed",
            status: "completed"
          }
        }
      }
    ]);
    await expect(agent.listWorkflowNotificationsForTest()).resolves.toEqual([]);
  });

  it("tells the workflow once when a reset cuts its submission's terminal report", async () => {
    const name = crypto.randomUUID();
    const agent = await freshAgent(name);
    await agent.holdSubmissionStatusHookForTest("completed");
    await agent.testSubmitMessages("draft the report", {
      submissionId: "sub-workflow-report-cut",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-report-cut",
            stepName: "draft-report",
            eventType: "think-prompt-report-cut"
          }
        }
      }
    });
    await statusHookHeld(agent);
    await agent.resetIsolateForTest().catch(() => {});
    const restarted = await freshAgent(name);

    await expect(
      restarted.waitForSubmissionForTest("sub-workflow-report-cut", {
        timeoutMs: 20_000
      })
    ).resolves.toMatchObject({ status: "completed" });
    await tasksIdle(restarted);
    await restarted.drainWorkflowNotificationsForTest();
    const events = (await restarted.workflowEventsKeptForTest()).filter(
      (entry) => entry.workflowId === "workflow-report-cut"
    );
    expect(events.map((entry) => entry.event.payload)).toEqual([
      { submissionId: "sub-workflow-report-cut", status: "completed" }
    ]);
  }, 30_000);

  it("tells the workflow once when its submission completes, after a failed delivery", async () => {
    const agent = await freshAgent();
    await agent.setWorkflowEventFailuresForTest(1);
    await agent.testSubmitMessages("draft the report", {
      submissionId: "sub-workflow-retried",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-retried",
            stepName: "draft-report",
            eventType: "think-prompt-retried"
          }
        }
      }
    });
    await expect(
      agent.waitForSubmissionForTest("sub-workflow-retried", {
        timeoutMs: 10_000
      })
    ).resolves.toMatchObject({ status: "completed" });
    await agent.drainWorkflowNotificationsForTest();

    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([
      {
        workflowName: "TEST_WORKFLOW",
        workflowId: "workflow-retried",
        event: {
          type: "think-prompt-retried",
          payload: {
            submissionId: "sub-workflow-retried",
            status: "completed"
          }
        }
      }
    ]);
    // The first delivery did fail.
    expect(await agent.workflowEventFailuresLeftForTest()).toBe(0);
    await expect(agent.listWorkflowNotificationsForTest()).resolves.toEqual([]);
  });

  it("captures workflow structured output in terminal notifications", async () => {
    const agent = await freshAgent();
    // The structured workflow turn now terminates by calling the synthetic
    // `think_final_answer` tool; the mock model emits that call (issue #1685).
    await agent.setFinalAnswerResponseForTest({
      title: "Workflow output",
      labels: ["ops", "review"]
    });

    const accepted = await agent.testSubmitMessages("produce workflow output", {
      submissionId: "sub-workflow-output",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-output",
            stepName: "draft-report",
            eventType: "think-prompt-output"
          },
          output: {
            schema: {
              type: "object",
              properties: {
                title: { type: "string" },
                labels: {
                  type: "array",
                  items: { type: "string" }
                }
              },
              required: ["title", "labels"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });

    await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "completed"
    );
    const event = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-output"
    );

    expect(event).toEqual({
      workflowName: "TEST_WORKFLOW",
      workflowId: "workflow-output",
      event: {
        type: "think-prompt-output",
        payload: {
          submissionId: "sub-workflow-output",
          status: "completed",
          output: {
            title: "Workflow output",
            labels: ["ops", "review"]
          }
        }
      }
    });
  });

  it("stores no final-answer part from a reply cut off after its final-answer call", async () => {
    const name = crypto.randomUUID();
    const agent = await freshAgent(name);
    await agent.giveUpRecoveryForTest();
    await agent.setFinalAnswerResponseForTest({ title: "cut" });
    await agent.holdChunksAfterForTest(0);
    await agent.testSubmitMessages("answer, then be cut off", {
      submissionId: "sub-final-cut",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-final-cut",
            stepName: "draft-report",
            eventType: "think-prompt-final-cut"
          },
          output: {
            schema: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });
    await vi.waitFor(
      async () => expect(await agent.isChunkStreamHeldForTest()).toBe(true),
      { timeout: 10_000 }
    );
    await agent.resetIsolateForTest().catch(() => {});
    const restarted = await freshAgent(name);
    // Recovery gives up and keeps the partial, which had only the call.
    await vi.waitFor(
      async () => {
        const submission =
          await restarted.inspectSubmissionForTest("sub-final-cut");
        expect(submission).toBeDefined();
        expect(submission?.status).not.toBe("running");
        expect(submission?.status).not.toBe("pending");
      },
      { timeout: 20_000 }
    );
    const messages = await restarted.getStoredMessages();
    // The question is kept; the partial held only the final-answer call,
    // so nothing of it is.
    expect(messages.some((m) => m.role === "user")).toBe(true);
    expect(JSON.stringify(messages)).not.toContain("think_final_answer");
  }, 40_000);

  it("keeps the final-answer call from the tool hooks", async () => {
    const agent = await freshAgent();
    await finalAnswerCalls(agent, "hidden-hooks");
    expect(await agent.getAfterToolNamesForTest()).not.toContain(
      "think_final_answer"
    );
    expect(await agent.getBeforeToolNamesForTest()).not.toContain(
      "think_final_answer"
    );
  }, 30_000);

  it("keeps the final-answer tool on when a turn names its active tools", async () => {
    const agent = await freshAgent();
    await agent.setTurnConfigOverride({ activeTools: [] });
    const calls = await finalAnswerCalls(agent, "active-tools");
    expect(calls[0].tools).toEqual(["think_final_answer"]);
  }, 30_000);

  it("pins a structured turn's last permitted step to the final-answer tool", async () => {
    const agent = await freshAgent();
    await agent.setTurnConfigOverride({ maxSteps: 1 });
    const calls = await finalAnswerCalls(agent, "last-step");
    expect(calls[0].toolChoice).toMatchObject({
      type: "tool",
      toolName: "think_final_answer"
    });
  }, 30_000);

  it("pins the last step its channel permits to the final-answer tool", async () => {
    const agent = await freshAgent();
    const calls = await finalAnswerCalls(agent, "channel-last-step", "brief");
    expect(calls[0].toolChoice).toMatchObject({
      type: "tool",
      toolName: "think_final_answer"
    });
  }, 30_000);

  it("tells a workflow its final answer when beforeTurn also asks for output", async () => {
    const agent = await freshAgent();
    await agent.setBeforeTurnOutputForTest();
    await agent.setFinalAnswerResponseForTest({ title: "Draft" });
    await agent.testSubmitMessages("answer", {
      submissionId: "sub-output-and-answer",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-output-and-answer",
            stepName: "draft-report",
            eventType: "think-prompt-output-and-answer"
          },
          output: {
            schema: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });
    const event = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-output-and-answer"
    );
    expect(event.event.payload).toMatchObject({
      status: "completed",
      output: { title: "Draft" }
    });
  }, 30_000);

  it("names the final-answer tool past an action that has its name", async () => {
    const agent = await freshAgent();
    await agent.claimFinalAnswerNameForTest();
    // Its own channel's last step pins the tool; the workflow completes.
    const calls = await finalAnswerCalls(agent, "action-claims-name", "brief");
    expect(calls[0].toolChoice).toMatchObject({
      type: "tool",
      toolName: "think_final_answer_1"
    });
  }, 30_000);

  it("stores no final-answer part from a structured turn whose answer's input does not parse", async () => {
    const agent = await freshAgent();
    // The only step the channel permits gives an answer that doesn't parse.
    await agent.setFinalAnswerResponseForTest({ rawInputForTest: '{"title":' });
    await agent.testSubmitOnChannel("answer", "brief", {
      submissionId: "sub-bad-final-input",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-bad-final-input",
            stepName: "draft-report",
            eventType: "think-prompt-bad-final-input"
          },
          output: {
            schema: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });
    // However it settles, its transcript holds no part of the tool.
    await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-bad-final-input"
    );
    const messages = await agent.getMessagesForTest();
    expect(JSON.stringify(messages)).not.toContain("think_final_answer");
  }, 30_000);

  it("requires a tool call on a structured turn with tools of its own", async () => {
    const agent = await freshAgent();
    await agent.setFinalAnswerResponseForTest({ title: "Pinned" });
    const accepted = await agent.testSubmitMessages("answer", {
      submissionId: "sub-pinned-final",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-pinned",
            stepName: "draft-report",
            eventType: "think-prompt-pinned"
          },
          output: {
            schema: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });
    const settled = await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "completed"
    );
    expect(settled.status).toBe("completed");
    const calls = JSON.parse(
      await agent.getFinalAnswerCallsForTest()
    ) as Array<{
      toolChoice: unknown;
      tools: string[];
    }>;
    expect(calls[0].tools).toContain("think_final_answer");
    // It may work with its tools first, then answer.
    expect(calls[0].toolChoice).toEqual({ type: "required" });
  }, 30_000);

  it("fails a structured workflow turn that ends without its final answer", async () => {
    const agent = await freshAgent();
    // A plain-text answer: the model never calls the final-answer tool.
    await agent.testSubmitMessages("answer in text", {
      submissionId: "sub-no-final-answer",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-no-answer",
            stepName: "draft-report",
            eventType: "think-prompt-no-answer"
          },
          output: {
            schema: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });
    const event = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-no-answer"
    );
    expect(event.event.payload).toMatchObject({
      submissionId: "sub-no-final-answer",
      status: "error",
      error: expect.stringMatching(
        /without calling the think_final_answer tool/
      )
    });
  }, 30_000);

  it("fails a structured workflow turn that stops for an approval before its final answer", async () => {
    const agent = await freshAgent();
    // The model calls a tool that needs approval, so the turn stops there.
    await agent.useRecoveryToolModelForTest();
    await agent.echoNeedsApprovalForTest();
    await agent.testSubmitMessages("call the tool", {
      submissionId: "sub-approval-first",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-approval-first",
            stepName: "draft-report",
            eventType: "think-prompt-approval-first"
          },
          output: {
            schema: {
              type: "object",
              properties: { title: { type: "string" } },
              required: ["title"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });
    const event = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-approval-first"
    );
    expect(event.event.payload).toMatchObject({
      submissionId: "sub-approval-first",
      status: "error",
      error: expect.stringMatching(
        /without calling the think_final_answer tool/
      )
    });
    expect(await agent.getRecoveryToolExecutionsForTest()).toBe(0);
  }, 30_000);

  it("delivers a structured output that fits a workflow event, and fails one that does not with the reason", async () => {
    const agent = await freshAgent();
    const prompt = (id: string, eventType: string) => ({
      [workflowPromptMetadataKey]: {
        workflow: {
          name: "TEST_WORKFLOW",
          id,
          stepName: "draft-report",
          eventType
        },
        output: {
          schema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
            additionalProperties: false
          }
        },
        fingerprint: "fingerprint"
      }
    });

    await agent.setFinalAnswerResponseForTest({ title: "t".repeat(900_000) });
    await agent.testSubmitMessages("a large output", {
      submissionId: "sub-large-output",
      metadata: prompt("workflow-large", "think-prompt-large")
    });
    const delivered = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-large"
    );
    const payload = delivered.event.payload as {
      status: string;
      output: { title: string };
    };
    expect(payload.status).toBe("completed");
    expect(payload.output.title.length).toBe(900_000);

    await agent.setFinalAnswerResponseForTest({ title: "u".repeat(1_200_000) });
    await agent.testSubmitMessages("an output too large", {
      submissionId: "sub-huge-output",
      metadata: prompt("workflow-huge", "think-prompt-huge")
    });
    const failed = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-huge"
    );
    expect(failed.event.payload).toMatchObject({
      submissionId: "sub-huge-output",
      status: "error",
      error: expect.stringMatching(/a workflow event holds at most/)
    });
  }, 30_000);

  describe("structured turn interrupted mid-stream (#1727)", () => {
    const output = { title: "Recovered output", labels: ["ops"] };
    const structuredMetadata = (id: string) => ({
      [workflowPromptMetadataKey]: {
        workflow: {
          name: "TEST_WORKFLOW",
          id,
          stepName: "draft",
          eventType: `think-prompt-${id}`
        },
        output: {
          schema: {
            type: "object",
            properties: {
              title: { type: "string" },
              labels: { type: "array", items: { type: "string" } }
            },
            required: ["title", "labels"],
            additionalProperties: false
          }
        }
      }
    });

    it("completes a structured submission a reset cut off in its final answer, with the output, once", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      const id = "sub-structured-evicted";
      await agent.keepFinalAnswerResponseForTest(output);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("Draft the report", {
        submissionId: id,
        metadata: structuredMetadata(id)
      });
      await chunkStreamHeld(agent);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);

      await expect(
        restarted.waitForSubmissionForTest(id, { timeoutMs: 20_000 })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      // Every event sent, before and after the reset: one.
      const events = await restarted.workflowEventsKeptForTest();
      expect(events.map((entry) => entry.event.payload)).toEqual([
        { submissionId: id, status: "completed", output }
      ]);
    }, 30_000);

    it("tells the workflow a structured submission's output when a reset lands in onChatResponse", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      const id = "sub-structured-hook-reset";
      await agent.keepFinalAnswerResponseForTest(output);
      // The turn has ended and its outcome is recorded; the isolate goes
      // while the app's hook runs, before the workflow was told.
      await agent.resetInNextResponseHookForTest();
      await agent
        .testSubmitMessages("Draft the report", {
          submissionId: id,
          metadata: structuredMetadata(id)
        })
        .catch(() => {});
      await vi.waitFor(
        async () => {
          const restarted = await freshAgent(name);
          await tasksIdle(restarted);
          const events = await restarted.workflowEventsKeptForTest();
          expect(events.map((entry) => entry.event.payload)).toEqual([
            { submissionId: id, status: "completed", output }
          ]);
        },
        { timeout: 20_000, interval: 100 }
      );
    }, 30_000);

    it("completes a structured submission a reset cut off halfway through its final answer's arguments, with the output, once", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      const id = "sub-structured-mid-input";
      await agent.keepFinalAnswerResponseForTest(output);
      // The final answer's call streams half its arguments, then waits.
      await agent.holdFinalAnswerMidInputForTest();
      await agent.testSubmitMessages("Draft the report", {
        submissionId: id,
        metadata: structuredMetadata(id)
      });
      await chunkStreamHeld(agent);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);

      await expect(
        restarted.waitForSubmissionForTest(id, { timeoutMs: 20_000 })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      const events = await restarted.workflowEventsKeptForTest();
      expect(events.map((entry) => entry.event.payload)).toEqual([
        { submissionId: id, status: "completed", output }
      ]);
    }, 30_000);

    it("completes a structured submission a reset cut off after visible text, with the output, once", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      const id = "sub-structured-text-evicted";
      await agent.setDelayedChunkResponse(["Looking ", "into it. "], 10);
      await agent.holdChunksAfterForTest(1);
      await agent.testSubmitMessages("Draft the report", {
        submissionId: id,
        metadata: structuredMetadata(id)
      });
      await chunkStreamHeld(agent);
      // The isolates after the reset answer with the final answer.
      await agent.keepFinalAnswerResponseForTest(output);
      await agent.resetIsolateForTest().catch(() => {});
      const restarted = await freshAgent(name);

      await expect(
        restarted.waitForSubmissionForTest(id, { timeoutMs: 20_000 })
      ).resolves.toMatchObject({ status: "completed" });
      await tasksIdle(restarted);
      // Every event sent, before and after the reset: one.
      const events = await restarted.workflowEventsKeptForTest();
      expect(events.map((entry) => entry.event.payload)).toEqual([
        { submissionId: id, status: "completed", output }
      ]);
    }, 30_000);
  });

  it("does not persist the internal final-answer tool into the conversation", async () => {
    const agent = await freshAgent();
    await agent.setFinalAnswerResponseForTest({ title: "Hidden", labels: [] });

    const accepted = await agent.testSubmitMessages("structured, no noise", {
      submissionId: "sub-workflow-no-noise",
      metadata: {
        [workflowPromptMetadataKey]: {
          workflow: {
            name: "TEST_WORKFLOW",
            id: "workflow-no-noise",
            stepName: "draft",
            eventType: "think-prompt-no-noise"
          },
          output: {
            schema: {
              type: "object",
              properties: {
                title: { type: "string" },
                labels: { type: "array", items: { type: "string" } }
              },
              required: ["title", "labels"],
              additionalProperties: false
            }
          },
          fingerprint: "fingerprint"
        }
      }
    });

    await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "completed"
    );
    // The output is still delivered via the workflow event...
    const event = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-no-noise"
    );
    expect((event.event.payload as { output?: unknown }).output).toEqual({
      title: "Hidden",
      labels: []
    });

    // ...but the synthetic `think_final_answer` tool call must not leak into the
    // stored conversation. The turn called only the internal tool, so no
    // assistant message should be persisted at all — just the user message.
    const stored = await agent.getStoredMessages();
    const toolParts = stored.flatMap((m) =>
      (m.parts ?? []).filter((p) => {
        const part = p as { type?: string; toolName?: string };
        return (
          part.type === "tool-think_final_answer" ||
          (part.type === "dynamic-tool" &&
            part.toolName === "think_final_answer")
        );
      })
    );
    expect(toolParts).toHaveLength(0);
    expect(stored.every((m) => m.role !== "assistant")).toBe(true);
  });

  it("delivers a workflow notification retry a release left as a schedule", async () => {
    const agent = await freshAgent();
    // The released version scheduled a failed delivery's retry under its
    // own callback's name; the schedule is still there after the upgrade.
    await agent.scheduleReleasedWorkflowRetryForTest({
      submissionId: "sub-scheduled",
      workflowId: "workflow-scheduled",
      eventType: "think-prompt-scheduled",
      attempts: 2,
      firstFailedAt: Date.now() - 60_000
    });

    const delivered = await waitForWorkflowEvent(
      agent,
      (entry) => entry.event.type === "think-prompt-scheduled"
    );
    expect(delivered).toMatchObject({
      workflowName: "TEST_WORKFLOW",
      workflowId: "workflow-scheduled",
      event: {
        type: "think-prompt-scheduled",
        payload: { submissionId: "sub-scheduled", status: "completed" }
      }
    });
    // Once: the schedule is gone and nothing sends it again.
    await agent.drainWorkflowNotificationsForTest();
    expect(
      (await agent.getWorkflowEventsForTest()).filter(
        (entry) => entry.event.type === "think-prompt-scheduled"
      )
    ).toHaveLength(1);
  });

  it("delivers queued workflow notifications from the alarm loop", async () => {
    const agent = await freshAgent();
    await agent.insertWorkflowNotificationForTest({
      notificationId: "notification-deliver",
      submissionId: "sub-deliver",
      workflowName: "TEST_WORKFLOW",
      workflowId: "workflow-deliver",
      eventType: "think-prompt-deliver",
      payload: {
        submissionId: "sub-deliver",
        status: "completed",
        output: { title: "Done" }
      }
    });

    await agent.drainWorkflowNotificationsForTest();

    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([
      {
        workflowName: "TEST_WORKFLOW",
        workflowId: "workflow-deliver",
        event: {
          type: "think-prompt-deliver",
          payload: {
            submissionId: "sub-deliver",
            status: "completed",
            output: { title: "Done" }
          }
        }
      }
    ]);
    await expect(agent.listWorkflowNotificationsForTest()).resolves.toEqual([]);
  });

  it("retries a failed workflow notification delivery", async () => {
    const agent = await freshAgent();
    await agent.setWorkflowEventFailuresForTest(1);
    await agent.insertWorkflowNotificationForTest({
      notificationId: "notification-retry",
      submissionId: "sub-retry",
      workflowName: "TEST_WORKFLOW",
      workflowId: "workflow-retry",
      eventType: "think-prompt-retry"
    });

    await agent.drainWorkflowNotificationsForTest();

    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([
      {
        workflowName: "TEST_WORKFLOW",
        workflowId: "workflow-retry",
        event: {
          type: "think-prompt-retry",
          payload: { submissionId: "sub-retry", status: "error" }
        }
      }
    ]);
    await expect(agent.listWorkflowNotificationsForTest()).resolves.toEqual([]);
  });

  it("gives up on a workflow notification once its first failure is twelve hours old", async () => {
    const agent = await freshAgent();
    await agent.setWorkflowEventFailuresForTest(1);
    await agent.insertWorkflowNotificationForTest({
      notificationId: "notification-give-up",
      submissionId: "sub-give-up",
      workflowName: "TEST_WORKFLOW",
      workflowId: "workflow-give-up",
      eventType: "think-prompt-give-up",
      firstFailedAt: Date.now() - 13 * 60 * 60 * 1000
    });

    await agent.drainWorkflowNotificationsForTest();

    // No retry was scheduled and nothing was delivered; the failure went to
    // the terminal error path instead of another backoff round.
    await expect(agent.getWorkflowEventsForTest()).resolves.toEqual([]);
    await expect(agent.listWorkflowNotificationsForTest()).resolves.toEqual([]);
    const errors = await agent.getErrorsForTest();
    expect(errors.some((message) => message.includes("giving up"))).toBe(true);
  });

  it("runs durable pending rows through the scheduled drain callback path", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-scheduled-drain"
    });

    await agent.drainSubmissionsForTest();

    await expect(
      agent.inspectSubmissionForTest("sub-scheduled-drain")
    ).resolves.toMatchObject({
      status: "completed",
      requestId: "sub-scheduled-drain"
    });
    await expect(agent.getStoredMessages()).resolves.toHaveLength(2);
  });

  it("rewakes an existing pending submission on idempotent retry", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-retry-wakeup"
    });

    const retry = await agent.testSubmitMessages("retry wakeup", {
      submissionId: "sub-retry-wakeup"
    });

    expect(retry.accepted).toBe(false);
    await expect(
      waitForSubmission(
        agent,
        "sub-retry-wakeup",
        (submission) => submission.status === "completed"
      )
    ).resolves.toMatchObject({ status: "completed" });
  });

  it("completes multiple submissions in FIFO order", async () => {
    const agent = await freshAgent();
    await agent.setDelayedChunkResponse(["done"], 30);

    const first = await agent.testSubmitMessages("first", {
      submissionId: "sub-fifo-1"
    });
    const second = await agent.testSubmitMessages("second", {
      submissionId: "sub-fifo-2"
    });

    await waitForSubmission(agent, first.submissionId, (submission) =>
      terminalStatuses.has(submission.status)
    );
    await waitForSubmission(agent, second.submissionId, (submission) =>
      terminalStatuses.has(submission.status)
    );

    const responses = await agent.getResponseLog();
    expect(responses.map((response) => response.requestId)).toEqual([
      "sub-fifo-1",
      "sub-fifo-2"
    ]);
  });

  it("marks pending submissions as skipped on turn reset", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-reset-skip"
    });

    await agent.resetTurnStateForTest();

    await expect(
      agent.inspectSubmissionForTest("sub-reset-skip")
    ).resolves.toMatchObject({
      status: "skipped"
    });
    await expect(agent.getStoredMessages()).resolves.toHaveLength(0);
  });

  it("moves retired-table submissions before the app's onStart runs", async () => {
    const name = crypto.randomUUID();
    const agent = await freshAgent(name);
    await agent.seedLegacySubmissionTableForTest([
      {
        submissionId: "legacy-at-start",
        status: "completed",
        createdAt: Date.now() - 1_000,
        completedAt: Date.now() - 500
      }
    ]);
    await evictDurableObject(agent as unknown as DurableObjectStub);
    const restarted = await freshAgent(name);
    await expect(restarted.getLegacySubmissionAtStartForTest()).resolves.toBe(
      "completed"
    );
  });

  // The retired table's rows as a release left them, carried by a real
  // restart (not a start-up step run by hand).
  describe("the retired table's rows, carried by a real restart", () => {
    type LegacyRows = Parameters<
      ThinkSubmissionTestStub["seedLegacySubmissionTableForTest"]
    >[0];

    /** Seed the table, restart the isolate, and wait for the table to go. */
    async function restartedOver(rows: LegacyRows, name = crypto.randomUUID()) {
      const agent = await freshAgent(name);
      await agent.seedLegacySubmissionTableForTest(rows);
      await evictDurableObject(agent as unknown as DurableObjectStub);
      const restarted = await freshAgent(name);
      await vi.waitFor(
        async () =>
          expect(await restarted.hasLegacySubmissionTableForTest()).toBe(false),
        { timeout: 10_000, interval: 20 }
      );
      return { restarted, name };
    }

    async function settled(agent: ThinkSubmissionTestStub, id: string) {
      return agent.waitForSubmissionForTest(id, { timeoutMs: 10_000 });
    }

    it("keeps a completed row's metadata past 1 MiB, and its key", async () => {
      const now = Date.now();
      const { restarted } = await restartedOver([
        {
          submissionId: "legacy-large",
          status: "completed",
          idempotencyKey: "legacy-large-key",
          metadataJson: JSON.stringify({ big: "m".repeat(1_200_000) }),
          outputJson: JSON.stringify({ answer: 42 }),
          createdAt: now - 1_000,
          completedAt: now - 500
        }
      ]);
      const inspected =
        await restarted.inspectSubmissionForTest("legacy-large");
      expect(inspected?.status).toBe("completed");
      expect(String(inspected?.metadata?.big).length).toBe(1_200_000);
      await expect(
        restarted.testSubmitMessages("again", {
          idempotencyKey: "legacy-large-key"
        })
      ).resolves.toMatchObject({
        accepted: false,
        submissionId: "legacy-large"
      });
    }, 30_000);

    it("drops only the metadata field a run cannot hold", async () => {
      const now = Date.now();
      const { restarted } = await restartedOver([
        {
          submissionId: "legacy-huge-metadata",
          status: "completed",
          idempotencyKey: "legacy-huge-key",
          metadataJson: JSON.stringify({
            big: "m".repeat(1_950_000),
            kept: "small"
          }),
          createdAt: now - 2_000,
          completedAt: now - 1_500,
          messageId: "legacy-huge-assistant"
        },
        {
          submissionId: "legacy-huge-output",
          status: "completed",
          outputJson: JSON.stringify({ text: "o".repeat(1_500_000) }),
          createdAt: now - 1_000,
          completedAt: now - 500
        }
      ]);
      const metadataDropped = await restarted.inspectSubmissionForTest(
        "legacy-huge-metadata"
      );
      expect(metadataDropped).toMatchObject({
        status: "completed",
        idempotencyKey: "legacy-huge-key",
        messageId: "legacy-huge-assistant"
      });
      expect(metadataDropped?.metadata).toEqual({ kept: "small" });
      await expect(
        restarted.inspectSubmissionForTest("legacy-huge-output")
      ).resolves.toMatchObject({
        status: "completed",
        metadata: { from: "legacy" }
      });
      await expect(
        restarted.testSubmitMessages("again", {
          idempotencyKey: "legacy-huge-key"
        })
      ).resolves.toMatchObject({
        accepted: false,
        submissionId: "legacy-huge-metadata"
      });
    }, 30_000);

    it("runs an open row with metadata near the limit", async () => {
      const fields: Record<string, string> = {};
      for (let i = 0; i < 19_500; i++) fields[`item_${i}`] = "x".repeat(86);
      const { restarted } = await restartedOver([
        {
          submissionId: "legacy-open-near-limit",
          status: "pending",
          text: "still answered",
          metadataJson: JSON.stringify(fields),
          createdAt: Date.now() - 1_000
        }
      ]);
      const inspected = await settled(restarted, "legacy-open-near-limit");
      expect(inspected?.status).toBe("completed");
      expect(inspected?.messageId).toBeDefined();
      expect(Object.keys(inspected?.metadata ?? {}).length).toBeGreaterThan(
        17_000
      );
    }, 30_000);

    it("drops metadata under Think's progress key, and keeps a finished row's fields whole", async () => {
      const now = Date.now();
      const { restarted } = await restartedOver([
        {
          submissionId: "legacy-progress-key",
          status: "completed",
          metadataJson: JSON.stringify({
            __cf_progress: "p".repeat(900_000),
            a: "a".repeat(600_000),
            b: "b".repeat(500_000)
          }),
          createdAt: now - 2_000,
          completedAt: now - 1_500
        },
        {
          submissionId: "legacy-aborted-near-limit",
          status: "aborted",
          metadataJson: JSON.stringify({ big: "m".repeat(1_850_000) }),
          createdAt: now - 1_000,
          completedAt: now - 500
        }
      ]);
      const progressKey = await restarted.inspectSubmissionForTest(
        "legacy-progress-key"
      );
      expect(progressKey?.status).toBe("completed");
      expect(Object.keys(progressKey?.metadata ?? {})).toEqual(["a", "b"]);
      const aborted = await restarted.inspectSubmissionForTest(
        "legacy-aborted-near-limit"
      );
      expect(aborted?.status).toBe("aborted");
      expect(String(aborted?.metadata?.big).length).toBe(1_850_000);
    }, 30_000);

    it("keeps the settled rows, runs the open ones, fails a broken one, and moves nothing twice", async () => {
      const now = Date.now();
      const { restarted, name } = await restartedOver([
        {
          submissionId: "legacy-done",
          status: "completed",
          idempotencyKey: "legacy-key",
          createdAt: now - 3_000,
          startedAt: now - 3_000,
          completedAt: now - 2_500,
          messageId: "legacy-assistant"
        },
        {
          submissionId: "legacy-interrupted",
          status: "running",
          text: "interrupted before its messages were applied",
          createdAt: now - 2_000,
          startedAt: now - 2_000
        },
        {
          submissionId: "legacy-pending",
          status: "pending",
          text: "waiting",
          createdAt: now - 1_000
        },
        {
          submissionId: "legacy-broken",
          status: "pending",
          messagesJson: "{",
          createdAt: now - 500
        }
      ]);
      await expect(
        restarted.inspectSubmissionForTest("legacy-done")
      ).resolves.toMatchObject({
        status: "completed",
        idempotencyKey: "legacy-key",
        metadata: { from: "legacy" },
        createdAt: now - 3_000,
        completedAt: now - 2_500,
        messageId: "legacy-assistant"
      });
      await expect(
        restarted.testSubmitMessages("again", { idempotencyKey: "legacy-key" })
      ).resolves.toMatchObject({
        accepted: false,
        submissionId: "legacy-done"
      });
      await expect(
        settled(restarted, "legacy-interrupted")
      ).resolves.toMatchObject({ status: "completed" });
      await expect(settled(restarted, "legacy-pending")).resolves.toMatchObject(
        {
          status: "completed"
        }
      );
      await expect(settled(restarted, "legacy-broken")).resolves.toMatchObject({
        status: "error",
        error: "Stored submission messages are invalid"
      });
      const users = (await restarted.getStoredMessages()).filter(
        (message) => message.role === "user"
      );
      expect(users.map((message) => message.id)).toEqual([
        "legacy-interrupted-message",
        "legacy-pending-message"
      ]);
      // A second start finds nothing to move.
      await evictDurableObject(restarted as unknown as DurableObjectStub);
      const again = await freshAgent(name);
      expect(
        (await again.listSubmissionsForTest({ limit: 100 })).map(
          (submission) => submission.submissionId
        )
      ).toEqual([
        "legacy-broken",
        "legacy-pending",
        "legacy-interrupted",
        "legacy-done"
      ]);
    }, 30_000);

    it("fails a running row whose messages were already stored though the release had not marked them applied, without answering it again", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      const now = Date.now();
      // The release's crash window: the row's message is in the
      // conversation, but the row was never marked applied.
      await agent.addMessagesForTest([
        {
          id: "legacy-unmarked-message",
          role: "user",
          parts: [{ type: "text", text: "stored before the crash" }]
        }
      ]);
      await agent.seedLegacySubmissionTableForTest([
        {
          submissionId: "legacy-unmarked",
          status: "running",
          text: "stored before the crash",
          createdAt: now - 2_000,
          startedAt: now - 2_000
        }
      ]);
      await evictDurableObject(agent as unknown as DurableObjectStub);
      const restarted = await freshAgent(name);
      await vi.waitFor(
        async () =>
          expect(await restarted.hasLegacySubmissionTableForTest()).toBe(false),
        { timeout: 10_000, interval: 20 }
      );

      await expect(
        settled(restarted, "legacy-unmarked")
      ).resolves.toMatchObject({
        status: "error",
        error: "Submission was interrupted after messages were applied."
      });
      // Not answered again: the stored question has no reply.
      const stored = await restarted.getStoredMessages();
      expect(stored.map((message) => message.role)).toEqual(["user"]);
    }, 30_000);

    it("fails a running row with only some of its messages stored as partially applied, without answering it again", async () => {
      const name = crypto.randomUUID();
      const agent = await freshAgent(name);
      const now = Date.now();
      // The release stopped between its two messages: the first is in the
      // conversation, the second is not, and the row was never marked.
      await agent.addMessagesForTest([
        {
          id: "legacy-partial-1",
          role: "user",
          parts: [{ type: "text", text: "the first of two" }]
        }
      ]);
      await agent.seedLegacySubmissionTableForTest([
        {
          submissionId: "legacy-partial",
          status: "running",
          messagesJson: JSON.stringify([
            {
              id: "legacy-partial-1",
              role: "user",
              parts: [{ type: "text", text: "the first of two" }]
            },
            {
              id: "legacy-partial-2",
              role: "user",
              parts: [{ type: "text", text: "the second of two" }]
            }
          ]),
          createdAt: now - 2_000,
          startedAt: now - 2_000
        }
      ]);
      await evictDurableObject(agent as unknown as DurableObjectStub);
      const restarted = await freshAgent(name);
      await vi.waitFor(
        async () =>
          expect(await restarted.hasLegacySubmissionTableForTest()).toBe(false),
        { timeout: 10_000, interval: 20 }
      );

      await expect(settled(restarted, "legacy-partial")).resolves.toMatchObject(
        {
          status: "error",
          error:
            "Submission was interrupted after messages were partially applied."
        }
      );
      // Not answered again, and the second message is not stored after all.
      const stored = await restarted.getStoredMessages();
      expect(stored.map((message) => message.id)).toEqual(["legacy-partial-1"]);
    }, 30_000);

    it("keeps a row with large metadata whole, and the rows after it", async () => {
      const now = Date.now();
      const { restarted } = await restartedOver([
        {
          submissionId: "legacy-big-metadata",
          status: "completed",
          metadataJson: JSON.stringify({ schema: "x".repeat(110_000) }),
          createdAt: now - 2_000,
          completedAt: now - 1_900
        },
        {
          submissionId: "legacy-keyed",
          status: "completed",
          idempotencyKey: "order-123",
          createdAt: now - 1_000,
          completedAt: now - 900
        }
      ]);
      await expect(
        restarted.testSubmitMessages("retry", { idempotencyKey: "order-123" })
      ).resolves.toMatchObject({
        accepted: false,
        submissionId: "legacy-keyed"
      });
      const big = await restarted.inspectSubmissionForTest(
        "legacy-big-metadata"
      );
      expect(String(big?.metadata?.schema).length).toBe(110_000);
    }, 30_000);
  });

  it("lists nothing for an empty status filter", async () => {
    const agent = await freshAgent();
    await agent.testSubmitMessages("one");
    await expect(agent.listSubmissionsForTest({ status: [] })).resolves.toEqual(
      []
    );
  });

  it("drains pending submissions after a previous turn reset", async () => {
    const agent = await freshAgent();
    await agent.resetTurnStateForTest();
    await agent.insertSubmissionForTest({
      submissionId: "sub-after-reset"
    });

    await agent.drainSubmissionsForTest();

    await expect(
      agent.inspectSubmissionForTest("sub-after-reset")
    ).resolves.toMatchObject({
      status: "completed"
    });
  });

  // The same through public steps: a continuation extends a
  // stored reply, the app deletes that reply while the continuation streams,
  // and a real reset cuts the continuation off. The recovery does not bring
  // the deleted reply back.
  it("does not bring back a reply the app deleted while its continuation streamed, after a reset", async () => {
    const name = crypto.randomUUID();
    const agent = await freshAgent(name);
    await agent.addMessagesForTest([
      {
        id: "u-leaf",
        role: "user",
        parts: [{ type: "text", text: "question" }]
      },
      {
        id: "leaf-deleted",
        role: "assistant",
        parts: [{ type: "text", text: "the earlier answer" }]
      }
    ]);
    await agent.setDelayedChunkResponse(["continued ", "more "], 10);
    await agent.holdChunksAfterForTest(1);
    void agent.testContinueLastTurn().catch(() => {});
    await chunkStreamHeld(agent);
    await agent.deleteMessagesForTest(["leaf-deleted"]);
    await agent.resetIsolateForTest().catch(() => {});
    const restarted = await freshAgent(name);
    await tasksIdle(restarted);

    const stored = await restarted.getStoredMessages();
    expect(stored.map((message) => message.id)).not.toContain("leaf-deleted");
    expect(JSON.stringify(stored)).not.toContain("the earlier answer");
    expect(stored.filter((message) => message.role === "user")).toHaveLength(1);
  }, 30_000);

  it("stores error status and message when turn setup throws", async () => {
    const agent = await freshAgent();
    await agent.setThrowingStreamError("boom");

    const accepted = await agent.testSubmitMessages("explode", {
      submissionId: "sub-error"
    });

    const failed = await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "error"
    );

    expect(failed.error).toBe("boom");
  });

  it("stores error status and message when an in-band stream error occurs", async () => {
    const agent = await freshAgent();
    await agent.setInBandStreamErrorResponse("submission in-band failure");

    const accepted = await agent.testSubmitMessages("in-band failure", {
      submissionId: "sub-inband-error"
    });

    const failed = await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "error"
    );

    expect(failed.error).toBe("submission in-band failure");
  });

  it("lists and deletes terminal submissions", async () => {
    const agent = await freshAgent();
    const accepted = await agent.testSubmitMessages("cleanup", {
      submissionId: "sub-cleanup"
    });

    await waitForSubmission(
      agent,
      accepted.submissionId,
      (submission) => submission.status === "completed"
    );

    const completed = await agent.listSubmissionsForTest({
      status: "completed"
    });
    expect(completed.map((submission) => submission.submissionId)).toContain(
      accepted.submissionId
    );

    await expect(
      agent.deleteSubmissionForTest(accepted.submissionId)
    ).resolves.toBe(true);
    await expect(
      agent.inspectSubmissionForTest(accepted.submissionId)
    ).resolves.toBeNull();
  });

  it("bulk deletes terminal submissions by status", async () => {
    const agent = await freshAgent();
    const first = await agent.testSubmitMessages("cleanup one");
    const second = await agent.testSubmitMessages("cleanup two");

    await waitForSubmission(agent, first.submissionId, (submission) =>
      terminalStatuses.has(submission.status)
    );
    await waitForSubmission(agent, second.submissionId, (submission) =>
      terminalStatuses.has(submission.status)
    );

    const deleted = await agent.deleteSubmissionsForTest({
      status: "completed",
      limit: 10
    });

    expect(deleted).toBe(2);
    await expect(
      agent.inspectSubmissionForTest(first.submissionId)
    ).resolves.toBeNull();
    await expect(
      agent.inspectSubmissionForTest(second.submissionId)
    ).resolves.toBeNull();
  });

  it("bulk deletes matches that lie past a page of submissions that do not match", async () => {
    const agent = await freshAgent();
    await agent.setThrowingStreamError("boom");
    const failed = await agent.testSubmitMessages("explode", {
      submissionId: "sub-page-error"
    });
    await waitForSubmission(
      agent,
      failed.submissionId,
      (submission) => submission.status === "error"
    );
    await agent.setThrowingStreamError(null);
    // Two completed ones after it, then one more error: with a limit of
    // one, a first page holds the earlier error only; a later call must
    // still find the second error behind the completed ones.
    for (const id of ["sub-page-ok-1", "sub-page-ok-2"]) {
      const ok = await agent.testSubmitMessages(id, { submissionId: id });
      await waitForSubmission(agent, ok.submissionId, (submission) =>
        terminalStatuses.has(submission.status)
      );
    }
    await agent.setThrowingStreamError("boom again");
    const later = await agent.testSubmitMessages("explode again", {
      submissionId: "sub-page-error-2"
    });
    await waitForSubmission(
      agent,
      later.submissionId,
      (submission) => submission.status === "error"
    );

    expect(
      await agent.deleteSubmissionsForTest({ status: "error", limit: 1 })
    ).toBe(1);
    expect(
      await agent.deleteSubmissionsForTest({ status: "error", limit: 1 })
    ).toBe(1);
    await expect(
      agent.inspectSubmissionForTest("sub-page-error-2")
    ).resolves.toBeNull();
    await expect(
      agent.inspectSubmissionForTest("sub-page-ok-1")
    ).resolves.toMatchObject({ status: "completed" });
  });

  it("does not delete pending or missing submissions", async () => {
    const agent = await freshAgent();
    await agent.insertSubmissionForTest({
      submissionId: "sub-delete-pending",
      status: "pending"
    });

    await expect(
      agent.deleteSubmissionForTest("sub-delete-pending")
    ).resolves.toBe(false);
    await expect(
      agent.deleteSubmissionForTest("sub-delete-missing")
    ).resolves.toBe(false);
  });
});
