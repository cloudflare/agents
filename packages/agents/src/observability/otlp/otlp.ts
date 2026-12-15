/**
 * OTLP spans, recorded and exported by hand, as OTLP/JSON.
 *
 * The tracer needs what an OpenTelemetry tracer hides: spans whose IDs and
 * start times survive a restart (a run's `invoke_agent` is written once,
 * when the run settles, with the IDs pi stored in its carrier), and parents
 * given explicitly rather than through an async context. So spans here are
 * plain records, encoded as OTLP/JSON
 * (https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding) when
 * they end: trace and span IDs as hex, enums as numbers, 64-bit integers as
 * decimal strings.
 *
 * The export contract is the `otlp` Workers binding's `ingest()`: anything
 * with that shape is a sink (`OTLPSink`).
 */
import { TraceAttribute } from "../genai/attributes";
import { outsideAnchors } from "./anchor-scope";
/** An attribute's value: OTLP's scalars, or a list of strings. */
export type AttributeValue = string | number | boolean | readonly string[];

/** Attributes as the tracer builds them; `undefined` values are skipped. */
export type Attributes = Record<string, AttributeValue | undefined>;

/** The instrumentation scope of a span: the name and version queries group by. */
export type InstrumentationScope = {
  readonly name: string;
  readonly version?: string;
};

/** OpenTelemetry's span kinds, as OTLP numbers them. */
export const SpanKind = { INTERNAL: 1, CLIENT: 3 } as const;
export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

/** OpenTelemetry's status codes, as OTLP numbers them. */
const StatusCode = { UNSET: 0, ERROR: 2 } as const;
type StatusCode = (typeof StatusCode)[keyof typeof StatusCode];

/** A span's status: unset, or an error with a message. */
export type SpanStatus = {
  readonly code: StatusCode;
  readonly message?: string;
};

/**
 * W3C `sampled`, with OTLP's "has is_remote" bit set and `is_remote` clear:
 * what `@opentelemetry/otlp-transformer` wrote for these spans.
 */
const SPAN_FLAGS = 0x101;

// ------------------------------------------------------------- OTLP/JSON

/** An attribute's value in OTLP/JSON. */
export type OTLPAnyValue =
  | { readonly stringValue: string }
  | { readonly boolValue: boolean }
  | { readonly intValue: string }
  | { readonly doubleValue: number }
  | { readonly arrayValue: { readonly values: readonly OTLPAnyValue[] } };

export type OTLPKeyValue = {
  readonly key: string;
  readonly value: OTLPAnyValue;
};

/** One span in OTLP/JSON. */
export type OTLPSpan = {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly flags: number;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OTLPKeyValue[];
  readonly status: SpanStatus;
};

/** An OTLP `ExportTraceServiceRequest`, in OTLP/JSON. */
export type OTLPTraceRequest = {
  readonly resourceSpans: readonly {
    readonly resource: { readonly attributes: readonly OTLPKeyValue[] };
    readonly scopeSpans: readonly {
      readonly scope?: InstrumentationScope;
      readonly schemaUrl?: string;
      readonly spans: readonly OTLPSpan[];
    }[];
  }[];
};

/**
 * Where spans go: the `otlp` Workers binding's shape. `env.OTLP` is one as it
 * is; `memoryExporter()` makes one for tests. The binding has no workerd
 * types yet, so this is structural.
 *
 * A non-2xx response is reported through `onError` with its status, and
 * anything thrown (the binding throws a `TypeError` for a payload it
 * refuses) is caught and reported too, so it never reaches pi.
 */
export interface OTLPSink {
  ingest(payload: OTLPTraceRequest): Promise<Response>;
}

function anyValue(value: AttributeValue): OTLPAnyValue {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "object")
    return { arrayValue: { values: value.map((item) => anyValue(item)) } };
  if (typeof value === "boolean") return { boolValue: value };
  return Number.isSafeInteger(value)
    ? { intValue: String(value) }
    : { doubleValue: value };
}

export function keyValues(attributes: Attributes): OTLPKeyValue[] {
  const out: OTLPKeyValue[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) out.push({ key, value: anyValue(value) });
  }
  return out;
}

/** Epoch milliseconds as OTLP's nanoseconds, a decimal string. */
const unixNano = (ms: number) =>
  (BigInt(Math.trunc(ms)) * 1_000_000n).toString();

/** A request's JSON, as the binding's request limit measures it. */
export function serializeRequest(request: OTLPTraceRequest): string {
  return JSON.stringify(request);
}

