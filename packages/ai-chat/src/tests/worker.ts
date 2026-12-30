import { AsyncLocalStorage } from "node:async_hooks";
import {
  CHAT_REQUEST_CONTEXT_KEY,
  chatTurnStreamId,
  type ChatDeps,
  type ChatLane,
  chatDispatch,
  aiSdkRecoveryCodec,
  type ChatTurnInput
} from "agents/chat";
import {
  AIChatAgent,
  type ChatResponseResult,
  type OnChatMessageOptions,
  type SaveMessagesResult
} from "../";
import type {
  UIMessage as ChatMessage,
  GenerateTextOnFinishCallback,
  LanguageModel,
  ToolSet
} from "ai";
import {
  createUIMessageStreamResponse,
  APICallError,
  convertToModelMessages,
  jsonSchema,
  streamText,
  tool
} from "ai";
import {
  Agent,
  type AgentContext,
  getCurrentAgent,
  routeAgentRequest
} from "agents";
import { MessageType } from "../types";
import {
  alarmIsDue,
  armReleaseAlarm,
  seedReleaseStorage,
  storageShape,
  type ReleaseDump,
  type StorageShape
} from "../../../agents/src/tests/helpers/release-storage";
import releasedChatStorage from "../../../agents/src/tests/helpers/release-dumps/chat.json";
import releasedChatSubAgentStorage from "../../../agents/src/tests/helpers/release-dumps/chat-subagent.json";
import {
  heldRows,
  withSessionsExtras
} from "../../../agents/src/tests/helpers/release-rows";
import type {
  Connection,
  WSMessage,
  AgentToolEventMessage,
  AgentToolLifecycleResult,
  AgentToolRunInfo,
  AgentToolRunInspection,
  AgentToolStoredChunk,
  RunAgentToolResult
} from "agents";
import type {
  ClientToolSchema,
  ChatRecoveryConfig,
  ChatRecoveryContext,
  ChatRecoveryOptions
} from "../";
import {
  CHAT_RECOVERY_TASK_NAME,
  recentChatTerminal,
  CHAT_RECOVERY_PROGRESS_KEY,
  type ReplyFlushState,
  type ReplyStreams
} from "agents/chat";
import { RecordingTracer } from "../../../agents/src/tests/observability/recording-tracer";
import { LongTurnAgent, LongTurnSubAgent } from "./long-turn-agents";
import { memoryExporter, otlpTracing } from "agents/observability";
import type {
  ExportedSpan,
  MemoryExporter,
  TracingConfig
} from "agents/observability";
import { wrapAISDK } from "agents/observability/ai";

/** The agent's parent side of agent tools (an internal module). */
function agentToolsOf(agent: unknown): unknown {
  return (agent as { _agentTools: unknown })._agentTools;
}

/** The fiber run table of a release before fibers ran on Tasks. */
/**
 * This agent's non-terminal runs holding a scheduled recovery attempt for
 * `callback`, oldest first: a recovery Task run, or a replayed chat-turn run
 * whose `model-turn` step journaled the attempt it runs itself.
 */
/**
 * A point a fixture waits at until the test releases it, so a test can
 * hold a model call or a stream open while it does what it is about.
 */
class TestGate {
  reached = false;
  readonly #released: Promise<void>;
  #release!: () => void;

  constructor() {
    this.#released = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
  }

  pass(): Promise<void> {
    this.reached = true;
    return this.#released;
  }

  release(): void {
    this.#release();
  }
}

/** A model whose call reports its usage. */
const wrappedTestModel = {
  modelId: "test-model",
  provider: "test-provider",
  doGenerate: async (_params?: unknown) => ({
    finishReason: "stop",
    response: { id: "response-1", model: "served-model" },
    text: "Hello",
    usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 }
  })
};

/** The AI SDK as an app has it: `generateText` calls the model once. */
const wrappedTestAI = {
  generateText: async (params: { model: unknown; prompt: string }) =>
    (params.model as typeof wrappedTestModel).doGenerate({
      prompt: params.prompt
    }),
  wrapLanguageModel({
    model,
    middleware
  }: {
    model: typeof wrappedTestModel;
    middleware: {
      wrapGenerate?: (call: {
        doGenerate: () => Promise<unknown>;
        params: unknown;
      }) => Promise<unknown>;
    };
  }) {
    return {
      ...model,
      doGenerate: async () =>
        middleware.wrapGenerate
          ? middleware.wrapGenerate({
              doGenerate: () => model.doGenerate(),
              params: {}
            })
          : model.doGenerate()
    };
  }
};

/** The AI SDK as an app has it, wrapped: `generateText` calls the model once. */
const wrappedTestSDK = wrapAISDK(wrappedTestAI);

/** The same, wired with the agent's tracing so the call joins the turn's span. */
function wrappedTestSDKWith(tracing: TracingConfig) {
  return wrapAISDK(wrappedTestAI, { tracing });
}

/**
 * A language model for the real `streamText`: it calls `getUserLocation`
 * while the prompt holds no tool result, and answers in text once it does.
 */
function approvalTestModel(
  called: () => void,
  failsOnResult = false,
  mixed = false
) {
  const usage = {
    inputTokens: { total: 1 },
    outputTokens: { total: 1 }
  };
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "approval-test",
    supportedUrls: {},
    async doStream(options: { prompt: { role: string }[] }) {
      called();
      const answered = options.prompt.some((entry) => entry.role === "tool");
      if (answered && failsOnResult) {
        throw new Error("the provider failed after the tool ran");
      }
      const parts: unknown[] = answered
        ? [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "You are in Lisbon." },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage
            }
          ]
        : [
            {
              type: "tool-call",
              toolCallId: "call-location",
              toolName: "getUserLocation",
              input: "{}"
            },
            ...(mixed
              ? [
                  {
                    type: "tool-call",
                    toolCallId: "call-account",
                    toolName: "lookupAccount",
                    input: "{}"
                  }
                ]
              : []),
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage
            }
          ];
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of parts) controller.enqueue(part);
            controller.close();
          }
        })
      };
    }
  };
}

/** The socket message being handled, by its id: what a turn runs inside. */
const frameBeingHandled = new AsyncLocalStorage<string>();

/**
 * Records the type of each socket message once `agent` has handled it, so
 * a test can wait for the server to have seen one it sent, instead of
 * sleeping. Call from a field initializer: it wraps the handler the agent's
 * constructor installed.
 */
function recordHandledMessages(agent: AIChatAgent): string[] {
  const handled: string[] = [];
  const handle = agent.onMessage;
  agent.onMessage = async (connection: Connection, message: WSMessage) => {
    let frame: { type?: unknown; id?: unknown } | undefined;
    if (typeof message === "string") {
      try {
        frame = JSON.parse(message) as typeof frame;
      } catch {
        // Not JSON: nothing to record.
      }
    }
    if (typeof frame?.id === "string") {
      messageReceivedAt.set(agent, {
        ...messageReceivedAt.get(agent),
        [frame.id]: Date.now()
      });
    }
    await frameBeingHandled.run(
      typeof frame?.id === "string" ? frame.id : "",
      () => handle.call(agent, connection, message)
    );
    if (typeof frame?.type === "string") handled.push(frame.type);
  };
  return handled;
}

/** When each agent received a socket message, by the message's id. */
const messageReceivedAt = new WeakMap<AIChatAgent, Record<string, number>>();

/** When `agent` received the socket message with id `id`, if it has. */
function messageReceivedAtForTest(
  agent: AIChatAgent,
  id: string
): number | null {
  return messageReceivedAt.get(agent)?.[id] ?? null;
}

type ContinuationStateForTest = {
  /** A continuation is scheduled or running and has not streamed yet. */
  hasPending: boolean;
  /** A next continuation is scheduled behind one that runs. */
  hasNext: boolean;
  activeRequestId: string | null;
  activeConnectionId: string | null;
};

/** What `agent`'s auto-continuation holds: armed, next, running. */
/** AIChatAgent's chat-turn definition name (internal to ai-chat). */
const CHAT_TURN_DEFINITION = "__cf_ai_chat_turn";

/** The test definition that holds a chat's lane. */
const HELD_LANE_DEFINITION = "__cf_test_held_lane";
const heldLaneRegistered = new WeakSet<AIChatAgent>();
const heldLaneGates = new WeakMap<AIChatAgent, Promise<void>>();

function continuationStateForTest(
  agent: AIChatAgent
): ContinuationStateForTest {
  // The chat module's continuation turns: those of the lane that continue a
  // reply, waiting or running.
  const open = (
    agent as unknown as {
      _openChatTurns(): readonly { runId: string; status: string }[];
    }
  )._openChatTurns();
  const continuations = open.filter(
    (run) =>
      agent.tasks.inputOf<ChatTurnInput>(run.runId)?.mode === "continue" ||
      agent.tasks.inputOf<ChatTurnInput>(run.runId)?.trigger === "tool-answer"
  );
  const running = continuations.find((run) => run.status === "running");
  const waiting = continuations.some((run) => run.status === "pending");
  const origin = running
    ? (
        agent.tasks.peek(running.runId)?.metadata as
          | { chat?: { origin?: string } }
          | undefined
      )?.chat?.origin
    : undefined;
  return {
    hasPending: continuations.length > 0,
    hasNext: waiting && running !== undefined,
    activeRequestId: running?.runId ?? null,
    activeConnectionId: origin ?? null
  };
}

/** How many turns `agent`'s queue holds, the running one included. */
function queuedTurnCountForTest(agent: AIChatAgent): number {
  // The chat's lane: its turns and a test run holding it.
  return agent.tasks.peekList({
    definition: [CHAT_TURN_DEFINITION, HELD_LANE_DEFINITION],
    lane: "chat",
    status: ["pending", "running"],
    results: false
  }).length;
}

/** `agent` has no onChatResponse result waiting or being delivered. */
function chatResponseDrainIdleForTest(agent: AIChatAgent): boolean {
  const drain = (
    agent as unknown as {
      _turns: { chatResponses: unknown[]; insideResponseHook: boolean };
    }
  )._turns;
  return drain.chatResponses.length === 0 && !drain.insideResponseHook;
}

/**
 * The open runs that run an attempt of `callback`, oldest first: a run
 * started only for the attempt, a recovery Task run an earlier version
 * enqueued, and a turn's own run that kept the attempt.
 */
function pendingRecoveryRunIds(sql: SqlStorage, callback: string): string[] {
  return sql
    .exec<{ run_id: string }>(
      `SELECT run_id, created_at FROM cf_agents_task_runs
       WHERE definition IN (?, '__cf_internal_chat_turn')
         AND status IN ('pending', 'running')
         AND json_extract(metadata, '$.callback') = ?
       UNION
       SELECT r.run_id, r.created_at FROM cf_agents_task_runs r
       JOIN cf_agents_task_steps s
         ON s.run_id = r.run_id AND s.step_name = 'model-turn'
       WHERE r.status IN ('pending', 'running')
         AND json_extract(s.result, '$.callback') = ?
       ORDER BY created_at ASC`,
      CHAT_RECOVERY_TASK_NAME,
      callback,
      callback
    )
    .toArray()
    .map((row) => row.run_id);
}

function createLegacyFiberTableForTest(storage: DurableObjectStorage): void {
  // As a release before the one schema record left the Agent: its version
  // under its own key, so the start's fiber import is still to run.
  const record = storage.kv.get<Record<string, number>>(
    "cf_agents:schema_versions"
  );
  if (record && " " in record) {
    delete record[" "];
    storage.kv.put("cf_agents:schema_versions", record);
  }
  storage.kv.put("cf_agents:schema_version", 14);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS cf_agents_runs (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, snapshot TEXT,
      created_at INTEGER NOT NULL, completed_at INTEGER, outcome TEXT,
      error_message TEXT, recovery_crashes INTEGER NOT NULL DEFAULT 0
    )
  `);
}

// Type helper for tool call parts - extracts from ChatMessage parts
type TestToolCallPart = Extract<
  ChatMessage["parts"][number],
  { type: `tool-${string}` }
>;

/**
 * Leave an interrupted turn the way production leaves one. A chat turn
 * (`CHAT_FIBER_NAME:<requestId>`) is a chat-turn Task run whose closure died
 * with its isolate, plus the snapshot it stored; anything else is a fiber
 * row. A restart replays the run as Tasks does any unfinished run, and
 * {@link recoverInterruptedTurnsForTest} replays it at once.
 */
async function insertInterruptedTurnForTest(
  agent: AIChatAgent,
  storage: DurableObjectStorage,
  name: string,
  snapshot?: unknown,
  /** Keep the snapshot where turns before checkpoints did. */
  legacySnapshot = false
): Promise<void> {
  const prefix = `${AIChatAgent.CHAT_FIBER_NAME}:`;
  if (!name.startsWith(prefix)) {
    createLegacyFiberTableForTest(
      (agent as unknown as { ctx: DurableObjectState }).ctx.storage
    );

    agent.sql`
      INSERT INTO cf_agents_runs (id, name, snapshot, created_at)
      VALUES (${`fiber-${crypto.randomUUID()}`}, ${name},
              ${snapshot ? JSON.stringify(snapshot) : null}, ${Date.now()})
    `;
    return;
  }
  const nonce = crypto.randomUUID();
  const runId = `chat_${nonce}`;
  const requestId = name.slice(prefix.length);
  if (snapshot && legacySnapshot) {
    await storage.put(`__cf_chat_turn_snapshot:${runId}`, snapshot);
  }
  // Make sure the Tasks tables exist before writing a row into them.
  await agent.tasks.get(runId);
  const checkpoint =
    snapshot && !legacySnapshot ? JSON.stringify({ snapshot }) : null;
  const now = Date.now();
  agent.sql`
    INSERT INTO cf_agents_task_runs
      (run_id, definition, input, status, metadata, idempotency_key, retain,
       attempt, next_at, cancel_requested, created_at, updated_at, checkpoint)
    VALUES
      (${runId}, ${AIChatAgent.CHAT_FIBER_NAME},
       ${JSON.stringify({ requestId, continuation: false, nonce })}, 'pending',
       ${JSON.stringify({ requestId })}, NULL, 0, 0, ${now}, 0, ${now}, ${now},
       ${checkpoint})
  `;
}

/**
 * Replay what {@link insertInterruptedTurnForTest} left, as a wake does: each
 * unfinished chat-turn Task run runs again with no live closure, which hands
 * its turn to chat recovery, then the fiber scan recovers fiber rows.
 */
async function recoverInterruptedTurnsForTest(
  agent: AIChatAgent
): Promise<void> {
  const runs = agent.sql<{
    run_id: string;
    input: string;
    metadata: string;
    checkpoint: string | null;
  }>`
    SELECT run_id, input, metadata, checkpoint FROM cf_agents_task_runs
    WHERE definition = ${AIChatAgent.CHAT_FIBER_NAME} AND status = 'pending'
      AND json_extract(metadata, '$.callback') IS NULL
    ORDER BY created_at
  `;
  for (const run of runs) {
    // Accepted again under its id, so this invocation runs it; the
    // checkpoint it had goes back on the new row before the claim reads it.
    agent.sql`DELETE FROM cf_agents_task_runs WHERE run_id = ${run.run_id}`;
    if (run.checkpoint !== null) {
      // The new row gets the checkpoint as it is inserted, before the
      // attempt's claim reads it (a trigger cannot take parameters).
      agent.sql`
        CREATE TABLE IF NOT EXISTS cf_test_checkpoints (
          run_id TEXT PRIMARY KEY, checkpoint TEXT
        )
      `;
      agent.sql`
        INSERT OR REPLACE INTO cf_test_checkpoints VALUES (${run.run_id}, ${run.checkpoint})
      `;
      agent.sql`
        CREATE TRIGGER IF NOT EXISTS cf_test_restore_checkpoint
        AFTER INSERT ON cf_agents_task_runs
        BEGIN
          UPDATE cf_agents_task_runs SET checkpoint = (
            SELECT checkpoint FROM cf_test_checkpoints WHERE run_id = NEW.run_id
          )
          WHERE run_id = NEW.run_id
            AND NEW.run_id IN (SELECT run_id FROM cf_test_checkpoints);
        END
      `;
    }
    await agent.tasks.run(AIChatAgent.CHAT_FIBER_NAME, JSON.parse(run.input), {
      runId: run.run_id,
      retain: false,
      metadata: JSON.parse(run.metadata),
      start: "now"
    });
    agent.sql`DROP TRIGGER IF EXISTS cf_test_restore_checkpoint`;
    agent.sql`DROP TABLE IF EXISTS cf_test_checkpoints`;
  }
  await (
    agent as unknown as { _recoverFibers(): Promise<void> }
  )._recoverFibers();
}

/** The STORED rows, reassembled from their continuation rows. */
async function persistedMessages(agent: AIChatAgent): Promise<ChatMessage[]> {
  const history = await agent.sessions.session().getHistory();
  return history as ChatMessage[];
}

const sessionChangeCounters = new WeakMap<AIChatAgent, { count: number }>();

/**
 * Count of Sessions change-feed events seen by this instance. Arming is lazy
 * and idempotent: the first read subscribes and returns 0.
 */
function sessionChangeEventCount(agent: AIChatAgent): number {
  const existing = sessionChangeCounters.get(agent);
  if (existing) return existing.count;
  const counter = { count: 0 };
  sessionChangeCounters.set(agent, counter);
  agent.sessions.subscribe(() => {
    counter.count++;
  });
  return counter.count;
}

async function persistedMessageCount(agent: AIChatAgent): Promise<number> {
  return (await agent.sessions.session().getHistory()).length;
}

function makeSSEChunkResponse(chunks: ReadonlyArray<Record<string, unknown>>) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
        );
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    }
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream" }
  });
}

/**
 * An SSE response that streams a partial assistant turn (start + a text delta)
 * and then HANGS — the stream never closes and never emits another chunk. Used
 * to exercise the `chatStreamStallTimeoutMs` inactivity watchdog (#1626): the
 * gap after the last delta trips the watchdog, which aborts the turn into
 * bounded recovery.
 */
function makeHangingSSEResponse() {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of [
        { type: "start" },
        { type: "text-start" },
        { type: "text-delta", delta: "partial before stall" }
      ]) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
        );
      }
      // Intentionally never enqueue more or close: a hung provider.
    },
    cancel() {}
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream" }
  });
}

export type FailingReaderPrelude =
  | "partial"
  | "approval"
  | "server-tool"
  | "start-only"
  | "none";

/**
 * An SSE response whose reader throws `errorMessage` after `prelude`, the way
 * a dropped platform connection surfaces mid-stream (#1964).
 */
function makeFailingSSEResponse(
  errorMessage: string,
  prelude: FailingReaderPrelude = "partial",
  responseHeaders?: Record<string, string>,
  statusCode?: number
) {
  const encoder = new TextEncoder();
  const chunks = {
    partial: [
      { type: "start" },
      { type: "text-start" },
      { type: "text-delta", delta: "partial before failure" }
    ],
    approval: [
      { type: "start" },
      {
        type: "tool-input-available",
        toolCallId: "call-approval",
        toolName: "deleteFile",
        input: { path: "notes.txt" }
      },
      {
        type: "tool-approval-request",
        approvalId: "approval-1",
        toolCallId: "call-approval"
      }
    ],
    // A server tool's call, cut off before its result.
    "server-tool": [
      { type: "start" },
      {
        type: "tool-input-available",
        toolCallId: "call-server",
        toolName: "getWeather",
        input: { city: "Paris" }
      }
    ],
    "start-only": [{ type: "start" }],
    none: []
  }[prelude];
  const stream = new ReadableStream({
    async pull(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      // A provider error carries its response headers (AI SDK
      // `APICallError.responseHeaders`).
      controller.error(
        Object.assign(new Error(errorMessage), {
          ...(responseHeaders && { responseHeaders }),
          // A provider's HTTP error (AI SDK `APICallError.statusCode`).
          ...(statusCode !== undefined && { statusCode })
        })
      );
    }
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream" }
  });
}

export { LongTurnAgent, LongTurnSubAgent };

export type Env = {
  TestChatAgent: DurableObjectNamespace<TestChatAgent>;
  ReadonlyChatRequestAgent: DurableObjectNamespace<ReadonlyChatRequestAgent>;
  CustomSanitizeAgent: DurableObjectNamespace<CustomSanitizeAgent>;
  AgentWithSuperCall: DurableObjectNamespace<AgentWithSuperCall>;
  AgentWithoutSuperCall: DurableObjectNamespace<AgentWithoutSuperCall>;
  LogOnlyOnErrorAgent: DurableObjectNamespace<LogOnlyOnErrorAgent>;
  SlowStreamAgent: DurableObjectNamespace<SlowStreamAgent>;
  ResponseAgent: DurableObjectNamespace<ResponseAgent>;
  ResponseContinuationAgent: DurableObjectNamespace<ResponseContinuationAgent>;
  ResponseThrowingAgent: DurableObjectNamespace<ResponseThrowingAgent>;
  ResponseSaveMessagesAgent: DurableObjectNamespace<ResponseSaveMessagesAgent>;
  LatestMessageConcurrencyAgent: DurableObjectNamespace<LatestMessageConcurrencyAgent>;
  MergeMessageConcurrencyAgent: DurableObjectNamespace<MergeMessageConcurrencyAgent>;
  DropMessageConcurrencyAgent: DurableObjectNamespace<DropMessageConcurrencyAgent>;
  DebounceMessageConcurrencyAgent: DurableObjectNamespace<DebounceMessageConcurrencyAgent>;
  InvalidDebounceMessageConcurrencyAgent: DurableObjectNamespace<InvalidDebounceMessageConcurrencyAgent>;
  MissingDebounceMessageConcurrencyAgent: DurableObjectNamespace<MissingDebounceMessageConcurrencyAgent>;
  WaitMcpTrueAgent: DurableObjectNamespace<WaitMcpTrueAgent>;
  WaitMcpTimeoutAgent: DurableObjectNamespace<WaitMcpTimeoutAgent>;
  WaitMcpFalseAgent: DurableObjectNamespace<WaitMcpFalseAgent>;
  ContinueOverrideAgent: DurableObjectNamespace<ContinueOverrideAgent>;
  ChatRecoveryTestAgent: DurableObjectNamespace<ChatRecoveryTestAgent>;
  NonChatRecoveryTestAgent: DurableObjectNamespace<NonChatRecoveryTestAgent>;
  RecoveryThrowingAgent: DurableObjectNamespace<RecoveryThrowingAgent>;
  RecoverySlowStreamAgent: DurableObjectNamespace<RecoverySlowStreamAgent>;
  AsyncStartAdmissionAgent: DurableObjectNamespace<AsyncStartAdmissionAgent>;
  OnStartTurnAgent: DurableObjectNamespace<OnStartTurnAgent>;
  AIChatAgentToolParent: DurableObjectNamespace<AIChatAgentToolParent>;
  LongTurnAgent: DurableObjectNamespace<LongTurnAgent>;
  AIChatAgentToolChild: DurableObjectNamespace<AIChatAgentToolChild>;
  StuckAgentToolChild: DurableObjectNamespace<StuckAgentToolChild>;
  ReadonlyTurnAgent: DurableObjectNamespace<ReadonlyTurnAgent>;
  ToolHistoryAgent: DurableObjectNamespace<ToolHistoryAgent>;
};

/**
 * Store a chunk the way a reply does (`ReplyStreams.store`), with one flush
 * state per stream, for tests that write a stream by hand.
 */
const testFlushStates = new Map<string, ReplyFlushState>();
function storeStreamChunk(
  agent: AIChatAgent<Env>,
  streamId: string,
  body: string
): number | undefined {
  const streams = (agent as unknown as { _released: { streams: ReplyStreams } })
    ._released.streams;
  let state = testFlushStates.get(streamId);
  if (!state) {
    state = { chunksSinceFlush: 0, hasFlushedContent: false };
    testFlushStates.set(streamId, state);
  }
  let chunk: { type: string };
  try {
    chunk = JSON.parse(body) as { type: string };
  } catch {
    chunk = { type: "" };
  }
  return streams.store(streamId, chunk, body, state);
}

function storeTurnStreamChunk(
  agent: AIChatAgent<Env>,
  streamId: string,
  body: string
): number | undefined {
  // The chat module's stream of the turn (the seam's agent tools read it).
  const sync = agent.streams.__DO_NOT_USE_WILL_BREAK__sync();
  const bytes = new TextEncoder().encode(body).byteLength;
  if (bytes > sync.maxChunkBytes) return undefined;
  return sync.appendJson(streamId, body, bytes, {
    maxChunks: 10,
    maxBytes: 512 * 1024
  });
}

/**
 * Run a parent's awaited agent-tool runs' checks until each has settled:
 * a re-attached run asks its child again on its next check, made due here
 * instead of waiting for its wake. Paced, so the re-attach budgets (real
 * time) still pass.
 */
async function runAgentToolChecksForTest(agent: unknown): Promise<void> {
  const self = agent as {
    tasks: {
      runDue(definition: string): Promise<unknown>;
      peekList(options: {
        definition: string;
        status: string[];
      }): Array<{ runId: string }>;
      wait(runId: string): Promise<unknown>;
    };
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => unknown;
  };
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await self.tasks.runDue("__cf_agent_tool");
    const open = self.tasks.peekList({
      definition: "__cf_agent_tool",
      status: ["pending", "running"]
    });
    if (open.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
    self.sql`
      UPDATE cf_agents_task_runs SET next_at = ${Date.now() - 1}
      WHERE definition = '__cf_agent_tool' AND status = 'pending'
    `;
  }
}

/**
 * What the upgrade does with the released version's agent-tool rows, for
 * an agent that is already running: the migration's step (rows to runs,
 * the table dropped), with the runs written through Tasks so each is
 * woken, then the start's cancel of the released schedule rows.
 */
async function migrateReleasedAgentToolRunsForTest(
  agent: unknown
): Promise<void> {
  type Run = Parameters<Agent["tasks"]["importRun"]>[0];
  const host = agent as {
    ctx: DurableObjectState;
    tasks: Agent["tasks"];
    _resolvedOptions: { detachedMaxBudgetMs: number };
    _agentTools: {
      constructor: {
        releasedRunsMigration(
          budget: () => number,
          importRun: (sql: SqlStorage, run: Run) => boolean
        ): (storage: { sql: SqlStorage; kv: SyncKvStorage }) => void;
      };
      _cancelReleasedAgentToolSchedules(): Promise<void>;
    };
  };
  const runs: Run[] = [];
  const step = host._agentTools.constructor.releasedRunsMigration(
    () => host._resolvedOptions.detachedMaxBudgetMs,
    (_sql, run) => {
      runs.push(run);
      return true;
    }
  );
  host.ctx.storage.transactionSync(() =>
    step({ sql: host.ctx.storage.sql, kv: host.ctx.storage.kv })
  );
  for (const run of runs) await host.tasks.importRun(run);
  await host._agentTools._cancelReleasedAgentToolSchedules();
}

/**
 * The `cf_agent_tool_runs` table a released version kept, for tests that
 * seed its rows; the next start carries them into Task runs.
 */
function ensureReleasedAgentToolTable(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS cf_agent_tool_runs (
      run_id TEXT PRIMARY KEY, parent_tool_call_id TEXT,
      agent_type TEXT NOT NULL, input_preview TEXT,
      input_redacted INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL,
      summary TEXT, output_json TEXT, error_message TEXT,
      interrupted_reason TEXT, child_still_running INTEGER,
      display_metadata TEXT, display_order INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL, completed_at INTEGER,
      detached INTEGER NOT NULL DEFAULT 0, detached_on_finish TEXT,
      detached_notify_source TEXT, detached_max_budget_at INTEGER,
      finish_claimed_at INTEGER, finish_delivered_at INTEGER,
      give_up_claimed_at INTEGER, give_up_delivered_at INTEGER,
      detached_no_progress_budget_ms INTEGER, last_progress_at INTEGER,
      detached_on_milestones TEXT, event_delivery TEXT
    )
  `);
}

/**
 * A chat with viewers (`?role=viewer`, readonly) and the documented
 * `onChatMessage`: `streamText` over `convertToModelMessages(this.messages)`
 * with two server tools. `processPayment` asks for approval above 100;
 * `lookup` runs at once. The scripted model calls
 * `processPayment(500, "acme")` when the last user message asks it to
 * pay, says "ok" to any other question, and "done" after a tool result.
 * Each tool run is recorded. `holdRepliesForTest` keeps each reply's last
 * chunk until `releaseRepliesForTest`, so a reply can be held streaming.
 */
export class ReadonlyChatRequestAgent extends AIChatAgent<Env> {
  private _runs: string[] = [];
  private _prompts: unknown[] = [];
  private readonly _handledMessageTypes = recordHandledMessages(this);
  private _held: Promise<void> | undefined;
  private _release: (() => void) | undefined;

  holdRepliesForTest(): void {
    this._held = new Promise((resolve) => {
      this._release = resolve;
    });
  }

  releaseRepliesForTest(): void {
    this._release?.();
    this._held = undefined;
  }

  setMessageConcurrencyForTest(mode: "queue" | "latest" | "merge"): void {
    this.messageConcurrency = mode;
  }

  override shouldConnectionBeReadonly(
    _connection: Connection,
    ctx: { request: Request }
  ): boolean {
    return new URL(ctx.request.url).searchParams.get("role") === "viewer";
  }

  handledMessageCountForTest(type: string): number {
    return this._handledMessageTypes.filter((handled) => handled === type)
      .length;
  }

  async onChatMessage() {
    const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };
    const prompts = this._prompts;
    const held = this._held;
    const text = (delta: string) => [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta },
      { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }
    ];
    const scripted = {
      specificationVersion: "v3",
      provider: "test",
      modelId: "scripted",
      supportedUrls: {},
      async doGenerate() {
        throw new Error("doGenerate not implemented");
      },
      async doStream(options: {
        prompt: Array<{ role: string; content: unknown }>;
      }) {
        prompts.push(options.prompt);
        const last = options.prompt.at(-1);
        const asksToPay =
          last?.role === "user" && JSON.stringify(last.content).includes("pay");
        const chunks =
          last?.role === "tool"
            ? text("done")
            : asksToPay
              ? [
                  { type: "stream-start", warnings: [] },
                  {
                    type: "tool-call",
                    toolCallId: `call_model_${prompts.length}`,
                    toolName: "processPayment",
                    input: JSON.stringify({
                      amount: 500,
                      recipient: "acme"
                    })
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage
                  }
                ]
              : text("ok");
        return {
          stream: new ReadableStream({
            async start(controller) {
              for (const [i, chunk] of chunks.entries()) {
                if (i === chunks.length - 1) await held;
                controller.enqueue(chunk);
              }
              controller.close();
            }
          })
        };
      }
    };
    const result = streamText({
      model: scripted as unknown as LanguageModel,
      messages: await convertToModelMessages(this.messages),
      tools: {
        processPayment: tool({
          inputSchema: jsonSchema<{ amount: number; recipient: string }>({
            type: "object",
            properties: {
              amount: { type: "number" },
              recipient: { type: "string" }
            },
            required: ["amount", "recipient"]
          }),
          needsApproval: async ({ amount }) => amount > 100,
          execute: async ({ amount, recipient }) => {
            this._runs.push(`processPayment:${amount}->${recipient}`);
            return { paid: amount, to: recipient };
          }
        }),
        lookup: tool({
          inputSchema: jsonSchema<{ q: string }>({
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"]
          }),
          execute: async ({ q }) => {
            this._runs.push(`lookup:${q}`);
            return { q };
          }
        })
      }
    });
    return result.toUIMessageStreamResponse();
  }

  toolRunsForTest(): string[] {
    return this._runs;
  }

  promptsForTest(): unknown[] {
    return this._prompts;
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }

  setMaxPersistedMessages(max: number | null): void {
    this.maxPersistedMessages = max ?? undefined;
  }

  waitUntilStableForTest(): Promise<boolean> {
    return this.waitUntilStable({ timeout: 5000 });
  }
}

export class TestChatAgent extends AIChatAgent<Env> {
  /** Viewers (`?role=viewer`) are readonly. */
  override shouldConnectionBeReadonly(
    _connection: Connection,
    ctx: { request: Request }
  ): boolean {
    return new URL(ctx.request.url).searchParams.get("role") === "viewer";
  }

  /** Messages the chat protocol left to the app's `onMessage`. */
  private _forwardedMessages: string[] = [];

  override onMessage(_connection: Connection, message: WSMessage): void {
    if (typeof message === "string") this._forwardedMessages.push(message);
  }

  forwardedMessagesForTest(): string[] {
    return this._forwardedMessages;
  }

  // Store captured context for testing
  private _capturedContext: {
    hasAgent: boolean;
    hasConnection: boolean;
    connectionId: string | undefined;
  } | null = null;
  // Store context captured from nested async function (simulates tool execute)
  private _nestedContext: {
    hasAgent: boolean;
    hasConnection: boolean;
    connectionId: string | undefined;
  } | null = null;
  // Store captured body from onChatMessage options for testing
  private _capturedBody: Record<string, unknown> | undefined = undefined;
  // Store captured clientTools from onChatMessage options for testing
  private _capturedClientTools: ClientToolSchema[] | undefined = undefined;
  // Store captured requestId from onChatMessage options for testing
  private _capturedRequestId: string | undefined = undefined;
  private _chatMessageCallCount = 0;
  private _failedFirstContinuation = false;
  private _releaseHeldTurnQueue: (() => void) | null = null;

  private _fallbackOnFailedContinuation = false;
  private _handlingResponse = false;
  private _reentrantResponseHooks = 0;
  private _responseStatuses: string[] = [];

  /**
   * Make `onChatResponse` answer a failed continuation with a fallback
   * message through `saveMessages`, the way an app would.
   */
  setFallbackOnFailedContinuationForTest(value: boolean): void {
    this._fallbackOnFailedContinuation = value;
  }

  responseHookReportForTest(): { statuses: string[]; reentrant: number } {
    return {
      statuses: this._responseStatuses,
      reentrant: this._reentrantResponseHooks
    };
  }

