import { describe, expect, it } from "vitest";
import {
  memoryExporter,
  otlpTracing,
  type OTLPTracingOptions,
  type Recording,
  type TracingContent
} from "../../index";
import { recordingOf, resolveTracing } from "../../otlp/tracing";
import { records } from "../../otlp/recording";

describe("records", () => {
  it("defaults to on for every OTLP category", () => {
    for (const kind of [
      "messages",
      "tools",
      "toolCalls",
      "errors",
      "systemInstructions"
    ] as const) {
      expect(records({}, kind)).toBe(true);
      expect(records({ content: false }, kind)).toBe(false);
    }
  });

  it("uses content for kinds not set on their own", () => {
    const options: TracingContent = { content: true };
    expect(records(options, "messages")).toBe(true);
    expect(records(options, "tools")).toBe(true);
    expect(records(options, "toolCalls")).toBe(true);

    const off: TracingContent = { content: true, messages: false };
    expect(records(off, "messages")).toBe(false);
    expect(records(off, "tools")).toBe(true);
  });

  it("uses legacy only when neither the kind nor content is set", () => {
    expect(records({}, "messages", true)).toBe(true);
    expect(records({ content: false }, "messages", true)).toBe(false);
    expect(records({ messages: true }, "messages", false)).toBe(true);
  });

  it("asks a recording function each time and fails closed when it throws", () => {
    let allowed = false;
    const recording: Recording = () => allowed;
    const options: TracingContent = { messages: recording };
    expect(records(options, "messages")).toBe(false);
    allowed = true;
    expect(records(options, "messages")).toBe(true);

    const throwing: TracingContent = {
      messages: () => {
        throw new Error("unreadable");
      },
      content: true
    };
    expect(records(throwing, "messages")).toBe(false);
    // A kind's throwing callback doesn't fall through to content or legacy.
    expect(records(throwing, "messages", true)).toBe(false);
  });
});

describe("resolveTracing and recordingOf", () => {
  it("caches options by object identity", () => {
    const options: OTLPTracingOptions = {
      exporter: memoryExporter(),
      content: true,
      runtime: null
    };
    const first = resolveTracing(options);
    expect(resolveTracing(options)).toBe(first);
    expect(recordingOf(first)).toEqual({ content: true });
    expect(records(recordingOf(first), "messages")).toBe(true);
  });

  it("returns an explicit tracing unchanged and keeps its original policy", () => {
    const options: OTLPTracingOptions = {
      exporter: memoryExporter(),
      messages: true,
      tools: false,
      runtime: null
    };
    const explicit = otlpTracing(options);
    expect(resolveTracing(explicit)).toBe(explicit);
    expect(resolveTracing(options)).not.toBe(explicit);
    expect(recordingOf(explicit)).toEqual({
      messages: true,
      tools: false
    });
    expect(records(recordingOf(explicit), "messages")).toBe(true);
    expect(records(recordingOf(explicit), "tools")).toBe(false);
    expect(records(recordingOf(explicit), "toolCalls")).toBe(true);
  });

  it("keeps the policy an explicit tracing was created with", () => {
    const options = {
      exporter: memoryExporter(),
      content: false,
      toolCalls: true,
      runtime: null
    };
    const explicit = otlpTracing(options);
    options.content = true;
    expect(recordingOf(explicit)).toEqual({
      content: false,
      toolCalls: true
    });
  });

  it("requires an explicit exporter", () => {
    expect(() => otlpTracing({} as unknown as OTLPTracingOptions)).toThrow(
      /exporter/
    );
    expect(() => resolveTracing({} as unknown as OTLPTracingOptions)).toThrow(
      /exporter/
    );
  });
});
