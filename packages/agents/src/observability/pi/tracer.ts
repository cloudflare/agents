/**
 * GenAI agent tracing for a pi-durable harness.
 *
 * pi reports its own telemetry through a `TelemetryContext` (pi-telemetry):
 * `pi.durable.submit` per admission, `pi.durable.phase` per task phase
 * (generation, tool, compaction), and pi-ai's `pi.ai.request` per model
 * request. Those carry IDs only, never content, and aren't the GenAI
 * semantic conventions. This module is a `TelemetryContext` that re-shapes
 * them into the conventions' spans:
 *
 *   invoke_agent {agent}            one pi run: its inputs until it settles
 *   ├─ chat {model}                 one pi.ai.request, or pi.ai.poll that answers
 *   ├─ execute_tool {tool}          one pi.tool task
 *   │  └─ invoke_agent {subagent}   a run a tool started (pi's subagent pattern)
 *   └─ chat {model}
 *
 * Content (prompts, answers, tool arguments and results) comes from a hooks
 * extension, which reads what pi's telemetry leaves out, and is recorded as
 * the recording ladder allows.
 *
 * A run outlives the process that started it: pi resumes it after an
 * eviction or a deploy. So spans are written when they end, under IDs that
 * survive a restart:
 *
 * - A run's IDs and start time are its trace context. pi stores the carrier
 *   `propagation.inject()` returns with the run's tasks, and starts each
 *   phase from it, so a resumed phase knows its run. `invoke_agent` is
 *   written once, when the run settles: a run is one span, in one trace.
 * - An `execute_tool` span's ID is derived from its trace and pi's task ID,
 *   so a tool that a restart interrupts is written once, under the ID its
 *   subagent already points at.
 * - A nested call, one a running tool made, is its own task, which pi
 *   creates with a carrier injected from the calling tool's phase. That
 *   carrier also names the calling tool's span, so the nested call's
 *   `execute_tool` nests under it, in any process.
 * - What else a span needs that a later process can't learn again is in the
 *   carrier, such as a tool task's creation time, the start of its
 *   `execute_tool`. A run's usage is on its `chat` spans, not summed on
 *   `invoke_agent`.
 * - What the host says a tool call is (`identifyTool`) comes after its
 *   task's carrier is written, so it's kept in the host's `state`, when it
 *   gives one, until the call's span is written. Nothing else is.
 * - A model request or tool interrupted mid-flight is never written: pi
 *   reruns it, and the rerun is its span.
 */
import type {
  AssistantMessage,
  JsonObject,
  Message
} from "@earendil-works/pi-ai";
import {
  GenerationTask,
  hook,
  ProviderDoc,
  ToolTask,
  type CommitObserver,
  type ConversationId,
  type DocumentReader,
  type Extension,
  type GenerationHooks,
  type CommitChange,
  type ToolExecutionResult
} from "@earendil-works/pi-durable";
import type {
  SpanAttributes,
  SpanLink,
  SpanOptions,
  SpanStatus,
  TelemetryCarrier,
  TelemetryContext,
  TelemetryPropagation,
  TelemetrySpan
} from "@earendil-works/pi-telemetry";
import { spanName, normalizeProviderName } from "../genai/names";
import type { NativeSpan, NativeTracing } from "../tracing/native";
import { anchored } from "../otlp/anchor";
import {
  fitContent,
  fitPayloads,
  type SpanContent,
  type ToolDefinition
} from "../otlp/content";
import {
  type Attributes,
  errorType,
  type Exporter,
  newSpanId,
  newTraceId,
  SpanKind,
  type SpanRecord,
  stableSpanId,
  type TracingWarning
} from "../otlp/otlp";
import type { TracingContent } from "../otlp/recording";
import {
  ATTR,
  finishReason,
  outputMessages,
  piInput,
  systemPrompt,
  textOf,
  toolNames,
  usageAttributes
} from "./content";
import { runInToolSpan } from "../tracing/tool-span";
import type { AgentSpan, TraceAttributes } from "../tracing/tracer";
import { ourPart } from "./tee";

/** The extension that reads content. Installing another of this name replaces it. */
const EXTENSION_NAME = "agents.tracing";
/** pi's phase outcomes that end a task; others (`next=…`, `waiting`, `sleeping`) continue it. */
const TERMINAL_OUTCOMES = new Set(["done", "faulted", "aborted"]);
/** Ended tool tasks remembered, to ignore their late phases. */
const MAX_ENDED_TOOLS = 1024;
/** Runs written, remembered, so their later phases don't open them again. */
const MAX_WRITTEN_RUNS = 1024;
/** Queued admissions remembered until their run starts (`Tracer.queued`). */
export const MAX_QUEUED_RUNS = 256;
/** Attribute namespaces tracing sets itself, which a host's `attributes` can't. */
const RESERVED_PREFIXES = ["gen_ai.", "pi."];
/** Keys in the host's `state`: a call's `PiToolIdentity`, by its span's ID. */
const IDENTITY_KEY = "agents.tracing.tool-identity:";
/** `gen_ai.agent.name` of a root run when the host's `agentName` gives none. */
const DEFAULT_AGENT_NAME = "pi";

// ---------------------------------------------------------------- carrier

/**
 * The carrier pi stores with a run's tasks and submissions: W3C
 * `traceparent` for the trace and the run's span, and the package's own keys
 * for the rest. Nothing but this tracer reads them; pi-telemetry says a
 * carrier's format is its adapter's.
 */
const CARRIER = {
  /** Epoch ms the run was admitted. */
  start: "agents.tracing.start",
  /** `gen_ai.agent.name` of the run. */
  agent: "agents.tracing.agent",
  /** pi's conversation ID. */
  piConversation: "agents.tracing.pi-conversation",
  /** `gen_ai.conversation.id` of the run, once known. */
  conversation: "agents.tracing.conversation",
  /** The span the run's `invoke_agent` is under: a subagent's tool call, or a caller's span. */
  parent: "agents.tracing.parent",
  /**
   * On a task a tool call created, at any depth: the call's span, which a
   * nested call's span nests under and a run the task submits to another
   * conversation is a subagent of.
   */
  tool: "agents.tracing.tool",
  /** The calling tool's name, beside `tool`: a subagent's default name, in every process. */
  toolName: "agents.tracing.tool-name",
  /**
   * Epoch ms the carrier was injected: for a task, when it was created, so
   * a tool task's `execute_tool` starts there in every process.
   */
  created: "agents.tracing.created"
} as const;

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

function parseTraceparent(
  value: string | undefined
): { traceId: string; spanId: string } | undefined {
  const match = value === undefined ? null : TRACEPARENT.exec(value);
  if (!match) return undefined;
  const [, version, traceId, spanId] = match;
  if (version === "ff" || traceId === undefined || spanId === undefined)
    return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return { traceId, spanId };
}

/** A carrier, read. */
type CarrierRun = {
  traceId: string;
  spanId: string;
  start?: number;
  agent?: string;
  piConversation: number;
  conversation?: string;
  parent?: string;
  tool?: string;
  toolName?: string;
  created?: number;
};

type ParsedCarrier =
  | { kind: "run"; run: CarrierRun }
  /** A `traceparent` this tracer didn't write, such as one a server took from a request. */
  | { kind: "remote"; traceId: string; spanId: string };

function parseCarrier(
  carrier: TelemetryCarrier | undefined
): ParsedCarrier | undefined {
  if (carrier === undefined) return undefined;
  const traceparent = parseTraceparent(carrier.traceparent);
  if (traceparent && carrier[CARRIER.start] === undefined)
    return { kind: "remote", ...traceparent };
  if (traceparent) {
    return {
      kind: "run",
      run: {
        ...traceparent,
        start: Number(carrier[CARRIER.start]) || undefined,
        agent: carrier[CARRIER.agent],
        piConversation: Number(carrier[CARRIER.piConversation]),
        conversation: carrier[CARRIER.conversation],
        parent: carrier[CARRIER.parent],
        tool: carrier[CARRIER.tool],
        toolName: carrier[CARRIER.toolName],
        created: Number(carrier[CARRIER.created]) || undefined
      }
    };
  }
  return undefined;
}

