import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createAI } from "../../../models/pi-ai";
import { COMPAT_DIAGNOSTIC } from "../../../models/pi-ai/wires/shared";
import {
  anthropicModel,
  anthropicTextEvents,
  asAi,
  billingError,
  collectEvents,
  fakeBinding,
  jsonResponse,
  field,
  geminiTextStream,
  googleModel,
  groqModel,
  openaiModel,
  responsesTextStream,
  sseEventResponse,
  sseResponse,
  userContext,
  workersAITextStream
} from "./helpers";

/** A model whose host AI Gateway does not serve. */
function unroutedModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    api: "openai-completions",
    baseUrl: "https://api.example.invalid/v1",
    contextWindow: 8192,
    cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
    id: "house-model",
    input: ["text"],
    maxTokens: 1024,
    name: "House",
    provider: "acme",
    reasoning: false,
    ...overrides
  };
}

describe("pi-ai: ids this provider resolves", () => {
  it("resolves a <slug>/<id> id through pi-ai's gateway catalog", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    const model = ai("anthropic/claude-opus-4.8");
    // The registry's metadata, verbatim: the compat profile is why the request
    // below asks for adaptive thinking.
    expect(model.api).toBe("anthropic-messages");
    expect(model.compat).toMatchObject({ forceAdaptiveThinking: true });

    await collectEvents(
      ai.streamSimple(model, userContext("hi"), { reasoning: "medium" })
    );
    const call = binding.calls[0];
    // The catalog id runs on `/run`, in Messages, the model's own format.
    expect(call?.model).toBe("anthropic/claude-opus-4.8");
    expect(call?.options.openaiEndpoint).toBe("/v1/messages");
    expect(field(call?.input, "thinking.type")).toBe("adaptive");
  });

  it("runs an openai catalog id in the Responses format", async () => {
    const binding = fakeBinding(() => sseResponse(responsesTextStream()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(ai.stream(ai("openai/gpt-5.4"), userContext("hi")));
    expect(binding.calls[0]?.model).toBe("openai/gpt-5.4");
    expect(binding.calls[0]?.options.openaiEndpoint).toBe("/v1/responses");
    expect(binding.calls[0]?.input).not.toHaveProperty("model");
  });

  it("refuses an id pi-ai's gateway catalog does not list", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => new Response())) });
    expect(() => ai("anthropic/claude-nope")).toThrow(TypeError);
    expect(() => ai("anthropic/claude-nope")).toThrow(
      /not in pi-ai's Cloudflare AI Gateway catalog/
    );
  });

  it("suggests the catalog's spelling of a vendor-spelled id", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => new Response())) });
    expect(() => ai("anthropic/claude-opus-4-8")).toThrow(
      'Did you mean ai("anthropic/claude-opus-4.8")?'
    );
    expect(() => ai("anthropic/claude-nope")).not.toThrow(/Did you mean/);
  });

  it("refuses a bare vendor id and names the way in", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => new Response())) });
    expect(() => ai("gpt-5-mini")).toThrow(TypeError);
    expect(() => ai("gpt-5-mini")).toThrow(/getBuiltinModel/);
  });

  it("refuses a workers-ai/ prefix and points at the @cf/ id", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => new Response())) });
    expect(() =>
      ai("workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017")
    ).toThrow(/pass its id directly/);
  });
});

