import type { Api, Model } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { describe, expect, it } from "vitest";
import { createAI, CLOUDFLARE_DIAGNOSTIC } from "../../../models/pi-ai";
import {
  WEATHER_TOOL_PARAMETERS,
  asAi,
  billingError,
  collectEvents,
  fakeBinding,
  field,
  groqModel,
  jsonResponse,
  openrouterModel,
  sseResponse,
  userContext,
  workersAITextStream,
  workersAIToolJson,
  workersAIToolStream
} from "./helpers";

const MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

describe("pi-ai: Workers AI chat completions", () => {
  it("streams reasoning and text in the live stream shape", async () => {
    const binding = fakeBinding(() =>
      sseResponse(workersAITextStream(), {
        headers: { "cf-aig-log-id": "log-1", "cf-aig-cache-status": "MISS" }
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("hi"))
    );

    expect(events[0]?.type).toBe("start");
    expect(events.map((e) => e.type)).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_delta",
      "text_end",
      "done"
    ]);
    // The signature names the field the reasoning came back in, so pi replays
    // it as `reasoning_content` rather than as plain text on the next turn.
    expect(message.content).toEqual([
      {
        thinking: "Thinking",
        thinkingSignature: "reasoning_content",
        type: "thinking"
      },
      { text: "Hello there", type: "text" }
    ]);
    expect(message.stopReason).toBe("stop");
    // The native tail carries the cumulative usage; per-delta usage is not it.
    expect(message.usage.input).toBe(11);
    expect(message.usage.output).toBe(64);
    expect(message.usage.totalTokens).toBe(75);
    expect(message.model).toBe(MODEL);
    expect(message.provider).toBe("cloudflare");
    expect(message.responseId).toBe("chatcmpl-976ebec0943daf97");
    const diagnostic = message.diagnostics?.find(
      (d) => d.type === CLOUDFLARE_DIAGNOSTIC
    );
    expect(diagnostic?.details).toMatchObject({
      cacheStatus: "MISS",
      gateway: "default",
      logId: "log-1",
      model: MODEL
    });
  });

  it("runs an AI Gateway dynamic route on the binding", async () => {
    const binding = fakeBinding(() =>
      sseResponse([
        JSON.stringify({
          choices: [
            { delta: { content: "Routed", role: "assistant" }, index: 0 }
          ],
          id: "chatcmpl-route",
          model: "gpt-4o",
          object: "chat.completion.chunk"
        }),
        JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
          id: "chatcmpl-route",
          model: "gpt-4o",
          object: "chat.completion.chunk"
        }),
        "[DONE]"
      ])
    );
    const ai = createAI({ binding: asAi(binding), id: "prod" });
    const { message } = await collectEvents(
      ai.stream(ai("dynamic/support"), userContext("hi"))
    );

    expect(binding.native).toHaveLength(0);
    expect(binding.calls[0]?.model).toBe("dynamic/support");
    expect(binding.calls[0]?.input).not.toHaveProperty("model");
    expect(binding.calls[0]?.options).toMatchObject({
      gateway: { id: "prod" }
    });
    expect(message.content).toEqual([{ text: "Routed", type: "text" }]);
    expect(message.stopReason).toBe("stop");
  });

  it("opts a dynamic route in to Workers AI reasoning controls", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(
        ai("dynamic/support", { workersAI: true, reasoningEffort: null }),
        userContext("hi")
      )
    );

    expect(binding.calls[0]?.input).toMatchObject({
      chat_template_kwargs: { enable_thinking: false }
    });
    expect(binding.calls[0]?.input).not.toHaveProperty("reasoning_effort");
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare-compat")
    ).toBeUndefined();
  });

  it("keeps a dynamic route strict without the per-model opt-in", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    for (const workersAI of [undefined, false]) {
      const { message } = await collectEvents(
        ai.stream(
          ai("dynamic/support", { workersAI, reasoningEffort: null }),
          userContext("hi")
        )
      );
      expect(binding.calls.at(-1)?.input).not.toHaveProperty(
        "chat_template_kwargs"
      );
      const warnings = (
        message.diagnostics?.find((d) => d.type === "cloudflare-compat")
          ?.details as { warnings: { feature: string }[] } | undefined
      )?.warnings;
      expect(warnings?.map((warning) => warning.feature)).toContain(
        "reasoning-off"
      );
    }
  });

  it("keeps a route opt-in local to its fallback leg", async () => {
    const binding = fakeBinding((call) =>
      call.kind === "run" && call.model === "dynamic/support"
        ? jsonResponse(billingError(), { status: 402 })
        : sseResponse(workersAITextStream())
    );
    const ai = createAI({ binding: asAi(binding) });
    for (const fallback of [
      // A string leg inherits `reasoningEffort` from the chain, not `workersAI`.
      "dynamic/backup",
      ai("dynamic/backup", { reasoningEffort: null, workersAI: true })
    ]) {
      await collectEvents(
        ai.stream(
          ai("dynamic/support", {
            fallback: [fallback],
            reasoningEffort: null,
            workersAI: true
          }),
          userContext("hi")
        )
      );
      expect(binding.calls.at(-2)?.input).toHaveProperty(
        "chat_template_kwargs.enable_thinking",
        false
      );
      if (typeof fallback === "string") {
        expect(binding.calls.at(-1)?.input).not.toHaveProperty(
          "chat_template_kwargs"
        );
      } else {
        expect(binding.calls.at(-1)?.input).toHaveProperty(
          "chat_template_kwargs.enable_thinking",
          false
        );
      }
    }
  });

  it("reads OpenAI chunks that carry usage: null until the last one", async () => {
    // A dynamic route served by an OpenAI model streams OpenAI's own chunks:
    // `usage` is `null` on every chunk but the final one (live capture).
    const chunk = (extra: Record<string, unknown>) =>
      JSON.stringify({
        id: "chatcmpl-1",
        model: "gpt-5-mini-2025-08-07",
        object: "chat.completion.chunk",
        usage: null,
        ...extra
      });
    const binding = fakeBinding(() =>
      sseResponse([
        chunk({
          choices: [
            { delta: { content: "one, two", role: "assistant" }, index: 0 }
          ]
        }),
        chunk({ choices: [{ delta: {}, finish_reason: "stop", index: 0 }] }),
        chunk({
          choices: [],
          usage: { completion_tokens: 4, prompt_tokens: 9, total_tokens: 13 }
        }),
        "[DONE]"
      ])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai("dynamic/support"), userContext("count"))
    );
    expect(message.stopReason).toBe("stop");
    expect(message.content).toEqual([{ text: "one, two", type: "text" }]);
    expect(message.usage.input).toBe(9);
    expect(message.usage.output).toBe(4);
  });

  describe("without maxTokens", () => {
    async function sentMaxTokens(
      model: string,
      {
        prompt = "hi",
        simple = true,
        callMaxTokens,
        ...options
      }: SentOptions = {}
    ): Promise<unknown> {
      const binding = fakeBinding(() => sseResponse(workersAITextStream()));
      const ai = createAI({ binding: asAi(binding) });
      const target = ai(model as typeof MODEL, options);
      const context = userContext(prompt);
      await collectEvents(
        simple
          ? ai.streamSimple(target, context, { maxTokens: callMaxTokens })
          : ai.stream(target, context)
      );
      return field(binding.calls[0]?.input, "max_tokens");
    }
    type SentOptions = {
      prompt?: string;
      simple?: boolean;
      /** The model's own limit. */
      maxTokens?: number;
      /** The limit set for this one call. */
      callMaxTokens?: number;
    };

    // Workers AI stops these at 256 tokens when a request sets no cap (#2681).
    it("asks a model that would stop at 256 tokens for its own limit", async () => {
      expect(await sentMaxTokens("@cf/openai/gpt-oss-120b")).toBe(16_384);
      expect(
        await sentMaxTokens("@cf/openai/gpt-oss-120b", { maxTokens: 2_000 })
      ).toBe(2_000);
    });

    it("sends the call's own maxTokens instead when it has one", async () => {
      expect(
        await sentMaxTokens("@cf/openai/gpt-oss-120b", { callMaxTokens: 100 })
      ).toBe(100);
    });

    it("sends no cap when the room left is under 256 tokens", async () => {
      // About 19,850 of the 24,000 tokens, which leaves 54 after pi-ai's 4,096.
      expect(
        await sentMaxTokens("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
          prompt: "x".repeat(69_475)
        })
      ).toBeUndefined();
      // A model limit under 256 is still the limit.
      expect(
        await sentMaxTokens("@cf/openai/gpt-oss-120b", { maxTokens: 100 })
      ).toBe(100);
    });

    it("leaves room for the input in the context window", async () => {
      // A 24,000-token window: 7,000 characters are about 2,000 tokens, and
      // pi-ai keeps 4,096 more free.
      const sent = await sentMaxTokens(
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        { prompt: "x".repeat(7_000) }
      );
      expect(sent).toBeGreaterThan(17_000);
      expect(sent).toBeLessThanOrEqual(24_000 - 2_000 - 4_096);
    });

    it("sends no cap to a model that writes up to its own limit", async () => {
      expect(await sentMaxTokens("@cf/zai-org/glm-5.3")).toBeUndefined();
      expect(await sentMaxTokens(MODEL)).toBeUndefined();
    });

    it("sends no cap for a full-options stream, as pi-ai does", async () => {
      expect(
        await sentMaxTokens("@cf/openai/gpt-oss-120b", { simple: false })
      ).toBeUndefined();
    });
  });

  it("sends the chat-completions body through the binding with gateway options", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({
      binding: asAi(binding),
      gateway: { id: "my-gateway", metadata: { app: "test" } }
    });
    const model = ai(MODEL, {
      cacheTtl: 60,
      chatTemplateKwargs: { enable_thinking: false },
      sessionAffinity: "session-1"
    });
    await collectEvents(
      ai.streamSimple(model, userContext("hi", "be brief"), {
        maxTokens: 32,
        metadata: { user: "u1" },
        reasoning: "low",
        temperature: 0.2
      })
    );

    const call = binding.calls[0];
    expect(call?.model).toBe(MODEL);
    expect(call?.options).toMatchObject({
      extraHeaders: { "x-session-affinity": "session-1" },
      gateway: {
        cacheTtl: 60,
        id: "my-gateway",
        metadata: { app: "test", user: "u1" }
      },
      returnRawResponse: true
    });
    expect(field(call?.input, "stream")).toBe(true);
    expect(field(call?.input, "max_tokens")).toBe(32);
    expect(field(call?.input, "temperature")).toBe(0.2);
    // pi's registry entry for this model supports only high and max, so
    // "low" clamps up to the lowest effort it does support.
    expect(field(call?.input, "reasoning_effort")).toBe("high");
    expect(field(call?.input, "chat_template_kwargs")).toEqual({
      enable_thinking: false
    });
    expect(field(call?.input, "messages.0")).toEqual({
      content: "be brief",
      role: "system"
    });
    expect(field(call?.input, "messages.1")).toEqual({
      content: "hi",
      role: "user"
    });
    expect(field(call?.input, "model")).toBeUndefined();
  });

  it("does not send the affinity header for third-party models", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"), {
        sessionId: "s"
      })
    );
    expect(binding.native[0]?.headers).not.toHaveProperty("x-session-affinity");
  });

  it("emits a tool call that arrives complete in one delta", async () => {
    const binding = fakeBinding(() => sseResponse(workersAIToolStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.streamSimple(ai(MODEL), {
        messages: [
          { content: "Weather in London?", role: "user", timestamp: 1 }
        ],
        tools: [
          {
            description: "Get weather",
            name: "getWeather",
            parameters: WEATHER_TOOL_PARAMETERS as never
          }
        ]
      })
    );

    expect(field(binding.calls[0]?.input, "tools.0.function.name")).toBe(
      "getWeather"
    );
    expect(events.map((e) => e.type)).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "done"
    ]);
    expect(message.stopReason).toBe("toolUse");
    expect(message.content[1]).toEqual({
      arguments: { city: "London" },
      id: "chatcmpl-tool-8a8be1fee2f66115",
      name: "getWeather",
      type: "toolCall"
    });
    expect(message.usage.totalTokens).toBe(241);
  });

  it("omits `tools` when a turn has none, even after tool calls", async () => {
    const binding = fakeBinding((_call, index) =>
      index === 0
        ? sseResponse(workersAIToolStream())
        : sseResponse(workersAITextStream())
    );
    const ai = createAI({ binding: asAi(binding) });
    const user = {
      content: "Weather in London?",
      role: "user" as const,
      timestamp: 1
    };
    const first = await collectEvents(
      ai.streamSimple(ai(MODEL), {
        messages: [user],
        tools: [
          {
            description: "Get weather",
            name: "getWeather",
            parameters: WEATHER_TOOL_PARAMETERS as never
          }
        ]
      })
    );
    const call = first.message.content.find((part) => part.type === "toolCall");
    if (call?.type !== "toolCall") throw new Error("expected a tool call");

    await collectEvents(
      ai.streamSimple(ai(MODEL), {
        messages: [
          user,
          first.message,
          {
            content: [{ text: "London: clear", type: "text" }],
            isError: false,
            role: "toolResult",
            timestamp: 2,
            toolCallId: call.id,
            toolName: call.name
          }
        ]
      })
    );

    // vLLM 0.20+ rejects `"tools": []`; pi-ai omits it too (#11843).
    const replay = binding.calls[1]?.input;
    expect(field(replay, "messages.1.tool_calls.0.function.name")).toBe(
      "getWeather"
    );
    expect(replay).not.toHaveProperty("tools");
  });

  it("turns a non-streaming JSON body into a one-shot stream", async () => {
    const binding = fakeBinding(() => jsonResponse(workersAIToolJson()));
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("Weather in London?"))
    );
    expect(events.map((e) => e.type)).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "done"
    ]);
    expect(message.stopReason).toBe("toolUse");
    expect(message.content[1]).toMatchObject({
      arguments: { city: "London" },
      name: "getWeather"
    });
    expect(message.usage.input).toBe(100);
  });

  /** OpenAI chunks for one `getWeather` call whose arguments arrive in `pieces`. */
  function streamedToolCall(pieces: string[]): string[] {
    const chunk = (delta: Record<string, unknown>, finish?: string) =>
      JSON.stringify({
        choices: [{ delta, finish_reason: finish ?? null, index: 0 }],
        id: "chatcmpl-args",
        model: "gpt-5-mini-2025-08-07",
        object: "chat.completion.chunk",
        usage: null
      });
    return [
      chunk({
        role: "assistant",
        tool_calls: [
          {
            function: { arguments: "", name: "getWeather" },
            id: "call_a",
            index: 0,
            type: "function"
          }
        ]
      }),
      ...pieces.map((piece) =>
        chunk({ tool_calls: [{ function: { arguments: piece }, index: 0 }] })
      ),
      chunk({}, "tool_calls"),
      "[DONE]"
    ];
  }

  it("shows a tool call's arguments as they stream, without the raw text", async () => {
    const binding = fakeBinding(() =>
      sseResponse(
        streamedToolCall(['{"city": "Lon', 'don", "unit', 's": "metric"}'])
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const stream = ai.stream(
      ai("dynamic/support"),
      userContext("Weather in London?")
    );
    // `partial` is the message being built, so copy each block as it arrives.
    const partials: Record<string, unknown>[] = [];
    for await (const event of stream) {
      const block = event.type === "toolcall_delta" && event.partial.content[0];
      if (block && block.type === "toolCall") partials.push({ ...block });
    }
    const message = await stream.result();

    expect(partials.map((block) => block.arguments)).toEqual([
      { city: "Lon" },
      { city: "London" },
      { city: "London", units: "metric" }
    ]);
    for (const block of partials) {
      expect(Object.keys(block).sort()).toEqual([
        "arguments",
        "id",
        "name",
        "type"
      ]);
    }
    expect(message.content).toEqual([
      {
        arguments: { city: "London", units: "metric" },
        id: "call_a",
        name: "getWeather",
        type: "toolCall"
      }
    ]);
  });

  it("reports malformed final arguments instead of keeping a parsed prefix", async () => {
    const binding = fakeBinding(() =>
      sseResponse(streamedToolCall(['{"city": "London"', " oops"]))
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai("dynamic/support"), userContext("Weather in London?"))
    );

    const block = message.content[0];
    expect(block?.type).toBe("toolCall");
    if (block?.type !== "toolCall") return;
    expect(block.arguments).toEqual({});
    expect(block.argumentsError).toContain('{"city": "London" oops');
  });

  it("terminates with an error event on a gateway error response", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(billingError(), {
        headers: { "cf-aig-log-id": "log-err" },
        status: 402
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );
    expect(events.map((e) => e.type)).toEqual(["error"]);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("Insufficient balance");
    const diagnostic = message.diagnostics?.find(
      (d) => d.type === "cloudflare-error"
    );
    expect(diagnostic?.details).toMatchObject({
      logId: "log-err",
      status: 402
    });
  });

  it("reports an abort as aborted", async () => {
    const controller = new AbortController();
    const binding = fakeBinding(() => {
      controller.abort();
      const error = new DOMException(
        "The operation was aborted.",
        "AbortError"
      );
      throw error;
    });
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("hi"), { signal: controller.signal })
    );
    expect(message.stopReason).toBe("aborted");
  });

  it("uses complete() to return the final message", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const message = await ai.complete(ai(MODEL), userContext("hi"));
    expect(message.content).toContainEqual({
      text: "Hello there",
      type: "text"
    });
  });
});