  override async onChatResponse(result: ChatResponseResult): Promise<void> {
    if (this._handlingResponse) this._reentrantResponseHooks++;
    this._handlingResponse = true;
    try {
      this._responseStatuses.push(
        `${result.continuation ? "continuation" : "turn"}:${result.status}`
      );
      if (
        this._fallbackOnFailedContinuation &&
        result.continuation &&
        result.status === "error"
      ) {
        this._fallbackOnFailedContinuation = false;
        await this.setTestBody({});
        await this.saveMessages([
          ...this.messages,
          {
            id: "fallback-question",
            role: "user",
            parts: [{ type: "text", text: "Try again without the tool" }]
          }
        ]);
      }
    } finally {
      this._handlingResponse = false;
    }
  }

  private readonly _handledMessageTypes = recordHandledMessages(this);

  /** How many socket messages of `type` the agent has handled. */
  handledMessageCountForTest(type: string): number {
    return this._handledMessageTypes.filter((handled) => handled === type)
      .length;
  }

  /** When the agent received the socket message with this id. */
  receivedAtForTest(id: string): number | null {
    return messageReceivedAtForTest(this, id);
  }

  /** How many turns the queue holds, the running one included. */
  queuedTurnCountForTest(): number {
    return queuedTurnCountForTest(this);
  }

  /** Holds the next model call (inside onChatMessage) until released. */
  private _modelGate: TestGate | null = null;

  /**
   * Holds a continuation's errored stream (`continuationStreamError`) open
   * after its `start` chunk, until released.
   */
  private _continuationStreamErrorGate: TestGate | null = null;

  holdContinuationStreamErrorForTest(): void {
    this._continuationStreamErrorGate = new TestGate();
  }

  isContinuationStreamErrorHeldForTest(): boolean {
    return this._continuationStreamErrorGate?.reached ?? false;
  }

  releaseContinuationStreamErrorForTest(): void {
    this._continuationStreamErrorGate?.release();
    this._continuationStreamErrorGate = null;
  }

  holdNextModelCallForTest(): void {
    this._modelGate = new TestGate();
  }

  /** The roles of the messages the last output hook was given. */
  private _outputHookRoles: string[] = [];

  protected override getAgentToolOutput(
    request: { runId: string; input: unknown },
    messagesAfterStart: readonly ChatMessage[]
  ): unknown {
    this._outputHookRoles = messagesAfterStart.map((message) => message.role);
    return super.getAgentToolOutput(request, messagesAfterStart);
  }

  /**
   * An agent-tool run queued behind a chat turn: its tail is asked for
   * while it waits, and the turn ahead answers before it runs. Returns
   * whether the tail came back while the run waited, how the run ended,
   * the roles its output hook got, and the chunks its tail carried.
   */
  async queuedAgentToolRunForTest(): Promise<{
    tailWhileQueued: boolean;
    status: string | undefined;
    hookRoles: string[];
    tailChunks: number;
  }> {
    await this.holdTurnQueueForTest();
    void this.saveMessages([
      { id: "ahead", role: "user", parts: [{ type: "text", text: "ahead" }] }
    ]);
    const runId = crypto.randomUUID();
    await this.startAgentToolRun({ prompt: "queued" }, { runId });
    const tail = await this.tailAgentToolRun(runId);
    const tailWhileQueued =
      this.tasks.peek(`agent-tool:${runId}`)?.status === "pending";
    this.releaseTurnQueueForTest();
    const text = await new Response(
      tail as unknown as ReadableStream<Uint8Array>
    ).text();
    await this.tasks.wait(`agent-tool:${runId}`, { timeoutMs: 10_000 });
    const inspection = await this.inspectAgentToolRun(runId);
    return {
      tailWhileQueued,
      status: inspection?.status,
      hookRoles: this._outputHookRoles,
      tailChunks: text.trim() ? text.trim().split("\n").length : 0
    };
  }

  /** A settled run's kept reply, then a clear: what a parent reads after. */
  async clearedAgentToolRepliesForTest(): Promise<{
    before: number;
    after: number;
  }> {
    const runId = crypto.randomUUID();
    await this.startAgentToolRun({ prompt: "kept" }, { runId });
    await this.tasks.wait(`agent-tool:${runId}`, { timeoutMs: 10_000 });
    const before = (await this.getAgentToolChunks(runId)).length;
    this.resetTurnState();
    await this.waitUntilStable({ pendingInteraction: () => false });
    const after = (await this.getAgentToolChunks(runId)).length;
    return { before, after };
  }

