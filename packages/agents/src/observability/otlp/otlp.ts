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
import { byteLength, jsonBytes, measureJSON } from "./sizing";
export { byteLength } from "./sizing";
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

/** Hard limit for the full OTLP/JSON request, including its envelope. */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

// Target one MiB per batch. A larger span goes alone up to the binding limit.
const BATCH_BYTES = 1024 * 1024;
const MAX_CONCURRENT = 4;
/** Payload bytes, including requests still held by the sink. Not a heap limit. */
export const MAX_HELD_BYTES = 12 * 1024 * 1024;
const INGEST_TIMEOUT_MS = 30_000;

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

/** Batch spans ending together. Slow requests occupy only their own slot. */
export class Exporter {
  private readonly resource: readonly OTLPKeyValue[];
  private readonly envelopeBytes: number;
  private readonly pending: { span: OTLPSpan; bytes: number }[] = [];
  private held = 0;
  private active = 0;
  private inFlight = 0;
  private scheduled?: Promise<void>;
  private readonly sending = new Set<Promise<void>>();

  constructor(private readonly options: ExporterOptions) {
    // The `otlp` binding sets the Worker's name in its place.
    this.resource = keyValues({ "service.name": options.serviceName });
    this.envelopeBytes = byteLength(serializeRequest(this.request([])));
  }

  start(start: SpanStart): SpanRecord {
    return new SpanRecord(this, start);
  }

  queue(span: OTLPSpan): void {
    // Avoid scanning megabytes of text that cannot fit even if we evict
    // every waiting span. UTF-8 needs at least one byte per UTF-16 unit.
    const room = MAX_HELD_BYTES - this.active;
    if (room < MAX_REQUEST_BYTES) {
      let remaining = room;
      for (const { value } of span.attributes) {
        if ("stringValue" in value) remaining -= value.stringValue.length;
        if (remaining < 0) {
          this.reportDrops([span]);
          return;
        }
      }
    }
    // Measure the JSON once without serializing whole batches. The binding
    // consumes objects, not a second copy of the encoded payload.
    const json = measureJSON(span, 8192);
    if (json === undefined) {
      this.reportFailure([span], new TypeError("Invalid span"));
      return;
    }
    const bytes = jsonBytes(json);
    if (
      bytes + this.envelopeBytes >
      (this.options.maxRequestBytes ?? MAX_REQUEST_BYTES)
    ) {
      this.reportFailure([span], new ExportError("too_large"));
      return;
    }
    if (bytes > room) {
      this.reportDrops([span]);
      return;
    }
    this.pending.push({ span, bytes });
    this.held += bytes;
    const dropped: OTLPSpan[] = [];
    while (this.held > MAX_HELD_BYTES) {
      const oldest = this.pending.shift();
      if (!oldest) break;
      this.held -= oldest.bytes;
      dropped.push(oldest.span);
    }
    if (dropped.length) this.reportDrops(dropped);
    if (
      !this.scheduled &&
      (this.inFlight < MAX_CONCURRENT || !this.sending.size)
    ) {
      this.scheduled = outsideAnchors(() =>
        Promise.resolve().then(() => {
          this.scheduled = undefined;
          this.drain();
        })
      );
    }
  }

  private reportDrops(dropped: OTLPSpan[]) {
    this.options.warn({
      name: "spans_dropped",
      fields: {
        dropped: dropped.length,
        pending: this.pending.length,
        trace_ids: traceIdsOf(dropped),
        held_bytes: this.held,
        active_bytes: this.active
      }
    });
  }

  /** Resolves once everything queued has been sent or dropped. */
  async flush(): Promise<void> {
    while (this.scheduled || this.sending.size) {
      if (this.scheduled) await this.scheduled;
      else await Promise.all(this.sending);
    }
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

  private drain(): void {
    // ingest() cannot be aborted. If every slot timed out, drop the backlog
    // rather than hang flush() or start unbounded replacement requests.
    if (
      this.inFlight === MAX_CONCURRENT &&
      !this.sending.size &&
      this.pending.length
    ) {
      this.held = this.active;
      this.reportDrops(this.pending.splice(0).map((item) => item.span));
    }
    const limit = Math.min(
      BATCH_BYTES,
      this.options.maxRequestBytes ?? MAX_REQUEST_BYTES
    );
    while (this.pending.length && this.inFlight < MAX_CONCURRENT) {
      let bytes = 0;
      let count = 0;
      for (const item of this.pending) {
        if (count && this.envelopeBytes + bytes + item.bytes + count > limit)
          break;
        bytes += item.bytes;
        count++;
      }
      const batch = this.pending.splice(0, count).map((item) => item.span);
      this.active += bytes;
      this.inFlight++;
      const sending = this.send(this.request(batch), bytes)
        .catch((error) => this.reportFailure(batch, error))
        .finally(() => {
          this.sending.delete(sending);
          this.drain();
        });
      this.sending.add(sending);
    }
  }

  private reportFailure(batch: OTLPSpan[], error: unknown) {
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

  private async send(request: OTLPTraceRequest, bytes: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new ExportError("timeout")),
        this.options.timeoutMs ?? INGEST_TIMEOUT_MS
      );
    });
    try {
      const ingest = Promise.resolve()
        .then(() => this.options.sink.ingest(request))
        .then((response) => {
          response.body?.cancel().catch(() => {});
          if (!response.ok)
            throw new ExportError("http_error", response.status);
        })
        .finally(() => {
          // Timeouts release flush(), not the actual binding request.
          this.inFlight--;
          this.held -= bytes;
          this.active -= bytes;
          if (this.pending.length) this.drain();
        });
      await Promise.race([ingest, timeout]);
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
