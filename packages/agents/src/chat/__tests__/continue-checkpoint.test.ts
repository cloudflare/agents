import { convertToModelMessages } from "ai";
import type { ModelMessage, UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
  CONTINUE_CHECKPOINT_MESSAGE_ID,
  CONTINUE_CHECKPOINT_PROMPT,
  endsInAssistantReply,
  ensureValidContinueCheckpoint,
  withContinueCheckpoint,
  withoutContinueCheckpoint
} from "../continue-checkpoint";

const user = (id: string, text: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }]
});
const assistant = (id: string, parts: unknown[]): UIMessage =>
  ({ id, role: "assistant", parts }) as UIMessage;

describe("a continuation's request", () => {
  // One row per kind of cut: what the kept reply ends in decides.
  it.each([
    {
      cut: "in its text",
      parts: [{ type: "step-start" }, { type: "text", text: "One, two" }],
      prompted: true
    },
    {
      cut: "in its reasoning, which was kept",
      parts: [{ type: "reasoning", text: "Let me count" }],
      prompted: true
    },
    {
      cut: "in text after a tool's result",
      parts: [
        { type: "tool-search", toolCallId: "c1", state: "output-available" },
        { type: "step-start" },
        { type: "text", text: "It says" }
      ],
      prompted: true
    },
    {
      cut: "after a tool's result, before the model went on",
      parts: [
        { type: "text", text: "Looking it up." },
        { type: "tool-search", toolCallId: "c1", state: "output-available" }
      ],
      prompted: false
    },
    {
      cut: "inside a tool's input, repaired to an error result",
      parts: [{ type: "tool-search", toolCallId: "c1", state: "output-error" }],
      prompted: false
    },
    {
      cut: "after a dynamic tool's result, with the next step begun",
      parts: [
        { type: "dynamic-tool", toolCallId: "c1", state: "output-available" },
        { type: "step-start" }
      ],
      prompted: false
    },
    {
      cut: "after a tool the provider ran itself, whose result stays in the assistant's message",
      parts: [
        { type: "text", text: "Searching." },
        {
          type: "tool-web_search",
          toolCallId: "c1",
          state: "output-available",
          input: { query: "weather" },
          output: { results: [] },
          providerExecuted: true
        }
      ],
      prompted: true
    },
    { cut: "before it held anything", parts: [], prompted: false }
  ])(
    "ends in the continue prompt when the reply was cut $cut: $prompted",
    ({ parts, prompted }) => {
      const messages = [user("u1", "Count"), assistant("a1", parts)];
      expect(endsInAssistantReply(messages)).toBe(prompted);
      const asked = withContinueCheckpoint(messages);
      if (!prompted) {
        expect(asked).toBe(messages);
        return;
      }
      expect(asked.slice(0, -1)).toEqual(messages);
      expect(asked.at(-1)).toEqual({
        id: CONTINUE_CHECKPOINT_MESSAGE_ID,
        role: "user",
        parts: [{ type: "text", text: CONTINUE_CHECKPOINT_PROMPT }]
      });
    }
  );

  // The rule is about the request the SDK builds: it must agree with the
  // SDK's own conversion on whether that request ends in the assistant.
  it.each([
    { ending: "text", parts: [{ type: "text", text: "One, two" }] },
    { ending: "reasoning", parts: [{ type: "reasoning", text: "Counting" }] },
    {
      ending: "a tool's result",
      parts: [
        { type: "text", text: "Looking it up." },
        {
          type: "tool-search",
          toolCallId: "c1",
          state: "output-available",
          input: { q: "x" },
          output: "found"
        }
      ]
    },
    {
      ending: "a tool's error",
      parts: [
        {
          type: "tool-search",
          toolCallId: "c1",
          state: "output-error",
          input: { q: "x" },
          errorText: "interrupted"
        }
      ]
    },
    {
      ending: "text after a tool's result",
      parts: [
        {
          type: "tool-search",
          toolCallId: "c1",
          state: "output-available",
          input: { q: "x" },
          output: "found"
        },
        { type: "step-start" },
        { type: "text", text: "It says" }
      ]
    },
    {
      ending: "the result of a tool the provider ran",
      parts: [
        { type: "text", text: "Searching." },
        {
          type: "tool-web_search",
          toolCallId: "c1",
          state: "output-available",
          input: { query: "weather" },
          output: { results: [] },
          providerExecuted: true
        }
      ]
    },
    {
      ending: "a dynamic tool's result",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "lookup",
          toolCallId: "c1",
          state: "output-available",
          input: {},
          output: "ok"
        }
      ]
    },
    {
      ending:
        "a provider-run tool in a step that also holds a local tool's result",
      parts: [
        { type: "text", text: "Checking both." },
        {
          type: "tool-search",
          toolCallId: "c1",
          state: "output-available",
          input: { q: "x" },
          output: "found"
        },
        {
          type: "tool-web_search",
          toolCallId: "c2",
          state: "output-available",
          input: { query: "weather" },
          output: { results: [] },
          providerExecuted: true
        }
      ]
    },
    {
      ending: "text in the same step as a local tool's result",
      parts: [
        {
          type: "tool-search",
          toolCallId: "c1",
          state: "output-available",
          input: { q: "x" },
          output: "found"
        },
        { type: "text", text: "It says" }
      ]
    },
    {
      ending: "a provider-run tool in a step after a local tool's step",
      parts: [
        {
          type: "tool-search",
          toolCallId: "c1",
          state: "output-available",
          input: { q: "x" },
          output: "found"
        },
        { type: "step-start" },
        {
          type: "tool-web_search",
          toolCallId: "c2",
          state: "output-available",
          input: { query: "weather" },
          output: { results: [] },
          providerExecuted: true
        }
      ]
    },
    {
      ending: "the result of a dynamic tool the provider ran",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "lookup",
          toolCallId: "c1",
          state: "output-available",
          input: {},
          output: "ok",
          providerExecuted: true
        }
      ]
    }
  ])(
    "agrees with the SDK's conversion for a reply ending in $ending",
    async ({ parts }) => {
      const messages = [user("u1", "Count"), assistant("a1", parts)];
      const converted = await convertToModelMessages(messages);
      expect(endsInAssistantReply(messages)).toBe(
        converted.at(-1)?.role === "assistant"
      );
    }
  );

  it("adds nothing to a request that ends in a user message", () => {
    const messages = [user("u1", "Count")];
    expect(withContinueCheckpoint(messages)).toBe(messages);
    expect(withContinueCheckpoint([])).toEqual([]);
  });

  it("takes the prompt's message out of what is stored or sent, and leaves any other list as it is", () => {
    const messages = [user("u1", "Count"), assistant("a1", [])];
    expect(withoutContinueCheckpoint(messages)).toBe(messages);
    const asked = [
      ...withContinueCheckpoint([
        user("u1", "Count"),
        assistant("a1", [{ type: "text", text: "One" }])
      ])
    ];
    expect(withoutContinueCheckpoint(asked).map((m) => m.id)).toEqual([
      "u1",
      "a1"
    ]);
  });

  it("ends model messages that end in an assistant message in the same prompt", () => {
    const partial: ModelMessage[] = [
      { role: "user", content: "Count" },
      { role: "assistant", content: "One, two" }
    ];
    expect(ensureValidContinueCheckpoint(partial)).toEqual([
      ...partial,
      { role: "user", content: CONTINUE_CHECKPOINT_PROMPT }
    ]);
    const question: ModelMessage[] = [{ role: "user", content: "Count" }];
    expect(ensureValidContinueCheckpoint(question)).toBe(question);
    expect(ensureValidContinueCheckpoint([])).toEqual([]);
  });
});
