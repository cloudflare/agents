import { streamText, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toolCallErrorText } from "../stream-errors";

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
    .toUIMessageStream(onError ? { onError: toolCallErrorText } : {})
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

  it("masks other errors", () => {
    expect(toolCallErrorText(new Error("secret"))).toBe("An error occurred.");
    expect(toolCallErrorText("secret")).toBe("An error occurred.");
  });
});
