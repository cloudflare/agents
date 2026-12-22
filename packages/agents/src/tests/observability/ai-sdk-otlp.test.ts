import * as ai from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  memoryExporter,
  otlpTracing,
  type ExportedSpan
} from "../../observability";
import { wrapAISDK } from "../../observability/ai";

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

function twoStepGenerateModel(toolName = "double"): MockLanguageModelV4 {
  let call = 0;
  return new MockLanguageModelV4({
    modelId: "otlp-model",
    provider: "mock-provider",
    doGenerate: async () => {
      call += 1;
      return call === 1
        ? {
            content: [
              {
                type: "tool-call" as const,
                input: JSON.stringify({ value: 21 }),
                toolCallId: "double-1",
                toolName
              }
            ],
            finishReason: { raw: "tool-calls", unified: "tool-calls" as const },
            usage,
            warnings: []
          }
        : {
            content: [{ type: "text" as const, text: "42" }],
            finishReason: { raw: "stop", unified: "stop" as const },
            usage,
            warnings: []
          };
    }
  });
}

function twoStepStreamModel(): MockLanguageModelV4 {
  let call = 0;
  return new MockLanguageModelV4({
    modelId: "otlp-stream-model",
    provider: "mock-provider",
    doStream: async () => {
      call += 1;
      if (call === 1) {
        return {
          stream: ai.simulateReadableStream({ chunks: toolCallChunks() })
        };
      }
      return { stream: ai.simulateReadableStream({ chunks: textChunks() }) };
    }
  });
}

function byOperation(spans: readonly ExportedSpan[], operation: string) {
  return spans.filter(
    (span) => span.attributes["gen_ai.operation.name"] === operation
  );
}

