import * as ai from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import {
  memoryExporter,
  otlpTracing,
  type ExportedSpan
} from "../../observability";
import {
  modelInputAttributes,
  toolOutputAttributes
} from "../../observability/ai/content";
import { resolveRecording } from "../../observability/ai/recording";
import { wrapAISDK } from "../../observability/ai";
import { createAISDKWrapper } from "../../observability/ai/wrapper/wrap";
import { RecordingTracer } from "./recording-tracer";

const usage = {
  inputTokens: {
    cacheRead: undefined,
    cacheWrite: undefined,
    noCache: 3,
    total: 3
  },
  outputTokens: {
    reasoning: undefined,
    text: 2,
    total: 2
  }
};

function textModel(text = "ok"): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    modelId: "content-model",
    provider: "mock-provider",
    doGenerate: async () => ({
      content: [{ type: "text" as const, text }],
      finishReason: { raw: "stop", unified: "stop" as const },
      usage,
      warnings: []
    })
  });
}

function chatSpan(spans: readonly ExportedSpan[]): ExportedSpan | undefined {
  return spans.find(
    (span) => span.attributes["gen_ai.operation.name"] === "chat"
  );
}

function storedMessages(span: ExportedSpan | undefined): unknown {
  return JSON.parse(
    String(span?.attributes["gen_ai.input.messages"])
  ) as unknown;
}

describe("OTLP content budget", () => {
  it("keeps a 200 KB message whole on OTLP spans while native cuts it to 28 KiB", async () => {
    const messages: ai.ModelMessage[] = [
      { role: "user", content: `large-${"x".repeat(200_000)}` }
    ];

    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const wrapped = wrapAISDK(ai, { storeMessages: true, tracing });
    await wrapped.generateText({ messages, model: textModel() });
    await tracing.flush();

    const otlpChat = chatSpan(exporter.spans());
    const otlpMessages = storedMessages(otlpChat) as Array<{
      parts: Array<{ content?: string }>;
    }>;
    expect(otlpMessages).toHaveLength(1);
    expect(otlpMessages[0]?.parts[0]?.content).toBe(messages[0]?.content);

    const native = new RecordingTracer();
    const nativeWrapped = createAISDKWrapper(ai, {
      options: { storeMessages: true },
      tracer: native
    });
    await nativeWrapped.generateText({ messages, model: textModel() });
    const nativeChat = native.spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(nativeChat?.attributes["gen_ai.input.messages"]).toBeUndefined();
  });

  it("sizes oversized tool values without replaying getters or losing base64 summaries", () => {
    const limits = otlpTracing({ exporter: memoryExporter(), runtime: null })
      .tracer.limits;
    let reads = 0;
    const payload = {
      get large() {
        reads++;
        return "A".repeat(600_000);
      },
      label: "kept"
    };
    const result = toolOutputAttributes(payload, true, limits)[
      "gen_ai.tool.call.result"
    ];
    expect(reads).toBe(1);
    expect(result).toContain("base64");
    expect(result).toContain("kept");
    const text = { large: "界".repeat(600_000), nested: { other: "\\\n" } };
    const note = toolOutputAttributes(text, true, limits)[
      "gen_ai.tool.call.result"
    ];
    expect(JSON.parse(String(note))).toEqual({
      omitted: "tool payload exceeds trace attribute limit",
      bytes: new TextEncoder().encode(JSON.stringify(text)).length
    });
  });

  it("encodes the protected head once while trimming long histories", () => {
    const tracing = otlpTracing({ exporter: memoryExporter(), runtime: null });
    let reads = 0;
    const input = {
      toJSON() {
        reads++;
        return { ok: true };
      }
    };
    const prompt = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolName: "example", toolCallId: "one", input }
        ]
      },
      ...Array.from({ length: 60 }, () => ({
        role: "user",
        content: "é".repeat(12000)
      }))
    ];
    const attributes = modelInputAttributes(
      { prompt },
      resolveRecording(tracing, {}),
      tracing.tracer.limits
    );
    expect(reads).toBe(1);
    expect(
      attributes["cloudflare.agents.input.messages.omitted_count"]
    ).toBeGreaterThan(0);
  });

  it("cuts a message over the OTLP attribute budget while keeping the head and omission markers", async () => {
    const limits = otlpTracing({
      exporter: memoryExporter(),
      runtime: null
    }).tracer.limits;
    expect(limits?.maxAttributeBytes).toBeGreaterThan(200_000);
    const oversized = "y".repeat((limits?.maxAttributeBytes ?? 0) + 50_000);
    const messages: ai.ModelMessage[] = [
      { role: "user", content: "head-0" },
      { role: "assistant", content: "head-1" },
      { role: "user", content: oversized },
      { role: "assistant", content: "newest" }
    ];

    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const wrapped = wrapAISDK(ai, { storeMessages: true, tracing });
    await wrapped.generateText({ messages, model: textModel() });
    await tracing.flush();

    const chat = chatSpan(exporter.spans());
    const stored = storedMessages(chat) as Array<{
      parts: Array<{ content?: string }>;
    }>;
    expect(stored.map((message) => message.parts[0]?.content)).toEqual([
      "head-0",
      "head-1",
      "newest"
    ]);
    expect(
      chat?.attributes["cloudflare.agents.input.messages.omitted_count"]
    ).toBe(1);
    expect(
      chat?.attributes["cloudflare.agents.input.messages.omitted_index"]
    ).toBe(2);
  });
});