describe("pi-ai: catalog models on /run", () => {
  it("runs the catalog id on env.AI.run, in the model's own format", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding), cacheTtl: 60, id: "prod" });
    const { message } = await collectEvents(
      ai.streamSimple(ai("anthropic/claude-opus-4.8"), userContext("hi"))
    );
    const call = binding.calls[0];
    expect(binding.native).toHaveLength(0);
    expect(call?.model).toBe("anthropic/claude-opus-4.8");
    // Messages in, Messages out: `/run` converts nothing, streams included.
    expect(call?.options).toMatchObject({
      gateway: { cacheTtl: 60, id: "prod" },
      openaiEndpoint: "/v1/messages",
      returnRawResponse: true
    });
    // `/run` names the model at the top level; the body carries none.
    expect(call?.input).not.toHaveProperty("model");
    expect(message.content).toEqual([{ text: "Hi there!", type: "text" }]);
  });

  it("sends pi's betas to /run as anthropic-beta for a catalog Claude model", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(ai("anthropic/claude-opus-4.8"), userContext("hi"), {
        onPayload: (payload) => ({
          ...(payload as Record<string, unknown>),
          betas: ["example-beta-2026-01-01", "other-beta-2026-02-02"]
        })
      })
    );
    const call = binding.calls[0];
    // The betas leave the body, as the Anthropic SDK would send them.
    expect(call?.input).not.toHaveProperty("betas");
    expect(call?.options.extraHeaders).toEqual({
      "anthropic-beta": "example-beta-2026-01-01,other-beta-2026-02-02"
    });
  });

  it("sends no anthropic-beta to /run when pi chose no betas", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(ai("anthropic/claude-opus-4.8"), userContext("hi"), {
        onPayload: (payload) => ({
          ...(payload as Record<string, unknown>),
          betas: []
        })
      })
    );
    // The other vendor headers (`anthropic-version`, `accept`, ...) belong to
    // the gateway on `/run`, so nothing is sent.
    expect(binding.calls[0]?.options).not.toHaveProperty("extraHeaders");
  });

  it("sends pi's default betas to /run, and none when the caller nulls the header", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    const model = ai("anthropic/claude-opus-4.5");
    await collectEvents(
      ai.streamSimple(model, userContext("hi"), { reasoning: "medium" })
    );
    // pi headers allow `null` to suppress a default. The null never reaches
    // the transport, but pi-ai reads it from the call options and picks no
    // betas, so there is nothing for `/run` to send.
    await collectEvents(
      ai.streamSimple(model, userContext("hi"), {
        headers: { "anthropic-beta": null },
        reasoning: "medium"
      })
    );
    expect(binding.calls[0]?.options.extraHeaders).toEqual({
      "anthropic-beta": "interleaved-thinking-2025-05-14"
    });
    expect(binding.calls[1]?.input).not.toHaveProperty("betas");
    expect(binding.calls[1]?.options).not.toHaveProperty("extraHeaders");
  });

  it("lets the caller's anthropic-beta header win on /run", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(ai("anthropic/claude-opus-4.8"), userContext("hi"), {
        headers: { "Anthropic-Beta": "caller-beta-2026-03-03" },
        onPayload: (payload) => ({
          ...(payload as Record<string, unknown>),
          betas: ["example-beta-2026-01-01"]
        })
      })
    );
    // Header names compare case-insensitively: one value, the caller's.
    expect(binding.calls[0]?.options.extraHeaders).toEqual({
      "Anthropic-Beta": "caller-beta-2026-03-03"
    });
  });

  it("ends the stream with the gateway's error when /run refuses the model", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        {
          error: [
            {
              code: 2049,
              message:
                "Gateway authentication is required to use unified billing."
            }
          ],
          name: "AiGatewayError",
          success: false
        },
        { status: 403 }
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai("anthropic/claude-opus-4.8"), userContext("hi"))
    );
    expect(events.at(-1)?.type).toBe("error");
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(/Gateway authentication is required/);
  });

  it("puts the gateway options on the call, not in the body", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({
      binding: asAi(binding),
      cacheTtl: 10,
      id: "prod",
      metadata: { app: "test" }
    });
    await collectEvents(
      ai.streamSimple(
        ai("anthropic/claude-opus-4.8", {
          cacheTtl: 60,
          headers: { "x-team": "growth" }
        }),
        userContext("hi"),
        { metadata: { user: "u1" } }
      )
    );
    const call = binding.calls[0];
    expect(call?.options.gateway).toMatchObject({
      cacheTtl: 60,
      id: "prod",
      metadata: { app: "test", user: "u1" }
    });
    expect(call?.options.extraHeaders).toMatchObject({ "x-team": "growth" });
    expect(field(call?.input, "cacheTtl")).toBeUndefined();
  });

  it("fails the stream when AI Gateway serves no provider for the host", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(unroutedModel()), userContext("hi"))
    );
    expect(events.map((e) => e.type)).toEqual(["error"]);
    expect(message.errorMessage).toContain("api.example.invalid");
    expect(binding.native).toHaveLength(0);
  });

  it("names an API it cannot route", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(
        ai(unroutedModel({ api: "bedrock-converse-stream" })),
        userContext("hi")
      )
    );
    expect(events.map((e) => e.type)).toEqual(["error"]);
    expect(message.errorMessage).toContain("bedrock-converse-stream");
  });
});

describe("pi-ai: the endpoint follows the vendor's own base URL", () => {
  it("strips a provider's own path prefix (groq)", async () => {
    const binding = fakeBinding(() => sseResponse(workersAITextStream()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai(groqModel("openai/gpt-oss-20b")), userContext("hi"))
    );
    const call = binding.native[0];
    expect(call?.provider).toBe("groq");
    // `https://api.groq.com/openai/v1/chat/completions` minus groq's own base.
    expect(call?.endpoint).toBe("chat/completions");
  });

  it("keeps `v1/messages` and `v1/responses` for the vendors that use them", async () => {
    const binding = fakeBinding((call) =>
      call.kind === "native" && call.endpoint === "v1/messages"
        ? sseEventResponse(anthropicTextEvents())
        : sseResponse(responsesTextStream())
    );
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai(anthropicModel("claude-haiku-4-5")), userContext("hi"))
    );
    await collectEvents(
      ai.stream(ai(openaiModel("gpt-5.4-mini")), userContext("hi"))
    );
    expect(binding.native.map((call) => call.endpoint)).toEqual([
      "v1/messages",
      "v1/responses"
    ]);
  });
});