function expectOneTrace(spans: readonly ExportedSpan[]): ExportedSpan {
  const roots = spans.filter((span) => span.parentSpanId === undefined);
  expect(roots).toHaveLength(1);
  const root = roots[0];
  if (root === undefined) throw new Error("no root span");
  expect(root.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
  for (const span of spans) {
    expect(span.traceId).toBe(root.traceId);
    expect(span.resource["service.name"]).toBe("agents");
    expect(span.scope).toBe("agents/observability/ai");
    expect(span.attributes["cloudflare.agents.span.truncated"]).toBeUndefined();
  }
  return root;
}

describe("wrapAISDK with otlpTracing", () => {
  it("exports a generateText tree of one invoke_agent with chats and a tool", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const wrapped = wrapAISDK(ai, { tracing });

    const result = await wrapped.generateText({
      model: twoStepGenerateModel(),
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: { functionId: "otlp-agent" },
      tools: {
        double: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => value * 2
        })
      }
    });
    expect(result.text).toBe("42");
    await tracing.flush();

    const spans = exporter.spans();
    const root = expectOneTrace(spans);
    expect(root.name).toBe("invoke_agent otlp-agent");
    expect(root.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "otlp-agent",
      "gen_ai.usage.input_tokens": 6,
      "gen_ai.usage.output_tokens": 4,
      "cloudflare.agents.response.finish_reason": "stop",
      "cloudflare.agents.tool.count": 1
    });

    const chats = byOperation(spans, "chat");
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect(chat.parentSpanId).toBe(root.spanId);
      expect(chat.attributes["gen_ai.usage.input_tokens"]).toBe(3);
      expect(chat.attributes["gen_ai.usage.output_tokens"]).toBe(2);
    }
    expect(
      chats.map(
        (chat) => chat.attributes["cloudflare.agents.response.finish_reason"]
      )
    ).toEqual(["tool-calls", "stop"]);

    const tools = byOperation(spans, "execute_tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.parentSpanId).toBe(root.spanId);
    expect(tools[0]?.attributes).toMatchObject({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "double"
    });
  });

  it("exports a streamText tree of one invoke_agent with chats and a tool", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const wrapped = wrapAISDK(ai, { tracing });

    const result = wrapped.streamText({
      model: twoStepStreamModel(),
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: { functionId: "otlp-stream-agent" },
      tools: {
        double: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => value * 2
        })
      }
    });
    for await (const _part of result.fullStream) {
      // Consume the complete multi-step stream.
    }
    expect(await result.text).toBe("42");
    await tracing.flush();

    const spans = exporter.spans();
    const root = expectOneTrace(spans);
    expect(root.name).toBe("invoke_agent otlp-stream-agent");
    expect(root.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "otlp-stream-agent",
      "gen_ai.usage.input_tokens": 6,
      "gen_ai.usage.output_tokens": 4,
      "cloudflare.agents.response.finish_reason": "stop",
      "cloudflare.agents.tool.count": 1
    });

    const chats = byOperation(spans, "chat");
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect(chat.parentSpanId).toBe(root.spanId);
      expect(chat.attributes["gen_ai.usage.input_tokens"]).toBe(3);
      expect(chat.attributes["gen_ai.usage.output_tokens"]).toBe(2);
    }
    expect(
      chats.map(
        (chat) => chat.attributes["cloudflare.agents.response.finish_reason"]
      )
    ).toEqual(["tool-calls", "stop"]);

    const tools = byOperation(spans, "execute_tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.parentSpanId).toBe(root.spanId);
    expect(tools[0]?.attributes["gen_ai.tool.name"]).toBe("double");
  });

  it("nests a wrapped generateText called by a tool under that execute_tool span", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const wrapped = wrapAISDK(ai, { tracing });

    const innerModel = new MockLanguageModelV4({
      modelId: "inner-model",
      provider: "mock-provider",
      doGenerate: async () => ({
        content: [{ type: "text" as const, text: "inner" }],
        finishReason: { raw: "stop", unified: "stop" as const },
        usage,
        warnings: []
      })
    });

    const result = await wrapped.generateText({
      model: twoStepGenerateModel("outer"),
      prompt: "Outer",
      stopWhen: ai.isStepCount(2),
      telemetry: { functionId: "outer-agent" },
      tools: {
        outer: ai.tool({
          inputSchema: z.object({}),
          execute: async () => {
            const inner = await wrapped.generateText({
              model: innerModel,
              prompt: "Inner",
              telemetry: { functionId: "inner-agent" }
            });
            return inner.text;
          }
        })
      }
    });
    expect(result.text).toBe("42");
    await tracing.flush();

    const spans = exporter.spans();
    const root = expectOneTrace(spans);
    expect(root.name).toBe("invoke_agent outer-agent");

    const tools = byOperation(spans, "execute_tool");
    expect(tools).toHaveLength(1);
    const tool = tools[0];
    if (tool === undefined) throw new Error("no execute_tool span");
    expect(tool.parentSpanId).toBe(root.spanId);

    const operations = byOperation(spans, "invoke_agent");
    expect(operations).toHaveLength(2);
    const innerOperation = operations.find(
      (span) => span.name === "invoke_agent inner-agent"
    );
    expect(innerOperation?.parentSpanId).toBe(tool.spanId);
    expect(innerOperation?.traceId).toBe(root.traceId);

    const innerChat = byOperation(spans, "chat").find(
      (span) => span.parentSpanId === innerOperation?.spanId
    );
    expect(innerChat).toBeDefined();
    expect(innerChat?.traceId).toBe(root.traceId);
  });

  it("writes gen_ai.response.finish_reasons as an OTLP arrayValue of strings", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const wrapped = wrapAISDK(ai, { tracing });

    await wrapped.generateText({
      model: new MockLanguageModelV4({
        modelId: "otlp-model",
        provider: "mock-provider",
        doGenerate: async () => ({
          content: [{ type: "text" as const, text: "42" }],
          finishReason: { raw: "stop", unified: "stop" as const },
          usage,
          warnings: []
        })
      }),
      prompt: "Answer",
      telemetry: { functionId: "otlp-agent" }
    });
    await tracing.flush();

    const spans = exporter.spans();
    const root = expectOneTrace(spans);
    const chat = byOperation(spans, "chat")[0];
    expect(root.attributes["gen_ai.response.finish_reasons"]).toEqual(["stop"]);
    expect(chat?.attributes["gen_ai.response.finish_reasons"]).toEqual([
      "stop"
    ]);

    const rawSpans = exporter.requests.flatMap((request) =>
      request.resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans)
      )
    );
    const rawChat = rawSpans.find((span) => {
      const operation = span.attributes.find(
        (attribute) => attribute.key === "gen_ai.operation.name"
      )?.value;
      return operation !== undefined && "stringValue" in operation
        ? operation.stringValue === "chat"
        : false;
    });
    expect(
      rawChat?.attributes.find(
        (attribute) => attribute.key === "gen_ai.response.finish_reasons"
      )?.value
    ).toEqual({ arrayValue: { values: [{ stringValue: "stop" }] } });
  });
});

function toolCallChunks() {
  return [
    { type: "stream-start" as const, warnings: [] },
    {
      type: "tool-call" as const,
      input: JSON.stringify({ value: 21 }),
      toolCallId: "double-1",
      toolName: "double"
    },
    {
      type: "finish" as const,
      finishReason: { raw: "tool-calls", unified: "tool-calls" as const },
      logprobs: undefined,
      usage
    }
  ];
}

function textChunks() {
  return [
    { type: "stream-start" as const, warnings: [] },
    { type: "text-start" as const, id: "text-2" },
    { type: "text-delta" as const, id: "text-2", delta: "42" },
    { type: "text-end" as const, id: "text-2" },
    {
      type: "finish" as const,
      finishReason: { raw: "stop", unified: "stop" as const },
      logprobs: undefined,
      usage
    }
  ];
}
