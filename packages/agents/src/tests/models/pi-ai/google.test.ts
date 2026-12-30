/**
 * Gemini through `agents/models/pi-ai`: `google/<id>` catalog models on
 * `/run` in Google's Generate Content format, Google model objects on AI
 * Gateway's provider-native `google-ai-studio` path, and fallback across
 * wires both ways. pi-ai's own Google implementation builds every body and
 * reads every answer, so a function call's thought signature goes back with
 * its result.
 */
import type {
  Api,
  AssistantMessage,
  Context,
  Model
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAI } from "../../../models/pi-ai";
import {
  type AnyCall,
  WEATHER_TOOL_PARAMETERS,
  anthropicModel,
  anthropicTextEvents,
  anthropicToolEvents,
  asAi,
  billingError,
  collectEvents,
  fakeBinding,
  field,
  googleModel,
  jsonResponse,
  sseEventResponse,
  sseResponse,
  userContext,
  workersAITextStream
} from "./helpers";

const encoder = new TextEncoder();

/** A thought signature: opaque, but base64, as pi-ai checks before replaying one. */
const SIGNATURE = "c2lnbmF0dXJlLTE=";

const USAGE = {
  candidatesTokenCount: 3,
  promptTokenCount: 10,
  thoughtsTokenCount: 5,
  totalTokenCount: 18
};

/** A whole Generate Content answer with one text part. */
function geminiText(text = "Hi there"): Record<string, unknown> {
  return {
    candidates: [
      {
        content: { parts: [{ text }], role: "model" },
        finishReason: "STOP",
        index: 0
      }
    ],
    modelVersion: "gemini-4-neon",
    responseId: "resp-1",
    usageMetadata: USAGE
  };
}

/** A streamed piece of text, before the one that finishes the answer. */
function geminiTextDelta(text: string): Record<string, unknown> {
  return {
    candidates: [{ content: { parts: [{ text }], role: "model" }, index: 0 }],
    responseId: "resp-1"
  };
}

/** One Generate Content event, framed as Vertex frames it: `\r\n\r\n`. */
function geminiEvent(answer: Record<string, unknown>): string {
  return `data: ${JSON.stringify(answer)}\r\n\r\n`;
}

/** A streamed answer: a thought summary, then the text. */
function geminiThinkingStream(): string[] {
  return [
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ text: "Thinking it over", thought: true }],
            role: "model"
          },
          index: 0
        }
      ],
      responseId: "resp-2"
    }),
    JSON.stringify({
      candidates: [
        {
          content: { parts: [{ text: "Hi there" }], role: "model" },
          finishReason: "STOP",
          index: 0
        }
      ],
      responseId: "resp-2",
      usageMetadata: USAGE
    })
  ];
}

/** A function call carrying its thought signature, as Gemini 3+ sends one. */
function geminiToolCall(): Record<string, unknown> {
  return {
    candidates: [
      {
        content: {
          parts: [
            {
              functionCall: {
                args: { city: "London" },
                id: "call-1",
                name: "getWeather"
              },
              thoughtSignature: SIGNATURE
            }
          ],
          role: "model"
        },
        finishReason: "STOP",
        index: 0
      }
    ],
    responseId: "resp-3",
    usageMetadata: USAGE
  };
}

/**
 * A Gemini answer as `/run` gives it: server-sent events when the input asks
 * for a stream, and one whole JSON response when it doesn't.
 */
function geminiRunAnswer(
  call: AnyCall,
  answer: Record<string, unknown>,
  headers: Record<string, string> = {}
): Response {
  return call.kind === "run" && field(call.input, "stream") === true
    ? sseResponse([JSON.stringify(answer)], { headers })
    : jsonResponse(answer, { headers });
}

const WEATHER_TOOL = {
  description: "Get weather",
  name: "getWeather",
  parameters: WEATHER_TOOL_PARAMETERS as never
};

/** The Gemini ids AI Gateway's catalog serves, as its model pages list them. */
const CATALOG_GEMINI_IDS = [
  "google/gemini-2.5-flash",
  "google/gemini-2.5-flash-lite",
  "google/gemini-2.5-pro",
  "google/gemini-3-flash",
  "google/gemini-3.1-flash-lite",
  "google/gemini-3.1-pro",
  "google/gemini-3.5-flash",
  "google/gemini-3.5-flash-lite",
  "google/gemini-3.6-flash",
  "google/gemini-3.7-flash",
  "google/gemini-3.8-flash",
  "google/gemini-4-argon",
  "google/gemini-4-carbon",
  "google/gemini-4-hydrogen",
  "google/gemini-4-neon",
  "google/gemini-helium"
];

