import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { anchorScope } from "../../observability/otlp/anchor-scope";
import { runInInvocation } from "../../agent-invocation";
import type { AgentContextStore } from "../../internal_context";
import type {
  NativeSpan,
  NativeSpanContext
} from "../../observability/tracing/native";
import type { NativeTracing } from "../../observability/tracing/native";
import { writeSpanAttributes } from "../../observability/tracing/tracer";
import {
  Exporter,
  SpanKind,
  memoryExporter,
  type OTLPSink,
  type TracingWarning
} from "../../observability/otlp/otlp";
import {
  otlpSpans,
  otlpTracing,
  type OTLPSpanHandle
} from "../../observability/otlp/tracing";

type RuntimeSpan = Omit<NativeSpan, "isTraced"> & {
  isTraced: boolean;
  name: string;
  parent?: RuntimeSpan;
  links: NativeSpanContext[];
  attributes: Record<string, unknown>;
  ended: boolean;
};

function fakeRuntime() {
  const state = {
    spans: [] as RuntimeSpan[],
    links: true,
    traced: true,
    fails: false,
    active: new AsyncLocalStorage<RuntimeSpan>()
  };

  const span = (name: string, parent?: RuntimeSpan): RuntimeSpan => {
    const record: RuntimeSpan = {
      name,
      parent,
      links: [],
      attributes: {},
      ended: false,
      isTraced: true,
      setAttribute: (key, value) => (record.attributes[key] = value),
      recordException: () => {},
      end: () => {
        record.ended = true;
        record.isTraced = false;
      }
    };
    if (state.links) record.addLink = (link) => record.links.push(link.context);
    return record;
  };

  const root = () => Object.assign(span("fetch"), { isTraced: state.traced });

  const tracing: NativeTracing = {
    startActiveSpan<T>(name: string, callback: (s: RuntimeSpan) => T): T {
      if (state.fails) throw new Error("tracing is broken");
      const record = span(name, state.active.getStore());
      state.spans.push(record);
      return state.active.run(record, () => callback(record));
    },
    getActiveSpan: () => state.active.getStore() ?? root()
  };

  return { state, tracing };
}

const open = () => {
  const exporter = memoryExporter();
  const warnings: TracingWarning[] = [];
  const tracing = otlpTracing({
    exporter,
    runtime: null,
    onError: (warning) => void warnings.push(warning)
  });
  return { exporter, warnings, tracing };
};

