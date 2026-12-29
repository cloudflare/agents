import type { UIMessage, GenerateTextOnFinishCallback, ToolSet } from "ai";
import {
  Agent,
  type AgentToolEventDelivery,
  type AgentToolLifecycleResult,
  type AgentToolMilestone,
  type AgentToolProgress,
  type AgentToolRunInfo,
  type AgentToolRunInspection,
  type AgentToolStoredChunk,
  type AgentContext,
  type Connection,
  type ConnectionContext,
  type FiberRecoveryContext,
  type WSMessage
} from "agents";
import type { ObservabilityEvent, TracingConfig } from "agents/observability";

import { MessageType, type OutgoingMessage } from "./types";
import {
  AgentToolChild,
  DetachedNews,
  detachedCompletionText,
  detachedMilestoneText,
  latestAssistantText
} from "./agent-tools";
import { TurnHost } from "./turn-host";
import {
  migrateReleasedRequestContext,
  releasedChatRowsLeft,
  removeEmptiedAgentToolTables,
  ReleasedRows,
  type ChatRecoveryContinueData,
  type ChatRecoveryRetryData
} from "./released-rows";
import { autoTransformMessages } from "./ai-chat-v5-migration";
import { readV4PartsAsCurrent } from "./v4-parts";
import {
  LEGACY_MESSAGES_TABLE,
  hydrateMessages,
  mirrorTranscript,
  parseLegacyMessage,
  planPersist,
  rowsPastRetention,
  staleMessageIds,
  transcriptJson
} from "./transcript";
import {
  CHAT_REQUEST_CONTEXT_KEY,
  interruptedToolPartAsError,
  migrateReleasedChatProgress
} from "agents/chat";
import {
  sendIfOpen,
  reclaimAgentToolStreams,
  clientResolvableToolNames
} from "agents/chat";
import {
  ChatFrames,
  createChatStreams,
  truncateProviderToolPayloads
} from "agents/chat";
import type { Streams } from "agents/streams";
import { Sessions, type Session } from "agents/sessions";
import {
  distrustHeld,
  heldTrustIn,
  onlyServerToolCalls
} from "agents/internal";
import {
  agentTracer,
  openAISDKOperation,
  resolveTracing,
  turnTelemetryV6,
  type AgentTracer
} from "agents/internal";
import {
  CHAT_RECOVERY_TASK_NAME,
  broadcastReachesUnlistedSockets,
  runAppStart,
  clearRecentChatTerminals,
  storedAsFacet
} from "agents/chat";
import { type ClientToolSchema, withoutContinueCheckpoint } from "agents/chat";
import {
  clearChatTerminal,
  buildChatRecoveringFrame,
  setChatRecovering
} from "agents/chat";
import type {
  ChatResponseResult,
  ChatRecoveryConfig,
  ChatRecoveryContext,
  ChatRecoveryOptions,
  MessageConcurrency,
  SaveMessagesOptions,
  SaveMessagesResult
} from "agents/chat";
import { nanoid } from "nanoid";
import {
  cancelTurn,
  CHAT_CLEARED,
  forgetTab,
  resumeChat,
  chatClientView,
  hasPendingToolInteraction,
  chatDispatch,
  stopAllTurns,
  chatTurnDefinition,
  giveUpSealedTurn,
  clearChat,
  parseProtocolMessage,
  type ChatArrival,
  type ChatDeps,
  type ChatLane,
  type ChatTurnInput
} from "agents/chat";

// Re-export lifecycle types from the shared chat toolkit so existing
// consumers (`import type { ChatResponseResult } from "@cloudflare/ai-chat"`)
// continue to work.
export type {
  ChatResponseResult,
  ChatRecoveryConfig,
  ChatRecoveryContext,
  ChatRecoveryExhaustedContext,
  ChatRecoveryProgressContext,
  ChatRecoveryOptions,
  MessageConcurrency,
  ResolvedChatRecoveryConfig,
  SaveMessagesOptions,
  SaveMessagesResult,
  SkippedTurnReason
} from "agents/chat";

export type ChatMessage = UIMessage;

/**
 * Schema for a client-defined tool sent from the browser.
 * These tools are executed on the client, not the server.
 *
 * **For most apps**, define tools on the server with `tool()` from `"ai"` —
 * you get schema-derived type safety, server-side execution, and simpler code.
 * Use `onToolCall` in `useAgentChat` for tools that need client-side execution.
 *
 * **For SDKs and platforms** where the tool surface is determined dynamically
 * by the embedding application at runtime, client tool schemas let the
 * client register tools the server does not know about at deploy time.
 *
 * Note: Uses `parameters` (JSONSchema7) rather than AI SDK's `inputSchema`
 * because this is the wire format. Runtime validation schemas cannot be
 * serialized.
 */
export type { ClientToolSchema } from "agents/chat";

/**
 * Options passed to the onChatMessage handler.
 */
export type OnChatMessageOptions = {
  /**
   * Unique ID for this chat message exchange.
   *
   * For initial user messages this is the client-generated ID from the
   * `CF_AGENT_USE_CHAT_REQUEST` WebSocket frame. For tool continuations
   * (auto-continue after client tool results or approvals) this is a
   * server-generated ID.
   */
  requestId: string;
  /** AbortSignal for cancelling the request */
  abortSignal?: AbortSignal;
  /**
   * Tool schemas sent from the client for dynamic tool registration.
   * These represent tools that will be executed on the client side.
   * Use `createToolsFromClientSchemas()` to convert these to AI SDK tool format.
   *
   * **For most apps**, you do not need this — define tools on the server with
   * `tool()` from `"ai"` and use `onToolCall` for client-side execution.
   *
   * **For SDKs and platforms** where tools are defined dynamically by the
   * client at runtime and the server does not know the tool surface ahead
   * of time, this field carries the client-provided tool schemas.
   */
  clientTools?: ClientToolSchema[];
  /**
   * Custom body data sent from the client via `prepareSendMessagesRequest`
   * or the AI SDK's `body` option in `sendMessage`.
   *
   * Contains all fields from the request body except `messages` and `clientTools`,
   * which are handled separately.
   *
   * During tool continuations (auto-continue after client tool results), this
   * contains the body from the most recent chat request. The value is persisted
   * to SQLite so it survives Durable Object hibernation. It is cleared when the
   * chat is cleared via `CF_AGENT_CHAT_CLEAR`.
   */
  body?: Record<string, unknown>;
  /**
   * Whether this turn is a continuation of a previous assistant message
   * (auto-continue after tool result, `continueLastTurn`, or recovery).
   *
   * Use this to adjust system prompts, select different models, skip
   * expensive context assembly, or log differently for continuations.
   */
  continuation?: boolean;
};

export { createToolsFromClientSchemas } from "agents/chat";

/**
 * Extension of Agent with built-in chat capabilities
 * @template Env Environment type containing bindings
 */
/** The chat module's turn definition, as AIChatAgent registers it. */
const CHAT_TURN_DEFINITION = "__cf_ai_chat_turn";

const NO_TABS: ReadonlySet<string> = new Set();

/** Whether each class overrides `continueLastTurn`, worked out once. */
const overridesContinue = new WeakMap<object, boolean>();

/**
 * Whether `agentClass` (or a class between it and `AIChatAgent`) defines its
 * own `continueLastTurn`. Asked before the class's first object is built:
 * `Agent` then puts a wrapper of every inherited method on the class's
 * prototype, which would read as an override.
 */
