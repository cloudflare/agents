import { describe, expect, it } from "vitest";
import { stableSpanId } from "../../otlp/otlp";
import {
  type ContentAttributes,
  escapedBytes,
  fitContent as fitContentInto,
  fitPayloads as fitPayloadsInto,
  MAX_SPAN_BYTES,
  type SemconvMessage,
  semconvInput,
  type SpanContent,
  spanBytes,
  type ToolDefinition
} from "../../otlp/content";
import { toolNames } from "../content";

/**
 * The budget these tests fit content into, smaller than `MAX_SPAN_BYTES` so that a few messages
 * are over it and every case stays quick. The last tests check the real budget.
 */
const BUDGET = 55_000;

const fitContent = <M>(
  name: string,
  attributes: Parameters<typeof fitContentInto>[1],
  content: SpanContent<M>
) => fitContentInto(name, attributes, content, BUDGET);

const fitPayloads = (...args: Parameters<typeof fitPayloadsInto>) =>
  fitPayloadsInto(args[0], args[1], args[2], BUDGET);

const text = (role: string, i: number, size: number): SemconvMessage => ({
  role,
  parts: [{ type: "text", content: `${i}:${"é".repeat(size)}` }]
});

const call = (i: number): SemconvMessage => ({
  role: "assistant",
  parts: [
    { type: "tool_call", id: `call_${i}`, name: "lookup", arguments: { i } }
  ]
});

const result = (i: number, size: number): SemconvMessage => ({
  role: "tool",
  parts: [
    { type: "tool_call_response", id: `call_${i}`, response: "x".repeat(size) }
  ]
});

const tools: ToolDefinition[] = [
  {
    type: "function",
    name: "lookup",
    description: "d".repeat(4000),
    parameters: { type: "object" }
  },
  {
    type: "function",
    name: "broken",
    description: "d".repeat(4000),
    parameters: { type: "object" }
  }
];

const span = {
  name: "chat faux-1",
  attributes: { "gen_ai.operation.name": "chat" }
};

/** What step 4 keeps in place of an attribute that can't fit. */
const note = (json: string) =>
  JSON.stringify({
    omitted: "content exceeds trace span limit",
    bytes: new TextEncoder().encode(json).length
  });

/** What the fitted span counts, attributes and content together. */
const fittedBytes = (content: ContentAttributes) =>
  spanBytes(span.name, { ...span.attributes, ...content });

const inputOf = (content: ContentAttributes): SemconvMessage[] =>
  JSON.parse(content["gen_ai.input.messages"] ?? "[]");

const toolsOf = (content: ContentAttributes): ToolDefinition[] =>
  JSON.parse(content["gen_ai.tool.definitions"] ?? "[]");

