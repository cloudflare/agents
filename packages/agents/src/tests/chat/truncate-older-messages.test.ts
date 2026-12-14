import { describe, expect, it } from "vitest";
import { convertToModelMessages } from "ai";
import type { ModelMessage, ToolModelMessage, UIMessage } from "ai";
import {
  truncateOlderMessages,
  truncateOlderToolResults
} from "../../chat/truncate-older-messages";
import type { SessionMessage } from "../../sessions";
// The options' types come from where the functions are exported: an app
// that types its options imports them from `agents/chat`.
import type { TruncateOptions, TruncateToolResultsOptions } from "../../chat";

type ToolResultOutput = Extract<
  ToolModelMessage["content"][number],
  { type: "tool-result" }
>["output"];

const typedOptions: TruncateOptions = { keepRecent: 2 };
const typedToolOptions: TruncateToolResultsOptions = { keepRecent: 2 };
void typedOptions;
void typedToolOptions;

/**
 * Read-time truncation is a chat concern: it shapes what goes to the model,
 * never what Sessions stores. Sessions itself never truncates content.
 */

function textMessage(id: string, text: string): SessionMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }]
  };
}

function toolMessage(id: string, output: unknown): SessionMessage {
  return {
    id,
    role: "assistant",
    parts: [
      {
        type: "tool-read",
        toolCallId: `tc-${id}`,
        toolName: "read",
        state: "output-available",
        input: { path: "/large.txt" },
        output
      }
    ]
  };
}

function firstOutput(message: SessionMessage): unknown {
  return message.parts[0].output;
}

describe("truncateOlderMessages", () => {
  it("truncates older object tool outputs without changing their shape", () => {
    const largeContent = "x".repeat(1000);
    const messages = [
      toolMessage("old-tool", {
        path: "/large.txt",
        content: largeContent,
        totalLines: 1
      }),
      textMessage("old-user", "next"),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];

    const truncated = truncateOlderMessages(messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });
    const output = firstOutput(truncated[0]);

    expect(output).toMatchObject({
      path: "/large.txt",
      totalLines: 1
    });
    expect(typeof output).toBe("object");
    expect((output as { content: string }).content).toContain("[truncated");
    expect((output as { content: string }).content.length).toBeLessThan(
      largeContent.length
    );
    expect(firstOutput(messages[0])).toMatchObject({ content: largeContent });
  });

  it("preserves truncation context for nested arrays with small budgets", () => {
    const messages = [
      toolMessage("old-tool", {
        a: Array.from({ length: 1000 }, (_, i) => i),
        b: Array.from({ length: 1000 }, (_, i) => i),
        c: Array.from({ length: 1000 }, (_, i) => i),
        d: Array.from({ length: 1000 }, (_, i) => i),
        e: Array.from({ length: 1000 }, (_, i) => i),
        f: Array.from({ length: 1000 }, (_, i) => i),
        g: Array.from({ length: 1000 }, (_, i) => i)
      }),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];

    const truncated = truncateOlderMessages(messages, {
      keepRecent: 2,
      maxToolOutputChars: 500
    });
    const output = firstOutput(truncated[0]) as {
      a: Array<Record<string, unknown> | string>;
    };

    expect(output.a).toHaveLength(1);
    expect(output.a[0]).not.toBe("");
    expect(output.a[0]).toMatchObject({
      __truncated: true,
      __truncatedChars: expect.any(Number)
    });
  });

  it("leaves recent tool outputs intact", () => {
    const recentOutput = {
      path: "/recent.txt",
      content: "y".repeat(1000),
      totalLines: 1
    };
    const messages = [
      textMessage("old-1", "old"),
      textMessage("old-2", "old"),
      toolMessage("recent-tool", recentOutput)
    ];

    const truncated = truncateOlderMessages(messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });

    expect(firstOutput(truncated[2])).toBe(recentOutput);
  });

  it("keeps string tool outputs as strings", () => {
    const messages = [
      toolMessage("old-tool", "z".repeat(1000)),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];

    const truncated = truncateOlderMessages(messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });
    const output = firstOutput(truncated[0]);

    expect(typeof output).toBe("string");
    expect(output).toContain("[truncated");
  });

  it("never truncates provider-executed tool outputs", () => {
    const providerOutput = [
      { url: "https://a", encryptedContent: "e".repeat(2000) }
    ];
    const old = toolMessage("old-search", providerOutput);
    (old.parts[0] as { providerExecuted?: boolean }).providerExecuted = true;
    const messages = [
      old,
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];

    const truncated = truncateOlderMessages(messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });

    expect(firstOutput(truncated[0])).toBe(providerOutput);
  });

  it("leaves tool outputs intact when toolOutputs is false", () => {
    const output = { content: "x".repeat(1000) };
    const messages = [
      toolMessage("old-tool", output),
      textMessage("old-user", "q".repeat(200)),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];

    const truncated = truncateOlderMessages(messages, {
      keepRecent: 2,
      maxToolOutputChars: 100,
      maxTextChars: 100,
      toolOutputs: false
    });

    expect(firstOutput(truncated[0])).toBe(output);
    expect((truncated[1].parts[0] as { text: string }).text).toContain(
      "[truncated"
    );
  });
});

