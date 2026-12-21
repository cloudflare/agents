import {
  createChatFiberSnapshot,
  wrapChatFiberSnapshot,
  type ChatRecoveryContext,
  type ChatRecoveryOptions
} from "agents/chat";
import type { LanguageModel, UIMessage } from "ai";
import { migrateReleasedSubmissions } from "../../release-submissions";
import { Think } from "../../think";
import { createMockModel } from "./think-session";

/**
 * What this isolate logged about a queued callback it does not have: the
 * method think 0.24 queued its pending submissions to.
 */
const missingCallbackLogs: string[] = [];
const logError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  const text = args.map(String).join(" ");
  if (text.includes("_cfRunSubmission")) missingCallbackLogs.push(text);
  logError(...args);
};

const user = (id: string, text: string) =>
  ({ id, role: "user", parts: [{ type: "text", text }] }) as UIMessage;

/**
 * An agent upgraded over the submissions think@0.24.0 kept in its
 * `cf_think_submissions` table.
 */
export class ThinkUpgradeSubmissionsAgent extends Think {
  override getModel(): LanguageModel {
    return createMockModel("upgraded answer");
  }

  protected override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<unknown[]>("test:recoveries") ?? [];
    seen.push(ctx.recoveryData);
    kv.put("test:recoveries", seen);
    if (kv.get("test:at-start") === "decline") return { continue: false };
    return {};
  }

  /** The fibers still open: the release's own rows, and carried runs. */
  async openFibersForTest(): Promise<number> {
    const sql = this.ctx.storage.sql;
    const legacy =
      sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cf_agents_runs'"
        )
        .toArray().length > 0
        ? sql
            .exec("SELECT id FROM cf_agents_runs WHERE completed_at IS NULL")
            .toArray().length
        : 0;
    return (
      legacy +
      this.tasks.peekList({
        definition: "__cf_fiber",
        status: ["pending", "running"]
      }).length
    );
  }

  /** A new submission, run to its end: every turn queued before it ran. */
  /** The same count for a regenerate of the chat's last question. */
  async walksDuringRegenerateForTest(): Promise<number> {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    let walks = 0;
    sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
      if (
        /WITH RECURSIVE walk|SELECT id, content, content_chunks/.test(query)
      ) {
        walks++;
      }
      return exec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      const receipt = await this.harness.session().regenerate();
      await this.harness.session().wait(receipt.operationId);
    } finally {
      sql.exec = exec;
    }
    return walks;
  }

  /**
   * A turn, counted: how many statements walked the stored path or loaded
   * stored messages in bulk while it ran.
   */
  async walksDuringTurnForTest(text: string): Promise<number> {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    let walks = 0;
    sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
      if (
        /WITH RECURSIVE walk|SELECT id, content, content_chunks/.test(query)
      ) {
        walks++;
      }
      return exec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      await this.submitAndWaitForTest(text);
    } finally {
      sql.exec = exec;
    }
    return walks;
  }

  async submitAndWaitForTest(text: string): Promise<string> {
    const { submissionId } = await this.submitMessages([
      user(`u-${crypto.randomUUID()}`, text)
    ]);
    return (await this.waitForSubmission(submissionId))?.status ?? "none";
  }

  /** What the next start does to the running submission, before it runs. */
  async atNextStartForTest(what: "stop" | "decline"): Promise<void> {
    this.ctx.storage.kv.put("test:at-start", what);
  }

  /** Set by `onStart`: what an app's hooks find once it has started. */
  #started = false;

  override async onStart(): Promise<void> {
    this.#started = true;
    const kv = this.ctx.storage.kv;
    if (kv.get("test:at-start") !== "stop") return;
    kv.delete("test:at-start");
    await this.cancelSubmission("s-running", "stopped at start");
  }

  override onChatResponse(result: { requestId: string; status: string }): void {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<string[]>("test:responses") ?? [];
    seen.push(
      `${result.requestId}:${result.status}${(result as { recovered?: boolean }).recovered ? ":recovered" : ""}`
    );
    kv.put("test:responses", seen);
  }

  protected override onSubmissionStatus(submission: {
    submissionId: string;
    status: string;
  }): void {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<string[]>("test:statuses") ?? [];
    seen.push(`${submission.submissionId}:${submission.status}`);
    kv.put("test:statuses", seen);
    // A status told before the app's `onStart` ran.
    if (!this.#started) {
      kv.put("test:statuses-before-start", [
        ...(kv.get<string[]>("test:statuses-before-start") ?? []),
        `${submission.submissionId}:${submission.status}`
      ]);
    }
  }

  statusesBeforeStartForTest(): string[] {
    return this.ctx.storage.kv.get("test:statuses-before-start") ?? [];
  }

  override async sendWorkflowEvent(
    workflowName: string,
    workflowId: string,
    event: { type: string; payload?: unknown }
  ): Promise<void> {
    const kv = this.ctx.storage.kv;
    kv.put("test:workflow-events", [
      ...(kv.get<unknown[]>("test:workflow-events") ?? []),
      // With the workflow it was sent to.
      { ...event, to: `${workflowName}/${workflowId}` }
    ]);
  }

  /** The events sent to workflows, across restarts. */
  workflowEventsForTest(): unknown[] {
    return this.ctx.storage.kv.get("test:workflow-events") ?? [];
  }

  /** Every `onSubmissionStatus` call, across restarts. */
  async statusesForTest(): Promise<string[]> {
    return this.ctx.storage.kv.get("test:statuses") ?? [];
  }

  async responsesForTest(): Promise<string[]> {
    return this.ctx.storage.kv.get("test:responses") ?? [];
  }

  async recoveriesForTest(): Promise<unknown[]> {
    return this.ctx.storage.kv.get("test:recoveries") ?? [];
  }

  /** The submissions table as think 0.24 made it, when it is not there. */
  #releasedSubmissionsTable(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_think_submissions (
        submission_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        request_id TEXT,
        stream_id TEXT,
        status TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        metadata_json TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        messages_applied_at INTEGER,
        started_at INTEGER,
        completed_at INTEGER,
        result_status TEXT,
        output_json TEXT,
        message_id TEXT
      )`);
    sql.exec(`
      CREATE INDEX IF NOT EXISTS cf_think_submissions_status_created_idx
      ON cf_think_submissions (status, created_at, submission_id)`);
  }

  /**
   * Leave the table, its indexes and rows as think@0.24.0 (8d8acd0dd) wrote
   * them: one completed with a key and metadata, one failed, one cancelled,
   * one still pending with the queue item the release ran it from, and one
   * running with its turn's run. Then the isolate ends.
   */
  async leaveReleasedSubmissionsForTest(
    as:
      | "task"
      | "legacy-fiber"
      | "legacy-fiber-retried"
      | "carried-fiber"
      | "legacy-fiber-oversized"
      | "task-retried"
      | "not-applied"
      | "no-turn"
      | "no-queue-item"
      | "legacy-fiber-oversized-alone"
      | "task-finished"
      | "task-finished-error"
      | "legacy-fiber-finished"
      | "settled-oversized"
      | "again"
      | "again-queued"
      | "stray-fiber" = "task"
  ): Promise<void> {
    const sql = this.ctx.storage.sql;
    // The release's schema version key, which it writes at every start:
    // this version reads the release's tables only when it finds it.
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    this.#releasedSubmissionsTable();
    const now = Date.now();
    const insert = (row: {
      id: string;
      key: string | null;
      status: string;
      text: string;
      metadata: string | null;
      error: string | null;
      ago: number;
      applied: boolean;
      settled: boolean;
      resultStatus: string | null;
      messageId: string | null;
      /** The structured answer the release kept with the row. */
      output?: string;
    }) =>
      sql.exec(
        // Over a row a start kept: the `again` seed puts the release's
        // rows back as they were, open ones included.
        `INSERT OR REPLACE INTO cf_think_submissions (
           submission_id, idempotency_key, request_id, stream_id, status,
           messages_json, metadata_json, error_message, created_at,
           messages_applied_at, started_at, completed_at, result_status,
           output_json, message_id
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.key,
        // The release's own recovery renames a running submission's turn.
        row.id === "s-running" &&
          (as === "legacy-fiber-retried" || as === "task-retried")
          ? "r-retry"
          : row.id,
        row.status,
        JSON.stringify([user(`u-${row.id}`, row.text)]),
        row.metadata,
        row.error,
        now - row.ago,
        row.applied ? now - row.ago + 10 : null,
        row.applied ? now - row.ago + 5 : null,
        row.settled ? now - row.ago + 50 : null,
        row.resultStatus,
        row.output ?? null,
        row.messageId
      );
    // The completed one's question and reply are in the transcript.
    // `again`: the rows only, as a start leaves them when it is cut off
    // after it carried them and before it deleted them.
    // `again-queued`: with the item the release queued to run the pending
    // one and the turn it was running the other in still there too (the
    // start was cut off before it removed them).
    const again = as === "again" || as === "again-queued";
    if (!again) {
      await this.session.appendMessage(user("u-s-done", "an old question"));
      await this.session.appendMessage({
        id: "a-s-done",
        role: "assistant",
        parts: [{ type: "text", text: "an old answer" }]
      } as UIMessage);
    }
    insert({
      id: "s-done",
      key: "order-1",
      status: "completed",
      text: "an old question",
      // `settled-oversized`: over what a run's metadata may hold.
      metadata:
        as === "settled-oversized"
          ? JSON.stringify({ kind: "report", blob: "x".repeat(1_950_000) })
          : JSON.stringify({ kind: "report" }),
      error: null,
      ago: 5_000,
      applied: true,
      settled: true,
      resultStatus: "completed",
      messageId: "a-s-done"
    });
    insert({
      id: "s-error",
      key: null,
      status: "error",
      text: "a failed question",
      metadata: null,
      error: "boom",
      ago: 4_000,
      applied: true,
      settled: true,
      resultStatus: null,
      messageId: null
    });
    insert({
      id: "s-aborted",
      key: null,
      status: "aborted",
      text: "a cancelled question",
      metadata: null,
      error: "user cancelled",
      ago: 3_000,
      applied: false,
      settled: true,
      resultStatus: null,
      messageId: null
    });
    // `alone`: nothing else waits when the running one's turn is taken up.
    const alone = as === "legacy-fiber-oversized-alone";
    if (!alone) {
      insert({
        id: "s-pending",
        key: "order-2",
        status: "pending",
        text: "a queued question",
        metadata: null,
        error: null,
        ago: 1_000,
        applied: false,
        settled: false,
        resultStatus: null,
        messageId: null
      });
    }
    // One whose turn was running: its messages applied, its question in
    // the transcript, and the turn's run under the release's definition.
    // Not applied: the release had not stored its question yet.
    if (as !== "not-applied" && !again) {
      await this.session.appendMessage(
        user("u-s-running", "a running question")
      );
    }
    // `finished`: the release had stored the reply and was cut off in its
    // response hook, which it kept owed under the turn's request.
    if (
      as === "task-finished" ||
      as === "task-finished-error" ||
      as === "legacy-fiber-finished"
    ) {
      await this.session.appendMessage({
        id: "a-s-running",
        role: "assistant",
        parts: [{ type: "text", text: "answered before the upgrade" }]
      } as UIMessage);
      await this.ctx.storage.put("cf_think_pending_response_hook:s-running", {
        requestId: "s-running",
        messageId: "a-s-running",
        continuation: false,
        // `error`: the model failed after it had streamed that much.
        ...(as === "task-finished-error"
          ? { status: "error", error: "the model broke" }
          : { status: "completed" })
      });
    }
    // `stray-fiber`: the running turn is a plain chat turn, not a
    // submission's: there is no row for it, only its fiber.
    if (as !== "stray-fiber") {
      insert({
        id: "s-running",
        key: "order-3",
        status: "running",
        text: "a running question",
        // Over what a run's metadata may hold: `blob` cannot be carried.
        metadata:
          as === "legacy-fiber-oversized" || alone
            ? JSON.stringify({ kind: "live", blob: "x".repeat(1_950_000) })
            : as === "task-finished" ||
                as === "task-finished-error" ||
                as === "legacy-fiber-finished"
              ? // `finished`: a workflow's prompt that asked for a
                // structured answer, and waits for the submission's end.
                JSON.stringify({
                  kind: "live",
                  __thinkWorkflowPrompt: {
                    workflow: {
                      name: "ReportWorkflow",
                      id: "wf-1",
                      stepName: "draft",
                      eventType: "draft-done"
                    },
                    output: { schema: { type: "object" } }
                  }
                })
              : JSON.stringify({ kind: "live" }),
        error: null,
        ago: 2_000,
        applied: as !== "not-applied",
        settled: false,
        resultStatus: null,
        messageId: null,
        // `finished`: its turn had ended with a structured answer, which
        // the release wrote to the row before the submission's end.
        ...((as === "task-finished" ||
          as === "task-finished-error" ||
          as === "legacy-fiber-finished") && {
          output: JSON.stringify({ draft: "the release's answer" })
        })
      });
    }
    // What the turn stashed, in the release's envelope (the plain
    // `legacy-fiber` seed has none).
    const turnRequest =
      as === "legacy-fiber-retried" || as === "task-retried"
        ? "r-retry"
        : as === "stray-fiber"
          ? "req-stray"
          : "s-running";
    const stash =
      as === "legacy-fiber" ||
      as === "task" ||
      as === "not-applied" ||
      as === "no-turn" ||
      as === "no-queue-item" ||
      as === "task-finished" ||
      as === "task-finished-error" ||
      as === "legacy-fiber-finished" ||
      as === "settled-oversized" ||
      again
        ? null
        : wrapChatFiberSnapshot(
            "__cfThinkChatFiberSnapshot",
            createChatFiberSnapshot({
              kind: "think-chat-turn",
              requestId: turnRequest,
              recoveryRootRequestId: "s-running",
              continuation: false,
              messages: []
            }),
            { job: "provider-job-1" }
          );
    if (as === "carried-fiber") {
      // The fiber as an earlier start of this version carried it: a fiber
      // run, its snapshot the run's checkpoint.
      await this.tasks.importRun({
        runId: "fiber_running",
        definition: "__cf_fiber",
        status: "running",
        attempt: 1,
        input: { name: `__cf_internal_chat_turn:${turnRequest}` },
        retain: false,
        checkpoint: { snapshot: stash as never },
        createdAt: now - 1_900,
        startedAt: now - 1_900
      });
    } else if (as.includes("fiber")) {
      // As think@0.24.0 kept a sub-agent's running turn: a row in that
      // release's fiber table. The host's schema version is put back to
      // the release's, so this version carries the table at the restart.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS cf_agents_runs (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          snapshot TEXT,
          created_at INTEGER NOT NULL,
          completed_at INTEGER,
          outcome TEXT,
          error_message TEXT
        )`);
      sql.exec(
        `INSERT INTO cf_agents_runs (id, name, snapshot, created_at)
         VALUES ('fiber-running', ?, ?, ?)`,
        `__cf_internal_chat_turn:${turnRequest}`,
        stash === null ? null : JSON.stringify(stash),
        now - 1_900
      );
      const kv = this.ctx.storage.kv;
      const versions = {
        ...kv.get<Record<string, number>>("cf_agents:schema_versions")
      };
      delete versions[" "];
      kv.put("cf_agents:schema_versions", versions);
      kv.put("cf_agents:schema_version", 14);
    } else if (
      as === "task" ||
      as === "task-retried" ||
      as === "task-finished" ||
      as === "task-finished-error" ||
      as === "no-queue-item" ||
      as === "settled-oversized" ||
      // The running one's turn is still there too.
      as === "again-queued"
    ) {
      // What the turn stashed, under its run's id, as the release kept it.
      if (stash !== null) {
        await this.ctx.storage.put(
          "__cf_chat_turn_snapshot:chat_running",
          stash
        );
      }
      await this.tasks.importRun({
        runId: "chat_running",
        definition: "__cf_internal_chat_turn",
        status: "running",
        attempt: 1,
        input: {
          requestId: turnRequest,
          continuation: false,
          nonce: "running"
        },
        metadata: { requestId: turnRequest },
        retain: false,
        createdAt: now - 1_900,
        startedAt: now - 1_900
      });
    }
    // 0.24 queued each pending submission's run under this id, to a method
    // of that release. The method stands in for the seed only: the restart
    // drops it, as the upgrade does.
    Object.defineProperty(this, "_cfRunSubmission", {
      value: () => {},
      configurable: true
    });
    // `no-queue-item`: the release's item for it is gone (it had been
    // taken off the queue when the reset came).
    if (as !== "no-queue-item" && !alone && as !== "again") {
      await this.queue(
        "_cfRunSubmission" as keyof this,
        { submissionId: "s-pending" },
        { id: "submission:s-pending" }
      );
    }
    // The isolate ends here, as the upgrade's deploy ends it: nothing of
    // the old code runs the turn again first.
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  async inspectForTest(id: string) {
    return this.inspectSubmission(id);
  }

  /** The structured answer kept with a submission's run, if any. */
  answerKeptForTest(id: string): unknown {
    const progress = this.tasks.peek(id)?.metadata?.__cf_progress as
      | { output?: unknown }
      | undefined;
    return progress?.output ?? null;
  }

  async submitAgainForTest(idempotencyKey: string) {
    const result = await this.submitMessages([user("u-again", "again")], {
      idempotencyKey
    });
    return { accepted: result.accepted, submissionId: result.submissionId };
  }

  async tableLeftForTest(): Promise<boolean> {
    return (
      this.ctx.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cf_think_submissions'"
        )
        .toArray().length > 0
    );
  }

  /**
   * The statements that write, issued by the submissions step of the
   * release migration over the release's table holding NO row and no job
   * of the release's, at a root or in a sub-agent (the flag a sub-agent's
   * storage carries).
   */
  emptyMigrationWritesForTest(facet: boolean): string[] {
    this.#releasedSubmissionsTable();
    const sql = this.ctx.storage.sql;
    const writes: string[] = [];
    const recording = {
      exec: (query: string, ...bindings: unknown[]) => {
        if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          writes.push(query.trim().split(/\s+/).slice(0, 3).join(" "));
        }
        return sql.exec(query, ...bindings);
      }
    };
    const kv = {
      get: (key: string) =>
        facet && key === "cf_agents_is_facet" ? true : undefined
    };
    // SAFETY: the step uses `sql.exec` and `kv.get` only.
    migrateReleasedSubmissions({ sql: recording, kv } as unknown as {
      sql: SqlStorage;
      kv: SyncKvStorage;
    });
    return writes;
  }

  /** What was logged, since this isolate began, about the release's callback. */
  missingCallbackLogsForTest(): string[] {
    return [...missingCallbackLogs];
  }

  /**
   * The release's table with no row in it, and the release's key: an
   * object think 0.24 ran on that never took a submission. Then the
   * isolate ends.
   */
  async leaveEmptyReleasedTableForTest(): Promise<void> {
    this.#releasedSubmissionsTable();
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /**
   * A queued item and a schedule of the release for a submission, both due
   * now, with its row: what would be tried first at the next start. Then
   * the isolate ends.
   */
  async leaveDueReleasedQueueItemForTest(end = true): Promise<void> {
    this.#releasedSubmissionsTable();
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    this.ctx.storage.sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, messages_json, created_at
       ) VALUES ('s-due', 'pending', ?, ?)`,
      JSON.stringify([user("u-due", "queued by the release")]),
      Date.now() - 5_000
    );
    Object.defineProperty(this, "_cfRunSubmission", {
      value: () => {},
      configurable: true
    });
    await this.queue(
      "_cfRunSubmission" as keyof this,
      { submissionId: "s-due" },
      { id: "submission:s-due" }
    );
    // And a schedule of the release that names the same method, due now:
    // what it left for a submission that was streaming.
    await this.schedule(
      new Date(Date.now() - 1_000),
      "_cfRunSubmission" as keyof this,
      {
        submissionId: "s-due"
      }
    );
    await this.ctx.storage.sync();
    // A sub-agent's isolate is ended by its parent.
    if (end) this.ctx.abort("test: the upgrade");
  }

  /**
   * As `leaveDueReleasedQueueItemForTest`, in this agent's sub-agent
   * `name`: a sub-agent has no alarm of its own, so its item is woken
   * through this root. The sub-agent's isolate ends with its parent's.
   */
  async leaveDueReleasedQueueItemInSubAgentForTest(
    name: string
  ): Promise<void> {
    const child = await this.subAgent(ThinkUpgradeSubmissionsAgent, name);
    await child.leaveDueReleasedQueueItemForTest(false);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /** One of the fixture's reads on this agent's sub-agent `name`, as JSON. */
  async inSubAgentForTest(
    name: string,
    method: "inspectDue" | "transcript" | "submitAfter"
  ): Promise<string> {
    const child = await this.subAgent(ThinkUpgradeSubmissionsAgent, name);
    if (method === "inspectDue") {
      return JSON.stringify((await child.inspectForTest("s-due")) ?? null);
    }
    if (method === "submitAfter") {
      return JSON.stringify(await child.submitAndWaitForTest("after"));
    }
    return JSON.stringify(await child.transcriptForTest());
  }

  /** The release's rows as they read now: id and status, oldest first. */
  async releaseRowsForTest(): Promise<string[]> {
    if (!(await this.tableLeftForTest())) return [];
    return this.ctx.storage.sql
      .exec<{ submission_id: string; status: string }>(
        "SELECT submission_id, status FROM cf_think_submissions ORDER BY created_at ASC, submission_id ASC"
      )
      .toArray()
      .map((row) => `${row.submission_id}:${row.status}`);
  }

  async deleteOneForTest(id: string): Promise<boolean> {
    return this.deleteSubmission(id);
  }

  async deleteSettledForTest(): Promise<number> {
    return this.deleteSubmissions();
  }

  /**
   * A submission this version holds open that the release was recovering
   * when the roll-forward came: its row says running under the request
   * the release's recovery renamed it to, and the release's turn for that
   * request is still open. The release's key is back. Then the isolate
   * ends.
   */
  async leaveOpenOneTheReleaseWasRecoveringForTest(): Promise<void> {
    const { submissionId } = await this.submitMessages([
      user("u-twice", "asked once")
    ]);
    const now = Date.now();
    this.#releasedSubmissionsTable();
    this.ctx.storage.sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, request_id, messages_json, created_at,
         started_at, messages_applied_at
       ) VALUES (?, 'running', 'r-renamed', ?, ?, ?, ?)`,
      submissionId,
      JSON.stringify([user("u-twice", "asked once")]),
      now - 50,
      now - 40,
      now - 40
    );
    // The release had applied the submission's messages: its question is
    // in the transcript.
    await this.session.appendMessage(user("u-twice", "asked once"));
    await this.tasks.importRun({
      runId: "chat_renamed",
      definition: "__cf_internal_chat_turn",
      status: "running",
      attempt: 1,
      input: { requestId: "r-renamed", continuation: false, nonce: "renamed" },
      metadata: { requestId: "r-renamed" },
      retain: false,
      createdAt: now - 30,
      startedAt: now - 30
    });
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    this.ctx.storage.kv.put("test:held", submissionId);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the roll-forward");
  }

  async heldForTest(): Promise<string> {
    return this.ctx.storage.kv.get<string>("test:held") ?? "";
  }

  /** The release's key is back, as after a rollback; the isolate ends. */
  async releaseRanAgainForTest(): Promise<void> {
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the roll-forward");
  }

  /** Whether the release's schema version key is still there. */
  async releaseKeyLeftForTest(): Promise<boolean> {
    return this.ctx.storage.kv.get("cf_agents:schema_version") !== undefined;
  }

  /**
   * A pending row as the release writes one, with NO sign that the release
   * ran (no version key): nothing a real object can hold, so the next
   * start must not read the table.
   */
  async leaveRowWithoutReleaseKeyForTest(): Promise<void> {
    this.#releasedSubmissionsTable();
    this.ctx.storage.sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, messages_json, created_at
       ) VALUES ('s-unseen', 'pending', ?, ?)`,
      JSON.stringify([user("u-unseen", "left by the release")]),
      Date.now()
    );
    await this.ctx.storage.sync();
    this.ctx.abort("test: a restart with no release key");
  }

  /** How many rows the release's table still holds; null with no table. */
  async rowsLeftForTest(): Promise<number | null> {
    if (!(await this.tableLeftForTest())) return null;
    return this.ctx.storage.sql
      .exec("SELECT submission_id FROM cf_think_submissions")
      .toArray().length;
  }

  /** Whether the turn the release was running a submission in is there. */
  releasedTurnLeftForTest(): boolean {
    return this.tasks.peek("chat_running") !== undefined;
  }

  async queuedItemLeftForTest(): Promise<boolean> {
    return (await this.getQueue("submission:s-pending")) !== undefined;
  }

  async transcriptForTest(): Promise<string[]> {
    return ((await this.session.getHistory()) as UIMessage[]).map(
      (message) =>
        `${message.role}: ${message.parts
          .map((part) => ("text" in part ? part.text : ""))
          .join("")}`
    );
  }
}