const encoder = new TextEncoder();
export const byteLength = (text: string) => encoder.encode(text).length;

// ---------------------------------------------------------------------- ids

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const newTraceId = () => hex(crypto.getRandomValues(new Uint8Array(16)));
export const newSpanId = () => hex(crypto.getRandomValues(new Uint8Array(8)));

/**
 * A span ID derived from `key` (FNV-1a, 64 bit): the same in every process,
 * so a span a restart interrupts is written once, under the ID its children
 * already point at.
 */
export function stableSpanId(key: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of encoder.encode(key)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return (hash || 1n).toString(16).padStart(16, "0");
}

// -------------------------------------------------------------------- spans

export type SpanStart = {
  readonly name: string;
  readonly kind: SpanKind;
  readonly traceId: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  /** Epoch ms; default now. */
  readonly startTime?: number;
  readonly attributes?: Attributes;
};

/** A span being recorded. Nothing is sent until it ends. */
export class SpanRecord {
  name: string;
  readonly kind: SpanKind;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startTime: number;
  readonly attributes: Record<string, AttributeValue> = {};
  status: SpanStatus = { code: StatusCode.UNSET };
  ended = false;

  constructor(
    private readonly exporter: Exporter,
    start: SpanStart
  ) {
    this.name = start.name;
    this.kind = start.kind;
    this.traceId = start.traceId;
    this.spanId = start.spanId ?? newSpanId();
    this.parentSpanId = start.parentSpanId;
    this.startTime = start.startTime ?? Date.now();
    this.set(start.attributes ?? {});
  }

  set(attributes: Attributes): this {
    for (const [key, value] of Object.entries(attributes))
      if (value !== undefined) this.attributes[key] = value;
    return this;
  }

  /**
   * Mark the span failed with `type` (`error.type`). `message` is the
   * status's description, which the caller has already checked against the
   * recording ladder's `errors`. It's cut to 500 UTF-16 units: up to 3,000
   * bytes of escaped JSON, inside the margin `MAX_SPAN_BYTES` leaves under
   * the backend's limit.
   */
  fail(type: string, message?: string): this {
    this.set({ [TraceAttribute.General.ErrorType]: type });
    this.status = {
      code: StatusCode.ERROR,
      ...(message ? { message: message.slice(0, 500) } : {})
    };
    return this;
  }

  /** End and queue for export. Later calls do nothing. */
  end(attributes: Attributes = {}, endTime = Date.now()): void {
    if (this.ended) return;
    this.set(attributes);
    this.ended = true;
    this.exporter.queue(this.encode(Math.max(endTime, this.startTime)));
  }

  private encode(endTime: number): OTLPSpan {
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      flags: SPAN_FLAGS,
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: unixNano(this.startTime),
      endTimeUnixNano: unixNano(endTime),
      attributes: keyValues(this.attributes),
      status: this.status
    };
  }
}

// ----------------------------------------------------------------- warnings

/** Tracing's own warnings. */
export type TracingWarningName =
  | "export_failed"
  | "spans_dropped"
  | "tracing_failed";

/**
 * A warning tracing raises. `fields` are IDs, counts, statuses and an
 * `error_type` code, never an error's message or stack, which can quote a
 * span's content or a backend's response.
 */
export type TracingWarning = {
  readonly name: TracingWarningName;
  readonly fields: Readonly<
    Record<string, string | number | boolean | undefined>
  >;
};

/** The default `onError`: a JSON line on `console.warn`. */
export function warnToConsole(warning: TracingWarning): void {
  console.warn(
    JSON.stringify({ message: warning.name, level: "warn", ...warning.fields })
  );
}

/** An export's failure: a refusal (with its status), a timeout, or a size. */
export class ExportError extends Error {
  constructor(
    readonly type: "http_error" | "timeout" | "too_large",
    readonly status?: number
  ) {
    super(type);
    this.name = "ExportError";
  }
}

/** A bounded code for a tracing failure, never the error's text. */
export function errorType(error: unknown): string {
  if (error instanceof ExportError) return error.type;
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? error.name
      : undefined;
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  if (name === "TypeError") return "type_error";
  return "unexpected";
}

// ----------------------------------------------------------------- exporter

/**
 * The largest request the `otlp` binding takes: 4 MiB. A
 * request whose JSON is over it is split before it's sent, since a batch's
 * estimate can fall short of it.
 */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

