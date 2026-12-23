import { AsyncLocalStorage } from "node:async_hooks";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall
} from "@earendil-works/pi-ai";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeSpan, NativeSpanContext } from "../../tracing/native";
import { withInvocationScope } from "../../tracing/tracer";
import type { ExportedSpan, TracingWarning } from "../index";
import { openTestAgent } from "./harness";

/** A Workers tracing span, as the fake runtime records it. */
type RuntimeSpan = Omit<NativeSpan, "isTraced"> & {
  isTraced: boolean;
  name: string;
  parent?: RuntimeSpan;
  links: NativeSpanContext[];
  attributes: Record<string, unknown>;
  ended: boolean;
};

/**
 * Workers tracing (`cloudflare:workers`' `tracing`), faked: spans are
 * recorded, and the active span follows async context as the runtime's does.
 */
const runtime = vi.hoisted(() => {
  const state = {
    spans: [] as RuntimeSpan[],
    /** The runtime links spans; older runtimes don't. */
    links: true,
    /** The request is traced: observability is on. */
    traced: true,
    /** `startActiveSpan` throws, as a broken runtime might. */
    fails: false,
    active: undefined as AsyncLocalStorage<RuntimeSpan> | undefined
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
      updateName: (newName) => (record.name = newName),
      // The runtime stops tracing a span once it ends: work that still
      // carries it as the active span records nothing under it.
      end: () => {
        record.ended = true;
        record.isTraced = false;
      },
      recordException: () => {}
    };
    if (state.links) record.addLink = (link) => record.links.push(link.context);
    return record;
  };
  const root = () => Object.assign(span("fetch"), { isTraced: state.traced });
  const tracing = {
    startActiveSpan<T>(name: string, callback: (s: RuntimeSpan) => T): T {
      if (state.fails) throw new Error("tracing is broken");
      const record = span(name, state.active?.getStore());
      state.spans.push(record);
      return state.active!.run(record, () => callback(record));
    },
    getActiveSpan: () => state.active?.getStore() ?? root()
  };
  return { state, tracing };
});

vi.mock("../../tracing/cloudflare", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tracing/cloudflare")>()),
  nativeTracing: runtime.tracing
}));

const Query = obj({ query: str() });

/** The runtime span the probe tool's code last ran under. */
let seenByTool: RuntimeSpan | undefined;

/** A tool that notes which runtime span its code runs under, as a binding call would nest. */
const probeTool: ToolRegistration<typeof Query> = {
  name: "probe",
  description: "Note the active span.",
  parameters: Query,
  replay: "safe",
  async execute() {
    await Promise.resolve();
    seenByTool = runtime.state.active?.getStore();
    return { output: [{ type: "text", text: "noted" }] };
  }
};

const PROBE: Extension = {
  name: "probe",
  // SAFETY: a registration's parameter type is erased once installed.
  tools: [probeTool as ToolRegistration]
};

type Agent = Awaited<ReturnType<typeof openTestAgent>>;
const open: Agent[] = [];
async function agent(options: Parameters<typeof openTestAgent>[0]) {
  const a = await openTestAgent({ extensions: [PROBE], ...options });
  open.push(a);
  return a;
}

beforeEach(() => {
  runtime.state.spans.length = 0;
  runtime.state.links = true;
  runtime.state.traced = true;
  runtime.state.fails = false;
  runtime.state.active = new AsyncLocalStorage<RuntimeSpan>();
  seenByTool = undefined;
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((a) => a.close()));
});

const one = (spans: ExportedSpan[], name: string) => {
  const found = spans.filter((s) => s.name === name);
  const [span] = found;
  expect(found, name).toHaveLength(1);
  if (span === undefined) throw new Error(`no ${name} span`);
  return span;
};

const anchorsNamed = (name: string) =>
  runtime.state.spans.filter((s) => s.name === name);

const linkTo = (span: ExportedSpan) => ({
  traceId: span.traceId,
  spanId: span.spanId,
  traceFlags: 1
});

const toolRun = [
  fauxAssistantMessage(fauxToolCall("probe", { query: "first" }), {
    stopReason: "toolUse"
  }),
  fauxAssistantMessage(fauxText("Done."))
];