describe("pi-ai: vendor usage on the chat-completions wire", () => {
  it("counts Google's reasoning tokens, which sit outside completion_tokens, in output", async () => {
    // Live google/gemini-3-flash: prompt 6 + completion 3 + reasoning 57 = 66.
    const binding = fakeBinding(() =>
      jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            index: 0,
            message: { content: "Hi!", role: "assistant" }
          }
        ],
        id: "chatcmpl-g",
        model: "google/gemini-3-flash-preview",
        object: "chat.completion",
        usage: {
          completion_tokens: 3,
          completion_tokens_details: { reasoning_tokens: 57 },
          prompt_tokens: 6,
          total_tokens: 66
        }
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const message = await ai.complete(
      ai(groqModel("openai/gpt-oss-20b")),
      userContext("hi")
    );
    expect(message.usage.input).toBe(6);
    expect(message.usage.output).toBe(60);
    // `reasoning` rides on the usage object without being in pi-ai's type.
    expect((message.usage as { reasoning?: number }).reasoning).toBe(57);
    expect(message.usage.totalTokens).toBe(66);
  });

  it("reads reasoning tokens a vendor reports at the top level of usage", async () => {
    // GitHub Copilot's spelling: `usage.reasoning_tokens`, with no
    // `completion_tokens_details`. pi-ai's `parseChunkUsage` falls back to it.
    const binding = fakeBinding(() =>
      jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            index: 0,
            message: { content: "Hi!", role: "assistant" }
          }
        ],
        id: "chatcmpl-r",
        model: "openai/gpt-oss-20b",
        object: "chat.completion",
        usage: {
          completion_tokens: 40,
          prompt_tokens: 6,
          reasoning_tokens: 32,
          total_tokens: 46
        }
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const message = await ai.complete(
      ai(groqModel("openai/gpt-oss-20b")),
      userContext("hi")
    );
    expect((message.usage as { reasoning?: number }).reasoning).toBe(32);
    expect(message.usage.output).toBe(40);
  });

  it("reads cached tokens a vendor reports at the top level of usage", async () => {
    // Kimi's spelling: `usage.cached_tokens`, with no `prompt_tokens_details`.
    // pi-ai's `parseChunkUsage` falls back to it.
    const binding = fakeBinding(() =>
      jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            index: 0,
            message: { content: "Hi!", role: "assistant" }
          }
        ],
        id: "chatcmpl-c",
        model: "openai/gpt-oss-20b",
        object: "chat.completion",
        usage: {
          cached_tokens: 80,
          completion_tokens: 5,
          prompt_tokens: 100,
          total_tokens: 105
        }
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const message = await ai.complete(
      ai(groqModel("openai/gpt-oss-20b")),
      userContext("hi")
    );
    expect(message.usage.cacheRead).toBe(80);
    expect(message.usage.input).toBe(20);
  });
});