describe("pi-ai: Gemini ids from pi-ai's Google registry", () => {
  it("resolves google/<id> with pi-ai's own Google metadata", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => jsonResponse({}))) });
    const model = ai("google/gemini-4-neon");
    const entry = googleModel("gemini-4-neon");
    expect(model).toMatchObject({
      api: "google-generative-ai",
      contextWindow: entry.contextWindow,
      id: "google/gemini-4-neon",
      maxTokens: entry.maxTokens,
      provider: "cloudflare",
      reasoning: true
    });
    expect(model.thinkingLevelMap).toEqual(entry.thinkingLevelMap);
    expect(model.input).toEqual(entry.input);
  });

  it("lists the catalog's Gemini ids on the provider, and nothing else of Google's", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => jsonResponse({}))) });
    const ids = ai.provider
      .getModels()
      .map((entry) => entry.id)
      .filter((id) => id.startsWith("google/"));
    expect(ids.sort()).toEqual(CATALOG_GEMINI_IDS);
  });

  it("runs a Gemini id that names no version, such as google/gemini-helium", async () => {
    const binding = fakeBinding(() => jsonResponse(geminiText()));
    const ai = createAI({ binding: asAi(binding) });
    const model = ai("google/gemini-helium");
    const entry = googleModel("gemini-helium");
    expect(model).toMatchObject({
      api: "google-generative-ai",
      compat: entry.compat,
      id: "google/gemini-helium",
      provider: "cloudflare"
    });
    expect(model.thinkingLevelMap).toEqual(entry.thinkingLevelMap);
    await collectEvents(ai.stream(model, userContext("hi")));
    expect(binding.calls[0]?.model).toBe("google/gemini-helium");
    // Rolling aliases and Gemini Robotics stay out of the catalog.
    expect(() => ai("google/gemini-pro-latest")).toThrow(TypeError);
    expect(() => ai("google/gemini-robotics-er-2")).toThrow(TypeError);
    expect(() => ai("google/gemini-robotics-er-2-preview")).toThrow(TypeError);
  });

  it("runs a preview under the catalog's spelling, and refuses Google's", async () => {
    const binding = fakeBinding(() => jsonResponse(geminiText()));
    const ai = createAI({ binding: asAi(binding) });
    expect(() => ai("google/gemini-3.1-pro-preview")).toThrow(TypeError);
    expect(() => ai("google/gemini-flash-latest")).toThrow(TypeError);
    await collectEvents(
      ai.stream(ai("google/gemini-3.1-pro"), userContext("hi"))
    );
    expect(binding.calls[0]?.model).toBe("google/gemini-3.1-pro");
  });
});

