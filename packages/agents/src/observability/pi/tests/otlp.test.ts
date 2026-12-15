import { describe, expect, it } from "vitest";
import {
  byteLength,
  Exporter,
  MAX_PENDING_BYTES,
  MAX_REQUEST_BYTES,
  memoryExporter,
  newTraceId,
  serializeRequest,
  SpanKind,
  type OTLPSink,
  type OTLPTraceRequest,
  type TracingWarning
} from "../../otlp/otlp";
import { SCOPE } from "../scope";

/** A sink that answers with `respond` and keeps what it's sent, as `memoryExporter()` does. */
function sink(
  respond: () => Response | Promise<Response> = () => new Response(null)
) {
  const memory = memoryExporter();
  const bytes: number[] = [];
  const target: OTLPSink = {
    ingest(payload: OTLPTraceRequest) {
      bytes.push(byteLength(serializeRequest(payload)));
      void memory.ingest(payload);
      return Promise.resolve(respond());
    }
  };
  return { target, memory, bytes };
}

function exporterWith(
  target: OTLPSink,
  options: { timeoutMs?: number; maxRequestBytes?: number } = {}
) {
  const warnings: TracingWarning[] = [];
  const exporter = new Exporter({
    sink: target,
    warn: (warning) => void warnings.push(warning),
    serviceName: "pi",
    scope: SCOPE,
    ...options
  });
  return { exporter, warnings };
}

function endSpan(
  exporter: Exporter,
  name = "chat m",
  attributes: Record<string, string | number> = {}
) {
  const span = exporter.start({
    name,
    kind: SpanKind.CLIENT,
    traceId: newTraceId(),
    startTime: 1_000,
    attributes
  });
  span.end({}, 1_250);
  return span;
}