  /**
   * Hold a turn's model call, let an agent-tool child it waits on stream
   * twice in quick succession, and return the credits the turn got.
   */
  async progressCreditWhileTurnRunsForTest(): Promise<number> {
    this.holdNextModelCallForTest();
    const turn = this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "wait on a child" }]
      }
    ]);
    // A bound for a slow machine: the turn reaches its model call.
    const deadline = Date.now() + 5000;
    while (!this.isModelCallHeldForTest() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const hook = this as unknown as {
      _onAgentToolStreamProgress(): Promise<void>;
    };
    await hook._onAgentToolStreamProgress();
    await hook._onAgentToolStreamProgress();
    const running = this.tasks.peekList({
      definition: "__cf_ai_chat_turn",
      status: ["running"]
    })[0];
    const credit = (
      running?.metadata?.chat as { progressCredit?: number } | undefined
    )?.progressCredit;
    this.releaseModelCallForTest();
    await turn;
    return credit ?? 0;
  }

  /** As an app's `persistMessages(this.messages)` call does. */
  async persistCurrentMessagesForTest(): Promise<void> {
    await this.persistMessages([...this.messages]);
  }

  isModelCallHeldForTest(): boolean {
    return this._modelGate?.reached ?? false;
  }

  releaseModelCallForTest(): void {
    this._modelGate?.release();
    this._modelGate = null;
  }

  /** Put a turn that does nothing at the front of the queue until released. */
  /**
   * Hold the chat's lane with a run of a test definition, so the turns that
   * arrive wait behind it until {@link releaseTurnQueueForTest}.
   */
  async holdTurnQueueForTest(): Promise<void> {
    const held = new Promise<void>((resolve) => {
      this._releaseHeldTurnQueue = resolve;
    });
    if (!heldLaneRegistered.has(this)) {
      heldLaneRegistered.add(this);
      this.tasks.register(HELD_LANE_DEFINITION, async () => {
        await heldLaneGates.get(this);
        return null;
      });
    }
    heldLaneGates.set(this, held);
    await this.tasks.run(HELD_LANE_DEFINITION, null, { lane: "chat" });
  }

  releaseTurnQueueForTest(): void {
    this._releaseHeldTurnQueue?.();
    this._releaseHeldTurnQueue = null;
  }

  /** The continuation whose stream comes next: running, else waiting. */
  pendingContinuationRequestIdForTest(): string | null {
    const state = continuationStateForTest(this);
    if (state.activeRequestId !== null) return state.activeRequestId;
    return (
      this._openChatTurnsForTest().find((run) => {
        const input = this.tasks.inputOf<ChatTurnInput>(run.runId);
        return input?.mode === "continue" || input?.trigger === "tool-answer";
      })?.runId ?? null
    );
  }

  private _openChatTurnsForTest(): readonly {
    runId: string;
    status: string;
  }[] {
    return (
      this as unknown as {
        _openChatTurns(): readonly { runId: string; status: string }[];
      }
    )._openChatTurns();
  }

  private _persistDelayForTest: {
    role: "user" | "assistant";
    ms: number;
  } | null = null;

  /**
   * Make `persistMessages` wait before it writes when the last message has
   * `role`, the way an app's override that awaits before `super` does.
   */
  setPersistDelayForTest(role: "user" | "assistant", ms: number): void {
    this._persistDelayForTest = { role, ms };
  }

  /** Holds the next `persistMessages` of a `role` message until released. */
  private _persistHold: { role: "user" | "assistant"; gate: TestGate } | null =
    null;

  private _laterNoteForTest: TestGate | null = null;

  override async persistMessages(
    messages: ChatMessage[],
    excludeBroadcastIds: string[] = [],
    options?: { _deleteStaleRows?: boolean }
  ) {
    const later = this._laterNoteForTest;
    if (later && !later.reached && messages.at(-1)?.role === "user") {
      void later.pass().then(() =>
        this.persistMessages([
          ...this.messages,
          {
            id: "note-later",
            role: "assistant",
            parts: [{ type: "text", text: "Stored later." }]
          }
        ])
      );
    }
    const wait = this._persistDelayForTest;
    if (wait && messages.at(-1)?.role === wait.role) {
      await new Promise((resolve) => setTimeout(resolve, wait.ms));
    }
    const hold = this._persistHold;
    if (hold && !hold.gate.reached && messages.at(-1)?.role === hold.role) {
      await hold.gate.pass();
    }
    return super.persistMessages(messages, excludeBroadcastIds, options);
  }

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ) {
    this._chatMessageCallCount++;
    // What the model request would hold: tool calls with no result.
    this._unansweredAtModelCall = this.messages.flatMap((message) =>
      message.parts.flatMap((part) => {
        const record = part as { toolCallId?: string; state?: string };
        return record.toolCallId &&
          (record.state === "input-available" ||
            record.state === "approval-requested")
          ? [record.toolCallId]
          : [];
      })
    );
    // Assistant messages the model request would end a turn of in reasoning.
    this._endsInReasoningAtModelCall = this.messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          message.parts.at(-1)?.type === "reasoning"
      )
      .map((message) => message.id);
    // Capture the body, clientTools, and requestId from options for testing
    this._capturedBody = options?.body;
    this._capturedClientTools = options?.clientTools;
    this._capturedRequestId = options?.requestId;

    // Capture getCurrentAgent() context for testing
    const { agent, connection } = getCurrentAgent();
    this._capturedContext = {
      hasAgent: agent !== undefined,
      hasConnection: connection !== undefined,
      connectionId: connection?.id
    };

    // Simulate what happens inside a tool's execute function:
    // It's a nested async function called from within onChatMessage
    await this._simulateToolExecute();

    const delayMs =
      typeof options?.body?.delayMs === "number" ? options.body.delayMs : 0;

    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const modelGate = this._modelGate;
    if (modelGate && !modelGate.reached) await modelGate.pass();

    // Every continuation fails before it produces a response.
    if (
      options?.continuation === true &&
      options.body?.failContinuations === true
    ) {
      throw new Error("The model is unavailable");
    }

    // The first continuation fails before it produces a response.
    if (
      options?.continuation === true &&
      options.body?.failFirstContinuation === true &&
      !this._failedFirstContinuation
    ) {
      this._failedFirstContinuation = true;
      throw new Error("The model is unavailable");
    }

    const chainedContinuationResponse =
      this._getChainedContinuationRegressionResponse();
    if (chainedContinuationResponse) {
      return chainedContinuationResponse;
    }

    const lastAssistant = [...this.messages]
      .reverse()
      .find((message) => message.role === "assistant");

    if (
      options?.body?.emptyContinuationResponse === true &&
      lastAssistant?.parts.some(
        (part) =>
          part.type.startsWith("tool-") &&
          "state" in part &&
          part.state === "output-available"
      )
    ) {
      return new Response(null);
    }

    // A turn that ends on a client tool call. The continuation that answers
    // its result falls through to the plain reply.
    if (options?.body?.clientToolCall === true && !options.continuation) {
      return makeSSEChunkResponse([
        { type: "start" },
        {
          type: "tool-input-available",
          toolCallId: "call-turn",
          toolName: "testTool",
          input: {}
        },
        { type: "finish" }
      ]);
    }

    // A server tool starts running and its stream never finishes: only a
    // stop, a stall or an eviction ends it.
    if (options?.body?.serverToolThenHang === true) {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of [
              { type: "start" },
              {
                type: "tool-input-available",
                toolCallId: "call-server-hang",
                toolName: "slowServerTool",
                input: {}
              }
            ]) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
              );
            }
          },
          cancel() {}
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );
    }

    // The reply writes text, then the model's reasoning, and never
    // finishes: only a stop, a stall or an eviction ends it.
    if (options?.body?.reasoningThenHang === true) {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(controller) {
            // `hangIn` picks where the reply hangs: in its reasoning with
            // no text before it, or in the middle of its text.
            const hangIn = options?.body?.hangIn;
            const text = [
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: "Partial answer" }
            ];
            const reasoning = [
              { type: "reasoning-start", id: "r" },
              { type: "reasoning-delta", id: "r", delta: "Let me think" },
              { type: "reasoning-end", id: "r" }
            ];
            for (const chunk of [
              { type: "start" },
              { type: "start-step" },
              ...(hangIn === "reasoning"
                ? reasoning
                : hangIn === "text"
                  ? text
                  : [...text, { type: "text-end", id: "t" }, ...reasoning])
            ]) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
              );
            }
          },
          cancel() {}
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );
    }

    if (options?.body?.sseWithMessageId === true) {
      return makeSSEChunkResponse([
        { type: "start", messageId: `fresh-msg-${Date.now()}` },
        { type: "text-start", id: "sse-t" },
        { type: "text-delta", id: "sse-t", delta: "SSE reply" },
        { type: "text-end", id: "sse-t" },
        { type: "finish" }
      ]);
    }

    // A custom stream that emits the approval request before the canonical
    // tool input, with no input deltas (#1872).
    if (options?.body?.lateToolInput === true) {
      return makeSSEChunkResponse([
        { type: "start" },
        {
          type: "tool-input-start",
          toolCallId: "call-late-input",
          toolName: "deleteFile"
        },
        {
          type: "tool-approval-request",
          toolCallId: "call-late-input",
          approvalId: "approval-late-input"
        },
        {
          type: "tool-input-available",
          toolCallId: "call-late-input",
          toolName: "deleteFile",
          input: { path: "notes.txt" }
        },
        { type: "finish" }
      ]);
    }

    // Mirrors the common provider (e.g. Workers AI) that emits a `start`
    // chunk WITHOUT a messageId, so the server must stamp its allocated id.
    if (options?.body?.sseWithoutMessageId === true) {
      return makeSSEChunkResponse([
        { type: "start" },
        { type: "text-start", id: "sse-t" },
        { type: "text-delta", id: "sse-t", delta: "SSE reply" },
        { type: "text-end", id: "sse-t" },
        { type: "finish" }
      ]);
    }

    const continuationStreamError = options?.body?.continuationStreamError;
    if (options?.continuation && typeof continuationStreamError === "string") {
      const delayMs =
        typeof options.body?.continuationStreamErrorDelayMs === "number"
          ? options.body.continuationStreamErrorDelayMs
          : 25;
      const gate = this._continuationStreamErrorGate;
      return makeDelayedSSEChunkResponse(
        [
          { type: "start" },
          ...(gate ? [{ gate }] : []),
          { type: "error", errorText: continuationStreamError }
        ],
        delayMs,
        options.abortSignal
      );
    }

    if (
      options?.continuation === true &&
      options.body?.reasoningContinuation === true
    ) {
      const chunks = [
        { type: "start" },
        { type: "reasoning-start", id: "reasoning_issue_1480" },
        {
          type: "reasoning-delta",
          id: "reasoning_issue_1480",
          delta: "continuation reasoning"
        },
        { type: "reasoning-end", id: "reasoning_issue_1480" },
        { type: "text-start", id: "text_issue_1480" },
        {
          type: "text-delta",
          id: "text_issue_1480",
          delta: "continuation answer"
        },
        { type: "text-end", id: "text_issue_1480" },
        { type: "finish" }
      ];

      if (options.body.delayContinuationChunks === true) {
        return makeDelayedSSEChunkResponse(chunks, 100);
      }

      return makeSSEChunkResponse(chunks);
    }

    // A hand-written stream that carries a client tool call and the answer
    // in one step: no `start-step` between them, finish reason `stop`.
    if (
      options?.body?.answerInSameStepAsToolCall === true &&
      !options.continuation
    ) {
      return makeDelayedSSEChunkResponse(
        [
          { type: "start" },
          {
            type: "tool-input-available",
            toolCallId: "call_same_step",
            toolName: "fastClientTool",
            input: {}
          },
          { type: "text-start", id: "text_same_step" },
          {
            type: "text-delta",
            id: "text_same_step",
            delta: "Here is the answer."
          },
          { type: "text-end", id: "text_same_step" },
          { type: "finish", finishReason: "stop" }
        ],
        75,
        options.abortSignal
      );
    }

    // Reproduce a client-tool result that round-trips while the original
    // multi-step stream is still active, followed by a final assistant step and
    // a normal stop. A second auto-continuation would be stale.
    if (options?.body?.consumeClientToolResultWithinStream === true) {
      if (options.continuation) {
        return new Response("Unexpected stale continuation");
      }
      return makeDelayedSSEChunkResponse(
        [
          { type: "start" },
          { type: "start-step" },
          {
            type: "tool-input-available",
            toolCallId: "call_consumed_within_stream",
            toolName: "fastClientTool",
            input: {}
          },
          { type: "finish-step" },
          { type: "start-step" },
          { type: "text-start", id: "text_after_client_tool" },
          {
            type: "text-delta",
            id: "text_after_client_tool",
            delta: "The tool result was handled."
          },
          { type: "text-end", id: "text_after_client_tool" },
          { type: "finish-step" },
          { type: "finish", finishReason: "stop" }
        ],
        75,
        options.abortSignal
      );
    }

    // A stop with a sibling tool call still unanswered: the continuation opted
    // into by the first result must survive until the sibling answers.
    if (options?.body?.stopWithPendingSibling === true) {
      if (options.continuation) {
        return makeSSEChunkResponse([
          { type: "start" },
          { type: "start-step" },
          { type: "text-start", id: "text_after_batch" },
          { type: "text-delta", id: "text_after_batch", delta: "Both done." },
          { type: "text-end", id: "text_after_batch" },
          { type: "finish-step" },
          { type: "finish", finishReason: "stop" }
        ]);
      }
      return makeDelayedSSEChunkResponse(
        [
          { type: "start" },
          { type: "start-step" },
          {
            type: "tool-input-available",
            toolCallId: "call_sibling_a",
            toolName: "fastClientTool",
            input: {}
          },
          {
            type: "tool-input-available",
            toolCallId: "call_sibling_b",
            toolName: "fastClientTool",
            input: {}
          },
          { type: "text-start", id: "text_with_pending_sibling" },
          {
            type: "text-delta",
            id: "text_with_pending_sibling",
            delta: "Waiting on the tools."
          },
          { type: "text-end", id: "text_with_pending_sibling" },
          { type: "finish-step" },
          { type: "finish", finishReason: "stop" }
        ],
        75,
        options.abortSignal
      );
    }

    // Companion control: when the stream stops at the tool call, the result has
    // not yet been consumed and stream finalization must still re-arm it.
    if (options?.body?.finishWithUnconsumedClientTool === true) {
      if (options.continuation) {
        return new Response("Expected tool continuation");
      }
      return makeDelayedSSEChunkResponse(
        [
          { type: "start" },
          { type: "start-step" },
          {
            type: "tool-input-available",
            toolCallId: "call_unconsumed_at_stream_end",
            toolName: "fastClientTool",
            input: {}
          },
          { type: "finish-step" },
          { type: "finish", finishReason: "tool-calls" }
        ],
        75,
        options.abortSignal
      );
    }

    // Issue #1404: simulate the OpenAI Responses API "provider replay"
    // pattern. When asked to continue after a tool result, some providers
    // re-emit the prior tool call (start + delta + available) plus the
    // result that was just supplied. Without the issue #1404 fix this
    // would visibly regress the AI SDK's tool part state on the client.
    if (
      options?.body?.replayPriorToolCall === true &&
      lastAssistant?.parts.some(
        (part) =>
          "toolCallId" in part &&
          part.toolCallId === options.body?.replayToolCallId &&
          "state" in part &&
          part.state === "output-available"
      )
    ) {
      const toolCallId = options.body.replayToolCallId as string;
      const toolName = options.body.replayToolName as string;
      const replayInput = options.body.replayInput;
      const replayOutput = options.body.replayOutput;
      return makeSSEChunkResponse([
        { type: "start" },
        { type: "start-step" },
        { type: "tool-input-start", toolCallId, toolName },
        { type: "tool-input-delta", toolCallId, input: {} },
        {
          type: "tool-input-available",
          toolCallId,
          toolName,
          input: replayInput
        },
        { type: "tool-output-available", toolCallId, output: replayOutput },
        { type: "finish-step" },
        { type: "finish", finishReason: "tool-calls" }
      ]);
    }

    // Simple echo response for testing
    return new Response("Hello from chat agent!", {
      headers: { "Content-Type": "text/plain" }
    });
  }

  // Test helper: apply a tool result the way the tool-result handler does,
  // with no auto-continuation, so tests can exercise the idempotency branch
  // (issue #1404).
  async testApplyToolResult(
    toolCallId: string,
    toolName: string,
    output: unknown,
    overrideState?: "output-error",
    errorText?: string
  ): Promise<boolean> {
    void toolName;
    // The chat module's tool answer, as a tab sends it, with no
    // continuation. It applied when it changed the stored transcript.
    const deps = (this as unknown as { _chatDeps(): ChatDeps })._chatDeps();
    const lane = (this as unknown as { _chatLane(): ChatLane })._chatLane();
    const before = JSON.stringify(await this.sessions.session().getHistory());
    await chatDispatch(
      deps,
      lane,
      { id: "test-tool-result", send: () => {} } as unknown as Connection,
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_RESULT,
        toolCallId,
        toolName,
        output,
        ...(overrideState && { state: overrideState }),
        ...(errorText !== undefined && { errorText }),
        autoContinue: false
      })
    );
    return (
      JSON.stringify(await this.sessions.session().getHistory()) !== before
    );
  }

  private _getChainedContinuationRegressionResponse(): Response | undefined {
    const lastAssistant = [...this.messages]
      .reverse()
      .find((message) => message.role === "assistant");

    if (!lastAssistant) {
      return undefined;
    }

    const readWorkflowPart = this._findToolPart(
      lastAssistant,
      "call_read_workflow_regression"
    );
    const editWorkflowPart = this._findToolPart(
      lastAssistant,
      "call_edit_workflow_regression"
    );

    if (
      readWorkflowPart?.state === "output-available" &&
      editWorkflowPart === undefined
    ) {
      return makeSSEChunkResponse([
        { type: "start-step" },
        { type: "text-start", id: "txt-approval-step" },
        {
          type: "text-delta",
          id: "txt-approval-step",
          delta: "Reviewing workflow edits now."
        },
        { type: "text-end", id: "txt-approval-step" },
        {
          type: "tool-input-available",
          toolCallId: "call_edit_workflow_regression",
          toolName: "editWorkflow",
          input: { patch: "set retries=3" }
        },
        {
          type: "tool-approval-request",
          toolCallId: "call_edit_workflow_regression",
          approvalId: "approval_edit_workflow_regression"
        }
      ]);
    }

    if (editWorkflowPart?.state === "approval-responded") {
      return makeSSEChunkResponse([
        { type: "start-step" },
        {
          type: "tool-output-available",
          toolCallId: "call_edit_workflow_regression",
          output: { applied: true }
        },
        { type: "text-start", id: "txt-final-step" },
        {
          type: "text-delta",
          id: "txt-final-step",
          delta: "Workflow edit approved and applied."
        },
        { type: "text-end", id: "txt-final-step" }
      ]);
    }

    return undefined;
  }

  private _findToolPart(
    message: ChatMessage,
    toolCallId: string
  ): TestToolCallPart | undefined {
    return message.parts.find(
      (part): part is TestToolCallPart =>
        "toolCallId" in part && part.toolCallId === toolCallId
    );
  }

  // This simulates an AI SDK tool's execute function being called
  private async _simulateToolExecute(): Promise<void> {
    // Add a small delay to ensure we're in a new microtask (like real tool execution)
    await Promise.resolve();

    // Capture context inside the "tool execute" function
    const { agent, connection } = getCurrentAgent();
    this._nestedContext = {
      hasAgent: agent !== undefined,
      hasConnection: connection !== undefined,
      connectionId: connection?.id
    };
  }

  getCapturedContext(): {
    hasAgent: boolean;
    hasConnection: boolean;
    connectionId: string | undefined;
  } | null {
    return this._capturedContext;
  }

  getNestedContext(): {
    hasAgent: boolean;
    hasConnection: boolean;
    connectionId: string | undefined;
  } | null {
    return this._nestedContext;
  }

  clearCapturedContext(): void {
    this._capturedContext = null;
    this._nestedContext = null;
    this._capturedBody = undefined;
    this._capturedClientTools = undefined;
    this._capturedRequestId = undefined;
  }

  getCapturedBody(): Record<string, unknown> | undefined {
    return this._capturedBody;
  }

  getCapturedClientTools(): ClientToolSchema[] | undefined {
    return this._capturedClientTools;
  }

  getCapturedRequestId(): string | undefined {
    return this._capturedRequestId;
  }

  waitUntilStableForTest(options?: { timeout?: number }): Promise<boolean> {
    return this.waitUntilStable(options);
  }

  async setTestBody(body: Record<string, unknown>): Promise<void> {
    // The chat module's request context: what a server turn runs with.
    await this.sessions
      .session()
      .internal_setConfig(CHAT_REQUEST_CONTEXT_KEY, JSON.stringify({ body }));
  }

  resetTurnStateForTest(): void {
    this.resetTurnState();
  }

  isChatTurnActiveForTest(): boolean {
    return this._openChatTurns().some((run) => run.status === "running");
  }

  async waitForIdleForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }

  getChatMessageCallCountForTest(): number {
    return this._chatMessageCallCount;
  }

  abortAllRequestsForTest(): void {
    this.abortAllRequests();
  }

  private _unansweredAtModelCall: string[] = [];

  private _endsInReasoningAtModelCall: string[] = [];

  /** Assistant messages that ended in reasoning when the model was called. */
  getEndsInReasoningAtModelCallForTest(): string[] {
    return this._endsInReasoningAtModelCall;
  }

  /** The client tools stored for later turns. */
  getStoredClientToolsForTest(): ClientToolSchema[] | undefined {
    return this._lastClientTools;
  }

  /** Store client tools as a request that sent them would. */
  async setClientToolsForTest(clientTools: ClientToolSchema[]): Promise<void> {
    await this._setRequestContext({ body: this._lastBody, clientTools });
  }

  /** Tool calls with no result in the transcript the last turn's model saw. */
  getUnansweredAtModelCallForTest(): string[] {
    return this._unansweredAtModelCall;
  }

  hasPendingInteractionForTest(): boolean {
    return this.hasPendingInteraction();
  }

  getContinuationStateForTest(): ContinuationStateForTest {
    return continuationStateForTest(this);
  }

  /** How turn `requestId` ended, as the chat recorded its end frame. */
  getTurnOutcomeForTest(requestId: string): string | null {
    return (
      recentChatTerminal(this.ctx.storage.kv, [requestId])?.outcome ?? null
    );
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }

  async getMessagesForTest(): Promise<ChatMessage[]> {
    // `this.messages` hydrates in `onStart`; native RPC bypasses fetch, so a
    // freshly woken object has to start the lifecycle before reading it.
    await this.__unsafe_ensureInitialized();
    return this.messages as ChatMessage[];
  }

  /**
   * Count of Sessions change-feed events. An unchanged row writes nothing and
   * dispatches no event, so this is the observable no-op signal.
   */
  sessionChangeEventCountForTest(): number {
    return sessionChangeEventCount(this);
  }

  /** Continuation rows the store currently holds for this object. */
  continuationRowCountForTest(): number {
    return Number(
      this.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM cf_agents_session_message_chunks")
        .one().count
    );
  }

  async clearSessionForTest(): Promise<void> {
    await this.sessions.session().clearMessages();
    this.messages = [];
  }

  seedLegacyMessagesForTest(later: Array<{ id: string }> = []): void {
    this.sql`
      CREATE TABLE cf_ai_chat_agent_messages (
        id TEXT PRIMARY KEY,
        message TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `;
    this.sql`
      INSERT INTO cf_ai_chat_agent_messages (id, message, created_at)
      VALUES (
        'legacy-v4',
        ${JSON.stringify({ id: "legacy-v4", role: "user", content: "old format" })},
        '2026-01-01 00:00:00'
      )
    `;
    this.sql`
      INSERT INTO cf_ai_chat_agent_messages (id, message, created_at)
      VALUES (
        'legacy-v5',
        ${JSON.stringify({ id: "legacy-v5", role: "assistant", parts: [{ type: "text", text: "new format" }] })},
        '2026-01-01 00:00:01'
      )
    `;
    for (const message of later) {
      this.sql`
        INSERT INTO cf_ai_chat_agent_messages (id, message, created_at)
        VALUES (${message.id}, ${JSON.stringify(message)}, '2026-01-01 00:00:02')
      `;
    }
  }

  /** Store messages in Sessions exactly as given, as an older lift left them. */
  async importMessagesForTest(messages: ChatMessage[]): Promise<void> {
    let parentId: string | null = null;
    for (const [index, message] of messages.entries()) {
      await this.sessions
        .session()
        .importMessage(message, { parentId, createdAt: index });
      parentId = message.id;
    }
  }

  legacyMessageTableNamesForTest(): string[] {
    return this.ctx.storage.sql
      .exec(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name LIKE 'cf_ai_chat_agent_messages%'
         ORDER BY name`
      )
      .toArray()
      .map((row) => String(row.name));
  }

  /**
   * Drive the `detached: { notify }` completion hook directly (the warm-path /
   * backbone delivery is exercised elsewhere). Called `times` times to prove the
   * deterministic message id collapses re-delivery to a single injected turn.
   */
  async notifyDetachedFinishForTest(options?: {
    runId?: string;
    notifySource?: string;
    status?: AgentToolLifecycleResult["status"];
    times?: number;
  }): Promise<void> {
    const runId = options?.runId ?? "detached-notify-run";
    const status = options?.status ?? "completed";
    const internals = this as unknown as {
      _cfDetachedNotifyFinish(
        run: AgentToolRunInfo,
        result: AgentToolLifecycleResult
      ): Promise<void>;
    };
    for (let i = 0; i < (options?.times ?? 1); i++) {
      await internals._cfDetachedNotifyFinish(
        {
          runId,
          agentType: "Researcher",
          status,
          inputPreview: "detached topic",
          displayOrder: 0,
          startedAt: Date.now(),
          ...(options?.notifySource !== undefined && {
            notifySource: options.notifySource
          })
        },
        { status, summary: "detached summary" }
      );
    }
  }

  /**
   * Drive the `detached: { onMilestones }` hook directly. Called `times` times to
   * prove the deterministic message id collapses warm-path + reconcile delivery
   * to a single injected message.
   */
  async notifyDetachedMilestoneForTest(options?: {
    runId?: string;
    name?: string;
    notifySource?: string;
    times?: number;
    mode?: "react" | "narrate";
  }): Promise<void> {
    const runId = options?.runId ?? "detached-milestone-run";
    const name = options?.name ?? "sources-gathered";
    const mode = options?.mode ?? "narrate";
    const internals = this as unknown as {
      _deliverDetachedMilestone(
        run: AgentToolRunInfo,
        milestone: {
          name: string;
          sequence: number;
          at: number;
          data?: unknown;
        },
        mode: "react" | "narrate"
      ): Promise<void>;
    };
    for (let i = 0; i < (options?.times ?? 2); i++) {
      await internals._deliverDetachedMilestone(
        {
          runId,
          agentType: "Researcher",
          status: "running",
          inputPreview: "detached topic",
          displayOrder: 0,
          startedAt: Date.now(),
          ...(options?.notifySource !== undefined && {
            notifySource: options.notifySource
          })
        },
        { name, sequence: 0, at: Date.now(), data: { sources: 2 } },
        mode
      );
    }
  }

  async testPersistToolCall(messageId: string, toolName: string) {
    const toolCallPart: TestToolCallPart = {
      type: `tool-${toolName}`,
      toolCallId: `call_${messageId}`,
      state: "input-available",
      input: { location: "London" }
    };

    const messageWithToolCall: ChatMessage = {
      id: messageId,
      role: "assistant",
      parts: [toolCallPart] as ChatMessage["parts"]
    };
    await this.persistMessages([messageWithToolCall]);
    return messageWithToolCall;
  }

  async testPersistApprovalRequest(messageId: string, toolName: string) {
    const toolApprovalPart: TestToolCallPart = {
      type: `tool-${toolName}`,
      toolCallId: `call_${messageId}`,
      state: "approval-requested",
      input: { location: "London" },
      approval: { id: `approval_${messageId}` }
    };

    const messageWithApprovalRequest: ChatMessage = {
      id: messageId,
      role: "assistant",
      parts: [toolApprovalPart] as ChatMessage["parts"]
    };
    await this.persistMessages([messageWithApprovalRequest]);
    return messageWithApprovalRequest;
  }

  async testPersistToolResult(
    messageId: string,
    toolName: string,
    output: string
  ) {
    const toolResultPart: TestToolCallPart = {
      type: `tool-${toolName}`,
      toolCallId: `call_${messageId}`,
      state: "output-available",
      input: { location: "London" },
      output
    };

    const messageWithToolOutput: ChatMessage = {
      id: messageId,
      role: "assistant",
      parts: [toolResultPart] as ChatMessage["parts"]
    };
    await this.persistMessages([messageWithToolOutput]);
    return messageWithToolOutput;
  }

  // Resumable streaming test helpers

  testStartStream(
    requestId: string,
    options?: { messageId?: string; continuation?: boolean }
  ): string {
    return this["_released"].streams.start(requestId, options);
  }

  async testStoreStreamChunk(
    streamId: string,
    body: string
  ): Promise<number | undefined> {
    return storeStreamChunk(this, streamId, body);
  }

  testFlushChunkBuffer(): void {
    this["_released"].streams.flushBuffer();
  }

  /**
   * Retire a stream (a cutover) and credit once, then read the KV key
   * earlier versions mirrored the progress marker into.
   */
  async probeProgressMirrorForTest(): Promise<unknown> {
    const stream = this["_released"].streams;
    const id = stream.start("req-mirror");
    for (let i = 0; i < 10; i++) stream.storeChunk(id, `{"i":${i}}`);
    stream.finish(id);
    stream.cutover(id, () => {});
    stream.creditProgress();
    await new Promise((resolve) => setTimeout(resolve, 10));
    return this.ctx.storage.get(CHAT_RECOVERY_PROGRESS_KEY);
  }

  testCompleteStream(streamId: string): void {
    this["_released"].streams.complete(streamId);
  }

  testMarkStreamError(streamId: string): void {
    this["_released"].streams.error(streamId);
  }

  getActiveStreamId(): string | null {
    return this["_released"].streams.activeStreamId;
  }

  getActiveRequestId(): string | null {
    return (
      this._openChatTurns().find((run) => run.status === "running")?.runId ??
      null
    );
  }

  getStreamChunks(
    streamId: string
  ): Array<{ body: string; chunk_index: number }> {
    // Delegate to ReplyStreams so tests see the same unpacked, per-chunk
    // view that production consumers get (packed segment rows are expanded).
    return this["_released"].streams.getStreamChunks(streamId);
  }

  /** Rows a stream's chunks are stored in. */
  getStreamBlockRowCount(streamId: string): number {
    return (
      this.sql<{ cnt: number }>`
        select count(*) as cnt from cf_agents_stream_blocks
        where stream_id = ${streamId}
      `[0]?.cnt ?? 0
    );
  }

  /**
   * Number of stored seqs for a stream (one per chunk; a packed segment
   * from an older version counts as 1): the cursor, read from the block
   * log's tail.
   */
  getStreamChunkRowCount(streamId: string): number {
    const result = this.sql<{ cnt: number | null }>`
      select max(seq_to) as cnt from cf_agents_stream_blocks
      where stream_id = ${streamId}
    `;
    return result?.[0]?.cnt ?? 0;
  }

  /**
   * Seed legacy one-row-per-chunk records (the pre-packing storage format) so
   * tests can verify backward-compatible unpacking of older data.
   */
  insertLegacyChunkRows(
    streamId: string,
    requestId: string,
    bodies: string[]
  ): void {
    const now = Date.now();
    this.sql`
      insert into cf_agents_streams
        (stream_id, state, tag, metadata, chunk_count, created_at, updated_at, closed_at)
      values (${streamId}, 'completed', ${requestId}, ${JSON.stringify({ cfChat: 1 })},
              ${bodies.length}, ${now}, ${now}, ${now})
    `;
    if (bodies.length > 0) {
      this.sql`
        insert into cf_agents_stream_blocks
          (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
        values (${streamId}, 0, 0, ${bodies.length},
                ${bodies.map((b) => JSON.stringify(b)).join(",")}, ${now}, ${now})
      `;
    }
  }

  getStreamMetadata(
    streamId: string
  ): { status: string; request_id: string } | null {
    return this["_released"].streams.getStreamMetadata(streamId);
  }

  /**
   * Store a reply, cut off a stream that continued it, and rebuild the
   * stream's reply twice (a reconnect, then recovery). Returns the stored
   * reply's text parts.
   */
  async rebuildContinuedReplyTwiceForTest(): Promise<string[]> {
    await this.persistMessages([
      { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "text", text: "Before", state: "done" }]
      }
    ]);
    const self = this["_released"];
    const streamId = this["_released"].streams.start("req-continued", {
      messageId: "a1",
      continuation: true,
      basePartCount: 1
    });
    for (const chunk of [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "After" }
    ]) {
      this["_released"].streams.storeChunk(streamId, JSON.stringify(chunk));
    }
    this["_released"].streams.flushBuffer();
    await self.persistOrphanedStream(streamId);
    await self.persistOrphanedStream(streamId);
    const reply = this.messages.find((m) => m.id === "a1");
    return (reply?.parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text);
  }

  getAllStreamMetadata(): Array<{
    id: string;
    status: string;
    request_id: string;
    created_at: number;
    message_id: string | null;
  }> {
    return this["_released"].streams.getAllStreamMetadata();
  }

  testInsertStaleStream(
    streamId: string,
    requestId: string,
    ageMs: number
  ): void {
    const createdAt = Date.now() - ageMs;
    this.streams.__DO_NOT_USE_WILL_BREAK__sync().importStream({
      streamId,
      state: "streaming",
      tag: requestId,
      metadata: { cfChat: 1 },
      chunkCount: 0,
      createdAt,
      updatedAt: createdAt,
      closedAt: null
    });
  }

  /** Append a chunk to a stream dated `ageMs` in the past (last-activity sweep). */
  testInsertStreamChunkAt(streamId: string, ageMs: number): void {
    this.streams
      .__DO_NOT_USE_WILL_BREAK__sync()
      .importChunk(streamId, '{"type":"text"}', Date.now() - ageMs);
  }

  testInsertOldErroredStream(
    streamId: string,
    requestId: string,
    ageMs: number
  ): void {
    const createdAt = Date.now() - ageMs;
    const completedAt = createdAt + 1000;
    this.sql`
      insert into cf_agents_streams
        (stream_id, state, tag, metadata, chunk_count, created_at, updated_at, closed_at)
      values (${streamId}, 'errored', ${requestId}, ${JSON.stringify({ cfChat: 1 })},
              0, ${createdAt}, ${completedAt}, ${completedAt})
    `;
  }

  testRestoreActiveStream(): void {
    this["_released"].streams.restore();
  }

  /** Reclaim leftover chat streams now, as the next stream start would. */
  testReclaimStreams(nowMs?: number): number {
    return this["_released"].streams.reclaim(nowMs);
  }

  /** Number of pending stream-cleanup schedules (always 0: none are armed). */
  testCountStreamCleanupSchedules(): number {
    return this.getSchedules().filter(
      (s) => s.callback === "_cleanupStreamBuffers"
    ).length;
  }

  /**
   * Simulate DO hibernation wake by reopening the reply stream log.
   * Opening calls restore() which reads from SQLite and sets
   * _activeStreamId, but _isLive remains false (no live LLM reader).
   * This mimics the DO constructor running after eviction.
   */
  /** The recorded end of `requestId` (the recent terminals), or null. */
  recentTerminalForTest(requestId: string): unknown {
    return recentChatTerminal(this.ctx.storage.kv, [requestId]);
  }

  /**
   * Insert a raw JSON string as a message directly into SQLite.
   * Used to test validation of malformed/corrupt messages.
   */
  async insertRawMessage(rowId: string, rawJson: string): Promise<void> {
    const parentId =
      (await this.sessions.session().getLatestLeaf())?.id ?? null;
    this.sql`
      INSERT INTO cf_agents_session_messages
        (id, session_id, seq, parent_id, role, content, token_estimate,
         created_at)
      VALUES (
        ${rowId}, '',
        (SELECT COALESCE(MAX(seq), 0) + 1
         FROM cf_agents_session_messages WHERE session_id = ''),
        ${parentId}, 'user', ${rawJson}, 0, ${Date.now()}
      )
    `;
  }

  setMaxPersistedMessages(max: number | null): void {
    this.maxPersistedMessages = max ?? undefined;
  }

  /** Set after construction, as an app's class field or constructor does. */
  setHydrationByteBudgetForTest(bytes: number): void {
    this.hydrationByteBudget = bytes;
  }

  getMessageCount(): Promise<number> {
    return persistedMessageCount(this);
  }

  /**
   * Returns the number of active abort controllers.
   * Used to verify that cleanup happens after stream completion.
   * If controllers leak, this count grows with each request.
   */
  getAbortControllerCount(): number {
    return this._openChatTurns().filter((run) => run.status === "running")
      .length;
  }
}

/**
 * Test agent that overrides sanitizeMessageForPersistence to strip custom data.
 * Used to verify the user-overridable hook runs after built-in sanitization.
 */
export class CustomSanitizeAgent extends AIChatAgent<Env> {
  async onChatMessage() {
    return new Response("ok");
  }

  protected sanitizeMessageForPersistence(message: ChatMessage): ChatMessage {
    return {
      ...message,
      parts: message.parts.map((part) => {
        if (
          "output" in part &&
          part.output != null &&
          typeof part.output === "object" &&
          "content" in (part.output as Record<string, unknown>)
        ) {
          return {
            ...part,
            output: {
              ...(part.output as Record<string, unknown>),
              content: "[custom-redacted]"
            }
          };
        }
        return part;
      }) as ChatMessage["parts"]
    };
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }

  async saveUserMessageWithToolOutput(message: ChatMessage) {
    await this.saveMessages([message]);
  }
}

/**
 * Test agent that streams chunks slowly, useful for testing cancel/abort.
 *
 * Control via request body fields:
 * - `format`: "sse" | "plaintext" (default: "plaintext")
 * - `useAbortSignal`: boolean — whether to connect abortSignal to the stream
 * - `responseDelayMs`: delay before returning the response (default: 0)
 * - `chunkCount`: number of chunks to emit (default: 20)
 * - `chunkDelayMs`: delay between chunks in ms (default: 50)
 */
export class SlowStreamAgent extends AIChatAgent<Env> {
  private readonly _handledMessageTypes = recordHandledMessages(this);

  /** The grouping spans the agent opened, each with the one it was under. */
  private readonly _spansOpened: {
    name: string;
    under: string | undefined;
    attributes: Record<string, string | number | boolean>;
  }[] = [];
  private readonly _spanStack: string[] = [];
  /** What the turns' `invoke_agent` spans are written with. */
  private readonly _recordingTracer = new RecordingTracer();
  /** The grouping span each `invoke_agent` span was opened under. */
  private readonly _operationsUnder: (string | undefined)[] = [];
  /** Where the OTLP spans of the turns go, once enabled. */
  private _otlpExporter: MemoryExporter | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const open = this._withAgentSpan.bind(this);
    // SAFETY: the helper's own overloads, recorded and passed through.
    this._withAgentSpan = ((
      ...args: Parameters<typeof open>
    ): ReturnType<typeof open> => {
      const [operation, , attributes] = args;
      this._spansOpened.push({
        name: operation,
        under: this._spanStack.at(-1),
        attributes: { ...attributes } as Record<
          string,
          string | number | boolean
        >
      });
      this._spanStack.push(operation);
      const left = () => {
        this._spanStack.splice(this._spanStack.lastIndexOf(operation), 1);
      };
      let result: ReturnType<typeof open>;
      try {
        result = open(...args);
      } catch (error) {
        left();
        throw error;
      }
      if (result instanceof Promise) return result.finally(left);
      left();
      return result;
    }) as typeof this._withAgentSpan;
  }

  protected override _chatTracer() {
    this._operationsUnder.push(this._spanStack.at(-1));
    return this.tracing === undefined
      ? this._recordingTracer
      : super._chatTracer();
  }

  /** Route the turns' GenAI spans through an OTLP memory exporter. */
  enableOtlpTracingForTest(): void {
    const exporter = memoryExporter();
    this._otlpExporter = exporter;
    this.tracing = otlpTracing({ exporter, runtime: null });
  }

  /** The same, with a tracing configuration object rather than an instance. */
  enableOtlpTracingConfigForTest(agentName?: string): void {
    const exporter = memoryExporter();
    this._otlpExporter = exporter;
    this.tracing = { exporter, runtime: null, agentName };
  }

  /** The spans the OTLP memory exporter received. */
  otlpSpansForTest(): ExportedSpan[] {
    return this._otlpExporter?.spans() ?? [];
  }

  /** The chat's grouping spans, in the order they were opened. */
  groupingSpansForTest(): {
    name: string;
    under: string | undefined;
    attributes: Record<string, string | number | boolean>;
  }[] {
    return this._spansOpened.filter(
      (span) => span.attributes["cloudflare.agents.component"] === "ai_chat"
    );
  }

  /** The turns' `invoke_agent` spans. */
  operationSpansForTest(): {
    name: string;
    under: string | undefined;
    ended: boolean;
    failed: boolean;
    attributes: Record<string, string | number | boolean>;
  }[] {
    return this._recordingTracer.spans.map((span, i) => ({
      name: span.name,
      under: this._operationsUnder[i],
      ended: span.ended,
      failed: span.status?.code === "error",
      attributes: { ...span.attributes } as Record<
        string,
        string | number | boolean
      >
    }));
  }

  /** How many socket messages of `type` the agent has handled. */
  handledMessageCountForTest(type: string): number {
    return this._handledMessageTypes.filter((handled) => handled === type)
      .length;
  }

  /** When the agent received the socket message with this id. */
  receivedAtForTest(id: string): number | null {
    return messageReceivedAtForTest(this, id);
  }

  /** How many sockets this agent holds open. */
  connectionCountForTest(): number {
    return [...this.getConnections()].length;
  }

  /** Reset this agent's isolate, as an eviction or a deploy does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /** The next admission record write fails, as SQLite's row limit would. */
  failNextAdmissionForTest(): void {
    // A client request's record is its run on the chat lane.
    const tasks = this.tasks as unknown as {
      run: (...args: unknown[]) => Promise<unknown>;
    };
    const run = tasks.run;
    tasks.run = (...args: unknown[]) => {
      if (args[0] !== CHAT_TURN_DEFINITION) {
        return run.apply(this.tasks, args);
      }
      tasks.run = run;
      return Promise.reject(new Error("SQLITE_TOOBIG: string or blob too big"));
    };
  }

  /** Make every admission record `ms` older, as a long wait would. */
  ageAdmissionsForTest(ms: number): void {
    this.sql`
      UPDATE cf_agents_task_runs SET created_at = created_at - ${ms}
      WHERE lane = 'chat'
    `;
  }

  /** The client requests waiting on the chat lane, in order. */
  getAdmissionsForTest(): Array<{ requestId: string; stopped: boolean }> {
    try {
      // A request that waits is its chat-turn run on the lane that has not
      // started (the running turn is not a record).
      return this.sql<{ request_id: string; stopped: number | null }>`
        SELECT run_id AS request_id,
               json_extract(metadata, '$.chat.stopped') AS stopped
        FROM cf_agents_task_runs
        WHERE lane = 'chat' AND status = 'pending'
          AND definition = ${CHAT_TURN_DEFINITION}
        ORDER BY seq
      `.map((row) => ({
        requestId: row.request_id,
        stopped: row.stopped === 1
      }));
    } catch {
      return [];
    }
  }

  /** The messages waiting requests hold, not stored yet. */
  getQueuedMessageIdsForTest(): string[] {
    return [...this._queuedMessageIds()];
  }

  private _connectionInStream: Record<string, string[]> = {};
  /**
   * For each request, the connection `getCurrentAgent()` named each time a
   * chunk of its reply was made ("none" when it named none; marked when
   * its socket was not open).
   */
  connectionInStreamForTest(): Record<string, string[]> {
    return this._connectionInStream;
  }

  private _connectionAtStore: string[] = [];
  /**
   * The connection `getCurrentAgent()` named each time a message of a turn
   * was about to be stored ("none" when it named none): the turn's own
   * context, outside the app's `onChatMessage` call.
   */
  connectionAtStoreForTest(): string[] {
    return this._connectionAtStore;
  }

  protected override sanitizeMessageForPersistence(
    message: ChatMessage
  ): ChatMessage {
    this._connectionAtStore.push(getCurrentAgent().connection?.id ?? "none");
    return super.sanitizeMessageForPersistence(message);
  }

  private _frameOfRequest: Record<string, string> = {};
  /**
   * For each request `onChatMessage` was called for, the id of the socket
   * message in whose handling it ran.
   */
  frameOfRequestForTest(): Record<string, string> {
    return this._frameOfRequest;
  }

  private _rv2Runs = 0;
  /** How many times the approved server tool started (`rv2Server`). */
  rv2Runs(): number {
    return this._rv2Runs;
  }
  private _failNextAfterText = false;
  /** The next `realApprovalTool` reply streams text, then fails. */
  failNextAfterTextForTest(): void {
    this._failNextAfterText = true;
  }
  private _realModelCalls: number | undefined;
  private _realToolRuns: number | undefined;
  /** How many times the approved tool's `execute` ran (`serverRuns`). */
  realToolRunsForTest(): number {
    return this._realToolRuns ?? 0;
  }
  /** How many times the stand-in model was asked (`realApprovalTool`). */
  realModelCallsForTest(): number {
    return this._realModelCalls ?? 0;
  }

  private _lastContentSeen = "";
  /** The messages the last `onChatMessage` call saw, as JSON. */
  getLastContentSeenForTest(): string {
    return this._lastContentSeen;
  }

  /** The transcript each `onChatMessage` call in this isolate saw. */
  getTranscriptsSeenForTest(): string[][] {
    return this._transcriptsSeen;
  }

  /** The body later turns run with. */
  getStoredBodyForTest(): Record<string, unknown> | undefined {
    return this._lastBody;
  }

  private _startedRequestIds: string[] = [];
  /** The transcript each `onChatMessage` call saw, by message id. */
  private _transcriptsSeen: string[][] = [];
  private _requestStartTimes = new Map<string, number>();
  private _chatResponseResults: ChatResponseResult[] = [];

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ) {
    this._transcriptsSeen.push(this.messages.map((message) => message.id));
    this._lastContentSeen = JSON.stringify(this.messages);
    // The app as most apps are written: the real AI SDK's `streamText` over
    // the chat's messages, with a tool the TAB runs (no `execute`) that
    // needs the user's approval. The model is a stand-in: it calls the
    // tool until the prompt holds the tool's result, then answers.
    const approvalBody = options?.body as
      | { realApprovalTool?: boolean; serverRuns?: boolean; mixed?: boolean }
      | undefined;
    // The app's reply holds the MODEL's text and then fails (armed by
    // `failNextAfterTextForTest`): not a reply in which nothing ran.
    if (approvalBody?.realApprovalTool && this._failNextAfterText) {
      this._failNextAfterText = false;
      return createUIMessageStreamResponse({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "start" });
            controller.enqueue({ type: "text-start", id: "t-fail" });
            controller.enqueue({
              type: "text-delta",
              id: "t-fail",
              delta: "Looking"
            });
            controller.enqueue({
              type: "error",
              errorText: "the provider failed mid-reply"
            });
            controller.close();
          }
        })
      });
    }
    if (approvalBody?.realApprovalTool) {
      // `serverRuns`: the tool has an `execute` (the SERVER runs it once
      // approved), and the model fails when asked with its result.
      const serverRuns = approvalBody.serverRuns === true;
      // `mixed`: the model calls TWO tools in one reply, both needing
      // approval: the tab's (no `execute`) and one the server runs.
      const mixed = approvalBody.mixed === true;
      this._realModelCalls = this._realModelCalls ?? 0;
      const called = () => {
        this._realModelCalls = (this._realModelCalls ?? 0) + 1;
      };
      const result = streamText({
        model: approvalTestModel(called, serverRuns, mixed) as never,
        messages: await convertToModelMessages(this.messages),
        tools: {
          ...(mixed && {
            lookupAccount: tool({
              description: "The user's account, looked up on the server",
              inputSchema: jsonSchema({ type: "object", properties: {} }),
              needsApproval: true,
              execute: async () => {
                this._realToolRuns = (this._realToolRuns ?? 0) + 1;
                return { plan: "pro" };
              }
            })
          }),
          getUserLocation: serverRuns
            ? tool({
                description: "Where the user is, looked up on the server",
                inputSchema: jsonSchema({ type: "object", properties: {} }),
                needsApproval: true,
                execute: async () => {
                  this._realToolRuns = (this._realToolRuns ?? 0) + 1;
                  return { city: "Lisbon" };
                }
              })
            : tool({
                description: "Where the user is, from the browser",
                inputSchema: jsonSchema({ type: "object", properties: {} }),
                needsApproval: true
              })
        }
      });
      return result.toUIMessageStreamResponse();
    }
    // An approved tool the SERVER runs, whose reply fails while the tool's
    // first run is still going: the stream holds no result for it.
    if ((options?.body as { rv2Server?: boolean } | undefined)?.rv2Server) {
      this._realModelCalls = this._realModelCalls ?? 0;
      const called = () => {
        this._realModelCalls = (this._realModelCalls ?? 0) + 1;
      };
      let fail: (e: Error) => void = () => {};
      const failed = new Promise<never>((_, reject) => {
        fail = reject;
      });
      failed.catch(() => {});
      const result = streamText({
        model: approvalTestModel(called) as never,
        messages: await convertToModelMessages(this.messages),
        tools: {
          getUserLocation: tool({
            description: "server tool",
            inputSchema: jsonSchema({ type: "object", properties: {} }),
            needsApproval: true,
            execute: async () => {
              this._rv2Runs++;
              if (this._rv2Runs === 1) {
                fail(new Error("boom while the tool runs"));
                // The reply has failed: this run never ends.
                await new Promise(() => {});
              }
              return { city: "Lisbon" };
            }
          })
        }
      });
      const reader = result.toUIMessageStream().getReader();
      const stream = new ReadableStream({
        async pull(controller) {
          const next = await Promise.race([reader.read(), failed]);
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        }
      });
      return createUIMessageStreamResponse({ stream });
    }
    const streamGate = this._takeStreamGate(options?.requestId);
    // The app makes a model call through the wrapped AI SDK, as an app
    // that uses `wrapAISDK` does.
    if ((options?.body as { wrappedCall?: boolean } | undefined)?.wrappedCall) {
      const sdk =
        this.tracing === undefined
          ? wrappedTestSDK
          : wrappedTestSDKWith(this.tracing);
      await sdk.generateText({
        model: wrappedTestModel,
        prompt: "Say hello"
      });
    }
    if (options?.requestId) {
      this._startedRequestIds.push(options.requestId);
      this._requestStartTimes.set(options.requestId, Date.now());
      this._requestBodies.set(options.requestId, options.body);
      this._frameOfRequest[options.requestId] =
        frameBeingHandled.getStore() ?? "none";
    }

    const body = options?.body as
      | {
          format?: string;
          useAbortSignal?: boolean;
          responseDelayMs?: number;
          chunkCount?: number;
          chunkDelayMs?: number;
          streamError?: string;
          /** Emit this many text-delta chunks before the in-band error (#1575). */
          errorAfterChunks?: number;
          throwError?: boolean;
        }
      | undefined;
    const format = body?.format ?? "plaintext";
    const useAbortSignal = body?.useAbortSignal ?? false;
    const responseDelayMs = body?.responseDelayMs ?? 0;
    const chunkCount = body?.chunkCount ?? 20;
    const chunkDelayMs = body?.chunkDelayMs ?? 50;
    const streamError = body?.streamError;
    const errorAfterChunks = body?.errorAfterChunks ?? 0;
    const throwError = body?.throwError ?? false;
    const abortSignal = useAbortSignal ? options?.abortSignal : undefined;

    // The reply calls a tool, and its stream stays open: only a stop,
    // a stall or an eviction ends it. The answer's continuation falls
    // through to the plain reply.
    // With `"approval"` the call is a server tool's, waiting on approval.
    const hangOn = (
      options?.body as { toolThenHang?: "call" | "approval" } | undefined
    )?.toolThenHang;
    if (hangOn && !options?.continuation) {
      const sse = (chunk: unknown) =>
        new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(sse({ type: "start" }));
            controller.enqueue(
              sse({
                type: "tool-input-available",
                toolCallId: "call-hang",
                toolName: hangOn === "call" ? "chooseOption" : "deleteFile",
                input: {}
              })
            );
            if (hangOn === "approval") {
              controller.enqueue(
                sse({
                  type: "tool-approval-request",
                  toolCallId: "call-hang",
                  approvalId: "approval-hang"
                })
              );
            }
          }
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );
    }

    const failOnAbort = (options?.body as { failOnAbort?: string } | undefined)
      ?.failOnAbort;
    if (failOnAbort) {
      // Behaves like app code that passes the turn's signal on: when the
      // signal aborts, the pending work fails with the signal's reason.
      const signal = options?.abortSignal;
      const aborted = new Promise<never>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true
        });
      });
      this._stopWithReasonStarted?.();
      if (failOnAbort === "before-response") return aborted;
      const sse = (chunk: unknown) =>
        new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(sse({ type: "text-start", id: "t" }));
            controller.enqueue(
              sse({ type: "text-delta", id: "t", delta: "Hi" })
            );
            try {
              await aborted;
            } catch (reason) {
              if (failOnAbort === "stream") return controller.error(reason);
              // What `streamText().toUIMessageStreamResponse()` sends for
              // a failure that is not an `AbortError`.
              controller.enqueue(
                sse({ type: "error", errorText: String(reason) })
              );
              controller.close();
            }
          }
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );
    }

    if (responseDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, responseDelayMs));
    }
    const responseGate = this._responseGate;
    if (responseGate && !responseGate.reached) await responseGate.pass();

    const connectionInStream = this._connectionInStream;
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async pull(controller) {
        if (format === "sse" && streamError) {
          // Optionally stream real content first so the in-band error
          // arrives mid-message — the #1575 partial-content scenario.
          if (errorAfterChunks > 0) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: "text-start", id: "t-err" })}\n\n`
              )
            );
            for (let i = 0; i < errorAfterChunks; i++) {
              await new Promise((r) => setTimeout(r, chunkDelayMs));
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: "text-delta",
                    id: "t-err",
                    delta: `partial-${i} `
                  })}\n\n`
                )
              );
            }
          }
          const chunk = JSON.stringify({
            type: "error",
            errorText: streamError
          });
          controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
          controller.close();
          return;
        }
        for (let i = 0; i < chunkCount; i++) {
          if (abortSignal?.aborted) {
            controller.close();
            return;
          }
          await new Promise((r) => setTimeout(r, chunkDelayMs));
          if (abortSignal?.aborted) {
            controller.close();
            return;
          }
          if (throwError && i === Math.floor(chunkCount / 2)) {
            throw new Error("Simulated stream error");
          }
          if (format === "sse") {
            const chunk = JSON.stringify({
              type: "text-delta",
              delta: `chunk-${i} `
            });
            controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
          } else {
            controller.enqueue(encoder.encode(`chunk-${i} `));
          }
          // Who the agent says it is running for while the reply is made
          // (where a tool of the app's would run).
          if (options?.requestId) {
            const current = getCurrentAgent().connection;
            (connectionInStream[options.requestId] ??= []).push(
              current === undefined
                ? "none"
                : current.readyState === WebSocket.OPEN
                  ? current.id
                  : `${current.id} (closed)`
            );
          }
          if (i === 0 && streamGate) await streamGate.pass();
        }
        if (format === "sse") {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
        controller.close();
      }
    });

    const contentType = format === "sse" ? "text/event-stream" : "text/plain";
    return new Response(stream, {
      headers: { "Content-Type": contentType }
    });
  }

  /**
   * Streams held after their first chunk until released: by request id,
   * or "next" for whichever stream starts next (a continuation's id is not
   * known ahead).
   */
  private _streamGates = new Map<string, TestGate>();

  private _takeStreamGate(requestId: string | undefined): TestGate | undefined {
    const byId = requestId ? this._streamGates.get(requestId) : undefined;
    if (byId) return byId;
    const next = this._streamGates.get("next");
    if (!next || next.reached) return undefined;
    // Keep it under the request's id too, for release and checks by id.
    if (requestId) this._streamGates.set(requestId, next);
    return next;
  }

  getContinuationStateForTest(): ContinuationStateForTest {
    return continuationStateForTest(this);
  }

  /** How many turns the queue holds, the running one included. */
  queuedTurnCountForTest(): number {
    return queuedTurnCountForTest(this);
  }

  /** Holds the next response (before any chunk) until released. */
  private _responseGate: TestGate | null = null;

  holdNextResponseForTest(): void {
    this._responseGate = new TestGate();
  }

  isResponseHeldForTest(): boolean {
    return this._responseGate?.reached ?? false;
  }

  releaseResponseForTest(): void {
    this._responseGate?.release();
    this._responseGate = null;
  }

  holdStreamForTest(requestId = "next"): void {
    this._streamGates.set(requestId, new TestGate());
  }

  isStreamHeldForTest(requestId = "next"): boolean {
    return this._streamGates.get(requestId)?.reached ?? false;
  }

  releaseStreamForTest(requestId = "next"): void {
    const gate = this._streamGates.get(requestId);
    gate?.release();
    for (const [key, value] of this._streamGates) {
      if (value === gate) this._streamGates.delete(key);
    }
  }

  private _stopWithReasonStarted: (() => void) | undefined;
  private _onErrorCallsForTest: string[] = [];

  override onError(connection: Connection, error: unknown): void;
  override onError(error: unknown): void;
  override onError(connectionOrError: Connection | unknown, error?: unknown) {
    const thrown = error === undefined ? connectionOrError : error;
    this._onErrorCallsForTest.push(
      thrown instanceof Error ? thrown.message : String(thrown)
    );
  }

  getOnErrorCallsForTest(): string[] {
    return [...this._onErrorCallsForTest];
  }

  /**
   * A turn is stopped through its own signal while `onChatMessage` or its
   * stream waits on that signal and fails with the signal's reason.
   * Returns everything that could tell an app the turn failed.
   */
  async stopWithReasonForTest(options: {
    entry: "saveMessages" | "continueLastTurn" | "abortRequest";
    phase: "before-response" | "stream" | "error-chunk";
    reason: "none" | "string" | "error";
  }): Promise<{
    status: string;
    responses: string[];
    onErrorCalls: string[];
    errorFrames: number;
  }> {
    if (options.entry === "continueLastTurn") {
      await this.saveMessages([
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "first turn" }]
        }
      ]);
    }
    this._chatResponseResults = [];
    this._onErrorCallsForTest = [];
    await this.setTestBody({ failOnAbort: options.phase });
    const started = new Promise<void>((resolve) => {
      this._stopWithReasonStarted = resolve;
    });
    let errorFrames = 0;
    const self = this as unknown as {
      _frames: { broadcast(...args: unknown[]): void };
      abortRequest(requestId: string, reason?: unknown): void;
      continueLastTurn(
        body?: Record<string, unknown>,
        options?: { signal?: AbortSignal }
      ): Promise<SaveMessagesResult>;
    };
    const broadcast = self._frames.broadcast;
    self._frames.broadcast = (...args) => {
      if ((args[0] as { error?: boolean }).error === true) errorFrames++;
      return broadcast.apply(self._frames, args);
    };
    const caller = new AbortController();
    const reason =
      options.reason === "string"
        ? "caller-stop"
        : options.reason === "error"
          ? new Error("caller-stop")
          : undefined;
    try {
      const turn =
        options.entry === "continueLastTurn"
          ? self.continueLastTurn(undefined, { signal: caller.signal })
          : this.saveMessages(
              [
                ...this.messages,
                {
                  id: crypto.randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "stop me" }]
                }
              ],
              options.entry === "saveMessages"
                ? { signal: caller.signal }
                : undefined
            );
      await started;
      if (options.entry === "abortRequest") {
        const requestId = this._startedRequestIds.at(-1);
        if (!requestId) throw new Error("no request id to abort");
        self.abortRequest(requestId, reason);
      } else {
        caller.abort(reason);
      }
      const status = await turn.then(
        (value) => value.status,
        (error) => `threw: ${error instanceof Error ? error.message : error}`
      );
      await this.waitUntilStable({ pendingInteraction: () => false });
      return {
        status,
        responses: this._chatResponseResults.map((r) => r.status),
        onErrorCalls: [...this._onErrorCallsForTest],
        errorFrames
      };
    } finally {
      self._frames.broadcast = broadcast;
      this._stopWithReasonStarted = undefined;
      await this.setTestBody({});
    }
  }

  getAbortControllerCount(): number {
    return this._openChatTurns().filter((run) => run.status === "running")
      .length;
  }

  getStartedRequestIds(): string[] {
    return [...this._startedRequestIds];
  }

  /** Whether every tool call in `toolCallIds` has its output applied. */
  toolOutputsAppliedForTest(toolCallIds: string[]): boolean {
    const applied = new Set<string>();
    for (const message of this.messages) {
      for (const part of message.parts) {
        if (
          "toolCallId" in part &&
          "state" in part &&
          part.state === "output-available"
        ) {
          applied.add(part.toolCallId as string);
        }
      }
    }
    return toolCallIds.every((id) => applied.has(id));
  }

  private _requestBodies = new Map<
    string,
    Record<string, unknown> | undefined
  >();

  /** The body `onChatMessage` got for a request. */
  getRequestBodyForTest(requestId: string): Record<string, unknown> | null {
    return this._requestBodies.get(requestId) ?? null;
  }

  abortAllRequestsForTest(): void {
    this.abortAllRequests();
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }

  getRequestStartTime(requestId: string): number | null {
    return this._requestStartTimes.get(requestId) ?? null;
  }

  isChatTurnActiveForTest(): boolean {
    return this._openChatTurns().some((run) => run.status === "running");
  }

  async waitForIdleForTest(): Promise<boolean> {
    await this.waitUntilStable({ pendingInteraction: () => false });
    return true;
  }

  /**
   * Wait for idle and report, from inside the agent at the moment it
   * settled, the turns started so far and whether one is still active.
   */
  async waitForIdleStartsForTest(): Promise<{
    started: string[];
    active: boolean;
  }> {
    await this.waitUntilStable({ pendingInteraction: () => false });
    return {
      started: [...this._startedRequestIds],
      active: this.isChatTurnActiveForTest()
    };
  }

  waitUntilStableForTest(options?: { timeout?: number }): Promise<boolean> {
    return this.waitUntilStable(options);
  }

  /**
   * Number of submits that arrived while a turn was queued or running,
   * under `latest`, `merge` or debounce. Regenerations, and submits under
   * `queue` or `drop`, are not counted.
   *
   * A barrier in concurrency tests: wait until the agent took every
   * overlapping submit before asserting on which turns ran.
   */
  getOverlappingSubmitCountForTest(): number {
    // Every chat request after the first arrives while a turn waits or runs
    // in these tests: the barrier waits until the agent took them all.
    const requests = this._requestsTaken.filter(
      (type) => type === MessageType.CF_AGENT_USE_CHAT_REQUEST
    ).length;
    return Math.max(0, requests - 1);
  }

  private readonly _requestsTaken = recordHandledMessages(this);

  resetTurnStateForTest(): void {
    this.resetTurnState();
  }

  getLastBodyForTest(): Record<string, unknown> | undefined {
    return this._lastBody;
  }

  async saveSyntheticUserMessage(text: string): Promise<void> {
    const message: ChatMessage = {
      id: `saved-${crypto.randomUUID()}`,
      role: "user",
      parts: [{ type: "text", text }]
    };

    await this.saveMessages([...this.messages, message]);
  }

  async setTestBody(body: Record<string, unknown>): Promise<void> {
    // The chat module's request context: what a server turn runs with.
    await this.sessions
      .session()
      .internal_setConfig(CHAT_REQUEST_CONTEXT_KEY, JSON.stringify({ body }));
  }

  async enqueueSyntheticUserMessage(
    text: string,
    options?: {
      body?: Record<string, unknown>;
    }
  ): Promise<SaveMessagesResult> {
    if (options?.body) {
      await this.setTestBody(options.body);
    }
    return this.saveMessages((messages) => [
      ...messages,
      {
        id: `enqueued-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text }]
      }
    ]);
  }

  async enqueueSyntheticUserMessagesInOrder(
    messages: Array<{
      text: string;
      body?: Record<string, unknown>;
    }>
  ): Promise<SaveMessagesResult[]> {
    return Promise.all(
      messages.map((message) =>
        this.enqueueSyntheticUserMessage(message.text, {
          body: message.body
        })
      )
    );
  }

  // ── External AbortSignal seams (issue #1406) ─────────────────────
  //
  // AbortSignal can't cross the DurableObject RPC boundary, so each
  // scenario is constructed inside the DO and surfaces just the
  // resulting `SaveMessagesResult` to the test runner.

  async testSaveMessagesWithSignal(
    text: string,
    options: {
      preAbort?: boolean;
      abortAfterMs?: number;
      abortAfterCompletion?: boolean;
      body?: Record<string, unknown>;
    }
  ): Promise<SaveMessagesResult> {
    if (options.body) await this.setTestBody(options.body);
    const controller = new AbortController();
    if (options.preAbort) {
      controller.abort(new Error("pre-aborted"));
    } else if (
      typeof options.abortAfterMs === "number" &&
      !options.abortAfterCompletion
    ) {
      const ms = options.abortAfterMs;
      setTimeout(() => controller.abort(new Error("mid-stream abort")), ms);
    }

    const result = await this.saveMessages(
      [
        ...this.messages,
        {
          id: `signal-${crypto.randomUUID()}`,
          role: "user",
          parts: [{ type: "text", text }]
        }
      ],
      { signal: controller.signal }
    );

    if (options.abortAfterCompletion) {
      controller.abort(new Error("post-completion abort"));
    }
    return result;
  }

  async testSaveMessagesCancelledByAbortAllRequests(
    text: string,
    cancelAfterMs: number,
    body?: Record<string, unknown>
  ): Promise<SaveMessagesResult> {
    if (body) await this.setTestBody(body);
    setTimeout(() => {
      (this as unknown as { abortAllRequests(): void }).abortAllRequests();
    }, cancelAfterMs);

    return this.saveMessages([
      ...this.messages,
      {
        id: `public-abort-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text }]
      }
    ]);
  }

  /**
   * Queue a second `saveMessages` turn behind a running one, then call
   * `abortAllRequests()` while the second still waits in the queue.
   */
  async testQueuedSaveMessagesStoppedByAbortAllRequests(
    cancelAfterMs: number,
    body: Record<string, unknown>
  ): Promise<{ running: SaveMessagesResult; queued: SaveMessagesResult }> {
    await this.setTestBody(body);
    const turn = (text: string) =>
      this.saveMessages((messages) => [
        ...messages,
        {
          id: `queued-abort-${crypto.randomUUID()}`,
          role: "user",
          parts: [{ type: "text", text }]
        }
      ]);
    setTimeout(() => {
      (this as unknown as { abortAllRequests(): void }).abortAllRequests();
    }, cancelAfterMs);
    const [running, queued] = await Promise.all([
      turn("Running"),
      turn("Queued")
    ]);
    return { running, queued };
  }

  async getPersistedUserTexts(): Promise<string[]> {
    return (await this.getPersistedMessages())
      .filter((message) => message.role === "user")
      .flatMap((message) =>
        message.parts.flatMap((part) =>
          part.type === "text" ? [part.text] : []
        )
      );
  }

  protected async onChatResponse(result: ChatResponseResult) {
    this._chatResponseResults.push(result);
  }

  getChatResponseResults(): ChatResponseResult[] {
    return [...this._chatResponseResults];
  }

  async persistToolCallMessage(
    messageId: string,
    toolCallId: string,
    toolName: string
  ): Promise<void> {
    await this.persistMessages([
      ...this.messages,
      {
        id: messageId,
        role: "assistant",
        parts: [
          {
            type: `tool-${toolName}`,
            toolCallId,
            state: "input-available",
            input: { test: true }
          }
        ]
      } as ChatMessage
    ]);
  }

  getMessageCount(): Promise<number> {
    return persistedMessageCount(this);
  }
}

/**
 * Test agent that records onChatResponse calls for verification.
 * Uses slow streaming so tests can cancel/abort mid-stream.
 */
export class ResponseAgent extends AIChatAgent<Env> {
  private _responseResults: ChatResponseResult[] = [];

  /**
   * Replaces this object's storage with what an ai-chat@0.12.3 root left
   * (a dump the release wrote).
   * Returns what the storage is made of then, so a test can see the
   * release's storage is there before the restart.
   */
  async seedReleasedStorageForTest(): Promise<StorageShape> {
    await seedReleaseStorage(this.ctx, releasedChatStorage as ReleaseDump);
    // Written before the isolate ends, as a deploy finds it.
    await this.ctx.storage.sync();
    return storageShape(this.ctx);
  }

  /** Ends the isolate as a deploy does: the next call starts this version. */
  async endIsolateForTest(): Promise<void> {
    // The release's alarm, set in the call that ends the isolate: it
    // fires in the version that starts next, not in this one.
    await armReleaseAlarm(this.ctx, releasedChatStorage as ReleaseDump);
    this.ctx.abort("test: the upgrade");
  }

  /** Whether work is waiting to run: an alarm whose time has come. */
  async workIsWaitingForTest(): Promise<boolean> {
    return alarmIsDue(this.ctx);
  }

  /**
   * In a sub-agent: the storage an ai-chat@0.12.3 AIChatAgent that was a
   * sub-agent left. The three keys that say whose sub-agent this is stay
   * its own.
   */
  async seedReleasedSubAgentStorageForTest(): Promise<void> {
    await seedReleaseStorage(
      this.ctx,
      releasedChatSubAgentStorage as ReleaseDump,
      {
        keepKey: (key) =>
          key === "cf_agents_facet_name" ||
          key === "cf_agents_is_facet" ||
          key === "cf_agents_parent_path"
      }
    );
    await this.ctx.storage.sync();
  }

  /** In a sub-agent: ends its isolate, as a deploy does. */
  async endSubAgentIsolateForTest(): Promise<void> {
    this.ctx.abort("test: the upgrade");
  }

  /**
   * One step of the sub-agent shape test on this agent's sub-agent `name`;
   * the answer as JSON. `busy` asks this root too: a sub-agent's wakes are
   * its root's.
   */
  async subAgentShapeStepForTest(
    name: string,
    step: "seed" | "end" | "turn" | "busy" | "shape"
  ): Promise<string> {
    if (step === "busy") {
      const dueWakes =
        this.ctx.storage.sql
          .exec<{ n: number }>(
            `SELECT COUNT(*) AS n FROM cf_agents_jobs
             WHERE (capability LIKE 'cf:facet-wake%'
               OR (capability = 'tasks' AND payload LIKE '%owner_path_key%'))
               AND time <= ?`,
            Date.now()
          )
          .toArray()[0]?.n ?? 0;
      if ((await alarmIsDue(this.ctx)) || dueWakes > 0) return "true";
    }
    const child = await this.subAgent(ResponseAgent, name);
    if (step === "seed") {
      await child.seedReleasedSubAgentStorageForTest();
      return "null";
    }
    if (step === "end") {
      await child.endSubAgentIsolateForTest();
      return "null";
    }
    if (step === "turn") {
      return JSON.stringify(await child.settleOneTurnForTest());
    }
    if (step === "busy") {
      return JSON.stringify(await child.workIsWaitingForTest());
    }
    return JSON.stringify(await child.storageShapeForTest());
  }

  /**
   * One turn, run to its end: what the upgraded object in the shape test
   * did when it finished the reply the release left. Says how it ended.
   */
  async settleOneTurnForTest(): Promise<string> {
    const result = await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "a question" }]
      }
    ]);
    return result.status;
  }

  /** What this object's storage is made of. */
  async storageShapeForTest(): Promise<StorageShape> {
    return storageShape(this.ctx);
  }

  /**
   * As `seedReleasedStorageForTest`, with a compaction over the first
   * exchange and a message stored in continuation chunks added in the
   * release's own table shapes (the recorded object had neither).
   */
  async seedReleasedRowsForTest(): Promise<{
    compacted: string[];
    chunked: { id: string; content: string };
  }> {
    const { dump, compacted, chunked } = withSessionsExtras(
      releasedChatStorage as ReleaseDump
    );
    await seedReleaseStorage(this.ctx, dump);
    await this.ctx.storage.sync();
    return { compacted, chunked };
  }

  /** Every row of this object's Sessions and Streams tables. */
  async heldRowsForTest(): Promise<string> {
    // As JSON: a row's values are not all of a type a stub returns.
    return JSON.stringify(heldRows(this.ctx));
  }

  /** The messages a turn would read: each whole, in order. */
  async messagesForTest(): Promise<string> {
    return JSON.stringify(this.messages);
  }

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ) {
    const body = options?.body as
      | {
          format?: string;
          chunkCount?: number;
          chunkDelayMs?: number;
          throwError?: boolean;
          streamError?: string;
          streamErrorAfterText?: boolean;
          useAbortSignal?: boolean;
          noResponse?: boolean;
        }
      | undefined;

    if (body?.noResponse) return undefined;

    const format = body?.format ?? "plaintext";
    const chunkCount = body?.chunkCount ?? 3;
    const chunkDelayMs = body?.chunkDelayMs ?? 10;
    const throwError = body?.throwError ?? false;
    const streamError = body?.streamError;
    const streamErrorAfterText = body?.streamErrorAfterText ?? false;
    const useAbortSignal = body?.useAbortSignal ?? false;
    const abortSignal = useAbortSignal ? options?.abortSignal : undefined;

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async pull(controller) {
        if (format === "sse" && streamError && !streamErrorAfterText) {
          const chunk = JSON.stringify({
            type: "error",
            errorText: streamError
          });
          controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
          controller.close();
          return;
        }
        for (let i = 0; i < chunkCount; i++) {
          if (abortSignal?.aborted) {
            controller.close();
            return;
          }
          if (chunkDelayMs > 0) {
            await new Promise((r) => setTimeout(r, chunkDelayMs));
          }
          if (abortSignal?.aborted) {
            controller.close();
            return;
          }

          if (throwError && i === Math.floor(chunkCount / 2)) {
            throw new Error("Simulated stream error");
          }

          if (format === "sse") {
            const chunk = JSON.stringify({
              type: "text-delta",
              delta: `chunk-${i} `
            });
            controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
          } else {
            controller.enqueue(encoder.encode(`chunk-${i} `));
          }
        }
        if (format === "sse" && streamError) {
          const chunk = JSON.stringify({
            type: "error",
            errorText: streamError
          });
          controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
        } else if (format === "sse") {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
        controller.close();
      }
    });

    const contentType = format === "sse" ? "text/event-stream" : "text/plain";
    return new Response(stream, {
      headers: { "Content-Type": contentType }
    });
  }

  protected async onChatResponse(result: ChatResponseResult) {
    this._responseResults.push(result);
  }

  /** No onChatResponse result is waiting or being delivered. */
  isChatResponseDrainIdleForTest(): boolean {
    return chatResponseDrainIdleForTest(this);
  }

  getChatResponseResults(): ChatResponseResult[] {
    return [...this._responseResults];
  }

  async saveSyntheticUserMessage(text: string): Promise<void> {
    const message: ChatMessage = {
      id: `saved-${crypto.randomUUID()}`,
      role: "user",
      parts: [{ type: "text", text }]
    };
    await this.saveMessages([...this.messages, message]);
  }

  async waitForIdleForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }
}

/**
 * Test agent that records onChatResponse and supports tool continuation.
 * Used to verify onChatResponse fires with continuation=true after auto-continue.
 */
export class ResponseContinuationAgent extends AIChatAgent<Env> {
  isChatResponseDrainIdleForTest(): boolean {
    return chatResponseDrainIdleForTest(this);
  }

  async waitForIdleForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }

  private _responseResults: ChatResponseResult[] = [];
  private _failContinuation: false | "throw" | "locked-body" = false;

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ) {
    if (options?.continuation && this._failContinuation === "throw") {
      throw new Error("continuation failed before streaming");
    }
    if (options?.continuation && this._failContinuation === "locked-body") {
      const response = new Response("unreadable", {
        headers: { "Content-Type": "text/plain" }
      });
      response.body?.getReader();
      return response;
    }
    return new Response("Continuation response", {
      headers: { "Content-Type": "text/plain" }
    });
  }

  protected async onChatResponse(result: ChatResponseResult) {
    this._responseResults.push(result);
  }

  getChatResponseResults(): ChatResponseResult[] {
    return [...this._responseResults];
  }

  setFailContinuation(value: false | "throw" | "locked-body"): void {
    this._failContinuation = value;
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }
}

/**
 * Test agent whose onChatResponse throws — verifies the framework handles it
 * gracefully without breaking the stream or masking the original error.
 */
export class ResponseThrowingAgent extends AIChatAgent<Env> {
  private _streamCompleted = false;

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ) {
    const throwError = (options?.body as { throwError?: boolean } | undefined)
      ?.throwError;

    if (throwError) {
      const stream = new ReadableStream({
        pull() {
          throw new Error("Stream-level error");
        }
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/plain" }
      });
    }

    return new Response("Success response", {
      headers: { "Content-Type": "text/plain" }
    });
  }

  protected async onChatResponse(_result: ChatResponseResult) {
    this._streamCompleted = true;
    throw new Error("onChatResponse hook crashed");
  }

  getStreamCompleted(): boolean {
    return this._streamCompleted;
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }
}

/**
 * Test agent that calls saveMessages from inside onChatResponse.
 * Uses a queue of messages to process sequentially — each onChatResponse
 * picks the next item and calls saveMessages, relying on the framework's
 * drain loop to fire onChatResponse again for the inner turn's result.
 */
export class ResponseSaveMessagesAgent extends AIChatAgent<Env> {
  isChatResponseDrainIdleForTest(): boolean {
    return chatResponseDrainIdleForTest(this);
  }

  private _responseResults: ChatResponseResult[] = [];
  private _messageQueue: string[] = [];

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    _options?: OnChatMessageOptions
  ) {
    return new Response("Agent reply", {
      headers: { "Content-Type": "text/plain" }
    });
  }

  protected async onChatResponse(result: ChatResponseResult) {
    this._responseResults.push(result);

    if (this._messageQueue.length > 0) {
      const text = this._messageQueue.shift()!;
      const followUp: ChatMessage = {
        id: `followup-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text }]
      };
      await this.saveMessages([...this.messages, followUp]);
    }
  }

  enqueueMessages(messages: string[]): void {
    this._messageQueue.push(...messages);
  }

  getChatResponseResults(): ChatResponseResult[] {
    return [...this._responseResults];
  }

  async waitForIdleForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }
}