function overridesContinueLastTurn(agentClass: { prototype: object }): boolean {
  const known = overridesContinue.get(agentClass);
  if (known !== undefined) return known;
  let overridden = false;
  for (
    let proto: object | null = agentClass.prototype;
    proto && proto !== AIChatAgent.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    // A parent class built before: its prototype holds wrappers by now.
    const parent =
      proto === agentClass.prototype
        ? undefined
        : overridesContinue.get(proto.constructor);
    if (parent !== undefined) {
      overridden = parent;
      break;
    }
    if (Object.hasOwn(proto, "continueLastTurn")) {
      overridden = true;
      break;
    }
  }
  overridesContinue.set(agentClass, overridden);
  // Chat recovery does not call `continueLastTurn` any more, so an
  // override written to shape recovery has no effect there: said once.
  if (overridden) {
    console.warn(
      `[AIChatAgent] ${(agentClass as { name?: string }).name ?? "This agent"} overrides continueLastTurn(). ` +
        "Chat recovery no longer calls it: an interrupted turn is retried or " +
        "continued as the next attempt of its own run. Move what the override " +
        "did for recovery into onChatRecovery(); calls you make to " +
        "continueLastTurn() yourself still go through the override."
    );
  }
  return overridden;
}

export class AIChatAgent<
  Env extends Cloudflare.Env = Cloudflare.Env,
  State = unknown,
  Props extends object = object
