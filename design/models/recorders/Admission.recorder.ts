// Fixture for the recorder of design/models/Admission.tla: a Think agent on a scripted model.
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

/** Records what Admission.tla models: what inspectSubmission shows for each request. */
export class ModelAdmission extends Think<Env> {
  #release: (() => void) | undefined;
  calls = 0;
  getModel(): LanguageModel {
    const held = this.ctx.storage.kv.get<boolean>("hold") === true;
    const self = this;
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "gated",
      supportedUrls: {},
      doGenerate() {
        throw new Error("no doGenerate");
      },
      doStream() {
        self.calls++;
        self.ctx.storage.kv.put(
          "calls",
          (self.ctx.storage.kv.get<number>("calls") ?? 0) + 1
        );
        const stream = new ReadableStream({
          async start(c) {
            c.enqueue({ type: "stream-start", warnings: [] });
            if (held) {
              self.ctx.storage.kv.put("waiting-model", true);
              await new Promise<void>((resolve) => {
                self.#release = resolve;
              });
            }
            c.enqueue({ type: "text-start", id: "t" });
            c.enqueue({ type: "text-delta", id: "t", delta: "done" });
            c.enqueue({ type: "text-end", id: "t" });
            c.enqueue({
              type: "finish",
              finishReason: fin("stop"),
              usage: usage()
            });
            c.close();
          }
        });
        return Promise.resolve({ stream });
      }
    } as unknown as LanguageModel;
  }
  async setPolicy(
    policy: "queue" | "latest" | "merge" | "drop"
  ): Promise<void> {
    this.messageConcurrency = policy;
  }
  async hold(on: boolean): Promise<void> {
    this.ctx.storage.kv.put("hold", on);
    this.ctx.storage.kv.put("waiting-model", false);
  }
  async atModel(): Promise<boolean> {
    return this.ctx.storage.kv.get<boolean>("waiting-model") === true;
  }
  async release(): Promise<void> {
    this.ctx.storage.kv.put("hold", false);
    this.#release?.();
  }
  async submit(id: string): Promise<string> {
    return (await this.submitMessages([user(id)], { submissionId: id })).status;
  }
  async cancel(id: string): Promise<string> {
    return (await this.cancelSubmission(id)).outcome;
  }
  async shown(ids: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const id of ids)
      out.push((await this.inspectSubmission(id))?.status ?? "none");
    return out;
  }
  async settle(id: string): Promise<string> {
    return (
      (await this.waitForSubmission(id, { timeoutMs: 20_000 }))?.status ??
      "none"
    );
  }
  async modelCalls(): Promise<number> {
    return this.ctx.storage.kv.get<number>("calls") ?? 0;
  }
  async reset(): Promise<void> {
    this.ctx.abort("model conformance: reset");
  }
}
