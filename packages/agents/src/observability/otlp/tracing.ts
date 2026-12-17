/**
 * `otlpTracing()`: an `AgentTracer` that records spans as OTLP records and
 * sends them through an `OTLPSink` (`env.OTLP` or `memoryExporter()`).
 *
 * Spans nest through one `AsyncLocalStorage`. A root span also gets a native
 * Workers anchor, linked to the OTLP span, when the request is traced and the
 * runtime supports span links. Tracing failures are reported through
 * `onError` and never reach the instrumented work.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { nativeTracing } from "../tracing/cloudflare";
import type { NativeSpan, NativeTracing } from "../tracing/native";
import {
  bindSpanToInvocation,
  registerInvocationFlush,
  withTracerLimits,
  type AgentSpan,
  type AgentTracer,
  type MaybePromise,
  type SpanIdentity,
  type SpanLifetime,
  type TraceAttributes,
  type TracerLimits
} from "../tracing/tracer";
import { anchorScope, type AnchorScope } from "./anchor-scope";
import { MAX_SPAN_BYTES } from "./content";
import {
  Exporter,
  SpanKind,
  errorType,
  newSpanId,
  newTraceId,
  warnToConsole,
  type OTLPSink,
  type SpanRecord,
  type TracingWarning
} from "./otlp";
import { records, type TracingContent } from "./recording";

export type { Recording, TracingContent } from "./recording";

const SCOPE = { name: "agents/observability/ai", version: "1" } as const;

/**
 * What an OTLP span carries. A content attribute may take a fifth of the span
 * budget: content is JSON text that the span's JSON escapes again, so each
 * byte costs about two in the span, and a chat or invoke_agent span can hold
 * two content attributes (input and output) plus tool payloads. At 1/5 each,
 * both escaped content attributes take at most 4/5 of `MAX_SPAN_BYTES`,
 * leaving the rest for metadata, usage, omission markers and framing.
 */
export const OTLP_TRACER_LIMITS: TracerLimits = {
  lists: true,
  maxAttributeBytes: Math.floor(MAX_SPAN_BYTES / 5)
};

type TracingIdentity = {
  /** Stable agent kind, not a user or session identifier. */
  readonly agentName?: string;
  /** Identifier of the agent instance. */
  readonly agentId?: string;
  /** Shared only by calls belonging to the same conversation. */
  readonly conversationId?: string;
};

export type OTLPTracingOptions = TracingContent &
  TracingIdentity & {
    /** The `otlp` binding (`env.OTLP`), or anything with its `ingest()`, such as `memoryExporter()`. */
    readonly exporter: OTLPSink;
    /** Tracing's own warnings. Default: warnToConsole. */
    readonly onError?: (warning: TracingWarning) => void;
    /** @internal Workers tracing, for anchors. Default: nativeTracing from ../tracing/cloudflare. Pass null for none. */
    readonly runtime?: NativeTracing | null;
  };

export type OTLPTracing = TracingIdentity & {
  readonly tracer: AgentTracer;
  /** Resolves once every ended span has been sent or dropped. Pass to waitUntil(). */
  flush(): Promise<void>;
};

/** An existing tracing, or the options to create one. */
export type TracingConfig = OTLPTracingOptions | OTLPTracing;

/** An open OTLP span. */
export type OTLPSpanHandle = AgentSpan & {
  writeAttributes(attributes: TraceAttributes): void;
  readonly traceId: string;
  readonly spanId: string;
  /** Epoch ms. */
  readonly startTime: number;
};

/** @internal For the AI SDK v7 integration. */
export type OTLPSpans = {
  current(): OTLPSpanHandle | undefined;
  /** Opens a span under `parent` (default: current; null = new root). Does not make it current. */
  start(
    name: string,
    attributes: TraceAttributes,
    parent?: OTLPSpanHandle | null
  ): OTLPSpanHandle;
  run<R>(span: OTLPSpanHandle, fn: () => R): R;
};

const spansOf = new WeakMap<OTLPTracing, OTLPSpans>();
const otlpSpanHandles = new WeakSet<AgentSpan>();
const otlpTracers = new WeakSet<AgentTracer>();