> extends Agent<Env, State, Props> {
  /** Durable chat history for this Agent (lifts the pre-Sessions table). */
  readonly sessions = new Sessions({
    legacyFlatMessages: {
      table: LEGACY_MESSAGES_TABLE,
      parse: parseLegacyMessage
    }
  });

  /**
   * Byte budget for wake-time transcript hydration into {@link messages}.
   *
   * `onStart` hydrates through `session.getRecentHistory(budget, …)`. The
   * budget counts each stored row plus the continuation rows it was split
   * across, so it bounds isolate memory: an oversized transcript hydrates
   * as a bounded recent window
   * instead of exhausting the isolate. Durable storage is never truncated by
   * this — `sessions.session().getHistory()` still reads the full path, and
   * the streamed `get-messages` route still serves every message.
   *
   * Set to `Number.POSITIVE_INFINITY` (or any non-positive value) to disable
   * windowing and always hydrate the whole transcript.
   *
   * @default 32 * 1024 * 1024
   */
  hydrationByteBudget: number = 32 * 1024 * 1024;

  /**
   * The default linear conversation handle. The chat module and the app get
   * the same one from `sessions`.
   */
  readonly #session: Session = readV4PartsAsCurrent(this.sessions.session());

  /**
   * The Streams capability backing `_replyStreams`: chat's in-flight
   * output lives in the shared durable chunk log, readable by any
   * `streams.read()` consumer on this Durable Object.
   */
  readonly streams: Streams = createChatStreams();

  /**
   * Durable chat recovery configuration. Every chat turn runs in `runFiber`,
   * enabling `onChatRecovery` and `this.stash()` during streaming. Assign an
   * object to tune recovery budgets and terminal behavior.
   *
   * Assign this as a class field or in the constructor — NOT in `onStart()`.
   * On every wake the SDK evaluates recovery budgets (and may seal an
   * interrupted turn, firing `onExhausted`) before `onStart()` runs, so a config
   * set in `onStart()` is applied too late and the built-in defaults are used
   * for the recovery that matters. See {@link ChatRecoveryConfig}.
   */
  chatRecovery: ChatRecoveryConfig = true;

  /**
   * Inactivity watchdog for the live model/transport stream, in milliseconds.
   * If more than this many ms elapse between stream chunks, the turn is aborted
   * and routed into bounded recovery (the same continuation machinery as a
   * deploy or eviction interruption, #1626) rather than parking forever on a
   * hung provider.
   *
   * Default `0` disables the watchdog (opt-in), matching `@cloudflare/think`.
   * A value such as `60_000` (60s) is a reasonable starting point; tune it
   * above your slowest legitimate inter-chunk gap (slow reasoning models, long
   * tool calls) to avoid aborting healthy turns. Because the watchdog measures
   * the gap between chunks — not total turn duration — a steadily streaming
   * turn never trips it regardless of overall length.
   *
   * Assign as a class field or in the constructor, like {@link chatRecovery}.
   */
  chatStreamStallTimeoutMs = 0;

  /** Where every chat frame to tabs goes out (the shared `ChatFrames`). */
  private readonly _frames: ChatFrames = new ChatFrames({
    broadcast: (message, without) => this.broadcast(message, without),
    connections: () => this.getConnections(),
    reachesUnlisted: () => broadcastReachesUnlistedSockets(this),
    observed: () =>
      this._agentTool.tails.waiting ||
      this.broadcast !== AIChatAgent.prototype.broadcast,
    kv: this.ctx.storage.kv,
    // No tab is held back from a broadcast: the chat module offers a tab
    // its stream itself.
    resuming: NO_TABS,
    // Turns name their messages on their own frames (the chat module).
    storedOriginIds: () => undefined,
    recoveryOriginIds: () => undefined,
    clientView: (messages) => this._clientView(messages)
  });

  /** Rows a release before the chat module left, and their carry. */
  private readonly _released: ReleasedRows = new ReleasedRows({
    storage: this.ctx.storage,
    tasks: this.tasks,
    session: this.#session,
    definition: CHAT_TURN_DEFINITION,
    fiberName: (this.constructor as typeof AIChatAgent).CHAT_FIBER_NAME,
    deps: () => this._chatDeps(),
    lane: () => this._chatLane(),
    frames: this._frames,
    messages: () => this._stored(),
    persistMessages: (messages) => this.persistMessages(messages),
    requestContext: () => this._requestContextNow(),
    repairInterruptedToolPart: (part) => this.repairInterruptedToolPart(part),
    onChatRecovery: (context) => this.onChatRecovery(context),
    recoveryConfig: () => this.chatRecovery,
    setRecovering: (active) => this._setChatRecovering(active),
    isFacet: () => (this as unknown as { _isFacet?: boolean })._isFacet === true
  });

  /**
   * The list a tab is sent: the stored messages, then those the waiting
   * requests hold, in lane order, named in `queuedMessageIds` (a tab keeps
   * them apart and draws them last).
   */
  private _clientView<TMessage extends { id: string }>(
    messages: readonly TMessage[]
  ): { messages: TMessage[]; queuedMessageIds?: string[] } {
    return chatClientView(this.tasks, CHAT_TURN_DEFINITION, "", messages);
  }

  /** This agent's runs as an agent tool of a parent. */
  private readonly _agentTool: AgentToolChild = new AgentToolChild({
    deps: () => this._chatDeps(),
    lane: () => this._chatLane(),
    messages: () => this._stored(),
    openTurns: () => this._openChatTurns(),
    holdForStop: (settled) => this._holdForStop(settled),
    sql: this.ctx.storage.sql,
    inspectRun: (runId) => this.inspectAgentToolRun(runId),
    chunksOf: (runId, options) => this.getAgentToolChunks(runId, options),
    carried: () => this._released.agentToolCarry(),
    formatInput: (input, request) => this.formatAgentToolInput(input, request),
    output: (request, messages) => this.getAgentToolOutput(request, messages),
    summary: (request, output, messages) =>
      this.getAgentToolSummary(request, output, messages)
  });

  /** The news of this agent's detached runs, put into its chat. */
  private readonly _detached: DetachedNews = new DetachedNews({
    agent: this as unknown as Agent<Cloudflare.Env>,
    deps: () => this._chatDeps(),
    lane: () => this._chatLane(),
    messages: () => this._stored(),
    openTurns: () => this._openChatTurns(),
    holdForStop: (settled) => this._holdForStop(settled),
    keepAliveWhile: (fn) => this.keepAliveWhile(fn),
    wait: (runId) => this.tasks.wait(runId),
    persistMessages: (messages) => this.persistMessages(messages),
    serverTurn: (input) => this._turns.serverTurn(input)
  });

  /**
   * An agent-tool child this agent's turn waits on streamed: that counts as
   * the turn's progress, so its no-progress window does not run out while
   * the child works. At most one credit per 5 s, as released.
   */
  protected override async _onAgentToolStreamProgress(): Promise<void> {
    this._agentTool.creditProgress();
  }

  /**
   * Client tool schemas from the most recent chat request.
   * @internal Kept for subclasses written against earlier releases.
   */
  protected get _lastClientTools(): ClientToolSchema[] | undefined {
    return this._requestContextNow().clientTools;
  }
  protected set _lastClientTools(clientTools: ClientToolSchema[] | undefined) {
    void this._setRequestContext({ ...this._requestContextNow(), clientTools });
  }

  /**
   * Custom body data from the most recent chat request.
   * @internal Kept for subclasses written against earlier releases.
   */
  protected get _lastBody(): Record<string, unknown> | undefined {
    return this._requestContextNow().body;
  }
  protected set _lastBody(body: Record<string, unknown> | undefined) {
    void this._setRequestContext({ ...this._requestContextNow(), body });
  }

  /** @internal ai-chat 0.12's own tables, moved in the one migration. */
  protected override _releaseMigrationSteps() {
    return [
      ...super._releaseMigrationSteps(),
      migrateReleasedRequestContext,
      migrateReleasedChatProgress,
      removeEmptiedAgentToolTables
    ];
  }

  /** The chat module's stored request context: the tools and body of the last request. */
  private _requestContextNow(): {
    clientTools?: ClientToolSchema[];
    body?: Record<string, unknown>;
  } {
    const stored = this.#session.internal_configNow(CHAT_REQUEST_CONTEXT_KEY);
    if (stored === null) return {};
    try {
      return JSON.parse(stored) as {
        clientTools?: ClientToolSchema[];
        body?: Record<string, unknown>;
      };
    } catch {
      return {};
    }
  }

  /** Replace the stored request context (`{}` deletes it). */
  protected async _setRequestContext(context: {
    clientTools?: ClientToolSchema[];
    body?: Record<string, unknown>;
  }): Promise<void> {
    const kept = {
      ...(context.clientTools?.length && { clientTools: context.clientTools }),
      ...(context.body && { body: context.body })
    };
    await this.#session.internal_setConfig(
      CHAT_REQUEST_CONTEXT_KEY,
      Object.keys(kept).length > 0 ? JSON.stringify(kept) : null
    );
  }

  /** Default wait for trailing-edge debounced overlapping submits. */
  private static MESSAGE_DEBOUNCE_MS = 750;

  /**
   * Maximum number of messages to keep in SQLite storage.
   * When the conversation exceeds this limit, oldest messages are deleted
   * after each persist. Set to `undefined` (default) for no limit.
   *
   * This controls storage only — it does not affect what's sent to the LLM.
   * Use `pruneMessages()` from the AI SDK in your `onChatMessage` to control
   * LLM context separately.
   *
   * @example
   * ```typescript
   * class MyAgent extends AIChatAgent<Env> {
   *   maxPersistedMessages = 100; // Keep last 100 messages in storage
   * }
   * ```
   */
  maxPersistedMessages: number | undefined = undefined;

  /**
   * Controls how overlapping user submit requests behave while another chat
   * turn is already active or queued.
   *
   * - `"queue"` (default) — queue every submit and process them in order.
   * - `"latest"` — keep only the latest overlapping submit; superseded submits
   *   still persist their user messages, but do not start their own model turn.
   * - `"merge"` — queue overlapping submits, then collapse their trailing user
   *   messages into one combined user turn before the latest queued turn runs.
   * - `"drop"` — ignore overlapping submits entirely.
   * - `{ strategy: "debounce" }` — trailing-edge latest with a quiet window.
   *
   * This setting only applies to `sendMessage()` / `trigger: "submit-message"`
   * requests. Regenerations, tool continuations, approvals, clears, and
   * programmatic `saveMessages()` calls keep their existing serialized
   * behavior.
   */
  messageConcurrency: MessageConcurrency = "queue";

  /**
   * When enabled, waits for all MCP server connections to be ready before
   * calling `onChatMessage`. This prevents the race condition where
   * `getAITools()` returns an incomplete set because connections are still
   * restoring after Durable Object hibernation.
   *
   * - `false` (default) — non-blocking; `onChatMessage` runs immediately.
   * - `true` — waits indefinitely for all connections to settle.
   * - `{ timeout: number }` — waits up to `timeout` milliseconds.
   *
   * For lower-level control, call `this.mcp.waitForConnections()` directly
   * inside your `onChatMessage` instead.
   *
   * @example
   * ```typescript
   * class MyAgent extends AIChatAgent<Env> {
   *   waitForMcpConnections = true;
   * }
   * ```
   *
   * @example
   * ```typescript
   * class MyAgent extends AIChatAgent<Env> {
   *   waitForMcpConnections = { timeout: 10_000 };
   * }
   * ```
   */
  waitForMcpConnections: boolean | { timeout: number } = { timeout: 10_000 };

  /**
   * GenAI spans of this agent's turns go through it; set it to
   * `otlpTracing({ exporter: this.env.OTLP })`, or to the options
   * (`{ exporter: this.env.OTLP }`). Left unset, spans go to Workers'
   * native tracing. OTLP records content unless you set `content: false`.
   */
  tracing?: TracingConfig;

  /** This agent as the chat module's host: the app's hooks, called. */
  private readonly _turns: TurnHost = new TurnHost(this._forTurns());

  /** A stop's work goes on after the call that asked for it returns. */
  private _holdForStop(settled: Promise<void>): void {
    void this.keepAliveWhile(() => settled);
  }

  /** One of this agent's grouping spans around `run`. */
  private _chatSpan<T>(
    name: string,
    phase: string,
    attributes: Readonly<Record<string, string | number | boolean | undefined>>,
    run: () => T
  ): T {
    const given: Record<string, string | number | boolean> = {
      "cloudflare.agents.component": "ai_chat"
    };
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) given[key] = value;
    }
    return this._withAgentSpan(name, phase, given, run);
  }

  /**
   * @internal What a turn's `invoke_agent` span is written with.
   */
  protected _chatTracer(): AgentTracer {
    return this.tracing === undefined
      ? agentTracer
      : resolveTracing(this.tracing).tracer;
  }

  /** What the chat module is given: the agent's capabilities and its tabs. */
  private _chatDeps(): ChatDeps {
    return {
      span: (name, phase, attributes, run) =>
        this._chatSpan(name, phase, attributes, run),
      tasks: this.tasks,
      streams: this.streams,
      sessions: this.sessions,
      kv: this.ctx.storage.kv,
      // A turn's frames go out through `broadcast` (a terminal-only
      // agent-tool run's chunks stop there).
      webSockets: {
        getConnections: () => this.getConnections(),
        broadcast: (text, without) => this.broadcast(text, without)
      },
      sanitizeForPersistence: (message) =>
        this._sanitizeMessageForPersistence(message),
      // `messages` follows every stored write: a turn does not read the
      // stored messages again.
      heldMessages: () => this._stored(),
      // Whether `messages` starts at the stored path's first message (it
      // may be only the newest part that fits `hydrationByteBudget`): one
      // probe for the first held message's parent.
      heldIsWhole: async () => {
        const first = this._stored().at(0);
        return (
          first !== undefined &&
          (
            await this.#session.internal_storedPathRows({
              skip: 0,
              limit: 1,
              after: first.id
            })
          ).length === 0
        );
      },
      // A turn stopped while it waited to be retried ends here: the same
      // end every other turn reports (`onChatResponse`, its waiter).
      turnEnded: (result) => this._turns.host().hooks?.onResponse?.(result),
      emit: (type, payload) => {
        this._emit(type as ObservabilityEvent["type"], payload);
        // The live "recovering" status (#1620): on while a turn's recovery
        // is under way, off when it ends. Tabs are told on each change, and
        // one that connects meanwhile is told on connect.
        const recovering =
          type === "chat:recovery:scheduled" ||
          type === "chat:recovery:detected" ||
          type === "chat:recovery:attempt"
            ? true
            : type === "chat:recovery:completed" ||
                type === "chat:recovery:skipped" ||
                type === "chat:recovery:failed" ||
                type === "chat:recovery:exhausted"
              ? false
              : undefined;
        if (recovering !== undefined) {
          // One at a time, in order: a recovery's first events come
          // together (detected, its attempt, the retry scheduled), and the
          // status is sent on a change, not once per event.
          const previous = this._recoveringStatus;
          const set = this.keepAliveWhile(async () => {
            await previous;
            await this._setChatRecovering(
              recovering,
              typeof payload.requestId === "string"
                ? payload.requestId
                : undefined
            );
          });
          this._recoveringStatus = set.catch(() => undefined);
          void set.catch((error: unknown) =>
            console.error("[AIChatAgent] recovering status failed", error)
          );
        }
      }
    };
  }

  /** What the turn host is given; settings and `messages` are read live. */
  private _forTurns(): ConstructorParameters<typeof TurnHost>[0] {
    const agent = this;
    return {
      self: this as unknown as Agent<Cloudflare.Env>,
      tasks: this.tasks,
      session: this.#session,
      frames: this._frames,
      deps: () => this._chatDeps(),
      lane: () => this._chatLane(),
      span: (name, phase, attributes, run) =>
        this._chatSpan(name, phase, attributes, run),
      operation: (turn) =>
        openAISDKOperation(
          {},
          { tracer: this._chatTracer() },
          {
            experimental_telemetry: turnTelemetryV6(undefined, {
              className: this.tracing?.agentName ?? this.constructor.name,
              agentId: this.tracing?.agentId ?? this.name,
              conversationId: this.tracing?.conversationId ?? this.name,
              turn: { ...turn, admission: "queue" }
            })
          }
        ),
      getConnections: () => this.getConnections(),
      emit: (type, payload) => this._emit(type, payload),
      keepAliveWhile: (fn) => this.keepAliveWhile(fn),
      sanitize: (message) => this._sanitizeMessageForPersistence(message),
      agentToolTurnEnded: (result) => this._agentTool.turnEnded(result),
      onChatMessage: (onFinish, options) =>
        this.onChatMessage(onFinish, options),
      onChatResponse: (result) => this.onChatResponse(result),
      onChatRecovery: (context) => this.onChatRecovery(context),
      onError: (error) => this.onError(error),
      repairInterruptedToolPart: (part) => this.repairInterruptedToolPart(part),
      get messages() {
        return agent.messages;
      },
      set messages(messages: UIMessage[]) {
        agent.messages = messages;
      },
      get hydrationByteBudget() {
        return agent.hydrationByteBudget;
      },
      get maxPersistedMessages() {
        return agent.maxPersistedMessages;
      },
      get chatRecovery() {
        return agent.chatRecovery;
      },
      get chatStreamStallTimeoutMs() {
        return agent.chatStreamStallTimeoutMs;
      },
      get mcpWait() {
        return agent.waitForMcpConnections;
      },
      waitForMcpConnections: (options) => this.mcp.waitForConnections(options)
    };
  }

  /** The chat's lane: one turn at a time, joined as `messageConcurrency` says. */
  private _chatLane(): ChatLane {
    const concurrency = this.messageConcurrency;
    const arrival: ChatArrival =
      typeof concurrency === "object"
        ? {
            // A missing or invalid window falls back to the default.
            debounceMs:
              typeof concurrency.debounceMs === "number" &&
              Number.isFinite(concurrency.debounceMs) &&
              concurrency.debounceMs >= 0
                ? concurrency.debounceMs
                : AIChatAgent.MESSAGE_DEBOUNCE_MS
          }
        : concurrency;
    return {
      definition: CHAT_TURN_DEFINITION,
      lane: "chat",
      arrival,
      ...(this.maxPersistedMessages !== undefined && { trims: true }),
      // As in 0.12: a message edited under its id is answered anew, and
      // the replies after it go.
      editRestarts: true
    };
  }

  /** The chat module's turn definition, and the two a release ran under. */
  private _registerChatTurnTaskDefinition(): void {
    const released = this._released.definitions({
      keepAliveWhile: (fn) => this.keepAliveWhile(fn),
      withStash: (context, fn) => this._withFiberStash(context, fn)
    });
    this.tasks.register(
      (this.constructor as typeof AIChatAgent).CHAT_FIBER_NAME,
      released.turn
    );
    // The chat module's turn definition: every new turn runs here.
    this.tasks.register(
      CHAT_TURN_DEFINITION,
      chatTurnDefinition(this._chatDeps(), this._turns.host(), {
        name: CHAT_TURN_DEFINITION
      }),
      {
        // The alarm's memory-limit breaker sealed a turn's run: the turn is
        // given up (the terminal message, `onExhausted`) before Tasks
        // fails the run.
        onSealed: (runId) =>
          giveUpSealedTurn(this._chatDeps(), this._turns.host(), runId)
      }
    );
    // The recovery Task, which only finishes runs an earlier version
    // enqueued.
    this.tasks.register(CHAT_RECOVERY_TASK_NAME, released.recovery);
  }

  /**
   * Array of chat messages for the current conversation.
   *
   * Public and mutable for backwards compatibility. Framework code
   * generally writes through `saveMessages` / `persistMessages`, but
   * existing subclasses may still assign `this.messages = [...]` or
   * mutate the array directly.
   */
  messages: UIMessage[] = [];

  /** The stored messages: `messages` without a continuation's prompt. */
  private _stored(): UIMessage[] {
    return this._turns.continuePromptShown > 0
      ? withoutContinueCheckpoint(this.messages)
      : this.messages;
  }

  override broadcast(
    msg: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): void {
    // A chunk of a terminal-only agent-tool run reaches its parent through
    // the run's stream, not this agent's tabs.
    if (typeof msg === "string" && msg.includes('"id":"agent-tool:')) {
      if (this._agentTool.tails.frame(this._chatDeps(), msg) === "suppress")
        return;
    }
    super.broadcast(msg, without);
  }

  constructor(ctx: AgentContext, env: Env) {
    // Before `super`: the class's prototype is still as the app wrote it.
    overridesContinueLastTurn(new.target);
    super(ctx, env);
    this.lifecycle.use(this.sessions);
    this.lifecycle.use(this.streams);
    this._registerChatTurnTaskDefinition();
    this._withAgentSpan(
      "chat_initialization",
      "initialization",
      { "cloudflare.agents.component": "ai_chat" },
      (update) => {
        this._withAgentSpan(
          "initialize_chat_storage",
          "initialization",
          { "cloudflare.agents.component": "ai_chat" },
          () => {
            // Session storage is Sessions' business and is initialized by its
            // capability `onStart`; the constructor never reads or writes the
            // transcript. Legacy lift and hydration happen in `onStart`.
          }
        );

        // Rows an earlier release left, carried forward once, before any
        // turn runs: the request context, and (turn-task's step) a turn
        // that release left cut off.
        // What the one migration could not move yet (a root ran it in the
        // Agent's constructor): the release's key stays for the next start.
        if (
          this._releaseRanSince &&
          releasedChatRowsLeft(this.ctx.storage.sql)
        ) {
          this._releaseCarryNotDone();
        }
        this._released.upgrade(this._releaseRanSince);

        // A reply stream a release left: its legacy tables imported, and a
        // stream it left in flight found, for the carry of its turn.
        this._released.streams.open(this.streams, this.sql.bind(this), () =>
          storedAsFacet(this.ctx.storage.kv)
        );
        update({
          "cloudflare.agents.chat.active_stream.restored":
            this._released.streams.hasActiveStream()
        });
      }
    );

    // `this.messages` mirrors durable storage through the Sessions change
    // feed rather than being hand-patched at each write site.
    mirrorTranscript(
      this.#session,
      () => this.messages,
      (messages) => {
        this.messages = messages;
      }
    );

    const _onStart = this.onStart.bind(this);
    this.onStart = async (props?: Props) => {
      await this._withAgentSpan(
        "load_chat_messages",
        "startup",
        { "cloudflare.agents.component": "ai_chat" },
        async (update) => {
          // The list just read IS the stored chat, unless something else
          // touched the chat while it was read (a turn recovered during
          // the start): a turn may then take it without reading again.
          const trust = heldTrustIn(this.streams);
          const epoch = trust.epoch;
          this.messages = await hydrateMessages(
            this.#session,
            this.hydrationByteBudget
          );
          if (trust.epoch === epoch) trust.trusted = true;
          update({
            "cloudflare.agents.chat.messages.loaded": this.messages.length
          });
        }
      );
      return runAppStart(async () => _onStart(props));
    };

    const _onConnect = this.onConnect.bind(this);
    this.onConnect = async (connection: Connection, ctx: ConnectionContext) => {
      if (this._cf_requestTargetsSubAgent(ctx.request)) {
        return _onConnect(connection, ctx);
      }

      // A tab loads the transcript over HTTP. While requests wait, it is also
      // sent the message list, so it knows which messages are queued.
      // The HTTP transcript has the stored messages only; this list names
      // the queued ones, which a tab keeps apart and draws last.
      // One read of the lane answers both questions below.
      const open = this._openChatTurns();
      if (open.some((run) => run.status === "pending")) {
        const view = this._clientView(this._stored());
        if (view.queuedMessageIds) {
          this._frames.send(connection, {
            type: MessageType.CF_AGENT_CHAT_MESSAGES,
            connect: true,
            ...view
          });
        }
      }

      // A turn streams or waits to: the tab is offered its stream, or told
      // to wait for it (#1784) and offered it when it starts.
      // A turn being recovered: the tab is told so (#1620), whether it
      // waits for its next attempt with its stream open or between streams.
      const recoveringFrame = await buildChatRecoveringFrame(
        this.ctx.storage,
        MessageType.CF_AGENT_CHAT_RECOVERING,
        Date.now()
      );
      if (recoveringFrame) {
        sendIfOpen(connection, JSON.stringify(recoveringFrame));
      }
      if (open.length > 0) {
        await resumeChat(this._chatDeps(), this._chatLane(), connection);
      }
      // Call consumer's onConnect
      return _onConnect(connection, ctx);
    };

    const _onClose = this.onClose.bind(this);
    this.onClose = async (
      connection: Connection,
      code: number,
      reason: string,
      wasClean: boolean
    ) => {
      // The chat module forgets the tab: it waits for no stream.
      forgetTab(this._chatDeps(), connection.id);
      return _onClose(connection, code, reason, wasClean);
    };

    const _onMessage = this.onMessage.bind(this);
    this.onMessage = async (connection: Connection, message: WSMessage) => {
      if (!this._cf_connectionTargetsSubAgent(connection)) {
        // The chat module answers the chat protocol; a clear and a tab's
        // transcript push are this agent's.
        const event =
          typeof message === "string" ? parseProtocolMessage(message) : null;
        if (
          event &&
          event.type !== "clear" &&
          event.type !== "messages" &&
          typeof message === "string" &&
          (await chatDispatch(
            this._chatDeps(),
            this._chatLane(),
            connection,
            message,
            {
              // A request that waits behind another: the other tabs are
              // shown its messages at once, after the transcript, named as
              // queued. On acceptance: the dispatch returns only when the
              // request has ended.
              accepted: (requestId) => {
                if (this.tasks.peek(requestId)?.status === "pending") {
                  this._frames.broadcastMessages(this._stored(), [
                    connection.id
                  ]);
                  this._turns.shownQueued.add(requestId);
                }
              }
            }
          ))
        ) {
          return;
        }
        if (event?.type === "clear") {
          await this._clearFromTab(connection);
          return;
        }
        if (event?.type === "messages") {
          // A readonly tab's transcript is not stored: ignored, as if not
          // sent.
          if (this.isConnectionReadonly(connection)) return;
          await this._messagesFromTab(
            connection,
            event.messages as UIMessage[]
          );
          return;
        }
      }
      return _onMessage(connection, message);
    };

    const _onRequest = this.onRequest.bind(this);
    this.onRequest = async (request: Request) => {
      try {
        const url = new URL(request.url);
        if (url.pathname.split("/").pop() === "get-messages") {
          return new Response(transcriptJson(this.#session), {
            headers: { "content-type": "application/json" }
          });
        }
        return await _onRequest(request);
      } catch (e) {
        // `onError` observes the error and may replace it by throwing. If
        // it returns, the original error continues to the caller.
        await this.onError(e);
        throw e;
      }
    };
  }

  /**
   * Repair a single interrupted tool call — a tool part with no settled result,
   * left behind when a stream was cut off mid-flight (e.g. a SERVER tool whose
   * `execute()` died with an evicted isolate, leaving an `input-available`
   * orphan that nothing will ever resolve). Returns the replacement part that
   * takes its place in the transcript; `input` has already been normalized to a
   * valid object.
   *
   * The default flips it to an errored tool result so the record survives (no
   * "disappearing" tool call) and `convertToModelMessages` still gets a
   * tool-result for it, avoiding `AI_MissingToolResultsError` on the next
   * provider call. This mirrors `@cloudflare/think` so ai-chat RECOVERS an
   * interrupted server tool (repairs, then continues) instead of waiting on a
   * dead orphan until its budget is spent.
   *
   * Override to customize the repaired shape for client-resolved tools — e.g.
   * convert an interrupted question tool (no server `execute`, normally answered
   * by the user's next message) into a plain text part so the model sees it as
   * ordinary conversation rather than a tool error. A returned tool part MUST
   * carry a settled result (`output-available` / `output-error` /
   * `output-denied` or an `output` / `result` field); returning a non-tool part
   * (e.g. text) is fine.
   */
  protected repairInterruptedToolPart(
    part: UIMessage["parts"][number]
  ): UIMessage["parts"][number] {
    return interruptedToolPartAsError(part, {
      clientToolNames: clientResolvableToolNames(
        this._requestContextNow().clientTools
      )
    });
  }

  /**
   * `true` when the chat is waiting on a client: a tool call a client still
   * has to answer, or an approval it still has to give.
   *
   * Every unanswered call in the stored transcript counts, whatever its tool.
   * A reply is stored unanswered only when its stream finished on that call,
   * which is what a client tool does; a reply that was cut off has its dead
   * calls settled before it is stored. In the reply streaming now, only a
   * tool the client sent a schema for counts, because a server tool sits at
   * `input-available` while it runs.
   */
  protected hasPendingInteraction(): boolean {
    // Every unanswered call in the stored transcript counts, as the release
    // counts them; the client tools are the stored request's.
    return hasPendingToolInteraction({
      messages: this._stored(),
      streaming: null,
      clientToolNames: new Set(
        (this._lastClientTools ?? []).map((tool) => tool.name)
      )
    });
  }

  /**
   * The ids of the messages the chat's waiting turns hold: questions not
   * stored yet, which a turn stores when it starts.
   */
  protected _queuedMessageIds(): Set<string> {
    const ids = new Set<string>();
    for (const run of this._openChatTurns()) {
      if (run.status !== "pending") continue;
      const input = this.tasks.inputOf<ChatTurnInput>(run.runId);
      for (const message of input?.messages ?? []) ids.add(message.id);
    }
    return ids;
  }

  /** The chat's turns that wait or run in its lane. */
  protected _openChatTurns(): readonly { runId: string; status: string }[] {
    return this.tasks.peekList({
      definition: CHAT_TURN_DEFINITION,
      lane: "chat",
      status: ["pending", "running"],
      results: false,
      order: "oldest"
    });
  }

  /**
   * Waits until the conversation is fully stable — no active stream, no
   * pending client-tool interactions, and no queued continuation turns.
   *
   * Returns `true` when stable. Returns `false` if `timeout` expires before
   * a pending interaction resolves. Safe to call at any time; if there is
   * nothing pending it returns immediately.
   *
   * `pendingInteraction` replaces the check for a client still having
   * something to answer. It defaults to {@link hasPendingInteraction}.
   * Recovery passes {@link hasPendingClientInteraction}, which is the same
   * check unless a subclass overrides it.
   */
  protected async waitUntilStable(options?: {
    timeout?: number;
    pendingInteraction?: () => boolean;
  }): Promise<boolean> {
    const deadline =
      options?.timeout != null ? Date.now() + options.timeout : null;
    const pending =
      options?.pendingInteraction ?? (() => this.hasPendingInteraction());
    for (;;) {
      const [next] = this._openChatTurns();
      const left = deadline === null ? undefined : deadline - Date.now();
      if (left !== undefined && left <= 0) return false;
      if (next) {
        // Wait for the turn at the front of the lane, then look again.
        await this.tasks.wait(next.runId, {
          ...(left !== undefined && { timeoutMs: left })
        });
        continue;
      }
      // A turn's `onChatResponse` may start another.
      if (this._turns.responseDeliveries.size > 0) {
        await Promise.all(this._turns.responseDeliveries);
        continue;
      }
      if (!pending()) return true;
      // A reply waits on a client: its answer starts the next turn.
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(left ?? 50, 50))
      );
    }
  }

  /** A tab cleared the chat. */
  private async _clearFromTab(connection: Connection): Promise<void> {
    // The chat module's lane: its turns end, waiting or running.
    this._turns.shownQueued.clear();
    await clearChat(this._chatDeps(), this._chatLane());
    this.resetTurnState();
    await this.#session.clearMessages();
    // Drop any pending terminal record (#1645) so a stale exhaustion
    // can't replay onto a freshly-cleared (empty) conversation when a
    // client reconnects and runs the resume probe.
    await clearChatTerminal(this.ctx.storage);
    clearRecentChatTerminals(this.ctx.storage.kv);
    this._released.streams.clearAll();
    // `clearMessages()` above emptied `this.messages` through the
    // change feed.
    this._frames.broadcast({ type: MessageType.CF_AGENT_CHAT_CLEAR }, [
      connection.id
    ]);
    this._emit("message:clear");
  }

  /** A tab sent its transcript back. */
  private async _messagesFromTab(
    connection: Connection,
    messages: UIMessage[]
  ): Promise<void> {
    // A message a waiting request holds is stored when its turn
    // starts, not because a tab sent it back.
    const queued = this._queuedMessageIds();
    const transformedMessages = autoTransformMessages(messages).filter(
      (message) => !queued.has(message.id)
    );
    // Its messages answer the server's tool calls; they do not make them.
    // The agent's list can be only the chat's newest part
    // (`hydrationByteBudget`): a reply the tab sends from before it is
    // looked up in storage, so the calls it holds are the stored ones.
    const stored = this._stored();
    const held = new Set(stored.map((message) => message.id));
    const older = transformedMessages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !held.has(message.id) &&
          message.parts.some((part) => "toolCallId" in part)
      )
      .map((message) => message.id);
    const known: UIMessage[] = [];
    for (let i = 0; i < older.length; i += 64) {
      const found = await this.#session.internal_messagesById(
        older.slice(i, i + 64)
      );
      known.push(...autoTransformMessages([...found.values()]));
    }
    await this.persistMessages(
      onlyServerToolCalls(transformedMessages, [...known, ...stored]),
      [connection.id]
    );
  }

  /**
   * Aborts the active turn and invalidates queued continuations. Call this
   * when intercepting `CF_AGENT_CHAT_CLEAR` before the SDK sees the message —
   * the built-in handler calls it automatically.
   */
  protected resetTurnState(): void {
    // The chat module's turns end as a clear ends them (nothing they stream
    // is kept); an agent-tool run's turn ends with them.
    this._holdForStop(
      stopAllTurns(this._chatDeps(), this._chatLane(), CHAT_CLEARED).then(
        // The replies settled agent-tool runs kept go with the chat.
        () => reclaimAgentToolStreams(this._chatDeps())
      )
    );
    this._turns.chatResponses.length = 0;
  }

  /**
   * Abort a single in-flight chat turn by request id.
   *
   * Equivalent to the cancel path that fires when a client sends a
   * `chat-request-cancel` WebSocket message — the inference loop's
   * signal aborts and the turn's `ChatResponseResult` reports
   * `status: "aborted"`. No-op if no controller exists for `requestId`.
   *
   * Most callers don't have the request id and want
   * {@link abortAllRequests} instead. Prefer
   * {@link SaveMessagesOptions.signal} when driving a turn
   * programmatically — it threads the abort intent in from the start
   * without requiring the caller to know the id.
   */
  protected abortRequest(requestId: string, reason?: unknown): void {
    this._holdForStop(
      cancelTurn(
        this._chatDeps(),
        requestId,
        reason === undefined ? undefined : String(reason)
      ).then(() => {})
    );
  }

  /**
   * Abort every in-flight chat turn on this agent.
   *
   * Aborts all controllers in the registry and clears it. Used by
   * subclasses that drive single-purpose turns (e.g. an RPC-driven
   * sub-agent helper that runs one turn at a time) and want a coarse
   * "cancel whatever is running" handle without tracking request ids.
   *
   * A turn still waiting in the queue is aborted too: it ends `aborted`
   * when it reaches the front, stores nothing and does not call the model.
   *
   * Every auto-continuation that waits to run is dropped too, whether a
   * turn is running or not. A tool result that arrives afterwards continues
   * as usual.
   *
   * Does NOT invalidate queued turns or submit concurrency state — use
   * {@link resetTurnState} for the full teardown that runs on `chat-clear`.
   */
  protected abortAllRequests(reason?: unknown): void {
    const deps = this._chatDeps();
    const why = reason === undefined ? undefined : String(reason);
    this._holdForStop(stopAllTurns(deps, this._chatLane(), why).then(() => {}));
  }

  /**
   * What chat recovery asks before it waits, parks or gives up: is a client
   * still to answer something? The same check as
   * {@link hasPendingInteraction} by default. The two used to differ: this
   * one ignored a server tool call that died with its isolate. Such a call is
   * now settled when its cut-off reply is stored, so neither sees one.
   *
   * Override it to change what recovery waits for without changing what
   * {@link waitUntilStable} waits for elsewhere.
   */
  protected hasPendingClientInteraction(): boolean {
    return this.hasPendingInteraction();
  }

  /**
   * Handle incoming chat messages and generate a response
   * @param onFinish Callback to be called when the response is finished
   * @param options Options including abort signal and client-defined tools
   * @returns Response to send to the client or undefined
   */
  async onChatMessage(
    // oxlint-disable-next-line eslint(no-unused-vars) -- params used by subclass overrides
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    // oxlint-disable-next-line eslint(no-unused-vars) -- params used by subclass overrides
    _options?: OnChatMessageOptions
  ): Promise<Response | undefined> {
    throw new Error(
      "received a chat message, override onChatMessage and return a Response to send to the client"
    );
  }

  /**
   * Called after a chat turn completes and the assistant message has been
   * persisted. The turn lock is released before this hook runs, so it is
   * safe to call `saveMessages` from inside.
   *
   * Fires for all turn completion paths: WebSocket chat requests,
   * `saveMessages`, and auto-continuation.
   *
   * Responses triggered from inside `onChatResponse` (e.g. via `saveMessages`)
   * do not fire `onChatResponse` recursively.
   *
   * The default implementation is a no-op.
   *
   * @param result - Information about the completed turn
   *
   * @example
   * ```ts
   * class MyAgent extends AIChatAgent<Env> {
   *   protected async onChatResponse(result: ChatResponseResult) {
   *     if (result.status === "completed") {
   *       this.broadcast(JSON.stringify({ streaming: false }));
   *     }
   *   }
   * }
   * ```
   */
  protected onChatResponse(
    // oxlint-disable-next-line eslint(no-unused-vars) -- params used by subclass overrides
    _result: ChatResponseResult
  ): void | Promise<void> {}

  /**
   * Override this method to apply custom transformations to messages before
   * they are persisted to storage. This hook runs **after** the built-in
   * sanitization (OpenAI metadata stripping, Anthropic provider-executed tool
   * payload truncation, empty reasoning part filtering).
   *
   * The default implementation returns the message unchanged.
   *
   * @param message - The pre-sanitized message about to be persisted
   * @returns The transformed message to persist
   *
   * @example
   * ```ts
   * class MyAgent extends AIChatAgent<Env> {
   *   protected sanitizeMessageForPersistence(
   *     message: UIMessage
   *   ): UIMessage {
   *     return {
   *       ...message,
   *       parts: message.parts.map(part => {
   *         if ("output" in part && typeof part.output === "string"
   *             && part.output.length > 1000) {
   *           return { ...part, output: "[redacted]" };
   *         }
   *         return part;
   *       })
   *     };
   *   }
   * }
   * ```
   */
  protected sanitizeMessageForPersistence(
    // oxlint-disable-next-line eslint(no-unused-vars) -- params used by subclass overrides
    message: UIMessage
  ): UIMessage {
    return message;
  }

  /**
   * Convert an agent-tool input payload into the synthetic user message that
   * starts a headless `AIChatAgent` turn.
   */
  protected formatAgentToolInput(
    input: unknown,
    request: { runId: string }
  ): UIMessage {
    let text: string;
    try {
      text = typeof input === "string" ? input : JSON.stringify(input, null, 2);
    } catch {
      text = String(input);
    }

    return {
      id: `agent-tool-${request.runId}-input`,
      role: "user",
      parts: [{ type: "text", text }]
    };
  }

  override async reportProgress<T = unknown>(
    progress: AgentToolProgress<T>,
    options?: { persist?: boolean }
  ): Promise<void> {
    const result = this._agentTool.progress.report(progress, options);
    if (result === "inactive") {
      console.warn(
        "[ai-chat] reportProgress() was called outside of an active agent-tool run; ignoring. Call it from within an onChatMessage turn that is running as a sub-agent."
      );
    }
  }

  /**
   * Override to return structured agent-tool output instead of the default
   * final assistant text.
   */
  protected getAgentToolOutput(
    _request: { runId: string; input: unknown },
    messagesAfterStart: readonly UIMessage[]
  ): unknown {
    return latestAssistantText(messagesAfterStart);
  }

  /**
   * Override to customize the concise summary stored on the parent run.
   */
  protected getAgentToolSummary(
    _request: { runId: string; input: unknown },
    output: unknown,
    messagesAfterStart: readonly UIMessage[]
  ): string {
    if (typeof output === "string") return output;
    if (output === undefined) {
      return latestAssistantText(messagesAfterStart) ?? "";
    }
    try {
      return JSON.stringify(output);
    } catch {
      return String(output);
    }
  }

  protected override async _runDetachedDelivery(
    invoke: () => Promise<void>,
    options?: { serialize?: boolean }
  ): Promise<void> {
    await this._detached.deliver(invoke, options);
  }

  /**
   * Format the message injected by `detached: { notify }` when a background run
   * finishes. Override to customize the prose, or return an empty string to
   * suppress the notification for a given outcome.
   */
  protected formatDetachedCompletion(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): string {
    return detachedCompletionText(run, result);
  }

  /**
   * Targeted completion hook for `detached: { notify }`. Auto-wired by
   * `runAgentTool` (resolved by name so the base `Agent` stays decoupled from the
   * chat layer). Injects the formatted completion as a user turn so the model
   * reacts to the background result. Idempotent per run + status (deterministic
   * message id), so an exactly-once finish — or a soft give-up followed by a real
   * completion — never injects a duplicate, while a give-up and a later real
   * completion surface as two distinct messages.
   */
  async _cfDetachedNotifyFinish(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): Promise<void> {
    const text = this.formatDetachedCompletion(run, result);
    if (!text) return;
    await this._detached.inject(
      `detached-finish:${run.runId}:${result.status}`,
      "user",
      text,
      {
        source: run.notifySource ?? "detached-agent-tool",
        runId: run.runId,
        agentType: run.agentType,
        status: result.status
      },
      { react: true }
    );
  }

  /**
   * Format the message injected when a `detached: { onMilestones }` milestone is
   * reached. Override to customize the prose (or return an empty string to
   * suppress a given milestone).
   */
  protected formatDetachedMilestone(
    run: AgentToolRunInfo,
    milestone: AgentToolMilestone
  ): string {
    return detachedMilestoneText(run, milestone);
  }

  /**
   * Targeted milestone hook for `detached: { onMilestones }`. Idempotent per run
   * + milestone NAME (deterministic message id), so the warm tail and the cold
   * backbone reconcile converge to at most one message.
   *
   * - `"narrate"` (default): a synthetic **assistant** message injected directly
   *   — no model turn.
   * - `"react"`: a **user** message followed by a model turn so the agent
   *   responds to the milestone.
   */
  protected override async _deliverDetachedMilestone(
    run: AgentToolRunInfo,
    milestone: AgentToolMilestone,
    mode: "react" | "narrate"
  ): Promise<void> {
    const text = this.formatDetachedMilestone(run, milestone);
    if (!text) return;
    await this._detached.inject(
      `detached-ms:${run.runId}:${milestone.name}`,
      mode === "narrate" ? "assistant" : "user",
      text,
      {
        source: run.notifySource ?? "detached-agent-tool",
        runId: run.runId,
        agentType: run.agentType,
        milestone: milestone.name
      },
      { react: mode === "react" }
    );
  }

  /**
   * Start this agent as an agent-tool run for a parent.
   *
   * @param options.signal - Aborting it cancels the run, the same as
   *   {@link cancelAgentToolRun}. An `AbortSignal` does not cross a Durable
   *   Object RPC call, so it works for a caller in the same isolate. A
   *   parent that reaches this agent over RPC cancels with
   *   `cancelAgentToolRun(runId, reason)`.
   */
  async startAgentToolRun(
    input: unknown,
    options: {
      runId: string;
      signal?: AbortSignal;
      eventDelivery?: AgentToolEventDelivery;
    }
  ): Promise<AgentToolRunInspection> {
    return this._agentTool.start(input, options);
  }

  async cancelAgentToolRun(runId: string, reason?: unknown): Promise<void> {
    await this._agentTool.cancel(runId, reason);
  }

  async inspectAgentToolRun(
    runId: string,
    _options?: { reconcile?: boolean }
  ): Promise<AgentToolRunInspection | null> {
    return this._agentTool.inspect(runId);
  }

  async getAgentToolChunks(
    runId: string,
    options?: { afterSequence?: number }
  ): Promise<AgentToolStoredChunk[]> {
    return this._agentTool.chunks(runId, options);
  }

  async tailAgentToolRun(
    runId: string,
    options?: { afterSequence?: number; signal?: AbortSignal }
  ): Promise<ReadableStream<AgentToolStoredChunk>> {
    return this._agentTool.tail(runId, options);
  }

  /**
   * Persist messages and trigger `onChatMessage()` for a new response.
   *
   * Waits for any active chat turn to finish before starting, so scheduled
   * or programmatic messages never overlap an in-flight stream.
   *
   * Pass a function to derive the next message list from the latest
   * persisted `this.messages` when the turn actually starts. This avoids
   * stale baselines when multiple `saveMessages()` calls queue up behind
   * active work:
   *
   * ```ts
   * await this.saveMessages((messages) => [...messages, syntheticMessage]);
   * ```
   *
   * Pass `options.signal` to cancel the turn from outside without knowing
   * the internally-generated request id. The signal is linked to the
   * registry's controller for this turn — when it aborts, the inference
   * loop's signal aborts and the result reports `status: "aborted"`.
   * A signal already aborted, or one that aborts while the turn waits in the
   * queue, stops the turn before it starts: nothing is stored, `onChatMessage`
   * and `onChatResponse` are not called, and the result reports
   * `status: "aborted"`.
   *
   * Returns `{ requestId, status, error? }` where `status` is `"completed"`
   * when the turn ran, `"error"` when the stream reported an error,
   * `"skipped"` when the chat was cleared, or `"aborted"` when an external
   * signal cancelled it mid-stream.
   */
  async saveMessages(
    messages:
      | UIMessage[]
      | ((
          currentMessages: readonly UIMessage[]
        ) => UIMessage[] | Promise<UIMessage[]>),
    options?: SaveMessagesOptions
  ): Promise<SaveMessagesResult> {
    // The messages are worked out once the turns ahead have run, against
    // the transcript as they left it.
    // Queued at once. A function is worked out against the transcript now;
    // the turn carries only the messages the transcript does not hold, and
    // stores them when it starts, after the replies ahead of it.
    if (options?.signal?.aborted) {
      return { requestId: nanoid(), status: "aborted", reason: "stopped" };
    }
    const resolved =
      typeof messages === "function"
        ? await messages(this._stored())
        : messages;
    return this._turns.serverTurn(
      { trigger: "server", messages: resolved },
      { ...(options?.signal && { signal: options.signal }) }
    );
  }

  /**
   * Trigger a continuation of the last assistant message without inserting
   * a new user message. The LLM sees the full conversation (including the
   * partial assistant response) and generates a continuation that appends
   * to the same message.
   *
   * This uses `continuation: true` in `_reply`, which clones the last
   * assistant message and appends new parts to it — the same mechanism
   * used by tool auto-continuation.
   *
   * Returns early if there is no assistant message to continue from.
   *
   * Pass `options.signal` to cancel the continuation from outside —
   * matches the {@link saveMessages} contract.
   */
  protected async continueLastTurn(
    body?: Record<string, unknown>,
    options?: SaveMessagesOptions
  ): Promise<SaveMessagesResult> {
    // The chat module decides: no reply to continue, a reply waiting on a
    // client, or a reply that holds nothing (removed, its question
    // answered again).
    return this._turns.serverTurn(
      {
        trigger: "server",
        mode: "continue",
        ...(body && { body })
      },
      {
        ...(options?.signal && { signal: options.signal }),
        storeContext: body !== undefined
      }
    );
  }

  // ── Chat recovery via fibers ──────────────────────────────────────

  /**
   * Context passed to `onChatRecovery` when an interrupted chat stream
   * is detected after DO restart.
   */
  static readonly CHAT_FIBER_NAME = "__cf_internal_chat_turn";

  /**
   * Set or clear the live "recovering…" status (#1620). Persists a durable
   * record (so set/clear stay consistent across the isolates a recovery spans)
   * and broadcasts a `CF_AGENT_CHAT_RECOVERING` frame on a genuine transition.
   * The status is also replayed on connect (`_buildRecoveringConnectFrame`) so a
   * client connecting mid-recovery isn't left looking frozen; the terminal
   * outcome is surfaced separately over the resume handshake (#1645).
   */
  /** The last change of the recovering status asked for, done or under way. */
  private _recoveringStatus: Promise<void> = Promise.resolve();

  private async _setChatRecovering(
    active: boolean,
    requestId?: string
  ): Promise<void> {
    await setChatRecovering(active, requestId, {
      storage: this.ctx.storage,
      messageType: MessageType.CF_AGENT_CHAT_RECOVERING,
      broadcast: (frame) => this._frames.broadcast(frame as OutgoingMessage),
      now: Date.now()
    });
  }

  /**
   * A chat turn's fiber row an older version left in the fiber ledger: recover
   * it like a replayed chat-turn Task run. Every other fiber is the app's.
   */
  protected override async _handleInternalFiberRecovery(
    ctx: FiberRecoveryContext
  ): Promise<boolean> {
    const prefix =
      (this.constructor as typeof AIChatAgent).CHAT_FIBER_NAME + ":";
    if (!ctx.name.startsWith(prefix)) return false;
    await this._released.recoverTurn({
      requestId: ctx.name.slice(prefix.length),
      persisted: ctx.snapshot,
      createdAt: ctx.createdAt
    });
    return true;
  }

  /**
   * Called when an interrupted chat stream is detected after restart.
   * Return options to control recovery:
   *
   * - `{}` (default): persist partial response + schedule continuation
   * - `{ continue: false }`: persist but don't continue
   * - `{ persist: false, continue: false }`: handle everything yourself
   *
   * `ctx.recoveryData` contains any data checkpointed via `this.stash()`
   * during the turn (e.g., OpenAI `responseId`). If recovery happens before
   * any stream chunks exist and the latest message is still the unanswered
   * user message from the interrupted turn, the framework retries that turn
   * automatically unless continuation is disabled.
   */
  protected async onChatRecovery(
    // oxlint-disable-next-line @typescript-eslint/no-unused-vars -- overridable hook
    _ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions | void> {
    return {};
  }

  /** A continue an earlier version scheduled by name: carried onto the lane. */
  async _chatRecoveryContinue(data?: ChatRecoveryContinueData): Promise<void> {
    if (data) await this._released.carryRecovery("continue", data);
  }

  /** A retry an earlier version scheduled by name: carried onto the lane. */
  async _chatRecoveryRetry(data?: ChatRecoveryRetryData): Promise<void> {
    if (data) await this._released.carryRecovery("retry", data);
  }

  /**
   * Store `messages` as the transcript and broadcast it to every tab except
   * `excludeBroadcastIds`. A message whose stored copy is the same is not
   * written again. Override it to see or change what is stored; call
   * `super.persistMessages` to write.
   *
   * A persist a turn makes (a client request's messages, the turn's reply)
   * writes nothing once the chat was cleared since the turn started, checked
   * before each write. The check follows the call through an override, and
   * ends when that call returns: a persist started from work the override
   * left running writes as any other call does.
   *
   * Appending a message while a client tool call is waiting on its result
   * (a status note, say) moves the conversation on. When the result
   * arrives it is stored, but the reply is not continued: the next turn
   * reads the result. See `chat:continuation:dropped` with `moved_on`.
   */
  async persistMessages(
    messages: UIMessage[],
    excludeBroadcastIds: string[] = [],
    /** @internal */
    options?: { _deleteStaleRows?: boolean }
  ) {
    // A write from outside a turn's own flow: a turn reads the stored chat
    // before the agent's list stands in for it again.
    distrustHeld(this.streams);
    // Snapshot the pre-write transcript: `this.messages` is mirrored from the
    // change feed and therefore mutates as the writes below land.
    const priorMessages = [...this._stored()];
    const { merged: mergedMessages, toWrite } = planPersist(
      withoutContinueCheckpoint(messages),
      priorMessages,
      (message) => this._sanitizeMessageForPersistence(message)
    );
    for (const message of toWrite) {
      await this.#session.upsertMessage(message);
    }
    if (options?._deleteStaleRows) {
      await this._deleteMessagesByIds(
        staleMessageIds(mergedMessages, priorMessages, this._stored())
      );
    }
    if (this.maxPersistedMessages != null) {
      await this._deleteMessagesByIds(
        await rowsPastRetention(this.#session, this.maxPersistedMessages)
      );
    }

    this._frames.broadcastMessages(mergedMessages, excludeBroadcastIds);
  }

  /**
   * Applies the ai-chat-specific normalization Sessions does not do.
   *
   * Sessions already strips OpenAI ephemeral fields (itemId,
   * reasoningEncryptedContent) and drops truly empty reasoning parts on every
   * write, so those steps are not repeated here.
   *
   * Pipeline:
   *
   * 1. **Truncate provider-executed tool payloads**: Server-side tool
   *    executions (e.g. Anthropic code_execution, text_editor) can produce
   *    200KB+ payloads in `input` and `output`. These are truncated since the
   *    model has already consumed the results.
   *
   * 2. **User hook**: Calls the overridable `sanitizeMessageForPersistence()`
   *    method, allowing subclasses to apply custom transformations.
   *
   * @param message - The message to sanitize
   * @returns A new message with ai-chat's normalization applied
   */
  private _sanitizeMessageForPersistence(message: UIMessage): UIMessage {
    // ai-chat-specific: truncate large payloads in provider-executed tool parts
    const parts = message.parts.map((part) =>
      truncateProviderToolPayloads(part)
    ) as UIMessage["parts"];

    // Run user-overridable hook last
    return this.sanitizeMessageForPersistence({
      ...message,
      parts
    });
  }

  /**
   * Delete message rows through Sessions. The change feed removes them from
   * `this.messages`.
   */
  private async _deleteMessagesByIds(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.#session.deleteMessages(ids);
  }

  /**
   * When the DO is destroyed, cancel all pending requests and clean up resources
   */
  async destroy() {
    this._released.streams.destroy();
    await super.destroy();
  }
}
