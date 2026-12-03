import {
  createChatFiberSnapshot,
  createChatStreams,
  wrapChatFiberSnapshot,
  ReplyStreams,
  type ChatRecoveryContext,
  type ChatRecoveryOptions
} from "agents/chat";
import type { ChatResponseResult } from "../../think";
import type { LanguageModel, UIMessage } from "ai";
import { Think } from "../../think";
import { createMockModel } from "./think-session";

const RECOVERIES_KEY = "test:recoveries";
const RESPONSES_KEY = "test:responses";

/**
 * An agent upgraded over a chat turn think@0.24.0 was running: its Tasks
 * run under the release's definition, and the stash snapshot it kept.
 */
export class ThinkUpgradeChatTurnAgent extends Think {
  override getModel(): LanguageModel {
    // Asked to: the model streams the start of a reply and then says
    // nothing more, so the turn is still running when the isolate ends.
    if (this.ctx.storage.kv.get("test:hang-model") === true) {
      const kv = this.ctx.storage.kv;
      return {
        specificationVersion: "v3",
        provider: "test",
        modelId: "mock-hangs",
        supportedUrls: {},
        doGenerate() {
          throw new Error("doGenerate not implemented in mock");
        },
        doStream() {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ type: "text-start", id: "long" });
              controller.enqueue({
                type: "text-delta",
                id: "long",
                delta: "the long reply began; "
              });
              kv.put("test:hang-started", true);
            }
          });
          return Promise.resolve({ stream });
        }
      } as unknown as LanguageModel;
    }
    return createMockModel((call) => {
      // Each model call's request, as `role: text` lines.
      const kv = this.ctx.storage.kv;
      const seen = kv.get<string[][]>("test:prompts") ?? [];
      seen.push(
        (call.prompt ?? []).map((message) => {
          const text =
            typeof message.content === "string"
              ? message.content
              : (message.content ?? [])
                  .map((part) =>
                    part.type === "text" ? (part.text ?? "") : ""
                  )
                  .join("");
          return `${message.role}: ${text}`;
        })
      );
      kv.put("test:prompts", seen);
      return "answered after the upgrade";
    });
  }

  /** Whether this agent has a harness, as Think does. */
  #onTheHarness(): boolean {
    return "harness" in this;
  }

  async promptsForTest(): Promise<string[][]> {
    return this.ctx.storage.kv.get("test:prompts") ?? [];
  }

  /**
   * Where think@0.24.0 streamed its replies: the default Streams tables.
   * (Think streams into the harness's own.)
   */
  readonly #releasedStreams = createChatStreams();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // The stream tables as think@0.24.0 named them.
    if (this.#onTheHarness()) this.lifecycle.use(this.#releasedStreams);
  }

  protected override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<unknown[]>(RECOVERIES_KEY) ?? [];
    seen.push({ recoveryData: ctx.recoveryData, partialText: ctx.partialText });
    kv.put(RECOVERIES_KEY, seen);
    return kv.get<ChatRecoveryOptions>("test:recovery") ?? {};
  }

  /** What `onChatRecovery` answers from now on. */
  async recoverWithForTest(options: ChatRecoveryOptions): Promise<void> {
    this.ctx.storage.kv.put("test:recovery", options);
  }

  override async onChatResponse(result: ChatResponseResult): Promise<void> {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<unknown[]>(RESPONSES_KEY) ?? [];
    seen.push({
      requestId: result.requestId,
      messageId: result.message.id,
      continuation: result.continuation,
      recovered: result.recovered === true
    });
    kv.put(RESPONSES_KEY, seen);
    // Asked to: this hook call takes that long, once. The time is the
    // subject (a hook slower than the ten seconds a start waits for a
    // fiber's recovery), not a way to order the test.
    const slow = kv.get<number>("test:slow-hook");
    if (slow !== undefined) {
      kv.delete("test:slow-hook");
      await new Promise((resolve) => setTimeout(resolve, slow));
    }
    // Asked to: the isolate ends while this hook runs, once.
    if (kv.get("test:die-in-hook") === true) {
      kv.delete("test:die-in-hook");
      await this.ctx.storage.sync();
      this.ctx.abort("test: reset while the response hook runs");
    }
  }

  /** The next response hook call takes `ms`. */
  async slowNextHookForTest(ms: number): Promise<void> {
    this.ctx.storage.kv.put("test:slow-hook", ms);
  }

  /** The next response hook call ends the isolate while it runs. */
  async dieInNextHookForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:die-in-hook", true);
  }

  /** A new question, run to its end: every turn queued before it ran. */
  async askAndWaitForTest(text: string): Promise<string> {
    const { submissionId } = await this.submitMessages([
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text }]
      } as UIMessage
    ]);
    return (await this.waitForSubmission(submissionId))?.status ?? "none";
  }

  /**
   * Leave what the release left when a reset fell while a finished turn's
   * `onChatResponse` was running: the question and the whole reply stored,
   * the hook owed under its key (as `_rememberPendingResponseHook` wrote
   * it), and the turn's run still open, as a Tasks run or as a fiber. Then
   * the isolate ends.
   */
  async leaveReleasedFinishedTurnForTest(as: "task" | "fiber"): Promise<void> {
    return this.leaveReleasedChatTurnForTest(as, true);
  }

  async #storeReleasedReply(): Promise<void> {
    await this.session.appendMessage({
      id: "a-done",
      role: "assistant",
      parts: [{ type: "text", text: "answered before the upgrade" }]
    } as UIMessage);
    await this.ctx.storage.put("cf_think_pending_response_hook:req-open", {
      requestId: "req-open",
      messageId: "a-done",
      continuation: false,
      status: "completed"
    });
  }

  /** End this isolate, as an eviction or a deploy does. */
  async resetIsolateForTest(): Promise<void> {
    await this.ctx.storage.sync();
    this.ctx.abort("test reset");
  }

  /**
   * Leave what the release left when the upgrade cut a turn off in the
   * middle of its reply: the question stored, the turn's run open (a Tasks
   * run or a fiber), and the reply's stream open under its request, with
   * the text a tab was already shown. Then the isolate ends.
   */
  async leaveReleasedStreamingTurnForTest(
    /** "none": the caller left the turn itself; only the stream is left. */
    as: "task" | "fiber" | "none",
    streamed = "streamed before the upgrade; ",
    end = true
  ): Promise<void> {
    const streams = new ReplyStreams({
      streamStarted: () => {},
      streamEnded: () => {},
      originMessageIds: () => undefined,
      transaction: (fn) => this.ctx.storage.transactionSync(fn)
    });
    streams.open(
      this.#onTheHarness() ? this.#releasedStreams : this.streams,
      this.sql.bind(this)
    );
    const streamId = streams.start("req-open", { messageId: "a-partial" });
    for (const chunk of [
      { type: "start", messageId: "a-partial" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: streamed }
    ]) {
      streams.storeChunk(streamId, JSON.stringify(chunk));
    }
    streams.flushBuffer();
    if (as === "none") {
      await this.session.appendMessage({
        id: "u-open",
        role: "user",
        parts: [{ type: "text", text: "asked before the upgrade" }]
      } as UIMessage);
      await this.ctx.storage.sync();
      this.ctx.abort("test: the upgrade");
      return;
    }
    return this.leaveReleasedChatTurnForTest(as, false, 0, end);
  }

  /**
   * A reply the release was streaming to a tab, with two submissions
   * queued behind it as think@0.24.0 kept them: pending rows in
   * `cf_think_submissions` (their messages not stored yet) and the queue
   * item it ran each from. Then the isolate ends.
   */
  async leaveReleasedStreamingTurnWithQueuedSubmissionsForTest(
    as: "task" | "fiber" | "release-fiber",
    streamed: string,
    /**
     * The first one as 0.24.0 left a submission it had claimed (`running`,
     * with its request) while it still waited for the chat lane: its
     * messages not applied, no turn of its own.
     */
    firstClaimed = false,
    /**
     * The turn had stored its whole reply and only its response hook was
     * owed when the deploy came: nothing was streaming.
     */
    finished = false,
    /**
     * The submissions are history: both completed on the release, nothing
     * queued. The chat lane is idle when the start is over.
     */
    settled = false
  ): Promise<void> {
    const sql = this.ctx.storage.sql;
    // The release's schema version key, which it writes at every start:
    // this version reads the release's tables only when it finds it.
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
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
    // The release's method stands in for the seed only: the restart drops
    // it, as the upgrade does.
    Object.defineProperty(this, "_cfRunSubmission", {
      value: () => {},
      configurable: true
    });
    const now = Date.now();
    for (const n of [1, 2]) {
      const claimed = firstClaimed && n === 1;
      sql.exec(
        `INSERT INTO cf_think_submissions (
           submission_id, status, request_id, started_at, messages_json,
           created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
        `s-queued-${n}`,
        settled ? "completed" : claimed ? "running" : "pending",
        claimed ? "req-claimed" : null,
        claimed || settled ? now - 500 : null,
        JSON.stringify([
          {
            id: `u-submitted-${n}`,
            role: "user",
            parts: [{ type: "text", text: `submitted ${n}` }]
          }
        ]),
        now - 1_000 + n
      );
      if (settled) {
        sql.exec(
          `UPDATE cf_think_submissions
           SET completed_at = ?, messages_applied_at = ?
           WHERE submission_id = ?`,
          now - 400,
          now - 500,
          `s-queued-${n}`
        );
      }
      // A settled one has no item. A claimed one's item is still in the
      // job table, marked running: the release's method had not returned.
      if (settled) continue;
      await this.queue(
        "_cfRunSubmission" as keyof this,
        { submissionId: `s-queued-${n}` },
        { id: `submission:s-queued-${n}` }
      );
      if (claimed) {
        sql.exec(
          "UPDATE cf_agents_jobs SET running = 1, execution_started_at = ?, time = ? WHERE id = ?",
          now - 500,
          now - 500,
          `submission:s-queued-${n}`
        );
      }
    }
    if (as !== "release-fiber") {
      return finished
        ? this.leaveReleasedChatTurnForTest(as, true)
        : this.leaveReleasedStreamingTurnForTest(as, streamed);
    }
    // As think@0.24.0 kept a sub-agent's running turn: a row in that
    // release's own fiber table, which this version carries at the
    // restart (the host's schema version is put back to the release's).
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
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
       VALUES ('fiber-running', '__cf_internal_chat_turn:req-open', ?, ?)`,
      JSON.stringify(
        wrapChatFiberSnapshot(
          "__cfThinkChatFiberSnapshot",
          createChatFiberSnapshot({
            kind: "think-chat-turn",
            requestId: "req-open",
            recoveryRootRequestId: "req-open",
            continuation: false,
            messages: [question]
          }),
          { note: "stashed before the upgrade" }
        )
      ),
      now - 2_000
    );
    const kv = this.ctx.storage.kv;
    const versions = {
      ...kv.get<Record<string, number>>("cf_agents:schema_versions")
    };
    delete versions[" "];
    kv.put("cf_agents:schema_versions", versions);
    kv.put("cf_agents:schema_version", 14);
    if (finished) {
      await this.session.appendMessage(question);
      await this.#storeReleasedReply();
      await this.ctx.storage.sync();
      this.ctx.abort("test: the upgrade");
      return;
    }
    return this.leaveReleasedStreamingTurnForTest("none", streamed);
  }

  /**
   * Leave what think@0.24.0 left while a tab's request waited out a retry
   * (the model's call failed with an error it retries after a backoff):
   * the question stored, no turn running, and the recovery job it queued
   * for the retry (a Tasks run of its recovery definition, with the data
   * `scheduleRecovery` wrote). Then the isolate ends.
   */
  async leaveReleasedBackoffForTest(): Promise<void> {
    await this.session.appendMessage({
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage);
    // The release's own Tasks tables (agents 0.34.0 `tasks/store.ts`), and
    // its recovery job in them as it left one in its backoff: the run
    // `waiting` on the sleep. This version carries the release's open runs
    // from that table at its next start.
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_agents_task_runs (
        run_id TEXT PRIMARY KEY,
        definition TEXT NOT NULL,
        input TEXT,
        state TEXT NOT NULL CHECK (state IN (
          'pending', 'running', 'waiting',
          'completed', 'failed', 'cancelled'
        )),
        result TEXT,
        error_name TEXT,
        error_message TEXT,
        status_message TEXT,
        metadata TEXT,
        idempotency_key TEXT UNIQUE,
        retain INTEGER NOT NULL DEFAULT 1,
        attempt INTEGER NOT NULL DEFAULT 0,
        generation TEXT,
        next_at INTEGER,
        wait_reason TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        cancel_reason TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        settled_at INTEGER
      ) WITHOUT ROWID`);
    sql.exec(`
      CREATE INDEX IF NOT EXISTS cf_agents_task_runs_definition
      ON cf_agents_task_runs (definition, created_at)`);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_agents_task_steps (
        run_id TEXT NOT NULL,
        step_name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('do', 'sleep')),
        state TEXT NOT NULL CHECK (state IN (
          'running', 'waiting', 'completed', 'failed'
        )),
        result TEXT,
        error_name TEXT,
        error_message TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        PRIMARY KEY (run_id, step_name)
      ) WITHOUT ROWID`);
    await this.ctx.storage.put("cf_agents:tasks_schema_version", 1);
    const runId = `chatrec_${crypto.randomUUID()}`;
    const now = Date.now();
    const data = {
      targetUserId: "u-open",
      originalRequestId: "req-open",
      incidentId: "incident-backoff",
      lastBody: null,
      lastClientTools: null
    };
    sql.exec(
      `INSERT INTO cf_agents_task_runs
         (run_id, definition, input, state, metadata, idempotency_key,
          retain, attempt, generation, next_at, wait_reason, created_at,
          started_at, updated_at)
       VALUES (?, '__cf_internal_chat_recovery', ?, 'waiting', ?, ?, 0, 1,
               NULL, ?, 'sleep', ?, ?, ?)`,
      runId,
      JSON.stringify({ callback: "_chatRecoveryRetry", data, delaySeconds: 1 }),
      JSON.stringify({
        callback: "_chatRecoveryRetry",
        incidentId: data.incidentId
      }),
      `chat-recovery:_chatRecoveryRetry:${data.incidentId}`,
      now + 1_000,
      now - 1_000,
      now - 1_000,
      now - 1_000
    );
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /**
   * A submission this version holds open that the release was STREAMING
   * when the roll-forward came: during the rollback the release took it
   * up (its row says running, under the turn's request), stored its
   * question and streamed part of the reply. The release's key is back.
   * Then the isolate ends.
   */
  async leaveOpenSubmissionTheReleaseWasStreamingForTest(
    streamed: string,
    /**
     * "finished": the release had stored the whole reply and only its
     * response hook was owed. "queue": another submission waits behind
     * this one here.
     */
    shape:
      | "streaming"
      | "finished"
      | "finished-workflow"
      | "queue"
      /** A reply of this version's own, cut off part way, is ahead of it. */
      | "behind-a-cut-reply" = "streaming",
    /** How the release kept its turn: a sub-agent's is a fiber. */
    turn: "task" | "fiber" = "task"
  ): Promise<void> {
    if (shape === "behind-a-cut-reply") {
      // This version's own long reply, streaming and not finished.
      this.ctx.storage.kv.put("test:hang-model", true);
      await this.submitMessages([
        {
          id: "u-long",
          role: "user",
          parts: [{ type: "text", text: "a long question" }]
        } as UIMessage
      ]);
      while (this.ctx.storage.kv.get("test:hang-started") !== true) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      this.ctx.storage.kv.delete("test:hang-model");
    }
    // What the release left of its turn: the question, the streamed part
    // (or the whole reply and the owed hook), the turn's run and stash.
    if (shape === "finished" || shape === "finished-workflow") {
      await this.leaveReleasedChatTurnForTest(turn, true, 0, false);
    } else {
      await this.leaveReleasedStreamingTurnForTest(turn, streamed, false);
    }
    const sql = this.ctx.storage.sql;
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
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
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    // A workflow's prompt that asks for a structured answer: the release
    // kept the answer with its row when the turn ended.
    const metadata =
      shape === "finished-workflow"
        ? {
            __thinkWorkflowPrompt: {
              workflow: {
                name: "ReportWorkflow",
                id: "wf-1",
                stepName: "draft",
                eventType: "draft-done"
              },
              output: { schema: { type: "object" } }
            }
          }
        : undefined;
    // This version's own copy of it, still waiting to run.
    const { submissionId } = await this.submitMessages(
      [question],
      metadata && { metadata }
    );
    const now = Date.now();
    sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, request_id, messages_json, created_at,
         started_at, messages_applied_at, metadata_json, result_status,
         output_json
       ) VALUES (?, 'running', 'req-open', ?, ?, ?, ?, ?, ?, ?)`,
      submissionId,
      JSON.stringify([question]),
      now - 3_000,
      now - 2_000,
      now - 2_000,
      metadata ? JSON.stringify(metadata) : null,
      metadata ? "completed" : null,
      metadata ? JSON.stringify({ draft: "the release's answer" }) : null
    );
    this.ctx.storage.kv.put("test:held", submissionId);
    if (shape !== "finished" && shape !== "finished-workflow") {
      // The release was running it from its queue item, which stays in
      // the job table, marked running, until the release's method returns:
      // it is still there at the roll-forward.
      Object.defineProperty(this, "_cfRunSubmission", {
        value: () => {},
        configurable: true
      });
      await this.queue(
        "_cfRunSubmission" as keyof this,
        { submissionId },
        { id: `submission:${submissionId}` }
      );
      sql.exec(
        "UPDATE cf_agents_jobs SET running = 1, execution_started_at = ?, time = ? WHERE id = ?",
        now - 2_000,
        now - 2_000,
        `submission:${submissionId}`
      );
    }
    if (shape === "queue") {
      await this.submitMessages([
        {
          id: "u-behind",
          role: "user",
          parts: [{ type: "text", text: "queued behind it" }]
        } as UIMessage
      ]);
    }
    await this.ctx.storage.sync();
    this.ctx.abort("test: the roll-forward");
  }

  protected override onSubmissionStatus(submission: {
    submissionId: string;
    status: string;
  }): void {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<string[]>("test:statuses") ?? [];
    seen.push(`${submission.submissionId}:${submission.status}`);
    kv.put("test:statuses", seen);
  }

  override async sendWorkflowEvent(
    _workflowName: string,
    _workflowId: string,
    event: { type: string; payload?: unknown }
  ): Promise<void> {
    const kv = this.ctx.storage.kv;
    kv.put("test:workflow-events", [
      ...(kv.get<unknown[]>("test:workflow-events") ?? []),
      event
    ]);
  }

  /**
   * A submission that waits behind a reply still streaming, holding what
   * the release's turn of it stashed, is cancelled before its turn comes.
   * Whether the stash is still kept afterwards.
   */
  async stashKeptAfterCancelForTest(): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    // The release ran on this object: its table is there.
    this.ctx.storage.sql.exec(`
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
    kv.put("test:hang-model", true);
    const message = (id: string) =>
      ({
        id,
        role: "user",
        parts: [{ type: "text", text: id }]
      }) as UIMessage;
    await this.submitMessages([message("u-ahead")]);
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const { submissionId } = await this.submitMessages([message("u-waits")]);
    const key = `cf_think_released_stash:${submissionId}`;
    kv.put(key, { note: "stashed on the release" });
    await this.cancelSubmission(submissionId);
    return kv.get(key) !== undefined;
  }

  /**
   * A submission that waits here, holding what the release's turn of it
   * stashed, which the release then ended during another rollback: its row
   * says completed, and the release's key is back. Then the isolate ends.
   */
  async leaveStashedSubmissionTheReleaseEndedForTest(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const sql = this.ctx.storage.sql;
    kv.put("test:hang-model", true);
    const message = (id: string) =>
      ({
        id,
        role: "user",
        parts: [{ type: "text", text: id }]
      }) as UIMessage;
    await this.submitMessages([message("u-ahead")]);
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    kv.delete("test:hang-model");
    const waits = message("u-waits");
    const { submissionId } = await this.submitMessages([waits]);
    kv.put(`cf_think_released_stash:${submissionId}`, { note: "stashed" });
    kv.put("test:held", submissionId);
    kv.put("cf_agents:schema_version", 14);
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
    const now = Date.now();
    sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, messages_json, created_at, started_at,
         messages_applied_at, completed_at
       ) VALUES (?, 'completed', ?, ?, ?, ?, ?)`,
      submissionId,
      JSON.stringify([waits]),
      now - 3_000,
      now - 2_000,
      now - 2_000,
      now - 1_000
    );
    await this.ctx.storage.sync();
    this.ctx.abort("test: the roll-forward");
  }

  /** Whether what the release's turn of `id` had stashed is still kept. */
  async stashKeptForTest(id: string): Promise<boolean> {
    return (
      this.ctx.storage.kv.get(`cf_think_released_stash:${id}`) !== undefined
    );
  }

  /**
   * A submission carried from the release (its row there says pending)
   * that this version is RUNNING when a rollback comes; the release's key
   * is back, as after it ran. Then the isolate ends.
   */
  async leaveSubmissionRunningHereForTest(): Promise<void> {
    const kv = this.ctx.storage.kv;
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
    const question = {
      id: "u-running",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    const submissionId = "s-running-here";
    sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, messages_json, created_at
       ) VALUES (?, 'pending', ?, ?)`,
      submissionId,
      JSON.stringify([question]),
      Date.now() - 3_000
    );
    kv.put("test:hang-model", true);
    await this.submitMessages([question], { submissionId });
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    kv.delete("test:hang-model");
    kv.put("test:held", submissionId);
    kv.put(
      "test:during",
      (await this.releasedRowForTest(submissionId))?.status ?? null
    );
    kv.put("cf_agents:schema_version", 14);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the rollback and the roll-forward");
  }

  /** What the release's row said while the submission ran here. */
  async duringForTest(): Promise<string | null> {
    return this.ctx.storage.kv.get("test:during") ?? null;
  }

  /**
   * Two cut turns due at one start: a reply of this version's own that a
   * rollback cut part way, and after it a turn the release began during
   * the rollback and was streaming when the roll-forward came.
   */
  async leaveOwnCutTurnThenReleasedTurnForTest(
    streamed: string
  ): Promise<void> {
    const kv = this.ctx.storage.kv;
    kv.put("test:hang-model", true);
    await this.submitMessages(
      [
        {
          id: "u-own",
          role: "user",
          parts: [{ type: "text", text: "asked of this version" }]
        } as UIMessage
      ],
      { submissionId: "s-own" }
    );
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    kv.delete("test:hang-model");
    // The release ran: its schema version key is back.
    kv.put("cf_agents:schema_version", 14);
    await this.leaveReleasedStreamingTurnForTest("task", streamed);
  }

  /**
   * A reply of this version's own, cut part way by a rollback; on the
   * release the user then asked again and was answered (a whole exchange,
   * nothing left to carry). The release's key is back.
   */
  async leaveOwnCutTurnThenAnAnsweredExchangeForTest(
    /** Notes stored after that exchange (an app's batch of records). */
    notes = 0
  ): Promise<void> {
    const kv = this.ctx.storage.kv;
    kv.put("test:hang-model", true);
    await this.submitMessages(
      [
        {
          id: "u-own",
          role: "user",
          parts: [{ type: "text", text: "asked of this version" }]
        } as UIMessage
      ],
      { submissionId: "s-own" }
    );
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    kv.delete("test:hang-model");
    await this.session.appendMessage({
      id: "u-release",
      role: "user",
      parts: [{ type: "text", text: "asked on the release" }]
    } as never);
    await this.session.appendMessage({
      id: "a-release",
      role: "assistant",
      parts: [{ type: "text", text: "answered on the release" }]
    } as never);
    for (let n = 0; n < notes; n++) {
      await this.session.appendMessage({
        id: `note-${n}`,
        role: "system",
        parts: [{ type: "text", text: `note ${n}` }]
      } as never);
    }
    kv.put("cf_agents:schema_version", 14);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the rollback and the roll-forward");
  }

  /**
   * A reply of this version's own, cut part way by a rollback; on the
   * release the user then made a submission and stopped it before any
   * reply: its question is stored, its row says aborted.
   */
  async leaveOwnCutTurnThenAStoppedSubmissionForTest(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const sql = this.ctx.storage.sql;
    kv.put("test:hang-model", true);
    await this.submitMessages(
      [
        {
          id: "u-own",
          role: "user",
          parts: [{ type: "text", text: "asked of this version" }]
        } as UIMessage
      ],
      { submissionId: "s-own" }
    );
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    kv.delete("test:hang-model");
    const question = {
      id: "u-stopped",
      role: "user",
      parts: [{ type: "text", text: "asked on the release, then stopped" }]
    } as UIMessage;
    await this.session.appendMessage(question as never);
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
    const now = Date.now();
    sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, messages_json, created_at, started_at,
         messages_applied_at, completed_at
       ) VALUES ('s-stopped', 'aborted', ?, ?, ?, ?, ?)`,
      JSON.stringify([question]),
      now - 3_000,
      now - 2_000,
      now - 2_000,
      now - 1_000
    );
    kv.put("cf_agents:schema_version", 14);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the rollback and the roll-forward");
  }

  /**
   * A reply of this version's own, cut part way, after whose question the
   * APP stored a message of its own (a note, as a tool or a hook may); the
   * release's key is back, as after a rollback in which nobody wrote.
   */
  async leaveOwnCutTurnWithAnAppMessageForTest(): Promise<void> {
    const kv = this.ctx.storage.kv;
    kv.put("test:hang-model", true);
    await this.submitMessages(
      [
        {
          id: "u-own",
          role: "user",
          parts: [{ type: "text", text: "asked of this version" }]
        } as UIMessage
      ],
      { submissionId: "s-own" }
    );
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    kv.delete("test:hang-model");
    // In the user's role, as background context from a tool is.
    await this.session.appendMessage({
      id: "u-note",
      role: "user",
      parts: [{ type: "text", text: "a note the app stored" }]
    } as never);
    kv.put("cf_agents:schema_version", 14);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the rollback and the roll-forward");
  }

  /**
   * A submission the release was streaming at the upgrade, carried here
   * behind a turn of this version's own that does not end (so the carried
   * one is held, not yet attempted). Then the isolate ends.
   */
  async leaveReleasedStreamingSubmissionBehindOwnTurnForTest(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const sql = this.ctx.storage.sql;
    // The model keeps saying nothing after the restart too.
    kv.put("test:hang-model", true);
    await this.submitMessages([
      {
        id: "u-own",
        role: "user",
        parts: [{ type: "text", text: "asked of this version" }]
      } as UIMessage
    ]);
    while (kv.get("test:hang-started") !== true) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    kv.delete("test:hang-started");
    await this.leaveReleasedStreamingTurnForTest(
      "task",
      "the release said; ",
      false
    );
    kv.put("cf_agents:schema_version", 14);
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
    const now = Date.now();
    sql.exec(
      `INSERT INTO cf_think_submissions (
         submission_id, status, request_id, messages_json, created_at,
         started_at, messages_applied_at
       ) VALUES ('s-streaming', 'running', 'req-open', ?, ?, ?, ?)`,
      JSON.stringify([
        {
          id: "u-open",
          role: "user",
          parts: [{ type: "text", text: "asked before the upgrade" }]
        }
      ]),
      now - 3_000,
      now - 2_000,
      now - 2_000
    );
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /** Whether the model that says nothing has been asked since the flag was cleared. */
  async hangStartedForTest(): Promise<boolean> {
    return this.ctx.storage.kv.get("test:hang-started") === true;
  }

  /** The ids of the jobs in the job table. */
  async jobIdsForTest(): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM cf_agents_jobs")
      .toArray()
      .map((row) => row.id);
  }

  /** The release's row of a submission, as the release would read it. */
  async releasedRowForTest(
    id: string
  ): Promise<{ status: string; request_id: string | null } | null> {
    const [row] = this.ctx.storage.sql
      .exec<{ status: string; request_id: string | null }>(
        "SELECT status, request_id FROM cf_think_submissions WHERE submission_id = ?",
        id
      )
      .toArray();
    return row ?? null;
  }

  async workflowEventsForTest(): Promise<unknown[]> {
    return this.ctx.storage.kv.get("test:workflow-events") ?? [];
  }

  async statusesForTest(): Promise<string[]> {
    return this.ctx.storage.kv.get("test:statuses") ?? [];
  }

  async heldForTest(): Promise<string> {
    return this.ctx.storage.kv.get<string>("test:held") ?? "";
  }

  async inspectForTest(id: string) {
    return this.inspectSubmission(id);
  }

  async repliesForTest(): Promise<{ id: string; text: string }[]> {
    return ((await this.session.getHistory()) as UIMessage[])
      .filter((message) => message.role === "assistant")
      .map((message) => ({
        id: message.id,
        text: message.parts
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
      }));
  }

  async responsesForTest(): Promise<unknown[]> {
    return this.ctx.storage.kv.get(RESPONSES_KEY) ?? [];
  }

  /**
   * Leave what the release left when a reset cut a turn before any text:
   * the question stored, the turn's run (`chat_<nonce>`, definition
   * `__cf_internal_chat_turn`, input and metadata as
   * `_runWrappedChatRecoveryFiber` wrote them) still running, and its stash
   * under `__cf_chat_turn_snapshot:<runId>` in the release's envelope. Then
   * the isolate ends.
   */
  async leaveReleasedChatTurnForTest(
    as: "task" | "fiber" = "task",
    finished = false,
    /**
     * Questions sent while the turn ran: the release stored each when it
     * was sent and kept its queue in memory, so the upgrade finds them in
     * the transcript with nothing to run them.
     */
    queued = 0,
    /** False: the caller leaves more, and ends the isolate itself. */
    end = true
  ): Promise<void> {
    if (as === "fiber") return this.#leaveReleasedFiberTurn(finished);
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    await this.session.appendMessage(question);
    if (finished) await this.#storeReleasedReply();
    for (let i = 1; i <= queued; i++) {
      await this.session.appendMessage({
        id: `u-queued-${i}`,
        role: "user",
        parts: [{ type: "text", text: `queued ${i}` }]
      } as UIMessage);
    }
    const now = Date.now();
    await this.ctx.storage.put(
      "__cf_chat_turn_snapshot:chat_n1",
      wrapChatFiberSnapshot(
        "__cfThinkChatFiberSnapshot",
        createChatFiberSnapshot({
          kind: "think-chat-turn",
          requestId: "req-open",
          recoveryRootRequestId: "req-open",
          continuation: false,
          messages: [question]
        }),
        { note: "stashed before the upgrade" }
      )
    );
    await this.tasks.importRun({
      runId: "chat_n1",
      definition: "__cf_internal_chat_turn",
      status: "running",
      attempt: 1,
      input: { requestId: "req-open", continuation: false, nonce: "n1" },
      metadata: { requestId: "req-open" },
      retain: false,
      createdAt: now - 2_000,
      startedAt: now - 2_000
    });
    if (!end) return;
    // The isolate ends here, as the upgrade's deploy ends it: nothing of
    // the old code runs the turn again first.
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /**
   * The same turn as the release kept it where it ran chat turns as fibers
   * (think@0.24.0 in a sub-agent, older releases everywhere), after the
   * fiber rows' carry: a fiber run named `__cf_internal_chat_turn:<request>`
   * with the turn's snapshot as its checkpoint.
   */
  async #leaveReleasedFiberTurn(finished: boolean): Promise<void> {
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    await this.session.appendMessage(question);
    if (finished) await this.#storeReleasedReply();
    const now = Date.now();
    await this.tasks.importRun({
      runId: "fiber_n1",
      definition: "__cf_fiber",
      status: "running",
      attempt: 1,
      input: { name: "__cf_internal_chat_turn:req-open" },
      retain: false,
      checkpoint: {
        snapshot: wrapChatFiberSnapshot(
          "__cfThinkChatFiberSnapshot",
          createChatFiberSnapshot({
            kind: "think-chat-turn",
            requestId: "req-open",
            recoveryRootRequestId: "req-open",
            continuation: false,
            messages: [question]
          }),
          { note: "stashed before the upgrade" }
        ) as never
      },
      createdAt: now - 2_000,
      startedAt: now - 2_000
    });
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /**
   * Leave a transcript think@0.24.0 stored for a question answered through
   * a tool: the reply that called the tool and holds its result, and the
   * continuation the release stored as a SECOND assistant message. With
   * `answered: false` the release stopped earlier: the reply waits on a
   * client tool's answer and no continuation exists yet.
   */
  async leaveReleasedToolTranscriptForTest(answered: boolean): Promise<void> {
    await this.session.appendMessage({
      id: "u-tool",
      role: "user",
      parts: [{ type: "text", text: "pick a number" }]
    });
    await this.session.appendMessage({
      id: "a-call",
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-pick",
          toolCallId: "tc-pick",
          input: {},
          ...(answered
            ? { state: "output-available", output: { picked: 42 } }
            : { state: "input-available" })
        }
      ]
    } as unknown as UIMessage);
    if (answered) {
      await this.session.appendMessage({
        id: "a-continued",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: "the release said 42", state: "done" }
        ]
      } as unknown as UIMessage);
    }
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade's deploy");
  }

  /** The stored transcript: each message's id, role and part types. */
  async storedShapeForTest(): Promise<
    { id: string; role: string; parts: string[] }[]
  > {
    return ((await this.session.getHistory()) as UIMessage[]).map(
      (message) => ({
        id: message.id,
        role: message.role,
        parts: message.parts.map((part) =>
          "state" in part ? `${part.type}:${String(part.state)}` : part.type
        )
      })
    );
  }

  /** The output stored on each tool call, by its call id. */
  async toolOutputsForTest(): Promise<Record<string, unknown>> {
    const outputs: Record<string, unknown> = {};
    for (const message of (await this.session.getHistory()) as UIMessage[]) {
      for (const part of message.parts) {
        if ("toolCallId" in part && "output" in part) {
          outputs[part.toolCallId] = part.output;
        }
      }
    }
    return outputs;
  }

  /**
   * Compact the conversation, as an app does: a summary over everything
   * but the newest message.
   */
  async compactForTest(): Promise<unknown> {
    this.session.onCompaction(async (messages) => {
      if (messages.length < 2) return null;
      return {
        summary: "summary of the earlier conversation",
        fromMessageId: messages[0].id,
        toMessageId: messages[messages.length - 2].id
      };
    });
    return this.session.compact();
  }

  async recoveriesForTest(): Promise<unknown[]> {
    return this.ctx.storage.kv.get(RECOVERIES_KEY) ?? [];
  }

  async snapshotLeftForTest(): Promise<boolean> {
    return (
      (await this.ctx.storage.get("__cf_chat_turn_snapshot:chat_n1")) !==
      undefined
    );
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
