import type { UIMessage } from "ai";
import type { Context } from "agents/context";
import { manifest } from "agents/skills";
import { describe, expect, it, vi } from "vitest";
import { callThinkHostApi, createThinkHostApi } from "../extensions/host-api";
import {
  ExtensionManager as ExtensionCore,
  type WorkerExtensionHandle
} from "agents/internal";
import { releasedHandle } from "../extensions/manager";
import { releasedHookRules, type ReleasedHooks } from "../extensions/released";
import { ThinkExtensionHooks } from "../extensions/wiring";
import { SKILLS_CONTEXT_LABEL, ThinkSkills } from "../skills-runtime";
import type { TurnContext } from "../turn-types";
import type { ThinkWorkspace } from "../workspace-files";

type Hook = (name: string, snapshot: unknown) => Promise<string>;

/**
 * An extension core over fake released Workers: each subscriber answers
 * its hooks with `hook`, as a Worker's `hook` RPC does.
 */
function fakeCore(
  subscribers: Record<string, Array<[string, Hook]>>,
  timeoutMs: number
) {
  const core = new ExtensionCore<ReleasedHooks>(
    releasedHookRules(() => timeoutMs)
  );
  const hooksOf = new Map<string, { hooks: string[]; hook: Hook }>();
  for (const [hookName, list] of Object.entries(subscribers)) {
    for (const [name, hook] of list) {
      const entry = hooksOf.get(name) ?? { hooks: [], hook };
      entry.hooks.push(hookName);
      hooksOf.set(name, entry);
    }
  }
  for (const [name, { hooks, hook }] of hooksOf) {
    // The extension runtime's entrypoint, answering hooks as a released
    // extension's handler does.
    const worker = {
      unload: () => {},
      describe: async () => ({ hooks }),
      build: async () => ({ tools: [], prompt: [] }),
      execute: async () => ({ ok: true as const, output: undefined }),
      cancel: () => {},
      validate: async () => ({ ok: true as const, value: undefined }),
      modelOutput: async () => undefined,
      needsApproval: async () => false,
      hook: async (hookName: string, snapshot: unknown) => {
        const parsed = JSON.parse((await hook(hookName, snapshot)) || "{}");
        if (parsed.error) throw new Error(parsed.error);
        return parsed.result;
      }
    } as unknown as WorkerExtensionHandle<ReleasedHooks>;
    core.load(name, Promise.resolve(releasedHandle(worker)));
  }
  return core;
}

const turnContext = {
  system: "base",
  messages: [],
  tools: {},
  model: "@cf/test/model",
  continuation: false
} as unknown as TurnContext;

describe("ThinkExtensionHooks.beforeTurn", () => {
  it("returns the subclass config when no extension subscribes", async () => {
    const hooks = new ThinkExtensionHooks(() => fakeCore({}, 50));
    const config = { maxSteps: 3 };
    expect(await hooks.beforeTurn(turnContext, config)).toBe(config);
  });

  it("pipes the config through extensions in order", async () => {
    const seen: unknown[] = [];
    const core = fakeCore(
      {
        beforeTurn: [
          [
            "first",
            async (_name, snapshot) => {
              seen.push(snapshot);
              return JSON.stringify({
                result: {
                  system: "from first",
                  temperature: 0.2,
                  headers: { a: "1" },
                  model: "ignored"
                }
              });
            }
          ],
          [
            "second",
            async (_name, snapshot) => {
              seen.push(snapshot);
              return JSON.stringify({
                result: { activeTools: ["x"], headers: { b: "2" } }
              });
            }
          ]
        ]
      },
      50
    );
    const hooks = new ThinkExtensionHooks(() => core);
    const config = await hooks.beforeTurn(turnContext, {
      maxSteps: 4,
      headers: { base: "0" }
    });
    expect(config).toEqual({
      maxSteps: 4,
      system: "from first",
      temperature: 0.2,
      activeTools: ["x"],
      headers: { base: "0", a: "1", b: "2" }
    });
    expect((seen[1] as { system: string }).system).toBe("from first");
  });

  it("skips an extension that fails or times out", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const core = fakeCore(
      {
        beforeTurn: [
          ["slow", () => new Promise<string>(() => {})],
          [
            "broken",
            async () => {
              throw new Error("boom");
            }
          ],
          ["errors", async () => JSON.stringify({ error: "bad" })],
          ["good", async () => JSON.stringify({ result: { seed: 7 } })]
        ]
      },
      10
    );
    const hooks = new ThinkExtensionHooks(() => core);
    expect(await hooks.beforeTurn(turnContext, {})).toEqual({ seed: 7 });
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});

describe("ThinkExtensionHooks observations", () => {
  it("sends a snapshot to each subscriber and ignores failures", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls: string[] = [];
    const core = fakeCore(
      {
        onChunk: [
          [
            "a",
            async (name) => {
              calls.push(`a:${name}`);
              throw new Error("ignored");
            }
          ],
          [
            "b",
            async (name) => {
              calls.push(`b:${name}`);
              return "";
            }
          ]
        ]
      },
      50
    );
    const hooks = new ThinkExtensionHooks(() => core);
    await hooks.chunk({ chunk: { type: "text-delta" } } as never);
    await hooks.stepFinish({} as never);
    expect(calls).toEqual(["a:onChunk", "b:onChunk"]);
    warn.mockRestore();
  });

  it("does nothing without an extension manager", async () => {
    const hooks = new ThinkExtensionHooks(() => undefined);
    const config = {};
    expect(await hooks.beforeTurn(turnContext, config)).toBe(config);
    await hooks.chunk({ chunk: { type: "text-delta" } } as never);
  });
});

