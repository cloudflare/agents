import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import {
  byteLength,
  MAX_REQUEST_BYTES,
  memoryExporter,
  type ExportedSpan,
  type OTLPSink,
  type OTLPTraceRequest,
  type TracingWarning
} from "../../observability/otlp/otlp";
import {
  otlpSpans,
  otlpTracing,
  type OTLPSpanHandle
} from "../../observability/otlp/tracing";
import {
  createTracer,
  type AgentSpan,
  type SpanRuntime,
  type SpanWriter,
  type TraceAttributeValue
} from "../../observability/tracing/tracer";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const randomDelay = () => sleep(Math.floor(Math.random() * 4));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Resolves to `true` if `promise` settles before `ms`; clears its timer. */
async function resolvesWithin(
  promise: Promise<void>,
  ms: number
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function open() {
  const exporter = memoryExporter();
  const warnings: TracingWarning[] = [];
  const tracing = otlpTracing({
    exporter,
    runtime: null,
    onError: (warning) => void warnings.push(warning)
  });
  return { exporter, warnings, tracing, spans: otlpSpans(tracing) };
}

describe("otlpTracing pressure", () => {
  it("keeps parentage and totals across 500 concurrent trees", async () => {
    const { exporter, tracing } = open();
    const bookkeeping = { ended: 0 };
    const TREES = 500;
    const BRANCHES = ["a", "b"] as const;
    const DEPTH = 4;

    const runTree = async (tree: number) => {
      const attributes = { "test.tree": tree };
      await tracing.tracer.withSpan(`root-${tree}`, attributes, async () => {
        bookkeeping.ended += 1;
        await tracing.tracer.openSpan(
          `mid-${tree}`,
          attributes,
          async (span) => {
            try {
              const nest = async (
                branch: string,
                depth: number
              ): Promise<void> => {
                if (depth === 0) return;
                await tracing.tracer.withSpan(
                  `${branch}-${tree}-${depth}`,
                  attributes,
                  async () => {
                    await randomDelay();
                    await nest(branch, depth - 1);
                  }
                );
                bookkeeping.ended += 1;
              };
              await Promise.all(BRANCHES.map((branch) => nest(branch, DEPTH)));
            } finally {
              span.finish();
              bookkeeping.ended += 1;
            }
          }
        );
      });
    };

    await Promise.all(
      Array.from({ length: TREES }, (_, tree) => runTree(tree))
    );
    await tracing.flush();

    const exported = exporter.spans();
    expect(exported).toHaveLength(bookkeeping.ended);
    expect(bookkeeping.ended).toBe(TREES * (1 + 1 + BRANCHES.length * DEPTH));

    const byTrace = new Map<string, ExportedSpan[]>();
    const byId = new Map(exported.map((span) => [span.spanId, span]));
    for (const span of exported) {
      const group = byTrace.get(span.traceId);
      if (group) group.push(span);
      else byTrace.set(span.traceId, [span]);
    }
    expect(byTrace.size).toBe(TREES);

    for (const [traceId, group] of byTrace) {
      expect(group).toHaveLength(10);
      const roots = group.filter((span) => span.parentSpanId === undefined);
      expect(roots).toHaveLength(1);
      expect(roots[0]?.name.startsWith("root-")).toBe(true);
      for (const span of group) {
        if (span.parentSpanId === undefined) continue;
        const parent = byId.get(span.parentSpanId);
        expect(parent, `${span.name}'s parent`).toBeDefined();
        expect(parent?.traceId).toBe(traceId);
        expect(group.some((other) => other.spanId === span.parentSpanId)).toBe(
          true
        );
      }
    }
    expect(
      new Set(
        exported
          .filter((span) => span.name.startsWith("root-"))
          .map((span) => span.name)
      ).size
    ).toBe(TREES);
  });

  it("bounds concurrent exports and retained bytes behind a slow sink", async () => {
    const memory = memoryExporter();
    const warnings: TracingWarning[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const sizes: number[] = [];
    const sink: OTLPSink = {
      async ingest(payload: OTLPTraceRequest) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        sizes.push(byteLength(JSON.stringify(payload)));
        try {
          await sleep(20);
          return await memory.ingest(payload);
        } finally {
          inFlight -= 1;
        }
      }
    };
    const tracing = otlpTracing({
      exporter: sink,
      runtime: null,
      onError: (warning) => void warnings.push(warning)
    });

    const payload = "x".repeat(3072);
    const TOTAL = 5000;
    let ended = 0;
    for (let i = 0; i < TOTAL; i++) {
      tracing.tracer.withSpan(
        `span-${i}`,
        { "test.payload": payload },
        () => undefined
      );
      ended += 1;
    }

    await expect(tracing.flush()).resolves.toBeUndefined();
    expect(maxInFlight).toBe(4);
    expect(sizes.length).toBeGreaterThan(1);
    for (const size of sizes)
      expect(size).toBeLessThanOrEqual(MAX_REQUEST_BYTES);

    const exported = memory.spans().length;
    const droppedWarnings = warnings.filter(
      (warning) => warning.name === "spans_dropped"
    );
    const dropped = droppedWarnings.reduce((sum, warning) => {
      const value = warning.fields.dropped;
      return sum + (typeof value === "number" ? value : 0);
    }, 0);
    expect(exported + dropped).toBe(ended);
    expect(dropped).toBeGreaterThan(0);
    expect(droppedWarnings.length).toBeGreaterThan(0);
  });

  describe("failing sinks", () => {
    const withUnhandledCheck = async (body: () => Promise<void>) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (event: PromiseRejectionEvent) => {
        unhandled.push(event.reason);
        event.preventDefault();
      };
      addEventListener("unhandledrejection", onUnhandled);
      try {
        await body();
        await sleep(20);
        expect(unhandled).toEqual([]);
      } finally {
        removeEventListener("unhandledrejection", onUnhandled);
      }
    };

    it.for([
      [
        "throws synchronously",
        {
          ingest(): Promise<Response> {
            throw new TypeError("sink broke");
          }
        } satisfies OTLPSink
      ],
      [
        "rejects",
        {
          async ingest(): Promise<Response> {
            throw new TypeError("sink rejected");
          }
        } satisfies OTLPSink
      ],
      [
        "answers non-2xx",
        {
          async ingest(): Promise<Response> {
            return new Response("down", { status: 503 });
          }
        } satisfies OTLPSink
      ]
    ] as const)("survives a sink that %s", async ([, sink]) => {
      await withUnhandledCheck(async () => {
        const warnings: TracingWarning[] = [];
        const tracing = otlpTracing({
          exporter: sink,
          runtime: null,
          onError: (warning) => void warnings.push(warning)
        });
        const value = tracing.tracer.withSpan("op", {}, () => ({ ok: true }));
        expect(value).toEqual({ ok: true });
        await expect(tracing.flush()).resolves.toBeUndefined();
        expect(warnings.some((w) => w.name === "export_failed")).toBe(true);
      });
    });

    it("times out a sink that never answers", async () => {
      await withUnhandledCheck(async () => {
        vi.useFakeTimers();
        try {
          const warnings: TracingWarning[] = [];
          const sink: OTLPSink = {
            ingest: () => new Promise<Response>(() => {})
          };
          const tracing = otlpTracing({
            exporter: sink,
            runtime: null,
            onError: (warning) => void warnings.push(warning)
          });
          expect(tracing.tracer.withSpan("op", {}, () => "done")).toBe("done");
          const flushed = tracing.flush();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(30_001);
          await expect(flushed).resolves.toBeUndefined();
          expect(warnings).toMatchObject([
            { name: "export_failed", fields: { error_type: "timeout" } }
          ]);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  it("handles a 3 MB span without blocking its batch", async () => {
    const { exporter, warnings, tracing } = open();
    const SMALL = 20;
    const large = "x".repeat(3 * 1024 * 1024);
    const handles: AgentSpan[] = [];
    for (let i = 0; i < 10; i++) {
      handles.push(
        tracing.tracer.openSpan(`small-${i}`, { i }, (span) => span)
      );
    }
    handles.push(
      tracing.tracer.openSpan("large", { "test.big": large }, (span) => span)
    );
    for (let i = 10; i < SMALL; i++) {
      handles.push(
        tracing.tracer.openSpan(`small-${i}`, { i }, (span) => span)
      );
    }
    for (const handle of handles) handle.finish();

    await expect(tracing.flush()).resolves.toBeUndefined();
    const exported = exporter.spans();
    const smalls = exported.filter((span) => span.name.startsWith("small-"));
    expect(smalls).toHaveLength(SMALL);
    expect(new Set(smalls.map((span) => span.name)).size).toBe(SMALL);

    const largeSpan = exported.find((span) => span.name === "large");
    const tooLarge = warnings.some(
      (warning) =>
        warning.name === "export_failed" &&
        warning.fields.error_type === "too_large"
    );
    expect(largeSpan !== undefined || tooLarge).toBe(true);
    if (largeSpan !== undefined) {
      expect(largeSpan.attributes["test.big"]).toHaveLength(large.length);
    }
  });

  describe("misuse", () => {
    it("is idempotent when finish, fail and writes are repeated", async () => {
      const { exporter, tracing } = open();
      const span = tracing.tracer.openSpan(
        "many",
        { start: 1 },
        (s) => s as OTLPSpanHandle
      );
      for (let i = 0; i < 50; i++) {
        span.finish({ again: i });
        span.fail(new TypeError("late"));
      }
      span.writeAttributes({ after: true });
      span.finish({ later: true });
      span.fail(new Error("later"));

      const failed = tracing.tracer.openSpan(
        "failed-once",
        {},
        (s) => s as OTLPSpanHandle
      );
      failed.fail(new TypeError("first"));
      failed.fail(new RangeError("second"));
      failed.finish({ afterFail: true });
      failed.writeAttributes({ ignored: true });

      await tracing.flush();
      const exported = exporter.spans();
      expect(exported).toHaveLength(2);
      const many = exported.find((s) => s.name === "many");
      expect(many?.attributes).toEqual({ start: 1, again: 0 });
      expect(many?.status.code).toBe(0);
      const once = exported.find((s) => s.name === "failed-once");
      expect(once?.attributes).toMatchObject({ "error.type": "TypeError" });
      expect(once?.attributes).not.toHaveProperty("afterFail");
      expect(once?.attributes).not.toHaveProperty("ignored");
    });

    it("never exports an openSpan nobody finished and leaks no parentage", async () => {
      const { exporter, tracing, spans } = open();
      const leaked = tracing.tracer.openSpan("leaked", {}, (s) => s);
      expect(leaked.isTraced).toBe(true);
      expect(spans.current()).toBeUndefined();

      tracing.tracer.withSpan("root", {}, () => {
        const innerLeak = tracing.tracer.openSpan("inner-leaked", {}, (s) => s);
        expect(spans.current()).toBeDefined();
        expect(spans.current()).not.toBe(innerLeak);
        tracing.tracer.withSpan("child", {}, () => undefined);
      });
      await tracing.flush();
      const exported = exporter.spans();
      expect(exported.map((s) => s.name).sort()).toEqual(["child", "root"]);
      const root = exported.find((s) => s.name === "root");
      const child = exported.find((s) => s.name === "child");
      expect(root?.parentSpanId).toBeUndefined();
      expect(child?.parentSpanId).toBe(root?.spanId);
    });

    it("parents spans started in a finished span's async continuation to it", async () => {
      const { exporter, tracing } = open();
      const gate = deferred();
      let continuation: Promise<void> = Promise.resolve();
      await tracing.tracer.withSpan("root", {}, () => {
        continuation = (async () => {
          await gate.promise;
          await tracing.tracer.withSpan("after", {}, () => undefined);
        })();
      });
      gate.resolve();
      await continuation;
      await tracing.flush();
      const exported = exporter.spans();
      const root = exported.find((s) => s.name === "root");
      const after = exported.find((s) => s.name === "after");
      expect(root).toBeDefined();
      expect(after?.parentSpanId).toBe(root?.spanId);
      expect(after?.traceId).toBe(root?.traceId);
    });
  });

  it("releases pending work and the current span between rounds", async () => {
    const { exporter, tracing, spans } = open();
    const ROUNDS = 10;
    const PER_ROUND = 1000;
    let expected = 0;
    for (let round = 0; round < ROUNDS; round++) {
      for (let i = 0; i < PER_ROUND; i++) {
        tracing.tracer.withSpan(
          `r${round}-s${i}`,
          { round, i },
          () => undefined
        );
      }
      expected += PER_ROUND;
      await tracing.flush();
      expect(spans.current()).toBeUndefined();
      expect(exporter.spans()).toHaveLength(expected);

      const requestsBefore = exporter.requests.length;
      expect(await resolvesWithin(tracing.flush(), 20)).toBe(true);
      await sleep(0);
      await tracing.flush();
      expect(exporter.requests.length).toBe(requestsBefore);
    }
    expect(exporter.spans()).toHaveLength(ROUNDS * PER_ROUND);
  });

  it("interleaves with the native createTracer without crossing parentage", async () => {
    const native = fakeSpanRuntime();
    const tracer = createTracer(native.runtime);
    const { exporter, tracing } = open();
    const otlp = tracing.tracer;

    const flow = async (id: number) => {
      await tracer.withSpan(`n-root-${id}`, {}, async () => {
        await otlp.withSpan(`o-root-${id}`, {}, async () => {
          await tracer.withSpan(`n-mid-${id}`, {}, async () => {
            await otlp.withSpan(`o-mid-${id}`, {}, async () => {
              await randomDelay();
              await Promise.all([
                tracer.withSpan(`n-leaf-${id}`, {}, async () => {
                  await randomDelay();
                }),
                otlp.withSpan(`o-leaf-${id}`, {}, async () => {
                  await randomDelay();
                })
              ]);
            });
          });
        });
      });
    };
    await Promise.all([flow(0), flow(1), flow(2)]);
    await tracing.flush();

    expect(native.roots.map((span) => span.name).sort()).toEqual([
      "n-root-0",
      "n-root-1",
      "n-root-2"
    ]);
    for (let id = 0; id < 3; id++) {
      const root = native.all.find((s) => s.name === `n-root-${id}`);
      const mid = native.all.find((s) => s.name === `n-mid-${id}`);
      const leaf = native.all.find((s) => s.name === `n-leaf-${id}`);
      expect(root?.parent).toBeUndefined();
      expect(mid?.parent).toBe(root);
      expect(leaf?.parent).toBe(mid);
      expect(root?.ended).toBe(true);
    }

    const exported = exporter.spans();
    expect(exported).toHaveLength(9);
    for (let id = 0; id < 3; id++) {
      const root = exported.find((s) => s.name === `o-root-${id}`);
      const mid = exported.find((s) => s.name === `o-mid-${id}`);
      const leaf = exported.find((s) => s.name === `o-leaf-${id}`);
      expect(root?.parentSpanId).toBeUndefined();
      expect(mid?.parentSpanId).toBe(root?.spanId);
      expect(leaf?.parentSpanId).toBe(mid?.spanId);
      expect(mid?.traceId).toBe(root?.traceId);
      expect(leaf?.traceId).toBe(root?.traceId);
    }
    expect(new Set(exported.map((span) => span.traceId)).size).toBe(3);
    expect(exported.some((span) => span.name.startsWith("n-"))).toBe(false);
  });
});

type RecordedNativeSpan = Omit<SpanWriter, "isTraced"> & {
  readonly name: string;
  readonly parent: RecordedNativeSpan | undefined;
  readonly children: RecordedNativeSpan[];
  readonly attributes: Record<string, TraceAttributeValue>;
  isTraced: boolean;
  ended: boolean;
};

function fakeSpanRuntime() {
  const active = new AsyncLocalStorage<RecordedNativeSpan>();
  const roots: RecordedNativeSpan[] = [];
  const all: RecordedNativeSpan[] = [];
  const runtime: SpanRuntime = {
    startActiveSpan<T>(name: string, run: (span: SpanWriter) => T): T {
      const parent = active.getStore();
      const record: RecordedNativeSpan = {
        name,
        parent,
        children: [],
        attributes: {},
        isTraced: true,
        ended: false,
        setAttribute(key, value) {
          if (value !== undefined) record.attributes[key] = value;
        },
        end() {
          record.isTraced = false;
          record.ended = true;
        }
      };
      all.push(record);
      if (parent) parent.children.push(record);
      else roots.push(record);
      return active.run(record, () => run(record));
    }
  };
  return { runtime, roots, all };
}