/**
 * Bytes per request, estimated from attribute sizes, with room under
 * `MAX_REQUEST_BYTES`: a span near `MAX_SPAN_BYTES` goes in a request of
 * its own.
 */
const BATCH_BYTES = 3 * 1024 * 1024;

/**
 * Bytes of spans held waiting to be sent, estimated as for a batch: eight
 * batches' worth. Past it, while exports stall or fail slowly, the oldest
 * spans are dropped.
 */
export const MAX_PENDING_BYTES = 8 * BATCH_BYTES;

/**
 * The longest one `ingest()` may take before its batch is dropped. One
 * request is in flight at a time, so this keeps a hung sink from stalling
 * every later export and `flush()`. The binding takes no signal, so this is
 * its only timeout.
 */
const INGEST_TIMEOUT_MS = 30_000;

/** What a span costs in a request beyond its attributes: IDs, times, framing. */
const SPAN_OVERHEAD_BYTES = 512;

/** A span's bytes in a request, at most: UTF-8 takes up to 3 bytes a UTF-16 unit. */
export const estimatedBytes = (span: OTLPSpan) =>
  SPAN_OVERHEAD_BYTES +
  span.name.length * 3 +
  span.attributes.reduce(
    (sum, { key, value }) => sum + key.length * 3 + valueBytes(value),
    0
  );

/** An attribute value's bytes, at most. */
const valueBytes = (value: OTLPAnyValue): number =>
  "stringValue" in value
    ? value.stringValue.length * 3
    : "arrayValue" in value
      ? value.arrayValue.values.reduce(
          (sum, item) => sum + valueBytes(item),
          24
        )
      : 24;

/** The traces a batch belongs to, for correlating a failed export (a few). */
const traceIdsOf = (batch: readonly OTLPSpan[]) =>
  [...new Set(batch.map((s) => s.traceId))].slice(0, 5).join(",");

export type ExporterOptions = {
  readonly sink: OTLPSink;
  readonly warn: (warning: TracingWarning) => void;
  /** The `service.name` resource attribute every span carries. */
  readonly serviceName: string;
  /** The instrumentation scope every span carries. Default: no scope. */
  readonly scope?: InstrumentationScope;
  /** Tests only. */
  readonly timeoutMs?: number;
  /** Tests only. */
  readonly maxRequestBytes?: number;
};

/**
 * Queues ended spans and sends them in the background: one request in
 * flight at a time, and whatever queued meanwhile goes in the next, up to
 * `BATCH_BYTES`. A batch that fails (an error status, a throw, or the
 * timeout) is reported and dropped, never retried: tracing never fails or
 * slows the agent. The queue holds at most `MAX_PENDING_BYTES`: past it, the
 * oldest spans are dropped, counted and reported.
 */
export class Exporter {
  private readonly resource: readonly OTLPKeyValue[];
  private pending: { span: OTLPSpan; bytes: number }[] = [];
  private pendingBytes = 0;
  private sending?: Promise<void>;

  constructor(private readonly options: ExporterOptions) {
    // The `otlp` binding sets the Worker's name in its place.
    this.resource = keyValues({ "service.name": options.serviceName });
  }

  start(start: SpanStart): SpanRecord {
    return new SpanRecord(this, start);
  }

  queue(span: OTLPSpan): void {
    const bytes = estimatedBytes(span);
    this.pending.push({ span, bytes });
    this.pendingBytes += bytes;
    const dropped: OTLPSpan[] = [];
    while (this.pendingBytes > MAX_PENDING_BYTES && this.pending.length > 1) {
      const oldest = this.pending.shift();
      if (oldest === undefined) break;
      this.pendingBytes -= oldest.bytes;
      dropped.push(oldest.span);
    }
    if (dropped.length > 0) {
      this.options.warn({
        name: "spans_dropped",
        fields: {
          dropped: dropped.length,
          pending: this.pending.length,
          trace_ids: traceIdsOf(dropped)
        }
      });
    }
    this.kick();
  }

  /** Resolves once everything queued has been sent or dropped. */
  async flush(): Promise<void> {
    while (this.sending) await this.sending;
  }

  /** The request for `spans`. */
  request(spans: readonly OTLPSpan[]): OTLPTraceRequest {
    return {
      resourceSpans: [
        {
          resource: { attributes: this.resource },
          scopeSpans: [
            {
              ...(this.options.scope ? { scope: this.options.scope } : {}),
              spans
            }
          ]
        }
      ]
    };
  }

