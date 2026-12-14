import { InvalidToolInputError, NoSuchToolError, streamText, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createToolCallErrorText } from "../stream-errors";

async function errorTexts(toolName: string, input: unknown, onError?: boolean) {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: "stream-start", warnings: [] });
          c.enqueue({
            type: "tool-call",
            toolCallId: "1",
            toolName,
            input: JSON.stringify(input)
          });
          c.enqueue({
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: {
              inputTokens: { total: 1, noCache: 1 },
              outputTokens: { total: 1, text: 1 }
            }
          });
          c.close();
        }
      })
    })
  } as never);
  const result = streamText({
    model,
    prompt: "hi",
    tools: {
      ask: tool({ inputSchema: z.object({ question: z.string() }) })
    },
    onError: () => {}
  });
  const out: string[] = [];
  const reader = result
    .toUIMessageStream(onError ? { onError: createToolCallErrorText() } : {})
    .getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const v = value as { errorText?: string };
    if (v.errorText !== undefined) out.push(v.errorText);
  }
  return out;
}

describe("toolCallErrorText", () => {
  it("shows the model why its tool input was rejected", async () => {
    const texts = await errorTexts("ask", { question: 42 }, true);
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) expect(t).toMatch(/Invalid input for tool ask/);
  });

  it("shows the model an unknown tool name", async () => {
    const texts = await errorTexts("nope", {}, true);
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) expect(t).toMatch(/nope/);
  });

  it("keeps the reason on the output error AI SDK 6 sends", () => {
    // AI SDK 6 passes the error, then only its message for the same call.
    const onError = createToolCallErrorText();
    const invalid = new InvalidToolInputError({
      toolName: "ask",
      toolInput: "{}",
      cause: new Error("question must be a string")
    });
    expect(onError(invalid)).toMatch(/Invalid input for tool ask/);
    expect(onError(invalid.message)).toBe(invalid.message);
    const unknown = new NoSuchToolError({ toolName: "nope" });
    expect(onError(unknown)).toMatch(/nope/);
    expect(onError(unknown.message)).toBe(unknown.message);
  });

  it("masks other errors", () => {
    const onError = createToolCallErrorText();
    expect(onError(new Error("secret"))).toBe("An error occurred.");
    expect(onError("secret")).toBe("An error occurred.");
    // A message is shown only after its own error was.
    expect(onError("Invalid input for tool ask: secret")).toBe(
      "An error occurred."
    );
  });
});
