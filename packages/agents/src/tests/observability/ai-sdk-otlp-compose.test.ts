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
import {
  openAISDKOperation,
  runInAISDKOperation
} from "../../observability/ai/wrapper/wrap";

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

type ObservedCall = {
  readonly model: unknown;
  readonly tools: unknown;
};

/**
 * The real AI SDK namespace, observed at its operation boundary. The wrapper's
 * integration path must hand the original model and tools through; the wrapper
 * path replaces both through `wrapLanguageModel` and `wrapTools`.
 */
function observingSDK(): {
  readonly sdk: typeof ai;
  readonly calls: ObservedCall[];
  readonly wrappedModelCalls: () => number;
} {
  const calls: ObservedCall[] = [];
  let wrappedModelCalls = 0;
  const generateText = ((
    params: Parameters<typeof ai.generateText>[0],
    ...rest: unknown[]
  ) => {
    calls.push({ model: params.model, tools: params.tools });
    // SAFETY: forwarding the caller's own overload arguments unchanged.
    return (
      ai.generateText as (
        params: Parameters<typeof ai.generateText>[0],
        ...rest: unknown[]
      ) => unknown
    )(params, ...rest);
  }) as typeof ai.generateText;
  const streamText = ((
    params: Parameters<typeof ai.streamText>[0],
    ...rest: unknown[]
  ) => {
    calls.push({ model: params.model, tools: params.tools });
    // SAFETY: forwarding the caller's own overload arguments unchanged.
    return (
      ai.streamText as (
        params: Parameters<typeof ai.streamText>[0],
        ...rest: unknown[]
      ) => unknown
    )(params, ...rest);
  }) as typeof ai.streamText;
  const wrapLanguageModel: typeof ai.wrapLanguageModel = (input) => {
    wrappedModelCalls += 1;
    return ai.wrapLanguageModel(input);
  };
  const sdk = {
    ...ai,
    generateText,
    streamText,
    wrapLanguageModel
  } as typeof ai;
  return { sdk, calls, wrappedModelCalls: () => wrappedModelCalls };
}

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

function textModel(text = "ok"): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    modelId: "text-model",
    provider: "mock-provider",
    doGenerate: async () => ({
      content: [{ type: "text" as const, text }],
      finishReason: { raw: "stop", unified: "stop" as const },
      usage,
      warnings: []
    })
  });
}

