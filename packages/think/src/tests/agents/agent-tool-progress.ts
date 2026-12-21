import type { AgentToolEventMessage, AgentToolRunInspection } from "agents";
import type { LanguageModel, ToolSet, UIMessage } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { Think } from "../../think";
import {
  createDelayedMultiChunkMockModel,
  createMockModel,
  createToolCallingMockModel
} from "./think-session";

/** A promise a test waits on, and the call that opens it. */
function gate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A model whose reply never comes: it ends when its call is stopped. */
function modelThatWaitsForItsStop(onStart: () => void): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-waits",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    async doStream(options: { abortSignal?: AbortSignal }) {
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            onStart();
            const stop = () => controller.error(options.abortSignal?.reason);
            if (options.abortSignal?.aborted) stop();
            options.abortSignal?.addEventListener("abort", stop, {
              once: true
            });
          }
        })
      };
    }
  } as unknown as LanguageModel;
}

/**
 * A child that reports progress and a milestone from inside its turn, as an
 * app's agent does with `reportProgress`.
 */
export class ThinkProgressChild extends Think {
  override getModel(): LanguageModel {
    // Reporting from a tool: the model calls `echo`, then answers.
    if (this.ctx.storage.kv.get("test:progress-from") === "execute") {
      return createToolCallingMockModel();
    }
    if (this.ctx.storage.kv.get("test:long-reply")) {
      this.replyStarted.resolve();
      return createDelayedMultiChunkMockModel(
        Array.from({ length: 40 }, (_, k) => `w${k} `),
        250
      );
    }
    // A reply a test resets this agent in the middle of.
    if (this.ctx.storage.kv.get("test:reset-reply")) {
      return createDelayedMultiChunkMockModel(
        ["one ", "two ", "three ", "four ", "five ", "six "],
        150
      );
    }
    // A reply long enough to still be streaming when a held report is let go.
    if (this.ctx.storage.kv.get("test:slow-reply")) {
      return createDelayedMultiChunkMockModel(["one ", "two ", "three "], 50);
    }
    return this.ctx.storage.kv.get("test:waits")
      ? modelThatWaitsForItsStop(() => this.replyStarted.resolve())
      : createMockModel("the child's answer");
  }

  /** Gates a test waits on: this agent's reply began, and its turn ended. */
  private readonly replyStarted = gate();
  private readonly turnEnded = gate();

  override async onChatResponse(): Promise<void> {
    this.turnEnded.resolve();
  }

  /** Resolves once this agent's model has been asked. */
  async replyStartedForTest(): Promise<void> {
    await this.replyStarted.promise;
  }

  /** Resolves once this agent's turn has ended, however it ended. */
  async turnEndedForTest(): Promise<void> {
    await this.turnEnded.promise;
  }