describe("pi-ai: Gemini on /run through the binding", () => {
  it("runs the catalog id with Google's Generate Content as the input", async () => {
    const binding = fakeBinding((call) =>
      geminiRunAnswer(call, geminiText(), { "cf-aig-log-id": "log-g" })
    );
    const ai = createAI({
      binding: asAi(binding),
      id: "gw",
      metadata: { team: "a" }
    });
    const { message } = await collectEvents(
      ai.streamSimple(
        ai("google/gemini-4-neon"),
        userContext("hi", "be brief"),
        {
          headers: { "x-request-source": "test" },
          maxTokens: 64,
          metadata: { session: "s-1" }
        }
      )
    );

    expect(binding.native).toHaveLength(0);
    const call = binding.calls[0];
    expect(call?.model).toBe("google/gemini-4-neon");
    expect(field(call?.input, "contents.0")).toEqual({
      parts: [{ text: "hi" }],
      role: "user"
    });
    expect(field(call?.input, "systemInstruction.parts.0.text")).toBe(
      "be brief"
    );
    expect(field(call?.input, "generationConfig.maxOutputTokens")).toBe(64);
    // `/run` names the model; the body carries none.
    expect(field(call?.input, "model")).toBeUndefined();
    // `/run` streams only when the input asks.
    expect(field(call?.input, "stream")).toBe(true);
    expect(call?.options).toMatchObject({
      gateway: { id: "gw", metadata: { session: "s-1", team: "a" } },
      returnRawResponse: true
    });
    // Generate Content has no OpenAI-style endpoint for `/run` to read.
    expect(call?.options.openaiEndpoint).toBeUndefined();
    expect(call?.options.extraHeaders).toMatchObject({
      "x-request-source": "test"
    });

    expect(message.content).toEqual([{ text: "Hi there", type: "text" }]);
    expect(message.stopReason).toBe("stop");
    expect(message.api).toBe("google-generative-ai");
    expect(message.model).toBe("google/gemini-4-neon");
    expect(message.usage.input).toBe(10);
    expect(message.usage.output).toBe(8);
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare")?.details
    ).toMatchObject({
      gateway: "gw",
      logId: "log-g",
      model: "google/gemini-4-neon",
      specifier: "google/gemini-4-neon"
    });
  });

  it("reads a streamed answer as it comes", async () => {
    const binding = fakeBinding((call) =>
      field(call.kind === "run" ? call.input : undefined, "stream") === true
        ? sseResponse(geminiThinkingStream())
        : jsonResponse(geminiText())
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.streamSimple(ai("google/gemini-4-neon"), userContext("hi"), {
        reasoning: "low"
      })
    );
    expect(events.map((event) => event.type)).toContain("thinking_delta");
    expect(message.content).toEqual([
      {
        thinking: "Thinking it over",
        thinkingSignature: undefined,
        type: "thinking"
      },
      { text: "Hi there", type: "text" }
    ]);
  });

  // Every streamed `/run` answer names its run, so the transport reads it
  // through the resume wrapper, which has to split Gemini's `\r\n\r\n`.
  it("passes the first delta on while the stream that names its run is still open", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Never left hanging: a wrapper that holds the event back sees the rest.
    const fallback = setTimeout(release, 2000);
    let released = false;
    void held.then(() => {
      released = true;
    });
    const binding = fakeBinding(() => {
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent++ === 0) {
            controller.enqueue(
              encoder.encode(geminiEvent(geminiTextDelta("Hi")))
            );
            return;
          }
          await held;
          controller.enqueue(encoder.encode(geminiEvent(geminiText(" there"))));
          controller.close();
        }
      });
      return new Response(body, {
        headers: {
          "cf-aig-run-id": "run-1",
          "content-type": "text/event-stream"
        }
      });
    });
    const ai = createAI({ binding: asAi(binding) });
    const stream = ai.streamSimple(
      ai("google/gemini-4-neon"),
      userContext("hi")
    );

    let releasedAtFirstDelta: boolean | undefined;
    for await (const event of stream) {
      if (event.type === "text_delta" && releasedAtFirstDelta === undefined) {
        releasedAtFirstDelta = released;
        release();
      }
    }
    clearTimeout(fallback);
    expect(releasedAtFirstDelta).toBe(false);
    expect((await stream.result()).content).toEqual([
      { text: "Hi there", type: "text" }
    ]);
  });

  it("resumes a dropped stream after the events it already received", async () => {
    const events = [geminiTextDelta("Hi"), geminiText(" there")];
    const binding = fakeBinding((call) => {
      if (call.kind === "native") {
        const from = Number(/from=(\d+)/.exec(call.endpoint)?.[1]);
        return new Response(events.slice(from).map(geminiEvent).join(""), {
          headers: { "content-type": "text/event-stream" }
        });
      }
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ === 0) {
            controller.enqueue(encoder.encode(geminiEvent(events[0] ?? {})));
            return;
          }
          controller.error(new TypeError("Network connection lost."));
        }
      });
      return new Response(body, {
        headers: {
          "cf-aig-run-id": "run-1",
          "content-type": "text/event-stream"
        }
      });
    });
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.streamSimple(ai("google/gemini-4-neon"), userContext("hi"))
    );

    expect(message.content).toEqual([{ text: "Hi there", type: "text" }]);
    expect(
      binding.native.map((call) => `${call.provider}/${call.endpoint}`)
    ).toEqual(["run/run-1/resume?from=1"]);
  });

  it("still reads a whole answer in the REST API's envelope", async () => {
    const binding = fakeBinding(() =>
      jsonResponse({ errors: [], result: geminiText("Wrapped"), success: true })
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai("google/gemini-4-neon"), userContext("hi"))
    );
    expect(message.content).toEqual([{ text: "Wrapped", type: "text" }]);
  });

  it("ends with the gateway's error for a failure envelope, even on a 200", async () => {
    const binding = fakeBinding(() =>
      jsonResponse({ ...billingError() }, { status: 200 })
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai("google/gemini-4-neon"), userContext("hi"))
    );
    expect(events.at(-1)?.type).toBe("error");
    expect(message.errorMessage).toContain("Insufficient balance");
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare-error")
    ).toBeDefined();
  });

  it("ends with the gateway's error when /run refuses the request", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(billingError(), {
        headers: { "cf-aig-log-id": "log-402" },
        status: 402
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai("google/gemini-4-neon"), userContext("hi"))
    );
    expect(message.stopReason).toBe("error");
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare-error")?.details
    ).toMatchObject({ logId: "log-402", status: 402 });
  });

  it("sends the function call back with its thought signature on the next turn", async () => {
    const binding = fakeBinding((call, index) =>
      geminiRunAnswer(
        call,
        index === 0 ? geminiToolCall() : geminiText("Sunny")
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const model = ai("google/gemini-4-neon");
    const question: Context = {
      messages: [{ content: "Weather in London?", role: "user", timestamp: 1 }],
      tools: [WEATHER_TOOL]
    };
    const first = await collectEvents(ai.stream(model, question));
    expect(first.message.stopReason).toBe("toolUse");
    const call = first.message.content[0];
    expect(call).toMatchObject({
      arguments: { city: "London" },
      name: "getWeather",
      thoughtSignature: SIGNATURE,
      type: "toolCall"
    });
    expect(
      field(binding.calls[0]?.input, "tools.0.functionDeclarations.0.name")
    ).toBe("getWeather");

    const second = await collectEvents(
      ai.stream(model, {
        messages: [
          ...question.messages,
          first.message,
          {
            content: [{ text: "Sunny, 21C", type: "text" }],
            isError: false,
            role: "toolResult",
            timestamp: 3,
            toolCallId: call?.type === "toolCall" ? call.id : "",
            toolName: "getWeather"
          }
        ],
        tools: [WEATHER_TOOL]
      })
    );
    expect(second.message.content).toEqual([{ text: "Sunny", type: "text" }]);
    const replayed = field(binding.calls[1]?.input, "contents.1");
    expect(replayed).toMatchObject({
      parts: [
        {
          functionCall: { args: { city: "London" }, name: "getWeather" },
          thoughtSignature: SIGNATURE
        }
      ],
      role: "model"
    });
    expect(
      field(binding.calls[1]?.input, "contents.2.parts.0.functionResponse.name")
    ).toBe("getWeather");
  });

  it("sends an image as inlineData", async () => {
    const binding = fakeBinding(() => jsonResponse(geminiText()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai("google/gemini-4-neon"), {
        messages: [
          {
            content: [
              { text: "What is this?", type: "text" },
              { data: "iVBORw0KGgo=", mimeType: "image/png", type: "image" }
            ],
            role: "user",
            timestamp: 1
          }
        ]
      })
    );
    expect(field(binding.calls[0]?.input, "contents.0.parts.1")).toEqual({
      inlineData: { data: "iVBORw0KGgo=", mimeType: "image/png" }
    });
  });

  it("maps a pi thinking level through the model's own metadata", async () => {
    const binding = fakeBinding(() => jsonResponse(geminiText()));
    const ai = createAI({ binding: asAi(binding) });
    const thinking = (index: number) =>
      field(binding.calls[index]?.input, "generationConfig.thinkingConfig");

    // gemini-4-neon declares xhigh; the catalog spells levels in lowercase.
    await collectEvents(
      ai.streamSimple(ai("google/gemini-4-neon"), userContext("hi"), {
        reasoning: "xhigh"
      })
    );
    expect(thinking(0)).toEqual({
      includeThoughts: true,
      thinkingLevel: "xhigh"
    });

    // gemini-4-argon stops at high, so xhigh is clamped to it.
    await collectEvents(
      ai.streamSimple(ai("google/gemini-4-argon"), userContext("hi"), {
        reasoning: "xhigh"
      })
    );
    expect(thinking(1)).toEqual({
      includeThoughts: true,
      thinkingLevel: "high"
    });

    // Gemini 2.5 takes a token budget, not a level.
    await collectEvents(
      ai.streamSimple(ai("google/gemini-2.5-flash"), userContext("hi"), {
        reasoning: "medium"
      })
    );
    expect(thinking(2)).toEqual({
      includeThoughts: true,
      thinkingBudget: 8192
    });

    // No level asks a model that can turn thinking off to do so.
    await collectEvents(
      ai.streamSimple(ai("google/gemini-2.5-flash"), userContext("hi"))
    );
    expect(thinking(3)).toEqual({ thinkingBudget: 0 });
  });

  it("leaves Gemini 2.5 Pro to think by default when no level is asked", async () => {
    const binding = fakeBinding(() => jsonResponse(geminiText()));
    const ai = createAI({ binding: asAi(binding) });
    const thinking = (index: number) =>
      field(binding.calls[index]?.input, "generationConfig.thinkingConfig");

    // Gemini 2.5 Pro cannot turn thinking off, so pi-ai's zero budget is
    // left out rather than sent for Google to refuse.
    await collectEvents(
      ai.streamSimple(ai("google/gemini-2.5-pro"), userContext("hi"))
    );
    expect(thinking(0)).toBeUndefined();

    // An asked-for level still reaches it as pi-ai's budget.
    await collectEvents(
      ai.streamSimple(ai("google/gemini-2.5-pro"), userContext("hi"), {
        reasoning: "low"
      })
    );
    expect(thinking(1)).toEqual({
      includeThoughts: true,
      thinkingBudget: 2048
    });

    // The provider-native path sends the same body.
    await collectEvents(
      ai.streamSimple(ai(googleModel("gemini-2.5-pro")), userContext("hi"))
    );
    expect(
      field(binding.native[0]?.query, "generationConfig.thinkingConfig")
    ).toBeUndefined();
  });
});