export class LatestMessageConcurrencyAgent extends SlowStreamAgent {
  messageConcurrency = "latest" as const;
}

export class MergeMessageConcurrencyAgent extends SlowStreamAgent {
  messageConcurrency = "merge" as const;
}

export class DropMessageConcurrencyAgent extends SlowStreamAgent {
  messageConcurrency = "drop" as const;
}

export class DebounceMessageConcurrencyAgent extends SlowStreamAgent {
  messageConcurrency = {
    strategy: "debounce",
    debounceMs: 80
  } as const;
}

export class InvalidDebounceMessageConcurrencyAgent extends SlowStreamAgent {
  messageConcurrency = {
    strategy: "debounce",
    debounceMs: Number.NaN
  } as const;
}

export class MissingDebounceMessageConcurrencyAgent extends SlowStreamAgent {
  messageConcurrency = {
    strategy: "debounce"
  } as const;
}

// Test agents for waitForMcpConnections config
/** Records each wait for MCP connections and what it was asked with. */
class WaitMcpRecordingAgent extends AIChatAgent<Env> {
  private readonly _mcpWaits: Array<{ timeout: number | null }> = [];
  private _waitsSeenByTurn: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const wait = this.mcp.waitForConnections.bind(this.mcp);
    this.mcp.waitForConnections = async (options) => {
      this._mcpWaits.push({ timeout: options?.timeout ?? null });
      return wait(options);
    };
  }

  async onChatMessage() {
    this._waitsSeenByTurn = this._mcpWaits.length;
    return new Response("ok", { headers: { "Content-Type": "text/plain" } });
  }

  /** The waits made, and how many had been made when the turn was asked. */
  getMcpWaitsForTest() {
    return { waits: this._mcpWaits, seenByTurn: this._waitsSeenByTurn };
  }
}

export class WaitMcpTrueAgent extends WaitMcpRecordingAgent {
  waitForMcpConnections = true as const;
}

export class WaitMcpTimeoutAgent extends WaitMcpRecordingAgent {
  waitForMcpConnections = { timeout: 1000 };
}

export class WaitMcpFalseAgent extends WaitMcpRecordingAgent {
  waitForMcpConnections = false as const;
}

/**
 * The warnings about `continueLastTurn`, from every class in this isolate:
 * one is logged before a class's first object is built, so the capture is
 * in place from the module's start.
 */
const continueLastTurnWarnings: string[] = [];
const warnAsBefore = console.warn;
console.warn = (...args: unknown[]) => {
  if (String(args[0]).includes("continueLastTurn")) {
    continueLastTurnWarnings.push(String(args[0]));
  }
  warnAsBefore(...args);
};

/** An app written for an earlier release: it overrides `continueLastTurn`. */
export class ContinueOverrideAgent extends AIChatAgent<Env> {
  async onChatMessage() {
    return new Response("ok", { headers: { "Content-Type": "text/plain" } });
  }

  protected override async continueLastTurn(
    body?: Record<string, unknown>
  ): Promise<SaveMessagesResult> {
    return super.continueLastTurn(body);
  }

  /** Every warning about `continueLastTurn` this isolate has logged. */
  getWarningsForTest(): string[] {
    return continueLastTurnWarnings;
  }
}

// Test agent that overrides onRequest and calls super.onRequest()
export class AgentWithSuperCall extends AIChatAgent<Env> {
  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/custom-route")) {
      return new Response("custom route");
    }
    return super.onRequest(request);
  }

  async onChatMessage() {
    return new Response("chat response");
  }
}

// Test agent that overrides onRequest WITHOUT calling super.onRequest()
export class AgentWithoutSuperCall extends AIChatAgent<Env> {
  async onRequest(_request: Request): Promise<Response> {
    return new Response("custom only");
  }

  async onChatMessage() {
    return new Response("chat response");
  }
}

// Test agent whose onRequest throws and whose onError only logs, as the docs
// show. Its onFetchError answers with the error it received.
export class LogOnlyOnErrorAgent extends AIChatAgent<Env> {
  async onRequest(): Promise<Response> {
    throw new Error("chat request failed");
  }

  override onError(connection: Connection, error: unknown): void;
  override onError(error: unknown): void;
  override onError(_connectionOrError: Connection | unknown, _error?: unknown) {
    // Log only: return instead of rethrowing.
  }

  override onFetchError(_request: Request, error: unknown): Response {
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 503 }
    );
  }

  async onChatMessage() {
    return new Response("chat response");
  }
}

// ── ChatRecoveryTestAgent (chat recovery) ─────────────────────────────

/**
 * The carry of a release's request context writes it through the session
 * and then empties its table: wait until the table holds no row.
 */
