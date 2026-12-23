import * as ai from "ai";
import { wrapAISDK } from "../../observability/ai";
import { getCurrentAgent } from "../../lifecycle/current-agent";
import {
  __DO_NOT_USE_WILL_BREAK__agentContext as agentContext,
  type AgentContextStore
} from "../../internal_context";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  cloudflareTelemetry,
  markHostOperationSpan
} from "../../observability/ai/telemetry";
import {
  SpanKind,
  memoryExporter,
  type ExportedSpan,
  type OTLPSink,
  type TracingWarning
} from "../../observability/otlp/otlp";
import { otlpSpans, otlpTracing } from "../../observability/otlp/tracing";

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

function setup(
  options: {
    content?: boolean;
    storeMessages?: boolean;
    storeTools?: boolean;
  } = {}
) {
  const exporter = memoryExporter();
  const warnings: TracingWarning[] = [];
  const tracing = otlpTracing({
    exporter,
    runtime: null,
    onError: (warning) => void warnings.push(warning)
  });
  const integration = cloudflareTelemetry({ tracing, ...options });
  return { exporter, tracing, integration, warnings };
}

function spanFor(spans: readonly ExportedSpan[], operation: string) {
  return spans.find(
    (span) => span.attributes["gen_ai.operation.name"] === operation
  );
}

function spansFor(spans: readonly ExportedSpan[], operation: string) {
  return spans.filter(
    (span) => span.attributes["gen_ai.operation.name"] === operation
  );
}