describe("pi-ai: a Google model object on the provider-native path", () => {
  it("sends Google's own request to google-ai-studio, with no Google key", async () => {
    const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
    const ai = createAI({ binding: asAi(binding), id: "gw" });
    const model = getBuiltinModel("google", "gemini-4-neon") as Model<Api>;
    const { message } = await collectEvents(
      ai.streamSimple(ai(model), userContext("hi"), { reasoning: "high" })
    );

    expect(binding.calls).toHaveLength(0);
    const call = binding.native[0];
    expect(call?.gatewayId).toBe("gw");
    expect(call?.provider).toBe("google-ai-studio");
    expect(call?.endpoint).toBe(
      "v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"
    );
    // The gateway holds the key: the SDK's placeholder never leaves.
    expect(Object.keys(call?.headers ?? {})).not.toContain("x-goog-api-key");
    expect(Object.keys(call?.headers ?? {})).not.toContain("authorization");
    expect(field(call?.query, "contents.0.parts.0.text")).toBe("hi");
    expect(
      field(call?.query, "generationConfig.thinkingConfig.includeThoughts")
    ).toBe(true);

    // Google's own identity is kept on the answer.
    expect(message.model).toBe("gemini-4-neon");
    expect(message.provider).toBe("google");
    expect(message.content.at(-1)).toEqual({ text: "Hi there", type: "text" });
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare")?.details
    ).toMatchObject({ model: "gemini-4-neon", provider: "google-ai-studio" });
  });

  it("names a model given by Google's full resource name once", async () => {
    const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
    const ai = createAI({ binding: asAi(binding) });
    const model = {
      ...googleModel("gemini-4-neon"),
      id: "models/gemini-4-neon"
    };
    await collectEvents(ai.stream(ai(model), userContext("hi")));
    expect(binding.native[0]?.endpoint).toBe(
      "v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"
    );
  });

  it("reports Google's own error response with the cloudflare-error diagnostic", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        {
          error: {
            code: 400,
            message: "Function call is missing a thought_signature",
            status: "INVALID_ARGUMENT"
          }
        },
        { headers: { "cf-aig-log-id": "log-400" }, status: 400 }
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(googleModel("gemini-4-neon")), userContext("hi"))
    );
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("thought_signature");
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare-error")?.details
    ).toMatchObject({ logId: "log-400", status: 400 });
  });
});

