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
    if (ctx.storage.kv.get("test:fail-after-hydrate") === true) {
      ctx.storage.kv.delete("test:fail-after-hydrate");
      let thrown = false;
      Object.defineProperty(this, "mediaEviction", {
        configurable: true,
        get: () => {
          if (!thrown) {
            thrown = true;
            throw new Error("test: the step after the hydrate's read failed");
          }
          return true;
        }
      });
    }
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
  /** The newest stored reply is rewritten in place, as an app may. */
  async editLatestReplyForTest(text: string): Promise<void> {
    const history = (await this.session.getHistory()) as UIMessage[];
    const reply = [...history].reverse().find((m) => m.role === "assistant");
    if (!reply) throw new Error("no reply to edit");
    await this.session.updateMessage({
      ...reply,
      parts: [{ type: "text", text }]
    } as never);
  }

  /** The chat is cleared, as an app's `clearMessages()` clears it. */
  async clearForTest(): Promise<void> {
    await this.clearMessages();
  }

  /**
   * Answer a question again: the `nth` one of the chat (the first is 0),
   * or the last when none is named.
   */
  async regenerateForTest(nth?: number): Promise<void> {
    const questions = ((await this.session.getHistory()) as UIMessage[]).filter(
      (message) => message.role === "user"
    );
    const receipt = await this.harness
      .session()
      .regenerate(nth === undefined ? undefined : questions[nth]?.id);
    await this.harness.session().wait(receipt.operationId);
  }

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
  // Read when the object is built, before the transcript is hydrated.
  override hydrationByteBudget: number =
    this.ctx.storage.kv.get<number>("test:hydration-budget") ??
    32 * 1024 * 1024;

  /**
   * From the next start, the step after the transcript's read throws once
   * (the media eviction's config is read there): the hydrate fails AFTER
   * its read covered the whole path.
   */
  failAfterHydrateForTest(): void {
    this.ctx.storage.kv.put("test:fail-after-hydrate", true);
  }

  /** `hydrationByteBudget` from the next start. */
  hydrationBudgetForTest(bytes: number): void {
    this.ctx.storage.kv.put("test:hydration-budget", bytes);
  }

  /** Whether the chat module may take this agent's list for the stored chat. */
  heldIsTrustedForTest(): boolean {
    return this.harness.heldTrust().trusted;
  }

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
    // This version has started on the object and holds a runs table of
    // that name in its own shape: the release's storage has the release's.
    sql.exec("DROP TABLE IF EXISTS cf_agents_task_runs");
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
    // And the key the release writes at each of its starts: what tells
    // this version the release ran here, so its storage is migrated.
    await this.ctx.storage.put("cf_agents:schema_version", 14);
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
