import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createAI } from "../../../models/pi-ai";
import {
  WEATHER_TOOL_PARAMETERS,
  anthropicModel,
  anthropicTextEvents,
  anthropicToolEvents,
  asAi,
  collectEvents,
  fakeBinding,
  field,
  jsonResponse,
  sseEventResponse,
  userContext
} from "./helpers";

const OPUS = anthropicModel("claude-opus-4-8");
const SONNET = anthropicModel("claude-haiku-4-5");
const CLAUDE_5_6 = anthropicModel("claude-opus-5-6");

/** A weather question with one tool that prefers strict sampling. */
function preferredStrictWeather() {
  return {
    messages: [
      { content: "Weather in London?", role: "user" as const, timestamp: 1 }
    ],
    tools: [
      {
        constrainedSampling: {
          strict: "prefer" as const,
          type: "json_schema" as const
        },
        description: "Get weather",
        name: "getWeather",
        parameters: WEATHER_TOOL_PARAMETERS as never
      }
    ]
  };
}

/**
 * A text reply that names the requested model. pi-ai records a thread only
 * for such a reply: one from another model reads as a fallback, which
 * Anthropic does not store.
 */
function sameModelTextEvents() {
  return anthropicTextEvents().map((event) =>
    event.event === "message_start"
      ? {
          ...event,
          data: {
            type: "message_start",
            message: {
              ...(event.data as { message: object }).message,
              model: SONNET.id
            }
          }
        }
      : event
  );
}