  /** Start draining unless a drain is running. */
  private kick(): void {
    if (this.sending) return;
    this.sending = outsideAnchors(() => this.drain()).finally(() => {
      this.sending = undefined;
      // Spans queued after the drain saw an empty queue, before this ran.
      if (this.pending.length > 0) this.kick();
    });
  }

  private async drain(): Promise<void> {
    // Let the spans a step ends together go in one request.
    await Promise.resolve();
    while (this.pending.length > 0) {
      let bytes = 0;
      let count = 0;
      for (const item of this.pending) {
        bytes += item.bytes;
        if (count > 0 && bytes > BATCH_BYTES) break;
        count++;
      }
      const batch = this.pending.splice(0, count);
      this.pendingBytes -= batch.reduce((sum, item) => sum + item.bytes, 0);
      await this.sendWithin(batch.map((item) => item.span));
    }
  }

  /**
   * Sends a batch, split in halves while its JSON is over the request limit;
   * a span over it on its own is dropped. A part that fails is reported and
   * dropped.
   */
  private async sendWithin(batch: OTLPSpan[]): Promise<void> {
    const limit = this.options.maxRequestBytes ?? MAX_REQUEST_BYTES;
    const request = this.request(batch);
    const size = byteLength(serializeRequest(request));
    if (size > limit && batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      await this.sendWithin(batch.slice(0, half));
      await this.sendWithin(batch.slice(half));
      return;
    }
    try {
      if (size > limit) throw new ExportError("too_large");
      await this.send(request);
    } catch (error) {
      // Never the sink's URL or the body of its answer.
      this.options.warn({
        name: "export_failed",
        fields: {
          batch_size: batch.length,
          trace_ids: traceIdsOf(batch),
          status: error instanceof ExportError ? error.status : undefined,
          error_type: errorType(error)
        }
      });
    }
  }

  private async send(request: OTLPTraceRequest): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new ExportError("timeout")),
        this.options.timeoutMs ?? INGEST_TIMEOUT_MS
      );
    });
    try {
      // A synchronous throw from the sink becomes a rejection here.
      const ingest = Promise.resolve().then(() =>
        this.options.sink.ingest(request)
      );
      // One that settles after the timeout has nobody waiting for it.
      ingest.catch(() => {});
      const response = await Promise.race([ingest, timeout]);
      // Not awaited: a cancellation that never settles would hold every
      // later export.
      response.body?.cancel().catch(() => {});
      if (!response.ok) throw new ExportError("http_error", response.status);
    } finally {
      clearTimeout(timer);
    }
  }
}

// -------------------------------------------------------------------- sinks

/** A span a `memoryExporter()` received, flattened for assertions. */
export type ExportedSpan = {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  readonly status: SpanStatus;
  readonly resource: Readonly<Record<string, AttributeValue>>;
  readonly scope: string;
};

export type MemoryExporter = OTLPSink & {
  /** Every request received, in order. */
  readonly requests: readonly OTLPTraceRequest[];
  /** Every span received, in order, with its resource and scope. */
  spans(): ExportedSpan[];
};

function valueOf(value: OTLPAnyValue): AttributeValue {
  if ("stringValue" in value) return value.stringValue;
  if ("arrayValue" in value)
    return value.arrayValue.values.map((item) => String(valueOf(item)));
  if ("boolValue" in value) return value.boolValue;
  if ("intValue" in value) return Number(value.intValue);
  return value.doubleValue;
}

function attributesOf(
  values: readonly OTLPKeyValue[]
): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  for (const { key, value } of values) out[key] = valueOf(value);
  return out;
}

const msOf = (nanos: string) => Number(BigInt(nanos) / 1_000_000n);

/** A sink that keeps what it's sent, for tests. It answers 200. */
export function memoryExporter(): MemoryExporter {
  const requests: OTLPTraceRequest[] = [];
  return {
    requests,
    async ingest(payload) {
      requests.push(payload);
      return new Response(null);
    },
    spans: () =>
      requests.flatMap((request) =>
        request.resourceSpans.flatMap((resourceSpans) => {
          const resource = attributesOf(resourceSpans.resource.attributes);
          return resourceSpans.scopeSpans.flatMap((scopeSpans) =>
            scopeSpans.spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: span.kind,
              startMs: msOf(span.startTimeUnixNano),
              endMs: msOf(span.endTimeUnixNano),
              attributes: attributesOf(span.attributes),
              status: span.status,
              resource,
              scope: scopeSpans.scope?.name ?? ""
            }))
          );
        })
      )
  };
}
