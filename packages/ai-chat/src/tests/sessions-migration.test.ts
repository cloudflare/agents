import { env } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { convertToModelMessages, generateText, type UIMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

/** Legacy ai-chat rows are lifted by the next constructor invocation. */
describe("AIChatAgent Sessions migration", () => {
  it("lifts v4 and v5 rows into one linear session and drops the table", async () => {
    const stub = await getAgentByName(
      env.TestChatAgent,
      `sessions-migration-${crypto.randomUUID()}`
    );
    await stub.seedLegacyMessagesForTest();

    await evictDurableObject(stub);

    const restored = (await stub.getMessagesForTest()) as UIMessage[];
    expect(restored.map((message) => message.id)).toEqual([
      "legacy-v4",
      "legacy-v5"
    ]);
    expect(restored[0].parts).toEqual([{ type: "text", text: "old format" }]);
    expect(restored[1].parts).toEqual([{ type: "text", text: "new format" }]);
    // The source is dropped, not renamed: a tombstone would leave the object
    // holding its whole transcript twice.
    expect(await stub.legacyMessageTableNamesForTest()).toEqual([]);

    await evictDurableObject(stub);

    expect(
      ((await stub.getMessagesForTest()) as UIMessage[]).map(
        (message) => message.id
      )
    ).toEqual(["legacy-v4", "legacy-v5"]);
    expect(await stub.legacyMessageTableNamesForTest()).toEqual([]);
  });

  it("keeps the text and tool calls of v4 replies when it lifts them", async () => {
    const stub = await getAgentByName(
      env.TestChatAgent,
      `sessions-migration-v4-replies-${crypto.randomUUID()}`
    );
    const call = {
      toolCallId: "call_1",
      toolName: "getWeather",
      args: { city: "London" },
      state: "result",
      result: "Sunny"
    };
    await stub.seedLegacyMessagesForTest([
      {
        id: "v4-fields",
        role: "assistant",
        content: "It is sunny in London.",
        reasoning: "I should look it up.",
        toolInvocations: [call]
      } as { id: string },
      {
        id: "v4-parts",
        role: "assistant",
        content: "Still sunny.",
        parts: [
          { type: "tool-invocation", toolInvocation: call },
          { type: "text", text: "Still sunny." }
        ]
      } as { id: string }
    ]);

    const toolPart = {
      type: "tool-getWeather",
      toolCallId: "call_1",
      state: "output-available",
      input: { city: "London" },
      output: "Sunny"
    };
    const expected = [
      [{ type: "text", text: "old format" }],
      [{ type: "text", text: "new format" }],
      [
        { type: "reasoning", text: "I should look it up." },
        toolPart,
        { type: "step-start" },
        { type: "text", text: "It is sunny in London." }
      ],
      [toolPart, { type: "step-start" }, { type: "text", text: "Still sunny." }]
    ];

    // The first start lifts the rows and drops their table; the second reads
    // only what Sessions stored.
    for (let start = 0; start < 2; start++) {
      await evictDurableObject(stub);
      expect(
        ((await stub.getMessagesForTest()) as UIMessage[]).map(
          (message) => message.parts
        )
      ).toEqual(expected);
      expect(await stub.legacyMessageTableNamesForTest()).toEqual([]);
    }
  });

  it("keeps v4 attachments and annotations when it lifts them", async () => {
    const stub = await getAgentByName(
      env.TestChatAgent,
      `sessions-migration-v4-attachments-${crypto.randomUUID()}`
    );
    const url = "data:image/png;base64,aGk=";
    const text = { type: "text", text: "What is this?" };
    const experimental_attachments = [
      { name: "a.png", contentType: "image/png", url }
    ];
    await stub.seedLegacyMessagesForTest([
      {
        id: "v4-fields",
        role: "user",
        content: "What is this?",
        annotations: [{ rating: 5 }],
        experimental_attachments
      } as { id: string },
      {
        id: "v4-parts",
        role: "user",
        content: "What is this?",
        parts: [text],
        experimental_attachments
      } as { id: string },
      {
        id: "v4-data",
        role: "data",
        content: "",
        data: { step: 1 },
        parts: []
      } as { id: string }
    ]);

    for (let start = 0; start < 2; start++) {
      await evictDurableObject(stub);
      const messages = (await stub.getMessagesForTest()) as UIMessage[];
      expect(messages.slice(2)).toMatchObject([
        {
          id: "v4-fields",
          parts: [text],
          annotations: [{ rating: 5 }],
          experimental_attachments
        },
        { id: "v4-parts", parts: [text], experimental_attachments },
        {
          id: "v4-data",
          role: "assistant",
          parts: [{ type: "data-custom", data: { step: 1 } }]
        }
      ]);
      expect(await stub.legacyMessageTableNamesForTest()).toEqual([]);
    }
  });

  it("repairs v4 parts an earlier version already moved to Sessions", async () => {
    const stub = await getAgentByName(
      env.TestChatAgent,
      `sessions-migration-stored-v4-parts-${crypto.randomUUID()}`
    );
    await stub.importMessagesForTest([
      {
        id: "question",
        role: "user",
        parts: [{ type: "text", text: "Weather in London?" }]
      },
      {
        id: "v4-reply",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "reasoning",
            reasoning: "I should look it up.",
            details: [{ type: "text", text: "I should look it up." }]
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "call_1",
              toolName: "getWeather",
              args: { city: "London" },
              state: "result",
              result: "Sunny"
            }
          },
          { type: "step-start" },
          { type: "file", mimeType: "image/png", data: "aGk=" },
          {
            type: "source",
            source: {
              sourceType: "url",
              id: "source-1",
              url: "https://example.com"
            }
          },
          { type: "text", text: "It is sunny in London." }
        ]
      } as unknown as UIMessage,
      {
        id: "next-question",
        role: "user",
        parts: [{ type: "text", text: "And tomorrow?" }]
      }
    ]);

    await evictDurableObject(stub);

    const messages = (await stub.getMessagesForTest()) as UIMessage[];
    expect(messages[1].parts).toEqual([
      { type: "step-start" },
      { type: "reasoning", text: "I should look it up." },
      {
        type: "tool-getWeather",
        toolCallId: "call_1",
        state: "output-available",
        input: { city: "London" },
        output: "Sunny"
      },
      { type: "step-start" },
      {
        type: "file",
        mediaType: "image/png",
        url: "data:image/png;base64,aGk="
      },
      {
        type: "source-url",
        sourceId: "source-1",
        url: "https://example.com"
      },
      { type: "text", text: "It is sunny in London." }
    ]);

    // A model call on that history works, and the model is sent its reasoning,
    // tool call and result, file and text.
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: "text", text: "Rain." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1,
            cacheRead: 0,
            cacheWrite: 0
          },
          outputTokens: { total: 1, text: 1, reasoning: 0 }
        },
        warnings: []
      }
    });
    const { text } = await generateText({
      model,
      messages: await convertToModelMessages(messages)
    });
    expect(text).toBe("Rain.");
    expect(model.doGenerateCalls[0].prompt).toMatchObject([
      { role: "user" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "I should look it up." },
          { type: "tool-call", toolCallId: "call_1", toolName: "getWeather" }
        ]
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "call_1" }]
      },
      {
        role: "assistant",
        content: [
          { type: "file", mediaType: "image/png" },
          { type: "text", text: "It is sunny in London." }
        ]
      },
      { role: "user" }
    ]);
  });

  it("keeps the chat it already has when old-shape rows are left to lift", async () => {
    const stub = await getAgentByName(
      env.TestChatAgent,
      `sessions-migration-moved-on-${crypto.randomUUID()}`
    );
    const chat: UIMessage[] = [
      { id: "new-1", role: "user", parts: [{ type: "text", text: "hi" }] },
      { id: "new-2", role: "assistant", parts: [{ type: "text", text: "yo" }] }
    ];
    await stub.persistMessages(chat);
    // An older release left its table behind (a lift that did not finish).
    await stub.seedLegacyMessagesForTest();

    await evictDurableObject(stub);

    // Importing the old rows now would put them after the chat and hide it.
    expect(
      ((await stub.getMessagesForTest()) as UIMessage[]).map(
        (message) => message.id
      )
    ).toEqual(["new-1", "new-2"]);
    expect(await stub.legacyMessageTableNamesForTest()).toEqual([
      "cf_ai_chat_agent_messages"
    ]);
  });
});
