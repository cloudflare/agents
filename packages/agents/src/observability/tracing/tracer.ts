import { AsyncLocalStorage } from "node:async_hooks";

/** Attribute values accepted by custom spans. */
export type TraceAttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | undefined;

/** Attribute values a native span writer accepts. */
export type TraceAttributeScalar = string | number | boolean;

/** Initial or finish attributes attached to a span. */
export type TraceAttributes = Readonly<Record<string, TraceAttributeValue>>;

/** What a tracer can carry, so builders can fit their attributes to it. */
export type TracerLimits = {
  /** Whether list-valued attributes may be written as lists (OTLP); otherwise they are JSON strings. */
  readonly lists: boolean;
  /** Largest serialized content attribute the tracer accepts, in bytes. */
  readonly maxAttributeBytes: number;
};

/** A value that may complete synchronously or through a promise-like result. */
export type MaybePromise<T> = T | PromiseLike<T>;

/** Minimal runtime span surface used by tracers. */
export type SpanWriter = {
  readonly isTraced: boolean;
  setAttribute(key: string, value: TraceAttributeScalar): void;
  end(): void;
  /**
   * Sets the span status. Workers added `Span.setStatus()` in the 2026-10-26
   * runtime release; older runtimes do not have it.
   */
  setStatus?(status: { readonly code: "error" }): unknown;
};

/** Runtime capability for starting an active span in the current async context. */
export type SpanRuntime = {
  startActiveSpan<T>(name: string, run: (span: SpanWriter) => T): T;
};

/** Optional automatic lifetime policy for invocation-bounded spans. */
export type SpanLifetime = {
  /**
   * Close the span no later than the end of the surrounding
   * {@link withInvocationScope}, so it cannot outlive the native invocation
   * that owns its tracing context. Ignored outside such a scope.
   */
  readonly boundToInvocation?: boolean;
  /**
   * @internal The span an earlier attempt opened and didn't end: an OTLP
   * tracer opens it again under the same IDs and start time, as a root, so
   * the work is one span in one trace however many invocations it takes.
   * Native tracing can't set IDs and ignores it.
   */
  readonly resumes?: SpanIdentity;
};

/**
 * @internal A span's IDs and start time: what a host keeps to open the same
 * span again in a later invocation (`SpanLifetime.resumes`).
 */
export type SpanIdentity = {
  readonly traceId: string;
  readonly spanId: string;
  /** Epoch ms. */
  readonly startTime: number;
};

/** AgentTracer seam used by integrations. */
export type AgentTracer = {
  /**
   * What this tracer can carry. Absent means the native custom-span limits:
   * scalars only (lists as JSON strings) and 28 KiB per content attribute.
   */
  readonly limits?: TracerLimits;
  /**
   * Runs `run` inside an active span whose lifetime the tracer owns: the span
   * finishes when `run` returns (or its promise resolves) and fails when `run`
   * throws or rejects. Callers do not call {@link AgentSpan.finish}/{@link AgentSpan.fail};
   * doing so early is safe but the tracer guarantees closure.
   *
   * @template T The value produced by the instrumented work.
   */
  withSpan<T>(
    name: string,
    attributes: TraceAttributes,
    run: (span: AgentSpan) => MaybePromise<T>,
    lifetime?: SpanLifetime
  ): T | Promise<T>;
  /**
   * Activates a span and returns whatever `activate` returns (typically the
   * {@link AgentSpan} handle itself). The caller owns the span lifetime and MUST call
   * {@link AgentSpan.finish} or {@link AgentSpan.fail}; an unfinished span leaks. Use this
   * for work that outlives the callback, such as streams and event-driven
   * telemetry. A throw from `activate` still fails the span before rethrowing.
   *
   * @template T The value returned to the caller, usually the span handle.
   */
  openSpan<T>(
    name: string,
    attributes: TraceAttributes,
    activate: (span: AgentSpan) => T,
    lifetime?: SpanLifetime
  ): T;
};

