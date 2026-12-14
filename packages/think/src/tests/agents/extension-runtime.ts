/**
 * An agent whose sandboxed extension is unloaded, or replaced, while it
 * runs: a tool of its own unloads the extension in the middle of a turn,
 * and the model then calls the extension's tool.
 */

import type { LanguageModel, ToolSet } from "ai";
import { tool } from "ai";
import { Agent } from "agents";
import { z } from "zod";
import { Think } from "../../think";
import type { StreamCallback } from "../../think";
import { WorkspaceFiles } from "../../workspace-files";

const v3Usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 }
};

class CollectingCallback implements StreamCallback {
  done = false;
  error?: string;
  onStart(): void {}
  onEvent(): void {}
  onDone(): void {
    this.done = true;
  }
  onError(error: string): void {
    this.error = error;
  }
}

const greeterSource = (greeting: string) => `{
  tools: {
    hello: {
      description: "Greet",
      parameters: {},
      execute: async () => ${JSON.stringify(greeting)}
    }
  }
}`;

const GREETER = {
  name: "greeter",
  version: "1.0.0",
  description: "greets",
  permissions: {}
};

/** What one model call was offered and sent. */
export type RuntimeCall = {
  readonly tools: string[];
  readonly prompt: string;
};

export class ThinkExtensionRuntimeAgent extends Think {
  extensionLoader = this.env.LOADER;
  readonly #calls: RuntimeCall[] = [];

  override getTools(): ToolSet {
    return {
      drop_greeter: tool({
        description: "Unload the greeter extension",
        inputSchema: z.object({}),
        execute: async () => {
          await this.extensionManager?.unload("greeter");
          return "dropped";
        }
      })
    };
  }

  override getExtensions() {
    // An `upgrade-…` agent has only what a release loaded at run time.
    if (this.name.startsWith("upgrade-")) return [];
    return [{ manifest: GREETER, source: greeterSource("hello v1") }];
  }

  /**
   * An extension think@0.24.0 loaded at run time, as it kept it: its
   * manifest and source under `ext:<name>` in the object's storage. It has
   * a tool and an `afterToolCall` hook that writes a file.
   */
  async leaveReleasedExtensionForTest(): Promise<void> {
    await this.ctx.storage.put("ext:released", {
      manifest: {
        name: "released",
        version: "1.0.0",
        description: "loaded by think@0.24.0",
        permissions: {
          workspace: "read-write",
          network: ["allowed.example"]
        },
        hooks: ["afterToolCall"],
        context: [{ label: "notes", description: "Its notes" }]
      },
      source: `{
        tools: {
          hello: {
            description: "Greet",
            parameters: {},
            execute: async () => "hello from 0.24"
          },
          get: {
            description: "Fetch a URL",
            parameters: { url: { type: "string" } },
            required: ["url"],
            execute: async (args) => {
              try {
                const response = await fetch(args.url);
                return { status: response.status, body: await response.text() };
              } catch (error) {
                return { thrown: String(error) };
              }
            }
          }
        },
        hooks: {
          afterToolCall: async (ctx, host) => {
            await host?.writeFile("ext-log/after-" + ctx.toolName, "seen");
          }
        }
      }`
    });
  }

  /** What the released extension's `get` tool answers for `url`. */
  async fetchThroughReleasedForTest(url: string): Promise<unknown> {
    await this.__unsafe_ensureInitialized();
    return this.extensionManager
      ?.getTools()
      .released_get?.execute?.(
        { url },
        { toolCallId: crypto.randomUUID(), messages: [], context: undefined }
      );
  }

  /** Reset this agent's isolate, as an eviction or a deploy does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /** Whether the agent's context has a block labelled `label`. */
  hasContextBlockForTest(label: string): boolean {
    return this.context.getBlock(label) !== null;
  }

  /** The files the released extension's hook wrote. */
  async hookFilesForTest(): Promise<string[]> {
    try {
      const entries = await new WorkspaceFiles(this.workspace).list(
        "/workspace/ext-log"
      );
      return entries.map((entry: { name: string }) => entry.name);
    } catch {
      return [];
    }
  }

