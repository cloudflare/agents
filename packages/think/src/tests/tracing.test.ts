import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { memoryExporter, type ExportedSpan } from "agents/observability";
import { describe, expect, it } from "vitest";
import type { ThinkTestAgent } from "./agents/think-session";

async function freshAgent(name: string) {
  return getAgentByName(
    env.ThinkTestAgent as unknown as DurableObjectNamespace<ThinkTestAgent>,
    `${name}-${crypto.randomUUID()}`
  );
}

async function waitForChat(exporter: ReturnType<typeof memoryExporter>) {
  const deadline = Date.now() + 5000;
  const ready = (spans: readonly ExportedSpan[]) =>
    spans.some((span) => span.attributes["gen_ai.operation.name"] === "chat") &&
    spans.some(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
  while (!ready(exporter.spans()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return exporter.spans();
}

describe("Think tracing configuration", () => {
  it("keeps lifecycle spans out of GenAI batches and exports a root invoke_agent", async () => {
    const agent = await freshAgent("think-genai-only");
    const { spans, rejected } = await runInDurableObject(
      agent,
      async (instance) => {
        const sink = memoryExporter();
        const rejected: string[] = [];
        instance.tracing = {
          exporter: {
            async ingest(payload) {
              // The binding rejects the entire request if even one span is not GenAI.
              for (const resource of payload.resourceSpans) {
                for (const scope of resource.scopeSpans) {
                  for (const span of scope.spans) {
                    const op = span.attributes.find(
                      (a) => a.key === "gen_ai.operation.name"
                    )?.value;
                    if (
                      !op ||
                      !("stringValue" in op) ||
                      !["invoke_agent", "chat", "execute_tool"].includes(
                        op.stringValue
                      )
                    ) {
                      rejected.push(span.name);
                      throw new TypeError("Expected only GenAI spans");
                    }
                  }
                }
              }
              return sink.ingest(payload);
            }
          }
        };
        await instance.runChatTurnForTest({ input: "hello" });
        return { spans: await waitForChat(sink), rejected };
      }
    );
    expect(rejected).toEqual([]);
    expect(
      spans.find((s) => s.attributes["gen_ai.operation.name"] === "chat")
        ?.attributes["gen_ai.input.messages"]
    ).toContain("hello");
    const root = spans.find(
      (s) => s.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    expect(root).toBeDefined();
    expect(root?.parentSpanId).toBeUndefined();
    expect(
      spans.find((s) => s.attributes["gen_ai.operation.name"] === "chat")
        ?.parentSpanId
    ).toBe(root?.spanId);
  });

  it("accepts a config object and reads content recording functions", async () => {
    const agent = await freshAgent("think-tracing-config");
    const spans = await runInDurableObject(agent, async (instance) => {
      const exporter = memoryExporter();
      instance.tracing = {
        exporter,
        runtime: null,
        agentName: "support",
        agentId: "instance",
        conversationId: "thread",
        messages: () => true,
        toolCalls: () => false
      };
      await instance.runChatTurnForTest({ input: "hello" });
      return waitForChat(exporter);
    });
    const operations = spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"
    );
    expect(operations).toHaveLength(1);
    expect(operations[0]?.name).toBe("invoke_agent support");
    for (const span of spans)
      expect(span.attributes).toMatchObject({
        "gen_ai.agent.name": "support",
        "gen_ai.agent.id": "instance",
        "gen_ai.conversation.id": "thread"
      });
    const chats = spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(chats.length).toBeGreaterThan(0);
    expect(chats[0]?.attributes["gen_ai.input.messages"]).toBeDefined();
    expect(
      spans.some(
        (span) => span.attributes["gen_ai.tool.call.arguments"] !== undefined
      )
    ).toBe(false);
  });

  it("lets content options override the legacy storeMessages fallback", async () => {
    const agent = await freshAgent("think-tracing-fallback");
    const spans = await runInDurableObject(agent, async (instance) => {
      const exporter = memoryExporter();
      instance.tracing = { exporter, runtime: null, content: false };
      instance.storeMessages = true;
      await instance.runChatTurnForTest({ input: "hello" });
      return waitForChat(exporter);
    });
    const chats = spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(chats.length).toBeGreaterThan(0);
    expect(chats[0]?.attributes["gen_ai.input.messages"]).toBeUndefined();
    expect(chats[0]?.attributes["gen_ai.output.messages"]).toBeUndefined();
  });

  it("respects a legacy storeMessages opt-out when the config sets no content option", async () => {
    const agent = await freshAgent("think-tracing-legacy");
    const spans = await runInDurableObject(agent, async (instance) => {
      const exporter = memoryExporter();
      instance.tracing = { exporter, runtime: null };
      instance.storeMessages = false;
      await instance.runChatTurnForTest({ input: "hello" });
      return waitForChat(exporter);
    });
    const chats: ExportedSpan[] = spans.filter(
      (span) => span.attributes["gen_ai.operation.name"] === "chat"
    );
    expect(chats.length).toBeGreaterThan(0);
    expect(chats[0]?.attributes["gen_ai.input.messages"]).toBeUndefined();
  });
});