// ------------------------------------------------------------ public types

export type { Recording } from "../otlp/recording";

/**
 * What content spans record. `content` turns every kind on or off at once,
 * and a kind set on its own overrides it: `{ content: true, errors: false }`
 * is everything but error text. Content is on by default.
 * IDs, names, models, usage, timings, statuses and the
 * spans' structure are recorded whenever tracing is on.
 */
export type PiTracingContent = TracingContent;

/** The context pi gives its hooks. */
type HookContext = Parameters<GenerationHooks["afterResponse"]>[2];

/** A tool call, as pi's `beforeTool` hook sees it. */
export type PiToolCall = {
  readonly name: string;
  readonly arguments: JsonObject;
};

/**
 * What a tool call is, when pi's name for its tool doesn't say: a tool that
 * reaches another system's tools, or runs one of several operations. It's
 * recorded whatever the content settings are, so names only, never content.
 */
export type PiToolIdentity = {
  /** `gen_ai.tool.name`, and the span's name, in place of pi's name for the tool. */
  readonly name?: string;
  /** Names the span when `name` is too long to; `gen_ai.tool.name` stays `name`. */
  readonly shortName?: string;
  /** `gen_ai.tool.type`, in place of `function`. */
  readonly type?: string;
  /** More attributes. Keys under `gen_ai.` and `pi.` are tracing's own, and are skipped. */
  readonly attributes?: Readonly<
    Record<string, string | number | boolean | undefined>
  >;
};

/**
 * Synchronous key-value storage that outlives the process, such as a Durable
 * Object's `ctx.storage.kv`.
 */
export type PiTracingState = {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): unknown;
};

/** A pi run, as the host's callbacks see it. */
export type PiRun = {
  /** pi's ID of the conversation the run is in. */
  readonly conversationId: number;
  /**
   * pi's submission that started the run, once known: in the process that
   * admitted it, and when the run settles.
   */
  readonly submissionId?: number;
  /**
   * For a subagent: the tool call that started it, or that created the task
   * that submitted it to its conversation. Known in the process that
   * admitted the run only. Its `arguments` are empty unless that process
   * was running the call at the time.
   */
  readonly parent?: PiToolCall;
};

export type TracerOptions = PiTracingContent & {
  readonly exporter: Exporter;
  readonly conversationId?: string | ((run: PiRun) => string);
  readonly agentId?: string;
  readonly agentName?: (run: PiRun) => string | undefined;
  readonly attributes?: (
    run: PiRun
  ) => Readonly<Record<string, string | number | boolean | undefined>>;
  readonly warn: (warning: TracingWarning) => void;
  /**
   * Workers tracing, for anchor spans (`anchored()`). Without it, or on
   * a runtime without span links, agent spans have no anchors.
   */
  readonly runtime?: NativeTracing;
  /** What a tool call is, when pi's name for its tool doesn't say. */
  readonly identifyTool?: (call: PiToolCall) => PiToolIdentity | undefined;
  /** Where `identifyTool`'s answers are kept for a later process. */
  readonly state?: PiTracingState;
};

type ContentKind = Exclude<keyof PiTracingContent, "content">;

// --------------------------------------------------------------------- runs

/** One pi run: its inputs from admission until it settles. */
class Run {
  /** What the run was invoked with: its first input, and inputs that joined it. */
  input?: Message[];
  /** How many messages the run's last model request had: messages past it are new. */
  seen = 0;
  answer?: AssistantMessage;
  instructions?: string;
  model?: string;
  provider?: string;
  /**
   * The submissions pi settled in the run's phases, by ID. pi's event doesn't
   * say a submission's type, so a write placed at the run's tool round is
   * here until its commit shows it is one (`Tracer.commit()`).
   */
  readonly settlements = new Map<number, "done" | "unanswered">();
  /** How the run's inputs settled, once they have. */
  get settled(): "done" | "unanswered" | undefined {
    let last: "done" | "unanswered" | undefined;
    for (const status of this.settlements.values()) last = status;
    return last;
  }
  /** pi's submission the run answers (`PiRun.submissionId`). */
  submissionId?: number;
  /**
   * For a subagent: the tool call that started it, when this process ran
   * the call while it ran. Otherwise `callerName` names it.
   */
  call?: PiToolCall;
  /** For a subagent: the tool of the call that started it. */
  callerName?: string;
  /** `gen_ai.agent.name`, once asked (`Tracer.agentNameOf`). */
  agentName?: string;
  /** `gen_ai.conversation.id`, once known (`Tracer.conversationOf`). */
  conversation?: string;
  /**
   * The host's attributes (`Tracer.hostAttributes`), asked once in this
   * process. Kept with the run only, never in its carrier, which pi stores.
   */
  hostAttributes?: Attributes;
  /** A phase of the run's task has begun in this process. */
  started = false;
  /** Phases of the run's tasks running in this process now. */
  phases = 0;

  constructor(
    public traceId: string,
    /** The run's invoke_agent span ID, and its key. */
    readonly spanId: string,
    /** Epoch ms the run was admitted. */
    readonly startTime: number,
    readonly conversationId: number,
    /** The span the run is under: a subagent's tool call, or a remote caller's span. */
    public parentSpanId: string | undefined,
    /** Rebuilt from its carrier: it began in an earlier process. */
    readonly resumed: boolean
  ) {}

  get info(): PiRun {
    return {
      conversationId: this.conversationId,
      ...(this.submissionId === undefined
        ? {}
        : { submissionId: this.submissionId }),
      ...(this.call
        ? { parent: this.call }
        : this.callerName === undefined
          ? {}
          : { parent: { name: this.callerName, arguments: {} } })
    };
  }
}

/** One tool task: one execute_tool span, across the task's phases. */
class ToolCall {
  call?: PiToolCall;
  /** What the host says the call is (`identifyTool`); null once it said nothing. */
  identity?: PiToolIdentity | null;
  /** The span as what the tool calls sees it: one across phases, so it's claimed once. */
  agentSpan?: AgentSpan;
  /** The tool's name, as pi's telemetry gives it (`tool.name`). */
  piName?: string;
  /** The tool's output, as text: recorded when the span ends, to fit with everything else. */
  result?: string;
  /**
   * The failure text of the call's result: its error diagnostics' messages
   * (a throw's text is only there), else its output. Kept for the task's `failed`
   * status, which comes after and would otherwise replace it with pi's
   * generic message.
   */
  failure?: string;
  /** pi aborted the call: written when its run settles, since a closing harness aborts calls it resumes later. */
  aborted = false;
  /** The anchor of the call's phase running in this process, renamed with the call's span. */
  anchor?: NativeSpan;
  constructor(
    readonly run: Run,
    readonly span: SpanRecord
  ) {}
}

/**
 * The call a tool task's input names: the call itself for a nested call,
 * only its ID for a model's, whose call is in the transcript.
 */
function callOf(
  input: unknown
): { readonly id?: string; readonly name?: string } | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  if (
    "call" in input &&
    typeof input.call === "object" &&
    input.call !== null
  ) {
    const { call } = input;
    return {
      id: "id" in call && typeof call.id === "string" ? call.id : undefined,
      name:
        "name" in call && typeof call.name === "string" ? call.name : undefined
    };
  }
  return "callId" in input && typeof input.callId === "string"
    ? { id: input.callId }
    : undefined;
}

// ------------------------------------------------------------- pi's spans

/** The tool call a subagent's run nests under (`Tracer.adopt`). */
type Adoption = {
  /** The call's trace and `execute_tool` span. */
  readonly traceId: string;
  readonly spanId: string;
  /** The call, when this process runs it. */
  readonly call?: PiToolCall;
  /** The call's tool. */
  readonly name?: string;
  /** The run the call is in. */
  readonly run: Run;
};

/** The tool call that created a task, as the task's carrier names it. */
type Caller = {
  /** The call's `execute_tool` span. */
  readonly spanId: string;
  /** The call's tool, when it was known as the carrier was written. */
  readonly name?: string;
};

