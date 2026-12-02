// Fixture for the recorder of design/models/Admission.tla: a Think agent on a scripted model.
import type { LanguageModel, UIMessage } from "ai";
import { Think } from "../../think";

const fin = (unified: "stop" | "tool-calls") => ({ unified, raw: unified });
const usage = () => ({
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 }
});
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