describe("pi-ai: vendor reasoning and tool calls on the chat-completions wire", () => {
  /** A vendor chunk in the strict OpenAI streaming shape. */
  function vendorChunk(
    delta: Record<string, unknown>,
    finishReason: string | null = null
  ): string {
    return JSON.stringify({
      choices: [{ delta, finish_reason: finishReason, index: 0 }],
      id: "chatcmpl-vendor",
      model: "openai/gpt-oss-20b",
      object: "chat.completion.chunk"
    });
  }

  it("reads a reasoning delta under whichever field the vendor sends", async () => {
    // Groq, OpenRouter and router.huggingface.co spell it `reasoning`; the
    // Workers AI compat layer is what turns that into `reasoning_content`,
    // and a routed vendor model never goes through it.
    const binding = fakeBinding(() =>
      sseResponse([
        vendorChunk({ reasoning: "let me think", role: "assistant" }),
        vendorChunk({ content: "hi" }, "stop"),
        "[DONE]"
      ])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );

    // The signature names the field, so pi replays the thinking under it.
    expect(message.content[0]).toMatchObject({
      thinking: "let me think",
      thinkingSignature: "reasoning",
      type: "thinking"
    });
    expect(message.content[1]).toEqual({ text: "hi", type: "text" });
  });

  it("fails a stream that closes before a finish reason or [DONE]", async () => {
    const binding = fakeBinding(() =>
      sseResponse([
        vendorChunk({ content: "The answer is", role: "assistant" })
      ])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );

    expect(events.at(-1)?.type).toBe("error");
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("without the model finishing");
    // What arrived is kept on the failed message.
    expect(message.content[0]).toEqual({ text: "The answer is", type: "text" });
  });

  it("words an error finish reason as pi-ai does, so pi's retry can match it", async () => {
    // OpenRouter-style vendors end a stream with `finish_reason: "error"` when
    // their provider fails mid-stream; pi-ai's retry classifier matches its
    // own wording, "Provider finish_reason: error".
    const binding = fakeBinding(() =>
      sseResponse([
        vendorChunk({ content: "The answer is", role: "assistant" }),
        vendorChunk({}, "error"),
        "[DONE]"
      ])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );

    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe("Provider finish_reason: error");
    expect(isRetryableAssistantError(message)).toBe(true);
  });

  it("records OpenRouter's native finish reason as pi-ai does", async () => {
    // OpenRouter sends the upstream provider's own reason beside the
    // normalized one, and pi-ai records both; the message keeps pi-ai's
    // prefix, so its retry classifier still matches.
    const nativeChunk = (finishReason: string | null, native?: string) =>
      JSON.stringify({
        choices: [
          {
            delta: {},
            finish_reason: finishReason,
            index: 0,
            ...(native !== undefined && { native_finish_reason: native })
          }
        ],
        id: "gen-openrouter",
        object: "chat.completion.chunk"
      });
    const binding = fakeBinding(() =>
      sseResponse([
        vendorChunk({ content: "The answer is", role: "assistant" }),
        nativeChunk("error", "MALFORMED_FUNCTION_CALL"),
        nativeChunk("error"),
        "[DONE]"
      ])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(
        ai(openrouterModel("meta-llama/llama-3.3-70b-instruct")),
        userContext("hi")
      )
    );

    expect(message.stopReason).toBe("error");
    expect(message.rawStopReason).toBe("error.MALFORMED_FUNCTION_CALL");
    expect(message.errorMessage).toBe(
      "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL)"
    );
    expect(isRetryableAssistantError(message)).toBe(true);
  });

  describe("an OpenRouter stop with no visible output", () => {
    // OpenRouter reports Gemini's MALFORMED_RESPONSE after reasoning as "stop";
    // pi-ai retries such a stop when nothing visible came before it.
    async function openRouterStop(
      deltas: Record<string, unknown>[],
      native: string
    ) {
      const binding = fakeBinding(() =>
        sseResponse([
          ...deltas.map((delta) => vendorChunk(delta)),
          JSON.stringify({
            choices: [
              {
                delta: {},
                finish_reason: "stop",
                index: 0,
                native_finish_reason: native
              }
            ],
            id: "gen-openrouter",
            object: "chat.completion.chunk"
          }),
          "[DONE]"
        ])
      );
      const ai = createAI({ binding: asAi(binding) });
      const { message } = await collectEvents(
        ai.stream(
          ai(openrouterModel("meta-llama/llama-3.3-70b-instruct")),
          userContext("hi")
        )
      );
      return message;
    }

    it("is a retryable error after reasoning only and a failing native reason", async () => {
      const message = await openRouterStop(
        [{ reasoning: "Let me think.", role: "assistant" }],
        "MALFORMED_RESPONSE"
      );
      expect(message.stopReason).toBe("error");
      expect(message.rawStopReason).toBe("stop.MALFORMED_RESPONSE");
      expect(message.errorMessage).toBe(
        "OpenRouter returned an empty response (native_finish_reason: MALFORMED_RESPONSE)"
      );
      expect(isRetryableAssistantError(message)).toBe(true);
    });

    it("counts whitespace as no output, and reads the native reason in any case", async () => {
      const message = await openRouterStop(
        [{ content: "  ", role: "assistant" }],
        "malformed_response"
      );
      expect(message.stopReason).toBe("error");
      expect(isRetryableAssistantError(message)).toBe(true);
    });

    it("stays a stop for any other native reason, recorded but not retried", async () => {
      // A clean stop, and failures a retry would not fix (SAFETY), or that
      // OpenRouter's own mapping may treat as clean (Gemini's OTHER).
      for (const native of ["end_turn", "End_Turn", "OTHER", "SAFETY"]) {
        const message = await openRouterStop([], native);
        expect(message.stopReason).toBe("stop");
        expect(message.rawStopReason).toBe(`stop.${native}`);
        expect(message.errorMessage).toBeUndefined();
      }
    });

    it("stays a stop when text came before a failing native reason", async () => {
      const message = await openRouterStop(
        [{ content: "Done.", role: "assistant" }],
        "MALFORMED_RESPONSE"
      );
      expect(message.stopReason).toBe("stop");
      expect(message.rawStopReason).toBe("stop.MALFORMED_RESPONSE");
    });
  });

  it("records the raw finish reason and ignores native_finish_reason off OpenRouter", async () => {
    const binding = fakeBinding(() =>
      sseResponse([
        JSON.stringify({
          choices: [
            {
              delta: { content: "hi", role: "assistant" },
              finish_reason: "stop",
              index: 0,
              native_finish_reason: "MALFORMED_RESPONSE"
            }
          ],
          id: "chatcmpl-vendor",
          object: "chat.completion.chunk"
        }),
        "[DONE]"
      ])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );

    expect(message.stopReason).toBe("stop");
    expect(message.rawStopReason).toBe("stop");
  });

  it("completes a stream that ends with [DONE] and no finish reason", async () => {
    const binding = fakeBinding(() =>
      sseResponse([vendorChunk({ content: "hi", role: "assistant" }), "[DONE]"])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );
    expect(message.stopReason).toBe("stop");
  });

  it("takes the first non-empty reasoning field and no other", async () => {
    // Some endpoints send the same text twice; reading both would double it.
    const binding = fakeBinding(() =>
      sseResponse([
        vendorChunk({ reasoning: "once", reasoning_content: "once" }),
        vendorChunk({ content: "hi" }, "stop"),
        "[DONE]"
      ])
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );
    expect(message.content[0]).toMatchObject({
      thinking: "once",
      thinkingSignature: "reasoning_content"
    });
  });

  it("keeps `reasoning_content` as the signature on Workers AI", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("hi"))
    );
    expect(message.content[0]).toMatchObject({
      thinkingSignature: "reasoning_content",
      type: "thinking"
    });
  });

  /** A complete (non-streamed) body with two parallel tool calls. */
  function parallelToolJson(model: string): Record<string, unknown> {
    return {
      choices: [
        {
          finish_reason: "tool_calls",
          index: 0,
          message: {
            content: null,
            role: "assistant",
            // A complete message carries no `index`: OpenAI's schema has one
            // only on streaming deltas, so array position is the index.
            tool_calls: [
              {
                function: {
                  arguments: '{"city":"London"}',
                  name: "getWeather"
                },
                id: "call_a",
                type: "function"
              },
              {
                function: { arguments: '{"city":"Paris"}', name: "getWeather" },
                id: "call_b",
                type: "function"
              }
            ]
          }
        }
      ],
      id: "chatcmpl-parallel",
      model,
      object: "chat.completion",
      usage: { completion_tokens: 5, prompt_tokens: 10, total_tokens: 15 }
    };
  }

  it("keeps parallel tool calls apart in a vendor's JSON body", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(parallelToolJson("openai/gpt-oss-20b"))
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("weather?"))
    );

    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toEqual([
      {
        arguments: { city: "London" },
        id: "call_a",
        name: "getWeather",
        type: "toolCall"
      },
      {
        arguments: { city: "Paris" },
        id: "call_b",
        name: "getWeather",
        type: "toolCall"
      }
    ]);
    expect(events.filter((e) => e.type === "toolcall_start")).toHaveLength(2);
    expect(events.filter((e) => e.type === "toolcall_end")).toHaveLength(2);
  });

  it("keeps them apart in the Workers AI twin of that body", async () => {
    const binding = fakeBinding(() => jsonResponse(parallelToolJson(MODEL)));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("weather?"))
    );
    expect(message.content.map((part) => part.type)).toEqual([
      "toolCall",
      "toolCall"
    ]);
    expect(message.content[1]).toMatchObject({
      arguments: { city: "Paris" },
      id: "call_b"
    });
  });
});