/** Only OTLP tracers can resume a span under a saved identity. */
export function isOTLPTracer(tracer: AgentTracer | undefined): boolean {
  return tracer !== undefined && otlpTracers.has(tracer);
}
const resolvedTracings = new WeakMap<TracingConfig, OTLPTracing>();
const recordings = new WeakMap<OTLPTracing, TracingContent>();

/** @internal Whether `span` is a handle opened by `otlpTracing()`. */
export function isOTLPSpanHandle(span: AgentSpan): span is OTLPSpanHandle {
  return otlpSpanHandles.has(span);
}

/** An open OTLP span. Its tracing calls are guarded; its lifecycle is idempotent. */
class OTLPSpan implements OTLPSpanHandle {
  #ended = false;
  #anchor: NativeSpan | undefined;
  #closeAnchor: (() => void) | undefined;
  #endAnchorScope: (() => void) | undefined;

  constructor(
    private readonly record: SpanRecord | undefined,
    readonly traceId: string,
    readonly spanId: string,
    readonly startTime: number,
    private readonly report: (operation: string, error: unknown) => void,
    public recordErrors: () => boolean,
    private readonly onEnd: () => void
  ) {}

  get isTraced(): boolean {
    return true;
  }

  attachAnchor(
    anchor: NativeSpan,
    close: (() => void) | undefined,
    endScope: () => void
  ): void {
    this.#anchor = anchor;
    this.#closeAnchor = close;
    this.#endAnchorScope = endScope;
  }

  writeAttributes(attributes: TraceAttributes): void {
    if (this.#ended) return;
    this.#set(attributes);
  }

  finish(attributes: TraceAttributes = {}): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.record !== undefined) {
      try {
        this.record.end(attributes);
        this.#notifyEnd();
      } catch (error) {
        this.report("finish", error);
      }
    }
    this.#endAnchor();
  }

  fail(cause: unknown): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.record !== undefined) {
      try {
        if (isCancellation(cause)) {
          this.record.set({ "cloudflare.agents.canceled": true });
        } else {
          this.record.fail(
            errorName(cause),
            this.recordErrors() ? errorMessage(cause) : undefined
          );
        }
        this.record.end();
        this.#notifyEnd();
      } catch (error) {
        this.report("fail", error);
      }
    }
    this.#endAnchor();
  }

  #set(attributes: TraceAttributes): void {
    if (this.record === undefined) return;
    try {
      this.record.set(attributes);
    } catch (error) {
      this.report("attributes", error);
    }
  }

  #notifyEnd(): void {
    try {
      this.onEnd();
    } catch (error) {
      this.report("flush", error);
    }
  }

  #endAnchor(): void {
    const endScope = this.#endAnchorScope;
    this.#endAnchorScope = undefined;
    if (endScope !== undefined) {
      try {
        endScope();
      } catch (error) {
        this.report("anchor", error);
      }
    }

    const close = this.#closeAnchor;
    this.#closeAnchor = undefined;
    if (close !== undefined) {
      try {
        close();
      } catch (error) {
        this.report("anchor", error);
      }
    }

    const anchor = this.#anchor;
    this.#anchor = undefined;
    if (anchor !== undefined) {
      try {
        anchor.end();
      } catch (error) {
        this.report("anchor", error);
      }
    }
  }
}

