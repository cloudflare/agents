// Fixture for the recorder of design/models/ReplyPlacement.tla: a Think agent on a scripted model.
import { tool } from "ai";
import type { LanguageModel, UIMessage } from "ai";
import { z } from "zod";
import { Think, action } from "../../think";
import type { TurnContext, TurnConfig, ChatResponseResult } from "../../think";
import type { ContextConfig } from "agents/context";

type Step = { text: string } | { tool: string; input: unknown };
const fin = (unified: "stop" | "tool-calls") => ({ unified, raw: unified });
const usage = () => ({
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 }
});
/** A model that plays `steps` in order, one per call, and records each prompt. */
function scripted(
  steps: Step[],
  seen: { prompts: unknown[]; tools: string[][] }
): LanguageModel {
  let n = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "scripted",
    supportedUrls: {},
    doGenerate() {
      throw new Error("no doGenerate");
    },
    doStream(options: { prompt: unknown; tools?: Array<{ name: string }> }) {
      seen.prompts.push(options.prompt);
      seen.tools.push((options.tools ?? []).map((t) => t.name));
      const step = steps[Math.min(n, steps.length - 1)];
      n++;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "stream-start", warnings: [] });
          if ("tool" in step) {
            const id = `call-${n}`;
            c.enqueue({
              type: "tool-call",
              toolCallId: id,
              toolName: step.tool,
              input: JSON.stringify(step.input)
            });
            c.enqueue({
              type: "finish",
              finishReason: fin("tool-calls"),
              usage: usage()
            });
          } else {
            c.enqueue({ type: "text-start", id: `t-${n}` });
            c.enqueue({ type: "text-delta", id: `t-${n}`, delta: step.text });
            c.enqueue({ type: "text-end", id: `t-${n}` });
            c.enqueue({
              type: "finish",
              finishReason: fin("stop"),
              usage: usage()
            });
          }
          c.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as unknown as LanguageModel;
}
const user = (text: string): UIMessage => ({
  id: crypto.randomUUID(),
  role: "user",
  parts: [{ type: "text", text }]
});

type Snap = { roles: Array<{ id: string; role: string }>; leaf: string | null };
/** Records what ReplyPlacement.tla models: the stored messages, in order, and the leaf. */
export class ModelReplyPlacement extends Think<Env> {
  seen = { prompts: [] as unknown[], tools: [] as string[][] };
  getModel(): LanguageModel {
    const slow = this.ctx.storage.kv.get<boolean>("slow") === true;
    if (!slow) return scripted([{ text: "An answer." }], this.seen);
    const kv = this.ctx.storage.kv;
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "slow",
      supportedUrls: {},
      doGenerate() {
        throw new Error("no doGenerate");
      },
      doStream() {
        const stream = new ReadableStream({
          async start(c) {
            c.enqueue({ type: "stream-start", warnings: [] });
            c.enqueue({ type: "text-start", id: "t" });
            c.enqueue({ type: "text-delta", id: "t", delta: "first " });
            kv.put("streamed", true);
            // The second chunk never comes in this isolate: a reset cuts it.
            await new Promise((resolve) => setTimeout(resolve, 60_000));
            c.close();
          }
        });
        return Promise.resolve({ stream });
      }
    } as unknown as LanguageModel;
  }
  async snap(): Promise<Snap> {
    const stored = await this.getMessages();
    return {
      roles: stored.map((m) => ({ id: m.id, role: m.role })),
      leaf: stored.at(-1)?.id ?? null
    };
  }
  async ask(id: string, text: string): Promise<string> {
    const result = await this.saveMessages([
      { id, role: "user", parts: [{ type: "text", text }] }
    ]);
    return result.status;
  }
  async continueDirect(): Promise<string> {
    return (await this.continueLastTurn()).status;
  }
  async beginSlow(id: string): Promise<void> {
    this.ctx.storage.kv.put("slow", true);
    void this.keepAliveWhile(() =>
      this.saveMessages([
        { id, role: "user", parts: [{ type: "text", text: "slow" }] }
      ])
    ).catch(() => {});
  }
  async streamedYet(): Promise<boolean> {
    return this.ctx.storage.kv.get<boolean>("streamed") === true;
  }
  async goFast(): Promise<void> {
    this.ctx.storage.kv.put("slow", false);
  }
  async reset(): Promise<void> {
    this.ctx.abort("model conformance: reset");
  }
  async stable(): Promise<boolean> {
    return this.waitUntilStable({ timeout: 20_000 });
  }
}