/**
 * Base of the TelemetrySpan objects pi gets: they route pi's calls back to
 * the tracer. pi calls the public methods; subclasses override the `on…`
 * handlers, which run guarded.
 */
class PiSpan implements TelemetrySpan {
  constructor(
    protected readonly tracer: Tracer,
    private readonly ownRun: Run | undefined,
    /**
     * The tool call that created this span's task, from the task's carrier
     * (`CARRIER.tool`): set on the context `extract()` rebuilds, and on the
     * phases of a task other than a tool call's.
     */
    readonly caller?: Caller,
    /** A span this tracer didn't write, from a foreign `traceparent`. */
    readonly remote?: { readonly traceId: string; readonly spanId: string }
  ) {}
  get run(): Run | undefined {
    return this.ownRun;
  }
  get propagation(): TelemetryPropagation {
    return this.tracer.propagation;
  }
  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>
  ): Promise<T> {
    return this.tracer.start(options, callback, this);
  }
  addLink(link: SpanLink): void {
    this.tracer.guard("addLink", this.run, () => this.onLink(link));
  }
  addEvent(name: string, attributes?: SpanAttributes): void {
    this.tracer.guard("addEvent", this.run, () =>
      this.onEvent(name, attributes)
    );
  }
  setAttributes(attributes: SpanAttributes): void {
    this.tracer.guard("setAttributes", this.run, () =>
      this.onAttributes(attributes)
    );
  }
  setStatus(status: SpanStatus): void {
    this.tracer.guard("setStatus", this.run, () => this.onStatus(status));
  }
  protected onLink(_link: SpanLink): void {}
  protected onEvent(name: string, attributes?: SpanAttributes): void {
    if (name === "pi.durable.submission" && this.run)
      this.tracer.submissionSettled(this.run, attributes);
  }
  protected onAttributes(_attributes: SpanAttributes): void {}
  protected onStatus(_status: SpanStatus): void {}
}

/**
 * A context `extract()` rebuilt from a run's carrier. Its run is looked up,
 * or rebuilt, only when something starts under it or injects from it: pi
 * also extracts carriers only to link to them (a steer's running run, a
 * run's other inputs), and those mustn't open a run nothing will finish.
 */
class Extracted extends PiSpan {
  #run: Run | undefined;
  constructor(
    tracer: Tracer,
    private readonly carrier: CarrierRun
  ) {
    super(
      tracer,
      undefined,
      carrier.tool === undefined
        ? undefined
        : { spanId: carrier.tool, name: carrier.toolName }
    );
  }
  override get run(): Run | undefined {
    this.#run ??= this.tracer.runFromCarrier(this.carrier);
    return this.#run;
  }
  /** When the carrier was injected: for a task's carrier, when pi created the task. */
  get created(): number | undefined {
    return this.carrier.created;
  }
}

/** An input's admission: starts a run. */
class Submit extends PiSpan {
  /**
   * pi took the run's carrier to store with the submission. It doesn't for a
   * request ID it has already admitted, which returns the existing
   * submission, nor for an admission it refuses.
   */
  injected = false;
  /** pi's `result` for the admission: `placed`, `queued` or `done`. */
  result?: string;
  protected override onAttributes(attributes: SpanAttributes): void {
    if (typeof attributes.result === "string") this.result = attributes.result;
    const id = attributes["submission.id"];
    if (typeof id === "number" && this.injected && this.run)
      this.run.submissionId = id;
  }
  /** pi links an input's admission to its caller, after the span starts. */
  protected override onLink(link: SpanLink): void {
    if (this.run) this.tracer.linked(this.run, link.context);
  }
}

/** A phase of a generation, compaction or custom task. */
class Phase extends PiSpan {
  /** The messages the next model request is sent with (`beforeRequest`). */
  request?: readonly Message[];
  /** Model requests of this phase still waiting for their response content. */
  readonly chats: Chat[] = [];
  /** How the phase ended: `next=…`, `waiting`, `sleeping`, `done`, `faulted` or `aborted`. */
  outcome?: string;
  protected override onAttributes(attributes: SpanAttributes): void {
    if (typeof attributes.outcome === "string")
      this.outcome = attributes.outcome;
  }
}

/** The tool call `context` names in the carriers it writes: its own call, or the one that created its task. */
function callerOf(context: TelemetryContext): Caller | undefined {
  if (context instanceof ToolPhase)
    return { spanId: context.tool.span.spanId, name: toolName(context.tool) };
  return context instanceof Phase ? context.caller : undefined;
}

/** A call's tool, as its hooks or pi's telemetry named it. */
function toolName(tool: ToolCall): string | undefined {
  return tool.call?.name ?? tool.piName;
}

/** A phase of a tool task. */
class ToolPhase extends Phase {
  constructor(
    tracer: Tracer,
    run: Run,
    readonly tool: ToolCall
  ) {
    super(tracer, run);
  }
  protected override onAttributes(attributes: SpanAttributes): void {
    super.onAttributes(attributes);
    const name = attributes["tool.name"];
    if (typeof name === "string") this.tracer.nameTool(this.tool, name);
    const callId = attributes["tool.call_id"];
    if (typeof callId === "string")
      this.tool.span.set({ [ATTR.toolCallId]: callId });
  }
  protected override onStatus(status: SpanStatus): void {
    if (status.status === "error")
      this.tool.span.fail(
        status.error?.name ?? "tool_error",
        this.tool.failure ?? this.tracer.text(status.error?.message)
      );
  }
}

/**
 * One model request: one `chat` span. pi-ai's `pi.ai.request` span (or, for
 * a deferred response, the `pi.ai.poll` that fetched it) gives its
 * life and numbers: when it ended, the stop reason, usage, cost and status.
 * The extension's hooks give its content. It's written once, with both: when
 * `afterResponse` gives the response, or, when no hook gives one (the
 * conversation didn't select the extension), as its phase ends.
 */
class Chat extends PiSpan {
  /** When pi-ai's request span ended: the request is over. */
  requestEnded?: number;
  /**
   * pi-ai answered with a deferred response's handle (`deferred`), or a
   * poll found it not ready (`pending`): no answer, and no finish.
   */
  unanswered = false;
  constructor(
    tracer: Tracer,
    run: Run | undefined,
    readonly span: SpanRecord | undefined,
    /**
     * What the request was sent with. It's recorded when the span ends,
     * fitted into the span budget together with the response and everything
     * else the span carries by then. The messages stay pi's until then, so a
     * span that records no messages never converts them.
     */
    readonly request: {
      messages?: readonly Message[];
      instructions?: string;
      tools?: readonly ToolDefinition[];
    },
    /**
     * pi-ai's `pi.ai.poll`: a deferred response fetched. One that finds it
     * not ready isn't written; the one that answers is its chat, with the
     * answer's usage and content.
     */
    readonly poll = false
  ) {
    super(tracer, run);
  }
  protected override onAttributes(attributes: SpanAttributes): void {
    const number = (key: string) => {
      const value = attributes[key];
      return typeof value === "number" ? value : undefined;
    };
    const responseId = attributes["response.id"];
    const stop = attributes.stop;
    const input = number("usage.input");
    const output = number("usage.output");
    if (stop === "deferred" || stop === "pending") this.unanswered = true;
    this.span?.set({
      [ATTR.responseId]:
        typeof responseId === "string" ? responseId : undefined,
      ...(typeof stop === "string" && !this.unanswered
        ? { [ATTR.finishReasons]: [finishReason(stop)] }
        : {}),
      ...(input === undefined && output === undefined
        ? {}
        : usageAttributes({
            input,
            output,
            cacheRead: number("usage.cache_read"),
            cacheWrite: number("usage.cache_write"),
            cost: { total: number("cost.total") ?? 0 }
          }))
    });
  }
  protected override onStatus(status: SpanStatus): void {
    if (status.status === "error")
      this.span?.fail(
        status.error?.name ?? "provider_error",
        this.tracer.text(status.error?.message)
      );
  }
}