async function untilRequestContextCarried(
  storage: DurableObjectStorage
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    try {
      const rows = storage.sql
        .exec("SELECT 1 FROM cf_ai_chat_request_context LIMIT 1")
        .toArray();
      if (rows.length === 0) return;
    } catch {
      return; // No table.
    }
    // The rows stay; a mark says they were carried.
    if (storage.kv.get("cf_ai_chat:request_context_carried") !== undefined) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export class ChatRecoveryTestAgent extends AIChatAgent<Env> {
  /**
   * Seed the agent-tool child rows a released version kept (its exact
   * tables), one per settled outcome, for R3-identity's upgrade test.
   */
  async seedReleasedAgentToolChildRowsForTest(): Promise<void> {
    const now = Date.now();
    // The key that release writes at each of its starts.
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_ai_chat_agent_tool_runs (
        run_id TEXT PRIMARY KEY, request_id TEXT, status TEXT NOT NULL,
        input_json TEXT, output_json TEXT, summary TEXT, error_message TEXT,
        started_at INTEGER NOT NULL, completed_at INTEGER,
        progress_json TEXT, last_signal_at INTEGER, event_delivery TEXT
      )
    `;
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_ai_chat_agent_tool_milestones (
        run_id TEXT NOT NULL, sequence INTEGER NOT NULL, name TEXT NOT NULL,
        data_json TEXT, at INTEGER NOT NULL, PRIMARY KEY (run_id, sequence)
      )
    `;
    this.sql`
      INSERT INTO cf_ai_chat_agent_tool_runs (run_id, request_id, status, summary, output_json, started_at, completed_at)
      VALUES ('released-done', 'req-done', 'completed', 'done', '"the answer"', ${now}, ${now})
    `;
    this.sql`
      INSERT INTO cf_ai_chat_agent_tool_milestones (run_id, sequence, name, data_json, at)
      VALUES ('released-done', 0, 'found', NULL, ${now})
    `;
    this.sql`
      INSERT INTO cf_ai_chat_agent_tool_runs (run_id, request_id, status, error_message, started_at, completed_at)
      VALUES ('released-failed', 'req-failed', 'error', 'boom', ${now}, ${now})
    `;
    this.sql`
      INSERT INTO cf_ai_chat_agent_tool_runs (run_id, request_id, status, started_at, completed_at)
      VALUES ('released-stopped', 'req-stopped', 'aborted', ${now}, ${now})
    `;
  }

  /**
   * `count` more settled runs that release kept, each older than the one
   * after it and all older than the three above, with a milestone each.
   */
  seedOlderReleasedAgentToolRunsForTest(count: number): void {
    const now = Date.now();
    for (let i = 0; i < count; i++) {
      const at = now - (count - i) * 1000;
      this.ctx.storage.sql.exec(
        `INSERT INTO cf_ai_chat_agent_tool_runs (run_id, request_id, status, summary, started_at, completed_at)
         VALUES (?, ?, 'completed', 'old', ?, ?)`,
        `older-${i}`,
        `req-older-${i}`,
        at,
        at
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO cf_ai_chat_agent_tool_milestones (run_id, sequence, name, data_json, at)
         VALUES (?, 0, 'found', NULL, ?)`,
        `older-${i}`,
        at
      );
    }
  }

  /** Which of `runIds` inspect as runs here, after the carry. */
  /**
   * Mark this object's storage as a sub-agent's (the flag its parent
   * stores): the carry then empties the release's tables and keeps them.
   */
  markStoredAsSubAgentForTest(): void {
    this.ctx.storage.kv.put("cf_agents_is_facet", true);
  }

  /**
   * Leave this object as ai-chat 0.12 left one that served many agent-tool
   * runs (the three of the seed and `count` older ones) and end its
   * isolate: its next start is the first on this version.
   */
  async leaveReleasedAgentToolRunsForTest(
    count: number,
    asSubAgent: boolean
  ): Promise<void> {
    if (asSubAgent) this.markStoredAsSubAgentForTest();
    this.seedReleasedAgentToolChildRowsForTest();
    this.seedOlderReleasedAgentToolRunsForTest(count);
    // The release's key: this version migrates only an object that has it.
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /** Which of `runIds` inspect, read only: nothing is carried by this call. */
  async inspectableAgentToolRunsForTest(runIds: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const runId of runIds) {
      if (await this.inspectAgentToolRun(runId)) found.push(runId);
    }
    return found;
  }

  /** The rows left in each of the release's agent-tool tables it still has. */
  releasedAgentToolRowsLeftForTest(): Record<string, number> {
    const sql = this.ctx.storage.sql;
    const left: Record<string, number> = {};
    for (const table of [
      "cf_ai_chat_agent_tool_runs",
      "cf_ai_chat_agent_tool_milestones"
    ]) {
      const there =
        sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            table
          )
          .toArray().length > 0;
      if (there) {
        left[table] = sql.exec(`SELECT 1 FROM ${table}`).toArray().length;
      }
    }
    return left;
  }

  async carriedAgentToolRunsForTest(runIds: string[]): Promise<string[]> {
    await this["_released"].carryForwardAgentToolChildRuns();
    const carried: string[] = [];
    for (const runId of runIds) {
      if (await this.inspectAgentToolRun(runId)) carried.push(runId);
    }
    return carried;
  }

  /**
   * Start as an upgraded version does over those rows, then what a parent
   * inspecting each run sees, and whether the released tables are left.
   */
  async upgradedAgentToolChildRowsForTest(): Promise<{
    runs: Record<string, unknown>;
    tablesLeft: string[];
  }> {
    // R3-identity's carry-forward of released child rows (not on main yet).
    await this["_released"].carryForwardAgentToolChildRuns();
    const runs: Record<string, unknown> = {};
    for (const runId of [
      "released-done",
      "released-failed",
      "released-stopped"
    ]) {
      const inspection = await this.inspectAgentToolRun(runId);
      runs[runId] = inspection && {
        status: inspection.status,
        summary: inspection.summary,
        output: inspection.output,
        error: inspection.error,
        milestones: inspection.milestones?.map((m) => m.name)
      };
    }
    const tablesLeft = this.sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('cf_ai_chat_agent_tool_runs', 'cf_ai_chat_agent_tool_milestones')
    `.map((row) => row.name);
    return { runs, tablesLeft };
  }

  /**
   * A released version's agent-tool run in flight: its row, and its turn
   * left cut off (a chat-turn run of the release). Start as an upgraded
   * version does, carry the turn on as a wake does, and report the run.
   */
  async inFlightAgentToolRunAcrossUpgradeForTest(declined = false): Promise<{
    chunks: number;
    keptForItsTurn: boolean;
    beforeItsTurn: string | undefined;
    status: string | undefined;
    summary: string | undefined;
    tablesLeft: string[];
  }> {
    const now = Date.now();
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_ai_chat_agent_tool_runs (
        run_id TEXT PRIMARY KEY, request_id TEXT, status TEXT NOT NULL,
        input_json TEXT, output_json TEXT, summary TEXT, error_message TEXT,
        started_at INTEGER NOT NULL, completed_at INTEGER,
        progress_json TEXT, last_signal_at INTEGER, event_delivery TEXT
      )
    `;
    this.sql`
      INSERT INTO cf_ai_chat_agent_tool_runs (run_id, request_id, status, input_json, started_at)
      VALUES ('released-live', 'req-live', 'running', '{"prompt":"go on"}', ${now})
    `;
    await this.persistMessages([
      { id: "u-live", role: "user", parts: [{ type: "text", text: "go on" }] }
    ]);
    await insertInterruptedTurnForTest(
      this,
      this.ctx.storage,
      `${AIChatAgent.CHAT_FIBER_NAME}:req-live`,
      {
        __cfAIChatFiberSnapshot: {
          kind: "ai-chat-turn",
          version: 1,
          requestId: "req-live",
          continuation: false,
          latestMessageId: "u-live",
          latestMessageRole: "user",
          latestUserMessageId: "u-live",
          startedAt: now,
          lastBody: { agentToolInput: { prompt: "go on" } }
        }
      }
    );
    const carry = this["_released"];
    // At start, before the turn is carried: the run waits for it.
    await carry.carryForwardAgentToolChildRuns();
    const keptForItsTurn =
      this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM cf_ai_chat_agent_tool_runs
      `[0]?.n === 1;
    // The app declines to recover it: the run ends, it is not left running.
    if (declined) this.recoveryOverride = { continue: false };
    // A parent that asks before the turn is carried sees it running.
    const beforeItsTurn = (await this.inspectAgentToolRun("released-live"))
      ?.status;
    await recoverInterruptedTurnsForTest(this);
    await this.tasks.wait("agent-tool:released-live", { timeoutMs: 10_000 });
    const inspection = await this.inspectAgentToolRun("released-live");
    const tablesLeft = this.sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('cf_ai_chat_agent_tool_runs', 'cf_ai_chat_agent_tool_milestones')
    `.map((row) => row.name);
    return {
      chunks: (await this.getAgentToolChunks("released-live")).length,
      keptForItsTurn,
      beforeItsTurn,
      status: inspection?.status,
      summary: inspection?.summary,
      tablesLeft
    };
  }

  /** The recorded end of `requestId` (the recent terminals), or null. */
  recentTerminalForTest(requestId: string): unknown {
    return recentChatTerminal(this.ctx.storage.kv, [requestId]);
  }

  recoveryContexts: ChatRecoveryContext[] = [];
  recoveryOverride: ChatRecoveryOptions | null = null;
  onChatMessageCallCount = 0;
  onChatMessageBodies: Array<Record<string, unknown> | undefined> = [];
  onChatMessageClientTools: Array<ClientToolSchema[] | undefined> = [];
  includeReasoningInResponse = false;
  private _recordModelRequests = false;
  private _rejectPrefill = false;
  modelRequests: string[][] = [];
  messageIdsAfterCalls: string[][] = [];
  private _stashData: unknown = null;
  private _stashResult: { success: boolean; error?: string } | null = null;

  async onChatMessage(
    _onFinish?: unknown,
    ctx?: {
      requestId?: string;
      body?: Record<string, unknown>;
      clientTools?: ClientToolSchema[];
    }
  ) {
    this.onChatMessageCallCount++;
    this.onChatMessageBodies.push(ctx?.body);
    this.onChatMessageClientTools.push(ctx?.clientTools);
    if (this._throwFromNextTurn) {
      const message = this._throwFromNextTurn;
      this._throwFromNextTurn = null;
      throw new Error(message);
    }

    // A hold kept for the isolate after a reset: taken by its first turn.
    if (
      this.ctx.storage.kv.get("test:hold-turn-after-reset") &&
      !this._turnHold
    ) {
      this.ctx.storage.kv.delete("test:hold-turn-after-reset");
      this.holdNextTurnForTest();
    }
    const hold = this._turnHold;
    if (hold && !hold.waiting) {
      hold.waiting = true;
      await hold.released;
    }

    // The turn ends before the model returned a reply.
    const endBeforeReply = this._endBeforeReply;
    if (endBeforeReply) {
      this._endBeforeReply = null;
      if (endBeforeReply === "nothing") return undefined;
      throw new Error("onChatMessage failed before a reply");
    }

    if (this._hangTurnsRemaining > 0) {
      this._hangTurnsRemaining--;
      return makeHangingSSEResponse();
    }

    if (this._stashData !== null) {
      try {
        this.stash(this._stashData);
        this._stashResult = { success: true };
      } catch (e) {
        this._stashResult = {
          success: false,
          error: e instanceof Error ? e.message : String(e)
        };
      }
    }

    if (this._streamTextProviderError) {
      const { statusCode, rethrow } = this._streamTextProviderError;
      this._streamTextProviderError = null;
      // A provider that answers with an HTTP error, behind `streamText`.
      const model = {
        specificationVersion: "v3",
        provider: "test",
        modelId: "failing",
        supportedUrls: {},
        doGenerate: () => {
          throw new Error("not used");
        },
        doStream: async () => {
          if (statusCode === 0) {
            // Anthropic's in-stream overload: a plain object, no status.
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({
                    type: "error",
                    error: { type: "overloaded_error", message: "Overloaded" }
                  });
                  controller.close();
                }
              })
            };
          }
          throw new APICallError({
            message: "Rate limit reached for requests",
            url: "https://api.example.com/v1/chat",
            requestBodyValues: {},
            statusCode
          });
        }
      } as unknown as LanguageModel;
      return streamText({
        model,
        prompt: "hi",
        maxRetries: 0
      }).toUIMessageStreamResponse(
        rethrow
          ? {
              // Let the provider's error fail the stream, so the host
              // reads its status, instead of masking it as text.
              onError: (error) => {
                if (APICallError.isInstance(error)) throw error;
                return error instanceof Error
                  ? error.message
                  : JSON.stringify(error);
              }
            }
          : undefined
      );
    }

    if (this._failingTurn) {
      this._failingReaderCalls++;
      const { message, remaining, prelude, responseHeaders, statusCode } =
        this._failingTurn;
      this._failingTurn =
        remaining > 1
          ? {
              message,
              remaining: remaining - 1,
              prelude,
              responseHeaders,
              statusCode
            }
          : null;
      return makeFailingSSEResponse(
        message,
        prelude,
        responseHeaders,
        statusCode
      );
    }

    if (this._emitStreamError) {
      // Surface a terminal stream error (the way a provider 500 arrives as an
      // SSE `error` part). The turn resolves with status "error".
      return makeSSEChunkResponse([
        { type: "start" },
        { type: "error", errorText: this._emitStreamError }
      ]);
    }

    if (this._recordModelRequests) {
      // The app's usual path: the request is built from `this.messages`.
      const requests = this.modelRequests;
      const rejectPrefill = this._rejectPrefill;
      const model = {
        specificationVersion: "v3",
        provider: "test",
        modelId: "recording",
        supportedUrls: {},
        doGenerate: () => {
          throw new Error("not used");
        },
        doStream: async (options: {
          prompt: Array<{ role: string; content: unknown }>;
        }) => {
          requests.push(
            options.prompt.map(
              (message) =>
                `${message.role}: ${
                  typeof message.content === "string"
                    ? message.content
                    : (
                        message.content as Array<{
                          type: string;
                          text?: string;
                        }>
                      )
                        .map((part) => part.text ?? `[${part.type}]`)
                        .join("")
                }`
            )
          );
          if (rejectPrefill && options.prompt.at(-1)?.role === "assistant") {
            throw new APICallError({
              message:
                "This model does not support assistant message prefill. The conversation must end with a user message.",
              url: "https://api.example.com/v1/messages",
              requestBodyValues: {},
              statusCode: 400
            });
          }
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({ type: "text-start", id: "t" });
                controller.enqueue({
                  type: "text-delta",
                  id: "t",
                  delta: " and the rest."
                });
                controller.enqueue({ type: "text-end", id: "t" });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: undefined },
                  usage: {
                    inputTokens: {
                      total: 1,
                      noCache: 1,
                      cacheRead: 0,
                      cacheWrite: 0
                    },
                    outputTokens: { total: 1, text: 1, reasoning: 0 }
                  }
                });
                controller.close();
              }
            })
          };
        }
      } as unknown as LanguageModel;
      const response = streamText({
        model,
        messages: await convertToModelMessages(this.messages)
      }).toUIMessageStreamResponse();
      // The chat reads the reply after `onChatMessage` has returned: what
      // `this.messages` holds then is recorded at its first read.
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      let seen = false;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull: async (controller) => {
              if (!seen) {
                seen = true;
                this.messageIdsAfterCalls.push(this.messages.map((m) => m.id));
              }
              const { done, value } = await reader.read();
              if (done) controller.close();
              else controller.enqueue(value);
            },
            cancel: (reason) => reader.cancel(reason)
          },
          { highWaterMark: 0 }
        ),
        { headers: response.headers }
      );
    }

    const chunks: Array<Record<string, unknown>> = [];
    if (this.includeReasoningInResponse) {
      chunks.push(
        { type: "reasoning-start" },
        { type: "reasoning-delta", delta: "Thinking about continuation." },
        { type: "reasoning-end" }
      );
    }
    chunks.push(
      { type: "text-start" },
      { type: "text-delta", delta: "Continued response." },
      { type: "text-end" },
      { type: "finish" }
    );
    return makeSSEChunkResponse(chunks);
  }

  private _emitStreamError: string | null = null;

  private _throwFromNextTurn: string | null = null;
  private _saveFromNextResponse = false;

  /**
   * A turn whose `onChatMessage` hits a platform transient before the model
   * is called. Reports when its run is to be tried again, then makes that
   * moment now and runs the alarm.
   */
  async turnAfterPlatformTransientForTest(): Promise<{
    retryInMs: number | null;
    alarmInMs: number | null;
    claimed: boolean;
    reply: boolean;
  }> {
    this._throwFromNextTurn = "Network connection lost.";
    const before = Date.now();
    void this.saveMessages((current) => [
      ...current,
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      }
    ]).catch(() => {});
    // The chat turn's run, waiting out the backoff before its next attempt.
    const run = () =>
      this.sql<{
        run_id: string;
        generation: string | null;
        next_at: number;
      }>`SELECT run_id, generation, next_at FROM cf_agents_task_runs
         WHERE status = 'pending' AND wait_reason = 'retry'
           AND lane IS NOT NULL`[0];
    // The transient was thrown once the fixture's switch is off again; the
    // run then waits to be tried again.
    const deadline = Date.now() + 10_000;
    while (this._throwFromNextTurn !== null || run() === undefined) {
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const waiting = run();
    if (!waiting) {
      return { retryInMs: null, alarmInMs: null, claimed: false, reply: false };
    }
    // The object's real alarm, before the test moves anything.
    const alarm = await this.ctx.storage.getAlarm();
    const due = Date.now() - 1;
    this
      .sql`UPDATE cf_agents_task_runs SET next_at = ${due} WHERE run_id = ${waiting.run_id}`;
    this
      .sql`UPDATE cf_agents_jobs SET time = ${due} WHERE id = ${`task:${waiting.run_id}`}`;
    await this.lifecycle.alarm();
    const replyDeadline = Date.now() + 10_000;
    while (this.messages.at(-1)?.role !== "assistant") {
      if (Date.now() > replyDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return {
      retryInMs: waiting.next_at - before,
      alarmInMs: alarm === null ? null : alarm - before,
      claimed: waiting.generation !== null,
      reply: this.messages.at(-1)?.role === "assistant"
    };
  }

  /**
   * The record ai-chat 0.12.x kept of the last turn that ended in an error
   * (async KV key `cf:chat:last-terminal`), then a reset.
   */
  async leaveReleasedLastTerminalForTest(record: {
    requestId: string;
    body: string;
  }): Promise<void> {
    await this.ctx.storage.put("cf:chat:last-terminal", record);
    await this.ctx.storage.sync();
    this.ctx.abort("test: forced reset");
  }

  /** Whether that record is still stored. */
  async hasReleasedLastTerminalForTest(): Promise<boolean> {
    return (await this.ctx.storage.get("cf:chat:last-terminal")) !== undefined;
  }

  private _endedRequestIds: string[] = [];

  /** The request ids of the turns that have ended, oldest first. */
  endedRequestIdsForTest(): string[] {
    return this._endedRequestIds;
  }

  protected override async onChatResponse(_result: ChatResponseResult) {
    this._endedRequestIds.push(_result.requestId);
    this._endedResponses.push({
      requestId: _result.requestId,
      status: _result.status,
      parts: _result.message.parts.length
    });
    if (this._clearDuringResponseHook) {
      this._clearDuringResponseHook = false;
      this.resetTurnState();
      return;
    }
    if (!this._saveFromNextResponse) return;
    this._saveFromNextResponse = false;
    const followUp = await this.saveMessages((messages) => [
      ...messages,
      {
        id: `follow-up-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text: "follow-up from onChatResponse" }]
      }
    ]);
    this._followUpRequestId = followUp.requestId;
  }

  /**
   * Store text (which stays buffered) then a tool call, and report how many
   * chunks are in SQLite before and after the call.
   */
  async probeToolCallDurabilityForTest(): Promise<{
    beforeCall: number;
    afterCall: number;
  }> {
    const streamId = this["_released"].streams.start(
      "req-tool-call-durability"
    );
    const store = (chunk: Record<string, unknown>) =>
      storeStreamChunk(this, streamId, JSON.stringify(chunk));
    const rawCount = (): number =>
      this.sql<{ count: number }>`
        SELECT COALESCE(MAX(seq_to), 0) as count FROM cf_agents_stream_blocks
        WHERE stream_id = ${streamId}
      `[0]?.count ?? 0;
    await store({ type: "reasoning-delta", id: "r", delta: "Let me " });
    await store({ type: "reasoning-delta", id: "r", delta: "look." });
    const beforeCall = rawCount();
    await store({
      type: "tool-input-available",
      toolCallId: "tc1",
      toolName: "getWeather",
      input: { city: "Paris" }
    });
    return { beforeCall, afterCall: rawCount() };
  }

  /** Holds the next onChatMessage call until released: the model is slow. */
  private _turnHold: {
    waiting: boolean;
    released: Promise<void>;
    release: () => void;
  } | null = null;

  holdNextTurnForTest(): void {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this._turnHold = { waiting: false, released, release };
  }

  /**
   * Reset this isolate; the first turn of the next one is held on the
   * model as {@link holdNextTurnForTest} holds one (kept in storage).
   */
  async resetHoldingNextTurnForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:hold-turn-after-reset", true);
    await this.ctx.storage.sync();
    this.ctx.abort("test: forced reset");
  }

  isTurnHeldForTest(): boolean {
    return this._turnHold?.waiting ?? false;
  }

  releaseHeldTurnForTest(): void {
    this._turnHold?.release();
    this._turnHold = null;
  }

  setStashData(data: unknown): void {
    this._stashData = data;
  }

  getStashResult(): { success: boolean; error?: string } | null {
    return this._stashResult;
  }

  setIncludeReasoning(value: boolean): void {
    this.includeReasoningInResponse = value;
  }

  override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    this.recoveryContexts.push(ctx);
    if (this.recoveryOverride) return this.recoveryOverride;
    return (
      this.ctx.storage.kv.get<ChatRecoveryOptions>("test:recovery-answer") ?? {}
    );
  }

  /** What onChatRecovery answers from now on, across resets. */
  answerRecoveryAcrossResetsForTest(answer: ChatRecoveryOptions): void {
    this.ctx.storage.kv.put("test:recovery-answer", answer);
  }

  /** Every onChatResponse call this isolate made. */
  endedResponsesForTest(): Array<{
    requestId: string;
    status: string;
    parts: number;
  }> {
    return this._endedResponses;
  }
  private _endedResponses: Array<{
    requestId: string;
    status: string;
    parts: number;
  }> = [];

  getRecoveryContexts(): ChatRecoveryContext[] {
    return this.recoveryContexts;
  }

  setRecoveryOverride(options: ChatRecoveryOptions): void {
    this.recoveryOverride = options;
  }

  setChatRecoveryConfigForTest(config: ChatRecoveryConfig): void {
    this.chatRecovery = config;
  }

  /**
   * A chat turn's run, cut off mid-attempt, that the alarm's memory-limit
   * breaker then seals. Returns what the app and Tasks were left with.
   */
  async sealCutOffTurnForTest(requestId: string): Promise<{
    exhausted: string[];
    run: string | null;
    responses: Array<{ requestId: string; status: string; parts: number }>;
  }> {
    const exhausted: string[] = [];
    this.chatRecovery = {
      terminalMessage: "Gave up.",
      onExhausted: (context) => void exhausted.push(context.reason)
    };
    await this.tasks.run("__cf_ai_chat_turn", { trigger: "server" } as never, {
      runId: requestId,
      lane: "chat",
      start: "alarm"
    });
    this.sql`
      UPDATE cf_agents_task_runs
      SET status = 'running', generation = 'dead-isolate', attempt = 2,
          next_at = ${Date.now() + 60_000}
      WHERE run_id = ${requestId}
    `;
    await this.tasks.onMemoryLimit({
      sealed: true,
      executing: {
        id: `task:${requestId}`,
        capability: "tasks",
        fn: "wake",
        time: Date.now() - 1_000,
        payload: undefined,
        retry: { maxAttempts: 1 },
        singleflight: false,
        exclusive: false,
        recoveryLoop: false,
        createdAt: Math.floor(Date.now() / 1000)
      }
    } as never);
    await this.waitUntilStable({ timeout: 5_000 });
    return {
      exhausted,
      run:
        this.sql<{ status: string }>`
          SELECT status FROM cf_agents_task_runs WHERE run_id = ${requestId}
        `[0]?.status ?? null,
      responses: this._endedResponses
    };
  }

  async seedIncidentForTest(incident: {
    incidentId: string;
    requestId: string;
    recoveryKind: "retry" | "continue";
    attempt: number;
    maxAttempts: number;
    status: string;
    firstSeenAt: number;
    lastAttemptAt: number;
    lastProgressAt?: number;
    progress?: number;
    workBaseline?: number;
    interruptedAttempts?: number;
    scheduled?: {
      callback: "_chatRecoveryContinue" | "_chatRecoveryRetry";
      targetMessageId?: string;
    };
  }): Promise<void> {
    await this.ctx.storage.put(
      `cf:chat-recovery:incident:${encodeURIComponent(incident.incidentId)}`,
      incident
    );
  }

  /** Run a recovery callback through its real entry point. */
  async runRecoveryCallbackForTest(
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry",
    data: Record<string, unknown>
  ): Promise<void> {
    if (callback === "_chatRecoveryContinue") {
      await this._chatRecoveryContinue(data);
    } else {
      await this._chatRecoveryRetry(data);
    }
  }

  async getChatRecoveryIncidentsForTest(): Promise<unknown[]> {
    const entries = await this.ctx.storage.list({
      prefix: "cf:chat-recovery:incident:"
    });
    return [...entries.values()];
  }

  private _forceStableTimeout = false;

  /** A subclass's own answer to "is a client still to answer?". */
  private _clientInteractionOverride: boolean | null = null;

  protected override hasPendingClientInteraction(): boolean {
    return (
      this._clientInteractionOverride ?? super.hasPendingClientInteraction()
    );
  }

  /** Holds the next waitUntilStable until released, then times it out. */
  private _stableHold: {
    waiting: boolean;
    released: Promise<void>;
    release: () => void;
  } | null = null;

  /** The protected "cancel whatever is running". */
  abortAllRequestsForTest(): void {
    this.abortAllRequests();
  }

  /** Makes waitUntilStable throw, as a bug inside a recovery attempt would. */
  private _stableWaitError: string | null = null;

  override async waitUntilStable(options?: {
    timeout?: number;
    pendingInteraction?: () => boolean;
  }): Promise<boolean> {
    if (this._forceStableTimeout) return false;
    if (this._stableWaitError) throw new Error(this._stableWaitError);
    const hold = this._stableHold;
    if (hold && !hold.waiting) {
      hold.waiting = true;
      await hold.released;
      return false;
    }
    return super.waitUntilStable(options);
  }

  /**
   * The chat turns' Task runs not yet settled: a turn a replay could
   * recover. A run started only for a recovery attempt is not one.
   */
  private _startedFailingTurn: Promise<string> | null = null;

  /**
   * Start a turn whose reply fails with `message`, and return once its run
   * waits for its next attempt (hold that wait with a `retry-after` header).
   * Returns the turn's request id; `startedFailingTurnStatusForTest` gives
   * how it ended.
   */
  async startFailingReaderTurnForTest(
    message: string,
    turns: number,
    options: {
      responseHeaders?: Record<string, string>;
      /** How far ahead the next attempt must be for the turn to count as waiting. */
      waitsAtLeastMs?: number;
    } = {}
  ): Promise<string> {
    this._failingTurn = {
      message,
      remaining: turns,
      prelude: "partial",
      responseHeaders: options.responseHeaders
    };
    this._startedFailingTurn = this.saveMessages((current) => [
      ...current,
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text: "tell me a long story" }]
      }
    ]).then(
      (result) => result.status,
      (error) => `threw: ${String(error)}`
    );
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [waiting] = this.sql<{ run_id: string }>`
        SELECT run_id FROM cf_agents_task_runs
        WHERE lane = 'chat' AND status IN ('pending', 'running')
          AND next_at > ${Date.now() + (options.waitsAtLeastMs ?? 5_000)}
      `;
      if (waiting) return waiting.run_id;
      if (Date.now() > deadline) {
        throw new Error("the failing turn's run never waited for a retry");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** How the turn `startFailingReaderTurnForTest` started ended. */
  async startedFailingTurnStatusForTest(): Promise<string> {
    if (!this._startedFailingTurn) throw new Error("no turn was started");
    return this._startedFailingTurn;
  }

  /**
   * End the wait of every chat turn that waits for its next attempt: the
   * attempt is made due and the alarm run. Returns how many waited.
   */
  async endRetryWaitsForTest(): Promise<number> {
    const past = Date.now() - 1_000;
    const waiting = this.sql<{ run_id: string }>`
      SELECT run_id FROM cf_agents_task_runs
      WHERE lane = 'chat' AND status IN ('pending', 'running')
        AND next_at > ${Date.now() + 1_000}
    `;
    for (const { run_id } of waiting) {
      this.sql`
        UPDATE cf_agents_task_runs SET next_at = ${past}
        WHERE run_id = ${run_id}
      `;
      this.sql`
        UPDATE cf_agents_jobs SET time = ${past}
        WHERE id = ${`task:${run_id}`}
      `;
    }
    if (waiting.length > 0) await this.alarm();
    return waiting.length;
  }

  /** Chat turn runs of the chat lane that have not ended. */
  openChatLaneRunsForTest(): number {
    return (
      this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_task_runs
        WHERE lane = 'chat' AND status IN ('pending', 'running')
      `[0]?.count ?? 0
    );
  }

  openChatTurnRunsForTest(): number {
    return (
      this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_task_runs
        WHERE definition = '__cf_internal_chat_turn'
          AND json_extract(metadata, '$.callback') IS NULL
          AND status IN ('pending', 'running')
      `[0]?.count ?? 0
    );
  }

  isChatResponseDrainIdleForTest(): boolean {
    return chatResponseDrainIdleForTest(this);
  }

  /**
   * End the backoff of every chat-turn run that is waiting one out, and run
   * it, as its wake would once the time had passed. A test holds a
   * recovery's backoff by giving the failure a long `retry-after`, and ends
   * it here when it wants the attempt to run.
   *
   * @returns How many runs were waiting.
   */
  async endRecoveryBackoffsForTest(): Promise<number> {
    const past = Date.now() - 1_000;
    const waiting = this.sql<{ run_id: string }>`
      SELECT run_id FROM cf_agents_task_runs
      WHERE definition = '__cf_internal_chat_turn'
        AND status = 'pending' AND wait_reason = 'sleep'
    `;
    for (const { run_id } of waiting) {
      this.sql`
        UPDATE cf_agents_task_steps SET next_at = ${past}
        WHERE run_id = ${run_id} AND kind = 'sleep' AND state = 'waiting'
      `;
      this.sql`
        UPDATE cf_agents_task_runs SET next_at = ${past}
        WHERE run_id = ${run_id}
      `;
      this.sql`
        UPDATE cf_agents_jobs SET time = ${past}
        WHERE id = ${`task:${run_id}`}
      `;
    }
    if (waiting.length > 0) await this.alarm();
    return waiting.length;
  }

  /**
   * Leave a recovery run as the release enqueued it: a run of the recovery
   * Task, with the options its `chatRecoveryTaskRunOptions` built for a
   * first schedule.
   */
  async seedReleasedRecoveryRunForTest(
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry",
    data: Record<string, unknown>,
    delaySeconds: number
  ): Promise<void> {
    const incidentId =
      typeof data.incidentId === "string" ? data.incidentId : undefined;
    await this.tasks.run(
      CHAT_RECOVERY_TASK_NAME,
      { callback, data, delaySeconds },
      {
        retain: false,
        ...(incidentId && {
          idempotencyKey: `chat-recovery:${callback}:${incidentId}${
            typeof data.delivery === "number" ? `:${data.delivery}` : ""
          }`
        }),
        metadata: { callback, ...(incidentId && { incidentId }) },
        start: "alarm"
      }
    );
  }

  /** The open runs of the recovery Task, which only earlier versions enqueue. */
  openReleasedRecoveryRunsForTest(): number {
    return (
      this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_task_runs
        WHERE definition = ${CHAT_RECOVERY_TASK_NAME}
          AND status IN ('pending', 'running')
      `[0]?.count ?? 0
    );
  }

  async getChatRecoveringForTest(): Promise<{ requestId?: string } | null> {
    return (
      (await this.ctx.storage.get<{ requestId?: string }>(
        "cf:chat:recovering"
      )) ?? null
    );
  }

  /** Drive a successful turn purely server-side (no client request), the way
   *  an app's own code would via `saveMessages`. Used to verify that a
   *  succeeding programmatic turn supersedes a stale terminal record (#1645). */
  async driveSuccessfulTurnForTest(): Promise<SaveMessagesResult["status"]> {
    const result = await this.saveMessages([
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      }
    ]);
    return result.status;
  }

  /** Number of upcoming turns whose model stream hangs (see
   *  {@link makeHangingSSEResponse}) before reverting to the normal response. */
  private _hangTurnsRemaining = 0;

  /** Configure the live-stream inactivity watchdog (slice 3b, #1626). */
  setChatStreamStallTimeoutForTest(ms: number): void {
    this.chatStreamStallTimeoutMs = ms;
  }

  /** Make the next `hangTurns` model streams hang, for a WebSocket-driven turn. */
  armStallingTurnsForTest(timeoutMs: number, hangTurns: number): void {
    this.chatStreamStallTimeoutMs = timeoutMs;
    this._hangTurnsRemaining = hangTurns;
  }

  override async persistMessages(
    messages: ChatMessage[],
    excludeBroadcastIds: string[] = [],
    options?: { _deleteStaleRows?: boolean }
  ) {
    await super.persistMessages(messages, excludeBroadcastIds, options);
    // A stop that lands right after a turn's messages are stored.
    if (this._abortAfterUserPersist && messages.at(-1)?.role === "user") {
      const controller = this._abortAfterUserPersist;
      this._abortAfterUserPersist = null;
      controller.abort(new Error("stopped after the messages were stored"));
    }
  }

  private _abortAfterUserPersist: AbortController | null = null;

  /**
   * Drive a turn whose model stream hangs after a partial, with a short stall
   * timeout configured, so the inactivity watchdog fires and routes the turn
   * into bounded recovery. `hangTurns` controls how many turns hang (1 = only
   * the first attempt hangs, so a scheduled continuation would complete).
   * Returns the server-side turn status (`"aborted"` once the stall is routed).
   */
  async driveStallingTurnForTest(options?: {
    timeoutMs?: number;
    hangTurns?: number;
  }): Promise<SaveMessagesResult["status"]> {
    this.chatStreamStallTimeoutMs = options?.timeoutMs ?? 50;
    this._hangTurnsRemaining = options?.hangTurns ?? 1;
    const result = await this.saveMessages([
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text: "tell me a long story" }]
      }
    ]);
    return result.status;
  }

  private _failingTurn: {
    message: string;
    remaining: number;
    prelude: FailingReaderPrelude;
    responseHeaders?: Record<string, string>;
    statusCode?: number;
  } | null = null;
  private _failingReaderCalls = 0;
  private _streamTextProviderError: {
    statusCode: number;
    rethrow: boolean;
  } | null = null;

  /** Run one turn through `streamText` against a provider failing with `statusCode`. */
  async driveStreamTextProviderErrorForTest(
    statusCode: number,
    rethrow: boolean
  ): Promise<SaveMessagesResult["status"]> {
    this._streamTextProviderError = { statusCode, rethrow };
    const result = await this.saveMessages((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      }
    ]);
    return result.status;
  }

  getFailingReaderCallsForTest(): number {
    return this._failingReaderCalls;
  }

  /**
   * Make the next turn's first attempt stream a little and fail with a
   * provider asking for a minute's wait: the turn waits to be recovered
   * until `endRetryWaitsForTest()`.
   */
  armHeldFailingTurnForTest(message: string): void {
    this._failingTurn = {
      message,
      remaining: 1,
      prelude: "partial",
      responseHeaders: { "retry-after": "60" }
    };
  }

  /** Make the next turn's reader throw `message` after `prelude`. */
  armFailingReaderTurnForTest(
    message: string,
    prelude: FailingReaderPrelude
  ): void {
    this._failingTurn = { message, remaining: 1, prelude };
  }

  /**
   * Drive a turn whose response reader throws `message` after `prelude`.
   * `turns` controls how many attempts fail before the normal response;
   * `priorAssistant` seeds an earlier answered exchange first.
   */
  async driveFailingReaderTurnForTest(
    message: string,
    turns = 1,
    options: {
      prelude?: FailingReaderPrelude;
      priorAssistant?: boolean;
      responseHeaders?: Record<string, string>;
      statusCode?: number;
    } = {}
  ): Promise<SaveMessagesResult["status"]> {
    if (options.priorAssistant) {
      await this.persistMessages([
        {
          id: "prior-user",
          role: "user",
          parts: [{ type: "text", text: "hello" }]
        },
        {
          id: "prior-assistant",
          role: "assistant",
          parts: [{ type: "text", text: "Earlier answer." }]
        }
      ]);
    }
    this._failingTurn = {
      message,
      remaining: turns,
      prelude: options.prelude ?? "partial",
      responseHeaders: options.responseHeaders,
      statusCode: options.statusCode
    };
    const result = await this.saveMessages((current) => [
      ...current,
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text: "tell me a long story" }]
      }
    ]);
    return result.status;
  }

  /**
   * An agent-tool run on an agent that already holds a request body from
   * its own client. With `recovered`, the run's reply is cut off once and
   * chat recovery finishes it. Returns the stored body once the run is
   * over.
   */
  async storedBodyAfterAgentToolRunForTest(recovered: boolean): Promise<{
    status: string | undefined;
    body: Record<string, unknown> | undefined;
  }> {
    await this._setRequestContext({ body: { theme: "dark" } });
    const runId = crypto.randomUUID();
    if (recovered) {
      this._failingTurn = {
        message: "Network connection lost.",
        remaining: 1,
        prelude: "partial"
      };
    }
    await this.startAgentToolRun("the run's own input", { runId });
    const deadline = Date.now() + 8000;
    let inspection = await this.inspectAgentToolRun(runId);
    while (inspection?.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      inspection = await this.inspectAgentToolRun(runId);
    }
    await this.waitUntilStable({ pendingInteraction: () => false });
    return { status: inspection?.status, body: this._lastBody };
  }

  /** The request id of the turn `onChatResponse` last started. */
  private _followUpRequestId: string | undefined;

  /**
   * An agent-tool run on an agent whose `onChatResponse` starts a turn of
   * its own once the run's reply completes. With `recovered`, the run's
   * reply is cut off once and chat recovery finishes it. Returns which
   * request the run's row names, and whose chunks the run reports.
   */
  async agentToolRunWithFollowUpTurnForTest(recovered: boolean): Promise<{
    status: string | undefined;
    rowIsFollowUp: boolean;
    followUpRan: boolean;
    followUpChunksInRun: number;
  }> {
    const runId = crypto.randomUUID();
    if (recovered) {
      this._failingTurn = {
        message: "Network connection lost.",
        remaining: 1,
        prelude: "partial"
      };
    }
    this._saveFromNextResponse = true;
    this._followUpRequestId = undefined;
    await this.startAgentToolRun("answer, then a follow-up follows", { runId });
    const deadline = Date.now() + 8000;
    let inspection = await this.inspectAgentToolRun(runId);
    while (
      (inspection?.status === "running" || !this._followUpRequestId) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      inspection = await this.inspectAgentToolRun(runId);
    }
    await this.waitUntilStable({ pendingInteraction: () => false });
    const followUp = this._followUpRequestId;
    const run = await this.inspectAgentToolRun(runId);
    const followUpStream = followUp ? chatTurnStreamId(followUp) : undefined;
    return {
      status: inspection?.status,
      rowIsFollowUp: followUp !== undefined && run?.requestId === followUp,
      followUpRan: followUp !== undefined,
      followUpChunksInRun:
        followUpStream !== undefined &&
        (await this.inspectAgentToolRun(runId))?.streamId === followUpStream
          ? (await this.getAgentToolChunks(runId)).length
          : 0
    };
  }

  /**
   * Drive an aborted turn purely server-side (no client request), through
   * the caller's signal. `"after-store"` stops it once its messages are
   * stored and before the model is called: the conversation moved, so the
   * turn supersedes a stale terminal record (#1645). `"before"` passes a
   * signal that is already aborted: the turn does nothing.
   */
  async driveAbortedTurnForTest(
    when: "before" | "after-store" = "after-store"
  ): Promise<{
    status: SaveMessagesResult["status"];
    userTexts: string[];
    chatCalls: number;
  }> {
    const controller = new AbortController();
    if (when === "before") {
      controller.abort(new Error("pre-aborted"));
    } else {
      this._abortAfterUserPersist = controller;
    }
    const callsBefore = this.onChatMessageCallCount;
    const result = await this.saveMessages(
      (messages) => [
        ...messages,
        {
          id: `u-${crypto.randomUUID()}`,
          role: "user",
          parts: [{ type: "text", text: "hello" }]
        }
      ],
      { signal: controller.signal }
    );
    this._abortAfterUserPersist = null;
    return {
      status: result.status,
      userTexts: this.messages
        .filter((message) => message.role === "user")
        .map((message) =>
          message.parts
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
        ),
      chatCalls: this.onChatMessageCallCount - callsBefore
    };
  }

  /** Drive a turn that ends in a terminal (non-recovered) stream error — the
   *  way a provider 500 arrives as an SSE `error` part. Used to verify the
   *  error is durably recorded so it replays to a reconnecting client (#1645),
   *  matching Think. Returns the resulting status (`"error"`). */
  async driveErroredTurnForTest(
    message: string
  ): Promise<SaveMessagesResult["status"]> {
    this._emitStreamError = message;
    try {
      const result = await this.saveMessages([
        {
          id: `u-${crypto.randomUUID()}`,
          role: "user",
          parts: [{ type: "text", text: "hello" }]
        }
      ]);
      return result.status;
    } finally {
      this._emitStreamError = null;
    }
  }

  async getIncidentForTest(incidentId: string): Promise<{
    attempt: number;
    status: string;
    reason?: string;
    startedDelivery?: number;
  } | null> {
    const incident = await this.ctx.storage.get<{
      attempt: number;
      status: string;
      reason?: string;
      startedDelivery?: number;
    }>(`cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`);
    return incident
      ? {
          attempt: incident.attempt,
          status: incident.status,
          reason: incident.reason,
          ...(incident.startedDelivery !== undefined && {
            startedDelivery: incident.startedDelivery
          })
        }
      : null;
  }

  /** Persist an assistant message parked on a tool's `input-available` orphan,
   *  to exercise the pending-CLIENT-interaction recovery exemption. The tool is
   *  treated as client-resolvable only if its name was registered via
   *  `setRequestContextForTest`. */
  async persistPendingToolCallForTest(
    messageId: string,
    toolName: string,
    options: { cutOff?: boolean } = {}
  ): Promise<void> {
    const reply: ChatMessage = {
      id: messageId,
      role: "assistant" as const,
      parts: [
        {
          type: `tool-${toolName}`,
          toolCallId: `call_${messageId}`,
          state: "input-available",
          input: {}
        }
      ] as ChatMessage["parts"]
    };
    // A reply whose stream was cut off is settled before it is stored, the
    // way `_reply` and the orphan path store one.
    await this.persistMessages([
      options.cutOff ? this["_released"].settleInterruptedReply(reply) : reply
    ]);
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }

  getPartialText(streamId?: string) {
    const id =
      streamId ?? this["_released"].streams.activeStreamId ?? undefined;
    if (!id) return { text: "", parts: [] };
    return aiSdkRecoveryCodec.toRecoveryPartial(
      this["_released"].streams.getStreamChunks(id).map((chunk) => chunk.body)
    );
  }

  async callContinueLastTurn(
    body?: Record<string, unknown>
  ): Promise<{ requestId: string; status: string }> {
    return this.continueLastTurn(body);
  }

  private async _runQueuedRecoveryTaskForTest(
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry"
  ): Promise<boolean> {
    const runId = pendingRecoveryRunIds(this.ctx.storage.sql, callback)[0];
    if (!runId) return false;
    const past = Date.now() - 1_000;
    this.sql`
      UPDATE cf_agents_task_runs
      SET next_at = ${past},
          input = CASE
            WHEN json_type(input, '$.attempt') = 'object'
              THEN json_set(input, '$.attempt.delaySeconds', 0)
            ELSE json_set(input, '$.delaySeconds', 0)
          END
      WHERE run_id = ${runId}
    `;
    this.sql`
      UPDATE cf_agents_task_steps SET next_at = ${past}
      WHERE run_id = ${runId} AND kind = 'sleep'
    `;
    this.sql`
      UPDATE cf_agents_jobs SET time = ${past}
      WHERE id = ${`task:${runId}`}
    `;
    await this.alarm();
    await this.waitUntilStable({ pendingInteraction: () => false });
    return true;
  }

  async runScheduledRecoveryRetryForTest(): Promise<void> {
    if (await this._runQueuedRecoveryTaskForTest("_chatRecoveryRetry")) return;
    const rows = this.sql<{ payload: string }>`
      SELECT json_extract(payload, '$.payload') AS payload FROM cf_agents_jobs
      WHERE capability = 'scheduler' AND fn = '_chatRecoveryRetry'
      ORDER BY time ASC
      LIMIT 1
    `;
    if (!rows[0]) {
      await this.waitUntilStable({ pendingInteraction: () => false });
      return;
    }
    await this._chatRecoveryRetry(
      JSON.parse(rows[0].payload) as {
        targetUserId?: string;
        lastBody?: Record<string, unknown>;
        lastClientTools?: ClientToolSchema[];
      }
    );
  }

  async runScheduledRecoveryContinueForTest(): Promise<void> {
    if (await this._runQueuedRecoveryTaskForTest("_chatRecoveryContinue")) {
      return;
    }
    const rows = this.sql<{ payload: string }>`
      SELECT json_extract(payload, '$.payload') AS payload FROM cf_agents_jobs
      WHERE capability = 'scheduler' AND fn = '_chatRecoveryContinue'
      ORDER BY time ASC
      LIMIT 1
    `;
    if (!rows[0]) {
      await this.waitUntilStable({ pendingInteraction: () => false });
      return;
    }
    await this._chatRecoveryContinue(
      JSON.parse(rows[0].payload) as {
        targetAssistantId?: string;
        lastBody?: Record<string, unknown> | null;
        lastClientTools?: ClientToolSchema[] | null;
      }
    );
  }

  /** The request context stored for later turns. */
  getRequestContextForTest(): {
    body: Record<string, unknown> | undefined;
    clientTools: ClientToolSchema[] | undefined;
  } {
    return { body: this._lastBody, clientTools: this._lastClientTools };
  }

  async setRequestContextForTest(
    body?: Record<string, unknown>,
    clientTools?: ClientToolSchema[]
  ): Promise<void> {
    await this._setRequestContext({ body, clientTools });
  }

  /**
   * The statements that write, issued by this class's steps of the release
   * migration over the release's four tables holding NO row, at a root or
   * in a sub-agent (the flag a sub-agent's storage carries).
   */
  emptyMigrationWritesForTest(facet: boolean): string[] {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cf_ai_chat_request_context (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cf_agents_chat_progress (key TEXT PRIMARY KEY, retired INTEGER NOT NULL, legacy INTEGER NOT NULL DEFAULT 0)"
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cf_ai_chat_agent_tool_runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL, started_at INTEGER NOT NULL)"
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cf_ai_chat_agent_tool_milestones (run_id TEXT NOT NULL, sequence INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run_id, sequence))"
    );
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
    // SAFETY: the steps use `sql.exec` and `kv.get` only.
    const storage = { sql: recording, kv } as unknown as {
      sql: SqlStorage;
      kv: SyncKvStorage;
    };
    for (const step of this._releaseMigrationSteps()) step(storage);
    return writes;
  }

  /**
   * Leave the request context the way an earlier release did: rows in
   * `cf_ai_chat_request_context` and no session value. Reset the isolate
   * next, so the start reads them the way it does after an upgrade.
   */
  async seedLegacyRequestContextForTest(
    lastClientTools: string | null,
    lastBody: string | null
  ): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cf_ai_chat_request_context (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    );
    // Null for both: the empty table every earlier release created.
    if (lastClientTools !== null && lastBody !== null)
      sql.exec(
        "INSERT OR REPLACE INTO cf_ai_chat_request_context (key, value) VALUES ('lastClientTools', ?), ('lastBody', ?)",
        lastClientTools,
        lastBody
      );
    await this.sessions
      .session()
      .internal_setConfig("transcript:chat:request", null);
    // The key that release writes at each of its starts: what tells this
    // version the release ran here, so its storage is migrated.
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
  }

  /** Reset this agent's isolate, as an eviction does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /**
   * The request context ai-chat 0.12.3 would read from its table now, with
   * its own statement (index.ts `_restoreRequestContext`).
   */
  releaseRequestContextRowsForTest(): Record<string, string> {
    return Object.fromEntries(
      this.ctx.storage.sql
        .exec<{
          key: string;
          value: string;
        }>("select key, value from cf_ai_chat_request_context")
        .toArray()
        .map((row) => [row.key, row.value])
    );
  }

  /** This version's request context cleared, as a chat clear leaves it. */
  async clearRequestContextForTest(): Promise<void> {
    await this.sessions
      .session()
      .internal_setConfig("transcript:chat:request", null);
  }

  /** What this isolate holds, what is stored, and whether the old table is left. */
  async requestContextStateForTest(): Promise<{
    clientTools: string[] | null;
    body: string | null;
    stored: string | null;
    tableLeft: boolean;
  }> {
    await untilRequestContextCarried(this.ctx.storage);
    return {
      clientTools: this._lastClientTools?.map((tool) => tool.name) ?? null,
      body: JSON.stringify(this._lastBody ?? null),
      stored: await this.sessions
        .session()
        .internal_config("transcript:chat:request"),
      tableLeft:
        this.ctx.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name = 'cf_ai_chat_request_context'"
          )
          .toArray().length > 0
    };
  }

  /** The next turn's response reader throws `message` after a partial. */
  armFailingReaderForTest(message: string): void {
    this._failingTurn = { message, remaining: 1, prelude: "partial" };
  }

  private _endBeforeReply: "nothing" | "throw" | null = null;

  /** The stored request context: what the chat's next turn would run with. */
  getStoredRequestContextForTest(): {
    body: Record<string, unknown> | null;
    clientTools: string[] | null;
  } {
    return {
      body: this._lastBody ?? null,
      clientTools: this._lastClientTools?.map((tool) => tool.name) ?? null
    };
  }

  private _pinnedTurnForTest: Promise<SaveMessagesResult> | null = null;

  /** Start a turn whose caller pins its own body, as an agent-tool run does. */
  startPinnedTurnForTest(body: Record<string, unknown>): void {
    // A server turn that brings its own body and no client tools (as an
    // agent-tool run's turn does): the chat module's turn on the lane.
    this._pinnedTurnForTest = (
      this as unknown as {
        _turns: {
          serverTurn(input: ChatTurnInput): Promise<SaveMessagesResult>;
        };
      }
    )._turns.serverTurn({
      trigger: "server",
      messages: [
        {
          id: `pinned-${crypto.randomUUID()}`,
          role: "user",
          parts: [{ type: "text", text: "pinned turn" }]
        }
      ],
      body,
      clientTools: []
    });
  }

  async awaitPinnedTurnForTest(): Promise<string> {
    return (await this._pinnedTurnForTest)?.status ?? "none";
  }

  private _clearDuringResponseHook = false;

  /** A clear lands while the next `onChatResponse` runs. */
  clearDuringNextResponseHookForTest(): void {
    this._clearDuringResponseHook = true;
  }

  async saveSyntheticUserMessage(
    text: string
  ): Promise<{ requestId: string; status: string }> {
    return this.saveMessages((messages) => [
      ...messages,
      {
        id: `synth-${crypto.randomUUID()}`,
        role: "user" as const,
        parts: [{ type: "text" as const, text }]
      }
    ]);
  }

  getOnChatMessageCallCount(): number {
    return this.onChatMessageCallCount;
  }

  getOnChatMessageBodies(): Array<Record<string, unknown> | undefined> {
    return this.onChatMessageBodies;
  }

  /**
   * Turns go to a model that records each request it receives. With
   * `rejectPrefill` it refuses a request that ends in an assistant message
   * with a 400, as Claude 4.6 and later do.
   */
  recordModelRequestsForTest(rejectPrefill = false): void {
    this._recordModelRequests = true;
    this._rejectPrefill = rejectPrefill;
  }

  /** Each request the recording model received: its messages, as `role: text`. */
  getModelRequests(): string[][] {
    return this.modelRequests;
  }

  /** What `this.messages` held when the chat first read each reply. */
  getMessageIdsAfterCalls(): string[][] {
    return this.messageIdsAfterCalls;
  }

  getOnChatMessageClientTools(): Array<ClientToolSchema[] | undefined> {
    return this.onChatMessageClientTools;
  }

  getScheduleCountForCallback(callback: string): number {
    const scheduled = this.sql<{ count: number }>`
      SELECT COUNT(*) as count FROM cf_agents_jobs
      WHERE capability = 'scheduler' AND fn = ${callback}
    `;
    const tasks = [
      { count: pendingRecoveryRunIds(this.ctx.storage.sql, callback).length }
    ];
    return (scheduled[0]?.count ?? 0) + (tasks[0]?.count ?? 0);
  }

  getRunFiberCountForTest(): number {
    const rows = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM cf_agents_task_runs
      WHERE definition IN ('__cf_fiber', '__cf_managed_fiber')
        AND status IN ('pending', 'running')
    `;
    return rows[0]?.count ?? 0;
  }

  async waitForIdleForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }

  async triggerInterruptedStreamCheck(): Promise<void> {
    // SAFETY: a test reads whether the restored stream has a reader.
    const live = (this["_released"].streams as unknown as { _isLive: boolean })
      ._isLive;
    if (!this["_released"].streams.hasActiveStream() || live) {
      return;
    }

    const streamId = this["_released"].streams.activeStreamId!;
    const requestId = this["_released"].streams.activeRequestId ?? "";

    const partial = this.getPartialText(streamId);

    const metadataRows = this.sql<{ created_at: number }>`
      select created_at from cf_agents_streams where stream_id = ${streamId}
    `;
    const createdAt = metadataRows[0]?.created_at ?? Date.now();

    const options =
      (await this.onChatRecovery({
        incidentId: `test:${requestId}`,
        recoveryRootRequestId: requestId,
        attempt: 1,
        maxAttempts: 6,
        recoveryKind: "continue",
        streamId,
        requestId,
        partialText: partial.text,
        partialParts: partial.parts as ChatRecoveryContext["partialParts"],
        recoveryData: null,
        messages: [...this.messages],
        lastBody: this._lastBody,
        lastClientTools: this._lastClientTools,
        createdAt
      })) ?? {};

    if (options.persist !== false) {
      await this["_released"].persistOrphanedStream(streamId);
    }

    this["_released"].streams.complete(streamId);

    if (options.continue !== false) {
      const targetId = this.messages
        .slice()
        .reverse()
        .find((m) => m.role === "assistant")?.id;
      // As a release scheduled it: under the request it continues.
      await this.schedule(
        0,
        "_chatRecoveryContinue",
        {
          originalRequestId: requestId,
          ...(targetId && { targetAssistantId: targetId })
        },
        { idempotent: true }
      );
    }
  }

  /**
   * Leave an interrupted turn: a chat turn (`CHAT_FIBER_NAME:<requestId>`)
   * as a chat-turn Task run, anything else as a fiber row.
   */
  /**
   * A chat turn's lane run an isolate left: `began` when its model call had
   * begun (its envelope and `stash` in the checkpoint), or still queued.
   */
  async insertInterruptedLaneTurn(
    requestId: string,
    began: boolean,
    stash?: unknown
  ): Promise<void> {
    const nonce = crypto.randomUUID();
    const runId = `chat_${nonce}`;
    await this.tasks.get(runId);
    const checkpoint = began
      ? JSON.stringify({
          snapshot: { __cfAIChatFiberSnapshot: null, user: null },
          ...(stash !== undefined && { stash })
        })
      : null;
    const now = Date.now();
    this.sql`
      INSERT INTO cf_agents_task_runs
        (run_id, definition, input, status, metadata, idempotency_key, retain,
         attempt, next_at, cancel_requested, created_at, updated_at, lane, seq,
         checkpoint)
      VALUES
        (${runId}, ${AIChatAgent.CHAT_FIBER_NAME},
         ${JSON.stringify({ requestId, continuation: false, nonce, lane: true })},
         'pending', ${JSON.stringify({ requestId })},
         NULL, 0, ${began ? 1 : 0}, ${now}, 0, ${now}, ${now}, 'chat', 1,
         ${checkpoint})
    `;
  }

  async insertInterruptedFiber(
    name: string,
    snapshot?: unknown,
    legacySnapshot?: boolean
  ): Promise<void> {
    await insertInterruptedTurnForTest(
      this,
      this.ctx.storage,
      name,
      snapshot,
      legacySnapshot
    );
  }

  /** Replay every interrupted turn, as a wake does. */
  async triggerFiberRecovery(): Promise<void> {
    await recoverInterruptedTurnsForTest(this);
  }

  /** Leave a chat turn's fiber row, as a version before Tasks did. */
  insertLegacyChatFiberForTest(requestId: string, snapshot?: unknown): void {
    createLegacyFiberTableForTest(this.ctx.storage);

    this.sql`
      INSERT INTO cf_agents_runs (id, name, snapshot, created_at)
      VALUES (${`fiber-${crypto.randomUUID()}`},
              ${`${AIChatAgent.CHAT_FIBER_NAME}:${requestId}`},
              ${snapshot ? JSON.stringify(snapshot) : null}, ${Date.now()})
    `;
  }

  insertInterruptedStream(
    streamId: string,
    requestId: string,
    chunks: Array<{ body: string; index: number }>,
    ageMs = 0,
    metadata?: { messageId?: string; continuation?: boolean }
  ): void {
    const createdAt = Date.now() - ageMs;
    // Omitting `metadata.messageId` leaves the field out of the stream
    // metadata, simulating a stream row written before message-id tracking.
    const streamMetadata: Record<string, unknown> = { cfChat: 1 };
    if (metadata?.messageId) streamMetadata.messageId = metadata.messageId;
    if (metadata?.continuation) streamMetadata.isContinuation = 1;
    this.sql`
      insert into cf_agents_streams
        (stream_id, state, tag, metadata, chunk_count, created_at, updated_at)
      values (${streamId}, 'streaming', ${requestId}, ${JSON.stringify(streamMetadata)},
              ${chunks.length}, ${createdAt}, ${createdAt})
    `;
    if (chunks.length > 0) {
      const body = chunks.map((c) => JSON.stringify(c.body)).join(",");
      this.sql`
        insert into cf_agents_stream_blocks
          (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
        values (${streamId}, 0, ${chunks[0].index}, ${chunks[chunks.length - 1].index + 1},
                ${body}, ${createdAt}, ${createdAt})
      `;
    }
    this["_released"].streams.restore();
  }

  getActiveFibers(): Array<{ id: string; name: string }> {
    return (
      this.sql<{ id: string; name: string }>`
        SELECT run_id AS id, json_extract(input, '$.name') AS name FROM cf_agents_task_runs
      WHERE definition = '__cf_fiber' AND status IN ('pending', 'running')
      ` || []
    );
  }
}

