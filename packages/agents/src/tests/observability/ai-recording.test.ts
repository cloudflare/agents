import * as ai from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  memoryExporter,
  otlpTracing,
  type ExportedSpan
} from "../../observability";
import { cloudflareTelemetry, wrapAISDK } from "../../observability/ai";
import { createAISDKWrapper } from "../../observability/ai/wrapper/wrap";
import { wrapTools } from "../../observability/ai/wrapper/tools";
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

const ARG_SECRET = "TOOL_ARG_SECRET_VALUE";
const RESULT_SECRET = "TOOL_RESULT_SECRET_VALUE";

function secretToolModel(): MockLanguageModelV4 {
  let call = 0;
  return new MockLanguageModelV4({
    modelId: "recording-model",
    provider: "mock-provider",
    doGenerate: async () => {
      call += 1;
      return call === 1
        ? {
            content: [
              {
                type: "tool-call" as const,
                input: JSON.stringify({ value: 21, secret: ARG_SECRET }),
                toolCallId: "secret-1",
                toolName: "secretTool"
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
            content: [{ type: "text" as const, text: "done" }],
            finishReason: { raw: "stop", unified: "stop" as const },
            usage,
            warnings: []
          };
    }
  });
}

function secretTool() {
  return ai.tool({
    description: "Tool description that must not be recorded when tools is off",
    inputSchema: z.object({ value: z.number(), secret: z.string() }),
    execute: async () => ({ secret: RESULT_SECRET })
  });
}

function spansWithOperation(
  spans: readonly ExportedSpan[],
  operation: string
): ExportedSpan[] {
  return spans.filter(
    (span) => span.attributes["gen_ai.operation.name"] === operation
  );
}

function spanWithOperation(
  spans: readonly ExportedSpan[],
  operation: string
): ExportedSpan | undefined {
  return spansWithOperation(spans, operation)[0];
}

function jsonOf(spans: readonly ExportedSpan[]): string {
  return JSON.stringify(spans);
}

describe("AI SDK Pi-style recording", () => {
  it("does not duplicate system messages when recording all content", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null, content: true });
    const wrapped = wrapAISDK(ai, { tracing });
    await wrapped.generateText({
      model: secretToolModel(),
      instructions: "private policy",
      prompt: "hello"
    });
    await tracing.flush();
    const chat = spanWithOperation(exporter.spans(), "chat");
    expect(chat?.attributes["gen_ai.system_instructions"]).toContain(
      "private policy"
    );
    expect(chat?.attributes["gen_ai.input.messages"]).not.toContain(
      "private policy"
    );
  });

  it.each([false, true])(
    "applies errors: %s to failed tools and their next-step history",
    async (errors) => {
      const exporter = memoryExporter();
      const tracing = otlpTracing({
        exporter,
        runtime: null,
        content: true,
        errors
      });
      const wrapped = wrapAISDK(ai, { tracing });
      const result = await wrapped.generateText({
        model: secretToolModel(),
        prompt: "Use the tool",
        stopWhen: ai.isStepCount(2),
        tools: {
          secretTool: ai.tool({
            inputSchema: z.object({ value: z.number(), secret: z.string() }),
            execute: async (): Promise<string> => {
              throw new RangeError("private detail");
            }
          })
        }
      });
      expect(result.text).toBe("done");
      await tracing.flush();
      const tool = spanWithOperation(exporter.spans(), "execute_tool");
      expect(tool?.attributes["error.type"]).toBe("RangeError");
      expect(tool?.status.code).toBe(2);
      expect(tool?.status.message).toBe(errors ? "private detail" : undefined);
      if (!errors)
        expect(jsonOf(exporter.spans())).not.toContain("private detail");
    }
  );

  it("keeps classification when error recording throws and bounds status text", async () => {
    const exporter = memoryExporter();
    let enabled = false;
    const tracing = otlpTracing({
      exporter,
      runtime: null,
      errors: () => {
        if (!enabled) throw new Error("callback");
        return true;
      }
    });
    for (const capture of [false, true]) {
      enabled = capture;
      const cause = new Error("x".repeat(600));
      expect(() =>
        tracing.tracer.withSpan("test", {}, () => {
          throw cause;
        })
      ).toThrow(cause);
    }
    await tracing.flush();
    const spans = exporter.spans();
    expect(spans[0]?.status).toEqual({ code: 2 });
    expect(spans[0]?.attributes["error.type"]).toBe("Error");
    expect(spans[1]?.status.message).toBe("x".repeat(500));
  });

  for (const mode of ["wrapper", "integration"] as const) {
    it(`records changing instructions only on each chat (${mode})`, async () => {
      const exporter = memoryExporter();
      const tracing = otlpTracing({
        exporter,
        runtime: null,
        systemInstructions: true
      });
      const wrapped =
        mode === "wrapper"
          ? createAISDKWrapper(ai, {
              tracer: tracing.tracer,
              options: { systemInstructions: true }
            })
          : wrapAISDK(ai, { tracing });
      await wrapped.generateText({
        model: secretToolModel(),
        instructions: "first",
        prompt: "hello",
        tools: { secretTool: secretTool() },
        stopWhen: ai.isStepCount(2),
        prepareStep: ({ stepNumber }) =>
          stepNumber === 1 ? { instructions: "updated" } : {}
      });
      await tracing.flush();
      const key = "gen_ai.system_instructions";
      const instructions = (operation: string) =>
        spansWithOperation(exporter.spans(), operation).map(
          (span) => span.attributes[key]
        );
      const parts = (content: string) =>
        JSON.stringify([{ type: "text", content }]);
      expect(instructions("chat")).toEqual([parts("first"), parts("updated")]);
      expect(instructions("invoke_agent")).toEqual([undefined]);
      expect(instructions("execute_tool")).toEqual([undefined]);
    });

    it(`separates system instructions from history on the ${mode} path`, async () => {
      const exporter = memoryExporter();
      let enabled = false;
      const tracing = otlpTracing({
        exporter,
        runtime: null,
        content: true,
        systemInstructions: () => enabled
      });
      const wrapped =
        mode === "wrapper"
          ? createAISDKWrapper(ai, {
              tracer: tracing.tracer,
              options: { content: true, systemInstructions: () => enabled }
            })
          : wrapAISDK(ai, { tracing });
      for (const capture of [false, true]) {
        enabled = capture;
        await wrapped.generateText({
          model: secretToolModel(),
          instructions: "private policy",
          prompt: "public question"
        });
      }
      await tracing.flush();
      const chats = spansWithOperation(exporter.spans(), "chat");
      expect(chats).toHaveLength(2);
      expect(JSON.stringify(chats[0])).not.toContain("private policy");
      for (const chat of chats) {
        expect(chat.attributes["gen_ai.input.messages"]).toContain(
          "public question"
        );
        expect(chat.attributes["gen_ai.input.messages"]).not.toContain(
          "private policy"
        );
      }
      expect(
        JSON.parse(String(chats[1]?.attributes["gen_ai.system_instructions"]))
      ).toEqual([{ type: "text", content: "private policy" }]);
    });

    it(`records only opted-in failure descriptions on the ${mode} path`, async () => {
      const exporter = memoryExporter();
      const tracing = otlpTracing({ exporter, runtime: null, content: true });
      let enabled = false;
      const options = { errors: () => enabled };
      const wrapped =
        mode === "wrapper"
          ? createAISDKWrapper(ai, { tracer: tracing.tracer, options })
          : wrapAISDK(ai, { tracing, ...options });
      for (const capture of [false, true]) {
        enabled = capture;
        const model = new MockLanguageModelV4({
          doGenerate: async () => {
            throw new RangeError("private failure");
          }
        });
        await expect(
          wrapped.generateText({ model, prompt: "hello", maxRetries: 0 })
        ).rejects.toThrow("private failure");
      }
      await tracing.flush();
      const chats = spansWithOperation(exporter.spans(), "chat");
      expect(chats).toHaveLength(2);
      for (const chat of chats) {
        expect(chat.status.code).toBe(2);
        expect(chat.attributes["error.type"]).toBe("RangeError");
      }
      expect(chats[0]?.status.message).toBeUndefined();
      expect(chats[1]?.status.message).toBe("private failure");
    });
  }

  it("records instructions alone and fails closed when the callback throws", async () => {
    const exporter = memoryExporter();
    let first = true;
    const tracing = otlpTracing({
      exporter,
      runtime: null,
      systemInstructions: () => {
        if (first) return true;
        throw new Error("unavailable");
      }
    });
    const integration = cloudflareTelemetry({ tracing });
    for (const initial of [true, false]) {
      first = initial;
      await ai.generateText({
        model: secretToolModel(),
        instructions: [
          { role: "system", content: "policy A" },
          { role: "system", content: "policy B" }
        ],
        prompt: "private question",
        telemetry: { integrations: [integration] }
      });
    }
    await tracing.flush();
    const chats = spansWithOperation(exporter.spans(), "chat");
    expect(chats).toHaveLength(2);
    expect(
      JSON.parse(String(chats[0]?.attributes["gen_ai.system_instructions"]))
    ).toEqual([
      { type: "text", content: "policy A" },
      { type: "text", content: "policy B" }
    ]);
    expect(chats[1]?.attributes["gen_ai.system_instructions"]).toBeUndefined();
    expect(jsonOf(exporter.spans())).not.toContain("private question");
  });

  it("uses the tracing instance's recording policy on v7 telemetry and redacts disabled tool calls from messages", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({
      exporter,
      runtime: null,
      messages: true,
      tools: false,
      toolCalls: false
    });
    const integration = cloudflareTelemetry({ tracing });

    const result = await ai.generateText({
      model: secretToolModel(),
      prompt: "Run the secret tool",
      stopWhen: ai.isStepCount(2),
      telemetry: { integrations: [integration] },
      tools: { secretTool: secretTool() }
    });
    expect(result.text).toBe("done");
    await tracing.flush();

    const spans = exporter.spans();
    const chats = spansWithOperation(spans, "chat");
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect(chat.attributes["gen_ai.input.messages"]).toBeDefined();
      const definitions = JSON.parse(
        String(chat.attributes["gen_ai.tool.definitions"])
      ) as unknown;
      expect(definitions).toEqual([{ type: "function", name: "secretTool" }]);
      expect(
        chat.attributes["cloudflare.agents.tool.definitions.names_only"]
      ).toBeUndefined();
    }

    const tool = spanWithOperation(spans, "execute_tool");
    expect(tool?.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(tool?.attributes["gen_ai.tool.call.result"]).toBeUndefined();

    // The secrets appear in tool calls and results, but neither the execute
    // span nor the messages recorded on chat spans may carry them.
    expect(jsonOf(spans)).not.toContain(ARG_SECRET);
    expect(jsonOf(spans)).not.toContain(RESULT_SECRET);
  });

  it("records full tool definitions when tools is enabled, independently of messages", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({
      exporter,
      runtime: null,
      tools: true
    });
    const integration = cloudflareTelemetry({ tracing });

    await ai.generateText({
      model: secretToolModel(),
      prompt: "Run the secret tool",
      stopWhen: ai.isStepCount(2),
      telemetry: { integrations: [integration] },
      tools: { secretTool: secretTool() }
    });
    await tracing.flush();

    const spans = exporter.spans();
    const chat = spanWithOperation(spans, "chat");
    expect(chat?.attributes["gen_ai.input.messages"]).toBeUndefined();
    expect(chat?.attributes["gen_ai.output.messages"]).toBeUndefined();
    const definitions = JSON.parse(
      String(chat?.attributes["gen_ai.tool.definitions"])
    ) as Array<Record<string, unknown>>;
    expect(definitions[0]).toMatchObject({
      type: "function",
      name: "secretTool",
      description:
        "Tool description that must not be recorded when tools is off"
    });
    expect(definitions[0]?.parameters).toBeDefined();
    // Legacy tool call payloads remain off because toolCalls was not asked for.
    const tool = spanWithOperation(spans, "execute_tool");
    expect(tool?.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(tool?.attributes["gen_ai.tool.call.result"]).toBeUndefined();
  });

  it("preserves legacy storeMessages/storeTools behavior when the new options are unset", async () => {
    const exporter = memoryExporter();
    const tracing = otlpTracing({ exporter, runtime: null });
    const wrapped = wrapAISDK(ai, {
      tracing,
      storeMessages: true,
      storeTools: true
    });

    await wrapped.generateText({
      model: secretToolModel(),
      prompt: "Run the secret tool",
      stopWhen: ai.isStepCount(2),
      tools: { secretTool: secretTool() }
    });
    await tracing.flush();

    const spans = exporter.spans();
    const chats = spansWithOperation(spans, "chat");
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect(chat.attributes["gen_ai.tool.definitions"]).toBeUndefined();
    }
    // Legacy messages include tool calls even when tool payloads are on.
    expect(jsonOf(chats)).toContain(ARG_SECRET);
    expect(jsonOf(chats)).toContain(RESULT_SECRET);
    const tool = spanWithOperation(spans, "execute_tool");
    expect(tool?.attributes["gen_ai.tool.call.arguments"]).toContain(
      ARG_SECRET
    );
    expect(String(tool?.attributes["gen_ai.tool.call.result"])).toContain(
      RESULT_SECRET
    );

    const legacyExporter = memoryExporter();
    const legacyTracing = otlpTracing({
      exporter: legacyExporter,
      runtime: null
    });
    await wrapAISDK(ai, {
      tracing: legacyTracing,
      storeMessages: true
    }).generateText({
      model: secretToolModel(),
      prompt: "Run the secret tool",
      stopWhen: ai.isStepCount(2),
      tools: { secretTool: secretTool() }
    });
    await legacyTracing.flush();
    const legacyChats = spansWithOperation(legacyExporter.spans(), "chat");
    for (const legacyChat of legacyChats) {
      expect(legacyChat.attributes["gen_ai.tool.definitions"]).toBeUndefined();
    }
    expect(jsonOf(legacyChats)).toContain(ARG_SECRET);
    expect(jsonOf(legacyChats)).toContain(RESULT_SECRET);
  });

  it("records the v6 wrapper path with dynamic rungs and redacts disabled tool calls", async () => {
    const tracing = new RecordingTracer();
    const wrapped = createAISDKWrapper(ai, {
      options: {
        messages: true,
        tools: true,
        toolCalls: false
      },
      tracer: tracing
    });

    const result = await wrapped.generateText({
      model: secretToolModel(),
      prompt: "Run the secret tool",
      stopWhen: ai.isStepCount(2),
      tools: { secretTool: secretTool() }
    });
    expect(result.text).toBe("done");

    const chat = tracing.spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(chat?.attributes["gen_ai.input.messages"]).toBeDefined();
    expect(chat?.attributes["gen_ai.output.messages"]).toBeDefined();
    const definitions = JSON.parse(
      String(chat?.attributes["gen_ai.tool.definitions"])
    ) as Array<Record<string, unknown>>;
    expect(definitions[0]?.description).toContain("Tool description");
    expect(chat?.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    const tool = tracing.spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "execute_tool"
    );
    expect(tool?.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(tool?.attributes["gen_ai.tool.call.result"]).toBeUndefined();
    const all = JSON.stringify(tracing.spans.map((span) => span.attributes));
    expect(all).not.toContain(ARG_SECRET);
    expect(all).not.toContain(RESULT_SECRET);
  });

  it("redacts disabled tool calls from v6 streamed output messages", async () => {
    let call = 0;
    const model = new MockLanguageModelV4({
      modelId: "recording-stream-model",
      provider: "mock-provider",
      doStream: async () => {
        call += 1;
        if (call === 1) {
          return {
            stream: ai.simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  input: JSON.stringify({ value: 21, secret: ARG_SECRET }),
                  toolCallId: "secret-1",
                  toolName: "secretTool"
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
              { type: "text-delta" as const, id: "text-2", delta: "done" },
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
    const tracing = new RecordingTracer();
    const result = createAISDKWrapper(ai, {
      options: { messages: true, toolCalls: false },
      tracer: tracing
    }).streamText({
      model,
      prompt: "Run the secret tool",
      stopWhen: ai.isStepCount(2),
      tools: { secretTool: secretTool() }
    });
    for await (const _part of result.fullStream) {
      // Consume the multi-step stream.
    }
    expect(await result.text).toBe("done");
    const chats = tracing.spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(chats.length).toBeGreaterThan(0);
    expect(JSON.stringify(chats.map((span) => span.attributes))).not.toContain(
      ARG_SECRET
    );
    expect(JSON.stringify(chats.map((span) => span.attributes))).not.toContain(
      RESULT_SECRET
    );
  });

  it("asks recording functions per call, fails closed on throws, and accepts tracing options", async () => {
    const exporter = memoryExporter();
    const config = {
      exporter,
      runtime: null,
      messages: () => allowMessages
    };
    let allowMessages = false;
    const tracing = otlpTracing(config);
    const integration = cloudflareTelemetry({ tracing });

    const run = () =>
      ai.generateText({
        model: new MockLanguageModelV4({
          modelId: "dynamic-model",
          provider: "mock-provider",
          doGenerate: async () => ({
            content: [{ type: "text" as const, text: "ok" }],
            finishReason: { raw: "stop", unified: "stop" as const },
            usage,
            warnings: []
          })
        }),
        prompt: "hello",
        telemetry: { integrations: [integration] }
      });

    await run();
    await tracing.flush();
    expect(
      spanWithOperation(exporter.spans(), "chat")?.attributes[
        "gen_ai.input.messages"
      ]
    ).toBeUndefined();

    allowMessages = true;
    await run();
    await tracing.flush();
    const recorded = exporter.spans();
    expect(
      spansWithOperation(recorded, "chat").some(
        (span) => span.attributes["gen_ai.input.messages"] !== undefined
      )
    ).toBe(true);

    const throwingExporter = memoryExporter();
    const throwingTracing = otlpTracing({
      exporter: throwingExporter,
      runtime: null,
      messages: () => {
        throw new Error("unreadable");
      }
    });
    await wrapAISDK(ai, {
      tracing: {
        exporter: throwingExporter,
        runtime: null,
        content: true
      },
      messages: () => {
        throw new Error("unreadable");
      }
    }).generateText({
      model: new MockLanguageModelV4({
        modelId: "throwing-model",
        provider: "mock-provider",
        doGenerate: async () => ({
          content: [{ type: "text" as const, text: "ok" }],
          finishReason: { raw: "stop", unified: "stop" as const },
          usage,
          warnings: []
        })
      }),
      prompt: "hello"
    });
    expect(throwingExporter.spans().length).toBeGreaterThan(0);
    expect(
      spanWithOperation(throwingExporter.spans(), "chat")?.attributes[
        "gen_ai.input.messages"
      ]
    ).toBeUndefined();
    void throwingTracing;
  });

  it("accepts a Recording function in wrapTools and fails closed", async () => {
    const tracing = new RecordingTracer();
    let allowed = false;
    let received: unknown;
    const tool = {
      execute: async (input: unknown) => {
        received = input;
        return { ok: true };
      }
    };
    const sdk = {
      generateText: async (params: Record<string, unknown>) => {
        const tools = params.tools as {
          run: { execute: (input: unknown) => Promise<unknown> };
        };
        await tools.run.execute({ secret: ARG_SECRET });
        return { text: "ok" };
      }
    };

    const wrapped = createAISDKWrapper(sdk, {
      tracer: tracing,
      options: { toolCalls: () => allowed }
    });
    await wrapped.generateText({ prompt: "go", tools: { run: tool } });
    const first = tracing.spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "execute_tool"
    );
    expect(first?.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(received).toEqual({ secret: ARG_SECRET });

    allowed = true;
    await wrapped.generateText({ prompt: "go", tools: { run: tool } });
    const spans = tracing.spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "execute_tool"
    );
    expect(spans[1]?.attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ secret: ARG_SECRET })
    );

    const failClosed = new RecordingTracer();
    const throwing = {
      execute: async () => "ok"
    };
    const fakeSdk = {
      generateText: async (params: Record<string, unknown>) => {
        const tools = params.tools as {
          run: { execute: (input: unknown) => Promise<unknown> };
        };
        await tools.run.execute({ secret: ARG_SECRET });
        return { text: "ok" };
      }
    };
    await createAISDKWrapper(fakeSdk, {
      tracer: failClosed,
      options: {
        toolCalls: () => {
          throw new Error("unreadable");
        }
      }
    }).generateText({ prompt: "go", tools: { run: throwing } });
    const failedSpan = failClosed.spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "execute_tool"
    );
    expect(
      failedSpan?.attributes["gen_ai.tool.call.arguments"]
    ).toBeUndefined();
    expect(failedSpan?.attributes["gen_ai.tool.call.result"]).toBeUndefined();

    // Also exercise wrapTools directly with a Recording callback.
    let directAllowed = false;
    const directTracing = new RecordingTracer();
    const direct = wrapTools(
      directTracing,
      { run: tool },
      () => directAllowed,
      {}
    ) as { run: { execute: (input: unknown) => Promise<unknown> } };
    await direct.run.execute({ secret: ARG_SECRET });
    const directSpan = directTracing.spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "execute_tool"
    );
    expect(
      directSpan?.attributes["gen_ai.tool.call.arguments"]
    ).toBeUndefined();
    directAllowed = true;
    await direct.run.execute({ secret: ARG_SECRET });
    const directSpans = directTracing.spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "execute_tool"
    );
    expect(directSpans[1]?.attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ secret: ARG_SECRET })
    );
  });
});