  /** Its next turns wait until they are stopped. */
  async waitForStopForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:waits", true);
  }

  private reported = false;

  /**
   * Leave an agent-tool run think@0.24.0 was still running: its row in
   * `cf_agent_tool_child_runs` (`running`, with the request of its turn),
   * its input stored, and its turn's run under the release's definition.
   * Then the isolate ends, as the upgrade's deploy ends it.
   */
  async leaveReleasedOpenRunForTest(
    runId: string,
    as: "task" | "fiber" | "legacy-fiber" | "orphan" = "task"
  ): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_agent_tool_child_runs (
        run_id TEXT PRIMARY KEY,
        request_id TEXT,
        stream_id TEXT,
        status TEXT NOT NULL,
        summary TEXT,
        output_json TEXT,
        error_message TEXT,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        progress_json TEXT,
        last_signal_at INTEGER,
        event_delivery TEXT
      )`);
    const now = Date.now();
    sql.exec(
      `INSERT OR REPLACE INTO cf_agent_tool_child_runs
         (run_id, request_id, status, started_at)
       VALUES (?, 'req-live', 'running', ?)`,
      runId,
      now - 2_000
    );
    await this.session.appendMessage({
      id: "u-live",
      role: "user",
      parts: [{ type: "text", text: "work a release started" }]
    });
    if (as === "orphan") {
      // The row alone: its turn's run is gone, so nothing can carry it on.
      await this.ctx.storage.sync();
      this.ctx.abort("test: the upgrade");
      return;
    }
    if (as === "legacy-fiber") {
      // As think@0.24.0 left a sub-agent's turn: a row in the fiber table
      // of that release, which this version's start carries forward. The
      // host's schema version is put back to that release's, so the carry
      // runs at the next start as it does after the upgrade.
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
         VALUES ('fiber-live', '__cf_internal_chat_turn:req-live', NULL, ?)`,
        now - 2_000
      );
      const kv = this.ctx.storage.kv;
      const versions = {
        ...kv.get<Record<string, number>>("cf_agents:schema_versions")
      };
      delete versions[" "];
      kv.put("cf_agents:schema_versions", versions);
      kv.put("cf_agents:schema_version", 14);
      await this.ctx.storage.sync();
      this.ctx.abort("test: the upgrade");
      return;
    }
    await this.tasks.importRun(
      as === "fiber"
        ? {
            // As the release kept a sub-agent's turn: a fiber, carried
            // forward as a fiber run named after the request.
            runId: "fiber_live",
            definition: "__cf_fiber",
            status: "running",
            attempt: 1,
            input: { name: "__cf_internal_chat_turn:req-live" },
            retain: false,
            createdAt: now - 2_000,
            startedAt: now - 2_000
          }
        : {
            runId: "chat_live",
            definition: "__cf_internal_chat_turn",
            status: "running",
            attempt: 1,
            input: {
              requestId: "req-live",
              continuation: false,
              nonce: "live"
            },
            metadata: { requestId: "req-live" },
            retain: false,
            createdAt: now - 2_000,
            startedAt: now - 2_000
          }
    );
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /** Once its reply has started streaming, so a parent is following it. */
  /** Released by the parent once its tail of this run is attached. */
  private reportGate: { promise: Promise<void>; resolve: () => void } | null =
    null;

  /** Its next reports wait until {@link releaseReportsForTest}. */
  async holdReportsForTest(): Promise<void> {
    this.reportGate = gate();
    this.ctx.storage.kv.put("test:slow-reply", true);
  }

  async releaseReportsForTest(): Promise<void> {
    this.reportGate?.resolve();
  }

  /** Set once the held reports are published. */
  private reportsPublished: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;

  /**
   * A parent follows a run: held reports go once its tail is open, and are
   * published before the tail is handed back. The parent then reads the
   * stored chunks first and these reports after them: they land in the
   * tail's replay-to-live handoff.
   */
  override async tailAgentToolRun(
    ...args: Parameters<Think["tailAgentToolRun"]>
  ): ReturnType<Think["tailAgentToolRun"]> {
    const tail = await super.tailAgentToolRun(...args);
    this.tailOpens++;
    this.tailFollowed.resolve();
    if (this.reportGate) {
      this.reportsPublished ??= gate();
      this.reportGate.resolve();
      await this.reportsPublished.promise;
    }
    return tail;
  }

  private async report(): Promise<void> {
    await this.reportGate?.promise;
    await this.reportProgress({ message: "half way", fraction: 0.5 });
    await this.reportProgress({ milestone: "indexed", data: { files: 3 } });
    this.reportsPublished ??= gate();
    this.reportsPublished.resolve();
  }

  /**
   * Its replies stream for long (40 chunks, 250 ms apart: 10 s), across
   * resets. Long enough for a parent to be reset more often than its
   * recovery budget on a slow machine: a reset, the restart and the rerun
   * can take seconds each.
   */
  /**
   * Report progress before the reply's first chunk: the progress frame is
   * then the first frame of the run's stream, ahead of `start`.
   */
  async reportBeforeTheReplyForTest(
    when: "tailed" | "early" = "tailed"
  ): Promise<void> {
    this.ctx.storage.kv.put("test:progress-first", when);
  }

  /** Opens when a parent has opened its tail of a run here. */
  private readonly tailFollowed = gate();

  override async beforeTurn(): Promise<void> {
    const first = this.ctx.storage.kv.get<"tailed" | "early">(
      "test:progress-first"
    );
    if (!first) return;
    // `tailed`: once the parent follows the run, so the frame reaches it
    // through the tail as the first frame of the stream. `early`: at once,
    // before the tail opens, so the tail starts at a stored chunk whose
    // place is past the frame's.
    if (first === "tailed") await this.tailFollowed.promise;
    await this.reportProgress({ message: "starting", fraction: 0 });
  }

  /** Its replies take about a second, so a test can reset it mid-reply. */
  async streamToBeResetForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:reset-reply", true);
  }

  /** End this agent's isolate, as an eviction does. */
  async resetChildForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  async streamForLongForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:long-reply", true);
  }

  /** How many times a parent opened its tail of a run here (memory). */
  private tailOpens = 0;

  async tailOpensForTest(): Promise<number> {
    return this.tailOpens;
  }

  /** Report progress from a tool's `execute` instead of from `onChunk`. */
  async reportFromExecuteForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:progress-from", "execute");
  }

  override getTools(): ToolSet {
    if (this.ctx.storage.kv.get("test:progress-from") !== "execute") return {};
    return {
      echo: tool({
        description: "Do the work, reporting as it goes",
        inputSchema: z.object({ message: z.string() }),
        execute: async ({ message }) => {
          await this.report();
          return message;
        }
      })
    };
  }

  override async onChunk(): Promise<void> {
    if (this.ctx.storage.kv.get("test:progress-from") === "execute") return;
    if (this.reported) return;
    this.reported = true;
    await this.report();
  }
}