describe("truncateOlderToolResults", () => {
  function toolResults(
    ...results: Array<[toolCallId: string, output: ToolResultOutput]>
  ): ModelMessage {
    return {
      role: "tool",
      content: results.map(([toolCallId, output]) => ({
        type: "tool-result",
        toolCallId,
        toolName: "read",
        output
      }))
    };
  }

  function outputOf(message: ModelMessage, index = 0): ToolResultOutput {
    const part = (message as ToolModelMessage).content[index];
    if (part.type !== "tool-result") throw new Error("not a tool result");
    return part.output;
  }

  it("truncates converted results of older messages and keeps recent ones", () => {
    const messages = [
      toolMessage("old", {}),
      toolMessage("recent", {}),
      textMessage("recent-user", "hi")
    ];
    const oldJson: ToolResultOutput = {
      type: "json",
      value: { rows: "x".repeat(1000) }
    };
    const recentText: ToolResultOutput = {
      type: "text",
      value: "y".repeat(1000)
    };
    const modelMessages = [
      toolResults(["tc-old", oldJson]),
      toolResults(["tc-recent", recentText])
    ];

    const truncated = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });

    const old = outputOf(truncated[0]);
    expect(old.type).toBe("json");
    expect(JSON.stringify(old)).toContain("[truncated");
    expect(outputOf(truncated[1])).toBe(recentText);
    expect(outputOf(modelMessages[0])).toBe(oldJson);
  });

  it("truncates text items of content results and replaces inline media", () => {
    const messages = [
      toolMessage("old", {}),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const media = {
      type: "image-data" as const,
      data: "AAAA",
      mediaType: "image/png"
    };
    const modelMessages = [
      toolResults([
        "tc-old",
        {
          type: "content",
          value: [{ type: "text", text: "z".repeat(1000) }, media]
        }
      ])
    ];

    const [message] = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });

    const output = outputOf(message);
    if (output.type !== "content") throw new Error("expected content");
    const [text, marker] = output.value;
    expect(text.type === "text" && text.text).toContain("[truncated");
    expect(marker).toEqual({
      type: "text",
      text: "[image/png omitted from an older tool result]"
    });
  });

  it("bounds the combined text of a content result by one budget", () => {
    const messages = [
      toolMessage("old", {}),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const media = {
      type: "image-data" as const,
      data: "AAAA",
      mediaType: "image/png"
    };
    const modelMessages = [
      toolResults([
        "tc-old",
        {
          type: "content",
          value: [
            ...Array.from({ length: 10 }, () => ({
              type: "text" as const,
              text: "q".repeat(400)
            })),
            media
          ]
        }
      ])
    ];

    const [message] = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 500
    });

    const output = outputOf(message);
    if (output.type !== "content") throw new Error("expected content");
    const texts = output.value
      .slice(0, -1)
      .flatMap((item) => (item.type === "text" ? [item.text] : []));
    expect(texts.join("").length).toBeLessThanOrEqual(500);
    expect(texts[0]).toBe("q".repeat(400));
    expect(texts[1]).toContain("[truncated");
    expect(output.value.at(-1)).toEqual({
      type: "text",
      text: "[image/png omitted from an older tool result]"
    });
  });

  it("marks text dropped after earlier items fill the budget exactly", () => {
    const messages = [
      toolMessage("old", {}),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const modelMessages = [
      toolResults([
        "tc-old",
        {
          type: "content",
          value: [
            { type: "text", text: "a".repeat(500) },
            { type: "text", text: "error details" }
          ]
        }
      ])
    ];

    const [message] = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 500
    });

    const output = outputOf(message);
    if (output.type !== "content") throw new Error("expected content");
    const texts = output.value.flatMap((item) =>
      item.type === "text" ? [item.text] : []
    );
    expect(texts.join("").length).toBeLessThanOrEqual(500);
    expect(texts.at(-1)).toContain("[truncated");
  });

  it("replaces the bytes of an image-only older result (#2339)", () => {
    const messages = [
      toolMessage("old", {}),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const modelMessages = [
      toolResults([
        "tc-old",
        {
          type: "content",
          value: [
            {
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: "A".repeat(10_000) }
            },
            {
              type: "image-data",
              data: "B".repeat(10_000),
              mediaType: "image/jpeg"
            }
          ]
        }
      ])
    ];

    const [message] = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 500
    });

    const output = outputOf(message);
    if (output.type !== "content") throw new Error("expected content");
    expect(output.value).toEqual([
      { type: "text", text: "[image/png omitted from an older tool result]" },
      { type: "text", text: "[image/jpeg omitted from an older tool result]" }
    ]);
  });

  it("counts and cuts inline text files against the budget (#2339)", () => {
    const messages = [
      toolMessage("old", {}),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const modelMessages = [
      toolResults([
        "tc-old",
        {
          type: "content",
          value: [
            {
              type: "file",
              mediaType: "text/plain",
              data: { type: "text", text: "f".repeat(2000) }
            }
          ]
        }
      ])
    ];

    const [message] = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 500
    });

    const output = outputOf(message);
    if (output.type !== "content") throw new Error("expected content");
    const [file] = output.value;
    if (file.type !== "file" || file.data.type !== "text") {
      throw new Error("expected an inline text file");
    }
    expect(file.mediaType).toBe("text/plain");
    expect(file.data.text.length).toBeLessThanOrEqual(500);
    expect(file.data.text).toContain("[truncated");
  });

  it("shares one budget across text, text files and media markers (#2339)", () => {
    const messages = [
      toolMessage("old", {}),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const linked = {
      type: "file" as const,
      mediaType: "image/png",
      data: { type: "url" as const, url: new URL("https://example.com/a.png") }
    };
    const modelMessages = [
      toolResults([
        "tc-old",
        {
          type: "content",
          value: [
            { type: "text", text: "t".repeat(300) },
            {
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: "A".repeat(10_000) }
            },
            {
              type: "file",
              mediaType: "text/markdown",
              data: { type: "text", text: "m".repeat(300) }
            },
            linked
          ]
        }
      ])
    ];

    const [message] = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 500
    });

    const output = outputOf(message);
    if (output.type !== "content") throw new Error("expected content");
    const [text, marker, file, url] = output.value;
    expect(text).toEqual({ type: "text", text: "t".repeat(300) });
    expect(marker).toEqual({
      type: "text",
      text: "[image/png omitted from an older tool result]"
    });
    if (file.type !== "file" || file.data.type !== "text") {
      throw new Error("expected an inline text file");
    }
    expect(300 + file.data.text.length).toBeLessThanOrEqual(500);
    expect(file.data.text).toContain("[truncated");
    expect(url).toBe(linked);
  });

  it("keeps a recent result whose tool call id repeats an older one (#2339)", () => {
    const messages = [
      toolMessage("dup", {}),
      textMessage("user-2", "again"),
      toolMessage("dup", {}),
      textMessage("recent-user", "hi")
    ];
    const oldText: ToolResultOutput = { type: "text", value: "o".repeat(1000) };
    const recentText: ToolResultOutput = {
      type: "text",
      value: "r".repeat(1000)
    };
    const modelMessages = [
      toolResults(["tc-dup", oldText]),
      toolResults(["tc-dup", recentText])
    ];

    const truncated = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });

    expect(JSON.stringify(outputOf(truncated[0]))).toContain("[truncated");
    expect(outputOf(truncated[1])).toBe(recentText);
  });

  it("leaves provider-executed results intact", () => {
    const old = toolMessage("old", {});
    (old.parts[0] as { providerExecuted?: boolean }).providerExecuted = true;
    const messages = [
      old,
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const modelMessages = [
      toolResults(["tc-old", { type: "text", value: "p".repeat(1000) }])
    ];

    expect(
      truncateOlderToolResults(modelMessages, messages, {
        keepRecent: 2,
        maxToolOutputChars: 100
      })
    ).toBe(modelMessages);
  });

  it("matches a repeated id past a provider-executed result", async () => {
    const provider = toolMessage("dup", "p".repeat(2000));
    (provider.parts[0] as { providerExecuted?: boolean }).providerExecuted =
      true;
    const messages = [
      provider,
      textMessage("user-2", "again"),
      toolMessage("dup", "o".repeat(2000)),
      textMessage("recent-1", "recent one"),
      textMessage("recent-2", "recent two")
    ];
    const modelMessages = await convertToModelMessages(messages as UIMessage[]);

    const truncated = truncateOlderToolResults(modelMessages, messages, {
      keepRecent: 2,
      maxToolOutputChars: 100
    });

    const results = truncated.flatMap((message) =>
      typeof message.content === "string"
        ? []
        : message.content.flatMap((part) =>
            part.type === "tool-result"
              ? [{ role: message.role, output: JSON.stringify(part.output) }]
              : []
          )
    );
    expect(results).toHaveLength(2);
    expect(results[0].role).toBe("assistant");
    expect(results[0].output).toContain("p".repeat(2000));
    expect(results[1].role).toBe("tool");
    expect(results[1].output).toContain("[truncated");
  });
});

const isWellFormed = (s: string) =>
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(
    s
  );

describe("surrogate pairs", () => {
  it("truncateOlderMessages keeps text well-formed", () => {
    const msgs = [textMessage("m1", "a" + "😀".repeat(10))];
    const cut = truncateOlderMessages(msgs, {
      keepRecent: 0,
      maxTextChars: 2
    });
    const part = cut[0].parts[0] as { text: string };
    expect(isWellFormed(part.text)).toBe(true);
  });

  it("truncateOlderToolResults keeps output well-formed", () => {
    const uiMsgs = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "q" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-t",
            toolCallId: "tc1",
            state: "output-available",
            input: {},
            output: "ok"
          }
        ]
      }
    ] as unknown as UIMessage[];
    const modelMsgs = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc1",
            toolName: "t",
            output: { type: "text", value: "a" + "😀".repeat(60) }
          }
        ]
      }
    ] as unknown as ModelMessage[];
    const cut = truncateOlderToolResults(modelMsgs, uiMsgs, {
      keepRecent: 0,
      maxToolOutputChars: 41
    });
    const out = (cut[0] as ToolModelMessage).content[0] as {
      output: { value: string };
    };
    expect(isWellFormed(out.output.value)).toBe(true);
  });
});