describe("pi-ai: a model that lost its symbol tags", () => {
  /** What DO storage or `Agent` state does to a model held in it. */
  const rehydrate = (model: Model<Api>): Model<Api> =>
    JSON.parse(JSON.stringify(model)) as Model<Api>;

  it("still runs under its catalog id after a JSON round-trip", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(rehydrate(ai("anthropic/claude-opus-4.8")), userContext("hi"))
    );
    expect(binding.calls).toHaveLength(1);
    expect(binding.calls[0]?.model).toBe("anthropic/claude-opus-4.8");
    expect(binding.calls[0]?.options.openaiEndpoint).toBe("/v1/messages");
  });

  it("still runs under its catalog id after structuredClone", async () => {
    const binding = fakeBinding(() => sseResponse(responsesTextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(structuredClone(ai("openai/gpt-5.4")), userContext("hi"))
    );
    expect(binding.calls[0]?.model).toBe("openai/gpt-5.4");
    expect(binding.calls[0]?.options.openaiEndpoint).toBe("/v1/responses");
    // The specifier still reaches the diagnostics.
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare")?.details
    ).toMatchObject({ specifier: "openai/gpt-5.4" });
  });

  it("survives a round-trip through the pi-ai Models registry", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    const listed = ai.provider
      .getModels()
      .find((entry) => entry.id === "anthropic/claude-opus-4.8");
    expect(listed).toBeDefined();
    await collectEvents(
      ai.stream(rehydrate(listed as Model<Api>), userContext("hi"))
    );
    expect(binding.calls[0]?.model).toBe("anthropic/claude-opus-4.8");
  });

  it("runs a saved model whose catalog entry pi-ai dropped under its catalog id", async () => {
    // A model saved by an older pi-ai whose catalog listed the id: the same
    // plain fields as a listed entry, under an id the installed catalog lacks.
    const binding = fakeBinding(() => sseResponse(responsesTextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const saved: Model<Api> = {
      ...rehydrate(ai("openai/gpt-5.4-mini")),
      id: "openai/gpt-5-unlisted",
      name: "GPT-5 Unlisted"
    };
    await collectEvents(ai.stream(saved, userContext("hi")));
    expect(binding.native).toHaveLength(0);
    expect(binding.calls).toHaveLength(1);
    expect(binding.calls[0]?.model).toBe("openai/gpt-5-unlisted");
    expect(binding.calls[0]?.options.openaiEndpoint).toBe("/v1/responses");
  });
});

describe("pi-ai: string legs and Workers AI knobs on vendor models", () => {
  it("resolves a string leg like ai(string): Workers AI or registry-known only", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => sseResponse([]))) });
    expect(() =>
      ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
        fallback: ["anthropic/claude-opus-4.8"]
      })
    ).not.toThrow();
    expect(() =>
      ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
        fallback: ["openai/gpt-3.5-turbo"]
      })
    ).toThrow(TypeError);
    expect(() =>
      ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
        fallback: ["gpt-5-mini"]
      })
    ).toThrow(TypeError);
  });

  it("records the Workers AI knobs an Anthropic model cannot take", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.streamSimple(
        ai(anthropicModel("claude-opus-4-8"), {
          chatTemplateKwargs: { enable_thinking: false },
          reasoningEffort: "low"
        }),
        userContext("hi")
      )
    );
    const body = binding.native[0]?.query as Record<string, unknown>;
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("chat_template_kwargs");
    const diagnostic = message.diagnostics?.find(
      (d) => d.type === COMPAT_DIAGNOSTIC
    );
    const details = diagnostic?.details as
      | { warnings: { feature: string }[] }
      | undefined;
    expect(details?.warnings.map((w) => w.feature)).toEqual([
      "reasoning-effort",
      "chat-template-kwargs"
    ]);
  });
});

