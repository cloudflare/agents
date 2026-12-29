import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import { createCompactFunction, type SessionMessage } from "../../sessions";
import { buildSummaryPrompt } from "../../sessions/compaction-helpers";
import {
  COMPACTION_PREFIX,
  isCompactionMessage
} from "../../sessions/compaction-helpers";

function textMessage(id: string, text: string, role = "user"): SessionMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

/** A conversation long enough to have a compressible middle. */
function conversation(count: number): SessionMessage[] {
  return Array.from({ length: count }, (_, index) =>
    textMessage(
      `m${index}`,
      `turn ${index} ${"body ".repeat(20)}`,
      index % 2 === 0 ? "user" : "assistant"
    )
  );
}

describe("createCompactFunction", () => {
  it("returns null for a conversation with no compressible middle", async () => {
    const compact = createCompactFunction({
      summarize: async () => {
        throw new Error("must not summarize");
      }
    });
    expect(await compact(conversation(5))).toBeNull();
  });

  it("summarizes the middle and protects the head and tail", async () => {
    let prompt = "";
    const compact = createCompactFunction({
      summarize: async (received) => {
        prompt = received;
        return "the summary";
      },
      keepRecentTokens: 1
    });
    const messages = conversation(12);

    const result = await compact(messages);
    expect(result).not.toBeNull();
    // The first three messages stay verbatim, so the range starts at m3.
    expect(result?.fromMessageId).toBe("m3");
    expect(result?.summary).toBe("the summary");
    // At least the last two messages are protected from the range.
    expect(result?.toMessageId).not.toBe("m11");
    expect(prompt).toContain("turn 3");
    expect(prompt).not.toContain("turn 11");
  });

  it("feeds a previous overlay back in and never puts it in the range", async () => {
    let prompt = "";
    const compact = createCompactFunction({
      summarize: async (received) => {
        prompt = received;
        return "second summary";
      },
      keepRecentTokens: 1
    });
    const messages = conversation(12);
    const overlay = textMessage(
      `${COMPACTION_PREFIX}earlier`,
      "previous summary",
      "assistant"
    );
    messages.splice(4, 0, overlay);
    expect(isCompactionMessage(overlay)).toBe(true);

    const result = await compact(messages);
    expect(result?.fromMessageId).not.toContain(COMPACTION_PREFIX);
    expect(result?.toMessageId).not.toContain(COMPACTION_PREFIX);
    expect(prompt).toContain("previous summary");
  });

  it("returns null when the model produces an empty summary", async () => {
    const compact = createCompactFunction({
      summarize: async () => "   ",
      keepRecentTokens: 1
    });
    expect(await compact(conversation(12))).toBeNull();
  });
});

describe("buildSummaryPrompt", () => {
  it("renders structured tool outputs as JSON", () => {
    const prompt = buildSummaryPrompt(
      [
        {
          id: "m1",
          role: "assistant",
          parts: [
            {
              type: "tool-lookup",
              toolCallId: "tc-1",
              toolName: "lookup",
              state: "output-available",
              input: { id: 7 },
              output: { customer: "ACME", amount: 1200 }
            } as UIMessage["parts"][number]
          ]
        }
      ],
      null,
      10_000
    );
    expect(prompt).toContain('Output: {"customer":"ACME","amount":1200}');
    expect(prompt).not.toContain("[object Object]");
  });

  it("doesn't split a surrogate pair when cutting tool input and output", () => {
    const emoji = "\u{1F600}".repeat(400);
    const prompt = buildSummaryPrompt(
      [
        {
          id: "m1",
          role: "assistant",
          parts: [
            {
              type: "tool-lookup",
              toolCallId: "tc-1",
              toolName: "lookup",
              state: "output-available",
              input: emoji,
              output: emoji
            } as UIMessage["parts"][number]
          ]
        }
      ],
      null,
      10_000
    );
    // encodeURIComponent throws on a lone surrogate.
    expect(() => encodeURIComponent(prompt)).not.toThrow();
  });
});