describe("otlpTracing", () => {
  it("nests spans under the current span and gives sibling roots distinct trace IDs", async () => {
    const { exporter, tracing } = open();
    const spans = otlpSpans(tracing);

    tracing.tracer.withSpan("root", { "root.attr": 1 }, () => {
      const root = spans.current();
      expect(root).toBeDefined();
      tracing.tracer.withSpan("child", {}, () => {
        const child = spans.current();
        expect(child?.traceId).toBe(root?.traceId);
      });
    });
    tracing.tracer.withSpan("other-root", {}, () => undefined);
    await tracing.flush();

    const exported = exporter.spans();
    const root = exported.find((s) => s.name === "root");
    const child = exported.find((s) => s.name === "child");
    const other = exported.find((s) => s.name === "other-root");
    expect(root?.parentSpanId).toBeUndefined();
    expect(child?.parentSpanId).toBe(root?.spanId);
    expect(child?.traceId).toBe(root?.traceId);
    expect(other?.parentSpanId).toBeUndefined();
    expect(other?.traceId).not.toBe(root?.traceId);
    expect(root?.attributes).toMatchObject({ "root.attr": 1 });
  });

  it("preserves sync and async values and errors by identity, running the callback once", async () => {
    const { exporter, tracing } = open();
    const value = { ok: true };
    const asyncValue = { async: true };
    const syncError = new TypeError("sync");
    const asyncError = new RangeError("async");

    let syncCalls = 0;
    expect(
      tracing.tracer.withSpan("sync", {}, () => {
        syncCalls++;
        return value;
      })
    ).toBe(value);
    expect(syncCalls).toBe(1);

    let asyncCalls = 0;
    await expect(
      tracing.tracer.withSpan("async", {}, async () => {
        asyncCalls++;
        await Promise.resolve();
        return asyncValue;
      })
    ).resolves.toBe(asyncValue);
    expect(asyncCalls).toBe(1);

    let syncThrowCalls = 0;
    try {
      tracing.tracer.withSpan("sync-throw", {}, () => {
        syncThrowCalls++;
        throw syncError;
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBe(syncError);
    }
    expect(syncThrowCalls).toBe(1);

    let asyncThrowCalls = 0;
    try {
      await tracing.tracer.withSpan("async-throw", {}, async () => {
        asyncThrowCalls++;
        await Promise.resolve();
        throw asyncError;
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBe(asyncError);
    }
    expect(asyncThrowCalls).toBe(1);

    await tracing.flush();
    const exported = exporter.spans();
    expect(
      exported.find((s) => s.name === "sync-throw")?.attributes
    ).toMatchObject({ "error.type": "TypeError" });
    expect(
      exported.find((s) => s.name === "async-throw")?.attributes
    ).toMatchObject({ "error.type": "RangeError" });
  });

  it("exports an openSpan finished after an await as one complete span", async () => {
    const { exporter, tracing } = open();

    const span = tracing.tracer.openSpan("work", { start: true }, (s) => s);
    expect(span.isTraced).toBe(true);
    expect(exporter.spans()).toEqual([]);

    await Promise.resolve();
    writeSpanAttributes(span, { middle: "yes" });
    span.finish({ end: true });
    await tracing.flush();

    const exported = exporter.spans();
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatchObject({
      name: "work",
      kind: SpanKind.INTERNAL,
      attributes: { start: true, middle: "yes", end: true }
    });
    expect(exported[0]?.attributes).not.toHaveProperty(
      "cloudflare.agents.span.truncated"
    );
    expect(exported[0]?.status.code).toBe(0);
    expect(exported[0]?.startMs).toBeLessThanOrEqual(exported[0]?.endMs ?? 0);
  });

  it("writes attributes and ignores writes and finishes after the span ended", async () => {
    const { exporter, tracing } = open();

    const span = tracing.tracer.openSpan(
      "work",
      {},
      (s) => s
    ) as OTLPSpanHandle;
    writeSpanAttributes(span, { early: 1 });
    span.finish({ final: 2 });
    writeSpanAttributes(span, { late: 3 });
    span.finish({ later: 4 });
    span.fail(new Error("late"));

    await tracing.flush();
    const exported = exporter.spans();
    expect(exported).toHaveLength(1);
    expect(exported[0]?.attributes).toMatchObject({ early: 1, final: 2 });
    expect(exported[0]?.attributes).not.toHaveProperty("late");
    expect(exported[0]?.attributes).not.toHaveProperty("later");
    expect(exported[0]?.attributes).not.toHaveProperty("error.type");
    expect(exported[0]?.status.code).toBe(0);
  });

  it("records failure type and status without the message, and cancellations as canceled", async () => {
    const { exporter, tracing } = open();

    const error = new TypeError("secret detail");
    const failed = tracing.tracer.openSpan("failed", {}, (s) => s);
    failed.fail(error);

    const nonError = tracing.tracer.openSpan("non-error", {}, (s) => s);
    nonError.fail("nope");

    const canceled = tracing.tracer.openSpan("canceled", {}, (s) => s);
    canceled.fail({ name: "AbortError" });

    await tracing.flush();
    const exported = exporter.spans();
    const failedSpan = exported.find((s) => s.name === "failed");
    expect(failedSpan?.attributes).toMatchObject({ "error.type": "TypeError" });
    expect(failedSpan?.attributes).not.toHaveProperty(
      "cloudflare.agents.canceled"
    );
    expect(failedSpan?.status.code).toBe(2);
    expect(failedSpan?.status.message).toBeUndefined();

    const nonErrorSpan = exported.find((s) => s.name === "non-error");
    expect(nonErrorSpan?.attributes).toMatchObject({ "error.type": "string" });
    expect(nonErrorSpan?.status.code).toBe(2);

    const canceledSpan = exported.find((s) => s.name === "canceled");
    expect(canceledSpan?.attributes).toMatchObject({
      "cloudflare.agents.canceled": true
    });
    expect(canceledSpan?.attributes).not.toHaveProperty("error.type");
    expect(canceledSpan?.status.code).toBe(0);
  });

  it("uses CLIENT kind for chat spans and INTERNAL otherwise", async () => {
    const { exporter, tracing } = open();

    tracing.tracer.withSpan("chat model", {}, () => undefined);
    tracing.tracer.withSpan(
      "request",
      { "gen_ai.operation.name": "chat" },
      () => undefined
    );
    tracing.tracer.withSpan("execute_tool", {}, () => undefined);
    await tracing.flush();

    const exported = exporter.spans();
    expect(exported.find((s) => s.name === "chat model")?.kind).toBe(
      SpanKind.CLIENT
    );
    expect(exported.find((s) => s.name === "request")?.kind).toBe(
      SpanKind.CLIENT
    );
    expect(exported.find((s) => s.name === "execute_tool")?.kind).toBe(
      SpanKind.INTERNAL
    );
  });

  it("fails the span and rethrows when openSpan's activate throws", async () => {
    const { exporter, tracing } = open();
    const cause = new Error("activate failed");

    expect(() =>
      tracing.tracer.openSpan("op", {}, () => {
        throw cause;
      })
    ).toThrow(cause);

    await tracing.flush();
    expect(exporter.spans()[0]?.attributes).toMatchObject({
      "error.type": "Error"
    });
  });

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
    ]
  ] as const)("returns the work's value when the sink %s", async ([, sink]) => {
    const warnings: TracingWarning[] = [];
    const tracing = otlpTracing({
      exporter: sink,
      runtime: null,
      onError: (warning) => void warnings.push(warning)
    });

    const value = tracing.tracer.withSpan("op", {}, () => "done");
    expect(value).toBe("done");
    await expect(tracing.flush()).resolves.toBeUndefined();
    expect(warnings.some((w) => w.name === "export_failed")).toBe(true);
  });

  it("runs the callback once and reports when starting a span throws", async () => {
    const warnings: TracingWarning[] = [];
    const tracing = otlpTracing({
      exporter: memoryExporter(),
      runtime: null,
      onError: (warning) => void warnings.push(warning)
    });
    const spy = vi
      .spyOn(Exporter.prototype, "start")
      .mockImplementationOnce(() => {
        throw new TypeError("start broke");
      });

    let calls = 0;
    let value: number | Promise<number> | undefined;
    try {
      value = tracing.tracer.withSpan("op", {}, () => {
        calls++;
        return 7;
      });
    } finally {
      spy.mockRestore();
    }

    expect(await value).toBe(7);
    expect(calls).toBe(1);
    await tracing.flush();
    expect(
      warnings.some(
        (warning) =>
          warning.name === "tracing_failed" &&
          warning.fields.operation === "start"
      )
    ).toBe(true);
  });

  it("otlpSpans starts, runs and parents spans explicitly", async () => {
    const { exporter, tracing } = open();
    const spans = otlpSpans(tracing);

    expect(spans.current()).toBeUndefined();
    const root = spans.start("root", {});
    expect(spans.current()).toBeUndefined();

    let child: OTLPSpanHandle | undefined;
    let grandchild: OTLPSpanHandle | undefined;
    spans.run(root, () => {
      expect(spans.current()).toBe(root);
      child = spans.start("child", {});
      expect(spans.current()).toBe(root);
      spans.run(child, () => {
        expect(spans.current()).toBe(child);
        grandchild = spans.start("grandchild", {});
        grandchild.finish();
      });
      child.finish();
    });

    const otherRoot = spans.run(root, () =>
      spans.start("other-root", {}, null)
    );
    otherRoot.finish();
    root.finish();
    await tracing.flush();

    const exported = exporter.spans();
    const rootSpan = exported.find((s) => s.name === "root");
    const childSpan = exported.find((s) => s.name === "child");
    const grandchildSpan = exported.find((s) => s.name === "grandchild");
    const otherSpan = exported.find((s) => s.name === "other-root");
    expect(rootSpan?.parentSpanId).toBeUndefined();
    expect(childSpan?.parentSpanId).toBe(rootSpan?.spanId);
    expect(childSpan?.traceId).toBe(rootSpan?.traceId);
    expect(grandchildSpan?.parentSpanId).toBe(childSpan?.spanId);
    expect(grandchildSpan?.traceId).toBe(rootSpan?.traceId);
    expect(otherSpan?.parentSpanId).toBeUndefined();
    expect(otherSpan?.traceId).not.toBe(rootSpan?.traceId);
  });
});

describe("otlpTracing anchors", () => {
  it.each(["untraced", "no links", "ended anchor", "linked"])(
    "propagates synchronous failures exactly once (%s)",
    async (mode) => {
      const runtime = fakeRuntime();
      runtime.state.traced = mode !== "untraced";
      runtime.state.links = mode !== "no links";
      const onError = vi.fn();
      const tracing = otlpTracing({
        exporter: memoryExporter(),
        runtime: runtime.tracing,
        onError
      });
      const cause = new Error("application failure");
      const fail = vi.fn(() => {
        throw cause;
      });
      const run = () => tracing.tracer.withSpan("root", {}, fail);
      let caught: unknown;
      try {
        if (mode === "ended anchor") {
          const outer = AsyncLocalStorage.snapshot();
          anchorScope.run({ ended: true, outer, root: outer }, run);
        } else {
          run();
        }
      } catch (error) {
        caught = error;
      }
      await tracing.flush();
      expect(caught).toBe(cause);
      expect(fail).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    }
  );

  it("activates explicit children without restoring unrelated root context", async () => {
    const runtime = fakeRuntime();
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: runtime.tracing });
    const spans = otlpSpans(tracing);
    const caller = new AsyncLocalStorage<string>();
    const root = caller.run("original", () => spans.start("root", {}));
    await Promise.all(
      ["one", "two"].map((id) =>
        caller.run(id, async () => {
          const child = spans.start(id, {}, root);
          await spans.run(child, async () => {
            await Promise.resolve();
            expect(caller.getStore()).toBe(id);
            expect(spans.current()).toBe(child);
          });
          child.finish();
        })
      )
    );
    root.finish();
    await tracing.flush();
    expect(runtime.state.spans).toHaveLength(1);
    expect(runtime.state.spans[0]?.links[0]?.spanId).toBe(root.spanId);
    expect(
      exporter.spans().filter((s) => s.parentSpanId === root.spanId)
    ).toHaveLength(2);
  });
  it("anchors roots and links them, not children, and ends the anchor with the span", async () => {
    const runtime = fakeRuntime();
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: runtime.tracing });

    tracing.tracer.withSpan("root", {}, () => {
      tracing.tracer.withSpan("child", {}, () => undefined);
    });
    await tracing.flush();

    const exported = exporter.spans();
    const root = exported.find((s) => s.name === "root");
    const child = exported.find((s) => s.name === "child");
    const anchors = runtime.state.spans.filter((s) => s.name === "root");
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.links).toEqual([
      {
        traceId: root?.traceId,
        spanId: root?.spanId,
        traceFlags: 1
      }
    ]);
    expect(anchors[0]?.ended).toBe(true);
    expect(runtime.state.spans.filter((s) => s.name === "child")).toEqual([]);
    expect(child?.parentSpanId).toBe(root?.spanId);
  });

  it("keeps the anchor open until an openSpan finishes", async () => {
    const runtime = fakeRuntime();
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: runtime.tracing });

    const span = tracing.tracer.openSpan("open-root", {}, (s) => s);
    const anchor = runtime.state.spans.find((s) => s.name === "open-root");
    expect(anchor?.ended).toBe(false);
    await Promise.resolve();
    span.finish();
    expect(anchor?.ended).toBe(true);
    await tracing.flush();
    expect(exporter.spans().find((s) => s.name === "open-root")).toBeDefined();
  });

  it("still runs and exports work when the runtime cannot open an anchor", async () => {
    const runtime = fakeRuntime();
    runtime.state.fails = true;
    const exporter = memoryExporter();
    const warnings: TracingWarning[] = [];
    const tracing = otlpTracing({
      exporter,
      runtime: runtime.tracing,
      onError: (warning) => void warnings.push(warning)
    });

    let calls = 0;
    const value = tracing.tracer.withSpan("root", {}, () => {
      calls++;
      return "done";
    });
    expect(value).toBe("done");
    expect(calls).toBe(1);
    await tracing.flush();
    expect(exporter.spans().find((s) => s.name === "root")).toBeDefined();
    expect(
      warnings.some(
        (warning) =>
          warning.name === "tracing_failed" &&
          warning.fields.operation === "anchor"
      )
    ).toBe(true);
  });

  it("still exports spans when there is no runtime", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });

    const value = tracing.tracer.withSpan("root", {}, () => 1);
    expect(value).toBe(1);
    await tracing.flush();
    expect(exporter.spans()).toHaveLength(1);
  });
});

