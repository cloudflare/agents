import { describe, expect, it } from "vitest";
import { createAI } from "../../../models/pi-ai";
import {
  WEATHER_TOOL_PARAMETERS,
  asAi,
  collectEvents,
  fakeBinding,
  field,
  gatewayPadded,
  jsonResponse,
  openaiModel,
  responsesTextStream,
  responsesToolStream,
  sseResponse,
  userContext
} from "./helpers";

const MODEL = openaiModel("gpt-5.4-mini");

describe("pi-ai: OpenAI Responses over the universal gateway", () => {
  it("sends a Responses body to the openai provider", async () => {
    const binding = fakeBinding(() =>
      sseResponse(gatewayPadded(responsesTextStream()))
    );
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(ai(MODEL), userContext("hi", "be brief"), {
        maxTokens: 4,
        reasoning: "low",
        sessionId: "session-1"
      })
    );

    const call = binding.native[0];
    expect(binding.calls).toHaveLength(0);
    expect(call?.provider).toBe("openai");
    expect(call?.endpoint).toBe("v1/responses");
    expect(Object.keys(call?.headers ?? {})).not.toContain("authorization");
    expect(field(call?.query, "model")).toBe("gpt-5.4-mini");
    expect(field(call?.query, "stream")).toBe(true);
    expect(field(call?.query, "store")).toBe(false);
    expect(field(call?.query, "max_output_tokens")).toBe(16);
    expect(field(call?.query, "reasoning")).toEqual({
      effort: "low",
      summary: "auto"
    });
    expect(field(call?.query, "include")).toEqual([
      "reasoning.encrypted_content"
    ]);
    expect(field(call?.query, "prompt_cache_key")).toBe("session-1");
    expect(field(call?.query, "messages")).toBeUndefined();
    const input = field(call?.query, "input") as unknown[];
    expect(Array.isArray(input)).toBe(true);
    expect(JSON.stringify(input)).toContain("be brief");
    expect(JSON.stringify(input)).toContain('"hi"');
  });

  it("parses a text response through the gateway's padded events", async () => {
    const binding = fakeBinding(() =>
      sseResponse(gatewayPadded(responsesTextStream()), {
        headers: { "cf-aig-run-id": "run-1" }
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("hi"))
    );
    expect(events[0]?.type).toBe("start");
    expect(events.at(-1)?.type).toBe("done");
    expect(message.content).toHaveLength(1);
    expect(message.content[0]).toMatchObject({
      text: "Hi there",
      type: "text"
    });
    expect(message.stopReason).toBe("stop");
    expect(message.usage.output).toBe(5);
    expect(message.model).toBe("gpt-5.4-mini");
    expect(message.provider).toBe("openai");
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare")?.details
    ).toMatchObject({ provider: "openai", runId: "run-1" });
  });

  it("parses a streamed function call", async () => {
    const binding = fakeBinding(() => sseResponse(responsesToolStream()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(MODEL), {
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
    expect(field(binding.native[0]?.query, "tools.0.name")).toBe("getWeather");
    expect(message.stopReason).toBe("toolUse");
    const call = message.content.find((c) => c.type === "toolCall");
    expect(call).toMatchObject({
      arguments: { city: "London" },
      name: "getWeather"
    });
    expect(message.usage.output).toBe(40);
    expect(message.usage.totalTokens).toBe(120);
  });

  it("replays an encrypted reasoning item on the next turn", async () => {
    const binding = fakeBinding(() => sseResponse(responsesTextStream()));
    const ai = createAI({ binding: asAi(binding) });
    const encrypted = JSON.stringify({
      encrypted_content: "gAAAAABqmZk3",
      id: "rs_1",
      summary: [],
      type: "reasoning"
    });
    await collectEvents(
      ai.stream(ai(MODEL), {
        messages: [
          { content: "hi", role: "user", timestamp: 1 },
          {
            api: "openai-responses",
            content: [
              {
                thinking: "",
                thinkingSignature: encrypted,
                type: "thinking"
              },
              { text: "Hello.", type: "text" }
            ],
            model: "gpt-5.4-mini",
            provider: "openai",
            role: "assistant",
            stopReason: "stop",
            timestamp: 2,
            usage: {
              cacheRead: 0,
              cacheWrite: 0,
              cost: {
                cacheRead: 0,
                cacheWrite: 0,
                input: 0,
                output: 0,
                total: 0
              },
              input: 0,
              output: 0,
              totalTokens: 0
            }
          },
          { content: "and again?", role: "user", timestamp: 3 }
        ]
      })
    );
    const input = field(binding.native[0]?.query, "input") as unknown[];
    expect(input).toContainEqual({
      encrypted_content: "gAAAAABqmZk3",
      id: "rs_1",
      summary: [],
      type: "reasoning"
    });
  });

  it("records the replayed reasoning OpenAI withheld from the model", async () => {
    // From GPT-6.2 on, OpenAI drops replayed reasoning that follows an edit
    // of earlier input (after compaction, say) and reports it on the final
    // response. pi-ai's stream processor records it; the gateway path must
    // carry it through next to the `cloudflare` diagnostic.
    const events = responsesTextStream().map((event) => {
      const parsed = JSON.parse(event) as {
        type: string;
        response?: Record<string, unknown>;
      };
      if (parsed.type !== "response.completed") return event;
      parsed.response = {
        ...parsed.response,
        input_transformations: [
          {
            action: "removed",
            id: "rs_1",
            reason: "prefix_mismatch",
            type: "reasoning"
          },
          {
            action: "removed",
            id: "rs_0",
            reason: "turn_boundary",
            type: "reasoning"
          }
        ]
      };
      return JSON.stringify(parsed);
    });
    const binding = fakeBinding(() => sseResponse(gatewayPadded(events)));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("hi"))
    );
    expect(message.stopReason).toBe("stop");
    expect(
      message.diagnostics?.find(
        (d) => d.type === "openai_input_transformations"
      )?.details
    ).toEqual({
      transformations: [
        {
          action: "removed",
          id: "rs_1",
          reason: "prefix_mismatch",
          type: "reasoning"
        }
      ]
    });
    expect(message.diagnostics?.some((d) => d.type === "cloudflare")).toBe(
      true
    );
  });

  it("surfaces the gateway's own error envelope", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        {
          error: [{ code: 2021, message: "Insufficient balance" }],
          name: "AiGatewayError",
          success: false
        },
        { status: 402 }
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(MODEL), userContext("hi"))
    );
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("Insufficient balance");
  });
});