describe("createThinkHostApi", () => {
  const messages: UIMessage[] = [
    { id: "1", role: "user", parts: [{ type: "text", text: "hi" }] },
    {
      id: "2",
      role: "assistant",
      parts: [
        { type: "text", text: "he" },
        { type: "reasoning", text: "x" },
        { type: "text", text: "llo" }
      ]
    }
  ];

  function api(appended: UIMessage[] = []) {
    const blocks = new Map([["memory", "remembered"]]);
    return createThinkHostApi({
      workspace: () => ({}) as ThinkWorkspace,
      context: () =>
        ({
          getBlock: (label: string) =>
            blocks.has(label) ? { content: blocks.get(label) } : undefined,
          setBlock: async (label: string, content: string) => {
            blocks.set(label, content);
          }
        }) as unknown as Context,
      messages: () => messages,
      appendMessage: async (message) => {
        appended.push(message);
      }
    });
  }

  it("reads messages as text, sliced from the end", async () => {
    const host = api();
    expect(await host.getMessages()).toEqual([
      { id: "1", role: "user", content: "hi" },
      { id: "2", role: "assistant", content: "hello" }
    ]);
    expect((await host.getMessages(1)).map((m) => m.id)).toEqual(["2"]);
    expect(await host.getMessages(0)).toEqual([]);
    expect(await host.getSessionInfo()).toEqual({ messageCount: 2 });
  });

  it("reads and writes context blocks", async () => {
    const host = api();
    expect(await host.getContext("memory")).toBe("remembered");
    expect(await host.getContext("missing")).toBeNull();
    await host.setContext("memory", "new");
    expect(await host.getContext("memory")).toBe("new");
  });

  it("appends a sent message as a user message", async () => {
    const appended: UIMessage[] = [];
    await api(appended).sendMessage("from extension");
    expect(appended).toHaveLength(1);
    expect(appended[0].role).toBe("user");
    expect(appended[0].parts).toEqual([
      { type: "text", text: "from extension" }
    ]);
  });

  it("dispatches by name and rejects unknown operations", async () => {
    const host = api();
    expect(await callThinkHostApi(host, "getContext", ["memory"])).toBe(
      "remembered"
    );
    expect(() =>
      callThinkHostApi(host, "toString" as "getContext", ["memory"])
    ).toThrow(/Unknown host operation/);
  });
});

describe("ThinkSkills", () => {
  function fakeContext() {
    const blocks: Array<{ label: string; get: () => Promise<string> }> = [];
    const context = {
      addBlock: async (block: {
        label: string;
        provider: { get: () => Promise<string> };
      }) => {
        blocks.push({ label: block.label, get: block.provider.get });
      }
    } as unknown as Context;
    return { context, blocks };
  }

  it("stays off without sources", async () => {
    const skills = new ThinkSkills();
    const { context, blocks } = fakeContext();
    await skills.initialize(() => [], context);
    expect(blocks).toEqual([]);
    expect(skills.tools(() => null)).toEqual({});
  });

  it("registers the catalog block and gives the turn skill tools", async () => {
    const skills = new ThinkSkills();
    const { context, blocks } = fakeContext();
    await skills.initialize(
      () => [
        manifest({
          id: "test",
          skills: [
            { name: "greet", description: "Say hello.", body: "Say hello." }
          ]
        })
      ],
      context
    );
    expect(blocks.map((b) => b.label)).toEqual([SKILLS_CONTEXT_LABEL]);
    expect(await blocks[0].get()).toContain("greet");
    await skills.refresh();
    expect(Object.keys(skills.tools(() => null)).length).toBeGreaterThan(0);
  });

  it("logs and continues when getSkills throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const skills = new ThinkSkills();
    const { context, blocks } = fakeContext();
    await skills.initialize(() => {
      throw new Error("no sources");
    }, context);
    expect(blocks).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