describe("otlpTracing invocation flush", () => {
  const store = (
    waitUntil: (promise: Promise<void>) => void
  ): AgentContextStore => ({
    agent: { ctx: { waitUntil } },
    connection: undefined,
    request: undefined,
    email: undefined
  });

  it("flushes once through the agent's waitUntil when an invocation ends", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const waits: Promise<void>[] = [];

    await runInInvocation(
      store((promise) => void waits.push(promise)),
      async () => {
        tracing.tracer.withSpan("root", {}, () => {
          tracing.tracer.withSpan("child", {}, () => undefined);
        });
      }
    );

    expect(waits).toHaveLength(1);
    await waits[0];
    expect(
      exporter
        .spans()
        .map((span) => span.name)
        .sort()
    ).toEqual(["child", "root"]);
  });

  it("registers no flush when no OTLP span ended, and a throwing waitUntil cannot fail the invocation", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const waits: Promise<void>[] = [];

    await runInInvocation(
      store((promise) => {
        waits.push(promise);
        throw new Error("waitUntil refused");
      }),
      () => undefined
    );
    expect(waits).toHaveLength(0);

    expect(() =>
      runInInvocation(
        store((promise) => {
          waits.push(promise);
          throw new Error("waitUntil refused");
        }),
        () => {
          tracing.tracer.withSpan("root", {}, () => undefined);
        }
      )
    ).not.toThrow();
    expect(waits).toHaveLength(1);
    await waits[0];
    expect(exporter.spans().map((span) => span.name)).toEqual(["root"]);
  });
});