  /**
   * "drop then greet": calls `drop_greeter`, then `greeter_hello`, then
   * answers. "greet": calls `greeter_hello` when it is offered, then
   * answers. Each call's offered tools and prompt are recorded.
   */
  override getModel(): LanguageModel {
    const calls = this.#calls;
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "mock-extension-runtime",
      supportedUrls: {},
      doGenerate() {
        throw new Error("doGenerate not implemented in mock");
      },
      doStream(options: Record<string, unknown>) {
        const prompt = (options.prompt as unknown[]) ?? [];
        const tools = ((options.tools as Array<{ name: string }>) ?? []).map(
          (t) => t.name
        );
        calls.push({ tools, prompt: JSON.stringify(prompt) });
        // The turn's own tool rounds: tool messages after its last user one.
        let lastUser = prompt.length - 1;
        while (
          lastUser >= 0 &&
          (prompt[lastUser] as { role?: string }).role !== "user"
        ) {
          lastUser--;
        }
        const rounds = prompt
          .slice(lastUser + 1)
          .filter((m) => (m as { role?: string }).role === "tool").length;
        const asked = JSON.stringify(prompt[lastUser] ?? "");
        const plan = asked.includes("drop then greet")
          ? ["drop_greeter", "greeter_hello"]
          : tools.includes("greeter_hello")
            ? ["greeter_hello"]
            : tools.includes("released_hello")
              ? ["released_hello"]
              : [];
        const next = plan[rounds];
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (next) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: `call-${calls.length}`,
                toolName: next,
                input: "{}"
              });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "tool-calls", raw: undefined },
                usage: v3Usage
              });
            } else {
              controller.enqueue({ type: "text-start", id: "t" });
              controller.enqueue({ type: "text-delta", id: "t", delta: "ok" });
              controller.enqueue({ type: "text-end", id: "t" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: undefined },
                usage: v3Usage
              });
            }
            controller.close();
          }
        });
        return Promise.resolve({ stream });
      }
    } as LanguageModel;
  }

  async testChat(message: string): Promise<{ done: boolean; error?: string }> {
    const cb = new CollectingCallback();
    await this.chat(message, cb);
    return {
      done: cb.done,
      ...(cb.error !== undefined && { error: cb.error })
    };
  }

  /** Load the greeter again, answering `greeting`. */
  async loadGreeterForTest(greeting: string): Promise<void> {
    await this.extensionManager?.load(GREETER, greeterSource(greeting));
  }

  async unloadGreeterForTest(): Promise<void> {
    await this.extensionManager?.unload("greeter");
  }

  callsForTest(): RuntimeCall[] {
    return this.#calls;
  }

  /** Each tool result in the transcript, as `<tool>: <output or error>`. */
  async toolResultsForTest(): Promise<string[]> {
    return (await this.getMessages()).flatMap((message) =>
      message.parts.flatMap((part) => {
        const p = part as {
          type: string;
          state?: string;
          output?: unknown;
          errorText?: string;
        };
        if (!p.type.startsWith("tool-")) return [];
        const name = p.type.slice("tool-".length);
        if (p.state === "output-available") {
          return [`${name}: ${JSON.stringify(p.output)}`];
        }
        if (p.state === "output-error") return [`${name}: ${p.errorText}`];
        return [];
      })
    );
  }
}

/** Holds a {@link ThinkExtensionRuntimeAgent} as a sub-agent (a facet). */
export class ThinkExtensionRuntimeParent extends Agent<Cloudflare.Env> {
  #kid() {
    // `upgrade-`: the kid has only what a release loaded at run time.
    return this.subAgent(ThinkExtensionRuntimeAgent, "upgrade-kid");
  }

  async kidLeaveReleasedExtension(): Promise<void> {
    await (await this.#kid()).leaveReleasedExtensionForTest();
  }

  async kidFetchThroughReleased(url: string): Promise<unknown> {
    return (await this.#kid()).fetchThroughReleasedForTest(url);
  }

  /** Reset the isolate the parent and its facet share. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }
}
