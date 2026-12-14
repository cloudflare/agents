import { describe, expect, it } from "vitest";
import { RecordingTracer } from "./recording-tracer";
import {
  createAISDKWrapper,
  openAISDKOperation,
  runInAISDKOperation,
  type AISDKNamespace
} from "../../observability/ai/wrapper/wrap";

type TestModel = {
  readonly doGenerate: (params?: unknown) => Promise<unknown>;
  readonly modelId: string;
  readonly provider: string;
};

/** A model whose every call reports the same usage. */
const model = {
  modelId: "test-model",
  provider: "test-provider",
  doGenerate: async (_params?: unknown) => ({
    finishReason: "stop",
    response: { id: "response-1", model: "served-model" },
    text: "Hello",
    toolCalls: [{ toolCallId: "call-1", toolName: "lookup" }],
    usage: {
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      inputTokenDetails: { cacheReadTokens: 3, cacheWriteTokens: 1 },
      outputTokenDetails: { reasoningTokens: 2 }
    }
  })
};

/** The AI SDK as an app has it: `generateText` calls the model once. */
const ai: AISDKNamespace = {
  generateText: async (params) =>
    (params.model as TestModel).doGenerate({ prompt: params.prompt }),
  wrapLanguageModel({ model: rawModel, middleware }) {
    const original = rawModel as TestModel;
    return {
      ...original,
      doGenerate: async () =>
        middleware.wrapGenerate
          ? middleware.wrapGenerate({
              doGenerate: () => original.doGenerate(),
              params: {}
            })
          : original.doGenerate()
    };
  }
};

const telemetry = {
  experimental_telemetry: { functionId: "fixture-agent" }
};

describe("a wrapped AI SDK call inside an operation span its host opened", () => {
  it("opens no second invoke_agent: the call's chat span is the host span's child, and what it used is on the host's span", async () => {
    const tracing = new RecordingTracer();
    const wrapped = createAISDKWrapper(ai, { tracer: tracing });
    // The host (a turn) opens the operation span before the app runs.
    const turn = openAISDKOperation(ai, { tracer: tracing }, telemetry);

    await runInAISDKOperation(turn, () =>
      wrapped.generateText({ ...telemetry, model, prompt: "Say hello" })
    );

    const operations = tracing.spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    expect(operations).toHaveLength(1);
    const [host] = operations;
    expect(host.name).toBe("invoke_agent fixture-agent");
    // The call described the host's span and left it open for the host.
    expect(host.attributes).toMatchObject({
      "gen_ai.request.model": "test-model",
      "gen_ai.usage.input_tokens": 4,
      "gen_ai.usage.output_tokens": 2
    });
    expect(host.ended).toBe(false);
    const chat = tracing.spans.find(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(chat?.parent).toBe(host);
    expect(chat?.ended).toBe(true);

    turn.finish();
    expect(host.ended).toBe(true);
  });

  it("adds up what two calls of one turn used", async () => {
    const tracing = new RecordingTracer();
    const wrapped = createAISDKWrapper(ai, { tracer: tracing });
    const turn = openAISDKOperation(ai, { tracer: tracing }, telemetry);

    await runInAISDKOperation(turn, async () => {
      await wrapped.generateText({ ...telemetry, model, prompt: "one" });
      await wrapped.generateText({ ...telemetry, model, prompt: "two" });
    });
    turn.finish();

    const operations = tracing.spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    expect(operations).toHaveLength(1);
    // Every count a call reports adds up: the tokens, their details and
    // the tool calls.
    expect(operations[0].attributes).toMatchObject({
      "gen_ai.usage.input_tokens": 8,
      "gen_ai.usage.output_tokens": 4,
      "gen_ai.usage.cache_read.input_tokens": 6,
      "gen_ai.usage.cache_creation.input_tokens": 2,
      "gen_ai.usage.reasoning.output_tokens": 4,
      "cloudflare.agents.tool.count": 2
    });
    expect(
      tracing.spans.filter(
        (span) => span.attributes["gen_ai.operation.name"] === "chat"
      )
    ).toHaveLength(2);
  });

  it("still opens its own invoke_agent outside one", async () => {
    const tracing = new RecordingTracer();
    const wrapped = createAISDKWrapper(ai, { tracer: tracing });

    await wrapped.generateText({ ...telemetry, model, prompt: "Say hello" });

    expect(tracing.rootSpans).toHaveLength(1);
    expect(tracing.rootSpans[0].attributes["gen_ai.operation.name"]).toBe(
      "invoke_agent"
    );
    expect(tracing.rootSpans[0].ended).toBe(true);
  });

  it("notes what a call used before it failed part-way", async () => {
    const tracing = new RecordingTracer();
    // A stream that reports a step's usage, then an error.
    const streaming: AISDKNamespace = {
      ...ai,
      streamText: () => ({
        textStream: (async function* () {
          yield { type: "text-delta", delta: "Hel" };
          yield {
            type: "finish-step",
            usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }
          };
          yield { type: "error", error: new Error("cut") };
        })()
      })
    };
    const wrapped = createAISDKWrapper(streaming, { tracer: tracing });
    const turn = openAISDKOperation(streaming, { tracer: tracing }, telemetry);

    const result = runInAISDKOperation(turn, () =>
      wrapped.streamText?.({ ...telemetry, model, prompt: "Say hello" })
    ) as { readonly textStream: AsyncIterable<unknown> };
    for await (const _chunk of result.textStream) {
      // Read to its end: the error is a chunk.
    }

    const [host] = tracing.spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    // The host's span holds what was used and is still the host's to end.
    expect(host.attributes).toMatchObject({
      "gen_ai.usage.input_tokens": 5,
      "gen_ai.usage.output_tokens": 3
    });
    expect(host.ended).toBe(false);
    turn.fail(new Error("cut"));
    expect(host.ended).toBe(true);
  });
});