describe("pi-ai: the reasoning level is the model's to decide", () => {
  it("forwards a level the model's own thinkingLevelMap declares", async () => {
    const binding = fakeBinding(() =>
      sseResponse(gatewayPadded(responsesTextStream()))
    );
    const ai = createAI({ binding: asAi(binding) });
    // pi-ai's registry gives `gpt-5.4` `xhigh` and only `gpt-5.6-sol` `max`, so
    // each survives on its own model — because the registry says so, not
    // because of any effort table of ours.
    await collectEvents(
      ai.streamSimple(ai("openai/gpt-5.4"), userContext("hi"), {
        reasoning: "xhigh"
      })
    );
    await collectEvents(
      ai.streamSimple(ai("openai/gpt-5.6-sol"), userContext("hi"), {
        reasoning: "max"
      })
    );
    expect(field(binding.calls[0]?.input, "reasoning.effort")).toBe("xhigh");
    expect(field(binding.calls[1]?.input, "reasoning.effort")).toBe("max");
  });

  it("forwards an explicitly named level unchanged", async () => {
    const binding = fakeBinding(() =>
      sseResponse(gatewayPadded(responsesTextStream()))
    );
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai("openai/gpt-5.4"), userContext("hi"), {
        reasoningEffort: "xhigh"
      } as never)
    );
    expect(field(binding.calls[0]?.input, "reasoning.effort")).toBe("xhigh");
  });

  it("follows the call's level over the Workers AI reasoningEffort setting", async () => {
    const binding = fakeBinding(() =>
      sseResponse(gatewayPadded(responsesTextStream()))
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.streamSimple(
        ai("openai/gpt-5.4", { reasoningEffort: "low" }),
        userContext("hi"),
        { reasoning: "high" }
      )
    );
    expect(field(binding.calls[0]?.input, "reasoning.effort")).toBe("high");
    const warnings = (
      message.diagnostics?.find((d) => d.type === "cloudflare-compat")
        ?.details as { warnings: { feature: string }[] } | undefined
    )?.warnings;
    expect(warnings?.map((warning) => warning.feature)).toContain(
      "reasoning-effort"
    );
  });

  it("omits the effort but keeps reasoning replayable when the model declares `off: null`", async () => {
    const binding = fakeBinding(() =>
      sseResponse(gatewayPadded(responsesTextStream()))
    );
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai(openaiModel("gpt-5.4-pro")), userContext("hi"))
    );
    // `gpt-5.4-pro` declares `thinkingLevelMap: { off: null }`, i.e. it cannot
    // be asked for no reasoning at all.
    const query = binding.native[0]?.query;
    expect(field(query, "reasoning")).toBeUndefined();
    // It still reasons, so its items need their encrypted content for the
    // next turn to replay them with `store: false`.
    expect(field(query, "store")).toBe(false);
    expect(field(query, "include")).toEqual(["reasoning.encrypted_content"]);
  });
});