/** Run `callback` with `span`, turning a synchronous throw into a rejection. */
const call = <T>(
  callback: (span: TelemetrySpan) => T | Promise<T>,
  span: TelemetrySpan
): Promise<T> => new Promise<T>((resolve) => resolve(callback(span)));

// ------------------------------------------------------------------ tracer

/** Each `piTracing()`'s tracer, for tests and leak checks; never exported from the entry point. */
export const tracerOf = new WeakMap<object, Tracer>();

export class Tracer {
  /** Runs a phase has started in this process, by span ID. */
  readonly runs = new Map<string, Run>();
  /**
   * Runs admitted in this process, by span ID, until a task starts from
   * their carrier: queued inputs, and placed ones whose task hasn't started
   * yet. An admission made inside a caller's commit (`Conversation.admit`)
   * reports its submission before that commit is stored; if the commit
   * fails, nothing will ever start or settle its run. An input that joins
   * another run or is withdrawn is dropped by the commit that settles it
   * (`commit`), when the host calls `observe`. These are bounded, oldest
   * first, so none can grow memory; an admitted input evicted before it
   * starts is rebuilt from its carrier, as a resumed run is, and loses only
   * `PiRun.parent` for `attributes`.
   */
  readonly queued = new Map<string, Run>();
  /**
   * Tool calls in flight, by span ID: unique to the run's trace and pi's
   * task, where pi's task ID alone repeats across storages.
   */
  readonly tools = new Map<string, ToolCall>();
  /**
   * Recent tool calls whose span was written, by span ID: a later phase of
   * one (pi settling an abort) must not open it again. Bounded; the oldest
   * go first.
   */
  readonly endedTools = new Set<string>();
  /**
   * Recent runs whose invoke_agent was written, by span ID. pi can run a
   * task from a run's carrier after the run settled (the `afterRun` hooks'
   * phase, which follows the one that settled the run's inputs); its Run is
   * rebuilt from the carrier but not kept, as nothing will settle it again.
   * Bounded; the oldest go first.
   *
   * Limitation: memory only, so a process that resumes such a phase after a
   * restart keeps the rebuilt Run until the isolate goes. Telling them apart
   * needs pi to say, on the phase, that its run has answered.
   */
  readonly writtenRuns = new Set<string>();

  readonly propagation: TelemetryPropagation = {
    inject: (context) => {
      let carrier: TelemetryCarrier | undefined;
      this.guard(
        "inject",
        context instanceof PiSpan ? context.run : undefined,
        () => {
          if (context instanceof Submit) context.injected = true;
          const run = context instanceof PiSpan ? context.run : undefined;
          if (run)
            carrier = {
              ...this.carrierOf(run),
              [CARRIER.created]: String(Date.now())
            };
          // A task a tool call creates carries the call, and so does any task
          // that task creates: a nested call nests under it, and a run such
          // a task submits to another conversation is its subagent.
          const caller = callerOf(context);
          if (carrier && caller)
            carrier = {
              ...carrier,
              [CARRIER.tool]: caller.spanId,
              ...(caller.name === undefined
                ? {}
                : { [CARRIER.toolName]: caller.name })
            };
        }
      );
      return carrier;
    },
    extract: (carrier) => {
      let context: PiSpan | undefined;
      this.guard("extract", undefined, () => {
        const parsed = parseCarrier(carrier);
        if (parsed?.kind === "run") context = new Extracted(this, parsed.run);
        else if (parsed?.kind === "remote")
          context = new PiSpan(this, undefined, undefined, parsed);
      });
      return context ?? new PiSpan(this, undefined);
    }
  };

  readonly root: TelemetryContext = {
    propagation: this.propagation,
    startSpan: (options, callback) => this.start(options, callback, undefined)
  };

  constructor(readonly options: TracerOptions) {}

  get exporter(): Exporter {
    return this.options.exporter;
  }

  /**
   * Whether the ladder records `kind` now: a function is asked each time,
   * so a host can change it.
   */
  allows(kind: ContentKind): boolean {
    const setting = this.options[kind] ?? this.options.content ?? true;
    if (typeof setting === "boolean") return setting;
    try {
      return setting() === true;
    } catch (error) {
      this.failed(kind, undefined, error);
      return false;
    }
  }