describe("pi-ai: cached input on the chat-completions wire", () => {
  /** A DeepSeek-shaped final chunk: cache hits under its own field name. */
  function usageBody(usage: Record<string, unknown>): Record<string, unknown> {
    return {
      choices: [
        {
          finish_reason: "stop",
          index: 0,
          message: { content: "Hi!", role: "assistant" }
        }
      ],
      id: "chatcmpl-cache",
      model: "openai/gpt-oss-20b",
      object: "chat.completion",
      usage
    };
  }

  it("counts DeepSeek's `prompt_cache_hit_tokens` as cache reads", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        usageBody({
          completion_tokens: 10,
          prompt_cache_hit_tokens: 900,
          prompt_cache_miss_tokens: 100,
          prompt_tokens: 1000,
          total_tokens: 1010
        })
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    // The prices are the model's own — a model object brings its metadata.
    const priced: Model<Api> = {
      ...groqModel("openai/gpt-oss-20b"),
      cost: { cacheRead: 0.0028, cacheWrite: 0, input: 0.14, output: 0.28 }
    };
    const message = await ai.complete(ai(priced), userContext("hi"));

    // Cached input is priced as a cache read, not as fresh input.
    expect(message.usage.cacheRead).toBe(900);
    expect(message.usage.input).toBe(100);
    expect(message.usage.cost.input).toBeCloseTo(0.000014, 12);
    expect(message.usage.cost.cacheRead).toBeCloseTo(0.00000252, 12);
  });

  it("reads `cache_write_tokens` out of `prompt_tokens_details`", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        usageBody({
          completion_tokens: 10,
          prompt_tokens: 1000,
          prompt_tokens_details: {
            cache_write_tokens: 200,
            cached_tokens: 300
          },
          total_tokens: 1010
        })
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const message = await ai.complete(
      ai(groqModel("openai/gpt-oss-20b")),
      userContext("hi")
    );

    // pi-ai's rule: writes come out of `input`, never out of `cacheRead`.
    expect(message.usage.cacheRead).toBe(300);
    expect(message.usage.cacheWrite).toBe(200);
    expect(message.usage.input).toBe(500);
  });
});