/** Active span handle passed to instrumented work. */
export type AgentSpan = {
  /**
   * Whether this invocation is actually being traced. Instrumentation can use
   * this to skip expensive capture work when nobody is listening.
   */
  readonly isTraced: boolean;
  /** Records the optional finish attributes and ends the span. Idempotent. */
  finish(attributes?: TraceAttributes): void;
  /**
   * Ends the span as not-successful. Genuine failures record `error.type`;
   * recognized cancellations (an `AbortError`) record `canceled` instead so aborts
   * are not counted as errors. OTLP status text is opt-in. Idempotent.
   */
  fail(cause: unknown): void;
};

type InvocationScope = {
  /** Bounded spans still open. Emptied when the invocation ends. */
  readonly open: Set<ManagedSpan>;
  /** OTLP tracers that ended a span in this invocation, flushed once when it ends. */
  readonly flushes: Set<() => Promise<void>>;
  /** Whether the invocation this scope represents has already ended. */
  ended: boolean;
};

export type InvocationScopeOptions = {
  /**
   * Open a scope even inside a live one, for work deliberately detached from
   * the handler that started it — `ctx.waitUntil` bodies, queue drains — which
   * runs on past that handler and must not be cut off with it.
   */
  readonly detached?: boolean;
  /**
   * @internal Hands a pending tracing flush to the host, typically the
   * agent's `ctx.waitUntil`, when the invocation ends.
   */
  readonly waitUntil?: (promise: Promise<void>) => void;
};

/**
 * Spans that asked to be invocation-bounded while a scope was active. Closed
 * when that scope ends; see {@link withInvocationScope}.
 */
const invocationScope = new AsyncLocalStorage<InvocationScope>();

/** The limits of the tracer whose span is active, when it declared any. */
const activeTracerLimits = new AsyncLocalStorage<TracerLimits | undefined>();

/** The active tracer's limits, or undefined for the native defaults. */
export function currentTracerLimits(): TracerLimits | undefined {
  return activeTracerLimits.getStore();
}

/** Runs `run` with `limits` visible to content builders in its context. */
export function withTracerLimits<T>(
  limits: TracerLimits | undefined,
  run: () => T
): T {
  return limits === undefined ? run() : activeTracerLimits.run(limits, run);
}

/**
 * Runs `body` as one traced invocation.
 *
 * Work that escapes its native invocation cannot be traced from the context it
 * started in: the still-open span is force-closed against the invocation that
 * owned that context, which reports a negative duration or `span_not_ended`.
 * Spans opened with {@link SpanLifetime.boundToInvocation} inside this scope
 * are therefore closed before `body` settles — but not one moment earlier, so
 * everything that completes during the invocation (the normal case: a chat
 * turn is awaited by the handler that received it) still records its finish
 * attributes. A span truncated this way is marked
 * `cloudflare.agents.span.truncated` rather than passing as complete.
 */
export function withInvocationScope<T>(
  body: () => T,
  options?: InvocationScopeOptions
): T {
  // Nested scopes would truncate spans at an inner boundary that is not an
  // invocation edge, so the outermost live scope owns the lifetime. A scope
  // that has already ended is not an enclosing invocation at all — it is a
  // leftover context on work that resumed later — so `body` starts a new one.
  const current = invocationScope.getStore();
  if (options?.detached !== true && current !== undefined && !current.ended) {
    return body();
  }

  const scope: InvocationScope = {
    ended: false,
    open: new Set(),
    flushes: new Set()
  };
  const endInvocation = () => {
    scope.ended = true;
    for (const span of scope.open) {
      // Fail open: this runs on the return path of every agent handler, so a
      // span writer that throws must not take the handler's result with it,
      // nor stop the remaining spans from closing.
      try {
        span.truncate();
      } catch {
        // Nothing useful to do with a broken span writer.
      }
    }
    scope.open.clear();
    const flushes = [...scope.flushes];
    scope.flushes.clear();
    const waitUntil = options?.waitUntil;
    if (waitUntil === undefined) return;
    for (const flush of flushes) {
      let pending: Promise<void>;
      try {
        pending = Promise.resolve(flush()).catch(() => {});
      } catch {
        // A flush that throws synchronously is not the handler's failure.
        continue;
      }
      try {
        waitUntil(pending);
      } catch {
        // A host that refuses the promise must not fail the invocation.
      }
    }
  };

  return invocationScope.run(scope, () => {
    let result: T;
    try {
      result = body();
    } catch (cause: unknown) {
      endInvocation();
      throw cause;
    }

    if (isPromiseLike(result)) {
      // SAFETY: T is promise-like here, so the settled promise is still a T.
      return Promise.resolve(result).finally(endInvocation) as T;
    }

    endInvocation();
    return result;
  });
}