// ── NonChatRecoveryTestAgent (legacy runtime false compatibility) ──

export class NonChatRecoveryTestAgent extends AIChatAgent<Env> {
  // @ts-expect-error `false` is no longer accepted, but stale JavaScript must
  // still take the always-on durable recovery path.
  override chatRecovery: ChatRecoveryConfig = false;
  recoveryContexts: ChatRecoveryContext[] = [];
  onChatMessageCallCount = 0;
  private _stashSucceeded = false;

  async onChatMessage() {
    this.onChatMessageCallCount++;
    this.stash({ source: "legacy-false-config" });
    this._stashSucceeded = true;
    return makeSSEChunkResponse([
      { type: "text-start" },
      { type: "text-delta", delta: "Continued response." },
      { type: "text-end" },
      { type: "finish" }
    ]);
  }

  override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    this.recoveryContexts.push(ctx);
    return {};
  }

  getRecoveryContexts(): ChatRecoveryContext[] {
    return this.recoveryContexts;
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }

  getOnChatMessageCallCount(): number {
    return this.onChatMessageCallCount;
  }

  getStashSucceeded(): boolean {
    return this._stashSucceeded;
  }

  getActiveFibers(): Array<{ id: string; name: string }> {
    return (
      this.sql<{ id: string; name: string }>`
        SELECT run_id AS id, json_extract(input, '$.name') AS name FROM cf_agents_task_runs
      WHERE definition = '__cf_fiber' AND status IN ('pending', 'running')
      ` || []
    );
  }

  async callContinueLastTurn(
    body?: Record<string, unknown>
  ): Promise<{ requestId: string; status: string }> {
    return this.continueLastTurn(body);
  }

  async waitForIdleForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }
}

// ── RecoveryThrowingAgent (chatRecovery=true, onChatMessage can throw) ──

export class RecoveryThrowingAgent extends AIChatAgent<Env> {
  override chatRecovery: ChatRecoveryConfig = true;
  private _shouldThrow = false;
  onChatMessageCallCount = 0;

  async onChatMessage() {
    this.onChatMessageCallCount++;
    if (this._shouldThrow) {
      throw new Error("Simulated onChatMessage error");
    }
    if (this._rateLimited) {
      // A provider's rate limit, thrown out of the app's own code.
      throw Object.assign(new Error("Too Many Requests"), {
        name: "AI_APICallError",
        statusCode: 429,
        isRetryable: true,
        responseHeaders: { "retry-after": "0" }
      });
    }
    return makeSSEChunkResponse([
      { type: "text-start" },
      { type: "text-delta", delta: "Success response." },
      { type: "text-end" },
      { type: "finish" }
    ]);
  }

  setShouldThrow(value: boolean): void {
    this._shouldThrow = value;
  }

  private _rateLimited = false;

  setRateLimited(value: boolean): void {
    this._rateLimited = value;
  }

  callCount(): number {
    return this.onChatMessageCallCount;
  }

  private _onErrorSeen: string[] = [];

  override onError(connectionOrError: unknown, error?: unknown): void {
    const cause = error ?? connectionOrError;
    const message = cause instanceof Error ? cause.message : String(cause);
    this._onErrorSeen.push(message);
    throw new Error(`onError(${message})`);
  }

  async callContinueLastTurn(): Promise<{ requestId: string; status: string }> {
    return this.continueLastTurn();
  }

  /**
   * Drive `continueLastTurn` while `onChatMessage` throws, and report what
   * the caller sees and what the turn left behind.
   */
  async testContinueLastTurnWhileThrowing(): Promise<{
    thrown: string | null;
    onErrorSeen: string[];
    liveRecoveryTurns: number;
    checkpointEntries: number;
    fibers: number;
    abortControllers: number;
    queueIdle: boolean;
  }> {
    await this.persistMessages([
      { id: "u1", role: "user", parts: [{ type: "text", text: "Hello" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "Hi" }] }
    ]);
    this._shouldThrow = true;
    this._onErrorSeen = [];
    let thrown: string | null = null;
    try {
      await this.continueLastTurn();
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    } finally {
      this._shouldThrow = false;
    }
    // The chat module's state once the turn ended: no open turn, no run
    // holding a checkpoint.
    const open = (
      this as unknown as {
        _openChatTurns(): readonly { status: string }[];
      }
    )._openChatTurns();
    return {
      thrown,
      onErrorSeen: [...this._onErrorSeen],
      liveRecoveryTurns: open.length,
      checkpointEntries: this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM cf_agents_task_runs WHERE checkpoint IS NOT NULL
      `[0].n,
      fibers: this.getActiveFibers().length,
      abortControllers: open.filter((run) => run.status === "running").length,
      queueIdle: open.length === 0
    };
  }

  getOnChatMessageCallCount(): number {
    return this.onChatMessageCallCount;
  }

  getPersistedMessages(): Promise<ChatMessage[]> {
    return persistedMessages(this);
  }

  getActiveFibers(): Array<{ id: string; name: string }> {
    return (
      this.sql<{ id: string; name: string }>`
        SELECT run_id AS id, json_extract(input, '$.name') AS name FROM cf_agents_task_runs
      WHERE definition = '__cf_fiber' AND status IN ('pending', 'running')
      ` || []
    );
  }

  getAbortControllerCount(): number {
    return this._openChatTurns().filter((run) => run.status === "running")
      .length;
  }

  async waitForIdleForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }
}

/** An app whose `onStart` waits for a turn of its own. */
export class OnStartTurnAgent extends TestChatAgent {
  override async onStart(): Promise<void> {
    if (this.messages.length > 0) return;
    await this.saveMessages([
      { id: "on-start", role: "user", parts: [{ type: "text", text: "hi" }] }
    ]);
  }

  rolesForTest(): string[] {
    return this.messages.map((message) => message.role);
  }
}

/**
 * An app whose `onStart` takes a while and whose turns need it done: a
 * request replayed after a reset must not run before the app has started.
 */
export class AsyncStartAdmissionAgent extends SlowStreamAgent {
  private _ready = false;

  override async onStart(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 300));
    this._ready = true;
    // Opted in by a test: onStart waits for a turn of its own.
    if (this.ctx.storage.kv.get("onStartTurn") === true) {
      this.ctx.storage.kv.delete("onStartTurn");
      await this.saveMessages((messages) => [
        ...messages,
        { id: "on-start", role: "user", parts: [{ type: "text", text: "hi" }] }
      ]);
    }
  }

  /** The next start's onStart waits for a turn of its own. */
  turnInNextOnStartForTest(): void {
    this.ctx.storage.kv.put("onStartTurn", true);
  }

  override async onChatMessage(
    onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ) {
    if (!this._ready) {
      return new Response("not started", {
        headers: { "Content-Type": "text/plain" }
      });
    }
    return super.onChatMessage(onFinish, options);
  }

  /**
   * Store a user message and the record of the request that stored it, as
   * a reset leaves them when it lands before the request's turn started.
   */
  async seedQueuedRequestForTest(requestId: string): Promise<void> {
    const id = `u-${requestId}`;
    await this.tasks.get(requestId);
    // A request waiting on the chat's lane, as a reset leaves it before it
    // started: its turn run, with the question it stores when it starts.
    const input: ChatTurnInput = {
      trigger: "submit-message",
      questionId: id,
      messages: [
        { id, role: "user", parts: [{ type: "text", text: requestId }] }
      ],
      body: { format: "sse", chunkCount: 3, chunkDelayMs: 10 }
    };
    const now = Date.now();
    this.sql`
      INSERT INTO cf_agents_task_runs
        (run_id, definition, input, status, metadata, idempotency_key, retain,
         attempt, next_at, cancel_requested, created_at, updated_at, lane, seq)
      VALUES
        (${requestId}, ${CHAT_TURN_DEFINITION},
         ${JSON.stringify(input)}, 'pending', NULL,
         NULL, 0, 0, ${now}, 0, ${now}, ${now}, 'chat',
         (SELECT coalesce(MAX(seq), 0) + 1 FROM cf_agents_task_runs
          WHERE lane = 'chat'))
    `;
  }
}

// ── RecoverySlowStreamAgent (SlowStreamAgent with chatRecovery=true) ──

export class RecoverySlowStreamAgent extends SlowStreamAgent {
  override chatRecovery: ChatRecoveryConfig = true;

  getActiveFibers(): Array<{ id: string; name: string }> {
    return (
      this.sql<{ id: string; name: string }>`
        SELECT run_id AS id, json_extract(input, '$.name') AS name FROM cf_agents_task_runs
      WHERE definition = '__cf_fiber' AND status IN ('pending', 'running')
      ` || []
    );
  }
}

function delayWithAbort(ms: number, signal?: AbortSignal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason);

  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function makeDelayedSSEChunkResponse(
  chunks: ReadonlyArray<Record<string, unknown>>,
  delayMs: number,
  signal?: AbortSignal,
  /** Held before the stream ends, so it stays live until released. */
  beforeEnd?: TestGate | null
) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for (const chunk of chunks) {
          // A pause, as a tool that takes its time leaves between steps.
          if (typeof chunk.pauseMs === "number") {
            await delayWithAbort(chunk.pauseMs, signal);
            continue;
          }
          // A gate the test releases: the stream stays open until then.
          if (chunk.gate instanceof TestGate) {
            await chunk.gate.pass();
            continue;
          }
          await delayWithAbort(delayMs, signal);
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
          );
        }
        if (beforeEnd) await beforeEnd.pass();
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (error) {
        if (signal?.aborted) {
          controller.close();
        } else {
          controller.error(error);
        }
      }
    },
    cancel() {}
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream" }
  });
}

type AgentToolInput = {
  prompt: string;
  delayMs?: number;
  chunkDelayMs?: number;
  structured?: boolean;
  /** Echoed by `getAgentToolOutput` as whether it is still a `Date`. */
  probeDate?: Date;
  /** `getAgentToolOutput` returns a value JSON cannot hold. */
  circularOutput?: boolean;
  streamError?: string;
  /** Text streamed (and persisted) before `streamError`'s error chunk. */
  streamErrorText?: string;
  /** Answer in two steps: a tool call and its output, then text. */
  toolThenText?: boolean;
  /** Report a milestone this long into the reply. */
  milestoneAfterMs?: number;
};

const FACET_OOM_TEST_TASK_NAME = "__cf_test_facetRecoveryOom";
const FACET_SLOW_OOM_TEST_TASK_NAME = "__cf_test_facetRecoverySlowOom";

export class AIChatAgentToolChild extends AIChatAgent<Env> {
  /**
   * Released agent-tool rows this sub-agent kept on an earlier version,
   * carried as it starts: the run as a parent reads it, and the tables.
   */
  async carryReleasedRowsInFacetForTest(): Promise<{
    status: string | undefined;
    tablesLeft: string[];
    rowsLeft: number;
  }> {
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_ai_chat_agent_tool_runs (
        run_id TEXT PRIMARY KEY, request_id TEXT, status TEXT NOT NULL,
        input_json TEXT, output_json TEXT, summary TEXT, error_message TEXT,
        started_at INTEGER NOT NULL, completed_at INTEGER,
        progress_json TEXT, last_signal_at INTEGER, event_delivery TEXT
      )
    `;
    this
      .sql`CREATE INDEX IF NOT EXISTS idx_ai_chat_agent_tool_request_id ON cf_ai_chat_agent_tool_runs(request_id)`;
    this.sql`
      INSERT INTO cf_ai_chat_agent_tool_runs (run_id, request_id, status, summary, started_at, completed_at)
      VALUES ('facet-done', 'req-facet-done', 'completed', 'done', ${Date.now()}, ${Date.now()})
    `;
    await this["_released"].carryForwardAgentToolChildRuns();
    const tablesLeft = this.sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name = 'cf_ai_chat_agent_tool_runs'
    `.map((row) => row.name);
    const rowsLeft =
      this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM cf_ai_chat_agent_tool_runs
      `[0]?.n ?? 0;
    return {
      status: (await this.inspectAgentToolRun("facet-done"))?.status,
      tablesLeft,
      rowsLeft
    };
  }

  constructor(ctx: AgentContext, env: Env) {
    super(ctx, env);
    // Test-only routed Task definition that deterministically reaches the
    // root alarm's memory-limit breaker, mirroring the exact reset error
    // text `isDurableObjectMemoryLimitReset` matches on. Sleeps first: a
    // freshly accepted run is due immediately, and its first (uncontrolled-
    // timing) natural dispatch must not race the test's own explicit
    // strike-seeding — the sleep parks it safely regardless of when that
    // dispatch happens. Only a caller that forces the run due a second time
    // (past the journaled sleep) reaches the throw.
    this.tasks.register(FACET_OOM_TEST_TASK_NAME, async (_input, step) => {
      await step.sleep("armed", "1 hour");
      throw new Error(
        "Durable Object's isolate exceeded its memory limit and was reset."
      );
    });
    // Twin of the above, but genuinely slow (not suspended) past the
    // dispatch budget once armed, so the routed dispatch budget race on
    // the root actually detaches before this throws — exercising root's
    // own tracking of the still-pending call, not just the local path.
    this.tasks.register(FACET_SLOW_OOM_TEST_TASK_NAME, async (_input, step) => {
      await step.sleep("armed", "1 hour");
      await new Promise((resolve) => setTimeout(resolve, 6_500));
      throw new Error(
        "Durable Object's isolate exceeded its memory limit and was reset."
      );
    });
  }

  /** Reset this agent's isolate, as an eviction does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /** Create the pre-capability chat stream tables with one stream in them. */
  /** Old request-context rows, as an earlier release kept them, and no session value. */
  async seedLegacyRequestContextForTest(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cf_ai_chat_request_context (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    );
    sql.exec(
      "INSERT OR REPLACE INTO cf_ai_chat_request_context (key, value) VALUES ('lastBody', ?)",
      JSON.stringify({ theme: "dark" })
    );
    await this.sessions
      .session()
      .internal_setConfig("transcript:chat:request", null);
    // The key that release writes at each of its starts.
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
  }

  /** Whether the old request-context table is left, the rows in it, and the stored value. */
  async legacyRequestContextForTest(): Promise<{
    tableLeft: boolean;
    rowsLeft: number;
    stored: string | null;
  }> {
    await untilRequestContextCarried(this.ctx.storage);
    const sql = this.ctx.storage.sql;
    const tableLeft =
      sql
        .exec(
          "SELECT name FROM sqlite_master WHERE name = 'cf_ai_chat_request_context'"
        )
        .toArray().length > 0;
    return {
      tableLeft,
      rowsLeft: tableLeft
        ? sql.exec("SELECT 1 FROM cf_ai_chat_request_context").toArray().length
        : 0,
      stored: await this.sessions
        .session()
        .internal_config("transcript:chat:request")
    };
  }

  seedLegacyChatTablesForTest(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE cf_ai_chat_stream_metadata (id TEXT PRIMARY KEY, request_id TEXT, status TEXT, created_at INTEGER, completed_at INTEGER)"
    );
    sql.exec(
      "CREATE TABLE cf_ai_chat_stream_chunks (id TEXT PRIMARY KEY, stream_id TEXT, body TEXT, chunk_index INTEGER, created_at INTEGER)"
    );
    sql.exec(
      "CREATE INDEX idx_legacy_chat_chunks ON cf_ai_chat_stream_chunks(stream_id, chunk_index)"
    );
    sql.exec(
      "INSERT INTO cf_ai_chat_stream_metadata VALUES ('legacy-stream', 'legacy-req', 'completed', ?, ?)",
      Date.now(),
      Date.now()
    );
    sql.exec(
      "INSERT INTO cf_ai_chat_stream_chunks VALUES ('c1', 'legacy-stream', '{\"type\":\"text\"}', 0, ?)",
      Date.now()
    );
  }