describe("Exporter", () => {
  it("sends OTLP/JSON spans with their resource and scope", async () => {
    const { target, memory } = sink();
    const { exporter } = exporterWith(target);
    const parent = exporter.start({
      name: "invoke_agent a",
      kind: SpanKind.INTERNAL,
      traceId: newTraceId(),
      startTime: 1_000
    });
    const child = exporter.start({
      name: "chat m",
      kind: SpanKind.CLIENT,
      traceId: parent.traceId,
      parentSpanId: parent.spanId,
      startTime: 1_100,
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.usage.input_tokens": 12,
        "gen_ai.usage.cost": 0.25,
        "cloudflare.agents.tool.definitions.names_only": true
      }
    });
    child.end({}, 1_200);
    parent.fail("boom", "it broke").end({}, 1_300);
    await exporter.flush();

    // One request: spans that end together go together.
    expect(memory.requests).toHaveLength(1);
    const values =
      memory.requests[0]?.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes;
    expect(values).toEqual([
      { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
      // OTLP/JSON writes 64-bit integers as strings.
      { key: "gen_ai.usage.input_tokens", value: { intValue: "12" } },
      { key: "gen_ai.usage.cost", value: { doubleValue: 0.25 } },
      {
        key: "cloudflare.agents.tool.definitions.names_only",
        value: { boolValue: true }
      }
    ]);
    const [chat, invoke] = memory.spans();
    expect(chat).toMatchObject({
      traceId: parent.traceId,
      spanId: child.spanId,
      parentSpanId: parent.spanId,
      kind: 3, // OTLP SPAN_KIND_CLIENT
      startMs: 1_100,
      endMs: 1_200,
      attributes: { "gen_ai.usage.input_tokens": 12 },
      resource: { "service.name": "pi" },
      scope: SCOPE.name
    });
    expect(invoke?.parentSpanId).toBeUndefined();
    expect(invoke?.status).toEqual({ code: 2, message: "it broke" });
    expect(invoke?.attributes["error.type"]).toBe("boom");
  });

  it("sends a list of strings as an OTLP array", async () => {
    const { target, memory } = sink();
    const { exporter } = exporterWith(target);
    exporter
      .start({
        name: "chat m",
        kind: SpanKind.CLIENT,
        traceId: newTraceId(),
        startTime: 1_000,
        attributes: { "gen_ai.response.finish_reasons": ["stop"] }
      })
      .end({}, 1_250);
    await exporter.flush();
    const [span] =
      memory.requests[0]?.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    expect(span?.attributes).toContainEqual({
      key: "gen_ai.response.finish_reasons",
      value: { arrayValue: { values: [{ stringValue: "stop" }] } }
    });
    expect(
      memory.spans()[0]?.attributes["gen_ai.response.finish_reasons"]
    ).toEqual(["stop"]);
  });

  it("cuts a status message to 500 characters", async () => {
    const { target, memory } = sink();
    const { exporter } = exporterWith(target);
    exporter
      .start({ name: "s", kind: SpanKind.INTERNAL, traceId: newTraceId() })
      .fail("boom", "e".repeat(10_000))
      .end();
    await exporter.flush();
    expect(memory.spans()[0]?.status.message).toHaveLength(500);
  });

  it("writes a span once, however often it is ended", async () => {
    const { target, memory } = sink();
    const { exporter } = exporterWith(target);
    endSpan(exporter).end();
    await exporter.flush();
    expect(memory.spans()).toHaveLength(1);
  });

  it("keeps each request under the otlp binding's 4 MiB limit", async () => {
    const { target, memory, bytes } = sink();
    const { exporter } = exporterWith(target);
    const content = "x".repeat(28 * 1024);
    // As many as the queue holds at once: 80 spans of about 258 KB each, as estimated.
    for (let i = 0; i < 80; i++)
      endSpan(exporter, "chat m", { a: content, b: content, c: content });
    await exporter.flush();
    expect(memory.spans()).toHaveLength(80);
    expect(bytes.length).toBeGreaterThan(1);
    for (const size of bytes) expect(size).toBeLessThan(MAX_REQUEST_BYTES);
  });

  it("splits a request whose JSON is over the limit, and drops a span over it alone", async () => {
    const { target, memory, bytes } = sink();
    const { exporter, warnings } = exporterWith(target, {
      maxRequestBytes: 50_000
    });
    const content = "x".repeat(10_000);
    for (let i = 0; i < 20; i++) endSpan(exporter, `fits ${i}`, { a: content });
    endSpan(exporter, "too big", { a: "y".repeat(60_000) });
    await exporter.flush();
    expect(memory.spans().map((span) => span.name)).toStrictEqual(
      Array.from({ length: 20 }, (_, i) => `fits ${i}`)
    );
    expect(bytes.length).toBeGreaterThan(1);
    for (const size of bytes) expect(size).toBeLessThanOrEqual(50_000);
    expect(warnings).toMatchObject([
      {
        name: "export_failed",
        fields: { batch_size: 1, error_type: "too_large" }
      }
    ]);
  });

  it("holds a bounded queue: past it, the oldest spans are dropped and reported", async () => {
    const { target, memory } = sink();
    const { exporter, warnings } = exporterWith(target);
    // Each estimated at about 3 MB: nine are more than the queue holds, eight aren't.
    const content = "x".repeat(1_000_000);
    expect(MAX_PENDING_BYTES).toBeGreaterThan(8 * 3_001_000);
    expect(MAX_PENDING_BYTES).toBeLessThan(9 * 3_000_000);
    for (let i = 0; i < 9; i++) endSpan(exporter, `span ${i}`, { a: content });
    await exporter.flush();
    expect(memory.spans().map((span) => span.name)).toStrictEqual(
      Array.from({ length: 8 }, (_, i) => `span ${i + 1}`)
    );
    expect(warnings).toMatchObject([
      { name: "spans_dropped", fields: { dropped: 1, pending: 8 } }
    ]);
    expect(warnings[0]?.fields.trace_ids).toMatch(/^[0-9a-f]{32}$/);
  });

  it("sends spans that end while a request is finishing", async () => {
    for (let ticks = 0; ticks < 12; ticks++) {
      const { target, memory } = sink();
      const { exporter } = exporterWith(target);
      endSpan(exporter);
      // End another span `ticks` microtasks later: some land as the drain finds the queue empty.
      let wait = Promise.resolve();
      for (let i = 0; i < ticks; i++) wait = wait.then(() => undefined);
      await wait.then(() => endSpan(exporter));
      await exporter.flush();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await exporter.flush();
      expect(memory.spans(), `after ${ticks} microtasks`).toHaveLength(2);
    }
  });

  it("times a hung request out, drops its batch, and carries on", async () => {
    let calls = 0;
    const { target, memory } = sink(() =>
      ++calls === 1 ? new Promise<Response>(() => {}) : new Response(null)
    );
    const { exporter, warnings } = exporterWith(target, { timeoutMs: 20 });
    endSpan(exporter, "first");
    await exporter.flush();
    endSpan(exporter, "second");
    await exporter.flush();
    expect(memory.spans().map((span) => span.name)).toEqual([
      "first",
      "second"
    ]);
    expect(warnings[0]).toMatchObject({
      name: "export_failed",
      fields: { batch_size: 1, error_type: "timeout" }
    });
    expect(warnings[0]?.fields.trace_ids).toMatch(/^[0-9a-f]{32}$/);
  });

  it("does not wait for an answer's body to be cancelled", async () => {
    const { target, memory } = sink(
      () =>
        new Response(
          new ReadableStream({
            cancel: () => new Promise<void>(() => {})
          })
        )
    );
    const { exporter, warnings } = exporterWith(target, { timeoutMs: 20 });
    endSpan(exporter, "first");
    endSpan(exporter, "second");
    const flushed = await Promise.race([
      exporter.flush().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 200))
    ]);
    expect(flushed).toBe(true);
    expect(memory.spans()).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  it("drops a batch the sink rejects, and sends the next, never quoting its answer", async () => {
    let calls = 0;
    const { target, memory } = sink(
      () => new Response("down", { status: ++calls === 1 ? 503 : 200 })
    );
    const { exporter, warnings } = exporterWith(target);
    endSpan(exporter, "rejected");
    await exporter.flush();
    endSpan(exporter, "accepted");
    await exporter.flush();
    expect(memory.spans().map((span) => span.name)).toEqual([
      "rejected",
      "accepted"
    ]);
    expect(warnings).toMatchObject([
      {
        name: "export_failed",
        fields: { status: 503, error_type: "http_error" }
      }
    ]);
    expect(JSON.stringify(warnings)).not.toContain("down");
  });

  it("reports a sink that throws, with a code and not its message", async () => {
    const { exporter, warnings } = exporterWith({
      ingest: () => {
        throw new Error("secret detail");
      }
    });
    endSpan(exporter);
    await exporter.flush();
    expect(warnings).toMatchObject([
      { name: "export_failed", fields: { error_type: "unexpected" } }
    ]);
    expect(JSON.stringify(warnings)).not.toContain("secret detail");
  });
});