describe("pi-ai: the vendor's own compat profile decides the body", () => {
  /** A vendor chat-completions model, with the compat profile under test. */
  function vendorModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
    return {
      ...groqModel("openai/gpt-oss-20b"),
      reasoning: true,
      ...overrides
    };
  }

  it("drops the Workers-AI-only knobs on a routed vendor model", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(
        ai(groqModel("openai/gpt-oss-20b"), {
          chatTemplateKwargs: { enable_thinking: false },
          reasoningEffort: null
        }),
        userContext("hi")
      )
    );

    const query = binding.native[0]?.query;
    expect(query).not.toHaveProperty("chat_template_kwargs");
    expect(query).not.toHaveProperty("reasoning_effort");
    const warnings = (
      message.diagnostics?.find((d) => d.type === "cloudflare-compat")
        ?.details as { warnings: { feature: string }[] } | undefined
    )?.warnings;
    expect(warnings?.map((warning) => warning.feature)).toEqual([
      "reasoning-off",
      "chat-template-kwargs"
    ]);
  });

  it("does not send the Workers AI reasoningEffort setting to a vendor model", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(
        ai(vendorModel(), { reasoningEffort: "low" }),
        userContext("hi")
      )
    );
    expect(binding.native[0]?.query).not.toHaveProperty("reasoning_effort");
    const warnings = (
      message.diagnostics?.find((d) => d.type === "cloudflare-compat")
        ?.details as { warnings: { feature: string }[] } | undefined
    )?.warnings;
    expect(warnings?.map((warning) => warning.feature)).toEqual([
      "reasoning-effort"
    ]);
  });

  it("omits reasoning_effort when the model says it is unsupported", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(
        ai(vendorModel({ compat: { supportsReasoningEffort: false } })),
        userContext("hi"),
        { reasoning: "high" }
      )
    );
    expect(binding.native[0]?.query).not.toHaveProperty("reasoning_effort");
  });

  it("remaps the level through the model's own thinkingLevelMap", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(
        ai(vendorModel({ thinkingLevelMap: { xhigh: "max" } })),
        userContext("hi"),
        { reasoning: "xhigh" }
      )
    );
    expect(binding.native[0]?.query.reasoning_effort).toBe("max");
  });

  it("says so when the model asks for a thinking shape this wire does not build", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.streamSimple(
        ai(vendorModel({ compat: { thinkingFormat: "zai" } })),
        userContext("hi"),
        { reasoning: "high" }
      )
    );
    expect(binding.native[0]?.query).not.toHaveProperty("reasoning_effort");
    const warnings = (
      message.diagnostics?.find((d) => d.type === "cloudflare-compat")
        ?.details as { warnings: { feature: string }[] } | undefined
    )?.warnings;
    expect(warnings?.map((warning) => warning.feature)).toEqual([
      "reasoning-effort"
    ]);
  });

  it("still sends the Workers AI knobs on a Workers AI model", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(
        ai(MODEL, { chatTemplateKwargs: { enable_thinking: false } }),
        userContext("hi"),
        { reasoning: "xhigh" }
      )
    );
    // Workers AI's own quirk table declares three levels, so `xhigh` collapses.
    expect(binding.calls[0]?.input.reasoning_effort).toBe("high");
    expect(binding.calls[0]?.input.chat_template_kwargs).toEqual({
      enable_thinking: false
    });
  });
});