describe("pi-ai: Gemini retries", () => {
  /** A 429 as AI Gateway or Google sends one, asking for a delay. */
  function rateLimited(headers: Record<string, string>): Response {
    return jsonResponse(
      {
        error: {
          code: 429,
          message: "Resource has been exhausted",
          status: "RESOURCE_EXHAUSTED"
        }
      },
      { headers: { "cf-aig-log-id": "log-429", ...headers }, status: 429 }
    );
  }

  const routes = [
    ["a catalog model on /run", () => "google/gemini-4-neon"],
    [
      "a Google model object on the provider-native path",
      () => googleModel("gemini-4-neon")
    ]
  ] as const;

  for (const [route, model] of routes) {
    it(`refuses a server delay over maxRetryDelayMs for ${route}`, async () => {
      const binding = fakeBinding(() => rateLimited({ "retry-after": "120" }));
      const ai = createAI({ binding: asAi(binding) });
      const { message } = await collectEvents(
        ai.stream(ai(model()), userContext("hi"), {
          maxRetries: 1,
          maxRetryDelayMs: 10
        })
      );
      expect(binding.calls.length + binding.native.length).toBe(1);
      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toContain(
        "Server requested 120s retry delay"
      );
      expect(
        message.diagnostics?.find((d) => d.type === "cloudflare-error")?.details
      ).toMatchObject({ logId: "log-429", status: 429 });
    });

    it(`waits the server's delay, then retries, for ${route}`, async () => {
      const binding = fakeBinding((_call, index) =>
        index === 0
          ? rateLimited({ "retry-after-ms": "1" })
          : sseResponse(geminiThinkingStream())
      );
      const ai = createAI({ binding: asAi(binding) });
      const { message } = await collectEvents(
        ai.stream(ai(model()), userContext("hi"), { maxRetries: 1 })
      );
      expect(binding.calls.length + binding.native.length).toBe(2);
      expect(message.stopReason).toBe("stop");
      expect(message.content.at(-1)).toEqual({
        text: "Hi there",
        type: "text"
      });
    });
  }
});