describe("anchor spans", () => {
  it("anchors each agent span in the Worker's trace, linked to it", async () => {
    const a = await agent({ responses: toolRun });

    expect((await a.ask("Probe it.")).status).toBe("done");
    const spans = await a.spans();
    const invoke = one(spans, "invoke_agent test-agent");
    const tool = one(spans, "execute_tool probe");
    const chats = spans.filter((s) => s.name === "chat faux-1");

    const runAnchors = anchorsNamed("invoke_agent test-agent");
    expect(runAnchors.length).toBeGreaterThan(0);
    for (const anchor of runAnchors)
      expect(anchor.links).toEqual([linkTo(invoke)]);

    const chatAnchors = anchorsNamed("chat faux-1");
    expect(chatAnchors).toHaveLength(2);
    expect(chatAnchors.flatMap((anchor) => anchor.links)).toEqual(
      chats.map(linkTo)
    );
    // A model request is the run's work: its anchor is under the run's.
    for (const anchor of chatAnchors)
      expect(anchor.parent?.name).toBe("invoke_agent test-agent");

    const [toolAnchor, ...others] = anchorsNamed("execute_tool probe");
    expect(others).toEqual([]);
    expect(toolAnchor?.links).toEqual([linkTo(tool)]);
    // The model request that asked for the call has ended by the time the
    // call runs: its anchor sits beside that request's, not under a dead span.
    expect(toolAnchor?.parent?.ended).not.toBe(true);

    expect(runtime.state.spans.every((anchor) => anchor.ended)).toBe(true);
  });

  it("runs a tool's code under its anchor, across an await", async () => {
    const a = await agent({ responses: toolRun });

    await a.ask("Probe it.");

    expect(seenByTool?.name).toBe("execute_tool probe");
  });

  it("exports outside the anchors, so exports aren't part of the agent's work", async () => {
    const exportedUnder: (RuntimeSpan | undefined)[] = [];
    const a = await agent({
      responses: toolRun,
      exporter: {
        async ingest() {
          exportedUnder.push(runtime.state.active?.getStore());
          return new Response(null, { status: 200 });
        }
      }
    });

    expect((await a.ask("Probe it.")).status).toBe("done");

    await vi.waitFor(() => expect(exportedUnder.length).toBeGreaterThan(0));
    expect(exportedUnder.every((span) => span === undefined)).toBe(true);
  });

  it("truncates anchors when the invocation that opened them ends first", async () => {
    const a = await agent({ responses: toolRun });

    // The invocation returns without waiting for the run, as a submit does.
    let asked: ReturnType<Agent["ask"]> | undefined;
    withInvocationScope(() => {
      asked = a.ask("Probe it.");
    });

    expect((await asked)?.status).toBe("done");
    expect(runtime.state.spans.length).toBeGreaterThan(0);
    for (const anchor of runtime.state.spans) {
      expect(anchor.ended).toBe(true);
      expect(anchor.attributes).toEqual({
        "cloudflare.agents.span.truncated": true
      });
    }
  });

  it.for([
    ["on a runtime without span links", "links"],
    ["when the request isn't traced", "traced"]
  ] as const)(
    "opens no anchors %s, and still traces the run",
    async ([, off]) => {
      runtime.state[off] = false;
      const a = await agent({ responses: toolRun });

      expect((await a.ask("Probe it.")).status).toBe("done");

      expect(runtime.state.spans).toEqual([]);
      expect(seenByTool).toBeUndefined();
      one(await a.spans(), "execute_tool probe");
    }
  );

  it("runs pi unanchored when the runtime fails to open an anchor, and says so", async () => {
    runtime.state.fails = true;
    const seen: TracingWarning[] = [];
    const a = await agent({
      responses: toolRun,
      onError: (warning) => void seen.push(warning)
    });

    expect((await a.ask("Probe it.")).status).toBe("done");

    one(await a.spans(), "execute_tool probe");
    expect(seen.length).toBeGreaterThan(0);
    expect(
      seen.every(
        (warning) =>
          warning.name === "tracing_failed" &&
          warning.fields.operation === "anchor"
      )
    ).toBe(true);
  });
});