  /** Run `fn`; a tracing bug is reported with what it was doing, never thrown into pi. */
  guard(operation: string, run: Run | undefined, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.failed(operation, run, error);
    }
  }

  /** Report a tracing bug in `operation`, with the IDs that find its run and trace. */
  failed(operation: string, run: Run | undefined, error: unknown): void {
    try {
      this.options.warn({
        name: "tracing_failed",
        fields: {
          operation,
          agent_id: this.options.agentId,
          ...(run
            ? {
                conversation_id: run.conversation || undefined,
                trace_id: run.traceId,
                run_span_id: run.spanId,
                pi_conversation_id: run.conversationId
              }
            : {}),
          error_type: errorType(error)
        }
      });
    } catch {
      // The host's `onError` threw: nothing is left to tell.
    }
  }

  /**
   * Free text for a span's status: errors from providers and tools can quote
   * what they were given, so it's recorded only as the ladder's `errors`
   * allows.
   */
  text(message: string | undefined): string | undefined {
    return message && this.allows("errors") ? message : undefined;
  }

  // ---- naming

  /** The run's `gen_ai.agent.name`: the host's, or the default, asked once. */
  agentNameOf(run: Run): string {
    if (run.agentName !== undefined) return run.agentName;
    let name: string | undefined;
    try {
      name = this.options.agentName?.(run.info) || undefined;
    } catch (error) {
      this.failed("agentName", run, error);
    }
    run.agentName =
      name ?? run.call?.name ?? run.callerName ?? DEFAULT_AGENT_NAME;
    return run.agentName;
  }

  /**
   * The run's `gen_ai.conversation.id`, once known: the host's, asked once,
   * or pi's session ID for the conversation (`resolveConversation`). A
   * subagent's is its root run's (`adopt`).
   */
  conversationOf(run: Run): string | undefined {
    if (run.conversation !== undefined) return run.conversation;
    const option = this.options.conversationId;
    if (option === undefined) return undefined;
    try {
      run.conversation =
        (typeof option === "function" ? option(run.info) : option) || "";
    } catch (error) {
      this.failed("conversationId", run, error);
      run.conversation = "";
    }
    return run.conversation;
  }

  /**
   * Learn the run's conversation from pi's session ID for it (`pi.provider`),
   * unless the host gives one or it has one (a subagent has its root run's).
   * pi makes the ID with the conversation and keeps it, so every process
   * reads the same. It's read before each model request (`beforeRequest`),
   * as the carrier pi takes at admission can't wait on a read; the run's
   * spans start after it, and the tasks it creates carry it. A deferred
   * response polled by another process has no request: it's read before
   * the response is recorded (`afterResponse`).
   */
  async resolveConversation(
    run: Run,
    api: DocumentReader,
    context: HookContext
  ): Promise<void> {
    try {
      const doc = await api.snapshot(
        ProviderDoc,
        // SAFETY: pi's conversation ID, as a number in the carrier.
        run.conversationId as ConversationId,
        context
      );
      if (typeof doc?.sessionId === "string" && doc.sessionId)
        run.conversation ??= doc.sessionId;
    } catch (error) {
      this.failed("conversationId", run, error);
    }
  }

  identity(run: Run): Attributes {
    return {
      ...this.hostAttributes(run),
      [ATTR.conversationId]: this.conversationOf(run) || undefined,
      [ATTR.agentId]: this.options.agentId
    };
  }

  carrierOf(run: Run): TelemetryCarrier {
    return {
      traceparent: `00-${run.traceId}-${run.spanId}-01`,
      [CARRIER.start]: String(run.startTime),
      [CARRIER.agent]: this.agentNameOf(run),
      [CARRIER.piConversation]: String(run.conversationId),
      ...(run.conversation !== undefined || this.options.conversationId
        ? { [CARRIER.conversation]: this.conversationOf(run) ?? "" }
        : {}),
      ...(run.parentSpanId ? { [CARRIER.parent]: run.parentSpanId } : {})
    };
  }

  // ---- runs

  runFromCarrier(carrier: CarrierRun): Run {
    let run = this.runs.get(carrier.spanId);
    const queued = run ? undefined : this.queued.get(carrier.spanId);
    if (queued) {
      // A queued input's run starts.
      this.queued.delete(carrier.spanId);
      this.runs.set(carrier.spanId, queued);
      run = queued;
    }
    if (!run) {
      // A run this process did not start: it began before an eviction or a
      // deploy. Or one it wrote, whose carrier a later phase runs from: its
      // spans go under the run, which isn't kept (`writtenRuns`).
      run = new Run(
        carrier.traceId,
        carrier.spanId,
        carrier.start ?? Date.now(),
        carrier.piConversation,
        carrier.parent,
        true
      );
      if (carrier.agent !== undefined) run.agentName = carrier.agent;
      if (carrier.conversation !== undefined)
        run.conversation = carrier.conversation;
      if (!this.writtenRuns.has(carrier.spanId))
        this.runs.set(carrier.spanId, run);
    }
    return run;
  }

  /** A run that will never be finished: forget it. */
  discard(run: Run): void {
    this.runs.delete(run.spanId);
    this.queued.delete(run.spanId);
  }

  /** pi settled a submission (`pi.durable.submission`) in a span of `run`. */
  submissionSettled(run: Run, attributes: SpanAttributes | undefined): void {
    const id = attributes?.["submission.id"];
    const status = attributes?.status;
    if (
      typeof id !== "number" ||
      (status !== "done" && status !== "unanswered")
    )
      return;
    run.settlements.set(id, status);
    // A resumed run learns its submission here; its first is the lowest.
    if (run.submissionId === undefined || id < run.submissionId)
      run.submissionId = id;
  }

  /** A submission settled in `run`'s phase was a write, not one of its inputs. */
  private writeSettled(run: Run, id: number): void {
    if (!run.settlements.delete(id) || run.submissionId !== id) return;
    const ids = [...run.settlements.keys()];
    run.submissionId = ids.length > 0 ? Math.min(...ids) : undefined;
  }

  /** Hold an admitted run until its task starts (`queued`). */
  private queue(run: Run): void {
    // Its task may already have started from its carrier.
    if (!this.runs.has(run.spanId) || run.started) return;
    this.runs.delete(run.spanId);
    this.queued.set(run.spanId, run);
    if (this.queued.size > MAX_QUEUED_RUNS) {
      const oldest = this.queued.values().next();
      if (!oldest.done) this.discard(oldest.value);
    }
  }

  /** pi linked `run`'s admission to `context`: its caller, or, for a steer, the run it's steered into. */
  linked(run: Run, context: TelemetryContext): void {
    if (run.parentSpanId) return;
    const caller = this.subagentOf(run, context);
    if (caller) this.adopt(run, caller);
    // A caller from outside, by a `traceparent` this tracer didn't write.
    else if (context instanceof PiSpan && context.remote) {
      run.traceId = context.remote.traceId;
      run.parentSpanId = context.remote.spanId;
    }
  }

  /**
   * The tool call `run` is a subagent of, when `context` submitted it to
   * another conversation: from the call itself (a subagent tool), or from
   * a task the call created (pi's persistent subagents, messaged by a task
   * after the call returned), which the task's carrier names. A run
   * submitted to the submitter's own conversation is that agent's own run.
   */
  private subagentOf(
    run: Run,
    context: TelemetryContext
  ): Adoption | undefined {
    if (!(context instanceof Phase)) return undefined;
    const from = context.run;
    if (!from || from.conversationId === run.conversationId) return undefined;
    if (context instanceof ToolPhase)
      return {
        traceId: context.tool.span.traceId,
        spanId: context.tool.span.spanId,
        call: context.tool.call,
        name: toolName(context.tool),
        run: context.tool.run
      };
    const caller = context.caller;
    if (!caller) return undefined;
    // The call's span is in its run's trace; its arguments, only while it runs here.
    let live: ToolCall | undefined;
    for (const tool of this.tools.values())
      if (tool.span.spanId === caller.spanId) live = tool;
    return {
      traceId: from.traceId,
      spanId: caller.spanId,
      call: live?.call,
      name: caller.name,
      run: from
    };
  }

  /** Make `run` a subagent of `caller`, a tool call: its invoke_agent nests under the execute_tool span. */
  adopt(run: Run, caller: Adoption): void {
    run.traceId = caller.traceId;
    run.parentSpanId = caller.spanId;
    run.call = caller.call;
    run.callerName = caller.name;
    run.agentName = undefined;
    // Subagents take their root run's conversation.
    run.conversation = this.conversationOf(caller.run);
  }

  /**
   * The host's attributes for every span of a run (`attributes`), less
   * tracing's own: asked once a run in each process, when its first span
   * opens, so its spans agree. A failure is reported once, and the run has
   * none.
   */
  private hostAttributes(run: Run): Attributes {
    if (run.hostAttributes) return run.hostAttributes;
    const out: Attributes = {};
    run.hostAttributes = out;
    try {
      const given = this.options.attributes?.(run.info) ?? {};
      for (const [key, value] of Object.entries(given)) {
        if (RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix)))
          continue;
        if (
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        )
          out[key] = value;
      }
    } catch (error) {
      this.failed("attributes", run, error);
    }
    return out;
  }

  /**
   * Write a settled run's invoke_agent span, with its transcript. Its usage
   * is on its `chat` spans: summing it here would need storage that outlives
   * a process, for a run that crosses one.
   */
  finish(run: Run): void {
    this.discard(run);
    this.writtenRuns.add(run.spanId);
    if (this.writtenRuns.size > MAX_WRITTEN_RUNS) {
      const oldest = this.writtenRuns.values().next();
      if (!oldest.done) this.writtenRuns.delete(oldest.value);
    }
    // Tool calls of the run still open (aborted ones) end with it.
    for (const tool of [...this.tools.values()])
      if (tool.run === run) this.writeTool(tool);
    const answer = run.answer;
    const agentName = this.agentNameOf(run);
    const span = this.exporter.start({
      name: spanName("invoke_agent", agentName),
      kind: SpanKind.INTERNAL,
      traceId: run.traceId,
      spanId: run.spanId,
      parentSpanId: run.parentSpanId,
      startTime: run.startTime,
      attributes: {
        ...this.identity(run),
        [ATTR.operationName]: "invoke_agent",
        [ATTR.agentName]: agentName,
        [ATTR.piConversation]: run.conversationId,
        [ATTR.piResumed]: run.resumed || undefined,
        [ATTR.providerName]: normalizeProviderName(run.provider || undefined),
        [ATTR.requestModel]: run.model || undefined,
        [ATTR.responseModel]: answer?.responseModel ?? answer?.model,
        [ATTR.finishReasons]: answer
          ? [finishReason(answer.stopReason)]
          : undefined
      }
    });
    // pi's telemetry doesn't say why a run ended unanswered, so every
    // unanswered run, an abort's included, is the one code.
    if (run.settled === "unanswered")
      span.fail("pi_run_unanswered", this.text(answer?.errorMessage));
    // The run's input, answer and instructions, fitted into the span budget with the rest.
    const messages = this.allows("messages");
    const toolCalls = messages && this.allows("toolCalls");
    const errors = toolCalls && this.allows("errors");
    const instructions = this.allows("systemInstructions");
    span.end(
      messages || instructions
        ? fitContent(span.name, span.attributes, {
            input:
              messages && run.input
                ? piInput(run.input, toolCalls, errors)
                : undefined,
            output:
              messages && answer
                ? outputMessages(answer, toolCalls)
                : undefined,
            instructions: instructions ? run.instructions : undefined
          })
        : {}
    );
  }

  // ---- tools

  /**
   * The task's tool call, opened on its first phase in this process, under
   * `callerSpanId` for a nested call and under the run otherwise. It starts
   * when pi created the task (`created`, from its carrier), so every process
   * gives it the same start.
   */
  tool(
    run: Run,
    taskId: string,
    resumed: boolean,
    callerSpanId: string | undefined,
    created: number | undefined
  ): ToolCall | undefined {
    const spanId = stableSpanId(`${run.traceId}:tool:${taskId}`);
    if (this.endedTools.has(spanId)) return undefined;
    let tool = this.tools.get(spanId);
    if (!tool) {
      tool = new ToolCall(
        run,
        this.exporter.start({
          name: "execute_tool",
          kind: SpanKind.INTERNAL,
          traceId: run.traceId,
          spanId,
          parentSpanId: callerSpanId ?? run.spanId,
          startTime: created ?? Date.now(),
          attributes: {
            ...this.identity(run),
            [ATTR.operationName]: "execute_tool",
            [ATTR.agentName]: this.agentNameOf(run),
            [ATTR.toolType]: "function",
            [ATTR.piTask]: Number(taskId),
            [ATTR.piResumed]: resumed || undefined
          }
        })
      );
      this.tools.set(spanId, tool);
      this.restoreIdentity(tool);
    } else if (tool.aborted) {
      // Another phase of a call pi aborted: pi resumed it, so the abort was a
      // closing harness's, and this tracer outlived it (a harness reopened in
      // the same isolate). The call goes on, under its span.
      tool.aborted = false;
      if (resumed) tool.span.set({ [ATTR.piResumed]: true });
    }
    return tool;
  }

  /**
   * Takes the call the tool task runs, from `beforeTool`, or, in a process
   * that resumed the task (which runs no `beforeTool`), from `afterTool`.
   */
  callOf(tool: ToolCall, call: PiToolCall): void {
    tool.call = call;
    this.identifyTool(tool, call);
    this.nameTool(tool, call.name);
  }

  /** The identity an earlier process kept for the call, if one did. */
  private restoreIdentity(tool: ToolCall): void {
    const { state } = this.options;
    if (!state) return;
    this.guard("state", tool.run, () => {
      const kept = state.get(IDENTITY_KEY + tool.span.spanId);
      // SAFETY: only `identifyTool` below writes under this key.
      if (typeof kept === "object" && kept !== null)
        this.identify(tool, kept as PiToolIdentity);
    });
  }

  private identify(tool: ToolCall, identity: PiToolIdentity): void {
    tool.identity = identity;
    if (identity.type !== undefined)
      tool.span.set({ [ATTR.toolType]: identity.type });
    for (const [key, value] of Object.entries(identity.attributes ?? {}))
      if (!RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix)))
        tool.span.set({ [key]: value });
    this.nameTool(tool);
  }

  /**
   * Asks the host what a call is, unless an earlier process kept its answer:
   * asked again, the host may no longer know, and pi can end a call without
   * running the hooks that would ask.
   */
  private identifyTool(tool: ToolCall, call: PiToolCall): void {
    if (tool.identity !== undefined) return;
    tool.identity = null;
    const { identifyTool } = this.options;
    if (!identifyTool) return;
    this.guard("identifyTool", tool.run, () => {
      // A copy: pi runs the tool with these arguments.
      const identity = identifyTool(structuredClone(call));
      if (!identity) return;
      this.identify(tool, identity);
      this.options.state?.put(IDENTITY_KEY + tool.span.spanId, identity);
    });
  }

  /**
   * The call's span, for what the tool calls to describe itself on
   * (`claimToolSpan`). It ends with the tool's task, not from here. pi
   * doesn't say when a phase's hooks end and the tool starts, so a hook that
   * calls first is the one described.
   */
  toolSpan(tool: ToolCall): AgentSpan {
    if (tool.agentSpan) return tool.agentSpan;
    const span: AgentSpan & {
      writeAttributes(attributes: TraceAttributes): void;
    } = {
      isTraced: true,
      finish: () => {},
      fail: () => {},
      writeAttributes: ({ [ATTR.toolType]: type, ...attributes }) =>
        this.guard("attributes", tool.run, () =>
          tool.span.set({
            ...attributes,
            // The host's answer, when it gave one, is the better one.
            [ATTR.toolType]: tool.identity?.type ?? type
          })
        )
    };
    tool.agentSpan = span;
    return span;
  }

  /**
   * Names the call's span for its tool, as pi names it again as each phase
   * starts, the abort handler's included: by the host's name when it gave
   * one. A name too long for a span name (`spanName`) gives way to the host's
   * short name, then pi's, and last leaves the span `execute_tool`.
   */
  nameTool(tool: ToolCall, piName = tool.piName): void {
    tool.piName = piName;
    const { name = piName, shortName } = tool.identity ?? {};
    if (name === undefined) return;
    tool.span.set({ [ATTR.toolName]: name });
    tool.span.name =
      [name, shortName, piName]
        .filter((candidate) => candidate !== undefined)
        .map((candidate) => spanName("execute_tool", candidate))
        .find((full) => full !== "execute_tool") ?? "execute_tool";
    this.guard("anchor", tool.run, () =>
      tool.anchor?.updateName?.(tool.span.name)
    );
  }

  endTool(tool: ToolCall, outcome: string): void {
    if (outcome === "aborted") {
      // A user's abort settles the run, which writes this span (finish). A
      // closing harness aborts calls too, but leaves the run pending, and
      // the next process resumes the call under the same span ID.
      tool.aborted = true;
      return;
    }
    this.writeTool(tool);
  }

  private writeTool(tool: ToolCall): void {
    this.tools.delete(tool.span.spanId);
    this.endedTools.add(tool.span.spanId);
    if (this.endedTools.size > MAX_ENDED_TOOLS) {
      const oldest = this.endedTools.values().next();
      if (!oldest.done) this.endedTools.delete(oldest.value);
    }
    if (tool.identity)
      this.guard("state", tool.run, () =>
        this.options.state?.delete(IDENTITY_KEY + tool.span.spanId)
      );
    if (tool.aborted) tool.span.fail("aborted");
    // The arguments and result, fitted into the span budget with the rest.
    tool.span.end(
      this.allows("toolCalls")
        ? fitPayloads(tool.span.name, tool.span.attributes, {
            arguments: tool.call?.arguments,
            result: tool.result
          })
        : {}
    );
  }

  // ---- pi's spans

  start<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
    parent: PiSpan | undefined
  ): Promise<T> {
    try {
      switch (options.name) {
        case "pi.durable.submit":
          return this.submit(options, callback, parent);
        case "pi.durable.phase":
          return this.phase(options, callback, parent);
        case "pi.ai.request":
          return this.chat(options, callback, parent);
        case "pi.ai.poll":
          return this.chat(options, callback, parent, true);
      }
    } catch (error) {
      // Telemetry never breaks pi: fall through to an inert span.
      this.failed(options.name, parent?.run, error);
    }
    return call(callback, new PiSpan(this, parent?.run));
  }

  private submit<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
    parent: PiSpan | undefined
  ) {
    const type = options.attributes?.["submission.type"];
    // A write joins its caller's run.
    if (type !== "input" && type !== "continue")
      return call(callback, new PiSpan(this, parent?.run));
    const run = new Run(
      newTraceId(),
      newSpanId(),
      Date.now(),
      Number(options.attributes?.["conversation.id"]),
      undefined,
      false
    );
    this.runs.set(run.spanId, run);
    for (const link of options.links ?? []) this.linked(run, link.context);
    const span = new Submit(this, run);
    return call(callback, span).finally(() =>
      this.guard("submit", run, () => {
        // An admission that stored no carrier started no run: a request ID
        // admitted before (a host that submits an input from two places, so
        // it happens once), or one refused. Nothing will settle this run, so
        // it isn't kept. Any other waits, bounded, for its task (`queued`).
        if (!span.injected || span.result === undefined) this.discard(run);
        else this.queue(run);
      })
    );
  }

  private phase<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
    parent: PiSpan | undefined
  ) {
    const run = parent?.run;
    if (!run) return call(callback, new Phase(this, undefined));
    run.started = true;
    run.phases++;
    // A nested call's span is under the tool that made it; any other tool's, under the run.
    const tool =
      options.attributes?.["task.name"] === "pi.tool"
        ? this.tool(
            run,
            String(options.attributes["task.id"]),
            options.attributes.resumed === true,
            parent.caller?.spanId,
            parent instanceof Extracted ? parent.created : undefined
          )
        : undefined;
    // Another task's phase keeps the call that created the task, if one did.
    const phase = tool
      ? new ToolPhase(this, run, tool)
      : new Phase(this, run, parent.caller);
    // A tool's phase runs the call: it's under the call's anchor. Any other
    // phase does the run's work, such as its model requests: it's under the
    // run's. A run outlives a process, so each phase has its own anchor.
    const anchorTo = tool?.span ?? {
      name: spanName("invoke_agent", this.agentNameOf(run)),
      traceId: run.traceId,
      spanId: run.spanId
    };
    const anchoring = anchored({
      runtime: this.options.runtime,
      agentSpan: anchorTo,
      onError: (error) => this.failed("anchor", run, error),
      body: (anchor) => {
        if (!tool) return call(callback, phase);
        tool.anchor = anchor;
        return runInToolSpan(this.toolSpan(tool), () =>
          call(callback, phase)
        ).finally(() => {
          if (tool.anchor === anchor) tool.anchor = undefined;
        });
      }
    });
    return anchoring.finally(() =>
      this.guard("phase", run, () => {
        run.phases--;
        // Requests no hook gave a response for. One pi-ai ended was
        // answered, with its numbers and status from pi-ai, and no content
        // from the hooks: the conversation didn't select the extension. One
        // it didn't end got no answer: aborted, or failed before it could.
        for (const chat of phase.chats.splice(0)) {
          // A poll that found the response not ready: the next poll is its chat.
          if (chat.poll && chat.unanswered) continue;
          if (phase.outcome === "aborted") chat.span?.fail("aborted");
          else if (chat.requestEnded === undefined)
            chat.span?.fail("no_response");
          this.endChat(chat);
        }
        // Ended once pi has given both the call's outcome and its status,
        // which comes after it, and before its run can be written.
        if (
          phase instanceof ToolPhase &&
          phase.outcome !== undefined &&
          TERMINAL_OUTCOMES.has(phase.outcome)
        )
          this.endTool(phase.tool, phase.outcome);
        if (run.settled && this.runs.has(run.spanId)) this.finish(run);
      })
    );
  }

  private chat<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
    parent: PiSpan | undefined,
    poll = false
  ) {
    const run = parent?.run;
    const phase = parent instanceof Phase ? parent : undefined;
    const model = String(options.attributes?.model ?? "");
    const provider = String(options.attributes?.provider ?? "");
    const request = phase?.request;
    // The prompt and the tools it offers. Tool names are recorded whatever
    // the ladder says (see `endChat`); the rest only as it allows.
    const prompt = request ? systemPrompt(request) : undefined;
    const span = run
      ? this.exporter.start({
          name: spanName("chat", model),
          kind: SpanKind.CLIENT,
          traceId: run.traceId,
          parentSpanId: run.spanId,
          attributes: {
            ...this.identity(run),
            [ATTR.operationName]: "chat",
            [ATTR.agentName]: this.agentNameOf(run),
            [ATTR.providerName]: normalizeProviderName(provider || undefined),
            [ATTR.requestModel]: model || undefined
          }
        })
      : undefined;
    if (run) {
      run.model ??= model;
      run.provider ??= provider;
      if (request) this.recordInput(run, request, prompt?.instructions);
    }

    const chat = new Chat(
      this,
      run,
      span,
      {
        messages: request,
        instructions: prompt?.instructions,
        tools: prompt?.tools
      },
      poll
    );
    phase?.chats.push(chat);
    const done = span
      ? anchored({
          runtime: this.options.runtime,
          agentSpan: span,
          onError: (error) => this.failed("anchor", run, error),
          body: () => call(callback, chat)
        })
      : call(callback, chat);
    // pi-ai's request span ends when its callback settles.
    done.then(
      () => (chat.requestEnded = Date.now()),
      () => (chat.requestEnded = Date.now())
    );
    return done;
  }

  /**
   * What the run was invoked with. Its first model request ends with the
   * run's input: the last block of user messages. A later request that ends
   * with user messages it hadn't seen before has inputs that joined the run
   * since, steered into it at a tool round, or given by a hook's
   * continuation, and they're added.
   *
   * pi doesn't say which inputs joined a run, so this goes by position: a
   * message is new if it's past the length of the run's last request. A
   * history compacted mid-run is shorter, and inputs that joined in the same
   * request as the compaction are missed.
   */
  private recordInput(
    run: Run,
    request: readonly Message[],
    instructions: string | undefined
  ): void {
    if (!run.input) {
      let end = request.length;
      while (end > 0 && request[end - 1]?.role !== "user") end--;
      let start = end;
      while (start > 0 && request[start - 1]?.role === "user") start--;
      run.input = request.slice(start, end);
      run.instructions = instructions;
    } else {
      let start = request.length;
      while (start > run.seen && request[start - 1]?.role === "user") start--;
      if (start < request.length)
        run.input = [...run.input, ...request.slice(start)];
    }
    run.seen = request.length;
  }

  // ---- content, from the hooks

  /** `afterResponse`: the response that ends a model request. */
  response(phase: Phase, message: AssistantMessage): void {
    const chat = phase.chats.shift();
    const run = phase.run;
    if (run) run.answer = message;
    if (message.stopReason === "error") {
      chat?.span?.fail("provider_error", this.text(message.errorMessage));
    }

    if (chat)
      this.endChat(
        chat,
        {
          // Learned after the span started, by a resumed poll.
          [ATTR.conversationId]: run
            ? this.conversationOf(run) || undefined
            : undefined,
          [ATTR.responseModel]: message.responseModel ?? message.model,
          [ATTR.responseId]: message.responseId,
          [ATTR.finishReasons]: [finishReason(message.stopReason)],
          ...usageAttributes(message.usage)
        },
        message
      );
  }

  /**
   * End a chat span with its content, fitted into the span budget
   * (`fitContent`) together with everything else it carries: `attributes`,
   * then what it already had.
   *
   * Tool definitions' `type` and `name` are recorded whatever the ladder
   * says, as the conventions record them by default: they say which tools
   * the model could call, and the `execute_tool` spans name the ones it did.
   */
  private endChat(
    chat: Chat,
    attributes: Attributes = {},
    response?: AssistantMessage
  ): void {
    const span = chat.span;
    if (!span) return;
    span.set(attributes);
    const { messages, instructions, tools } = chat.request;
    const withMessages = this.allows("messages");
    // The same payload can occur on the tool span and in later model history.
    const toolCalls = withMessages && this.allows("toolCalls");
    const errors = toolCalls && this.allows("errors");
    // The messages are converted only as far as `fitContent` gets with them.
    const content: SpanContent<Message> = {
      input:
        withMessages && messages
          ? piInput(messages, toolCalls, errors)
          : undefined,
      instructions: this.allows("systemInstructions")
        ? instructions
        : undefined,
      tools: tools && (this.allows("tools") ? tools : toolNames(tools)),
      output:
        withMessages && response
          ? outputMessages(response, toolCalls)
          : undefined
    };
    span.end(
      fitContent(span.name, span.attributes, content),
      chat.requestEnded
    );
  }

  // ---- commits

  /**
   * A commit pi stored (`Harness.observeCommits()`). pi settles a run's
   * inputs in the run's own phases, where `pi.durable.submission` reaches
   * the tracer, except when its scheduler ends the run's generation task:
   * an abort handler a crash cut off `restartLimit` times, or a task it
   * faults or orphans once the work it owns is gone. That commit is the
   * scheduler's own, under the context the harness was opened with, so the
   * tracer learns of the run's end only here: the generation task ends in
   * it, its carrier names the run, and the run's inputs settle with it.
   * The run is written once no phase of it runs in this process.
   *
   * A write placed at a run's tool round settles in the run's phase too, and
   * its event looks like an input's: its commit, which says it's a write,
   * takes it back, so the run goes on.
   *
   * A generation that ends with no input settling handed the run to another
   * task (a continuation, a tool round's next request): the run goes on.
   *
   * pi doesn't say when an input joins a running run. The tracer starts a
   * run for every input it admits, and pi stores that run's carrier with
   * the submission. An input that joins another run (a steer taken at a
   * tool round, or one of several a run starts with), or that is
   * withdrawn, settles without its own run ever starting: that run is
   * dropped. Its carrier names it, so storages sharing a tracer, whose
   * submission numbers repeat, can't drop each other's.
   */
  commit(
    ...[publication, context]: Parameters<CommitObserver["advance"]>
  ): void {
    this.guard("observeCommits", undefined, () => {
      // A commit of the run's own phase: the event settled it.
      const own = ourPart(context.telemetry);
      const phaseRun = own instanceof Phase ? own.run : undefined;
      // Its event came before this, and the phase goes on after it.
      if (phaseRun)
        for (const change of publication.changes)
          if (change.type === "submission" && change.value.type === "write")
            this.writeSettled(phaseRun, change.value.id);
      for (const change of publication.changes)
        if (
          change.type === "task" &&
          change.value.kind === ToolTask.definition.name &&
          change.value.state.status === "terminal"
        )
          this.toolEndedByScheduler(change.value, own);
      const ended = new Map<number, CarrierRun>();
      const endedSpans = new Set<string>();
      for (const change of publication.changes) {
        if (
          change.type !== "task" ||
          change.value.kind !== GenerationTask.definition.name ||
          change.value.state.status !== "terminal"
        )
          continue;
        const parsed = parseCarrier(change.value.trace);
        if (parsed?.kind !== "run") continue;
        endedSpans.add(parsed.run.spanId);
        if (parsed.run.spanId !== phaseRun?.spanId)
          ended.set(change.value.conversationId, parsed.run);
      }
      for (const change of publication.changes) {
        if (
          change.type !== "submission" ||
          (change.value.status !== "done" &&
            change.value.status !== "unanswered")
        )
          continue;
        const parsed = parseCarrier(change.value.trace);
        if (parsed?.kind !== "run" || endedSpans.has(parsed.run.spanId))
          continue;
        const own =
          this.queued.get(parsed.run.spanId) ??
          this.runs.get(parsed.run.spanId);
        if (own !== undefined && !own.started && own !== phaseRun)
          this.discard(own);
      }
      for (const [conversationId, carrier] of ended) {
        if (this.writtenRuns.has(carrier.spanId)) continue;
        const inputs = publication.changes.flatMap((change) =>
          change.type === "submission" &&
          change.value.conversationId === conversationId &&
          change.value.type !== "write" &&
          (change.value.status === "done" ||
            change.value.status === "unanswered")
            ? [change.value]
            : []
        );
        if (inputs.length === 0) continue;
        const run = this.runFromCarrier(carrier);
        for (const input of inputs)
          this.submissionSettled(run, {
            "submission.id": input.id,
            status: input.status
          });
        if (run.settled && run.phases === 0 && this.runs.has(run.spanId))
          this.finish(run);
      }
    });
  }

  /**
   * A tool task pi's scheduler ended outside its phases: `faulted`, as when
   * its abort handler was cut off `restartLimit` times, or `orphaned`, as
   * when its tool is gone. No phase ends its span, so it's written here,
   * failed, from the task's carrier. Its name is in the transcript, which a
   * commit observer can't read, unless this process saw the call.
   */
  private toolEndedByScheduler(
    task: Extract<CommitChange, { type: "task" }>["value"],
    own: unknown
  ): void {
    const outcome: unknown = task.state.outcome;
    if (typeof outcome !== "object" || outcome === null) return;
    const status = "status" in outcome ? outcome.status : undefined;
    if (status !== "faulted" && status !== "orphaned") return;
    const parsed = parseCarrier(task.trace);
    if (parsed?.kind !== "run") return;
    const run = this.runFromCarrier(parsed.run);
    const taskId = String(task.id);
    const spanId = stableSpanId(`${run.traceId}:tool:${taskId}`);
    // Its own phase ends it, with the status pi gives it.
    if (own instanceof ToolPhase && own.tool.span.spanId === spanId) return;
    const tool = this.tool(
      run,
      taskId,
      true,
      parsed.run.tool,
      parsed.run.created
    );
    if (!tool) return;
    const call = callOf(task.input);
    if (call?.name !== undefined && tool.piName === undefined)
      this.nameTool(tool, call.name);
    if (call?.id !== undefined) tool.span.set({ [ATTR.toolCallId]: call.id });
    const message =
      "reason" in outcome && typeof outcome.reason === "string"
        ? outcome.reason
        : "error" in outcome &&
            typeof outcome.error === "object" &&
            outcome.error !== null &&
            "message" in outcome.error &&
            typeof outcome.error.message === "string"
          ? outcome.error.message
          : undefined;
    tool.span.fail(`task_${status}`, this.text(message));
    this.writeTool(tool);
  }

  extension(): Extension {
    const phaseOf = (context: { telemetry: unknown }) => {
      const telemetry = ourPart(context.telemetry);
      return telemetry instanceof Phase ? telemetry : undefined;
    };
    // A hook that returns nothing changes nothing: tracing only observes.
    const quietly = (
      operation: string,
      context: { telemetry: unknown },
      fn: () => void
    ) => {
      this.guard(operation, phaseOf(context)?.run, fn);
      return undefined;
    };
    return {
      name: EXTENSION_NAME,
      hooks: [
        hook(GenerationTask, {
          beforeRequest: (request, api, context) => {
            const record = () =>
              quietly("beforeRequest", context, () => {
                const phase = phaseOf(context);
                if (phase) phase.request = request.messages;
              });
            // Learn the run's conversation before its chat span starts:
            // once a run, so later requests don't wait.
            const run = phaseOf(context)?.run;
            if (!run || this.conversationOf(run) !== undefined) return record();
            return this.resolveConversation(run, api, context).then(record);
          },
          afterResponse: (message, api, context) => {
            const record = () =>
              quietly("afterResponse", context, () => {
                const phase = phaseOf(context);
                if (phase) this.response(phase, message);
              });
            // A deferred response's poll in a process that didn't make the
            // request: no `beforeRequest` learned the run's conversation.
            const run = phaseOf(context)?.run;
            if (!run || this.conversationOf(run) !== undefined) return record();
            return this.resolveConversation(run, api, context).then(record);
          }
        }),
        hook(ToolTask, {
          beforeTool: (call, _api, context) =>
            quietly("beforeTool", context, () => {
              const phase = phaseOf(context);
              if (!(phase instanceof ToolPhase)) return;
              // The arguments are recorded when the span ends (`writeTool`), to fit.
              this.callOf(phase.tool, {
                name: call.name,
                arguments: call.arguments
              });
            }),
          afterTool: (call, result: ToolExecutionResult, _api, context) =>
            quietly("afterTool", context, () => {
              const phase = phaseOf(context);
              if (!(phase instanceof ToolPhase)) return;
              // A resumed call ran no `beforeTool` in this process.
              if (phase.tool.call === undefined)
                this.callOf(phase.tool, {
                  name: call.name,
                  arguments: call.arguments
                });
              const output = result.output ? textOf(result.output) : undefined;
              // Recorded when the span ends (`writeTool`), to fit with the arguments.
              if (result.isError) {
                // A tool that throws has its error in `diagnostics`, not `output`.
                const errors = (result.diagnostics ?? [])
                  .filter((d) => d.severity === "error" && d.message)
                  .map((d) => d.message);
                // As pi's own error text: the error diagnostics, else the output.
                // The output a tool streamed before it threw stays out of the status.
                const message = this.text(errors.join("\n") || output);
                phase.tool.failure = message;
                phase.tool.result = this.text(
                  [output, ...errors].filter(Boolean).join("\n") || undefined
                );
                phase.tool.span.fail("tool_error", message);
              } else {
                phase.tool.result = output;
              }
            })
        })
      ]
    };
  }
}