  /**
   * The pre-capability chat stream tables that still exist, the rows left
   * in them, and the chunks of the seeded stream now in Streams.
   */
  legacyChatTablesForTest(): {
    tables: string[];
    rowsLeft: number;
    importedChunks: number;
  } {
    const sql = this.ctx.storage.sql;
    const tables = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cf_ai_chat_stream_%' ORDER BY name"
      )
      .toArray()
      .map((row) => row.name);
    let rowsLeft = 0;
    for (const table of tables) {
      rowsLeft += sql.exec(`SELECT 1 FROM ${table}`).toArray().length;
    }
    return {
      tables,
      rowsLeft,
      importedChunks:
        this["_released"].streams.getStreamChunks("legacy-stream").length
    };
  }

  /**
   * Seed one active incident and its routed recovery Task run, mirrored as
   * one wake job on the root's queue, and wait for its natural first
   * dispatch to safely park it (`waiting`, per the definitions above).
   * Returns the run ID so the caller can locate that mirror on the root's
   * own queue and force it due again to arm the OOM throw.
   */
  async seedFacetRecoveryOomForTest(
    incidentId: string,
    definition: string = FACET_OOM_TEST_TASK_NAME
  ): Promise<string> {
    const now = Date.now();
    await this.ctx.storage.put(
      `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`,
      {
        incidentId,
        requestId: incidentId,
        recoveryRootRequestId: incidentId,
        recoveryKind: "continue",
        attempt: 1,
        maxAttempts: 10,
        status: "scheduled",
        firstSeenAt: now,
        lastAttemptAt: now
      }
    );
    const receipt = await this.tasks.run(
      definition,
      { incidentId },
      { retain: false, start: "alarm" }
    );
    for (let i = 0; i < 50; i++) {
      const run = await this.tasks.get(receipt.runId);
      if (run?.status === "pending" && run.waitReason !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return receipt.runId;
  }

  /** Force this facet's own run row due now, past its journaled sleep. */
  /**
   * Move one Task run's wake in this sub-agent's own queue (due now by
   * default), optionally with banked memory-limit strikes, and tell the
   * root, as any queue change does.
   */
  async dueTaskForTest(
    runId: string,
    time = Date.now() - 1_000,
    strikes?: number
  ): Promise<void> {
    this.sql`
      UPDATE cf_agents_jobs SET time = ${time}
      WHERE capability = 'tasks' AND json_extract(payload, '$.runId') = ${runId}
    `;
    if (strikes !== undefined) {
      await this.ctx.storage.put("cf_agents:oom_alarm_strikes", strikes);
    }
    await this.lifecycle.rearmAlarm();
  }

  taskWakeTimeForTest(runId: string): number | null {
    return (
      this.sql<{ time: number }>`
        SELECT time FROM cf_agents_jobs
        WHERE capability = 'tasks' AND json_extract(payload, '$.runId') = ${runId}
      `[0]?.time ?? null
    );
  }

  async oomStrikesForTest(): Promise<number | null> {
    return (
      (await this.ctx.storage.get<number>("cf_agents:oom_alarm_strikes")) ??
      null
    );
  }

  async armFacetRecoveryOomForTest(runId: string): Promise<void> {
    const now = Date.now();
    // The run row's own deadline AND its journaled sleep step's deadline
    // both gate replay: forcing only the run row due replays straight into
    // the still-not-due sleep step, which just re-suspends for another
    // hour unchanged.
    this.sql`
      UPDATE cf_agents_task_runs SET next_at = ${now} WHERE run_id = ${runId}
    `;
    this.sql`
      UPDATE cf_agents_task_steps SET next_at = ${now}
      WHERE run_id = ${runId} AND step_name = 'armed'
    `;
  }

  /** This facet's own run row state, to check a routed strike reached it. */
  getFacetRecoveryOomRunStateForTest(runId: string): {
    status: string;
    generation: string | null;
    next_at: number | null;
  } | null {
    const rows = this.sql<{
      status: string;
      generation: string | null;
      next_at: number | null;
    }>`
      SELECT status, generation, next_at FROM cf_agents_task_runs
      WHERE run_id = ${runId}
    `;
    return rows[0] ?? null;
  }

  /** Read the persisted status of a test recovery incident. */
  async facetRecoveryIncidentStatusForTest(
    incidentId: string
  ): Promise<string | null> {
    const incident = await this.ctx.storage.get<{ status: string }>(
      `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`
    );
    return incident?.status ?? null;
  }

  /** Leave an interrupted turn on this facet (see `insertInterruptedTurnForTest`). */
  async insertInterruptedFiber(
    name: string,
    snapshot?: unknown
  ): Promise<void> {
    await insertInterruptedTurnForTest(this, this.ctx.storage, name, snapshot);
  }

  /** Replay this facet's interrupted turns, as a wake does. */
  async triggerFiberRecovery(): Promise<void> {
    await recoverInterruptedTurnsForTest(this);
  }

  /**
   * Once this facet's chat lane has no open run: the stored transcript and
   * how many chat-turn runs an earlier version's definitions still hold.
   */
  async carriedTurnForTest(): Promise<{
    roles: string[];
    lastText: string;
    releasedRuns: number;
  }> {
    const open = () =>
      this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_task_runs
        WHERE lane = 'chat' AND status IN ('pending', 'running')
      `[0]?.count ?? 0;
    const deadline = Date.now() + 10_000;
    while (open() > 0) {
      if (Date.now() > deadline)
        throw new Error("the carried turn never ended");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const last = this.messages.at(-1);
    return {
      roles: this.messages.map((message) => message.role),
      lastText: (last?.parts ?? [])
        .map((part) => (part.type === "text" ? part.text : ""))
        .join(""),
      releasedRuns:
        this.sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM cf_agents_task_runs
          WHERE definition IN ('__cf_internal_chat_turn', '__cf_internal_chat_recovery')
            AND status IN ('pending', 'running')
        `[0]?.count ?? 0
    };
  }

  override formatAgentToolInput(
    input: AgentToolInput,
    request: { runId: string }
  ): ChatMessage {
    return {
      id: `tool-input-${request.runId}`,
      role: "user",
      parts: [{ type: "text", text: input.prompt }]
    };
  }

  protected override getAgentToolOutput(
    request: { runId: string; input: AgentToolInput },
    messagesAfterStart: readonly ChatMessage[]
  ): unknown {
    if (request.input.circularOutput) {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      return circular;
    }
    if (request.input.probeDate !== undefined) {
      return { inputIsDate: request.input.probeDate instanceof Date };
    }
    if (request.input.structured) {
      return {
        handledPrompt: request.input.prompt,
        messageCount: messagesAfterStart.length
      };
    }
    return super.getAgentToolOutput(request, messagesAfterStart);
  }

  protected override getAgentToolSummary(
    request: { runId: string; input: AgentToolInput },
    output: unknown,
    messagesAfterStart: readonly ChatMessage[]
  ): string {
    if (request.input.structured) {
      return `structured:${request.input.prompt}`;
    }
    return super.getAgentToolSummary(request, output, messagesAfterStart);
  }

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions
  ) {
    const input = options?.body?.agentToolInput as AgentToolInput | undefined;
    const lastUser = [...this.messages]
      .reverse()
      .find((message) => message.role === "user");
    const prompt =
      lastUser?.parts
        .filter(
          (part): part is { type: "text"; text: string } => part.type === "text"
        )
        .map((part) => part.text)
        .join("") ?? "";

    this._chatCallsForTest.push(prompt);
    this._turnStoresForTest.push(this._turnStoreCountsForTest());
    const bodyText = `AIChat child handled: ${prompt}`;
    await delayWithAbort(Number(input?.delayMs ?? 0), options?.abortSignal);
    if (input?.milestoneAfterMs !== undefined) {
      setTimeout(() => {
        // Progress (transient), then a milestone (kept).
        void this.reportProgress({ message: "looking" });
        void this.reportProgress({ milestone: "found", data: { n: 1 } });
      }, input.milestoneAfterMs);
    }
    if (input?.toolThenText) {
      return makeDelayedSSEChunkResponse(
        [
          { type: "start-step" },
          {
            type: "tool-input-available",
            toolCallId: "lookup-1",
            toolName: "lookup",
            input: { q: prompt }
          },
          {
            type: "tool-output-available",
            toolCallId: "lookup-1",
            output: { found: true }
          },
          { type: "finish-step" },
          { pauseMs: 1500 },
          { type: "start-step" },
          { type: "text-start" },
          { type: "text-delta", delta: bodyText },
          { type: "text-end" },
          { type: "finish-step" },
          { type: "finish" }
        ],
        Number(input?.chunkDelayMs ?? 0),
        options?.abortSignal
      );
    }
    if (input?.streamError) {
      return makeDelayedSSEChunkResponse(
        [
          ...(input.streamErrorText
            ? [
                { type: "text-start" },
                { type: "text-delta", delta: input.streamErrorText },
                { type: "text-end" }
              ]
            : []),
          { type: "error", errorText: input.streamError }
        ],
        Number(input?.chunkDelayMs ?? 0),
        options?.abortSignal
      );
    }

    return makeDelayedSSEChunkResponse(
      [
        { type: "text-start" },
        { type: "text-delta", delta: bodyText.slice(0, 22) },
        { type: "text-delta", delta: bodyText.slice(22) },
        { type: "text-end" },
        { type: "finish" }
      ],
      Number(input?.chunkDelayMs ?? 0),
      options?.abortSignal,
      this._injectionHold
    );
  }

  listMessagesForTest(): ChatMessage[] {
    return this.messages;
  }

  /** The prompt of every `onChatMessage` call, in order. */
  private _chatCallsForTest: string[] = [];

  /** Where each running turn was stored, read inside `onChatMessage`. */
  private _turnStoresForTest: Array<{ taskRuns: number; fibers: number }> = [];

  private _turnStoreCountsForTest(): { taskRuns: number; fibers: number } {
    const taskRuns = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM cf_agents_task_runs
      WHERE definition = ${CHAT_TURN_DEFINITION}
        AND status IN ('pending', 'running')
    `;
    const fibers = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM cf_agents_task_runs
      WHERE definition IN ('__cf_fiber', '__cf_managed_fiber')
        AND status IN ('pending', 'running')
    `;
    return {
      taskRuns: taskRuns[0]?.count ?? 0,
      fibers: fibers[0]?.count ?? 0
    };
  }

  /** Chat-turn recoveries this facet ran, by request id. */
  private _turnRecoveriesForTest: string[] = [];

  /** Leave a chat-turn Task run whose isolate died (no live closure). */
  async seedOrphanChatTurnRunForTest(requestId: string): Promise<string> {
    const self = this["_released"];
    const original = self.recoverTurn.bind(self);
    self.recoverTurn = async (turn) => {
      this._turnRecoveriesForTest.push(turn.requestId);
      return original(turn);
    };
    const receipt = await this.tasks.run(
      AIChatAgent.CHAT_FIBER_NAME,
      { requestId, continuation: false, nonce: `gone-${requestId}` },
      { metadata: { requestId }, start: "alarm" }
    );
    return receipt.runId;
  }

  getTurnRecoveriesForTest(): string[] {
    return this._turnRecoveriesForTest;
  }

  /**
   * Turn a seeded chat-turn run into one whose attempt was running when the
   * isolate died: claimed under a generation no isolate holds, with its claim
   * deadline (the only durable wake) a full claim window out.
   */
  markRunInterruptedForTest(runId: string, deadline: number): void {
    this.sql`
      UPDATE cf_agents_task_runs
      SET status = 'running', generation = 'dead-isolate', attempt = 1,
          next_at = ${deadline}
      WHERE run_id = ${runId}
    `;
  }

  getTaskRunStateForTest(runId: string): string | null {
    return (
      this.sql<{ status: string }>`
        SELECT status FROM cf_agents_task_runs WHERE run_id = ${runId}
      `[0]?.status ?? null
    );
  }

  getTurnStoresForTest(): Array<{ taskRuns: number; fibers: number }> {
    return this._turnStoresForTest;
  }

  private async _waitForRunTerminalForTest(
    runId: string
  ): Promise<AgentToolRunInspection | null> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const inspection = await this.inspectAgentToolRun(runId);
      if (
        (inspection && inspection.status !== "running") ||
        Date.now() > deadline
      ) {
        return inspection;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Resolve once no run's lifecycle is left in this isolate. */
  private async _waitForRunsSettledForTest(): Promise<void> {
    await this.waitUntilStable({ pendingInteraction: () => false });
  }

  private _userTextsForTest(): string[] {
    return this.messages
      .filter((message) => message.role === "user")
      .map((message) =>
        message.parts
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
      );
  }

  /** The output hook of a run started here gets the input as it was passed. */
  async runWithDateInputForTest(): Promise<unknown> {
    const runId = crypto.randomUUID();
    await this.startAgentToolRun(
      { prompt: "typed input", probeDate: new Date(0) },
      { runId }
    );
    return (await this._waitForRunTerminalForTest(runId))?.output;
  }

  /** A run whose output hook returns a value JSON cannot hold. */
  async runWithCircularOutputForTest(): Promise<{
    status: string | undefined;
    output: unknown;
  }> {
    const runId = crypto.randomUUID();
    await this.startAgentToolRun(
      { prompt: "circular output", circularOutput: true },
      { runId }
    );
    const inspection = await this._waitForRunTerminalForTest(runId);
    return { status: inspection?.status, output: inspection?.output };
  }

  /** A chat reset lands while the run's reply streams. */
  async resetWhileRunStreamsForTest(): Promise<AgentToolRunInspection | null> {
    const runId = crypto.randomUUID();
    await this.startAgentToolRun(
      { prompt: "reset probe", chunkDelayMs: 60 },
      { runId }
    );
    await this._waitForLiveTurnForTest(runId);
    this.resetTurnState();
    return this._waitForRunTerminalForTest(runId);
  }

  /**
   * A run is cancelled while its turn waits in the queue behind another
   * run's turn, optionally followed by a chat reset.
   */
  async cancelQueuedRunForTest(thenReset: boolean): Promise<{
    queued: AgentToolRunInspection | null;
    userTexts: string[];
    chatCalls: string[];
  }> {
    const first = crypto.randomUUID();
    const queued = crypto.randomUUID();
    await this.startAgentToolRun(
      { prompt: "first run", delayMs: 150 },
      { runId: first }
    );
    const deadline = Date.now() + 2000;
    while (!this._chatCallsForTest.includes("first run")) {
      if (Date.now() > deadline) throw new Error("first run never started");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await this.startAgentToolRun({ prompt: "queued run" }, { runId: queued });
    await this.cancelAgentToolRun(queued, "stop");
    if (thenReset) this.resetTurnState();
    await this._waitForRunsSettledForTest();
    return {
      queued: await this.inspectAgentToolRun(queued),
      userTexts: this._userTextsForTest(),
      chatCalls: [...this._chatCallsForTest]
    };
  }

  /**
   * A run started with the parent's signal is stopped through that signal
   * while its turn waits in the queue behind another run's turn.
   */
  async signalCancelsQueuedRunForTest(): Promise<{
    atAbort: AgentToolRunInspection | null;
    userTexts: string[];
    chatCalls: string[];
  }> {
    const first = crypto.randomUUID();
    const queued = crypto.randomUUID();
    await this.startAgentToolRun(
      { prompt: "first run", delayMs: 150 },
      { runId: first }
    );
    const deadline = Date.now() + 2000;
    while (!this._chatCallsForTest.includes("first run")) {
      if (Date.now() > deadline) throw new Error("first run never started");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const parent = new AbortController();
    await this.startAgentToolRun(
      { prompt: "queued run" },
      { runId: queued, signal: parent.signal }
    );
    parent.abort(new Error("parent stopped"));
    // Read while the first run still holds the queue.
    const atAbort = await this.inspectAgentToolRun(queued);
    await this._waitForRunsSettledForTest();
    return {
      atAbort,
      userTexts: this._userTextsForTest(),
      chatCalls: [...this._chatCallsForTest]
    };
  }

  /**
   * Three runs started together on one agent. Each turn must run with its
   * own run's input as body, and a run still waiting in the queue must not
   * change the stored request context of the turn that is running.
   */
  async queuedRunsKeepTheirOwnBodyForTest(): Promise<{
    storedWhileQueued: unknown;
    second: { status: string | undefined; error: string | undefined };
  }> {
    await this.startAgentToolRun(
      { prompt: "a", delayMs: 150 },
      { runId: "body-a" }
    );
    const deadline = Date.now() + 2000;
    while (!this._chatCallsForTest.includes("a")) {
      if (Date.now() > deadline) throw new Error("first run never started");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await this.startAgentToolRun(
      { prompt: "b", streamError: "boom" },
      { runId: "body-b" }
    );
    await this.startAgentToolRun({ prompt: "c" }, { runId: "body-c" });
    // Both runs are queued by now; the first is still running.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const storedWhileQueued = (
      this._lastBody as { agentToolInput?: { prompt?: string } } | undefined
    )?.agentToolInput?.prompt;
    await this._waitForRunsSettledForTest();
    const second = await this.inspectAgentToolRun("body-b");
    return {
      storedWhileQueued,
      second: { status: second?.status, error: second?.error }
    };
  }

  /** A cancel for a run that already finished must not touch other turns. */
  async cancelFinishedRunForTest(): Promise<{
    status: string | undefined;
    after: string | undefined;
    nextTurn: string;
  }> {
    const runId = crypto.randomUUID();
    await this.startAgentToolRun({ prompt: "quick run" }, { runId });
    const finished = await this._waitForRunTerminalForTest(runId);
    await this._waitForRunsSettledForTest();
    await this.cancelAgentToolRun(runId, "late cancel");
    // The cancel names the run's own turn only: the next turn runs.
    const next = await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "after the late cancel" }]
      }
    ]);
    return {
      status: finished?.status,
      after: (await this.inspectAgentToolRun(runId))?.status,
      nextTurn: next.status
    };
  }

  private _attachRaceInjection: { runId: string; body: string } | null = null;

  /**
   * #1589: arm a one-shot chunk injection that fires from inside
   * `getAgentToolChunks` — i.e. AFTER the stored snapshot is read but (in the
   * buggy ordering) BEFORE `tailAgentToolRun` attaches its live forwarder. This
   * deterministically reproduces the drain↔register window a network-paced
   * proxied remote stream hits constantly.
   */
  armAttachRaceInjectionForTest(runId: string, body: string): void {
    this._attachRaceInjection = { runId, body };
    this._injectionHold = new TestGate();
  }

  /**
   * Keeps the child's reply live (before its end) until an armed injection
   * has landed: a reply that ended first would have closed the parent's
   * tail, and the injected frames would reach no one.
   */
  private _injectionHold: TestGate | null = null;

  private _releaseInjectionHold(): void {
    this._injectionHold?.release();
    this._injectionHold = null;
  }

  /** From the test, however it ends: an injection that never landed. */
  releaseInjectionHoldForTest(): void {
    this._releaseInjectionHold();
  }

  private _progressInjection: {
    runId: string;
    progressBody: string;
    milestoneBody: string;
  } | null = null;

  /**
   * Arm a one-shot injection of NON-stored progress + milestone frames (the
   * `reportProgress` wire shape) that fire from inside `getAgentToolChunks`,
   * i.e. while the parent is still in the stored-replay → live-forwarding
   * handoff. Unlike a streamed chunk these are broadcast-only — they carry no
   * stored `chunk_index`, so they rely on the in-memory live sequence counter
   * to be forwarded. Guards that they survive the handoff and reach the parent.
   */
  armProgressInjectionForTest(
    runId: string,
    progressBody: string,
    milestoneBody: string
  ): void {
    this._progressInjection = { runId, progressBody, milestoneBody };
    this._injectionHold = new TestGate();
  }

  /**
   * Bounded-poll until the live child turn has registered its request id and
   * resumable stream id, so a test injection attributes (and, for a stored
   * chunk, persists) exactly like a real streamed chunk. Returns null if the
   * turn never came up within the window.
   */
  private async _waitForLiveTurnForTest(
    runId: string
  ): Promise<{ requestId: string; streamId: string }> {
    // A bound for a slow machine, not an ordering: the turn comes up once
    // the child's model call starts.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const requestId = `agent-tool:${runId}`;
      {
        // The chat module's stream of the run's turn, once it is open.
        const streamId = chatTurnStreamId(requestId);
        if (this.streams.__DO_NOT_USE_WILL_BREAK__sync().getStream(streamId)) {
          return { requestId, streamId };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Injecting nothing would let the test pass without its race.
    throw new Error(`The live child turn of ${runId} never came up`);
  }

  override async getAgentToolChunks(
    runId: string,
    options?: { afterSequence?: number }
  ): Promise<AgentToolStoredChunk[]> {
    const chunks = await super.getAgentToolChunks(runId, options);
    await this._fireArmedInjectionForTest(runId);
    return chunks;
  }

  /**
   * The parent follows the run through its tail: an armed injection lands
   * once the tail is attached, while the reply is still live.
   */
  override async tailAgentToolRun(
    runId: string,
    options?: { afterSequence?: number; signal?: AbortSignal }
  ): Promise<ReadableStream<AgentToolStoredChunk>> {
    const tail = await super.tailAgentToolRun(runId, options);
    void this._fireArmedInjectionForTest(runId);
    return tail;
  }

  private async _fireArmedInjectionForTest(runId: string): Promise<void> {
    const race = this._attachRaceInjection;
    if (race && race.runId === runId) {
      this._attachRaceInjection = null;
      // Land a STORED + broadcast chunk in the drain↔register window. This runs
      // INSIDE getAgentToolChunks, i.e. before tailAgentToolRun's post-drain
      // forwarder registration in the buggy ordering, so it faithfully lands in
      // the attach window. With the #1589 fix the forwarder is already attached,
      // so the chunk is buffered and replayed in order instead of being dropped.
      const live = await this._waitForLiveTurnForTest(runId);
      await storeTurnStreamChunk(this, live.streamId, race.body);
      this["_frames"].broadcast({
        body: race.body,
        done: false,
        id: live.requestId,
        type: MessageType.CF_AGENT_USE_CHAT_RESPONSE
      });
      this._releaseInjectionHold();
    }

    const progress = this._progressInjection;
    if (progress && progress.runId === runId) {
      this._progressInjection = null;
      // Land NON-stored progress + milestone frames in the same window. These
      // are broadcast-only (exactly like `reportProgress`): they carry no
      // stored chunk_index, so they depend on the in-memory live sequence to be
      // forwarded. Sourcing the forward sequence from the stored chunk count
      // would collide them with the last stored chunk and the tail's high-water
      // dedupe would silently drop them — the regression this guards against.
      // `reportProgress` puts its frames on the run's live reply.
      const live = await this._waitForLiveTurnForTest(runId);
      await storeTurnStreamChunk(this, live.streamId, progress.progressBody);
      await storeTurnStreamChunk(this, live.streamId, progress.milestoneBody);
      this._releaseInjectionHold();
    }
  }

  /**
   * #1575: broadcast a chat error frame whose request id belongs to no
   * agent-tool run, simulating an unrelated turn failing on this agent
   * while a run is being tailed.
   */
  broadcastUnrelatedErrorForTest(requestId: string): void {
    this.broadcast(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_RESPONSE,
        id: requestId,
        error: true,
        done: false,
        body: "unrelated turn failure"
      })
    );
  }
}

export class StuckAgentToolChild extends Agent<Env> {
  override async _cf_initAsFacet(
    _name: string,
    _parentPath: ReadonlyArray<{ className: string; name: string }> = [],
    _identityName = _name
  ): Promise<void> {
    await new Promise<void>(() => {
      // Intentionally never resolves: simulates a child facet wedged in startup.
    });
  }

  async startAgentToolRun(): Promise<AgentToolRunInspection> {
    throw new Error("stuck child should never start");
  }

  async cancelAgentToolRun(): Promise<void> {}

  async inspectAgentToolRun(): Promise<AgentToolRunInspection | null> {
    throw new Error("stuck child should never be inspected");
  }

  async getAgentToolChunks(): Promise<AgentToolStoredChunk[]> {
    return [];
  }
}

type AgentToolFinishForTest = {
  run: AgentToolRunInfo;
  result: AgentToolLifecycleResult;
};

export class AIChatAgentToolParent extends Agent<Env> {
  /** A sub-agent that kept released agent-tool rows carries them. */
  async childFacetCarryForTest() {
    const child = await this.subAgent(
      AIChatAgentToolChild,
      `facet-carry-${crypto.randomUUID()}`
    );
    return child.carryReleasedRowsInFacetForTest();
  }

