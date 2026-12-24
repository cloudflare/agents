import { describe, it, expect } from "vitest";
import {
  autoTransformMessage,
  autoTransformMessages,
  isUIMessage,
  needsMigration,
  analyzeCorruption,
  migrateToUIMessage,
  migrateMessagesToUIFormat
} from "../ai-chat-v5-migration";
import { convertToModelMessages, type UIMessage } from "ai";

/** A finished tool call as AI SDK v4 stored it, and the part it becomes. */
const v4WeatherCall = {
  toolCallId: "call_1",
  toolName: "getWeather",
  args: { city: "London" },
  state: "result",
  result: "Sunny"
};
const weatherPart = {
  type: "tool-getWeather",
  toolCallId: "call_1",
  state: "output-available",
  input: { city: "London" },
  output: "Sunny"
};

describe("AI SDK v5 Migration", () => {
  describe("isUIMessage", () => {
    it("returns true for messages with parts array", () => {
      expect(
        isUIMessage({
          id: "1",
          role: "user",
          parts: [{ type: "text", text: "hi" }]
        })
      ).toBe(true);
    });

    it("returns false for legacy messages with string content", () => {
      expect(isUIMessage({ id: "1", role: "user", content: "hello" })).toBe(
        false
      );
    });

    it("returns false for null/undefined", () => {
      expect(isUIMessage(null)).toBe(false);
      expect(isUIMessage(undefined)).toBe(false);
    });

    it("returns false for non-object types", () => {
      expect(isUIMessage("string")).toBe(false);
      expect(isUIMessage(42)).toBe(false);
    });
  });

  describe("autoTransformMessage", () => {
    it("passes through UIMessages unchanged", () => {
      const msg: UIMessage = {
        id: "1",
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      };
      expect(autoTransformMessage(msg)).toBe(msg);
    });

    it("heals a malformed tool_use.input on an already-v5 message", () => {
      const cases: Array<[string, unknown]> = [
        ["empty string", ""],
        ["null", null],
        ["array", [{ id: 1 }]],
        ["number", 7]
      ];
      for (const [label, badInput] of cases) {
        const result = autoTransformMessage({
          id: `tool-bad-${label}`,
          role: "assistant",
          parts: [
            {
              type: "tool-doThing",
              toolCallId: "call_1",
              state: "output-available",
              input: badInput,
              output: { ok: true }
            }
          ]
        } as unknown as UIMessage);
        const part = result.parts[0] as Record<string, unknown>;
        expect(part.input).toEqual({});
        // Other fields are preserved.
        expect(part.state).toBe("output-available");
        expect(part.output).toEqual({ ok: true });
      }
    });

    it("heals a tool part with an absent input key (undefined dropped on serialize)", () => {
      // A JSON round-trip of `input: undefined` drops the key entirely (e.g. a
      // tool call interrupted at tool-input-start). The repair must still coerce.
      const result = autoTransformMessage({
        id: "tool-no-input",
        role: "assistant",
        parts: [
          {
            type: "tool-doThing",
            toolCallId: "call_1",
            state: "output-available",
            output: { ok: true }
            // note: no `input` key at all
          }
        ]
      } as unknown as UIMessage);
      const part = result.parts[0] as Record<string, unknown>;
      expect(part.input).toEqual({});
      expect(part.state).toBe("output-available");
      expect(part.output).toEqual({ ok: true });
    });

    it("parses a stringified-JSON tool input on an already-v5 message", () => {
      const result = autoTransformMessage({
        id: "tool-str",
        role: "assistant",
        parts: [
          {
            type: "tool-doThing",
            toolCallId: "call_1",
            state: "input-available",
            input: '{"prompt":"a cat"}'
          }
        ]
      } as unknown as UIMessage);
      expect((result.parts[0] as Record<string, unknown>).input).toEqual({
        prompt: "a cat"
      });
    });

    it("leaves a healthy v5 tool message untouched (same reference)", () => {
      const msg = {
        id: "tool-ok",
        role: "assistant",
        parts: [
          {
            type: "tool-doThing",
            toolCallId: "call_1",
            state: "output-available",
            input: { a: 1 },
            output: "done"
          }
        ]
      } as unknown as UIMessage;
      expect(autoTransformMessage(msg)).toBe(msg);
    });

    it("transforms legacy string content to text part", () => {
      const result = autoTransformMessage({
        id: "legacy-1",
        role: "user",
        content: "Hello world"
      });
      expect(result.id).toBe("legacy-1");
      expect(result.role).toBe("user");
      expect(result.parts.length).toBe(1);
      expect(result.parts[0].type).toBe("text");
      expect((result.parts[0] as { text: string }).text).toBe("Hello world");
    });

    it("transforms legacy tool invocations", () => {
      const result = autoTransformMessage({
        id: "tool-1",
        role: "assistant",
        content: "",
        toolInvocations: [
          {
            toolCallId: "call_1",
            toolName: "getWeather",
            args: { city: "London" },
            state: "result",
            result: "Sunny"
          }
        ]
      });

      expect(result.parts.length).toBe(1);
      const toolPart = result.parts[0] as {
        type: string;
        toolCallId: string;
        state: string;
        input: Record<string, unknown>;
        output: unknown;
      };
      expect(toolPart.type).toBe("tool-getWeather");
      expect(toolPart.toolCallId).toBe("call_1");
      expect(toolPart.state).toBe("output-available");
      expect(toolPart.input).toEqual({ city: "London" });
      expect(toolPart.output).toBe("Sunny");
    });

    it("maps tool invocation states correctly", () => {
      const states = {
        "partial-call": "input-streaming",
        call: "input-available",
        result: "output-available",
        error: "output-error"
      };

      for (const [v4State, v5State] of Object.entries(states)) {
        const result = autoTransformMessage({
          role: "assistant",
          content: "",
          toolInvocations: [
            {
              toolCallId: `call_${v4State}`,
              toolName: "test",
              args: {},
              state: v4State as "partial-call" | "call" | "result" | "error"
            }
          ]
        });

        const toolPart = result.parts[0] as { state: string };
        expect(toolPart.state).toBe(v5State);
      }
    });

    it("handles corrupt array content format", () => {
      const result = autoTransformMessage({
        id: "corrupt-1",
        role: "user",
        content: [{ type: "text", text: "Hello from array" }]
      } as unknown as { id: string; role: string; content: unknown });

      expect(result.parts.length).toBe(1);
      expect((result.parts[0] as { text: string }).text).toBe(
        "Hello from array"
      );
    });

    it("keeps the text of a v4 reply that also has reasoning", () => {
      expect(
        autoTransformMessage({
          id: "reasoning-1",
          role: "assistant",
          content: "Final answer",
          reasoning: "Let me think about this..."
        }).parts
      ).toEqual([
        { type: "reasoning", text: "Let me think about this..." },
        { type: "text", text: "Final answer" }
      ]);
    });

    it("keeps the text of a v4 reply that also called a tool", () => {
      expect(
        autoTransformMessage({
          id: "tool-text",
          role: "assistant",
          content: "It is sunny in London.",
          toolInvocations: [v4WeatherCall]
        }).parts
      ).toEqual([
        weatherPart,
        { type: "step-start" },
        { type: "text", text: "It is sunny in London." }
      ]);
    });

    it("orders a v4 reply's parts reasoning, tool calls, text", () => {
      expect(
        autoTransformMessage({
          id: "all-three",
          role: "assistant",
          content: "It is sunny in London.",
          reasoning: "I should look it up.",
          toolInvocations: [v4WeatherCall]
        }).parts
      ).toEqual([
        { type: "reasoning", text: "I should look it up." },
        weatherPart,
        { type: "step-start" },
        { type: "text", text: "It is sunny in London." }
      ]);
    });

    it("keeps array content once, after reasoning and tool calls", () => {
      expect(
        autoTransformMessage({
          id: "array-content",
          role: "assistant",
          content: [{ type: "text", text: "It is sunny in London." }],
          reasoning: "I should look it up.",
          toolInvocations: [v4WeatherCall]
        }).parts
      ).toEqual([
        { type: "reasoning", text: "I should look it up." },
        weatherPart,
        { type: "step-start" },
        { type: "text", text: "It is sunny in London." }
      ]);
    });

    it("adds no empty text part beside reasoning or tool calls", () => {
      expect(
        autoTransformMessage({
          id: "empty-content",
          role: "assistant",
          content: "",
          reasoning: "I should look it up.",
          toolInvocations: [v4WeatherCall]
        }).parts
      ).toEqual([
        { type: "reasoning", text: "I should look it up." },
        weatherPart
      ]);
    });

    it("converts a v4 tool-invocation part and leaves the parts around it alone", () => {
      const before = { type: "text", text: "Let me check." };
      const after = { type: "text", text: "It is sunny in London." };
      const result = autoTransformMessage({
        id: "v4-parts",
        role: "assistant",
        content: "It is sunny in London.",
        parts: [
          { type: "step-start" },
          before,
          {
            type: "tool-invocation",
            toolInvocation: { ...v4WeatherCall, step: 0 }
          },
          { type: "step-start" },
          after
        ]
      });

      expect(result.parts).toEqual([
        { type: "step-start" },
        before,
        weatherPart,
        { type: "step-start" },
        after
      ]);
    });

    it("lets a converted v4 tool-invocation part go to the model", async () => {
      const messages = autoTransformMessages([
        {
          id: "v4-parts",
          role: "assistant",
          parts: [
            { type: "tool-invocation", toolInvocation: v4WeatherCall },
            { type: "step-start" },
            { type: "text", text: "It is sunny in London." }
          ]
        }
      ]);

      expect(await convertToModelMessages(messages)).toMatchObject([
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "getWeather",
              input: { city: "London" }
            }
          ]
        },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "call_1" }]
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "It is sunny in London." }]
        }
      ]);
    });

    it("does not mistake a current tool named invocation for a v4 part", () => {
      const message = {
        id: "named-invocation",
        role: "assistant",
        parts: [
          {
            type: "tool-invocation",
            toolCallId: "call_1",
            state: "output-available",
            input: { city: "London" },
            output: "Sunny"
          }
        ]
      } as unknown as UIMessage;
      expect(autoTransformMessage(message)).toBe(message);
    });

    it("passes a message that has parts through, whatever else it holds", () => {
      const message = {
        id: "has-parts",
        role: "assistant",
        content: "It is sunny in London.",
        reasoning: "I should look it up.",
        toolInvocations: [v4WeatherCall],
        parts: [{ type: "text", text: "It is sunny in London." }]
      } as unknown as UIMessage;
      expect(autoTransformMessage(message)).toBe(message);
    });

    it("changes nothing when a converted message is converted again", () => {
      const converted = autoTransformMessages([
        {
          id: "fields",
          role: "assistant",
          content: "It is sunny in London.",
          reasoning: "I should look it up.",
          toolInvocations: [v4WeatherCall]
        },
        {
          id: "parts",
          role: "assistant",
          parts: [
            { type: "tool-invocation", toolInvocation: v4WeatherCall },
            { type: "file", mimeType: "image/png", data: "aGk=" },
            { type: "reasoning", reasoning: "Done.", details: [] },
            {
              type: "source",
              source: { sourceType: "url", id: "s", url: "https://example.com" }
            },
            { type: "text", text: "It is sunny in London." }
          ]
        }
      ]);
      expect(converted[1].parts.map((part) => part.type)).toEqual([
        "tool-getWeather",
        "file",
        "reasoning",
        "source-url",
        "step-start",
        "text"
      ]);
      const again = autoTransformMessages(converted);
      expect(again[0]).toBe(converted[0]);
      expect(again[1]).toBe(converted[1]);
    });

    describe("v4 parts inside a parts array", () => {
      const convertPart = (part: unknown) =>
        autoTransformMessage({
          id: "v4-part",
          role: "assistant",
          parts: [part, { type: "text", text: "after" }]
        }).parts;
      const after = { type: "text", text: "after" };

      it("converts a file part's base64 data to a data URL", () => {
        expect(
          convertPart({ type: "file", mimeType: "image/png", data: "aGk=" })
        ).toStrictEqual([
          {
            type: "file",
            mediaType: "image/png",
            url: "data:image/png;base64,aGk="
          },
          after
        ]);
      });

      it("keeps a file part's name", () => {
        expect(
          convertPart({
            type: "file",
            mimeType: "image/png",
            data: "aGk=",
            filename: "a.png"
          })[0]
        ).toMatchObject({ filename: "a.png" });
      });

      it("keeps a file part's data that is already a URL", () => {
        for (const data of [
          "data:image/png;base64,aGk=",
          "https://example.com/a.png"
        ]) {
          expect(
            convertPart({ type: "file", mimeType: "image/png", data })
          ).toEqual([
            { type: "file", mediaType: "image/png", url: data },
            after
          ]);
        }
      });

      it("converts a reasoning part", () => {
        expect(
          convertPart({
            type: "reasoning",
            reasoning: "I should look it up.",
            details: [{ type: "text", text: "I should look it up." }]
          })
        ).toEqual([{ type: "reasoning", text: "I should look it up." }, after]);
      });

      it("converts a source part, with and without its optional fields", () => {
        const source = {
          sourceType: "url",
          id: "source-1",
          url: "https://example.com"
        };
        const converted = {
          type: "source-url",
          sourceId: "source-1",
          url: "https://example.com"
        };
        const optional = {
          title: "Example",
          providerMetadata: { google: { rank: 1 } }
        };
        // Strict: an absent title is no key at all, as in what Sessions stores.
        expect(convertPart({ type: "source", source })).toStrictEqual([
          converted,
          after
        ]);
        expect(
          convertPart({ type: "source", source: { ...source, ...optional } })
        ).toStrictEqual([{ ...converted, ...optional }, after]);
      });

      it("leaves current parts of the same types alone, and unreadable ones", () => {
        const message = {
          id: "current-parts",
          role: "assistant",
          parts: [
            {
              type: "file",
              mediaType: "image/png",
              url: "data:image/png;base64,aGk="
            },
            { type: "reasoning", text: "I should look it up.", state: "done" },
            {
              type: "source-url",
              sourceId: "source-1",
              url: "https://example.com"
            },
            { type: "file", mimeType: "image/png" },
            { type: "reasoning" },
            { type: "source" }
          ]
        } as unknown as UIMessage;
        expect(autoTransformMessage(message)).toBe(message);
      });
    });

    describe("rounds of v4 tool calls", () => {
      const lookup = (id: string, step?: number, state = "result") => ({
        toolCallId: id,
        toolName: "lookup",
        args: { id },
        state,
        ...(state === "result" && { result: `${id} found` }),
        ...(step !== undefined && { step })
      });
      const part = (invocation: object) => ({
        type: "tool-invocation",
        toolInvocation: invocation
      });
      const done = { type: "text", text: "Done." };

      /** Each model message: its role, and what it holds, in order. */
      const sent = async (message: object) => {
        const once = autoTransformMessages([message]);
        // Converting again adds nothing.
        expect(autoTransformMessages(once)[0]).toBe(once[0]);
        return (await convertToModelMessages(once)).map(
          ({ role, content }) =>
            `${role}: ${(content as Array<Record<string, unknown>>)
              .map((item) => item.toolCallId ?? item.text)
              .join(", ")}`
        );
      };
      const inOrder = [
        "assistant: a",
        "tool: a",
        "assistant: b",
        "tool: b",
        "assistant: Done."
      ];

      it("stay apart in a reply without parts", async () => {
        expect(
          await sent({
            id: "fields",
            role: "assistant",
            content: "Done.",
            toolInvocations: [lookup("a", 0), lookup("b", 1)]
          })
        ).toEqual(inOrder);
      });

      it("stay apart in parts without step markers", async () => {
        expect(
          await sent({
            id: "parts",
            role: "assistant",
            parts: [part(lookup("a", 0)), part(lookup("b", 1)), done]
          })
        ).toEqual(inOrder);
      });

      it("keep the markers they have, and get no others", async () => {
        const marker = { type: "step-start" };
        const message = {
          id: "marked",
          role: "assistant",
          parts: [
            marker,
            part(lookup("a", 0)),
            marker,
            part(lookup("b", 1)),
            marker,
            done
          ]
        };
        expect(await sent(message)).toEqual(inOrder);
        expect(
          autoTransformMessages([message])[0].parts.map(({ type }) => type)
        ).toEqual([
          "step-start",
          "tool-lookup",
          "step-start",
          "tool-lookup",
          "step-start",
          "text"
        ]);
      });

      it("leave calls of one step, or of no step, parallel", async () => {
        for (const step of [0, undefined]) {
          expect(
            await sent({
              id: "parallel",
              role: "assistant",
              parts: [part(lookup("a", step)), part(lookup("b", step)), done]
            })
          ).toEqual(["assistant: a, b", "tool: a, b", "assistant: Done."]);
        }
      });

      it("keep a step's text with the calls that follow it", async () => {
        expect(
          await sent({
            id: "text-first",
            role: "assistant",
            parts: [
              { type: "text", text: "First." },
              part(lookup("a", 0)),
              { type: "text", text: "Then." },
              part(lookup("b", 1)),
              done
            ]
          })
        ).toEqual([
          "assistant: First., a",
          "tool: a",
          "assistant: Then., b",
          "tool: b",
          "assistant: Done."
        ]);
      });

      it("split at text between two calls of one step, as v4 did", async () => {
        // v4 (ai 4.3.19) sent the first call's result before the text too,
        // with or without the marker. It sent the text and the second call
        // as two assistant messages in a row.
        for (const start of [[{ type: "step-start" }], []]) {
          expect(
            await sent({
              id: "text-between",
              role: "assistant",
              parts: [
                ...start,
                part(lookup("a", 0)),
                { type: "text", text: "Checking both." },
                part(lookup("b", 0))
              ]
            })
          ).toEqual([
            "assistant: a",
            "tool: a",
            "assistant: Checking both., b",
            "tool: b"
          ]);
        }
      });

      it("do not split at reasoning between calls, as v4 did not", async () => {
        const thought = { type: "reasoning", reasoning: "Hmm.", details: [] };
        const parts = (step: number) => [
          part(lookup("a", 0)),
          thought,
          part(lookup("b", step)),
          done
        ];
        expect(
          await sent({ id: "one-step", role: "assistant", parts: parts(0) })
        ).toEqual(["assistant: a, Hmm., b", "tool: a, b", "assistant: Done."]);
        expect(
          await sent({ id: "two-steps", role: "assistant", parts: parts(1) })
        ).toEqual([
          "assistant: a, Hmm.",
          "tool: a",
          "assistant: b",
          "tool: b",
          "assistant: Done."
        ]);
      });

      it("do not make text beside an unanswered call an answer", () => {
        expect(
          autoTransformMessage({
            id: "waiting",
            role: "assistant",
            content: "Let me check.",
            toolInvocations: [lookup("a", 0, "call")]
          }).parts
        ).toStrictEqual([
          {
            type: "tool-lookup",
            toolCallId: "a",
            state: "input-available",
            input: { id: "a" }
          },
          { type: "text", text: "Let me check." }
        ]);
      });
    });

    describe("v4 attachments", () => {
      const experimental_attachments = [
        {
          name: "a.png",
          contentType: "image/png",
          url: "data:image/png;base64,aGk="
        }
      ];

      it("stay on the message, beside its text or beside no text", () => {
        for (const content of ["What is this?", ""]) {
          const converted = autoTransformMessage({
            id: "attachments",
            role: "user",
            content,
            experimental_attachments
          });
          expect(converted).toStrictEqual({
            id: "attachments",
            role: "user",
            parts: [{ type: "text", text: content }],
            experimental_attachments
          });
          expect(autoTransformMessage(converted)).toBe(converted);
        }
      });

      it("stay on a message that has parts", () => {
        const message = {
          id: "attachments",
          role: "user",
          content: "What is this?",
          parts: [{ type: "text", text: "What is this?" }],
          experimental_attachments
        } as unknown as UIMessage;
        expect(autoTransformMessage(message)).toBe(message);
      });
    });

    it("keeps the v4 fields that have no part to become", () => {
      expect(
        autoTransformMessage({
          id: "extra-fields",
          role: "assistant",
          content: "Hello",
          createdAt: "2025-01-01T00:00:00.000Z",
          annotations: [{ rating: 5 }],
          data: { source: "app" }
        })
      ).toStrictEqual({
        id: "extra-fields",
        role: "assistant",
        parts: [{ type: "text", text: "Hello" }],
        createdAt: "2025-01-01T00:00:00.000Z",
        annotations: [{ rating: 5 }],
        data: { source: "app" }
      });
    });

    it("keeps array content that holds more than text", () => {
      const content = [
        { type: "text", text: "Hello" },
        { type: "tool-call", toolCallId: "call_1" }
      ];
      const converted = autoTransformMessage({
        id: "mixed-content",
        role: "assistant",
        content
      });
      expect(converted).toStrictEqual({
        id: "mixed-content",
        role: "assistant",
        parts: [{ type: "text", text: "Hello" }],
        content
      });
      expect(autoTransformMessage(converted)).toBe(converted);
    });

    it("turns a data message into a data part the model is not sent", async () => {
      const messages = autoTransformMessages([
        { id: "content", role: "data", content: "saved" },
        { id: "data", role: "data", content: "saved", data: { step: 1 } },
        // useChat gave every message parts.
        {
          id: "parts",
          role: "data",
          content: "saved",
          data: { step: 2 },
          parts: [{ type: "text", text: "saved" }]
        }
      ]);
      expect(messages).toStrictEqual([
        {
          id: "content",
          role: "assistant",
          parts: [{ type: "data-custom", data: "saved" }]
        },
        {
          id: "data",
          role: "assistant",
          content: "saved",
          parts: [{ type: "data-custom", data: { step: 1 } }]
        },
        {
          id: "parts",
          role: "assistant",
          content: "saved",
          parts: [{ type: "data-custom", data: { step: 2 } }]
        }
      ]);
      expect(autoTransformMessages(messages)).toEqual(messages);
      // No message at all, not one with nothing in it.
      expect(await convertToModelMessages(messages)).toEqual([]);
    });

    it("generates fallback id when none provided", () => {
      const result = autoTransformMessage(
        {
          role: "user",
          content: "no id"
        },
        5
      );
      expect(result.id).toBe("msg-5");
    });
  });

  describe("autoTransformMessages", () => {
    it("transforms array of mixed-format messages", () => {
      const input = [
        { id: "1", role: "user", content: "Hello" },
        {
          id: "2",
          role: "assistant",
          parts: [{ type: "text", text: "Hi!" }]
        }
      ];

      const result = autoTransformMessages(input);
      expect(result.length).toBe(2);
      expect(result[0].parts[0].type).toBe("text");
      expect(result[1].parts[0].type).toBe("text");
    });

    it("handles empty array", () => {
      expect(autoTransformMessages([])).toEqual([]);
    });
  });

  describe("deprecated functions", () => {
    it("migrateToUIMessage works but is deprecated", () => {
      const result = migrateToUIMessage({
        id: "dep-1",
        role: "user",
        content: "test"
      });
      expect(result.parts[0].type).toBe("text");
    });

    it("migrateMessagesToUIFormat works but is deprecated", () => {
      const result = migrateMessagesToUIFormat([
        { id: "dep-2", role: "user", content: "test" }
      ]);
      expect(result.length).toBe(1);
    });

    it("needsMigration works but is deprecated", () => {
      expect(
        needsMigration([{ id: "1", role: "user", content: "old format" }])
      ).toBe(true);
      expect(
        needsMigration([
          { id: "1", role: "user", parts: [{ type: "text", text: "new" }] }
        ])
      ).toBe(false);
    });

    it("analyzeCorruption reports stats correctly", () => {
      const stats = analyzeCorruption([
        { id: "1", role: "user", parts: [{ type: "text", text: "clean" }] },
        { id: "2", role: "user", content: "legacy string" },
        {
          id: "3",
          role: "user",
          content: [{ type: "text", text: "corrupt array" }]
        }
      ]);

      expect(stats.total).toBe(3);
      expect(stats.clean).toBe(1);
      expect(stats.legacyString).toBe(1);
      expect(stats.corruptArray).toBe(1);
      expect(stats.unknown).toBe(0);
    });
  });
});