/** Tracing for an `OTLPSink`: an `AgentTracer` and a `flush()`. */
export function otlpTracing(options: OTLPTracingOptions): OTLPTracing {
  if (options?.exporter == null) {
    throw new TypeError("otlpTracing() requires an explicit exporter");
  }
  const warn = (warning: TracingWarning) => {
    try {
      (options.onError ?? warnToConsole)(warning);
    } catch {
      // The host's logger threw: nothing is left to tell.
    }
  };
  const exporter = new Exporter({
    sink: options.exporter,
    warn,
    serviceName: "agents",
    scope: SCOPE
  });
  const flush = () => exporter.flush();
  const runtime =
    options.runtime === undefined
      ? nativeTracing
      : (options.runtime ?? undefined);
  const recording: TracingContent = {
    content: options.content,
    messages: options.messages,
    systemInstructions: options.systemInstructions,
    errors: options.errors,
    tools: options.tools,
    toolCalls: options.toolCalls
  };
  const recordErrors = () => records(recording, "errors");
  const current = new AsyncLocalStorage<OTLPSpanHandle>();

  const report =
    (traceId?: string, spanId?: string) =>
    (operation: string, error: unknown): void => {
      try {
        warn({
          name: "tracing_failed",
          fields: {
            operation,
            trace_id: traceId,
            span_id: spanId,
            error_type: errorType(error)
          }
        });
      } catch {
        // Building the warning failed: nothing is left to tell.
      }
    };

  const startHandle = (
    name: string,
    attributes: TraceAttributes,
    parent: OTLPSpanHandle | undefined,
    /** A root span an earlier invocation opened, opened again under its IDs. */
    resumes?: SpanIdentity
  ): OTLPSpan => {
    const traceId = resumes?.traceId ?? parent?.traceId ?? newTraceId();
    const spanId = resumes?.spanId ?? newSpanId();
    const startTime = resumes?.startTime ?? Date.now();
    const reportFailed = report(traceId, spanId);
    const kind =
      name.startsWith("chat ") || attributes["gen_ai.operation.name"] === "chat"
        ? SpanKind.CLIENT
        : SpanKind.INTERNAL;

    let record: SpanRecord | undefined;
    try {
      record = exporter.start({
        name,
        kind,
        traceId,
        spanId,
        startTime,
        ...(parent !== undefined ? { parentSpanId: parent.spanId } : {}),
        attributes
      });
    } catch (error) {
      reportFailed("start", error);
    }

    const span = new OTLPSpan(
      record,
      traceId,
      spanId,
      startTime,
      reportFailed,
      recordErrors,
      () => registerInvocationFlush(flush)
    );
    otlpSpanHandles.add(span);
    return span;
  };

  const withAnchor = <T>(span: OTLPSpan, name: string, body: () => T): T => {
    if (runtime === undefined) return body();

    let ran = false;
    let outcome:
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly error: unknown }
      | undefined;
    const reportAnchor = report(span.traceId, span.spanId);
    const runOnce = (): T => {
      ran = true;
      try {
        const value = body();
        outcome = { ok: true, value };
        return value;
      } catch (error) {
        outcome = { ok: false, error };
        throw error;
      }
    };

    let canLink: boolean;
    try {
      const active = runtime.getActiveSpan();
      canLink = !!active?.isTraced && typeof active.addLink === "function";
    } catch (error) {
      reportAnchor("anchor", error);
      return body();
    }
    // Application exceptions must never trigger a tracing fallback.
    if (!canLink) return body();

    try {
      const outer = AsyncLocalStorage.snapshot();
      const existing = anchorScope.getStore();
      if (existing?.ended) {
        // Track execution in this frame too, so a synchronous throw in the
        // outer context cannot cause this frame to retry the work.
        return existing.outer(() => withAnchor(span, name, runOnce));
      }
      const root = existing?.root ?? outer;
      const returned = runtime.startActiveSpan(name, (anchor) => {
        const opened: AnchorScope = { ended: false, outer, root };
        const close = (() => {
          try {
            return bindSpanToInvocation(anchor);
          } catch (error) {
            reportAnchor("anchor", error);
            return undefined;
          }
        })();
        span.attachAnchor(anchor, close, () => {
          opened.ended = true;
        });
        try {
          anchor.addLink?.({
            context: {
              traceId: span.traceId,
              spanId: span.spanId,
              traceFlags: 1 // sampled
            }
          });
        } catch (error) {
          reportAnchor("anchor", error);
        }
        return anchorScope.run(opened, runOnce);
      });

      if (outcome !== undefined) {
        if (!outcome.ok) throw outcome.error;
        return returned;
      }
      if (ran) return returned;

      // A runtime that returns without invoking the callback opened no anchor
      // for this span: run the work unanchored, once.
      reportAnchor("anchor", new TypeError("anchor did not start"));
      return runOnce();
    } catch (error) {
      if (!ran) {
        reportAnchor("anchor", error);
        return runOnce();
      }
      if (outcome !== undefined && !outcome.ok && outcome.error === error) {
        throw error;
      }
      reportAnchor("anchor", error);
      if (outcome === undefined) throw error;
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    }
  };

  const runSpan = <T>(
    name: string,
    attributes: TraceAttributes,
    body: (span: OTLPSpanHandle) => T,
    resumes?: SpanIdentity
  ): T => {
    // A resumed span is the root it was when it was first opened.
    const parent = resumes === undefined ? current.getStore() : undefined;
    const span = startHandle(name, attributes, parent, resumes);
    const runBody = () =>
      current.run(span, () =>
        withTracerLimits(OTLP_TRACER_LIMITS, () => body(span))
      );
    return parent === undefined ? withAnchor(span, name, runBody) : runBody();
  };

  const tracer: AgentTracer = {
    limits: OTLP_TRACER_LIMITS,
    withSpan<T>(
      name: string,
      attributes: TraceAttributes,
      run: (span: AgentSpan) => MaybePromise<T>,
      _lifetime?: SpanLifetime
    ): T | Promise<T> {
      return runSpan(name, attributes, (span) => {
        let result: MaybePromise<T>;
        try {
          result = run(span);
        } catch (cause) {
          span.fail(cause);
          throw cause;
        }

        if (isPromiseLike(result)) {
          return Promise.resolve(result).then(
            (value) => {
              span.finish();
              return value;
            },
            (cause: unknown) => {
              span.fail(cause);
              throw cause;
            }
          );
        }

        span.finish();
        return result;
      });
    },
    openSpan<T>(
      name: string,
      attributes: TraceAttributes,
      activate: (span: AgentSpan) => T,
      lifetime?: SpanLifetime
    ): T {
      return runSpan(
        name,
        attributes,
        (span) => {
          try {
            return activate(span);
          } catch (cause) {
            span.fail(cause);
            throw cause;
          }
        },
        lifetime?.resumes
      );
    }
  };

  const spans: OTLPSpans = {
    current: () => current.getStore(),
    start(name, attributes, parent) {
      const resolved =
        parent === null ? undefined : (parent ?? current.getStore());
      const span = startHandle(name, attributes, resolved);
      if (resolved !== undefined) return span;
      return withAnchor(span, name, () => span);
    },
    run(span, fn) {
      // Activate only our span. Replaying the root's snapshot would also
      // replace the caller's request context, including the requesting tab.
      return current.run(span, () => withTracerLimits(OTLP_TRACER_LIMITS, fn));
    }
  };

  const tracing: OTLPTracing = {
    agentName: options.agentName,
    agentId: options.agentId,
    conversationId: options.conversationId,
    tracer,
    flush
  };
  otlpTracers.add(tracer);
  spansOf.set(tracing, spans);
  recordings.set(tracing, recording);
  return tracing;
}