function recordingIntegration() {
  const events: string[] = [];
  return {
    events,
    integration: {
      onStart() {
        events.push("onStart");
      },
      onEnd() {
        events.push("onEnd");
      },
      executeLanguageModelCall<T>({
        execute
      }: {
        execute: () => PromiseLike<T>;
      }): PromiseLike<T> {
        events.push("executeLanguageModelCall");
        return execute();
      },
      executeTool<T>({
        execute
      }: {
        execute: () => PromiseLike<T>;
      }): PromiseLike<T> {
        events.push("executeTool");
        return execute();
      }
    }
  };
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

function expectTwoStepTree(
  spans: readonly ExportedSpan[],
  options: { readonly agentName: string; readonly modelId: string }
): ExportedSpan {
  const root = expectOneTrace(spans);
  expect(root.name).toBe(`invoke_agent ${options.agentName}`);
  expect(root.attributes).toMatchObject({
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": options.agentName,
    "gen_ai.request.model": options.modelId,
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
  return root;
}

describe("wrapAISDK with otlpTracing on AI SDK v7", () => {
  it("defaults identity per field without leaking per-call overrides", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({
      exporter,
      runtime: null,
      agentName: "support",
      agentId: "instance",
      conversationId: "thread"
    });
    const wrapped = wrapAISDK(ai, { tracing });
    await wrapped.generateText({
      model: textModel(),
      prompt: "first",
      runtimeContext: { conversationId: "other" },
      telemetry: {
        functionId: "analyst",
        includeRuntimeContext: { conversationId: true }
      }
    });
    await wrapped.generateText({ model: textModel(), prompt: "second" });
    await tracing.flush();
    const spans = exporter.spans();
    const roots = byOperation(spans, "invoke_agent");
    expect(roots).toHaveLength(2);
    for (const [name, session] of [
      ["analyst", "other"],
      ["support", "thread"]
    ]) {
      const root = roots.find((s) => s.name === "invoke_agent " + name);
      expect(root).toBeDefined();
      const tree = spans.filter((s) => s.traceId === root?.traceId);
      expect(tree).toHaveLength(2);
      for (const span of tree)
        expect(span.attributes).toMatchObject({
          "gen_ai.agent.name": name,
          "gen_ai.agent.id": "instance",
          "gen_ai.conversation.id": session
        });
    }
  });

  it("traces generateText through cloudflareTelemetry without wrapping the model or tools", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const { sdk, calls, wrappedModelCalls } = observingSDK();
    const wrapped = wrapAISDK(sdk, { tracing });
    const model = twoStepGenerateModel();
    const double = ai.tool({
      inputSchema: z.object({ value: z.number() }),
      execute: async ({ value }) => value * 2
    });

    const result = await wrapped.generateText({
      model,
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: { functionId: "otlp-agent" },
      tools: { double }
    });
    expect(result.text).toBe("42");
    await tracing.flush();

    expectTwoStepTree(exporter.spans(), {
      agentName: "otlp-agent",
      modelId: "otlp-model"
    });
    expect(wrappedModelCalls()).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe(model);
    expect(
      (calls[0]?.tools as Record<string, unknown> | undefined)?.double
    ).toBe(double);
  });

  it("traces streamText through cloudflareTelemetry without wrapping the model or tools", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const { sdk, calls, wrappedModelCalls } = observingSDK();
    const wrapped = wrapAISDK(sdk, { tracing });
    const model = twoStepStreamModel();
    const double = ai.tool({
      inputSchema: z.object({ value: z.number() }),
      execute: async ({ value }) => value * 2
    });

    const result = wrapped.streamText({
      model,
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: { functionId: "otlp-stream-agent" },
      tools: { double }
    });
    for await (const _part of result.fullStream) {
      // Consume the complete multi-step stream.
    }
    expect(await result.text).toBe("42");
    await tracing.flush();

    expectTwoStepTree(exporter.spans(), {
      agentName: "otlp-stream-agent",
      modelId: "otlp-stream-model"
    });
    expect(wrappedModelCalls()).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe(model);
    expect(
      (calls[0]?.tools as Record<string, unknown> | undefined)?.double
    ).toBe(double);
  });

  it("keeps the caller's integration and does not mutate the caller's params", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const { sdk } = observingSDK();
    const wrapped = wrapAISDK(sdk, { tracing });
    const caller = recordingIntegration();
    const integrations = [caller.integration];
    const telemetry = { functionId: "composed-agent", integrations };
    const params = { model: textModel(), prompt: "hi", telemetry };

    await wrapped.generateText(params);
    await tracing.flush();

    expect(caller.events).toContain("onStart");
    expect(caller.events).toContain("onEnd");
    expect(caller.events).toContain("executeLanguageModelCall");
    expect(byOperation(exporter.spans(), "invoke_agent")).toHaveLength(1);
    expect(byOperation(exporter.spans(), "chat")).toHaveLength(1);

    expect(params.telemetry).toBe(telemetry);
    expect(telemetry.integrations).toBe(integrations);
    expect(telemetry.integrations).toEqual([caller.integration]);
    expect(Object.keys(telemetry)).toEqual(["functionId", "integrations"]);
  });

  it("keeps globally registered integrations receiving events", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const holder = globalThis as typeof globalThis & {
      AI_SDK_TELEMETRY_INTEGRATIONS?: unknown;
    };
    const previous = holder.AI_SDK_TELEMETRY_INTEGRATIONS;
    const global = recordingIntegration();
    holder.AI_SDK_TELEMETRY_INTEGRATIONS = [global.integration];
    try {
      const { sdk } = observingSDK();
      const wrapped = wrapAISDK(sdk, { tracing });
      const telemetry = { functionId: "global-agent" };
      const params = { model: textModel(), prompt: "hi", telemetry };

      await wrapped.generateText(params);
      await tracing.flush();

      expect(global.events).toContain("onStart");
      expect(global.events).toContain("onEnd");
      expect(global.events).toContain("executeLanguageModelCall");
      expect(byOperation(exporter.spans(), "invoke_agent")).toHaveLength(1);
      expect(Object.keys(telemetry)).toEqual(["functionId"]);
    } finally {
      if (previous === undefined) delete holder.AI_SDK_TELEMETRY_INTEGRATIONS;
      else holder.AI_SDK_TELEMETRY_INTEGRATIONS = previous;
    }
  });

  it("keeps tracing when the caller disabled telemetry, without calling their integrations", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const { sdk } = observingSDK();
    const wrapped = wrapAISDK(sdk, { tracing });
    const caller = recordingIntegration();
    const integrations = [caller.integration];
    const telemetry = {
      functionId: "off-agent",
      integrations,
      isEnabled: false
    };

    await wrapped.generateText({
      model: textModel(),
      prompt: "hi",
      telemetry
    });
    await tracing.flush();

    expect(caller.events).toEqual([]);
    const operations = byOperation(exporter.spans(), "invoke_agent");
    expect(operations).toHaveLength(1);
    expect(operations[0]?.attributes["gen_ai.agent.name"]).toBe("off-agent");
    expect(telemetry.isEnabled).toBe(false);
    expect(telemetry.integrations).toBe(integrations);
  });

  it("joins a host operation: one invoke_agent, children under it, and usage summed over calls", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const { sdk, wrappedModelCalls } = observingSDK();
    const wrapped = wrapAISDK(sdk, { tracing });
    const turn = openAISDKOperation(
      sdk,
      { tracer: tracing.tracer, tracing },
      {
        telemetry: { functionId: "host-agent" },
        runtimeContext: { agentId: "instance", conversationId: "session" }
      }
    );

    await runInAISDKOperation(turn, async () => {
      for (const prompt of ["first", "second"]) {
        const result = wrapped.streamText({
          model: twoStepStreamModel(),
          prompt,
          stopWhen: ai.isStepCount(2),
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
      }
    });
    turn.finish();
    await tracing.flush();

    const spans = exporter.spans();
    const operations = byOperation(spans, "invoke_agent");
    expect(operations).toHaveLength(1);
    const host = operations[0];
    if (host === undefined) throw new Error("no host span");
    expect(host.name).toBe("invoke_agent host-agent");
    expect(host.parentSpanId).toBeUndefined();
    expect(host.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "host-agent",
      "gen_ai.request.model": "otlp-stream-model",
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.usage.output_tokens": 8,
      "cloudflare.agents.usage.total_tokens": 20,
      "cloudflare.agents.tool.count": 2
    });

    const chats = byOperation(spans, "chat");
    expect(chats).toHaveLength(4);
    for (const span of spans)
      expect(span.attributes).toMatchObject({
        "gen_ai.agent.name": "host-agent",
        "gen_ai.agent.id": "instance",
        "gen_ai.conversation.id": "session"
      });
    for (const chat of chats) {
      expect(chat.parentSpanId).toBe(host.spanId);
      expect(chat.traceId).toBe(host.traceId);
    }
    const tools = byOperation(spans, "execute_tool");
    expect(tools).toHaveLength(2);
    for (const tool of tools) {
      expect(tool.parentSpanId).toBe(host.spanId);
      expect(tool.traceId).toBe(host.traceId);
    }
    expect(new Set(spans.map((span) => span.traceId))).toEqual(
      new Set([host.traceId])
    );
    expect(wrappedModelCalls()).toBe(0);
  });

  it("keeps generateObject on the wrapper path, so its model call is a chat span", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({
      exporter,
      runtime: null,
      agentName: "objects",
      conversationId: "thread"
    });
    const wrapped = wrapAISDK(ai, { tracing });
    const model = new MockLanguageModelV4({
      modelId: "object-model",
      provider: "mock-provider",
      doGenerate: async () => ({
        content: [{ type: "text" as const, text: '{"answer":42}' }],
        finishReason: { raw: "stop", unified: "stop" as const },
        usage,
        warnings: []
      })
    });

    const result = await wrapped.generateObject({
      model,
      prompt: "Answer",
      schema: z.object({ answer: z.number() })
    });
    expect(result.object).toEqual({ answer: 42 });
    await tracing.flush();

    const spans = exporter.spans();
    const operations = byOperation(spans, "invoke_agent");
    expect(operations).toHaveLength(1);
    const chats = byOperation(spans, "chat");
    expect(chats).toHaveLength(1);
    expect(operations[0]?.name).toBe("invoke_agent objects");
    expect(chats[0]?.attributes["gen_ai.conversation.id"]).toBe("thread");
    expect(chats[0]?.parentSpanId).toBe(operations[0]?.spanId);
    expect(chats[0]?.traceId).toBe(operations[0]?.traceId);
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