  async seedChildLegacyRequestContextForTest(childName: string): Promise<void> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    await child.seedLegacyRequestContextForTest();
  }

  async childLegacyRequestContextForTest(childName: string): Promise<{
    tableLeft: boolean;
    rowsLeft: number;
    stored: string | null;
  }> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    return child.legacyRequestContextForTest();
  }

  async seedChildLegacyChatTablesForTest(childName: string): Promise<void> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    await child.seedLegacyChatTablesForTest();
  }

  async childLegacyChatTablesForTest(
    childName: string
  ): Promise<{ tables: string[]; rowsLeft: number; importedChunks: number }> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    return child.legacyChatTablesForTest();
  }

  /** Reset one sub-agent's isolate, as its root's reset does. */
  async resetChildForTest(childName: string): Promise<void> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    await child.resetIsolateForTest().catch(() => {});
  }

  private events: AgentToolEventMessage[] = [];
  private finishes: AgentToolFinishForTest[] = [];
  private finishRunIdsToThrow = new Set<string>();
  private lifecycleOrder: string[] = [];

  /**
   * Drive the root alarm straight to sealing for one routed child recovery
   * row. The root is deliberately a plain Agent: only the child owns the
   * active chat-recovery incident and terminal policy.
   */
  async driveFacetRecoveryOomSealForTest(
    executing: { childName: string; incidentId: string },
    pending: { childName: string; incidentId: string }
  ): Promise<string[]> {
    const pendingChild = await this.subAgent(
      AIChatAgentToolChild,
      pending.childName
    );
    const pendingRunId = await pendingChild.seedFacetRecoveryOomForTest(
      pending.incidentId
    );
    const executingChild = await this.subAgent(
      AIChatAgentToolChild,
      executing.childName
    );
    const executingRunId = await executingChild.seedFacetRecoveryOomForTest(
      executing.incidentId
    );
    // Both runs safely parked themselves (waiting, ~1h out) on their own
    // uncontrolled first dispatch; force only the executing one due again,
    // past its journaled sleep, so this alarm cycle drives it and leaves
    // the pending one untouched.
    await executingChild.armFacetRecoveryOomForTest(executingRunId);
    // The run and its breaker live in the sub-agent; two strikes banked.
    await executingChild.dueTaskForTest(executingRunId, undefined, 2);
    await this.alarm();
    return [executingRunId, pendingRunId];
  }

  /**
   * Drive the root alarm to a single (non-sealing) memory-limit strike on
   * one routed child recovery run. Returns the run ID; the breaker's
   * deferred isolate reset means the caller should read the resulting
   * claim state through a fresh stub, not this same invocation.
   */
  async driveFacetRecoveryOomBackoffForTest(executing: {
    childName: string;
    incidentId: string;
  }): Promise<string> {
    const child = await this.subAgent(
      AIChatAgentToolChild,
      executing.childName
    );
    const runId = await child.seedFacetRecoveryOomForTest(executing.incidentId);
    await child.armFacetRecoveryOomForTest(runId);
    // One strike under the 3-strike seal threshold (#1825): the breaker
    // backs off without sealing.
    await child.dueTaskForTest(runId, undefined, 0);
    await this.alarm();
    return runId;
  }

  /**
   * Drive the root alarm to dispatch a routed run whose failure takes
   * longer than the five-second dispatch budget, sealing on it. Root's
   * own budget wins the race well before the facet throws, so this
   * returns once root has detached — the caller must wait out the
   * remaining delay (through a fresh stub) before checking the seal
   * actually landed.
   */
  async driveFacetRecoverySlowOomSealForTest(executing: {
    childName: string;
    incidentId: string;
  }): Promise<string> {
    const child = await this.subAgent(
      AIChatAgentToolChild,
      executing.childName
    );
    const runId = await child.seedFacetRecoveryOomForTest(
      executing.incidentId,
      "__cf_test_facetRecoverySlowOom"
    );
    await child.armFacetRecoveryOomForTest(runId);
    // Two strikes already banked: the slow run's eventual (delayed)
    // failure is the third, sealing strike (#1825).
    await child.dueTaskForTest(runId, undefined, 2);
    await this.alarm();
    return runId;
  }

  /** This facet's own run row state, read through the parent by name. */
  async facetRecoveryOomRunStateForTest(
    childName: string,
    runId: string
  ): Promise<{
    status: string;
    generation: string | null;
    next_at: number | null;
  } | null> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    return child.getFacetRecoveryOomRunStateForTest(runId);
  }

  /** Whether a routed Task run still has a wake job mirrored on this root. */
  /** Whether a sub-agent still holds a wake for one of its Task runs. */
  async childHasTaskWakeForTest(
    childName: string,
    runId: string
  ): Promise<boolean> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    return (await child.taskWakeTimeForTest(runId)) !== null;
  }

  /** Read a child facet's durable recovery incident after root sealing. */
  async facetRecoveryIncidentStatusForTest(
    childName: string,
    incidentId: string
  ): Promise<string | null> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    return child.facetRecoveryIncidentStatusForTest(incidentId);
  }

  /**
   * A sub-agent holds a chat turn an earlier version left cut off (its
   * fiber row). Replay it, as a wake does, and report the turn once its
   * lane is empty.
   */
  async carryReleasedTurnInFacetForTest(childName: string): Promise<{
    roles: string[];
    lastText: string;
    releasedRuns: number;
  }> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    // A reply to continue: the carried turn continues the latest reply.
    await child.persistMessages([
      { id: "u-facet", role: "user", parts: [{ type: "text", text: "Hi" }] },
      {
        id: "a-facet",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }]
      }
    ]);
    await child.insertInterruptedFiber("__cf_internal_chat_turn:req-facet");
    await child.triggerFiberRecovery();
    return child.carriedTurnForTest();
  }

  override broadcast(
    msg: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): void {
    if (typeof msg === "string") {
      try {
        const parsed = JSON.parse(msg) as AgentToolEventMessage;
        if (parsed.type === "agent-tool-event") {
          this.events.push(parsed);
        }
      } catch {
        // Ignore non-agent-tool frames.
      }
    }
    super.broadcast(msg, without);
  }

  override async onAgentToolFinish(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): Promise<void> {
    this.finishes.push({ run, result });
    this.lifecycleOrder.push(`finish:${run.runId}`);
    if (this.finishRunIdsToThrow.has(run.runId)) {
      throw new Error(`finish failed for ${run.runId}`);
    }
  }

  /**
   * Leave a facet chat turn interrupted the way a root reset leaves it: the
   * run claimed on the facet, and this root's mirror of its wake a full
   * claim window out. Returns the run id.
   */
  async seedInterruptedFacetTurnForTest(childName: string): Promise<string> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    const runId = await child.seedOrphanChatTurnRunForTest("req-root-reset");
    const deadline = Date.now() + 330_000;
    await child.markRunInterruptedForTest(runId, deadline);
    await child.dueTaskForTest(runId, deadline);
    // Let a drive the child's report started finish first: a drive cut off
    // by the reset would hold the wake back as a crashed one.
    await this.facetDrivesSettledForTest();
    // A root reset takes its facets down with it.
    await child.resetIsolateForTest().catch(() => {});
    return runId;
  }

  /** Wait until no drive of a sub-agent from this root is unreplied. */
  async facetDrivesSettledForTest(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const open = [
        ...this.ctx.storage.kv.list({ prefix: "cf_agents:facet_drives:" })
      ];
      if (open.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("A drive of a sub-agent is still unreplied after 2 s");
  }

  /** A sub-agent's alarm memory-limit strike count, or null when none. */
  async childOomStrikesForTest(childName: string): Promise<number | null> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    return child.oomStrikesForTest();
  }

  /**
   * The root's wake for one sub-agent, read from the root alone (a call to
   * the sub-agent would start it).
   */
  facetWakeTimeForTest(childName: string): number | null {
    return (
      this.sql<{ time: number }>`
        SELECT time FROM cf_agents_jobs
        WHERE substr(id, 1, 6) = 'facet:'
          AND substr(id, -length(${`/AIChatAgentToolChild:${encodeURIComponent(childName)}`})) = ${`/AIChatAgentToolChild:${encodeURIComponent(childName)}`}
      `[0]?.time ?? null
    );
  }

  async facetRunStateForTest(
    childName: string,
    runId: string
  ): Promise<string | null> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    return child.getTaskRunStateForTest(runId);
  }

  /** Replay an interrupted facet chat turn from the root's alarm. */
  async facetOrphanTurnReplayForTest(childName: string): Promise<{
    mirrored: number;
    recoveries: string[];
    state: string | null;
  }> {
    const child = await this.subAgent(AIChatAgentToolChild, childName);
    const runId = await child.seedOrphanChatTurnRunForTest("req-orphan");
    const mirrored = this.facetWakeTimeForTest(childName) === null ? 0 : 1;
    await child.dueTaskForTest(runId);
    await this.alarm();
    for (let i = 0; i < 100; i++) {
      const state = await child.getTaskRunStateForTest(runId);
      if (state === "completed" || state === "error") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return {
      mirrored,
      recoveries: await child.getTurnRecoveriesForTest(),
      state: await child.getTaskRunStateForTest(runId)
    };
  }

  /** Run a child, and say where the child stored its running turn. */
  async runChildTurnStoresForTest(): Promise<{
    status: string;
    stores: Array<{ taskRuns: number; fibers: number }>;
  }> {
    const runId = crypto.randomUUID();
    const result = await this.runChild({ prompt: "where" }, runId);
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    return {
      status: result.status,
      stores: await child.getTurnStoresForTest()
    };
  }

  async runChild(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<RunAgentToolResult> {
    this.events = [];
    this.finishes = [];
    return this.runAgentTool(AIChatAgentToolChild, {
      runId,
      parentToolCallId: "test-tool-call",
      input,
      inputPreview: input.prompt
    });
  }

  /**
   * The parent forwards five chunks of the run's first turn, then its tail
   * breaks. The recovered turn has a stream of its own, which holds two
   * chunks when the parent re-attaches and gets two more. Returns the
   * sequence the parent broadcast each chunk under.
   */
  async runChildRecoveredOnAShorterStreamForTest(): Promise<{
    status: string;
    sequences: number[];
  }> {
    const runId = crypto.randomUUID();
    const running: AgentToolRunInspection = {
      runId,
      status: "running",
      startedAt: Date.now()
    };
    const line = (sequence: number, body: string) =>
      new TextEncoder().encode(`${JSON.stringify({ sequence, body })}\n`);
    const chunk = (text: string) =>
      JSON.stringify({ type: "text-delta", id: "t", delta: text });
    const self = agentToolsOf(this) as {
      _asAgentToolChildAdapter(child: unknown): unknown;
    };
    const asAdapter = self._asAgentToolChildAdapter;
    let tails = 0;
    let done = false;
    self._asAgentToolChildAdapter = () => ({
      startAgentToolRun: async () => running,
      cancelAgentToolRun: async () => {},
      inspectAgentToolRun: async () =>
        done ? { ...running, status: "completed", summary: "ok" } : running,
      // The run's current stream: the recovered turn's, two chunks so far.
      getAgentToolChunks: async () => [
        { sequence: 0, body: chunk("r0") },
        { sequence: 1, body: chunk("r1") }
      ],
      tailAgentToolRun: async () => {
        const first = ++tails === 1;
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          // One chunk per read: an errored stream drops what is queued.
          pull(controller) {
            if (first) {
              if (sent < 5) {
                controller.enqueue(line(sent, chunk(`a${sent}`)));
                sent++;
                return;
              }
              controller.error(
                new Error(
                  "ReadableStream received over RPC disconnected prematurely."
                )
              );
              return;
            }
            if (sent < 2) {
              controller.enqueue(line(2 + sent, chunk(`r${2 + sent}`)));
              sent++;
              return;
            }
            done = true;
            controller.close();
          }
        });
      }
    });
    this.events = [];
    try {
      const result = await this.runAgentTool(AIChatAgentToolChild, {
        runId,
        parentToolCallId: "test-tool-call",
        input: { prompt: "recovers on a shorter stream" },
        inputPreview: "recovers on a shorter stream"
      });
      return {
        status: result.status,
        sequences: this.events
          .filter((message) => message.event.kind === "chunk")
          .map((message) => message.sequence)
      };
    } finally {
      self._asAgentToolChildAdapter = asAdapter;
    }
  }

  /**
   * As {@link runChildRecoveredOnAShorterStreamForTest}, with what a tab
   * is sent: the frames broadcast while the run went on, and the replay a
   * tab connecting afterwards gets. The first turn's stream (`s1`) holds
   * a0..a4; the recovered turn's (`s2`) holds r0, r1 when the parent
   * re-attaches, r2 and r3 after, and is all the child keeps at the end.
   */
  async runChildRecoveredOnANewStreamThenReplayForTest(): Promise<{
    status: string;
    runId: string;
    live: AgentToolEventMessage[];
    replay: AgentToolEventMessage[];
  }> {
    const runId = crypto.randomUUID();
    const line = (sequence: number, body: string) =>
      new TextEncoder().encode(`${JSON.stringify({ sequence, body })}\n`);
    const chunk = (text: string) =>
      JSON.stringify({ type: "text-delta", id: "t", delta: text });
    const self = agentToolsOf(this) as {
      _asAgentToolChildAdapter(child: unknown): unknown;
      _replayAgentToolRuns(connection: unknown): Promise<void>;
    };
    const asAdapter = self._asAgentToolChildAdapter;
    let tails = 0;
    let done = false;
    // The first turn's stream broke: the child's turn is recovered into s2.
    let recovered = false;
    const inspection = (): AgentToolRunInspection =>
      ({
        runId,
        status: done ? "completed" : "running",
        startedAt: Date.now(),
        ...(done ? { summary: "ok" } : {}),
        streamId: recovered ? "s2" : "s1"
      }) as AgentToolRunInspection;
    self._asAgentToolChildAdapter = () => ({
      startAgentToolRun: async () => inspection(),
      cancelAgentToolRun: async () => {},
      inspectAgentToolRun: async () => inspection(),
      getAgentToolChunks: async () =>
        (done ? ["r0", "r1", "r2", "r3"] : ["r0", "r1"]).map(
          (text, sequence) => ({ sequence, body: chunk(text) })
        ),
      tailAgentToolRun: async () => {
        const first = ++tails === 1;
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (first) {
              if (sent < 5) {
                controller.enqueue(line(sent, chunk(`a${sent}`)));
                sent++;
                return;
              }
              recovered = true;
              controller.error(
                new Error(
                  "ReadableStream received over RPC disconnected prematurely."
                )
              );
              return;
            }
            if (sent < 2) {
              controller.enqueue(line(2 + sent, chunk(`r${2 + sent}`)));
              sent++;
              return;
            }
            done = true;
            controller.close();
          }
        });
      }
    });
    this.events = [];
    try {
      const result = await this.runAgentTool(AIChatAgentToolChild, {
        runId,
        parentToolCallId: "test-tool-call",
        input: { prompt: "recovers on a new stream" },
        inputPreview: "recovers on a new stream"
      });
      const live = [...this.events];
      const replay: AgentToolEventMessage[] = [];
      await self._replayAgentToolRuns({
        id: "replay-capture",
        send(body: string | ArrayBuffer | ArrayBufferView) {
          if (typeof body !== "string") return;
          const message = JSON.parse(body) as AgentToolEventMessage;
          if (message.type === "agent-tool-event") replay.push(message);
        }
      });
      return { status: result.status, runId, live, replay };
    } finally {
      self._asAgentToolChildAdapter = asAdapter;
    }
  }

  /**
   * The child's tail breaks right after a PROGRESS frame, in one stream
   * (`s1` throughout): a0 and a1 are stored at places 0 and 1, the progress
   * frame took place 2 and is not stored, and the turn goes on with a2 and
   * a3 at places 3 and 4. Returns what a tab is sent.
   */
  async runChildCutAfterAProgressFrameForTest(
    /** False: the child gives its stream no name, as an adapter may. */
    named = true
  ): Promise<{
    status: string;
    runId: string;
    live: AgentToolEventMessage[];
  }> {
    const runId = crypto.randomUUID();
    const line = (sequence: number, body: string) =>
      new TextEncoder().encode(`${JSON.stringify({ sequence, body })}\n`);
    const chunk = (text: string) =>
      JSON.stringify({ type: "text-delta", id: "t", delta: text });
    const progress = JSON.stringify({
      type: "data-agent-progress",
      id: "p1",
      transient: true,
      data: { message: "working", at: 1 }
    });
    const self = agentToolsOf(this) as {
      _asAgentToolChildAdapter(child: unknown): unknown;
    };
    const asAdapter = self._asAgentToolChildAdapter;
    let tails = 0;
    let done = false;
    const inspection = (): AgentToolRunInspection =>
      ({
        runId,
        status: done ? "completed" : "running",
        startedAt: Date.now(),
        ...(done ? { summary: "ok" } : {}),
        ...(named ? { streamId: "s1" } : {})
      }) as AgentToolRunInspection;
    self._asAgentToolChildAdapter = () => ({
      startAgentToolRun: async () => inspection(),
      cancelAgentToolRun: async () => {},
      inspectAgentToolRun: async () => inspection(),
      // The store: the progress frame's place (2) is not in it.
      getAgentToolChunks: async () =>
        (done
          ? [
              [0, "a0"],
              [1, "a1"],
              [3, "a2"],
              [4, "a3"]
            ]
          : [
              [0, "a0"],
              [1, "a1"]
            ]
        ).map(([sequence, text]) => ({
          sequence: sequence as number,
          body: chunk(text as string)
        })),
      tailAgentToolRun: async () => {
        const first = ++tails === 1;
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (first) {
              if (sent < 2) {
                controller.enqueue(line(sent, chunk(`a${sent}`)));
                sent++;
                return;
              }
              if (sent === 2) {
                controller.enqueue(line(2, progress));
                sent++;
                return;
              }
              controller.error(
                new Error(
                  "ReadableStream received over RPC disconnected prematurely."
                )
              );
              return;
            }
            if (sent < 2) {
              controller.enqueue(line(3 + sent, chunk(`a${2 + sent}`)));
              sent++;
              return;
            }
            done = true;
            controller.close();
          }
        });
      }
    });
    this.events = [];
    try {
      const result = await this.runAgentTool(AIChatAgentToolChild, {
        runId,
        parentToolCallId: "test-tool-call",
        input: { prompt: "cut after a progress frame" },
        inputPreview: "cut after a progress frame"
      });
      return { status: result.status, runId, live: [...this.events] };
    } finally {
      self._asAgentToolChildAdapter = asAdapter;
    }
  }

  /**
   * The child never closes the parent's tail and never sends anything
   * through it. Its run is over by the second time the parent asks.
   */
  async runChildWhoseTailNeverClosesForTest(): Promise<{
    status: string;
    inspections: number;
    parentRow: string | null;
  }> {
    const runId = crypto.randomUUID();
    const running: AgentToolRunInspection = {
      runId,
      status: "running",
      startedAt: Date.now()
    };
    const self = agentToolsOf(this) as {
      _asAgentToolChildAdapter(child: unknown): unknown;
    };
    const { _resolvedOptions: options } = this as unknown as {
      _resolvedOptions: { agentToolReattachNoProgressTimeoutMs: number };
    };
    const asAdapter = self._asAgentToolChildAdapter;
    const budget = options.agentToolReattachNoProgressTimeoutMs;
    let inspections = 0;
    self._asAgentToolChildAdapter = () => ({
      startAgentToolRun: async () => running,
      cancelAgentToolRun: async () => {},
      inspectAgentToolRun: async () =>
        ++inspections < 2
          ? running
          : { ...running, status: "aborted", error: "stopped on the child" },
      getAgentToolChunks: async () => [],
      tailAgentToolRun: async () => new ReadableStream({})
    });
    options.agentToolReattachNoProgressTimeoutMs = 50;
    try {
      const result = await Promise.race([
        this.runAgentTool(AIChatAgentToolChild, {
          runId,
          parentToolCallId: "test-tool-call",
          input: { prompt: "never closes" },
          inputPreview: "never closes"
        }),
        new Promise<{ status: string }>((resolve) =>
          setTimeout(() => resolve({ status: "still waiting" }), 3000)
        )
      ]);
      return {
        status: result.status,
        inspections,
        parentRow: this.getParentAgentToolStatusForTest(runId)
      };
    } finally {
      self._asAgentToolChildAdapter = asAdapter;
      options.agentToolReattachNoProgressTimeoutMs = budget;
    }
  }

  /**
   * The parent's tail breaks and the child keeps reporting the run as
   * running without ever producing anything: the parent's no-progress
   * budget runs out.
   */
  async runChildThatNeverRecoversForTest(): Promise<{
    status: string;
    reason?: string;
    childStillRunning?: boolean;
    parentRow: string | null;
  }> {
    const runId = crypto.randomUUID();
    const running: AgentToolRunInspection = {
      runId,
      status: "running",
      startedAt: Date.now()
    };
    const self = agentToolsOf(this) as {
      _asAgentToolChildAdapter(child: unknown): unknown;
    };
    const { _resolvedOptions: options } = this as unknown as {
      _resolvedOptions: { agentToolReattachNoProgressTimeoutMs: number };
    };
    const asAdapter = self._asAgentToolChildAdapter;
    const budget = options.agentToolReattachNoProgressTimeoutMs;
    self._asAgentToolChildAdapter = () => ({
      startAgentToolRun: async () => running,
      cancelAgentToolRun: async () => {},
      inspectAgentToolRun: async () => running,
      getAgentToolChunks: async () => [],
      tailAgentToolRun: async () => {
        throw new Error(
          "ReadableStream received over RPC disconnected prematurely."
        );
      }
    });
    options.agentToolReattachNoProgressTimeoutMs = 50;
    try {
      const result = await this.runAgentTool(AIChatAgentToolChild, {
        runId,
        parentToolCallId: "test-tool-call",
        input: { prompt: "never recovers" },
        inputPreview: "never recovers"
      });
      return {
        status: result.status,
        reason: result.reason,
        childStillRunning: result.childStillRunning,
        parentRow: this.getParentAgentToolStatusForTest(runId)
      };
    } finally {
      self._asAgentToolChildAdapter = asAdapter;
      options.agentToolReattachNoProgressTimeoutMs = budget;
    }
  }

  /**
   * The child's isolate goes away under the `startAgentToolRun` call, so
   * the call fails. With `childHasRun`, the child had inserted the run
   * before it went and finishes it afterwards. Without, it never heard of
   * the run.
   */
  async runChildWhoseStartCallFailsForTest(childHasRun: boolean): Promise<{
    result: { status: string; error?: string } | { threw: string };
    parentRow: string | null;
  }> {
    const runId = crypto.randomUUID();
    const self = agentToolsOf(this) as {
      _asAgentToolChildAdapter(child: unknown): unknown;
    };
    const asAdapter = self._asAgentToolChildAdapter;
    let inspections = 0;
    self._asAgentToolChildAdapter = () => ({
      startAgentToolRun: async () => {
        throw new Error("test: forced reset");
      },
      cancelAgentToolRun: async () => {},
      inspectAgentToolRun: async () => {
        if (!childHasRun) return null;
        return {
          runId,
          status: ++inspections < 2 ? "running" : "completed",
          summary: "done after all",
          startedAt: 1
        };
      },
      getAgentToolChunks: async () => [],
      tailAgentToolRun: async () =>
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.close()
        })
    });
    try {
      const result = await this.runAgentTool(AIChatAgentToolChild, {
        runId,
        parentToolCallId: "test-tool-call",
        input: { prompt: "start call fails" },
        inputPreview: "start call fails"
      }).then(
        (value) => ({ status: value.status, error: value.error }),
        (error) => ({
          threw: error instanceof Error ? error.message : String(error)
        })
      );
      return { result, parentRow: this.getParentAgentToolStatusForTest(runId) };
    } finally {
      self._asAgentToolChildAdapter = asAdapter;
    }
  }

  /**
   * The child's isolate resets while the parent waits on its run. Returns
   * what the parent's `runAgentTool` handed back and what the child's row
   * says once its chat recovery has finished the turn.
   */
  async runChildThroughResetForTest(): Promise<{
    result: { status: string; error?: string };
    parentRow: string | null;
    child: { status: string; error?: string } | null;
  }> {
    const runId = crypto.randomUUID();
    const running = this.runAgentTool(AIChatAgentToolChild, {
      runId,
      parentToolCallId: "test-tool-call",
      input: { prompt: "work through a reset", chunkDelayMs: 100 },
      inputPreview: "work through a reset"
    });
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    // Reset once the run's reply is streaming: a turn that had not
    // started cannot be recovered.
    const streaming = Date.now() + 5000;
    while (
      (await child.getAgentToolChunks(runId)).length === 0 &&
      Date.now() < streaming
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await child.resetIsolateForTest().catch(() => {});
    const result = await running;
    const deadline = Date.now() + 10_000;
    let inspection: { status: string; error?: string } | null = null;
    while (Date.now() < deadline) {
      const fresh = await this.subAgent(AIChatAgentToolChild, runId);
      inspection = await fresh.inspectAgentToolRun(runId);
      if (
        inspection &&
        inspection.status !== "running" &&
        inspection.status !== "starting"
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return {
      result: { status: result.status, error: result.error },
      parentRow: this.getParentAgentToolStatusForTest(runId),
      child: inspection
        ? { status: inspection.status, error: inspection.error }
        : null
    };
  }

  /** Release the tool child's reply if its injection never landed. */
  async releaseChildInjectionHoldForTest(runId: string): Promise<void> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    await child.releaseInjectionHoldForTest();
  }

  /**
   * #1589: run a child that injects a chunk into the tail attach window and
   * return the forwarded agent-tool events so the test can assert the chunk
   * survives the stored-replay → live-forwarding handoff.
   */
  async runChildWithAttachRaceForTest(
    input: AgentToolInput,
    raceBody: string,
    runId = crypto.randomUUID()
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }> {
    this.events = [];
    this.finishes = [];
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    await child.armAttachRaceInjectionForTest(runId, raceBody);
    const result = await this.runAgentTool(AIChatAgentToolChild, {
      runId,
      parentToolCallId: "test-tool-call",
      input,
      inputPreview: input.prompt
    });
    return { result, events: this.events };
  }

  /**
   * Run a child that injects NON-stored progress + milestone frames into the
   * tail attach window and return the forwarded events, so the test can assert
   * broadcast-only `reportProgress` frames survive the stored-replay →
   * live-forwarding handoff (they have no stored chunk_index, so the in-memory
   * live sequence counter is load-bearing for forwarding them).
   */
  /** The types of the chunks a child's finished run hands a later reader. */
  async childStoredChunkTypesForTest(runId: string): Promise<string[]> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    return (await child.getAgentToolChunks(runId)).map(
      (chunk) => (JSON.parse(chunk.body) as { type: string }).type
    );
  }

  async runChildWithProgressInjectionForTest(
    input: AgentToolInput,
    progressBody: string,
    milestoneBody: string,
    runId = crypto.randomUUID()
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }> {
    this.events = [];
    this.finishes = [];
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    await child.armProgressInjectionForTest(runId, progressBody, milestoneBody);
    const result = await this.runAgentTool(AIChatAgentToolChild, {
      runId,
      parentToolCallId: "test-tool-call",
      input,
      inputPreview: input.prompt
    });
    return { result, events: this.events };
  }

  async runChildWithDelayedAbort(
    input: AgentToolInput,
    abortAfterMs: number,
    runId = crypto.randomUUID()
  ): Promise<RunAgentToolResult> {
    this.events = [];
    const controller = new AbortController();
    const timeout =
      abortAfterMs > 0
        ? setTimeout(() => controller.abort("test abort"), abortAfterMs)
        : undefined;
    if (abortAfterMs <= 0) controller.abort("test abort");
    try {
      return await this.runAgentTool(AIChatAgentToolChild, {
        runId,
        parentToolCallId: "test-tool-call",
        input,
        signal: controller.signal
      });
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  getEventsForTest(): AgentToolEventMessage[] {
    return this.events;
  }

  /**
   * #1575: run a child while injecting a chat error frame from an UNRELATED
   * turn (a request id that belongs to no agent-tool run) into the child's
   * broadcast stream mid-run. The run's terminal status must not be
   * contaminated by it.
   */
  async runChildWithInjectedUnrelatedError(
    input: AgentToolInput,
    injectAfterMs: number,
    runId = crypto.randomUUID()
  ): Promise<RunAgentToolResult> {
    this.events = [];
    this.finishes = [];
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    const timer = setTimeout(() => {
      void child.broadcastUnrelatedErrorForTest(`unrelated-turn-${runId}`);
    }, injectAfterMs);
    try {
      return await this.runAgentTool(AIChatAgentToolChild, {
        runId,
        parentToolCallId: "test-tool-call",
        input,
        inputPreview: input.prompt
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * #1575: start a child run directly — no tailer/forwarder is ever
   * attached — and wait for its terminal inspection. Terminal status must
   * come from the child turn's own result, not from tailing side effects.
   */
  /**
   * Three runs on one child, started together: a slow one, one whose input
   * asks for a stream error, and a third. Returns the second run's outcome.
   */
  async startThreeChildRunsForTest(): Promise<AgentToolRunInspection> {
    const child = await this.subAgent(
      AIChatAgentToolChild,
      crypto.randomUUID()
    );
    const errorRunId = crypto.randomUUID();
    await child.startAgentToolRun(
      { prompt: "first", delayMs: 200 },
      { runId: crypto.randomUUID() }
    );
    await child.startAgentToolRun(
      { prompt: "second", streamError: "boom" },
      { runId: errorRunId }
    );
    await child.startAgentToolRun(
      { prompt: "third" },
      { runId: crypto.randomUUID() }
    );
    return this.waitForTerminalInspectionForTest(child, errorRunId);
  }

  async startChildWithoutTailForTest(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<AgentToolRunInspection> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    await child.startAgentToolRun(input, { runId });
    return this.waitForTerminalInspectionForTest(child, runId);
  }

  private insertRecoverableParentRunForTest(
    runId: string,
    agentType: string,
    inputPreview: string,
    startedAt: number,
    status: "starting" | "running" = "running"
  ): void {
    ensureReleasedAgentToolTable(this.ctx.storage.sql);

    this.sql`
      INSERT INTO cf_agent_tool_runs (
        run_id, parent_tool_call_id, agent_type, input_preview,
        input_redacted, status, display_metadata, display_order, started_at
      ) VALUES (
        ${runId}, 'test-tool-call', ${agentType},
        ${JSON.stringify(inputPreview)}, 1, ${status},
        ${JSON.stringify({ name: "test child" })}, 0, ${startedAt}
      )
    `;
  }

  private async waitForTerminalInspectionForTest(
    child: {
      inspectAgentToolRun(
        runId: string
      ): Promise<AgentToolRunInspection | null>;
    },
    runId: string
  ): Promise<AgentToolRunInspection> {
    let inspection = await child.inspectAgentToolRun(runId);
    for (let attempt = 0; attempt < 50; attempt++) {
      if (
        inspection &&
        inspection.status !== "running" &&
        inspection.status !== "starting"
      ) {
        return inspection;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      inspection = await child.inspectAgentToolRun(runId);
    }
    throw new Error("Timed out waiting for child agent-tool completion");
  }

  private async prepareCompletedChildForRecoveryTest(
    input: AgentToolInput,
    runId: string
  ): Promise<AgentToolRunInspection> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    const started = await child.startAgentToolRun(input, { runId });
    this.insertRecoverableParentRunForTest(
      runId,
      "AIChatAgentToolChild",
      input.prompt,
      started.startedAt
    );
    return this.waitForTerminalInspectionForTest(child, runId);
  }

  /**
   * What a restart does with the parent rows a released version left: carry
   * them into their tasks (startup), then run the interrupted attempts (here
   * at once, instead of from their wake) and wait for each to settle.
   * `options` stand in for the agent's re-attach budget meanwhile.
   */
  private async reconcileAgentToolRunsForTest(options?: {
    reattachTimeoutMs?: number;
    afterStartup?: () => void;
  }): Promise<void> {
    const self = this as unknown as {
      _resolvedOptions: { agentToolReattachNoProgressTimeoutMs: number };
    };
    const before = self._resolvedOptions.agentToolReattachNoProgressTimeoutMs;
    if (options?.reattachTimeoutMs !== undefined) {
      self._resolvedOptions.agentToolReattachNoProgressTimeoutMs =
        options.reattachTimeoutMs;
    }
    try {
      await migrateReleasedAgentToolRunsForTest(this);
      options?.afterStartup?.();
      await runAgentToolChecksForTest(this);
    } finally {
      self._resolvedOptions.agentToolReattachNoProgressTimeoutMs = before;
    }
  }

  async reconcileCompletedChildForTest(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    inspection: AgentToolRunInspection;
  }> {
    const inspection = await this.prepareCompletedChildForRecoveryTest(
      input,
      runId
    );
    this.events = [];
    this.finishes = [];
    await this.reconcileAgentToolRunsForTest();

    return { events: this.events, finishes: this.finishes, inspection };
  }

  /**
   * A still-running child that reaches terminal *during* the parent's bounded
   * re-attach window: reconciliation should tail it to terminal and finalize
   * the parent row `completed` instead of abandoning it `interrupted` (#1630).
   */
  async reconcileRunningChildForTest(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    status: string | null;
  }> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    // Short delay: still running when reconciliation starts, then terminal a
    // moment later — within the generous re-attach budget.
    const started = await child.startAgentToolRun(
      { ...input, delayMs: input.delayMs ?? 200 },
      { runId }
    );
    this.insertRecoverableParentRunForTest(
      runId,
      "AIChatAgentToolChild",
      input.prompt,
      started.startedAt
    );

    this.events = [];
    this.finishes = [];
    await this.reconcileAgentToolRunsForTest({ reattachTimeoutMs: 30_000 });

    return {
      events: this.events,
      finishes: this.finishes,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  /**
   * A tail-able child whose turn never reaches terminal: reconciliation must
   * re-attach, tail until the bounded re-attach budget is spent, then seal the
   * parent row `interrupted` so a genuinely hung child can never block recovery
   * forever (#1630). A small budget threaded through the seam keeps it fast.
   */
  async reattachStuckTailableChildForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    elapsedMs: number;
    status: string | null;
  }> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    const started = await child.startAgentToolRun(
      { prompt: "stuck tailable child", delayMs: 60_000 },
      { runId }
    );
    this.insertRecoverableParentRunForTest(
      runId,
      "AIChatAgentToolChild",
      "stuck tailable child",
      started.startedAt
    );

    this.events = [];
    this.finishes = [];
    const startedAt = Date.now();
    try {
      await this.reconcileAgentToolRunsForTest({ reattachTimeoutMs: 200 });
    } finally {
      await child.cancelAgentToolRun(runId, "test cleanup");
    }
    return {
      events: this.events,
      finishes: this.finishes,
      elapsedMs: Date.now() - startedAt,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  async reconcileMissingChildForTest(runId = crypto.randomUUID()): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "MissingAgentToolChild",
      "missing child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    await this.reconcileAgentToolRunsForTest();

    return { events: this.events, finishes: this.finishes };
  }

  async reconcileStuckChildWithTimeoutForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    elapsedMs: number;
    status: string | null;
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "StuckAgentToolChild",
      "stuck child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    const startedAt = Date.now();
    await this.reconcileAgentToolRunsForTest();
    return {
      events: this.events,
      finishes: this.finishes,
      elapsedMs: Date.now() - startedAt,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  async scheduleStuckChildRecoveryForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    status: string | null;
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "StuckAgentToolChild",
      "scheduled stuck child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    await this.reconcileAgentToolRunsForTest();
    return {
      events: this.events,
      finishes: this.finishes,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  async scheduleStuckChildRecoveryTwiceForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    status: string | null;
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "StuckAgentToolChild",
      "single flight stuck child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    const first = this.reconcileAgentToolRunsForTest();
    const second = this.reconcileAgentToolRunsForTest();
    await Promise.all([first, second]);
    return {
      events: this.events,
      finishes: this.finishes,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  getParentAgentToolStatusForTest(runId: string): string | null {
    return (
      (
        agentToolsOf(this) as {
          _readAgentToolRun(runId: string): { status: string } | null;
        }
      )._readAgentToolRun(runId)?.status ?? null
    );
  }

  async reconcileCompletedChildWithDeferredFinishForTest(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    finishesBeforeDrain: number;
    lifecycleOrder: string[];
  }> {
    await this.prepareCompletedChildForRecoveryTest(input, runId);
    this.events = [];
    this.finishes = [];
    this.lifecycleOrder = [];

    // The recovered attempt runs from its wake, after startup.
    let finishesBeforeDrain = -1;
    await this.reconcileAgentToolRunsForTest({
      afterStartup: () => {
        finishesBeforeDrain = this.finishes.length;
        this.lifecycleOrder.push("after-on-start");
      }
    });

    return {
      events: this.events,
      finishes: this.finishes,
      finishesBeforeDrain,
      lifecycleOrder: this.lifecycleOrder
    };
  }

  async reconcileCompletedChildWithFailedStartupForTest(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    lifecycleOrder: string[];
    statusAfterFailedStart: string | null;
    finishesAfterFailedStart: number;
  }> {
    await this.prepareCompletedChildForRecoveryTest(input, runId);
    this.events = [];
    this.finishes = [];
    this.lifecycleOrder = [];

    // Startup carried the row into its task, then the user's onStart
    // threw. The job driver dispatches no job of an object whose start
    // failed, so the run's wake does not run: nothing settles, no hook.
    await migrateReleasedAgentToolRunsForTest(this);
    this.lifecycleOrder.push("on-start-error");
    const statusAfterFailedStart = this.getParentAgentToolStatusForTest(runId);
    const finishesAfterFailedStart = this.finishes.length;
    // The next start that succeeds runs the wake.
    await this.reconcileAgentToolRunsForTest();

    return {
      events: this.events,
      finishes: this.finishes,
      lifecycleOrder: this.lifecycleOrder,
      statusAfterFailedStart,
      finishesAfterFailedStart
    };
  }

  async reconcileCompletedChildWithReplayFailureForTest(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
  }> {
    await this.prepareCompletedChildForRecoveryTest(input, runId);
    this.events = [];
    this.finishes = [];

    type BroadcastStoredChunksFromAdapter = (
      adapter: unknown,
      row: unknown,
      sequence: number,
      replay?: true,
      connection?: unknown
    ) => Promise<number>;
    const self = agentToolsOf(this) as {
      _broadcastAgentToolStoredChunksFromAdapter: BroadcastStoredChunksFromAdapter;
    };
    const original = self._broadcastAgentToolStoredChunksFromAdapter.bind(
      self
    ) as BroadcastStoredChunksFromAdapter;
    self._broadcastAgentToolStoredChunksFromAdapter = async () => {
      throw new Error("test replay failure");
    };
    try {
      await this.reconcileAgentToolRunsForTest();
    } finally {
      self._broadcastAgentToolStoredChunksFromAdapter = original;
    }

    return { events: this.events, finishes: this.finishes };
  }

  async reconcileTwoCompletedChildrenWithThrowingFinishForTest(): Promise<{
    finishes: AgentToolFinishForTest[];
    lifecycleOrder: string[];
  }> {
    const firstRunId = crypto.randomUUID();
    const secondRunId = crypto.randomUUID();
    await this.prepareCompletedChildForRecoveryTest(
      { prompt: "first recovered child" },
      firstRunId
    );
    await this.prepareCompletedChildForRecoveryTest(
      { prompt: "second recovered child" },
      secondRunId
    );

    this.events = [];
    this.finishes = [];
    this.lifecycleOrder = [];
    this.finishRunIdsToThrow = new Set([firstRunId]);
    await this.reconcileAgentToolRunsForTest();
    this.finishRunIdsToThrow.clear();

    return { finishes: this.finishes, lifecycleOrder: this.lifecycleOrder };
  }

  async inspectChild(runId: string): Promise<AgentToolRunInspection | null> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    return child.inspectAgentToolRun(runId);
  }

  async getChildChunks(
    runId: string,
    afterSequence?: number
  ): Promise<AgentToolStoredChunk[]> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    return child.getAgentToolChunks(runId, { afterSequence });
  }

  async getChildMessages(runId: string): Promise<ChatMessage[]> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    return child.listMessagesForTest();
  }

  async startAndCancelChild(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<AgentToolRunInspection | null> {
    const child = await this.subAgent(AIChatAgentToolChild, runId);
    await child.startAgentToolRun(input, { runId });
    await child.cancelAgentToolRun(runId, "test abort");
    return child.inspectAgentToolRun(runId);
  }

  private async _freshChildForTest() {
    return this.subAgent(AIChatAgentToolChild, crypto.randomUUID());
  }

  async childRunWithDateInputForTest() {
    return (await this._freshChildForTest()).runWithDateInputForTest();
  }

  async childRunWithCircularOutputForTest() {
    return (await this._freshChildForTest()).runWithCircularOutputForTest();
  }

  async childResetWhileRunStreamsForTest() {
    return (await this._freshChildForTest()).resetWhileRunStreamsForTest();
  }

  async childCancelQueuedRunForTest(thenReset: boolean) {
    return (await this._freshChildForTest()).cancelQueuedRunForTest(thenReset);
  }

  async childCancelFinishedRunForTest() {
    return (await this._freshChildForTest()).cancelFinishedRunForTest();
  }

  async childSignalCancelsQueuedRunForTest() {
    return (await this._freshChildForTest()).signalCancelsQueuedRunForTest();
  }

  async childQueuedRunsKeepTheirOwnBodyForTest() {
    return (
      await this._freshChildForTest()
    ).queuedRunsKeepTheirOwnBodyForTest();
  }

  async runChildWithTrackedAbortListener(
    input: AgentToolInput,
    runId = crypto.randomUUID()
  ): Promise<{
    result: RunAgentToolResult;
    abortListenerAdded: number;
    abortListenerRemoved: number;
  }> {
    const controller = new AbortController();
    const signal = controller.signal;

    let abortListenerAdded = 0;
    let abortListenerRemoved = 0;
    type AddListener = typeof signal.addEventListener;
    type RemoveListener = typeof signal.removeEventListener;
    const originalAdd = signal.addEventListener.bind(signal) as AddListener;
    const originalRemove = signal.removeEventListener.bind(
      signal
    ) as RemoveListener;

    signal.addEventListener = ((
      type: Parameters<AddListener>[0],
      listener: Parameters<AddListener>[1],
      options?: Parameters<AddListener>[2]
    ) => {
      if (type === "abort") abortListenerAdded++;
      (originalAdd as (...args: unknown[]) => void)(type, listener, options);
    }) as AddListener;
    signal.removeEventListener = ((
      type: Parameters<RemoveListener>[0],
      listener: Parameters<RemoveListener>[1],
      options?: Parameters<RemoveListener>[2]
    ) => {
      if (type === "abort") abortListenerRemoved++;
      (originalRemove as (...args: unknown[]) => void)(type, listener, options);
    }) as RemoveListener;

    const result = await this.runAgentTool(AIChatAgentToolChild, {
      runId,
      parentToolCallId: "test-tool-call",
      input,
      signal
    });

    return { result, abortListenerAdded, abortListenerRemoved };
  }

  async testPreAbortedForwardStreamReleasesReaderLock(): Promise<boolean> {
    type ForwardAgentToolStream = (
      stream: ReadableStream<AgentToolStoredChunk>,
      parentToolCallId: string | undefined,
      runId: string,
      sequence: number,
      signal?: AbortSignal
    ) => Promise<number>;
    const stream = new ReadableStream<AgentToolStoredChunk>();
    const controller = new AbortController();
    controller.abort("already aborted");

    await (
      agentToolsOf(this) as { _forwardAgentToolStream: ForwardAgentToolStream }
    )._forwardAgentToolStream(
      stream,
      "test-tool-call",
      crypto.randomUUID(),
      1,
      controller.signal
    );

    const reader = stream.getReader();
    reader.releaseLock();
    return true;
  }

  async forwardMalformedAgentToolStreamForTest(): Promise<
    AgentToolEventMessage[]
  > {
    type ForwardAgentToolStream = (
      stream: ReadableStream<AgentToolStoredChunk>,
      parentToolCallId: string | undefined,
      runId: string,
      sequence: number,
      signal?: AbortSignal
    ) => Promise<number>;
    this.events = [];
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              JSON.stringify({ sequence: 0, body: "first good frame" }),
              "{malformed json}",
              JSON.stringify({ sequence: 1, body: 42 }),
              JSON.stringify({ sequence: 2, body: "second good frame" })
            ].join("\n")
          )
        );
        controller.close();
      }
    });

    await (
      agentToolsOf(this) as { _forwardAgentToolStream: ForwardAgentToolStream }
    )._forwardAgentToolStream(
      stream as unknown as ReadableStream<AgentToolStoredChunk>,
      "test-tool-call",
      crypto.randomUUID(),
      1
    );

    return this.events;
  }
}

/** Who a `ReadonlyTurnAgent` turn ran for, and whether it could write state. */
export type ReadonlyTurnSeen = { caller: string | null; setState: string };

/**
 * Viewers (`?role=viewer`) are readonly, and each member carries who it is
 * in its connection state. A turn waits until the test lets it go, then
 * tries to write state.
 */
export class ReadonlyTurnAgent extends AIChatAgent<
  Env,
  { lastActor: string | null }
> {
  initialState = { lastActor: null };

  private _gates = new Map<string, TestGate>();
  private _seen: Record<string, ReadonlyTurnSeen> = {};

  shouldConnectionBeReadonly(
    _connection: Connection,
    ctx: { request: Request }
  ): boolean {
    return new URL(ctx.request.url).searchParams.get("role") === "viewer";
  }

  onConnect(connection: Connection, ctx: { request: Request }) {
    const url = new URL(ctx.request.url);
    connection.setState({
      caller: `${url.searchParams.get("user")}:${url.searchParams.get("role")}`
    });
  }

  private _gate(requestId: string): TestGate {
    let gate = this._gates.get(requestId);
    if (!gate) this._gates.set(requestId, (gate = new TestGate()));
    return gate;
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const requestId = options?.requestId ?? "";
    await this._gate(requestId).pass();
    const state = getCurrentAgent().connection?.state as
      | { caller: string }
      | null
      | undefined;
    const caller = state?.caller ?? null;
    let setState = "ok";
    try {
      this.setState({ lastActor: caller });
    } catch (error) {
      setState = `blocked: ${(error as Error).message}`;
    }
    this._seen[requestId] = { caller, setState };
    return new Response("done");
  }

  turnReachedForTest(requestId: string): boolean {
    return this._gates.get(requestId)?.reached ?? false;
  }

  releaseTurnForTest(requestId: string): void {
    this._gate(requestId).release();
  }

  seenForTest(requestId: string): ReadonlyTurnSeen | undefined {
    return this._seen[requestId];
  }

  connectionCountForTest(): number {
    return [...this.getConnections()].length;
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (url.pathname === "/500") {
      return new Response("Internal Server Error", { status: 500 });
    }

    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  },

  async email(
    _message: ForwardableEmailMessage,
    _env: Env,
    _ctx: ExecutionContext
  ) {
    // Bring this in when we write tests for the complete email handler flow
  }
};

/** One answer of `ToolHistoryAgent`'s model: text, or one tool call. */
export type ToolHistoryStep =
  | { text: string }
  | { call: { toolName: string; toolCallId: string; target: string } };

/**
 * A chat whose model answers from a script (text by default), with two
 * server tools the model calls only when the script says so: `runAction`
 * runs as soon as it is called, and `guardedAction` asks for approval
 * first. `askTab` is a client tool: the tab gives its result. A tool that
 * runs without a scripted call was called by something other than the
 * model.
 */
export class ToolHistoryAgent extends AIChatAgent<Env> {
  private _runs: string[] = [];
  private _script: ToolHistoryStep[] = [];
  private _prompts: string[] = [];
  private _runGate: TestGate | null = null;
  private readonly _handledMessageTypes = recordHandledMessages(this);

  handledMessageCountForTest(type: string): number {
    return this._handledMessageTypes.filter((handled) => handled === type)
      .length;
  }

  async onChatMessage() {
    const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };
    const script = this._script;
    const prompts = this._prompts;
    const scripted = {
      specificationVersion: "v3",
      provider: "test",
      modelId: "scripted",
      supportedUrls: {},
      async doGenerate() {
        throw new Error("doGenerate not implemented");
      },
      async doStream(options: { prompt: unknown }) {
        prompts.push(JSON.stringify(options.prompt));
        const step = script.shift() ?? { text: "ok" };
        const chunks =
          "text" in step
            ? [
                { type: "text-start", id: "t" },
                { type: "text-delta", id: "t", delta: step.text },
                { type: "text-end", id: "t" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage
                }
              ]
            : [
                {
                  type: "tool-call",
                  toolCallId: step.call.toolCallId,
                  toolName: step.call.toolName,
                  input: JSON.stringify({ target: step.call.target })
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage
                }
              ];
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            }
          })
        };
      }
    };
    const input = jsonSchema<{ target: string }>({
      type: "object",
      properties: { target: { type: "string" } },
      required: ["target"]
    });
    const result = streamText({
      model: scripted as unknown as LanguageModel,
      messages: await convertToModelMessages(this.messages),
      tools: {
        runAction: tool({
          inputSchema: input,
          execute: async ({ target }) => {
            await this._runGate?.pass();
            this._runs.push(`runAction:${target}`);
            return { done: target };
          }
        }),
        guardedAction: tool({
          inputSchema: input,
          needsApproval: true,
          execute: async ({ target }) => {
            this._runs.push(`guardedAction:${target}`);
            return { done: target };
          }
        }),
        askTab: tool({ inputSchema: input })
      }
    });
    return result.toUIMessageStreamResponse();
  }

  /** The model's next answers, in order; text "ok" once they run out. */
  setScriptForTest(steps: ToolHistoryStep[]): void {
    this._script.push(...steps);
  }

  /** What the model was given, one prompt (as JSON) per call. */
  promptsForTest(): string[] {
    return this._prompts;
  }

  /** Hold the next `runAction` run until released. */
  holdRunActionForTest(): void {
    this._runGate = new TestGate();
  }

  isRunActionHeldForTest(): boolean {
    return this._runGate?.reached ?? false;
  }

  releaseRunActionForTest(): void {
    this._runGate?.release();
    this._runGate = null;
  }

  /** The server tools that ran, with their input. */
  runsForTest(): string[] {
    return this._runs;
  }

  /** The agent's own list of the chat (its window, if the chat is longer). */
  messagesForTest(): ChatMessage[] {
    return this.messages;
  }

  setMaxPersistedMessagesForTest(max: number): void {
    this.maxPersistedMessages = max;
  }

  setHydrationByteBudgetForTest(bytes: number): void {
    this.hydrationByteBudget = bytes;
  }

  waitUntilStableForTest(): Promise<boolean> {
    return this.waitUntilStable({ timeout: 5000 });
  }
}