/**
 * Resolve a tracing config: an existing `OTLPTracing` is returned as is;
 * options are cached by object identity, so repeated calls with the same
 * object share one tracing.
 */
export function resolveTracing(config: TracingConfig): OTLPTracing {
  if ("tracer" in config) return config;
  let tracing = resolvedTracings.get(config);
  if (tracing === undefined) {
    tracing = otlpTracing(config);
    resolvedTracings.set(config, tracing);
  }
  return tracing;
}

/** The content recording policy `tracing` was created with. */
export function recordingOf(tracing: OTLPTracing): TracingContent {
  const recording = recordings.get(tracing);
  if (recording === undefined) {
    throw new TypeError("Not an OTLPTracing created by otlpTracing()");
  }
  return recording;
}

/** @internal */
export function otlpSpans(tracing: OTLPTracing): OTLPSpans {
  const spans = spansOf.get(tracing);
  if (spans === undefined) {
    throw new TypeError("Not an OTLPTracing created by otlpTracing()");
  }
  return spans;
}

/** Per-instrumentation overrides belong to the span, never the shared tracer. */
export function setErrorRecording(
  span: AgentSpan,
  enabled: () => boolean
): void {
  if (span instanceof OTLPSpan) span.recordErrors = enabled;
}

function errorMessage(cause: unknown): string | undefined {
  try {
    if (typeof cause === "string") return cause;
    if (cause && typeof cause === "object" && "message" in cause) {
      const message = cause.message;
      if (typeof message === "string") return message;
    }
  } catch {
    // A throwing message getter must not prevent recording the failure.
  }
  return undefined;
}

function errorName(cause: unknown): string {
  if (cause instanceof Error) return cause.name || "Error";
  return typeof cause;
}

function isCancellation(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "name" in cause &&
    cause.name === "AbortError"
  );
}

function isPromiseLike<T>(value: MaybePromise<T>): value is PromiseLike<T> {
  return (
    value !== null &&
    value !== undefined &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  );
}