describe("pi-ai: onResponse sees every response, failures included", () => {
  const wires = [
    ["Anthropic Messages", anthropicModel("claude-haiku-4-5")],
    ["chat completions", groqModel("openai/gpt-oss-20b")],
    ["Responses", openaiModel("gpt-5.4-mini")],
    ["Generate Content", googleModel("gemini-4-neon")]
  ] as const;

  async function reported(
    model: Model<Api> | string,
    answer: () => Response
  ): Promise<{ status: number; headers: Record<string, string> }[]> {
    const binding = fakeBinding(answer);
    const ai = createAI({ binding: asAi(binding) });
    const seen: { status: number; headers: Record<string, string> }[] = [];
    const { message } = await collectEvents(
      ai.stream(ai(model), userContext("hi"), {
        maxRetries: 0,
        onResponse: (response) => {
          seen.push(response);
        }
      })
    );
    expect(message.stopReason).toBe("error");
    return seen;
  }

  for (const [wire, model] of wires) {
    it(`reports the gateway's own failure on the ${wire} wire`, async () => {
      const seen = await reported(model, () =>
        jsonResponse(billingError(), {
          headers: { "cf-aig-log-id": "log-402" },
          status: 402
        })
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        headers: { "cf-aig-log-id": "log-402" },
        status: 402
      });
    });

    it(`reports a vendor's error response once on the ${wire} wire`, async () => {
      const seen = await reported(model, () =>
        jsonResponse(
          { error: { message: "slow down", type: "rate_limit_error" } },
          { headers: { "retry-after": "7" }, status: 429 }
        )
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        headers: { "retry-after": "7" },
        status: 429
      });
    });
  }

  it("reports a success once on every wire", async () => {
    const answers = [
      () => sseEventResponse(anthropicTextEvents()),
      () => sseResponse(workersAITextStream()),
      () => sseResponse(responsesTextStream()),
      () => sseResponse(geminiTextStream())
    ];
    for (const [index, [, model]] of wires.entries()) {
      const binding = fakeBinding(answers[index] ?? (() => new Response()));
      const ai = createAI({ binding: asAi(binding) });
      const statuses: number[] = [];
      await collectEvents(
        ai.stream(ai(model), userContext("hi"), {
          onResponse: (response) => {
            statuses.push(response.status);
          }
        })
      );
      expect(statuses).toEqual([200]);
    }
  });

  // The Anthropic wire hands the response to pi-ai's own implementation,
  // which calls onResponse itself. The Generate Content wire reports it
  // itself, as the other two do: pi-ai's Google implementation does not.
  for (const [wire, model] of [
    ["chat completions", groqModel("openai/gpt-oss-20b")],
    ["Responses", openaiModel("gpt-5.4-mini")],
    ["Generate Content", googleModel("gemini-4-neon")],
    ["catalog /run", "openai/gpt-5.4"],
    ["catalog /run for Gemini", "google/gemini-4-neon"]
  ] as const) {
    it(`cancels the body when onResponse throws on the ${wire} path`, async () => {
      let cancelled = false;
      const binding = fakeBinding(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelled = true;
              }
            }),
            { headers: { "content-type": "text/event-stream" } }
          )
      );
      const ai = createAI({ binding: asAi(binding) });
      const { message } = await collectEvents(
        ai.stream(ai(model), userContext("hi"), {
          maxRetries: 0,
          onResponse: () => {
            throw new Error("rejected by the app");
          }
        })
      );
      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toContain("rejected by the app");
      expect(cancelled).toBe(true);
    });
  }

  const failures = [
    [
      "the gateway's own failure",
      () => jsonResponse(billingError(), { status: 402 })
    ],
    [
      "a vendor's error response",
      () =>
        jsonResponse(
          { error: { message: "slow down", type: "rate_limit_error" } },
          { status: 429 }
        )
    ]
  ] as const;
  for (const [wire, model] of wires) {
    for (const [failure, answer] of failures) {
      it(`aborts when onResponse throws an AbortError on ${failure} on the ${wire} wire`, async () => {
        const binding = fakeBinding(answer);
        const ai = createAI({ binding: asAi(binding) });
        const { message } = await collectEvents(
          ai.stream(ai(model), userContext("hi"), {
            maxRetries: 0,
            onResponse: () => {
              throw new DOMException("Stop", "AbortError");
            }
          })
        );
        expect(message.stopReason).toBe("aborted");
      });
    }
  }

  it("tries no fallback leg once onResponse throws an AbortError", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        { error: { message: "slow down", type: "rate_limit_error" } },
        { status: 429 }
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const model = ai(anthropicModel("claude-haiku-4-5"), {
      fallback: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"]
    });
    const { message } = await collectEvents(
      ai.stream(model, userContext("hi"), {
        maxRetries: 0,
        onResponse: () => {
          throw new DOMException("Stop", "AbortError");
        }
      })
    );
    expect(message.stopReason).toBe("aborted");
    expect(binding.native.map((call) => call.provider)).toEqual(["anthropic"]);
    expect(binding.calls).toHaveLength(0);
  });

  it("reports a /run failure for a catalog model", async () => {
    const seen = await reported("anthropic/claude-opus-4.8", () =>
      jsonResponse(billingError(), { status: 402 })
    );
    expect(seen.map((response) => response.status)).toEqual([402]);
  });

  it("reports a /run failure for a catalog Gemini model", async () => {
    const seen = await reported("google/gemini-4-neon", () =>
      jsonResponse(billingError(), { status: 402 })
    );
    expect(seen.map((response) => response.status)).toEqual([402]);
  });
});
