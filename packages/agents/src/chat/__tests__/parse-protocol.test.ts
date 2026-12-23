import { describe, it, expect } from "vitest";
import { parseChatRequest, parseProtocolMessage } from "../parse-protocol";
import { CHAT_MESSAGE_TYPES } from "../protocol";

describe("parseProtocolMessage", () => {
  it("returns null for non-JSON input", () => {
    expect(parseProtocolMessage("not json")).toBeNull();
    expect(parseProtocolMessage("")).toBeNull();
    expect(parseProtocolMessage("{broken")).toBeNull();
  });

  it("returns null for JSON without type field", () => {
    expect(parseProtocolMessage(JSON.stringify({ id: "abc" }))).toBeNull();
  });

  it("returns null for unrecognized type", () => {
    expect(
      parseProtocolMessage(JSON.stringify({ type: "unknown_type" }))
    ).toBeNull();
  });

  it("parses chat-request", () => {
    const msg = {
      type: CHAT_MESSAGE_TYPES.USE_CHAT_REQUEST,
      id: "req-1",
      init: { method: "POST", body: '{"messages":[]}' }
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({
      type: "chat-request",
      id: "req-1",
      init: { method: "POST", body: '{"messages":[]}' }
    });
  });

  it("parses chat-request with missing init", () => {
    const msg = {
      type: CHAT_MESSAGE_TYPES.USE_CHAT_REQUEST,
      id: "req-1"
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({
      type: "chat-request",
      id: "req-1",
      init: {}
    });
  });

  it("parses clear", () => {
    const msg = { type: CHAT_MESSAGE_TYPES.CHAT_CLEAR };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({ type: "clear" });
  });

  it("parses a stop from a tab that waits on a continuation", () => {
    const event = parseProtocolMessage(
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.CHAT_REQUEST_CANCEL,
        continuation: true
      })
    );
    expect(event).toEqual({ type: "cancel-continuation" });
  });

  it("parses cancel", () => {
    const msg = {
      type: CHAT_MESSAGE_TYPES.CHAT_REQUEST_CANCEL,
      id: "req-1"
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({ type: "cancel", id: "req-1" });
  });

  it("parses tool-result with all fields", () => {
    const msg = {
      type: CHAT_MESSAGE_TYPES.TOOL_RESULT,
      toolCallId: "tc1",
      toolName: "getWeather",
      output: { temp: 72 },
      state: "output-available",
      errorText: undefined,
      autoContinue: true,
      clientTools: [{ name: "tool1", description: "desc" }]
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({
      type: "tool-result",
      toolCallId: "tc1",
      toolName: "getWeather",
      output: { temp: 72 },
      state: "output-available",
      autoContinue: true,
      clientTools: [{ name: "tool1", description: "desc" }]
    });
  });

  it("parses tool-result with minimal fields", () => {
    const msg = {
      type: CHAT_MESSAGE_TYPES.TOOL_RESULT,
      toolCallId: "tc1",
      output: "result"
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).not.toBeNull();
    expect(event!.type).toBe("tool-result");
    if (event?.type === "tool-result") {
      expect(event.toolCallId).toBe("tc1");
      expect(event.toolName).toBe("");
      expect(event.output).toBe("result");
      expect(event.autoContinue).toBeUndefined();
      expect(event.clientTools).toBeUndefined();
    }
  });

  it("parses tool-approval", () => {
    const msg = {
      type: CHAT_MESSAGE_TYPES.TOOL_APPROVAL,
      toolCallId: "tc1",
      approved: true,
      autoContinue: true
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({
      type: "tool-approval",
      toolCallId: "tc1",
      approved: true,
      autoContinue: true
    });
  });

  it("parses stream-resume-request with optional probe correlation", () => {
    const msg = { type: CHAT_MESSAGE_TYPES.STREAM_RESUME_REQUEST };
    expect(parseProtocolMessage(JSON.stringify(msg))).toEqual({
      type: "stream-resume-request"
    });
    expect(
      parseProtocolMessage(JSON.stringify({ ...msg, probeId: "probe-1" }))
    ).toEqual({ type: "stream-resume-request", probeId: "probe-1" });
  });

  it("parses stream-resume-ack", () => {
    const msg = {
      type: CHAT_MESSAGE_TYPES.STREAM_RESUME_ACK,
      id: "req-1"
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({ type: "stream-resume-ack", id: "req-1" });
  });

  it("parses messages", () => {
    const msgs = [
      { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] }
    ];
    const msg = {
      type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
      messages: msgs
    };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({ type: "messages", messages: msgs });
  });

  it("parses messages with missing messages field", () => {
    const msg = { type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES };
    const event = parseProtocolMessage(JSON.stringify(msg));
    expect(event).toEqual({ type: "messages", messages: [] });
  });

  it("does not parse server-to-client types", () => {
    expect(
      parseProtocolMessage(
        JSON.stringify({ type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE })
      )
    ).toBeNull();
    expect(
      parseProtocolMessage(
        JSON.stringify({ type: CHAT_MESSAGE_TYPES.STREAM_RESUMING })
      )
    ).toBeNull();
    expect(
      parseProtocolMessage(
        JSON.stringify({ type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE })
      )
    ).toBeNull();
    expect(
      parseProtocolMessage(
        JSON.stringify({ type: CHAT_MESSAGE_TYPES.MESSAGE_UPDATED })
      )
    ).toBeNull();
  });
});

describe("parseChatRequest", () => {
  it("splits messages, client tools and trigger from the custom body", () => {
    expect(
      parseChatRequest(
        "r1",
        JSON.stringify({
          messages: [{ id: "u1", role: "user", parts: [] }],
          clientTools: [{ name: "pick" }],
          trigger: "regenerate-message",
          extra: 1
        })
      )
    ).toEqual({
      requestId: "r1",
      trigger: "regenerate-message",
      messages: [{ id: "u1", role: "user", parts: [] }],
      clientTools: [{ name: "pick" }],
      body: { extra: 1 }
    });
  });

  it("defaults the trigger to submit-message", () => {
    const parsed = parseChatRequest("r1", JSON.stringify({ messages: [] }));
    expect(parsed).toMatchObject({
      trigger: "submit-message",
      clientTools: undefined
    });
  });

  it("rejects a missing body, invalid JSON and a body without messages", () => {
    expect(parseChatRequest("r1", undefined)).toEqual({
      requestId: "r1",
      reason: "empty-body"
    });
    expect(parseChatRequest("r1", "")).toMatchObject({ reason: "empty-body" });
    const invalid = parseChatRequest("r1", "{nope");
    expect(invalid).toMatchObject({ reason: "invalid-json" });
    expect("error" in invalid && invalid.error).toBeInstanceOf(SyntaxError);
    expect(parseChatRequest("r1", JSON.stringify({ a: 1 }))).toMatchObject({
      reason: "invalid-messages"
    });
    expect(parseChatRequest("r1", "null")).toMatchObject({
      reason: "invalid-messages"
    });
  });
});