/** Creates a tracer from a runtime span capability. */
export function createTracer(runtime: SpanRuntime): AgentTracer {
  return new RuntimeTracer(runtime);
}

class RuntimeTracer implements AgentTracer {
  constructor(private readonly runtime: SpanRuntime) {}

  withSpan<T>(
    name: string,
    attributes: TraceAttributes,
    run: (span: AgentSpan) => MaybePromise<T>,
    lifetime?: SpanLifetime
  ): T | Promise<T> {
    return this.activate(name, attributes, (span) => {
      // Ask before running: a span that opens and closes in one tick still
      // needs to know whether that tick happened after its invocation ended.
      const outOfBand =
        lifetime?.boundToInvocation === true && bindToInvocation(span);
      const result = run(span);
      if (isPromiseLike(result)) {
        if (outOfBand) {
          span.truncate();
        }
        return Promise.resolve(result)
          .catch((cause: unknown) => {
            span.fail(cause);
            throw cause;
          })
          .finally(() => {
            span.close();
          });
      }

      if (outOfBand) {
        span.truncate();
      }
      span.close();
      return result;
    });
  }

  openSpan<T>(
    name: string,
    attributes: TraceAttributes,
    activate: (span: AgentSpan) => T,
    lifetime?: SpanLifetime
  ): T {
    if (!lifetime?.boundToInvocation) {
      return this.activate(name, attributes, activate);
    }

    return this.activate(name, attributes, (span) => {
      const invocationEnded = bindToInvocation(span);
      try {
        return activate(span);
      } finally {
        // Truncate only once `activate` has had its turn: callers that open
        // with an empty attribute set and write the real one lazily (the AI
        // operation span does, to stay cheap for untraced calls) would
        // otherwise be closed before writing anything at all.
        if (invocationEnded) {
          span.truncate();
        }
      }
    });
  }

  /**
   * Shared scaffold: opens an active span, seeds its attributes, and fails the
   * span on a thrown defect before rethrowing. The `body` decides the span's
   * finishing policy (managed vs. caller-owned).
   */
  private activate<T>(
    name: string,
    attributes: TraceAttributes,
    body: (span: ManagedSpan) => T
  ): T {
    return this.runtime.startActiveSpan(name, (writer) => {
      setAttributes(writer, attributes);
      const span = new ManagedSpan(writer);

      try {
        return body(span);
      } catch (cause: unknown) {
        span.fail(cause);
        throw cause;
      }
    });
  }
}

class ManagedSpan implements AgentSpan {
  #closed = false;

  constructor(private readonly span: SpanWriter) {}

  get isTraced(): boolean {
    return this.span.isTraced;
  }

  /** INTERNAL: see {@link writeSpanAttributes}. */
  writeAttributes(attributes: TraceAttributes): void {
    if (this.#closed) {
      return;
    }

    setAttributes(this.span, attributes);
  }

  finish(attributes: TraceAttributes = {}): void {
    if (this.#closed) {
      return;
    }

    setAttributes(this.span, attributes);
    this.close();
  }

  fail(cause: unknown): void {
    if (this.#closed) {
      return;
    }

    if (isCancellation(cause)) {
      // Cancellation is a control path, not a failure: OTel semconv leaves
      // status Unset and records no error.type for cancellations, so aborted
      // operations do not inflate error rates. The vendor marker is additive.
      setAttributes(this.span, { "cloudflare.agents.canceled": true });
    } else {
      // error.type stays the low-cardinality, queryable marker; status is span
      // state, set where the runtime supports it. No description: the cause
      // message is never recorded.
      setAttributes(this.span, {
        "error.type":
          cause instanceof Error ? cause.name || "Error" : typeof cause
      });
      setErrorStatus(this.span);
    }

    this.close();
  }