/** A parent that runs the child as a tool and keeps what it broadcast. */
export class ThinkProgressParent extends Think {
  private events: AgentToolEventMessage[] = [];
  private chatFrames = 0;

  /** The run its `echo` tool starts, while a test wants one. */
  private childRun: string | undefined;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // A test's recovery budget, kept across resets (N9).
    const kept = ctx.storage.kv.get<{ maxAttempts: number }>("test:n9");
    if (kept) this.chatRecovery = { maxAttempts: kept.maxAttempts };
  }

  override getModel(): LanguageModel {
    return this.childRun || this.ctx.storage.kv.get("test:n9")
      ? createToolCallingMockModel()
      : createMockModel("the parent's answer");
  }

  /**
   * From now on, across resets: each turn runs the child under one run id
   * through a tool that runs again after a reset (`recovery: "rerun"`), with
   * `chatRecovery.maxAttempts` as given. The child streams slowly, or never.
   */
  async runChildThroughResetsForTest(options: {
    child: "streams" | "silent";
    maxAttempts: number;
  }): Promise<string> {
    const runId = crypto.randomUUID();
    this.ctx.storage.kv.put("test:n9", { maxAttempts: options.maxAttempts });
    this.ctx.storage.kv.put("test:n9-run", runId);
    this.chatRecovery = { maxAttempts: options.maxAttempts };
    const child = await this.subAgent(ThinkProgressChild, runId);
    if (options.child === "silent") await child.waitForStopForTest();
    else await child.streamForLongForTest();
    return runId;
  }

  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /** Resolves once the child's reply for the run has started streaming. */
  async childReplyStartedForTest(runId: string): Promise<void> {
    await (
      await this.subAgent(ThinkProgressChild, runId)
    ).replyStartedForTest();
  }

  /** How many times this agent's tool has run the child's run (durable). */
  async childRunsForTest(): Promise<number> {
    return this.ctx.storage.kv.get<number>("test:n9-runs") ?? 0;
  }

  /**
   * The progress credited to this agent's running turn for its child's
   * output (Think keeps it on the turn's run). A test
   * waits for it to grow before it resets the agent again.
   */
  async turnCreditForTest(): Promise<number> {
    const harness = (
      this as unknown as {
        harness?: {
          session(): {
            id: string;
            pending(): Promise<Array<{ status: string; operationId: string }>>;
          };
        };
      }
    ).harness;
    if (!harness) {
      throw new Error(
        "turnCreditForTest: this agent has no harness to keep a turn's credit on its run"
      );
    }
    const operationId = (await harness.session().pending()).find(
      (operation) => operation.status === "running"
    )?.operationId;
    if (operationId === undefined) return 0;
    const run =
      this.tasks.peek(operationId) ??
      this.tasks.peek(JSON.stringify([harness.session().id, operationId]));
    const credit = (
      run?.metadata?.chat as { progressCredit?: unknown } | undefined
    )?.progressCredit;
    return typeof credit === "number" ? credit : 0;
  }

  /** How many times this agent has opened its tail of the child's run. */
  async childTailOpensForTest(runId: string): Promise<number> {
    return (await this.subAgent(ThinkProgressChild, runId)).tailOpensForTest();
  }

  override getTools(): ToolSet {
    return {
      // Runs the child as a tool of this agent's turn, under the turn's
      // own signal, as `agentTool()` does.
      echo: Object.assign(
        tool({
          description: "Run the child",
          inputSchema: z.object({ message: z.string() }),
          execute: async (_input, { abortSignal }) => {
            const kept = this.ctx.storage.kv.get<string>("test:n9-run");
            if (kept) {
              // Counted durably: a test waits for the rerun after a reset.
              this.ctx.storage.kv.put(
                "test:n9-runs",
                (this.ctx.storage.kv.get<number>("test:n9-runs") ?? 0) + 1
              );
              const result = await this.runAgentTool(ThinkProgressChild, {
                runId: kept,
                parentToolCallId: "echo-call",
                input: "work through the parent's resets",
                inputPreview: "work through the parent's resets",
                signal: abortSignal
              });
              return result.status;
            }
            const runId = this.childRun ?? crypto.randomUUID();
            const child = await this.subAgent(ThinkProgressChild, runId);
            if (!this.childFinishes) await child.waitForStopForTest();
            const result = await this.runAgentTool(ThinkProgressChild, {
              runId,
              parentToolCallId: "echo-call",
              input: "work until stopped",
              inputPreview: "work until stopped",
              signal: abortSignal
            });
            return result.status;
          }
        }),
        // Run again after a reset, not reported interrupted (N9's path).
        { recovery: "rerun" as const }
      )
    };
  }

  /** Its `echo` tool runs the child to the end of its reply. */
  private childFinishes = false;

  /**
   * One turn whose tool runs the child to its end, then the model answers:
   * the stored messages, and the parts of the reply this agent broadcast.
   */
  async runChildToItsEndForTest(): Promise<{
    stored: UIMessage[];
    streamedTypes: string[];
  }> {
    this.childRun = crypto.randomUUID();
    this.childFinishes = true;
    this.streamedTypes = [];
    try {
      await this.saveMessages([
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "run the child" }]
        }
      ]);
      return { stored: this.messages, streamedTypes: this.streamedTypes };
    } finally {
      this.childRun = undefined;
      this.childFinishes = false;
      this.streamedTypes = undefined;
    }
  }

  /** The chunk types of this agent's own reply frames, while a test reads them. */
  private streamedTypes: string[] | undefined;

  /**
   * Stop this agent's turn while a child it runs as a tool is mid-reply:
   * what the child reports of the run.
   */
  async stopTurnWithChildRunningForTest(): Promise<AgentToolRunInspection | null> {
    const runId = crypto.randomUUID();
    this.childRun = runId;
    try {
      const turn = this.saveMessages([
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "run the child" }]
        }
      ]);
      const child = await this.subAgent(ThinkProgressChild, runId);
      // The child's reply is under way: its model has been asked.
      await child.replyStartedForTest();
      this.abortAllRequests();
      await turn;
      // The child's turn has ended: its run is settled.
      await child.turnEndedForTest();
      return child.inspectAgentToolRun(runId);
    } finally {
      this.childRun = undefined;
    }
  }

  override broadcast(
    msg: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): void {
    if (typeof msg === "string") {
      try {
        const parsed = JSON.parse(msg) as AgentToolEventMessage;
        if (parsed.type === "agent-tool-event") this.events.push(parsed);
        if ((parsed.type as string) === "cf_agent_use_chat_response") {
          this.chatFrames++;
          const body = (parsed as unknown as { body?: string }).body;
          if (this.streamedTypes && body) {
            try {
              this.streamedTypes.push(
                (JSON.parse(body) as { type: string }).type
              );
            } catch {
              // An empty body ends the reply.
            }
          }
        }
      } catch {
        // Not an agent-tool frame.
      }
    }
    super.broadcast(msg, without);
  }

  /**
   * Run a turn of this agent's own with no tab connected: how many of its
   * reply's frames this agent's `broadcast` override was handed.
   */
  async replyFramesBroadcastForTest(): Promise<number> {
    this.chatFrames = 0;
    await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "say something" }]
      }
    ]);
    return this.chatFrames;
  }

  /**
   * Run the child as a tool with `eventDelivery`: the kinds of the events
   * this agent broadcast, and the types of the chunks among them.
   */
  async runChildDeliveringForTest(
    eventDelivery?: "full" | "terminal",
    /** Where the child reports from; given, its reports wait until this agent follows the run. */
    from?: "onChunk" | "execute"
  ): Promise<{
    status: string;
    kinds: string[];
    chunkTypes: string[];
    text: string;
  }> {
    this.events = [];
    const runId = crypto.randomUUID();
    const child = await this.subAgent(ThinkProgressChild, runId);
    if (from === "execute") await child.reportFromExecuteForTest();
    // The child reports only once this agent's tail of the run is open.
    if (from) await child.holdReportsForTest();

    const result = await this.runAgentTool(ThinkProgressChild, {
      runId,
      parentToolCallId: "progress-call",
      input: "do the work",
      inputPreview: "do the work",
      ...(eventDelivery && { eventDelivery })
    });
    const chunks = this.events.flatMap((event) =>
      event.event.kind === "chunk"
        ? [JSON.parse(event.event.body) as { type: string; delta?: string }]
        : []
    );
    return {
      status: result.status,
      kinds: this.events.map((event) => event.event.kind),
      chunkTypes: chunks.map((chunk) => chunk.type),
      text: chunks
        .filter((chunk) => chunk.type === "text-delta")
        .map((chunk) => chunk.delta)
        .join("")
    };
  }

  /**
   * As {@link runChildThenReplayForTest}, with the child's isolate reset
   * once the first of its text reached this agent: the parent follows the
   * child's recovered reply to its end. `resetAt` is how many frames had
   * been broadcast when the child was reset.
   */
  async runChildThroughItsResetThenReplayForTest(runId: string): Promise<{
    status: string;
    live: AgentToolEventMessage[];
    replay: AgentToolEventMessage[];
    resetAt: number;
  }> {
    this.events = [];
    const child = await this.subAgent(ThinkProgressChild, runId);
    await child.streamToBeResetForTest();
    const running = this.runAgentTool(ThinkProgressChild, {
      runId,
      parentToolCallId: "progress-call",
      input: "do the work",
      inputPreview: "do the work"
    });
    const textReached = () =>
      this.events.some(
        (event) =>
          event.event.kind === "chunk" &&
          event.event.body.includes('"text-delta"')
      );
    const deadline = Date.now() + 10_000;
    while (!textReached() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const resetAt = this.events.length;
    await child.resetChildForTest().catch(() => {});
    const result = await running;
    const live = [...this.events];
    const replay: AgentToolEventMessage[] = [];
    const connection = {
      id: "replay-capture",
      send(body: string | ArrayBuffer | ArrayBufferView) {
        if (typeof body !== "string") return;
        const message = JSON.parse(body) as AgentToolEventMessage;
        if (message.type === "agent-tool-event") replay.push(message);
      }
    };
    await (
      this as unknown as {
        _agentTools: {
          _replayAgentToolRuns(connection: unknown): Promise<void>;
        };
      }
    )._agentTools._replayAgentToolRuns(connection);
    return { status: result.status, live, replay, resetAt };
  }

  /**
   * Run the child as a tool, then replay the run as a tab that connects
   * afterwards is sent it: the frames this agent broadcast while the run
   * went on, and the replay's.
   */
  async runChildThenReplayForTest(
    runId: string,
    /**
     * The child reports progress before its reply's first chunk: once the
     * parent's tail is open (`true` or `"tailed"`), or before it (`"early"`).
     */
    progressFirst?: boolean | "tailed" | "early"
  ): Promise<{
    live: AgentToolEventMessage[];
    replay: AgentToolEventMessage[];
  }> {
    this.events = [];
    if (progressFirst) {
      await (
        await this.subAgent(ThinkProgressChild, runId)
      ).reportBeforeTheReplyForTest(
        progressFirst === "early" ? "early" : "tailed"
      );
    }
    await this.runAgentTool(ThinkProgressChild, {
      runId,
      parentToolCallId: "progress-call",
      input: "do the work",
      inputPreview: "do the work"
    });
    const live = [...this.events];
    const replay: AgentToolEventMessage[] = [];
    const connection = {
      id: "replay-capture",
      send(body: string | ArrayBuffer | ArrayBufferView) {
        if (typeof body !== "string") return;
        const message = JSON.parse(body) as AgentToolEventMessage;
        if (message.type === "agent-tool-event") replay.push(message);
      }
    };
    await (
      this as unknown as {
        _agentTools: {
          _replayAgentToolRuns(connection: unknown): Promise<void>;
        };
      }
    )._agentTools._replayAgentToolRuns(connection);
    return { live, replay };
  }

  /**
   * Start the child as a DETACHED run; the call returns once it is
   * started. `progressFirst`: as for `runChildThenReplayForTest`.
   */
  async startDetachedChildForTest(
    runId: string,
    progressFirst?: "tailed" | "early"
  ): Promise<void> {
    this.events = [];
    if (progressFirst) {
      await (
        await this.subAgent(ThinkProgressChild, runId)
      ).reportBeforeTheReplyForTest(progressFirst);
    }
    await this.runAgentTool(ThinkProgressChild, {
      runId,
      parentToolCallId: "progress-call",
      input: "do the work",
      inputPreview: "do the work",
      detached: true
    });
  }

  /**
   * The frames broadcast since the run was started, and what a tab that
   * connects now is replayed.
   */
  async liveAndReplayForTest(): Promise<{
    live: AgentToolEventMessage[];
    replay: AgentToolEventMessage[];
  }> {
    const live = [...this.events];
    const replay: AgentToolEventMessage[] = [];
    const connection = {
      id: "replay-capture",
      send(body: string | ArrayBuffer | ArrayBufferView) {
        if (typeof body !== "string") return;
        const message = JSON.parse(body) as AgentToolEventMessage;
        if (message.type === "agent-tool-event") replay.push(message);
      }
    };
    await (
      this as unknown as {
        _agentTools: {
          _replayAgentToolRuns(connection: unknown): Promise<void>;
        };
      }
    )._agentTools._replayAgentToolRuns(connection);
    return { live, replay };
  }

  /**
   * Run the child as a tool: how it ended, the types of the chunks this
   * agent forwarded to its clients, and what the child reports of the run.
   */
  async runChildForTest(runId: string): Promise<{
    status: string;
    chunkTypes: string[];
    inspection: AgentToolRunInspection | null;
  }> {
    this.events = [];
    const result = await this.runAgentTool(ThinkProgressChild, {
      runId,
      parentToolCallId: "progress-call",
      input: "do the work",
      inputPreview: "do the work"
    });
    const child = await this.subAgent(ThinkProgressChild, runId);
    return {
      status: result.status,
      chunkTypes: this.events.flatMap((event) =>
        event.event.kind === "chunk"
          ? [(JSON.parse(event.event.body) as { type: string }).type]
          : []
      ),
      inspection: await child.inspectAgentToolRun(runId)
    };
  }
}