describe("pi-ai: Anthropic Messages over the universal gateway", () => {
  it("sends the vendor's own body to the anthropic provider", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding), id: "gw" });
    await collectEvents(
      ai.streamSimple(ai(SONNET), userContext("hi", "be brief"), {
        maxTokens: 64
      })
    );

    const call = binding.native[0];
    expect(binding.calls).toHaveLength(0);
    expect(call?.gatewayId).toBe("gw");
    expect(call?.provider).toBe("anthropic");
    expect(call?.endpoint).toBe("v1/messages");
    // The gateway holds the key: no vendor credential header is sent.
    expect(call?.headers).toMatchObject({ "anthropic-version": "2023-06-01" });
    expect(Object.keys(call?.headers ?? {})).not.toContain("x-api-key");
    expect(Object.keys(call?.headers ?? {})).not.toContain("authorization");
    // The vendor's own id spelling, untouched.
    expect(field(call?.query, "model")).toBe("claude-haiku-4-5");
    expect(field(call?.query, "stream")).toBe(true);
    expect(field(call?.query, "max_tokens")).toBe(64);
    expect(JSON.stringify(field(call?.query, "system"))).toContain("be brief");
    expect(field(call?.query, "messages.0.role")).toBe("user");
  });

  it("keeps pi-ai's Anthropic message threads through the gateway", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai(SONNET), userContext("hi"), { sessionId: "session-a" })
    );
    // pi-ai threads requests for a model on api.anthropic.com, and this wire
    // leaves that default alone when it routes the model through AI Gateway.
    expect(field(binding.native[0]?.query, "thread")).toEqual({
      type: "create"
    });
  });

  it("sends no thread when the call sets disableContinuation", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai(SONNET), userContext("hi"), {
        sessionId: "session-b",
        disableContinuation: true
      })
    );
    expect(field(binding.native[0]?.query, "thread")).toBeUndefined();
    expect(field(binding.native[0]?.query, "messages.0.role")).toBe("user");
  });

  it("sends no thread when the model's compat turns threads off", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    const unthreaded = {
      ...SONNET,
      compat: { ...SONNET.compat, supportsMessageThreads: false }
    } as Model<Api>;
    await collectEvents(
      ai.stream(ai(unthreaded), userContext("hi"), { sessionId: "session-c" })
    );
    expect(field(binding.native[0]?.query, "thread")).toBeUndefined();
  });

  it("continues pi-ai's Anthropic message thread through the gateway", async () => {
    // pi-ai threads a session on api.anthropic.com: the second turn sends only
    // the new message and points at the last reply. This shows the wire sends
    // what pi-ai built; that AI Gateway forwards the `thread` field and the
    // beta header was checked live, not here.
    const events = sameModelTextEvents();
    const binding = fakeBinding(() => sseEventResponse(events));
    const ai = createAI({ binding: asAi(binding) });
    const first = await collectEvents(
      ai.stream(ai(SONNET), userContext("hi"), { sessionId: "conv-1" })
    );
    await collectEvents(
      ai.stream(
        ai(SONNET),
        {
          messages: [
            { content: "hi", role: "user", timestamp: 1 },
            first.message,
            { content: "and again", role: "user", timestamp: 2 }
          ]
        },
        { sessionId: "conv-1" }
      )
    );

    const [create, next] = binding.native;
    expect(field(create?.query, "thread")).toEqual({ type: "create" });
    expect(field(next?.query, "thread")).toEqual({
      previous_message_id: "msg_011CegXJ2PMnTsENC1z3qbFx",
      type: "continue"
    });
    expect(field(next?.query, "messages")).toHaveLength(1);
    expect(next?.headers?.["anthropic-beta"]).toContain(
      "message-threads-2026-08-12"
    );
  });

  it("resends in full when Anthropic can no longer continue the thread", async () => {
    // Threads expire after a few minutes idle, while pi-ai's thread state
    // outlives the turn. pi-ai resends a rejected continue as a new thread,
    // and only recognises the rejection as the Anthropic SDK's own error.
    const binding = fakeBinding((_call, index) =>
      index === 1
        ? jsonResponse(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "thread not found",
                details: { error_code: "thread_not_found" }
              }
            },
            { status: 400 }
          )
        : sseEventResponse(sameModelTextEvents())
    );
    const ai = createAI({ binding: asAi(binding) });
    const first = await collectEvents(
      ai.stream(ai(SONNET), userContext("hi"), { sessionId: "conv-expired" })
    );
    const second = await collectEvents(
      ai.stream(
        ai(SONNET),
        {
          messages: [
            { content: "hi", role: "user", timestamp: 1 },
            first.message,
            { content: "and again", role: "user", timestamp: 2 }
          ]
        },
        { sessionId: "conv-expired" }
      )
    );

    expect(second.message.stopReason).toBe("stop");
    const [, rejected, resent] = binding.native;
    expect(field(rejected?.query, "thread")).toMatchObject({
      type: "continue"
    });
    expect(field(resent?.query, "thread")).toEqual({ type: "create" });
    expect(field(resent?.query, "messages")).toHaveLength(3);
    expect(second.message.diagnostics?.map((d) => d.type)).toContain(
      "anthropic_thread_fallback"
    );
  });

  it("resends preferred strict tools non-strict when Claude 5.6 refuses a schema keyword", async () => {
    // Claude 5.6 refuses a strict schema with a keyword outside JSON Schema
    // (OpenAPI's `nullable`, `x-order`). pi-ai resends such tools non-strict,
    // and only recognises the refusal as the Anthropic SDK's own error, so
    // the gateway's 400 has to reach the SDK unchanged.
    const binding = fakeBinding((_call, index) =>
      index === 0
        ? jsonResponse(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                message:
                  "tools.getWeather.input_schema: property 'x-order' at '#/properties/city' is not supported, because it is not a JSON Schema keyword. Remove it."
              }
            },
            { status: 400 }
          )
        : sseEventResponse(anthropicTextEvents())
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(CLAUDE_5_6), preferredStrictWeather(), {
        sessionId: "conv-x-order"
      })
    );

    expect(message.stopReason).toBe("stop");
    const [rejected, resent] = binding.native;
    expect(field(rejected?.query, "tools.0.strict")).toBe(true);
    expect(field(resent?.query, "tools.0.strict")).toBeUndefined();
    expect(
      message.diagnostics?.find(
        (d) => d.type === "anthropic_strict_tools_fallback"
      )?.details
    ).toMatchObject({ reason: "strict_tool_schema_unsupported" });
  });

  it("ends Claude 5.6's schema_enforcement_failed as a retryable error, then sends the tools non-strict", async () => {
    const failed = anthropicTextEvents().map((event) =>
      event.event === "message_delta"
        ? {
            ...event,
            data: {
              ...(event.data as object),
              delta: { stop_reason: "schema_enforcement_failed" }
            }
          }
        : event
    );
    const binding = fakeBinding((_call, index) =>
      sseEventResponse(index === 0 ? failed : anthropicTextEvents())
    );
    const ai = createAI({ binding: asAi(binding) });
    const first = await collectEvents(
      ai.stream(ai(CLAUDE_5_6), preferredStrictWeather(), {
        sessionId: "conv-enforcement"
      })
    );
    expect(first.message.stopReason).toBe("error");
    expect(first.message.errorMessage).toContain("schema_enforcement_failed");
    expect(first.message.errorMessage).not.toContain("Unhandled stop reason");

    await collectEvents(
      ai.stream(ai(CLAUDE_5_6), preferredStrictWeather(), {
        sessionId: "conv-enforcement"
      })
    );
    const [failedCall, next] = binding.native;
    expect(field(failedCall?.query, "tools.0.strict")).toBe(true);
    expect(field(next?.query, "tools.0.strict")).toBeUndefined();
  });

  it("parses a text stream in the live event shape", async () => {
    const binding = fakeBinding(() =>
      sseEventResponse(anthropicTextEvents(), {
        headers: { "cf-aig-log-id": "log-a", "cf-aig-trace-id": "trace-a" }
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(SONNET), userContext("hi"))
    );
    expect(events[0]?.type).toBe("start");
    expect(events.at(-1)?.type).toBe("done");
    expect(message.content).toEqual([{ text: "Hi there!", type: "text" }]);
    expect(message.stopReason).toBe("stop");
    // The model's own identity is kept, so a later turn replaying a thinking
    // block is recognised as the same model.
    expect(message.model).toBe("claude-haiku-4-5");
    expect(message.provider).toBe("anthropic");
    expect(message.api).toBe("anthropic-messages");
    expect(message.usage.input).toBe(14);
    expect(message.usage.output).toBe(8);
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare")?.details
    ).toMatchObject({
      gateway: "default",
      logId: "log-a",
      model: "claude-haiku-4-5",
      provider: "anthropic",
      traceId: "trace-a"
    });
  });

  it("parses a streamed tool use and asks for the streaming beta", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicToolEvents()));
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(SONNET), {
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
    const call = binding.native[0];
    expect(field(call?.query, "tools.0.name")).toBe("getWeather");
    expect(field(call?.query, "tools.0.input_schema")).toBeDefined();
    // pi-ai defaults `supportsEagerToolInputStreaming` to true, so a model
    // that does not declare it asks for no fine-grained beta at all.
    expect(call?.headers["anthropic-beta"] ?? "").not.toContain(
      "fine-grained-tool-streaming-2025-05-14"
    );
    expect(message.stopReason).toBe("toolUse");
    expect(message.content[0]).toMatchObject({
      arguments: { city: "London" },
      id: "toolu_0155RDpmUnKdRHZkMrjAqgwL",
      name: "getWeather",
      type: "toolCall"
    });
  });

  it("takes the thinking shape from the model's own compat profile", async () => {
    // opus-4.8 declares `forceAdaptiveThinking`, so pi asks for an effort;
    // haiku-4-5 does not, so pi budgets tokens. Neither rule is ours.
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(ai(OPUS), userContext("hi"), {
        maxTokens: 4096,
        reasoning: "medium"
      })
    );
    await collectEvents(
      ai.streamSimple(ai(SONNET), userContext("hi"), {
        maxTokens: 4096,
        reasoning: "medium"
      })
    );

    const adaptive = binding.native[0]?.query;
    expect(field(adaptive, "thinking.type")).toBe("adaptive");
    expect(field(adaptive, "thinking.budget_tokens")).toBeUndefined();
    // An adaptive model has interleaved thinking built in, and this turn has
    // no tools, so pi asks for no beta at all.
    expect(binding.native[0]?.headers["anthropic-beta"]).toBeUndefined();

    const budgeted = binding.native[1]?.query;
    expect(field(budgeted, "thinking.type")).toBe("enabled");
    expect(field(budgeted, "thinking.budget_tokens")).toBeGreaterThan(0);
    expect(binding.native[1]?.headers["anthropic-beta"]).toContain(
      "interleaved-thinking-2025-05-14"
    );
  });

  it("sends no disabled thinking to a catalog Claude that cannot turn it off", async () => {
    // pi's gateway catalog marks Opus 5.5's "off" unsupported, after
    // Anthropic's own entry; Haiku 5.5 can turn thinking off.
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.streamSimple(ai("anthropic/claude-opus-5.5"), userContext("hi"))
    );
    await collectEvents(
      ai.streamSimple(ai("anthropic/claude-haiku-5.5"), userContext("hi"))
    );
    expect(field(binding.calls[0]?.input, "thinking")).toBeUndefined();
    expect(field(binding.calls[1]?.input, "thinking.type")).toBe("disabled");
  });

  it("replays a thinking block with its signature on the next turn", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.stream(ai(SONNET), {
        messages: [
          { content: "hi", role: "user", timestamp: 1 },
          {
            api: "anthropic-messages",
            content: [
              {
                thinking: "Let me think.",
                thinkingSignature: "sig-1",
                type: "thinking"
              },
              { text: "Hello.", type: "text" }
            ],
            model: "claude-haiku-4-5",
            provider: "anthropic",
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
    const replayed = field(binding.native[0]?.query, "messages.1.content.0");
    expect(replayed).toMatchObject({
      signature: "sig-1",
      thinking: "Let me think.",
      type: "thinking"
    });
  });

  it("terminates with an error event on a gateway error envelope", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        {
          error: [
            {
              code: 2021,
              message:
                "This model is not available via unified billing. Please use BYOK."
            }
          ],
          name: "AiGatewayError",
          success: false
        },
        { headers: { "cf-aig-log-id": "log-402" }, status: 402 }
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const { events, message } = await collectEvents(
      ai.stream(ai(OPUS), userContext("hi"))
    );
    expect(events.at(-1)?.type).toBe("error");
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("unified billing");
    // The gateway's own failure is reported with the typed diagnostic the
    // other two wires attach, not as pi-ai's bare error event.
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare-error")?.details
    ).toMatchObject({ code: "gateway-error", status: 402 });
    // The correlation ids are read off the raw response, before the envelope
    // check throws, so they survive a failure too.
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare")?.details
    ).toMatchObject({ logId: "log-402", provider: "anthropic" });
  });

  it("reports a vendor's own non-2xx with the cloudflare-error diagnostic", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        {
          error: { message: "overloaded", type: "overloaded_error" },
          type: "error"
        },
        { headers: { "cf-aig-log-id": "log-529" }, status: 529 }
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const { message } = await collectEvents(
      ai.stream(ai(SONNET), userContext("hi"))
    );
    expect(message.stopReason).toBe("error");
    expect(
      message.diagnostics?.find((d) => d.type === "cloudflare-error")?.details
    ).toMatchObject({ logId: "log-529", status: 529 });
  });

  it("asks for the fine-grained beta only when the model declares it", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicToolEvents()));
    const ai = createAI({ binding: asAi(binding) });
    const eager: Model<Api> = {
      ...SONNET,
      compat: { supportsEagerToolInputStreaming: false }
    };
    await collectEvents(
      ai.stream(ai(eager), {
        messages: [{ content: "Weather?", role: "user", timestamp: 1 }],
        tools: [
          {
            description: "Get weather",
            name: "getWeather",
            parameters: WEATHER_TOOL_PARAMETERS as never
          }
        ]
      })
    );
    expect(binding.native[0]?.headers["anthropic-beta"]).toContain(
      "fine-grained-tool-streaming-2025-05-14"
    );
  });

  it("honours the caller's `interleavedThinking: false`", async () => {
    const binding = fakeBinding(() => sseEventResponse(anthropicTextEvents()));
    const ai = createAI({ binding: asAi(binding) });
    await collectEvents(
      ai.provider.stream(ai(SONNET), normalizeContext(userContext("hi")), {
        interleavedThinking: false
      })
    );
    expect(binding.native[0]?.headers["anthropic-beta"]).toBeUndefined();
  });
});