describe("fitContent", () => {
  it("keeps everything when the span fits", () => {
    const input = [text("user", 0, 10), text("assistant", 1, 10)];

    const fitted = fitContent(span.name, span.attributes, {
      input: semconvInput(input),
      tools,
      instructions: "Be brief."
    });

    expect(inputOf(fitted)).toEqual(input);
    expect(toolsOf(fitted)).toEqual(tools);
    expect(JSON.parse(fitted["gen_ai.system_instructions"] ?? "[]")).toEqual([
      { type: "text", content: "Be brief." }
    ]);
    // Nothing left out, so nothing says so.
    expect(
      fitted["cloudflare.agents.input.messages.omitted_count"]
    ).toBeUndefined();
    expect(
      fitted["cloudflare.agents.tool.definitions.names_only"]
    ).toBeUndefined();
  });

  it("doesn't mark tool definitions that came as names only", () => {
    // As a span without content records them: names whatever the budget.
    const input = Array.from({ length: 10 }, (_, i) =>
      text(i % 2 ? "assistant" : "user", i, 6000)
    );
    const names = tools.map(({ type, name }) => ({ type, name }));

    const fitted = fitContent(span.name, span.attributes, {
      input: semconvInput(input),
      tools: names
    });

    expect(toolsOf(fitted)).toEqual(names);
    expect(
      fitted["cloudflare.agents.tool.definitions.names_only"]
    ).toBeUndefined();
    expect(
      fitted["cloudflare.agents.input.messages.omitted_count"]
    ).toBeGreaterThan(0);
  });

  it("cuts tool definitions to type and name before leaving out any message", () => {
    // Over the budget with full definitions, under it with names.
    const input = Array.from({ length: 4 }, (_, i) =>
      text(i % 2 ? "assistant" : "user", i, 6000)
    );
    const fitted = fitContent(span.name, span.attributes, {
      input: semconvInput(input),
      tools
    });
    expect(toolsOf(fitted)).toEqual([
      { type: "function", name: "lookup" },
      { type: "function", name: "broken" }
    ]);
    expect(inputOf(fitted)).toEqual(input);
    expect(fittedBytes(fitted)).toBeLessThanOrEqual(BUDGET);
    expect(fitted["cloudflare.agents.tool.definitions.names_only"]).toBe(true);
    expect(
      fitted["cloudflare.agents.input.messages.omitted_count"]
    ).toBeUndefined();
  });

  it("then leaves out the oldest messages after the opening one, keeping each tool result with its call", () => {
    const input: SemconvMessage[] = [text("user", 0, 100)];

    for (let i = 1; i <= 40; i++) input.push(call(i), result(i, 3000));
    input.push(text("user", 99, 100));

    const fitted = fitContent(span.name, span.attributes, {
      input: semconvInput(input),
      tools,
      instructions: "Be brief."
    });

    const [opening, ...rest] = inputOf(fitted);
    expect(fittedBytes(fitted)).toBeLessThanOrEqual(BUDGET);
    expect(opening).toEqual(input[0]);
    expect(rest.length).toBeLessThan(input.length - 1);
    // Then the newest messages, contiguous, and starting with a call, never with an orphan result.
    expect(rest).toEqual(input.slice(input.length - rest.length));
    expect(rest[0]?.role).toBe("assistant");
    expect(
      toolsOf(fitted).every((tool) => Object.keys(tool).length === 2)
    ).toBe(true);
    // The gap, where it was: after the opening message.
    expect(fitted["cloudflare.agents.input.messages.omitted_count"]).toBe(
      input.length - 1 - rest.length
    );
    expect(fitted["cloudflare.agents.input.messages.omitted_index"]).toBe(1);
    expect(fitted["cloudflare.agents.tool.definitions.names_only"]).toBe(true);
  });

  it("leaves out the opening message too when it doesn't fit with the newest", () => {
    const input: SemconvMessage[] = [text("user", 0, 20_000)];

    for (let i = 1; i <= 10; i++) input.push(call(i), result(i, 3000));
    input.push(text("user", 99, 10_000));
    const fitted = fitContent(span.name, span.attributes, {
      input: semconvInput(input)
    });
    const kept = inputOf(fitted);
    expect(fittedBytes(fitted)).toBeLessThanOrEqual(BUDGET);
    // As many of the newest as fit without it, not just the newest group.
    expect(kept.length).toBeGreaterThan(1);
    expect(kept).toEqual(input.slice(input.length - kept.length));
    // The gap is at the start.
    expect(fitted["cloudflare.agents.input.messages.omitted_count"]).toBe(
      input.length - kept.length
    );
    expect(fitted["cloudflare.agents.input.messages.omitted_index"]).toBe(0);
  });

  it("keeps the newest group whole, and nothing else, when that fits", () => {
    const input = [text("user", 0, 5000), call(1), result(1, 45_000)];
    const fitted = fitContent(span.name, span.attributes, {
      input: semconvInput(input)
    });
    expect(inputOf(fitted)).toEqual(input.slice(1));
    expect(fitted["cloudflare.agents.input.messages.omitted_count"]).toBe(1);
    expect(fitted["cloudflare.agents.input.messages.omitted_index"]).toBe(0);
    expect(fittedBytes(fitted)).toBeLessThanOrEqual(BUDGET);
  });

  it("replaces what's still over the budget by a note of its size, the largest first", () => {
    const huge = [text("user", 0, 100), call(1), result(1, 80_000)];
    const output = [text("assistant", 2, 70_000)];
    const instructions = "i".repeat(90_000);

    // The newest group alone: its note, and no markers of messages left out of it.
    const newest = fitContent(span.name, span.attributes, {
      input: semconvInput(huge)
    });
    expect(newest["gen_ai.input.messages"]).toBe(
      note(JSON.stringify(huge.slice(1)))
    );
    expect(
      newest["cloudflare.agents.input.messages.omitted_count"]
    ).toBeUndefined();
    expect(
      newest["cloudflare.agents.input.messages.omitted_index"]
    ).toBeUndefined();
    expect(fittedBytes(newest)).toBeLessThanOrEqual(BUDGET);

    // A huge output and huge instructions, beside a short history: each is noted, and the
    // history, which fits once they are, is kept.
    const short = [text("user", 0, 100)];
    const both = fitContent(span.name, span.attributes, {
      input: semconvInput(short),
      output,
      instructions
    });
    expect(inputOf(both)).toEqual(short);
    expect(both["gen_ai.system_instructions"]).toBe(
      note(JSON.stringify([{ type: "text", content: instructions }]))
    );
    expect(both["gen_ai.output.messages"]).toBe(note(JSON.stringify(output)));
    expect(fittedBytes(both)).toBeLessThanOrEqual(BUDGET);

    // All three, with tools: always under the budget.
    const all = fitContent(span.name, span.attributes, {
      input: semconvInput(huge),
      output,
      instructions,
      tools
    });
    expect(fittedBytes(all)).toBeLessThanOrEqual(BUDGET);
    expect(all["gen_ai.input.messages"]).toBe(
      note(JSON.stringify(huge.slice(1)))
    );
    expect(all["gen_ai.tool.definitions"]).toBe(
      JSON.stringify(toolNames(tools))
    );
    expect(all["cloudflare.agents.tool.definitions.names_only"]).toBe(true);
  });

  it("counts a JSON attribute's escaping, as Workers Observability does", () => {
    const quotes = '"'.repeat(1000);
    expect(
      spanBytes("s", { a: quotes }) - spanBytes("s", { a: "x".repeat(1000) })
    ).toBe(1000);
  });

  it("encodes about a span's worth of messages, however long the history", () => {
    const input = Array.from({ length: 50_000 }, (_, i) =>
      text(i % 2 ? "assistant" : "user", i, 500)
    );

    let converted = 0;

    const fitted = fitContent(span.name, span.attributes, {
      input: {
        messages: input,
        convert: (message) => {
          converted++;

          return message;
        }
      }
    });

    const [opening, ...rest] = inputOf(fitted);
    expect(opening).toEqual(input[0]);
    expect(rest).toEqual(input.slice(input.length - rest.length));
    // The gap is said where it was: after the opening message, and everything else not kept.
    expect(fitted["cloudflare.agents.input.messages.omitted_index"]).toBe(1);
    expect(fitted["cloudflare.agents.input.messages.omitted_count"]).toBe(
      input.length - 1 - rest.length
    );
    // Every message is converted once to be counted, and only those read to fit (the opening
    // group and the message after it, and the newest back to the first that doesn't fit, about
    // 55 of these 1 KB messages) a second time, to be encoded.
    expect(converted).toBeLessThan(input.length + 60);
  });

  it("keeps what trying each choice in order, measured whole, would keep", () => {
    // Step 4, the slow way: the largest content attribute noted, and the next, until it fits.
    const noteUntilFits = (content: ContentAttributes): ContentAttributes => {
      const result = { ...content };
      const keys = [
        "gen_ai.input.messages",
        "gen_ai.system_instructions",
        "gen_ai.output.messages",
        "gen_ai.tool.definitions"
      ] as const;

      for (const key of [...keys].sort(
        (a, b) => escapedBytes(result[b] ?? "") - escapedBytes(result[a] ?? "")
      )) {
        if (fittedBytes(result) <= BUDGET) break;

        if (result[key] === undefined) continue;
        result[key] = note(result[key] ?? "");

        if (key === "gen_ai.input.messages") {
          delete result["cloudflare.agents.input.messages.omitted_count"];
          delete result["cloudflare.agents.input.messages.omitted_index"];
        }
      }

      return result;
    };
    // The rules, the slow way: encode everything, and take the first choice whose span fits.
    const reference = (
      input: SemconvMessage[],
      instructions: string,
      offered?: ToolDefinition[]
    ): ContentAttributes => {
      const starts = input.flatMap((m, i) =>
        i === 0 || m.role !== "tool" ? [i] : []
      );
      const headEnd = starts[1] ?? input.length;
      const later = starts.slice(1);

      // A choice: the messages kept, whether the tool definitions are whole, and the run of
      // messages left out, with where it was in what's kept.
      const choice = (
        kept: SemconvMessage[],
        all: boolean,
        omitted: number,
        index: number
      ) => {
        const result: ContentAttributes = {};

        if (kept.length) result["gen_ai.input.messages"] = JSON.stringify(kept);

        if (instructions)
          result["gen_ai.system_instructions"] = JSON.stringify([
            { type: "text", content: instructions }
          ]);

        if (offered?.length)
          result["gen_ai.tool.definitions"] = JSON.stringify(
            all ? offered : offered.map(({ type, name }) => ({ type, name }))
          );

        if (omitted > 0) {
          result["cloudflare.agents.input.messages.omitted_count"] = omitted;
          result["cloudflare.agents.input.messages.omitted_index"] = index;
        }

        if (!all && offered?.length)
          result["cloudflare.agents.tool.definitions.names_only"] = true;

        return result;
      };

      // The markers' room, set aside whenever anything is left out, as `fitContent` does.
      const markers =
        spanBytes("", {
          "cloudflare.agents.input.messages.omitted_count": input.length,
          "cloudflare.agents.input.messages.omitted_index": input.length,
          "cloudflare.agents.tool.definitions.names_only": true
        }) - spanBytes("", {});

      // `fitContent` counts a comma after the last message too: one byte of margin.
      const fits = (a: ContentAttributes, all: boolean) => {
        const content: ContentAttributes = { ...a };
        delete content["cloudflare.agents.input.messages.omitted_count"];
        delete content["cloudflare.agents.input.messages.omitted_index"];
        delete content["cloudflare.agents.tool.definitions.names_only"];
        const bytes =
          spanBytes(span.name, { ...span.attributes, ...content }) + 1;

        return bytes + (all ? 0 : markers) <= BUDGET;
      };

      const everything = choice(input, true, 0, 0);

      if (fits(everything, true)) return everything;

      const choices = [
        ...later.map((from) =>
          choice(
            [...input.slice(0, headEnd), ...input.slice(from)],
            false,
            from - headEnd,
            headEnd
          )
        ),
        ...later.map((from) => choice(input.slice(from), false, from, 0))
      ];

      const newest = later.at(-1);

      return (
        choices.find((c) => fits(c, false)) ??
        noteUntilFits(
          newest === undefined
            ? choice(input, false, 0, 0)
            : choice(input.slice(newest), false, newest, 0)
        )
      );
    };

    // A seeded generator, so a failure is the same on every run.
    let seed = 42;
    const random = () =>
      (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const sizes = [10, 300, 3000, 9000, 20_000];

    for (let n = 0; n < 300; n++) {
      const length = 1 + Math.floor(random() * 40);

      const input: SemconvMessage[] = Array.from({ length }, (_, i) => {
        const size = sizes[Math.floor(random() * sizes.length)] ?? 10;
        const role =
          random() < 0.4 ? "tool" : random() < 0.5 ? "user" : "assistant";

        return role === "tool"
          ? result(i, size)
          : text(role, i, Math.floor(size / 2));
      });

      const instructions =
        random() < 0.5 ? "" : "i".repeat(Math.floor(random() * 30_000));
      const offered = random() < 0.3 ? undefined : tools;

      const fitted = fitContent(span.name, span.attributes, {
        input: semconvInput(input),
        instructions,
        tools: offered
      });

      expect(fitted, `case ${n}`).toEqual(
        reference(input, instructions, offered)
      );
    }
  });

  it("counts the original JSON bytes of a discarded group in either direction", () => {
    const group = [
      call(1),
      result(1, 30_000),
      result(2, 30_000),
      text("tool", 3, 90_000)
    ];
    for (const messages of [group, [text("user", 0, 4), ...group]]) {
      const attrs = fitContent(span.name, span.attributes, {
        input: semconvInput(messages)
      });
      expect(JSON.parse(attrs["gen_ai.input.messages"]!)).toEqual({
        omitted: "content exceeds trace span limit",
        bytes: new TextEncoder().encode(JSON.stringify(group)).length
      });
      expect(
        attrs["cloudflare.agents.input.messages.omitted_count"]
      ).toBeUndefined();
    }
  });

  it("preserves output positions when a tool argument cannot be serialized", () => {
    const invalid: SemconvMessage = {
      role: "assistant",
      parts: [{ type: "tool_call", id: "bad", name: "lookup", arguments: 1n }]
    };
    const valid = text("assistant", 1, 10);
    const attrs = fitContent(span.name, {}, { output: [invalid, valid] });
    expect(JSON.parse(attrs["gen_ai.output.messages"]!)).toEqual([null, valid]);
  });

  it("counts skipped messages without converting their content", () => {
    const messages = Array.from({ length: 100 }, (_, i) =>
      text(i % 2 ? "system" : "user", i, 1000)
    );
    let conversions = 0;
    const fitted = fitContent(span.name, span.attributes, {
      input: {
        messages,
        counts: (m) => m.role !== "system",
        convert: (m) => {
          conversions++;
          return m.role === "system" ? undefined : m;
        }
      }
    });
    expect(conversions).toBeLessThan(messages.length);
    expect(fitted["cloudflare.agents.input.messages.omitted_count"]).toBe(
      50 - inputOf(fitted).length
    );
  });

  it("counts only the messages the host records in what's left out", () => {
    // Every other message is one the host doesn't record, as pi's system messages.
    const input = Array.from({ length: 40 }, (_, i) =>
      text(i % 2 ? "system" : i % 4 ? "assistant" : "user", i, 3000)
    );

    const fitted = fitContent(span.name, span.attributes, {
      input: {
        messages: input,
        convert: (message) => (message.role === "system" ? undefined : message)
      }
    });

    const kept = inputOf(fitted);
    expect(kept.every((message) => message.role !== "system")).toBe(true);
    expect(fitted["cloudflare.agents.input.messages.omitted_count"]).toBe(
      20 - kept.length
    );
  });

  it("leaves out messages the host doesn't convert", () => {
    const input = [
      text("user", 0, 10),
      text("system", 1, 10),
      text("assistant", 2, 10)
    ];

    const fitted = fitContent(span.name, span.attributes, {
      input: {
        messages: input,
        convert: (message) => (message.role === "system" ? undefined : message)
      }
    });

    expect(inputOf(fitted)).toEqual([input[0], input[2]]);
  });
});

describe("escapedBytes", () => {
  const measured = (text: string) =>
    new TextEncoder().encode(JSON.stringify(text)).length - 2;

  it("counts what JSON.stringify's escaped UTF-8 takes", () => {
    for (const text of [
      "plain",
      "x".repeat(8191) + "😀" + "é".repeat(16384) + "\\\n",
      "界".repeat(8191) + "\ud800",
      'quotes " and \\ backslashes',
      "controls \n\t\r\b\f \u0000 \u001f",
      "é ü 中文 😀",
      "lone \ud800 surrogates \udc00",
      JSON.stringify({ a: 'b "c"\n' })
    ]) {
      expect(escapedBytes(text), text).toBe(measured(text));
    }
  });

  it("says a text with more characters than the limit is over it, without escaping it", () => {
    expect(escapedBytes('"'.repeat(1000), 100)).toBe(1000);
    // Within the limit's characters, it's exact, even when the escaped text is over the limit.
    expect(escapedBytes('"'.repeat(60), 100)).toBe(120);
  });
});

describe("fitPayloads", () => {
  it("counts skipped nested strings including escapes and lone surrogates", () => {
    const args = {
      query: ["😀".repeat(80_000), { value: '"\\\n\ud800'.repeat(8192) }]
    };
    const attrs = fitPayloads(span.name, {}, { arguments: args });
    expect(JSON.parse(attrs["gen_ai.tool.call.arguments"]!)).toEqual({
      omitted: "payload exceeds trace span limit",
      bytes: new TextEncoder().encode(JSON.stringify(args)).length
    });
  });

  it("keeps both when they fit", () => {
    expect(
      fitPayloads(
        "execute_tool lookup",
        {},
        { arguments: { q: 1 }, result: "ok" }
      )
    ).toEqual({
      "gen_ai.tool.call.arguments": '{"q":1}',
      "gen_ai.tool.call.result": "ok"
    });
  });

  it("fits the arguments first, and marks a result that doesn't fit in what's left", () => {
    const fitted = fitPayloads(
      "execute_tool lookup",
      {},
      {
        arguments: { q: "a".repeat(30_000) },
        result: "r".repeat(30_000)
      }
    );

    expect(fitted["gen_ai.tool.call.arguments"]).toContain("aaaa");
    expect(JSON.parse(fitted["gen_ai.tool.call.result"] ?? "{}")).toEqual({
      omitted: "payload exceeds trace span limit",
      bytes: 30_000
    });
    expect(spanBytes("execute_tool lookup", fitted)).toBeLessThanOrEqual(
      BUDGET
    );
  });
});

describe("the span budget", () => {
  it("is just under Workers Observability's 2,700,000-byte limit for GenAI spans", () => {
    expect(MAX_SPAN_BYTES).toBeLessThan(2_700_000);
    expect(MAX_SPAN_BYTES).toBeGreaterThanOrEqual(2_695_000);
  });

  it("is what content and payloads are fitted into by default", () => {
    // Over the tests' budget, well under the real one: kept whole.
    const input = Array.from({ length: 10 }, (_, i) =>
      text(i % 2 ? "assistant" : "user", i, 20_000)
    );
    const kept = fitContentInto(span.name, span.attributes, {
      input: semconvInput(input),
      tools
    });
    expect(inputOf(kept)).toEqual(input);
    expect(toolsOf(kept)).toEqual(tools);
    expect(
      kept["cloudflare.agents.input.messages.omitted_count"]
    ).toBeUndefined();

    // Over the real one: fitted into it.
    const long = Array.from({ length: 90 }, (_, i) =>
      text(i % 2 ? "assistant" : "user", i, 20_000)
    );
    const fitted = fitContentInto(span.name, span.attributes, {
      input: semconvInput(long)
    });
    expect(fittedBytes(fitted)).toBeLessThanOrEqual(MAX_SPAN_BYTES);
    expect(fittedBytes(fitted)).toBeGreaterThan(BUDGET);
    expect(
      fitted["cloudflare.agents.input.messages.omitted_count"]
    ).toBeGreaterThan(0);

    const payloads = fitPayloadsInto(
      "execute_tool lookup",
      {},
      { arguments: { q: "a".repeat(1_200_000) }, result: "r".repeat(1_800_000) }
    );
    expect(payloads["gen_ai.tool.call.arguments"]).toContain("aaaa");
    expect(JSON.parse(payloads["gen_ai.tool.call.result"] ?? "{}")).toEqual({
      omitted: "payload exceeds trace span limit",
      bytes: 1_800_000
    });
    expect(spanBytes("execute_tool lookup", payloads)).toBeLessThanOrEqual(
      MAX_SPAN_BYTES
    );
  });
});

describe("stableSpanId", () => {
  it("is a valid span id, the same for the same key in any process", () => {
    const id = stableSpanId("trace:tool:7");
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).not.toBe("0000000000000000");
    expect(stableSpanId("trace:tool:7")).toBe(id);
    expect(stableSpanId("trace:tool:8")).not.toBe(id);
  });
});