describe("pi-ai: Gemini with an account id and API token", () => {
  /** What each request the servers below answered carried. */
  const requests: {
    url: string;
    headers: { get(name: string): string | null };
    body: unknown;
  }[] = [];
  // msw's request type is the DOM's, not workerd's, so only what is read.
  const record = async (request: {
    clone(): { json(): Promise<unknown> };
    headers: { get(name: string): string | null };
    url: string;
  }): Promise<void> => {
    requests.push({
      body: await request.clone().json(),
      headers: request.headers,
      url: request.url
    });
  };
  const server = setupServer(
    http.post(
      "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/run",
      async ({ request }) => {
        await record(request);
        return HttpResponse.json({
          errors: [],
          messages: [],
          result: geminiText("Over REST"),
          success: true
        });
      }
    ),
    http.post(
      /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/acct-1\/default\/google-ai-studio\//,
      async ({ request }) => {
        await record(request);
        return new HttpResponse(
          geminiThinkingStream()
            .map((event) => `data: ${event}\r\n\r\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } }
        );
      }
    )
  );
  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterEach(() => {
    requests.length = 0;
    server.resetHandlers();
  });
  afterAll(() => server.close());

  const ACCOUNT = { accountId: "acct-1", apiToken: "token-1" } as const;

  it("posts { model, input } to the REST API's /ai/run, naming the gateway", async () => {
    const ai = createAI({
      ...ACCOUNT,
      gateway: "project-gateway",
      metadata: { team: "a" }
    });
    const { message } = await collectEvents(
      ai.streamSimple(ai("google/gemini-4-neon"), userContext("hi"))
    );
    const request = requests[0];
    expect(request?.headers.get("authorization")).toBe("Bearer token-1");
    expect(request?.headers.get("cf-aig-gateway-id")).toBe("project-gateway");
    expect(JSON.parse(request?.headers.get("cf-aig-metadata") ?? "{}")).toEqual(
      {
        team: "a"
      }
    );
    expect(request?.headers.get("x-goog-api-key")).toBeNull();
    expect(field(request?.body, "model")).toBe("google/gemini-4-neon");
    expect(field(request?.body, "input.contents.0.parts.0.text")).toBe("hi");
    // The REST API's `/ai/run` doesn't stream, so the input doesn't ask.
    expect(field(request?.body, "input.stream")).toBeUndefined();
    expect(message.content).toEqual([{ text: "Over REST", type: "text" }]);
  });

  it("sends the placeholder for a Claude tool call, then Gemini, on the REST API's /ai/run", async () => {
    const ai = createAI({ ...ACCOUNT, gateway: "project-gateway" });
    const claude: AssistantMessage = {
      api: "anthropic-messages",
      content: [
        {
          arguments: { city: "London" },
          id: "toolu_01",
          name: "getWeather",
          type: "toolCall"
        }
      ],
      model: "claude-haiku-4-5",
      provider: "anthropic",
      role: "assistant",
      stopReason: "toolUse",
      timestamp: 2,
      usage: {
        cacheRead: 0,
        cacheWrite: 0,
        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
        input: 0,
        output: 0,
        totalTokens: 0
      }
    };
    const { message } = await collectEvents(
      ai.stream(ai("google/gemini-4-neon"), {
        messages: [
          { content: "Weather in London?", role: "user", timestamp: 1 },
          claude,
          {
            content: [{ text: "Sunny, 21C", type: "text" }],
            isError: false,
            role: "toolResult",
            timestamp: 3,
            toolCallId: "toolu_01",
            toolName: "getWeather"
          }
        ],
        tools: [WEATHER_TOOL]
      })
    );
    expect(message.content).toEqual([{ text: "Over REST", type: "text" }]);
    const body = requests[0]?.body;
    expect(field(body, "model")).toBe("google/gemini-4-neon");
    expect(field(body, "input.contents.1.parts.0.functionCall.name")).toBe(
      "getWeather"
    );
    expect(field(body, "input.contents.1.parts.0.thoughtSignature")).toBe(
      "skip_thought_signature_validator"
    );
  });

  it("sends a Google model object to the provider-native path with the token", async () => {
    const ai = createAI(ACCOUNT);
    const { message } = await collectEvents(
      ai.stream(ai(googleModel("gemini-4-neon")), userContext("hi"))
    );
    const request = requests[0];
    expect(request?.url).toBe(
      "https://gateway.ai.cloudflare.com/v1/acct-1/default/google-ai-studio/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"
    );
    expect(request?.headers.get("cf-aig-authorization")).toBe("Bearer token-1");
    expect(request?.headers.get("x-goog-api-key")).toBeNull();
    expect(message.content.at(-1)).toEqual({ text: "Hi there", type: "text" });
  });
});

describe("pi-ai: fallback between Gemini and the other wires", () => {
  function attempts(message: AssistantMessage): unknown {
    return message.diagnostics?.find((d) => d.type === "cloudflare-fallback")
      ?.details;
  }

  it("falls back from Gemini to an Anthropic model object", async () => {
    const binding = fakeBinding((call) =>
      call.kind === "run"
        ? jsonResponse(billingError(), { status: 402 })
        : sseEventResponse(anthropicTextEvents())
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(
        ai("google/gemini-4-neon", {
          fallback: [anthropicModel("claude-haiku-4-5")]
        }),
        userContext("hi")
      )
    );
    expect(binding.calls[0]?.model).toBe("google/gemini-4-neon");
    expect(binding.native[0]?.provider).toBe("anthropic");
    expect(message.model).toBe("claude-haiku-4-5");
    expect(message.content).toEqual([{ text: "Hi there!", type: "text" }]);
    expect(attempts(message)).toMatchObject({
      attempts: [{ model: "google/gemini-4-neon" }]
    });
  });

  it("falls back from Anthropic to Gemini, named by its catalog id", async () => {
    const binding = fakeBinding((call) =>
      call.kind === "native"
        ? jsonResponse(billingError(), { status: 402 })
        : jsonResponse(geminiText("From Gemini"))
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(
        ai(anthropicModel("claude-haiku-4-5"), {
          fallback: ["google/gemini-4-neon"]
        }),
        userContext("hi")
      )
    );
    expect(binding.calls[0]?.model).toBe("google/gemini-4-neon");
    expect(message.model).toBe("google/gemini-4-neon");
    expect(message.content).toEqual([{ text: "From Gemini", type: "text" }]);
    expect(attempts(message)).toMatchObject({
      attempts: [{ model: "claude-haiku-4-5" }]
    });
  });

  it("falls back from a Google model object to Workers AI", async () => {
    const binding = fakeBinding((call) =>
      call.kind === "native"
        ? jsonResponse(billingError(), { status: 402 })
        : sseResponse(workersAITextStream())
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(
        ai(googleModel("gemini-4-neon"), {
          fallback: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"]
        }),
        userContext("hi")
      )
    );
    expect(binding.native[0]?.provider).toBe("google-ai-studio");
    expect(binding.calls[0]?.model).toBe(
      "@cf/deepseek-ai/deepseek-v4.1-flash-1017"
    );
    expect(message.content).toContainEqual({
      text: "Hello there",
      type: "text"
    });
  });
});

describe("pi-ai: Gemini continues a turn another model's tool calls are in", () => {
  /** Google's documented placeholder for a call with no thought signature. */
  const PLACEHOLDER = "skip_thought_signature_validator";

  const NO_USAGE = {
    cacheRead: 0,
    cacheWrite: 0,
    cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
    input: 0,
    output: 0,
    totalTokens: 0
  };

  const QUESTION = {
    content: "Weather in London?",
    role: "user",
    timestamp: 1
  } as const;

  /** An assistant message of tool calls, as the given model made them. */
  function toolCalls(
    from: Pick<AssistantMessage, "api" | "model" | "provider">,
    calls: { id: string; thoughtSignature?: string }[],
    timestamp = 2
  ): AssistantMessage {
    return {
      ...from,
      content: calls.map(({ id, thoughtSignature }) => ({
        arguments: { city: "London" },
        id,
        name: "getWeather",
        type: "toolCall",
        ...(thoughtSignature === undefined ? {} : { thoughtSignature })
      })),
      role: "assistant",
      stopReason: "toolUse",
      timestamp,
      usage: NO_USAGE
    };
  }

  const CLAUDE = {
    api: "anthropic-messages",
    model: "claude-haiku-4-5",
    provider: "anthropic"
  } as const;

  /** A catalog Gemini model's own message, as pi-ai records it. */
  function catalogGemini(id: string) {
    return {
      api: "google-generative-ai",
      model: `google/${id}`,
      provider: "cloudflare"
    } as const;
  }

  function toolResult(toolCallId: string, timestamp = 3) {
    return {
      content: [{ text: "Sunny, 21C", type: "text" as const }],
      isError: false,
      role: "toolResult" as const,
      timestamp,
      toolCallId,
      toolName: "getWeather"
    };
  }

  /** A Claude tool call and its result, after the user's question. */
  const afterClaude: Context = {
    messages: [
      QUESTION,
      toolCalls(CLAUDE, [{ id: "toolu_01" }]),
      toolResult("toolu_01")
    ],
    tools: [WEATHER_TOOL]
  };

  it("sends the placeholder for a Claude tool call, then Gemini, on /run", async () => {
    const binding = fakeBinding((call) =>
      geminiRunAnswer(call, geminiText("Sunny"))
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai("google/gemini-4-neon"), afterClaude)
    );
    expect(message.stopReason).toBe("stop");
    expect(field(binding.calls[0]?.input, "contents.1")).toEqual({
      parts: [
        {
          functionCall: {
            args: { city: "London" },
            id: "toolu_01",
            name: "getWeather"
          },
          thoughtSignature: PLACEHOLDER
        }
      ],
      role: "model"
    });
    expect(
      field(binding.calls[0]?.input, "contents.2.parts.0.functionResponse.name")
    ).toBe("getWeather");
  });

  it("keeps Gemini's own signature, and sends the placeholder for Claude's call between", async () => {
    const binding = fakeBinding((call, index) =>
      geminiRunAnswer(
        call,
        index === 0 ? geminiToolCall() : geminiText("Sunny")
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const model = ai("google/gemini-4-neon");
    const first = await collectEvents(
      ai.stream(model, { messages: [QUESTION], tools: [WEATHER_TOOL] })
    );
    expect(first.message.stopReason).toBe("toolUse");

    await collectEvents(
      ai.stream(model, {
        messages: [
          QUESTION,
          first.message,
          toolResult("call-1", 3),
          toolCalls(CLAUDE, [{ id: "toolu_02" }], 4),
          toolResult("toolu_02", 5)
        ],
        tools: [WEATHER_TOOL]
      })
    );
    const sent = binding.calls[1]?.input;
    expect(field(sent, "contents.1.role")).toBe("model");
    expect(field(sent, "contents.1.parts.0.thoughtSignature")).toBe(SIGNATURE);
    expect(field(sent, "contents.3.role")).toBe("model");
    expect(field(sent, "contents.3.parts.0.functionCall.id")).toBe("toolu_02");
    expect(field(sent, "contents.3.parts.0.thoughtSignature")).toBe(
      PLACEHOLDER
    );
  });

  it("sends the placeholder after a fallback chain moved from Gemini to Claude mid-turn", async () => {
    const binding = fakeBinding((call, index) => {
      if (index === 0) return geminiRunAnswer(call, geminiToolCall());
      if (index === 1) return jsonResponse(billingError(), { status: 402 });
      if (index === 2) return sseEventResponse(anthropicToolEvents());
      return geminiRunAnswer(call, geminiText("Sunny"));
    });
    const ai = createAI({ binding: asAi(binding) });
    const model = ai("google/gemini-4-neon", {
      fallback: [anthropicModel("claude-haiku-4-5")]
    });
    const messages: Context["messages"] = [QUESTION];

    const first = await collectEvents(
      ai.stream(model, { messages, tools: [WEATHER_TOOL] })
    );
    expect(first.message.model).toBe("google/gemini-4-neon");
    messages.push(first.message, toolResult("call-1", 3));

    // Gemini refuses the next request, so the chain's next leg answers.
    const second = await collectEvents(
      ai.stream(model, { messages, tools: [WEATHER_TOOL] })
    );
    expect(binding.native[0]?.provider).toBe("anthropic");
    expect(second.message.model).toBe("claude-haiku-4-5");
    const claudeCall = second.message.content.find(
      (block) => block.type === "toolCall"
    );
    expect(claudeCall).toBeDefined();
    messages.push(second.message, toolResult(claudeCall?.id ?? "", 5));

    // Back on Gemini, in the same turn.
    const third = await collectEvents(
      ai.stream(model, { messages, tools: [WEATHER_TOOL] })
    );
    expect(third.message.content).toEqual([{ text: "Sunny", type: "text" }]);
    const sent = binding.calls[2]?.input;
    expect(field(sent, "contents.1.parts.0.thoughtSignature")).toBe(SIGNATURE);
    expect(field(sent, "contents.3.parts.0.functionCall.name")).toBe(
      "getWeather"
    );
    expect(field(sent, "contents.3.parts.0.thoughtSignature")).toBe(
      PLACEHOLDER
    );
  });

  it("leaves a Gemini model's own calls to itself as they are, parallel calls included", async () => {
    const binding = fakeBinding((call) =>
      geminiRunAnswer(call, geminiText("Sunny"))
    );
    const ai = createAI({ binding: asAi(binding) });
    const model = ai("google/gemini-4-neon");

    await collectEvents(
      ai.stream(model, {
        messages: [
          QUESTION,
          toolCalls(catalogGemini("gemini-4-neon"), [
            { id: "call-1", thoughtSignature: SIGNATURE }
          ]),
          toolResult("call-1")
        ],
        tools: [WEATHER_TOOL]
      })
    );
    expect(field(binding.calls[0]?.input, "contents.1.parts")).toEqual([
      {
        functionCall: {
          args: { city: "London" },
          id: "call-1",
          name: "getWeather"
        },
        thoughtSignature: SIGNATURE
      }
    ]);
    expect(JSON.stringify(binding.calls[0]?.input)).not.toContain(PLACEHOLDER);

    // With parallel calls Gemini signs only the first; the second stays so.
    await collectEvents(
      ai.stream(model, {
        messages: [
          QUESTION,
          toolCalls(catalogGemini("gemini-4-neon"), [
            { id: "call-1", thoughtSignature: SIGNATURE },
            { id: "call-2" }
          ]),
          toolResult("call-1"),
          toolResult("call-2")
        ],
        tools: [WEATHER_TOOL]
      })
    );
    const parts = field(binding.calls[1]?.input, "contents.1.parts");
    expect(parts).toEqual([
      {
        functionCall: {
          args: { city: "London" },
          id: "call-1",
          name: "getWeather"
        },
        thoughtSignature: SIGNATURE
      },
      {
        functionCall: {
          args: { city: "London" },
          id: "call-2",
          name: "getWeather"
        }
      }
    ]);
    expect(JSON.stringify(binding.calls[1]?.input)).not.toContain(PLACEHOLDER);
  });

  it("sends the placeholder for one Gemini's call replayed to another Gemini", async () => {
    const binding = fakeBinding((call) =>
      geminiRunAnswer(call, geminiText("Sunny"))
    );
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai("google/gemini-4-argon"), {
        messages: [
          QUESTION,
          toolCalls(catalogGemini("gemini-4-neon"), [
            { id: "call-1", thoughtSignature: SIGNATURE }
          ]),
          toolResult("call-1")
        ],
        tools: [WEATHER_TOOL]
      })
    );
    expect(binding.calls[0]?.model).toBe("google/gemini-4-argon");
    // pi-ai drops neon's signature for argon; the placeholder stands in.
    expect(
      field(binding.calls[0]?.input, "contents.1.parts.0.thoughtSignature")
    ).toBe(PLACEHOLDER);
  });

  it("sends the placeholder on the first of another model's parallel calls only", async () => {
    const binding = fakeBinding((call) =>
      geminiRunAnswer(call, geminiText("Sunny"))
    );
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai("google/gemini-4-neon"), {
        messages: [
          QUESTION,
          toolCalls(CLAUDE, [{ id: "toolu_01" }, { id: "toolu_02" }]),
          toolResult("toolu_01"),
          toolResult("toolu_02")
        ],
        tools: [WEATHER_TOOL]
      })
    );
    const sent = binding.calls[0]?.input;
    expect(field(sent, "contents.1.parts.0.thoughtSignature")).toBe(
      PLACEHOLDER
    );
    expect(field(sent, "contents.1.parts.1.functionCall.id")).toBe("toolu_02");
    expect(field(sent, "contents.1.parts.1.thoughtSignature")).toBeUndefined();
  });

  it("sends Gemini 2.5 no placeholder", async () => {
    const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai(googleModel("gemini-2.5-flash")), afterClaude)
    );
    const sent = binding.native[0]?.query;
    expect(binding.native[0]?.provider).toBe("google-ai-studio");
    expect(field(sent, "contents.1.parts.0.functionCall.name")).toBe(
      "getWeather"
    );
    expect(JSON.stringify(sent)).not.toContain(PLACEHOLDER);
  });

  it("sends the placeholder on the provider-native path too", async () => {
    const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
    const ai = createAI({ binding: asAi(binding), id: "gw" });
    const model = getBuiltinModel("google", "gemini-4-neon") as Model<Api>;
    const { message } = await collectEvents(ai.stream(ai(model), afterClaude));
    expect(message.stopReason).toBe("stop");
    expect(binding.calls).toHaveLength(0);
    const call = binding.native[0];
    expect(call?.provider).toBe("google-ai-studio");
    expect(field(call?.query, "contents.1.role")).toBe("model");
    expect(field(call?.query, "contents.1.parts.0.functionCall.name")).toBe(
      "getWeather"
    );
    expect(field(call?.query, "contents.1.parts.0.thoughtSignature")).toBe(
      PLACEHOLDER
    );
  });

  it.each([
    "gemini-pro-latest",
    "gemini-flash-latest",
    "gemini-flash-lite-latest"
  ] as const)(
    "sends the placeholder to Google's rolling alias %s, which serves Gemini 3",
    async (id) => {
      const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
      const ai = createAI({ binding: asAi(binding), id: "gw" });
      const model = getBuiltinModel("google", id) as Model<Api>;
      expect(model.id).toBe(id);
      await collectEvents(ai.stream(ai(model), afterClaude));
      const call = binding.native[0];
      expect(call?.provider).toBe("google-ai-studio");
      expect(field(call?.query, "contents.1.parts.0.thoughtSignature")).toBe(
        PLACEHOLDER
      );
    }
  );

  it.each(["gemini-helium", "gemini-robotics-er-2-preview"] as const)(
    "sends the placeholder to %s, Gemini 3 or later by pi-ai's catalog flags though its id names no version",
    async (id) => {
      const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
      const ai = createAI({ binding: asAi(binding), id: "gw" });
      const model = getBuiltinModel("google", id) as Model<Api>;
      expect(model.id).toBe(id);
      await collectEvents(ai.stream(ai(model), afterClaude));
      const call = binding.native[0];
      expect(field(call?.query, "contents.1.parts.0.thoughtSignature")).toBe(
        PLACEHOLDER
      );
    }
  );

  it("sends the placeholder to a hand-built Gemini 3 model with no flags, by its id", async () => {
    const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
    const ai = createAI({ binding: asAi(binding), id: "gw" });
    const { compat: _flags, ...model } = getBuiltinModel(
      "google",
      "gemini-4-neon"
    ) as Model<Api>;
    await collectEvents(ai.stream(ai(model as Model<Api>), afterClaude));
    expect(
      field(binding.native[0]?.query, "contents.1.parts.0.thoughtSignature")
    ).toBe(PLACEHOLDER);
  });

  it("sends a Gemini model its catalog flags call pre-Gemini 3 no placeholder", async () => {
    const binding = fakeBinding(() => sseResponse(geminiThinkingStream()));
    const ai = createAI({ binding: asAi(binding), id: "gw" });
    const model = {
      ...(getBuiltinModel("google", "gemini-4-neon") as Model<Api>),
      compat: { requiresToolCallId: false }
    } as Model<Api>;
    await collectEvents(ai.stream(ai(model), afterClaude));
    expect(JSON.stringify(binding.native[0]?.query)).not.toContain(PLACEHOLDER);
  });
});
