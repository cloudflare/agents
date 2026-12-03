import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Extension, HarnessSettings } from "@earendil-works/pi-durable";
import { createRegistry } from "@earendil-works/pi-durable";
import type {
  SpanOptions,
  TelemetryCarrier,
  TelemetryContext,
  TelemetrySpan
} from "@earendil-works/pi-telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { memoryExporter, piTracing } from "../index";
import { openTestAgent } from "./harness";

type Agent = Awaited<ReturnType<typeof openTestAgent>>;
const open: Agent[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((a) => a.close()));
});

/**
 * A host's own telemetry adapter: records the spans pi starts, with their
 * parents, and writes a `traceparent` of its own into pi's carriers.
 */
function recordingTelemetry() {
  const spans: { name: string; parent?: string; id: string }[] = [];
  const extracted: TelemetryCarrier[] = [];
  let next = 0;
  class Span implements TelemetrySpan {
    constructor(readonly id: string | undefined) {}
    get propagation() {
      return propagation;
    }
    startSpan<T>(
      options: SpanOptions,
      callback: (span: TelemetrySpan) => T | Promise<T>
    ): Promise<T> {
      const id = String(++next).padStart(16, "0");
      spans.push({
        name: options.name,
        id,
        ...(this.id ? { parent: this.id } : {})
      });
      return Promise.resolve().then(() => callback(new Span(id)));
    }
    addLink(): void {}
    addEvent(): void {}
    setAttributes(): void {}
    setStatus(): void {}
  }
  const propagation = {
    inject: (context: TelemetryContext) =>
      context instanceof Span && context.id
        ? { traceparent: `00-${"a".repeat(32)}-${context.id}-01` }
        : undefined,
    extract: (carrier: TelemetryCarrier | undefined) => {
      if (carrier) extracted.push(carrier);
      const id = carrier?.traceparent?.split("-")[2];
      return new Span(id);
    }
  };
  return { root: new Span(undefined), spans, extracted };
}

describe("telemetry and extension", () => {
  it("trace the same as instrument when wired by hand", async () => {
    const responses = () => [
      fauxAssistantMessage(fauxToolCall("lookup", { query: "meaning" }), {
        stopReason: "toolUse"
      }),
      fauxAssistantMessage(fauxText("It is 42."))
    ];
    const shape = async (byHand: boolean) => {
      const a = await openTestAgent({ byHand, responses: responses() });
      open.push(a);
      expect((await a.ask("What is the meaning?")).status).toBe("done");
      // The faux model's tool call IDs differ from run to run.
      const same = (value: unknown) =>
        typeof value === "string"
          ? value.replace(/tool:\d+:[a-z0-9]+/g, "tool:id")
          : value;
      return (await a.spans()).map((s) => ({
        name: s.name,
        status: s.status.code,
        input: same(s.attributes["gen_ai.input.messages"]),
        output: same(s.attributes["gen_ai.output.messages"]),
        arguments: same(s.attributes["gen_ai.tool.call.arguments"])
      }));
    };
    const byHand = await shape(true);
    expect(byHand.map((s) => s.name)).toEqual([
      "chat faux-1",
      "execute_tool lookup",
      "chat faux-1",
      "invoke_agent test-agent"
    ]);
    expect(byHand.every((s) => s.status === 0)).toBe(true);
    expect(byHand).toEqual(await shape(false));
  });
});

describe("instrument", () => {
  it("adds tracing's extension without installing into the host's registry, keeping its other options", () => {
    const tracing = piTracing({ exporter: memoryExporter() });
    const registry = createRegistry();
    const tools: Extension = { name: "tools" };
    registry.install(tools);
    const models = createModels();
    const options = tracing.instrument({ models, registry });

    expect(options.models).toBe(models);
    expect(
      registry
        .snapshot()
        .installed()
        .map((e) => e.name)
    ).toEqual(["tools"]);
    const snapshot = options.registry.snapshot();
    expect(snapshot.installed().map((e) => e.name)).toEqual([
      "tools",
      "agents.tracing"
    ]);
    expect(snapshot.extension("agents.tracing")?.name).toBe("agents.tracing");
    expect(snapshot.extension("tools")).toBe(tools);
    // One snapshot for each of the registry's: pi compares them.
    expect(options.registry.snapshot()).toBe(snapshot);
  });

  it("follows the host's registry as it changes", () => {
    const tracing = piTracing({ exporter: memoryExporter() });
    const registry = createRegistry();
    const options = tracing.instrument({ models: createModels(), registry });
    const before = options.registry.snapshot();
    let told = 0;
    const unsubscribe = options.registry.subscribe(() => told++);
    registry.install({ name: "later" });
    unsubscribe();

    expect(told).toBe(1);
    const after = options.registry.snapshot();
    expect(after).not.toBe(before);
    expect(after.installed().map((e) => e.name)).toEqual([
      "later",
      "agents.tracing"
    ]);
  });

  it("reads the host's settings live when only their extensions are frozen", () => {
    const tracing = piTracing({ exporter: memoryExporter() });
    const tools: Extension = { name: "tools" };
    // A host's settings object, whose `stream` it changes later.
    const settings: { stream: HarnessSettings["stream"] } = {
      stream: { deferred: false }
    };
    Object.defineProperty(settings, "extensions", {
      value: [tools],
      enumerable: true,
      writable: false,
      configurable: false
    });
    const options = tracing.instrument({
      models: createModels(),
      registry: createRegistry(),
      settings
    });
    const ours =
      typeof options.settings === "function"
        ? options.settings()
        : options.settings;
    expect(ours?.extensions?.map((e) => e.name)).toEqual([
      "tools",
      "agents.tracing"
    ]);
    settings.stream = { deferred: true };
    expect(ours?.stream).toEqual({ deferred: true });
    expect(Object.keys(ours ?? {})).toEqual(["stream", "extensions"]);
  });

  it("keeps the host's telemetry: both adapters see pi's spans, each with its own parents", async () => {
    const host = recordingTelemetry();
    const a = await openTestAgent({
      telemetry: host.root,
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { query: "q" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    open.push(a);
    await a.ask("Look it up.");
    const ours = await a.spans();

    // Tracing writes its GenAI spans as without a tee.
    expect(ours.map((s) => s.name).sort()).toEqual([
      "chat faux-1",
      "chat faux-1",
      "execute_tool lookup",
      "invoke_agent test-agent"
    ]);
    expect(new Set(ours.map((s) => s.traceId)).size).toBe(1);
    // The host's adapter gets pi's own spans, and its phases nest under the
    // admission its carrier names: its traceparent survived pi's storage.
    const names = new Set(host.spans.map((s) => s.name));
    expect(names).toContain("pi.durable.submit");
    expect(names).toContain("pi.durable.phase");
    expect(names).toContain("pi.ai.request");
    const submit = host.spans.find((s) => s.name === "pi.durable.submit");
    expect(
      host.spans.some(
        (s) => s.name === "pi.durable.phase" && s.parent === submit?.id
      )
    ).toBe(true);
    // Neither reads the other's carrier keys.
    for (const carrier of host.extracted)
      for (const key of Object.keys(carrier))
        expect(key.startsWith("agents.tracing")).toBe(false);
  });

  it("flush() resolves once the spans that ended are sent", async () => {
    const a = await openTestAgent({
      responses: [fauxAssistantMessage(fauxText("Hi."))]
    });
    open.push(a);
    await a.ask("Hello.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await a.tracing.flush();
    expect(a.exporter.spans().map((s) => s.name)).toContain(
      "invoke_agent test-agent"
    );
  });
});