  close(): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    this.span.end();
  }

  /**
   * Closes a span whose work has not finished because its invocation is ending.
   * The marker distinguishes "this span has no tokens because the turn escaped
   * its invocation" from "this span completed and reported none".
   */
  truncate(): void {
    if (this.#closed) {
      return;
    }

    setAttributes(this.span, { "cloudflare.agents.span.truncated": true });
    this.close();
  }
}

/**
 * INTERNAL: registers a tracing's flush to run when the current invocation
 * ends. Called when an OTLP span ends inside an invocation scope; does nothing
 * outside one or after it has already ended. A span that ends after its
 * invocation is still sent: the exporter starts a request as soon as a span
 * is queued, without this invocation's `waitUntil`.
 */
export function registerInvocationFlush(flush: () => Promise<void>): void {
  const scope = invocationScope.getStore();
  if (scope === undefined || scope.ended) return;
  scope.flushes.add(flush);
}

/**
 * Registers a span for closure at the end of the current invocation, and
 * reports whether that invocation has already ended.
 *
 * Outside any scope the span keeps its natural lifetime: with no known
 * invocation boundary there is nothing to bound it to, and closing early would
 * discard finish attributes for no gain. Inside a scope that has already
 * ended — work resumed later while still carrying this context — the span
 * cannot outlive an invocation that is already gone, so the caller truncates
 * it as soon as it has written what it knows.
 */
function bindToInvocation(span: ManagedSpan): boolean {
  const scope = invocationScope.getStore();
  if (scope === undefined) {
    return false;
  }

  if (scope.ended) {
    return true;
  }

  scope.open.add(span);
  return false;
}

/**
 * INTERNAL: bounds a span opened outside a tracer, such as with native tracing,
 * as {@link SpanLifetime.boundToInvocation} bounds a tracer's: it's truncated
 * when the current invocation ends, or at once if that has already happened.
 * Returns a close that's safe to call after truncation.
 */
export function bindSpanToInvocation(writer: SpanWriter): () => void {
  const span = new ManagedSpan(writer);
  if (bindToInvocation(span)) {
    span.truncate();
  }

  return () => span.close();
}

/**
 * INTERNAL: writes attributes onto an open managed span. Lets instrumentation
 * defer expensive attribute computation until after the isTraced check (span
 * names must exist at open time; attributes need not). Not part of the public
 * barrel surface.
 */
export function writeSpanAttributes(
  span: AgentSpan,
  attributes: TraceAttributes
): void {
  if (span instanceof ManagedSpan) {
    span.writeAttributes(attributes);
    return;
  }
  // A span that stands for another (a wrapped call noting on its host's
  // span) takes the write itself.
  const standIn = span as { writeAttributes?: unknown };
  if (typeof standIn.writeAttributes === "function") {
    (standIn.writeAttributes as (attributes: TraceAttributes) => void)(
      attributes
    );
  }
}

function setAttributes(span: SpanWriter, attributes: TraceAttributes): void {
  if (!span.isTraced) {
    return;
  }

  // Fail-safe: a throwing writer must not leak the span or replace the
  // application's original error with a telemetry one.
  try {
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined) continue;
      // Native writers take scalars only: a list attribute keeps its JSON
      // string form, byte-identical to what native spans always recorded.
      span.setAttribute(
        key,
        typeof value === "object" ? JSON.stringify(value) : value
      );
    }
  } catch {
    // Drop the attributes; the span still closes.
  }
}

function setErrorStatus(span: SpanWriter): void {
  if (!span.isTraced || typeof span.setStatus !== "function") {
    return;
  }

  // Fail-safe, like setAttributes: telemetry must not replace the
  // application's original error.
  try {
    span.setStatus({ code: "error" });
  } catch {
    // The span still closes.
  }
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

/**
 * Recognizes caller/runtime cancellation (an `AbortError`, e.g. from an aborted
 * `AbortSignal`) so it can be classified separately from genuine failures. A
 * `DOMException` named `AbortError` is not always an `Error` instance, so this
 * probes the `name` field structurally rather than via `instanceof`.
 */
function isCancellation(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "name" in cause &&
    cause.name === "AbortError"
  );
}