function twoStepToolModel(toolCallId = "double-1"): MockLanguageModelV4 {
  let calls = 0;
  return new MockLanguageModelV4({
    modelId: "mock-model",
    provider: "mock-provider",
    doGenerate: async () => {
      calls += 1;
      return calls === 1
        ? {
            content: [
              {
                type: "tool-call" as const,
                input: JSON.stringify({ value: 21 }),
                toolCallId,
                toolName: "double"
              }
            ],
            finishReason: {
              raw: "tool-calls",
              unified: "tool-calls" as const
            },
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

function twoStepToolStreamModel(): MockLanguageModelV4 {
  let calls = 0;
  return new MockLanguageModelV4({
    modelId: "mock-model",
    provider: "mock-provider",
    doStream: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          stream: ai.simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              {
                type: "tool-call" as const,
                input: JSON.stringify({ value: 21 }),
                toolCallId: "double-1",
                toolName: "double"
              },
              {
                type: "finish" as const,
                finishReason: {
                  raw: "tool-calls",
                  unified: "tool-calls" as const
                },
                logprobs: undefined,
                usage
              }
            ]
          })
        };
      }
      return {
        stream: ai.simulateReadableStream({
          chunks: [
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
          ]
        })
      };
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

describe("cloudflareTelemetry with the real AI SDK v7", () => {
  it.each([
    [true, false],
    [false, true],
    [false, false]
  ])(
    "honors unfiltered v7 events (inputs %s, outputs %s)",
    async (recordInputs, recordOutputs) => {
      const { integration, tracing, exporter } = setup();
      const flags = { callId: "raw", recordInputs, recordOutputs };
      integration.onStart?.({ ...flags, operationId: "ai.generateText" });
      await integration.executeLanguageModelCall?.({
        ...flags,
        instructions: "private-instructions",
        messages: [{ role: "user", content: "private-input" }],
        execute: async () => ({})
      });
      integration.onLanguageModelCallEnd?.({
        ...flags,
        content: [{ type: "text", text: "private-output" }]
      });
      const toolCall = {
        toolName: "double",
        toolCallId: "one",
        input: "private-args"
      };
      await integration.executeTool?.({
        ...flags,
        toolCall,
        toolCallId: "one",
        execute: async () => 42
      });
      integration.onToolExecutionEnd?.({
        ...flags,
        toolCall,
        toolOutput: { type: "tool-result", output: "private-result" }
      });
      integration.onEnd?.({ callId: "raw" });
      await tracing.flush();
      const raw = JSON.stringify(exporter.spans());
      expect(exporter.spans()).toHaveLength(3);
      for (const value of [
        "private-input",
        "private-instructions",
        "private-args"
      ])
        expect(raw.includes(value)).toBe(recordInputs);
      for (const value of ["private-output", "private-result"])
        expect(raw.includes(value)).toBe(recordOutputs);
    }
  );

  it.each(["cancel", "error", "redacted"])(
    "settles a stream on %s",
    async (mode) => {
      const { exporter, tracing } = setup();
      const model = new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: "stream-start", warnings: [] });
              c.enqueue({ type: "text-start", id: "a" });
              c.enqueue({ type: "text-delta", id: "a", delta: "partial" });
              if (mode !== "cancel") {
                c.enqueue({
                  type: "error",
                  error: new Error("provider failure")
                });
                c.enqueue({
                  type: "finish",
                  finishReason: { raw: "error", unified: "error" },
                  usage
                });
                c.close();
              }
            }
          })
        })
      });
      const wrapped = wrapAISDK(ai, { tracing, errors: mode !== "redacted" });
      const result = wrapped.streamText({
        model,
        prompt: "test",
        onError: () => {}
      });
      const reader = result.fullStream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (mode === "cancel" && value.type === "text-delta") {
          // Replayable results keep another branch alive.
          void reader.cancel();
          break;
        }
      }
      await tracing.flush();
      expect(exporter.spans()).toHaveLength(2);
      for (const span of exporter.spans()) {
        if (mode === "cancel")
          expect(span.attributes["cloudflare.agents.canceled"]).toBe(true);
        else {
          expect(span.status.code).toBe(2);
          expect(span.status.message).toBe(
            mode === "error" ? "provider failure" : undefined
          );
          expect(span.attributes["gen_ai.response.finish_reasons"]).toEqual([
            "error"
          ]);
        }
      }
    }
  );

  it("fails only the retried stream attempt, not its replacement or the turn", async () => {
    const { exporter, tracing } = setup();
    let attempts = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        attempts++;
        if (attempts === 1)
          return {
            response: { headers: { "retry-after-ms": "1" } },
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({
                  type: "error",
                  error: new Error("retry me")
                });
              }
            })
          };
        return {
          stream: ai.simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "a" },
              { type: "text-delta", id: "a", delta: "ok" },
              { type: "text-end", id: "a" },
              {
                type: "finish",
                finishReason: { raw: "stop", unified: "stop" },
                usage
              }
            ]
          })
        };
      }
    });
    const result = wrapAISDK(ai, { tracing }).streamText({
      model,
      prompt: "test",
      streamRetries: 1,
      onError: () => {}
    });
    expect(await result.text).toBe("ok");
    await tracing.flush();
    const spans = exporter.spans();
    expect(spans).toHaveLength(3);
    const chats = spansFor(spans, "chat");
    expect(chats.map((s) => s.status.code)).toEqual([2, 0]);
    expect(chats[0]?.status.message).toBe("retry me");
    const turn = spanFor(spans, "invoke_agent");
    expect(turn?.status.code).toBe(0);
    for (const chat of chats) expect(chat.parentSpanId).toBe(turn?.spanId);
    for (const span of spans)
      expect(span.attributes["cloudflare.agents.canceled"]).toBeUndefined();
  });

  it.each(["generate", "stream", "throw"])(
    "keeps only the Gateway ID on %s",
    async (mode) => {
      const { exporter, tracing, integration } = setup();
      const headers = {
        "cf-aig-log-id": "gateway-log-id",
        other: "private-header"
      };
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          if (mode === "throw")
            throw Object.assign(new Error("failed"), {
              responseHeaders: headers
            });
          return {
            content: [{ type: "text", text: "ok" }],
            response: { headers },
            finishReason: { raw: "stop", unified: "stop" },
            usage,
            warnings: []
          };
        },
        doStream: async () => ({
          stream: ai.simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              {
                type: "finish",
                usage,
                finishReason: { raw: "stop", unified: "stop" },
                providerMetadata: { gateway: { logId: "gateway-log-id" } }
              }
            ]
          })
        })
      });
      const options = {
        model,
        prompt: "test",
        telemetry: { integrations: [integration] },
        maxRetries: 0
      };
      if (mode === "stream") await ai.streamText(options).consumeStream();
      else if (mode === "throw")
        await expect(ai.generateText(options)).rejects.toThrow("failed");
      else await ai.generateText(options);
      await tracing.flush();
      expect(
        spanFor(exporter.spans(), "chat")?.attributes[
          "cloudflare.ai_gateway.log.id"
        ]
      ).toBe("gateway-log-id");
      expect(JSON.stringify(exporter.spans())).not.toContain("private-header");
    }
  );

  it("parents manual approval decisions under the tool without executing denied tools", async () => {
    const { tracing, exporter } = setup();
    const wrapped = wrapAISDK(ai, { tracing });
    let executions = 0;
    const tools = {
      double: ai.tool({
        inputSchema: z.object({ value: z.number() }),
        needsApproval: true,
        execute: async ({ value }) => {
          executions++;
          return value * 2;
        }
      })
    };
    const requested = await wrapped.generateText({
      model: twoStepToolModel(),
      prompt: "double",
      tools
    });
    const request = requested.content.find(
      (p) => p.type === "tool-approval-request"
    );
    if (!request) throw new Error("expected approval request");
    for (const approved of [true, false]) {
      await wrapped.generateText({
        model: textModel(),
        tools,
        messages: [
          { role: "user", content: "double" },
          ...requested.response.messages,
          {
            role: "tool",
            content: [
              {
                type: "tool-approval-response",
                approvalId: request.approvalId,
                approved
              }
            ]
          }
        ]
      });
    }
    await tracing.flush();
    expect(executions).toBe(1);
    const spans = exporter.spans();
    const approvals = spans.filter((s) => s.name === "tool_approval double");
    expect(
      approvals.map(
        (s) => s.attributes["cloudflare.agents.tool.approval.state"]
      )
    ).toEqual(["requested", "approved", "denied"]);
    for (const approval of approvals) {
      const parent = spans.find((s) => s.spanId === approval.parentSpanId);
      expect(parent?.attributes["gen_ai.operation.name"]).toBe("execute_tool");
      expect(
        spans.find((s) => s.spanId === parent?.parentSpanId)?.attributes[
          "gen_ai.operation.name"
        ]
      ).toBe("invoke_agent");
    }
  });

  it("keeps the operation open when another replay reader is still consuming", async () => {
    const { tracing, exporter } = setup();
    const wrapped = wrapAISDK(ai, { tracing });
    const result = wrapped.streamText({
      model: twoStepToolStreamModel(),
      prompt: "double"
    });
    const first = result.fullStream.getReader();
    const second = result.textStream;
    await first.read();
    void first.cancel();
    for await (const _part of second) {
      // Consume the other projection through the terminal event.
    }
    await tracing.flush();
    expect(exporter.spans()).toHaveLength(2);
    for (const span of exporter.spans())
      expect(span.attributes["cloudflare.agents.canceled"]).toBeUndefined();
  });

  it("ignores late callbacks after cancellation without skipping application work", async () => {
    const { tracing, exporter, integration } = setup();
    const callId = "cancelled";
    integration.onStart?.({ callId, operationId: "ai.streamText" });
    let resolve!: (value: string) => void;
    const pending = new Promise<string>((done) => {
      resolve = done;
    });
    const attempt = integration.executeLanguageModelCall?.({
      callId,
      execute: () => pending
    });
    integration.onAbort?.({ callId });
    resolve("done");
    expect(await attempt).toBe("done");
    expect(
      await integration.executeTool?.({
        callId,
        toolCallId: "late",
        execute: async () => 42
      })
    ).toBe(42);
    integration.onLanguageModelCallEnd?.({ callId });
    integration.onEnd?.({ callId });
    await tracing.flush();
    expect(exporter.spans()).toHaveLength(2);
    for (const span of exporter.spans())
      expect(span.attributes["cloudflare.agents.canceled"]).toBe(true);
  });

  it.each(["user-approval", "approved", "denied"] as const)(
    "records a %s tool policy exactly once",
    async (policy) => {
      const { exporter, tracing, integration } = setup();
      const options = {
        prompt: "double",
        toolApproval: { double: policy },
        tools: {
          double: ai.tool({
            inputSchema: z.object({ value: z.number() }),
            execute: async ({ value }) => value * 2
          })
        },
        telemetry: { integrations: [integration] }
      };
      await ai.generateText({ ...options, model: twoStepToolModel() });
      await ai
        .streamText({ ...options, model: twoStepToolStreamModel() })
        .consumeStream();
      await tracing.flush();
      const approvals = exporter
        .spans()
        .filter((s) => s.name === "tool_approval double");
      expect(
        approvals.map(
          (s) => s.attributes["cloudflare.agents.tool.approval.state"]
        )
      ).toEqual(
        Array(2).fill(policy === "user-approval" ? "requested" : policy)
      );
    }
  );

  it("records generateText with a tool over two steps as one trace", async () => {
    const { exporter, tracing, integration } = setup();
    const model = twoStepToolModel();
    const result = await ai.generateText({
      model,
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: {
        functionId: "tool-agent",
        integrations: [integration]
      },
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
    const operation = spanFor(spans, "invoke_agent");
    expect(operation?.name).toBe("invoke_agent tool-agent");
    expect(operation?.parentSpanId).toBeUndefined();
    expect(operation?.attributes).toMatchObject({
      "cloudflare.agents.integration.name": "ai-sdk",
      "cloudflare.agents.operation.name": "generateText",
      "cloudflare.agents.response.finish_reason": "stop",
      "cloudflare.agents.tool.count": 1,
      "cloudflare.agents.usage.total_tokens": 10,
      "gen_ai.provider.name": "mock-provider",
      "gen_ai.request.model": "mock-model",
      "gen_ai.usage.input_tokens": 6,
      "gen_ai.usage.output_tokens": 4
    });
    expect(operation?.kind).toBe(SpanKind.INTERNAL);

    const chats = spansFor(spans, "chat");
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect(chat.parentSpanId).toBe(operation?.spanId);
      expect(chat.traceId).toBe(operation?.traceId);
      expect(chat.kind).toBe(SpanKind.CLIENT);
      expect(chat.attributes).toMatchObject({
        "cloudflare.agents.operation.name": "doGenerate",
        "cloudflare.agents.usage.total_tokens": 5,
        "gen_ai.usage.input_tokens": 3,
        "gen_ai.usage.output_tokens": 2
      });
    }

    const tool = spanFor(spans, "execute_tool");
    expect(tool?.parentSpanId).toBe(operation?.spanId);
    expect(tool?.traceId).toBe(operation?.traceId);
    expect(tool?.name).toBe("execute_tool double");
    expect(tool?.attributes).toMatchObject({
      "gen_ai.tool.call.id": "double-1",
      "gen_ai.tool.name": "double",
      "gen_ai.tool.type": "function"
    });
    expect(new Set(spans.map((span) => span.traceId))).toEqual(
      new Set([operation?.traceId])
    );
  });

  it("records streamText with a tool over two steps", async () => {
    const { exporter, tracing, integration } = setup();
    const result = ai.streamText({
      model: twoStepToolStreamModel(),
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: {
        functionId: "tool-agent",
        integrations: [integration]
      },
      tools: {
        double: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => value * 2
        })
      }
    });
    for await (const _part of result.fullStream) {
      // Consume the full multi-step stream.
    }
    await tracing.flush();

    const spans = exporter.spans();
    const operation = spanFor(spans, "invoke_agent");
    expect(operation?.name).toBe("invoke_agent tool-agent");
    expect(operation?.attributes).toMatchObject({
      "cloudflare.agents.operation.name": "streamText",
      "cloudflare.agents.response.finish_reason": "stop",
      "cloudflare.agents.tool.count": 1,
      "cloudflare.agents.usage.total_tokens": 10,
      "gen_ai.request.stream": true,
      "gen_ai.usage.input_tokens": 6,
      "gen_ai.usage.output_tokens": 4
    });

    const chats = spansFor(spans, "chat");
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect(chat.parentSpanId).toBe(operation?.spanId);
      expect(chat.traceId).toBe(operation?.traceId);
      expect(chat.kind).toBe(SpanKind.CLIENT);
      expect(chat.attributes).toMatchObject({
        "cloudflare.agents.operation.name": "doStream",
        "cloudflare.agents.usage.total_tokens": 5
      });
      expect(
        typeof chat.attributes["gen_ai.response.time_to_first_chunk"]
      ).toBe("number");
    }

    const tool = spanFor(spans, "execute_tool");
    expect(tool?.parentSpanId).toBe(operation?.spanId);
    expect(tool?.traceId).toBe(operation?.traceId);
    expect(tool?.attributes).toMatchObject({
      "gen_ai.tool.call.id": "double-1",
      "gen_ai.tool.name": "double"
    });
  });

  it("cancels the operation span when a stream is aborted mid-way", async () => {
    const { exporter, tracing, integration } = setup();
    const controller = new AbortController();
    const model = new MockLanguageModelV4({
      modelId: "mock-model",
      provider: "mock-provider",
      doStream: async () => ({
        stream: new ReadableStream({
          start(streamController) {
            streamController.enqueue({
              type: "stream-start",
              warnings: []
            });
            streamController.enqueue({ type: "text-start", id: "text-1" });
            streamController.enqueue({
              type: "text-delta",
              id: "text-1",
              delta: "partial"
            });
          }
        })
      })
    });
    const result = ai.streamText({
      model,
      prompt: "Stream",
      abortSignal: controller.signal,
      telemetry: {
        functionId: "abort-agent",
        integrations: [integration]
      }
    });
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") controller.abort();
    }
    await tracing.flush();

    const spans = exporter.spans();
    const operation = spanFor(spans, "invoke_agent");
    expect(operation?.attributes).toMatchObject({
      "cloudflare.agents.canceled": true
    });
    expect(operation?.attributes).not.toHaveProperty("error.type");
    expect(operation?.status.code).toBe(0);

    // The in-flight chat span was closed by the abort cleanup rather than
    // leaking.
    const chat = spanFor(spans, "chat");
    expect(chat?.attributes).toMatchObject({
      "cloudflare.agents.canceled": true
    });
    expect(chat?.parentSpanId).toBe(operation?.spanId);
  });

  it("runs provider work inside the chat span", async () => {
    const { exporter, tracing, integration } = setup();
    const providerSpanIds: Array<string | undefined> = [];
    const model = new MockLanguageModelV4({
      modelId: "mock-model",
      provider: "mock-provider",
      doGenerate: async () => {
        providerSpanIds.push(otlpSpans(tracing).current()?.spanId);
        return {
          content: [{ type: "text" as const, text: "ok" }],
          finishReason: { raw: "stop", unified: "stop" as const },
          usage,
          warnings: []
        };
      }
    });
    await ai.generateText({
      model,
      prompt: "hi",
      telemetry: { integrations: [integration] }
    });
    await tracing.flush();

    expect(providerSpanIds).toHaveLength(1);
    const chat = spanFor(exporter.spans(), "chat");
    expect(providerSpanIds[0]).toBe(chat?.spanId);
    expect(chat?.name).toBe("chat mock-model");
  });

  it("nests a generateText called from a tool under that execute_tool span", async () => {
    const { exporter, tracing, integration } = setup();
    const innerModel = textModel("inner");
    const result = await ai.generateText({
      model: twoStepToolModel(),
      prompt: "Call the nested agent",
      stopWhen: ai.isStepCount(2),
      telemetry: { integrations: [integration] },
      tools: {
        double: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => {
            const nested = await ai.generateText({
              model: innerModel,
              prompt: `inner ${value}`,
              telemetry: { integrations: [integration] }
            });
            return nested.text;
          }
        })
      }
    });
    expect(result.text).toBe("42");
    await tracing.flush();

    const spans = exporter.spans();
    const operations = spansFor(spans, "invoke_agent");
    expect(operations).toHaveLength(2);
    const outer = operations.find((span) => span.parentSpanId === undefined);
    const inner = operations.find((span) => span.parentSpanId !== undefined);
    const tool = spanFor(spans, "execute_tool");
    expect(outer).toBeDefined();
    expect(inner?.parentSpanId).toBe(tool?.spanId);
    expect(inner?.traceId).toBe(outer?.traceId);
    expect(tool?.parentSpanId).toBe(outer?.spanId);

    const chats = spansFor(spans, "chat");
    expect(chats).toHaveLength(3);
    expect(
      chats.filter((chat) => chat.parentSpanId === outer?.spanId)
    ).toHaveLength(2);
    expect(
      chats.filter((chat) => chat.parentSpanId === inner?.spanId)
    ).toHaveLength(1);
  });

  it("keeps two concurrent generateText calls apart", async () => {
    const { exporter, tracing, integration } = setup();
    let entered = 0;
    let releaseBoth!: () => void;
    const waitForBoth = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const arrive = () => {
      entered += 1;
      if (entered === 2) releaseBoth();
    };
    const makeModel = (modelId: string) =>
      new MockLanguageModelV4({
        modelId,
        provider: "mock-provider",
        doGenerate: async () => {
          arrive();
          await waitForBoth;
          return {
            content: [{ type: "text" as const, text: modelId }],
            finishReason: { raw: "stop", unified: "stop" as const },
            usage,
            warnings: []
          };
        }
      });

    const [first, second] = await Promise.all([
      ai.generateText({
        model: makeModel("model-a"),
        prompt: "a",
        telemetry: { integrations: [integration] }
      }),
      ai.generateText({
        model: makeModel("model-b"),
        prompt: "b",
        telemetry: { integrations: [integration] }
      })
    ]);
    expect(first.text).toBe("model-a");
    expect(second.text).toBe("model-b");
    await tracing.flush();

    const spans = exporter.spans();
    const operations = spansFor(spans, "invoke_agent");
    expect(operations).toHaveLength(2);
    expect(operations[0]?.traceId).not.toBe(operations[1]?.traceId);
    for (const operation of operations) {
      const chats = spansFor(spans, "chat").filter(
        (chat) => chat.traceId === operation.traceId
      );
      expect(chats).toHaveLength(1);
      expect(chats[0]?.parentSpanId).toBe(operation.spanId);
      expect(operation.attributes["gen_ai.request.model"]).toBe(
        chats[0]?.attributes["gen_ai.request.model"]
      );
    }
  });

  it("fails execute_tool with error.type when a tool throws and leaves the SDK unchanged", async () => {
    const { exporter, tracing, integration } = setup();
    let toolCalls = 0;
    let modelCalls = 0;
    const model = new MockLanguageModelV4({
      modelId: "mock-model",
      provider: "mock-provider",
      doGenerate: async () => {
        modelCalls += 1;
        return modelCalls === 1
          ? {
              content: [
                {
                  type: "tool-call" as const,
                  input: JSON.stringify({ value: 1 }),
                  toolCallId: "fail-1",
                  toolName: "explode"
                }
              ],
              finishReason: {
                raw: "tool-calls",
                unified: "tool-calls" as const
              },
              usage,
              warnings: []
            }
          : {
              content: [{ type: "text" as const, text: "recovered" }],
              finishReason: { raw: "stop", unified: "stop" as const },
              usage,
              warnings: []
            };
      }
    });
    const result = await ai.generateText({
      model,
      prompt: "Explode",
      stopWhen: ai.isStepCount(2),
      telemetry: { integrations: [integration] },
      tools: {
        explode: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({
            value: _value
          }: {
            value: number;
          }): Promise<number> => {
            toolCalls += 1;
            throw new RangeError("secret detail");
          }
        })
      }
    });
    expect(result.text).toBe("recovered");
    expect(toolCalls).toBe(1);
    expect(modelCalls).toBe(2);
    await tracing.flush();

    const tool = spanFor(exporter.spans(), "execute_tool");
    expect(tool?.attributes).toMatchObject({ "error.type": "RangeError" });
    expect(tool?.status.code).toBe(2);
    expect(tool?.status.message).toBe("secret detail");
    expect(tool?.attributes).not.toHaveProperty("cloudflare.agents.canceled");
  });

  it("runs the work once when the exporter throws on ingest", async () => {
    const sink: OTLPSink = {
      ingest(): Promise<Response> {
        throw new TypeError("sink broke");
      }
    };
    const warnings: TracingWarning[] = [];
    const tracing = otlpTracing({
      exporter: sink,
      runtime: null,
      onError: (warning) => void warnings.push(warning)
    });
    const integration = cloudflareTelemetry({ tracing });
    let modelCalls = 0;
    let toolCalls = 0;
    const model = new MockLanguageModelV4({
      modelId: "mock-model",
      provider: "mock-provider",
      doGenerate: async () => {
        modelCalls += 1;
        return modelCalls === 1
          ? {
              content: [
                {
                  type: "tool-call" as const,
                  input: JSON.stringify({ value: 2 }),
                  toolCallId: "double-1",
                  toolName: "double"
                }
              ],
              finishReason: {
                raw: "tool-calls",
                unified: "tool-calls" as const
              },
              usage,
              warnings: []
            }
          : {
              content: [{ type: "text" as const, text: "4" }],
              finishReason: { raw: "stop", unified: "stop" as const },
              usage,
              warnings: []
            };
      }
    });
    const result = await ai.generateText({
      model,
      prompt: "Double 2",
      stopWhen: ai.isStepCount(2),
      telemetry: { integrations: [integration] },
      tools: {
        double: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => {
            toolCalls += 1;
            return value * 2;
          }
        })
      }
    });
    expect(result.text).toBe("4");
    expect(modelCalls).toBe(2);
    expect(toolCalls).toBe(1);
    await tracing.flush();
    expect(warnings.some((warning) => warning.name === "export_failed")).toBe(
      true
    );
  });

  it("runs the work once when span creation throws internally", async () => {
    const { tracing, integration } = setup();
    const spans = otlpSpans(tracing);
    const originalStart = spans.start;
    spans.start = () => {
      throw new Error("internal tracing failure");
    };
    let modelCalls = 0;
    let toolCalls = 0;
    const model = new MockLanguageModelV4({
      modelId: "mock-model",
      provider: "mock-provider",
      doGenerate: async () => {
        modelCalls += 1;
        return modelCalls === 1
          ? {
              content: [
                {
                  type: "tool-call" as const,
                  input: JSON.stringify({ value: 3 }),
                  toolCallId: "double-1",
                  toolName: "double"
                }
              ],
              finishReason: {
                raw: "tool-calls",
                unified: "tool-calls" as const
              },
              usage,
              warnings: []
            }
          : {
              content: [{ type: "text" as const, text: "6" }],
              finishReason: { raw: "stop", unified: "stop" as const },
              usage,
              warnings: []
            };
      }
    });
    try {
      const result = await ai.generateText({
        model,
        prompt: "Double 3",
        stopWhen: ai.isStepCount(2),
        telemetry: { integrations: [integration] },
        tools: {
          double: ai.tool({
            inputSchema: z.object({ value: z.number() }),
            execute: async ({ value }) => {
              toolCalls += 1;
              return value * 2;
            }
          })
        }
      });
      expect(result.text).toBe("6");
    } finally {
      spans.start = originalStart;
    }
    expect(modelCalls).toBe(2);
    expect(toolCalls).toBe(1);
  });

  it("does not store messages when content is disabled", async () => {
    const { exporter, tracing, integration } = setup({ content: false });
    await ai.generateText({
      model: textModel("hi there"),
      prompt: "hello",
      telemetry: { integrations: [integration] }
    });
    await tracing.flush();

    const spans = exporter.spans();
    for (const span of spans) {
      expect(span.attributes).not.toHaveProperty("gen_ai.input.messages");
      expect(span.attributes).not.toHaveProperty("gen_ai.output.messages");
    }
  });

  it("stores messages and tool payloads by default", async () => {
    const { exporter, tracing, integration } = setup();
    await ai.generateText({
      model: twoStepToolModel(),
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: { integrations: [integration] },
      tools: {
        double: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => value * 2
        })
      }
    });
    await tracing.flush();

    const spans = exporter.spans();
    const chats = spansFor(spans, "chat");
    expect(
      JSON.parse(String(chats[0]?.attributes["gen_ai.input.messages"]))
    ).toBeTruthy();
    expect(
      JSON.parse(String(chats[0]?.attributes["gen_ai.output.messages"]))
    ).toBeTruthy();
    const tool = spanFor(spans, "execute_tool");
    expect(tool?.attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ value: 21 })
    );
    expect(tool?.attributes["gen_ai.tool.call.result"]).toBe("42");
  });

  it("composes with another integration in the same integrations array", async () => {
    const { exporter, tracing, integration } = setup();
    const seen: string[] = [];
    const other = {
      onStart() {
        seen.push("onStart");
      },
      executeTool<T>({
        execute
      }: {
        execute: () => PromiseLike<T>;
      }): PromiseLike<T> {
        seen.push("executeTool");
        return execute();
      },
      executeLanguageModelCall<T>({
        execute
      }: {
        execute: () => PromiseLike<T>;
      }): PromiseLike<T> {
        seen.push("executeLanguageModelCall");
        return execute();
      }
    };
    const result = await ai.generateText({
      model: twoStepToolModel(),
      prompt: "Double 21",
      stopWhen: ai.isStepCount(2),
      telemetry: {
        functionId: "composed-agent",
        integrations: [other, integration]
      },
      tools: {
        double: ai.tool({
          inputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => value * 2
        })
      }
    });
    expect(result.text).toBe("42");
    await tracing.flush();

    expect(seen).toContain("onStart");
    expect(seen.filter((entry) => entry === "executeTool")).toHaveLength(1);
    expect(
      seen.filter((entry) => entry === "executeLanguageModelCall")
    ).toHaveLength(2);
    const spans = exporter.spans();
    expect(spansFor(spans, "chat")).toHaveLength(2);
    const tool = spanFor(spans, "execute_tool");
    expect(tool?.attributes).toMatchObject({
      "gen_ai.tool.name": "double"
    });
  });

  it("keeps the requesting connection in a tool when the host opened its anchor before the request context", async () => {
    const exporter = memoryExporter();
    const native = {
      isTraced: true,
      setAttribute() {},
      recordException() {},
      end() {},
      addLink() {}
    };
    const tracing = otlpTracing({
      exporter,
      runtime: {
        getActiveSpan: () => native,
        startActiveSpan: (_name, run) => run(native)
      }
    });
    const integration = cloudflareTelemetry({ tracing });
    const connection = { id: "requesting-tab" } as NonNullable<
      AgentContextStore["connection"]
    >;
    const requester = { connection } as AgentContextStore;
    let toolConnection: unknown;
    await tracing.tracer.withSpan(
      "invoke_agent host",
      { "gen_ai.operation.name": "invoke_agent" },
      async () => {
        const host = otlpSpans(tracing).current();
        if (!host) throw new Error("Missing host span");
        markHostOperationSpan(host);
        await agentContext.run(requester, async () => {
          expect(getCurrentAgent().connection).toBe(connection);
          await ai.generateText({
            model: twoStepToolModel(),
            prompt: "Double 21",
            telemetry: { integrations: [integration] },
            tools: {
              double: ai.tool({
                inputSchema: z.object({ value: z.number() }),
                execute: async ({ value }) => {
                  toolConnection = getCurrentAgent().connection;
                  return value * 2;
                }
              })
            }
          });
        });
      }
    );
    await tracing.flush();
    expect(toolConnection).toBe(connection);
    expect(spanFor(exporter.spans(), "execute_tool")?.parentSpanId).toBe(
      spanFor(exporter.spans(), "invoke_agent")?.spanId
    );
  });

  it("joins a host operation span instead of opening a second invoke_agent", async () => {
    const { exporter, tracing, integration } = setup();
    await tracing.tracer.withSpan(
      "invoke_agent host",
      { "gen_ai.operation.name": "invoke_agent" },
      async () => {
        const host = otlpSpans(tracing).current();
        expect(host).toBeDefined();
        if (host === undefined) return;
        markHostOperationSpan(host);
        await ai.generateText({
          model: textModel("joined"),
          prompt: "hi",
          telemetry: {
            functionId: "tool-agent",
            integrations: [integration]
          }
        });
      }
    );
    await tracing.flush();

    const spans = exporter.spans();
    const operations = spansFor(spans, "invoke_agent");
    expect(operations).toHaveLength(1);
    const host = operations[0];
    expect(host?.name).toBe("invoke_agent host");
    expect(host?.attributes).toMatchObject({
      "gen_ai.request.model": "text-model",
      "cloudflare.agents.usage.total_tokens": 5
    });
    const chat = spanFor(spans, "chat");
    expect(chat?.parentSpanId).toBe(host?.spanId);
    expect(chat?.traceId).toBe(host?.traceId);
  });

  it("writes gen_ai.response.finish_reasons as lists on invoke_agent and chat spans", async () => {
    const { exporter, tracing, integration } = setup();
    await ai.generateText({
      model: textModel("ok"),
      prompt: "hi",
      telemetry: {
        functionId: "tool-agent",
        integrations: [integration]
      }
    });
    await tracing.flush();

    const spans = exporter.spans();
    expect(
      spanFor(spans, "invoke_agent")?.attributes[
        "gen_ai.response.finish_reasons"
      ]
    ).toEqual(["stop"]);
    expect(
      spanFor(spans, "chat")?.attributes["gen_ai.response.finish_reasons"]
    ).toEqual(["stop"]);
  });

  it("keeps a 200 KB prompt whole on chat spans with storeMessages", async () => {
    const { exporter, tracing, integration } = setup({
      storeMessages: true
    });
    const content = `large-${"x".repeat(200_000)}`;
    await ai.generateText({
      model: textModel("ok"),
      prompt: content,
      telemetry: {
        functionId: "tool-agent",
        integrations: [integration]
      }
    });
    await tracing.flush();

    const chat = spanFor(exporter.spans(), "chat");
    const messages = JSON.parse(
      String(chat?.attributes["gen_ai.input.messages"])
    ) as Array<{ parts: Array<{ content?: string }> }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts[0]?.content).toBe(content);
  });
});
