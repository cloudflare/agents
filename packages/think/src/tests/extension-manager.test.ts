/**
 * Tests for the Extension system: ExtensionManager, HostBridgeLoopback, and
 * the extension Worker contract.
 *
 * Uses the Vitest plugin with a real WorkerLoader binding.
 */
import { asSchema } from "ai";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import { ExtensionManager, sanitizeName } from "../extensions/manager";
import { getAgentByName } from "agents";
import type { ExtensionManifest } from "../extensions/types";

// Simple extension source: a greet tool that returns a greeting
const GREET_EXTENSION_SOURCE = `{
  tools: {
    greet: {
      description: "Greet someone by name",
      parameters: { name: { type: "string", description: "Name to greet" } },
      required: ["name"],
      execute: async (args) => "Hello, " + args.name + "!"
    }
  }
}`;

// Multi-tool extension
const MULTI_TOOL_SOURCE = `{
  tools: {
    add: {
      description: "Add two numbers",
      parameters: {
        a: { type: "number", description: "First number" },
        b: { type: "number", description: "Second number" }
      },
      required: ["a", "b"],
      execute: async (args) => args.a + args.b
    },
    multiply: {
      description: "Multiply two numbers",
      parameters: {
        a: { type: "number", description: "First number" },
        b: { type: "number", description: "Second number" }
      },
      required: ["a", "b"],
      execute: async (args) => args.a * args.b
    }
  }
}`;

// Extension that uses the host bridge for workspace access
const _WORKSPACE_EXTENSION_SOURCE = `{
  tools: {
    readFile: {
      description: "Read a file via host bridge",
      parameters: { path: { type: "string" } },
      required: ["path"],
      execute: async (args, host) => {
        const content = await host.readFile(args.path);
        return content;
      }
    },
    writeFile: {
      description: "Write a file via host bridge",
      parameters: {
        path: { type: "string" },
        content: { type: "string" }
      },
      required: ["path", "content"],
      execute: async (args, host) => {
        await host.writeFile(args.path, args.content);
        return "written";
      }
    }
  }
}`;

// Extension that throws errors
const ERROR_EXTENSION_SOURCE = `{
  tools: {
    fail: {
      description: "Always fails",
      parameters: {},
      execute: async () => { throw new Error("intentional failure"); }
    }
  }
}`;

function makeManifest(
  overrides?: Partial<ExtensionManifest>
): ExtensionManifest {
  return {
    name: "test-ext",
    version: "1.0.0",
    description: "Test extension",
    ...overrides
  };
}

describe("ExtensionManager", () => {
  let manager: ExtensionManager;

  beforeEach(() => {
    manager = new ExtensionManager({ loader: env.LOADER });
  });

  describe("load and discover", () => {
    it("should load an extension and discover its tools", async () => {
      const info = await manager.load(
        makeManifest({ name: "greeter" }),
        GREET_EXTENSION_SOURCE
      );

      expect(info.name).toBe("greeter");
      expect(info.version).toBe("1.0.0");
      expect(info.tools).toEqual(["greeter_greet"]);
    });

    it("should load a multi-tool extension", async () => {
      const info = await manager.load(
        makeManifest({ name: "math" }),
        MULTI_TOOL_SOURCE
      );

      expect(info.tools).toContain("math_add");
      expect(info.tools).toContain("math_multiply");
      expect(info.tools).toHaveLength(2);
    });

    it("should reject duplicate extension names", async () => {
      await manager.load(makeManifest({ name: "dup" }), GREET_EXTENSION_SOURCE);

      await expect(
        manager.load(makeManifest({ name: "dup" }), GREET_EXTENSION_SOURCE)
      ).rejects.toThrow("already loaded");
    });
  });

  describe("unload", () => {
    it("should unload an extension", async () => {
      await manager.load(
        makeManifest({ name: "temp" }),
        GREET_EXTENSION_SOURCE
      );
      expect(manager.list()).toHaveLength(1);

      const removed = await manager.unload("temp");
      expect(removed).toBe(true);
      expect(manager.list()).toHaveLength(0);
    });

    it("should return false for unknown extension", async () => {
      expect(await manager.unload("nonexistent")).toBe(false);
    });
  });

  describe("getHookSubscribers (removed)", () => {
    it("tells a caller what to change instead of failing as not a function", () => {
      // A released caller's code, which the types no longer allow.
      const released = manager as unknown as {
        getHookSubscribers(hookName: string): unknown;
      };
      expect(() => released.getHookSubscribers("beforeTurn")).toThrow(
        /getHookSubscribers\(\) was removed.*Think calls each loaded extension's hooks itself.*delete the call/
      );
    });
  });

  describe("list", () => {
    it("should list all loaded extensions", async () => {
      await manager.load(
        makeManifest({ name: "ext-a", version: "1.0.0" }),
        GREET_EXTENSION_SOURCE
      );
      await manager.load(
        makeManifest({ name: "ext-b", version: "2.0.0" }),
        MULTI_TOOL_SOURCE
      );

      const list = manager.list();
      expect(list).toHaveLength(2);

      const names = list.map((e) => e.name);
      expect(names).toContain("ext-a");
      expect(names).toContain("ext-b");
    });

    it("should return empty array when no extensions loaded", () => {
      expect(manager.list()).toEqual([]);
    });
  });

  describe("getTools", () => {
    it("should return AI SDK tools from loaded extensions", async () => {
      await manager.load(
        makeManifest({ name: "greeter" }),
        GREET_EXTENSION_SOURCE
      );

      const tools = manager.getTools();
      expect(tools).toHaveProperty("greeter_greet");
    });

    it("should prefix tool names with extension name", async () => {
      await manager.load(makeManifest({ name: "math" }), MULTI_TOOL_SOURCE);

      const tools = manager.getTools();
      expect(Object.keys(tools)).toContain("math_add");
      expect(Object.keys(tools)).toContain("math_multiply");
    });

    it("offers the model the same tool definitions as before the extension core", async () => {
      await manager.load(makeManifest({ name: "math" }), MULTI_TOOL_SOURCE);
      const descriptor = (name: string, op: string) => ({
        description: `[math] ${op} two numbers`,
        inputSchema: {
          type: "object",
          properties: {
            a: { type: "number", description: "First number" },
            b: { type: "number", description: "Second number" }
          },
          required: ["a", "b"]
        },
        name
      });
      // What the released manager built: `tool({ description, inputSchema:
      // jsonSchema(schema), execute })`, as the AI SDK sends it.
      const sent = await Promise.all(
        Object.entries(manager.getTools()).map(async ([name, tool]) => ({
          description: tool.description,
          inputSchema: await asSchema(tool.inputSchema).jsonSchema,
          name
        }))
      );
      expect(JSON.stringify(sent)).toBe(
        JSON.stringify([
          descriptor("math_add", "Add"),
          descriptor("math_multiply", "Multiply")
        ])
      );
      // A tool that does not stream returns its result, not an iterable.
      const result = manager
        .getTools()
        .math_add.execute?.(
          { a: 2, b: 3 },
          { toolCallId: "c", messages: [], context: undefined }
        );
      expect(result).toBeInstanceOf(Promise);
      expect(await result).toBe(5);
    });

    it("warns once per manager that a context block's type is ignored", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await manager.load(
        makeManifest({
          name: "typed",
          context: [{ label: "notes", type: "writable" }]
        }),
        GREET_EXTENSION_SOURCE
      );
      await manager.load(
        makeManifest({
          name: "typed-again",
          context: [{ label: "notes", type: "readonly" }]
        }),
        GREET_EXTENSION_SOURCE
      );
      const typeWarnings = warn.mock.calls.filter((call) =>
        String(call[0]).includes("`type` is ignored")
      );
      warn.mockRestore();
      expect(typeWarnings).toHaveLength(1);
      expect(manager.list().map((ext) => ext.contextLabels)).toEqual([
        ["typed_notes"],
        ["typed_again_notes"]
      ]);
    });

    it("should merge tools from multiple extensions", async () => {
      await manager.load(
        makeManifest({ name: "greeter" }),
        GREET_EXTENSION_SOURCE
      );
      await manager.load(makeManifest({ name: "math" }), MULTI_TOOL_SOURCE);

      const tools = manager.getTools();
      expect(Object.keys(tools)).toHaveLength(3);
      expect(tools).toHaveProperty("greeter_greet");
      expect(tools).toHaveProperty("math_add");
      expect(tools).toHaveProperty("math_multiply");
    });

    it("should return empty object when no extensions loaded", () => {
      expect(manager.getTools()).toEqual({});
    });
  });

  describe("tool execution", () => {
    it("should execute a simple tool", async () => {
      await manager.load(
        makeManifest({ name: "greeter" }),
        GREET_EXTENSION_SOURCE
      );

      const tools = manager.getTools();
      const greet = tools.greeter_greet;
      const result = await greet.execute!({ name: "World" }, {
        toolCallId: "tc1",
        messages: [],
        abortSignal: undefined as never,
        context: {}
      } as never);

      expect(result).toBe("Hello, World!");
    });

    it("should execute math tools correctly", async () => {
      await manager.load(makeManifest({ name: "math" }), MULTI_TOOL_SOURCE);

      const tools = manager.getTools();

      const sum = await tools.math_add.execute!({ a: 3, b: 4 }, {
        toolCallId: "tc1",
        messages: [],
        abortSignal: undefined as never,
        context: {}
      } as never);
      expect(sum).toBe(7);

      const product = await tools.math_multiply.execute!({ a: 5, b: 6 }, {
        toolCallId: "tc2",
        messages: [],
        abortSignal: undefined as never,
        context: {}
      } as never);
      expect(product).toBe(30);
    });

    it("should propagate tool execution errors", async () => {
      await manager.load(makeManifest({ name: "bad" }), ERROR_EXTENSION_SOURCE);

      const tools = manager.getTools();

      await expect(
        tools.bad_fail.execute!({}, {
          toolCallId: "tc1",
          messages: [],
          abortSignal: undefined as never,
          context: {}
        } as never)
      ).rejects.toThrow("intentional failure");
    });
  });

  describe("network isolation", () => {
    it("should block network by default (no network permission)", async () => {
      const source = `{
        tools: {
          fetchUrl: {
            description: "Try to fetch a URL",
            parameters: { url: { type: "string" } },
            required: ["url"],
            execute: async (args) => {
              const res = await fetch(args.url);
              return res.status;
            }
          }
        }
      }`;

      await manager.load(
        makeManifest({ name: "fetcher", permissions: {} }),
        source
      );

      const tools = manager.getTools();

      await expect(
        tools.fetcher_fetchUrl.execute!({ url: "https://example.com" }, {
          toolCallId: "tc1",
          messages: [],
          abortSignal: undefined as never,
          context: {}
        } as never)
      ).rejects.toThrow();
    });
  });

  describe("lifecycle after unload", () => {
    it("should not include tools from unloaded extensions", async () => {
      await manager.load(
        makeManifest({ name: "temp" }),
        GREET_EXTENSION_SOURCE
      );
      expect(Object.keys(manager.getTools())).toHaveLength(1);

      await manager.unload("temp");
      expect(Object.keys(manager.getTools())).toHaveLength(0);
    });

    it("should throw when executing a tool from an unloaded extension", async () => {
      await manager.load(
        makeManifest({ name: "temp" }),
        GREET_EXTENSION_SOURCE
      );

      // Capture tools while extension is still loaded
      const tools = manager.getTools();
      expect(tools).toHaveProperty("temp_greet");

      // Unload the extension
      await manager.unload("temp");

      // Executing the captured tool should throw
      await expect(
        tools.temp_greet.execute!({ name: "world" }, {
          toolCallId: "tc1",
          messages: [],
          abortSignal: undefined as never,
          context: {}
        } as never)
      ).rejects.toThrow(/has been unloaded/);
    });

    it("should allow reloading after unload", async () => {
      await manager.load(
        makeManifest({ name: "temp" }),
        GREET_EXTENSION_SOURCE
      );
      await manager.unload("temp");

      const info = await manager.load(
        makeManifest({ name: "temp" }),
        GREET_EXTENSION_SOURCE
      );
      expect(info.tools).toEqual(["temp_greet"]);
    });
  });

  describe("persistence and restore", () => {
    it("should restore extensions from storage after re-creation", async () => {
      // Simulate DO storage with a simple Map-backed mock
      const store = new Map<string, unknown>();
      const mockStorage = {
        get: async (key: string) => store.get(key),
        put: async (key: string, value: unknown) => {
          store.set(key, value);
        },
        delete: async (key: string) => store.delete(key),
        list: async (opts?: { prefix?: string }) => {
          const result = new Map<string, unknown>();
          for (const [k, v] of store) {
            if (!opts?.prefix || k.startsWith(opts.prefix)) {
              result.set(k, v);
            }
          }
          return result;
        }
      } as unknown as DurableObjectStorage;

      // First manager — load an extension
      const manager1 = new ExtensionManager({
        loader: env.LOADER,
        storage: mockStorage
      });
      await manager1.load(makeManifest({ name: "math" }), MULTI_TOOL_SOURCE);
      expect(manager1.list()).toHaveLength(1);

      // Second manager — simulates DO wake from hibernation
      const manager2 = new ExtensionManager({
        loader: env.LOADER,
        storage: mockStorage
      });
      expect(manager2.list()).toHaveLength(0); // empty before restore

      await manager2.restore();
      expect(manager2.list()).toHaveLength(1);
      expect(manager2.list()[0].name).toBe("math");

      // Tools should work after restore
      const tools = manager2.getTools();
      expect(tools).toHaveProperty("math_add");
      const sum = await tools.math_add.execute!({ a: 10, b: 20 }, {
        toolCallId: "tc1",
        messages: [],
        abortSignal: undefined as never,
        context: {}
      } as never);
      expect(sum).toBe(30);
    });

    it("should remove from storage on unload", async () => {
      const store = new Map<string, unknown>();
      const mockStorage = {
        get: async (key: string) => store.get(key),
        put: async (key: string, value: unknown) => {
          store.set(key, value);
        },
        delete: async (key: string) => store.delete(key),
        list: async (opts?: { prefix?: string }) => {
          const result = new Map<string, unknown>();
          for (const [k, v] of store) {
            if (!opts?.prefix || k.startsWith(opts.prefix)) {
              result.set(k, v);
            }
          }
          return result;
        }
      } as unknown as DurableObjectStorage;

      const mgr = new ExtensionManager({
        loader: env.LOADER,
        storage: mockStorage
      });
      await mgr.load(makeManifest({ name: "temp" }), GREET_EXTENSION_SOURCE);
      expect(store.size).toBe(1);

      await mgr.unload("temp");
      expect(store.size).toBe(0);

      // New manager should have nothing to restore
      const mgr2 = new ExtensionManager({
        loader: env.LOADER,
        storage: mockStorage
      });
      await mgr2.restore();
      expect(mgr2.list()).toHaveLength(0);
    });

    it("restore should be idempotent", async () => {
      const store = new Map<string, unknown>();
      const mockStorage = {
        get: async (key: string) => store.get(key),
        put: async (key: string, value: unknown) => {
          store.set(key, value);
        },
        delete: async (key: string) => store.delete(key),
        list: async (opts?: { prefix?: string }) => {
          const result = new Map<string, unknown>();
          for (const [k, v] of store) {
            if (!opts?.prefix || k.startsWith(opts.prefix)) {
              result.set(k, v);
            }
          }
          return result;
        }
      } as unknown as DurableObjectStorage;

      const mgr = new ExtensionManager({
        loader: env.LOADER,
        storage: mockStorage
      });
      await mgr.load(makeManifest({ name: "greeter" }), GREET_EXTENSION_SOURCE);

      const mgr2 = new ExtensionManager({
        loader: env.LOADER,
        storage: mockStorage
      });
      await mgr2.restore();
      await mgr2.restore(); // second call should be a no-op
      expect(mgr2.list()).toHaveLength(1);
    });
  });

  describe("name sanitization", () => {
    it("should sanitize hyphens in extension names for tool names", async () => {
      const info = await manager.load(
        makeManifest({ name: "my-cool-ext" }),
        GREET_EXTENSION_SOURCE
      );

      // ExtensionInfo.tools should have sanitized prefix
      expect(info.tools).toEqual(["my_cool_ext_greet"]);

      // getTools() should use sanitized prefix
      const tools = manager.getTools();
      expect(tools).toHaveProperty("my_cool_ext_greet");
      expect(tools).not.toHaveProperty("my-cool-ext_greet");
    });

    it("sanitizeName should replace non-alphanumeric chars", () => {
      expect(sanitizeName("hello-world")).toBe("hello_world");
      expect(sanitizeName("foo.bar.baz")).toBe("foo_bar_baz");
      expect(sanitizeName("a--b")).toBe("a_b");
      expect(sanitizeName("simple")).toBe("simple");
      expect(sanitizeName("with spaces")).toBe("with_spaces");
    });

    it("sanitizeName should strip leading and trailing underscores", () => {
      expect(sanitizeName("-leading")).toBe("leading");
      expect(sanitizeName("trailing-")).toBe("trailing");
      expect(sanitizeName("--both--")).toBe("both");
      expect(sanitizeName("...dots...")).toBe("dots");
    });

    it("sanitizeName should throw for empty or whitespace-only names", () => {
      expect(() => sanitizeName("")).toThrow("must not be empty");
      expect(() => sanitizeName("   ")).toThrow("must not be empty");
    });
  });

  // ── Phase 4: Structured format + hooks ──────────────────────────

  describe("structured source format", () => {
    it("should load extensions with { tools, hooks } format", async () => {
      const source = `{
        tools: {
          greet: {
            description: "Greet someone",
            parameters: { name: { type: "string" } },
            required: ["name"],
            execute: async (args) => "Hi, " + args.name
          }
        },
        hooks: {
          beforeTurn: async (ctx) => {
            return { maxSteps: 3 };
          }
        }
      }`;

      const info = await manager.load(
        makeManifest({ name: "structured" }),
        source
      );

      expect(info.tools).toEqual(["structured_greet"]);
    });

    it("should discover hooks via manifest() RPC", async () => {
      const source = `{
        tools: {},
        hooks: {
          beforeTurn: async () => ({}),
          onStepFinish: async () => {}
        }
      }`;

      await manager.load(makeManifest({ name: "hooky" }), source);

      const core = manager.coreFor(() => 5000);
      expect(await core.subscribed("beforeTurn")).toBe(true);
      expect(await core.subscribed("onStepFinish")).toBe(true);
      expect(await core.subscribed("onChunk")).toBe(false);
    });

    it("should execute tools from structured format", async () => {
      const source = `{
        tools: {
          add: {
            description: "Add numbers",
            parameters: { a: { type: "number" }, b: { type: "number" } },
            required: ["a", "b"],
            execute: async (args) => args.a + args.b
          }
        },
        hooks: {}
      }`;

      await manager.load(makeManifest({ name: "calc" }), source);
      const tools = manager.getTools();
      const result = await tools.calc_add.execute!({ a: 7, b: 3 }, {
        toolCallId: "tc1",
        messages: [],
        abortSignal: undefined as never,
        context: {}
      } as never);
      expect(result).toBe(10);
    });

    it("rejects flat-format source with clear error", async () => {
      const flatSource = `{
        greet: {
          description: "Greet someone",
          parameters: { name: { type: "string" } },
          execute: async (args) => "Hello, " + args.name
        }
      }`;

      await expect(
        manager.load(makeManifest({ name: "flat" }), flatSource)
      ).rejects.toThrow(/Invalid extension source format/);
    });

    it("tools-only extension has no hooks", async () => {
      await manager.load(
        makeManifest({ name: "tools-only" }),
        GREET_EXTENSION_SOURCE
      );
      expect(await manager.coreFor(() => 5000).subscribed("beforeTurn")).toBe(
        false
      );
    });

    it("should invoke hooks via entrypoint.hook()", async () => {
      const source = `{
        tools: {},
        hooks: {
          beforeTurn: async (ctx) => {
            return { maxSteps: 42 };
          }
        }
      }`;

      await manager.load(makeManifest({ name: "hooktest" }), source);

      const snapshot = {
        system: "test",
        toolNames: [],
        messageCount: 0,
        continuation: false,
        modelId: "mock"
      };
      expect(
        await manager
          .coreFor(() => 5000)
          .hook("beforeTurn", { snapshot, config: {} })
      ).toEqual({ maxSteps: 42 });
    });

    it("hook receives snapshot data", async () => {
      const source = `{
        tools: {},
        hooks: {
          beforeTurn: async (ctx) => {
            return {
              maxSteps: ctx.messageCount + 10,
              system: ctx.system + " (modified)"
            };
          }
        }
      }`;

      await manager.load(makeManifest({ name: "ctx-reader" }), source);

      const snapshot = {
        system: "Original prompt",
        toolNames: ["read", "write"],
        messageCount: 5,
        continuation: false,
        modelId: "test-model"
      };
      const config = await manager
        .coreFor(() => 5000)
        .hook("beforeTurn", { snapshot, config: {} });
      expect(config.maxSteps).toBe(15);
      expect(config.system).toBe("Original prompt (modified)");
    });

    it("doesn't call an extension for a hook it doesn't subscribe to", async () => {
      const source = `{
        tools: {},
        hooks: {
          beforeTurn: async () => ({}),
          onChunk: async () => { throw new Error("called"); }
        }
      }`;

      await manager.load(makeManifest({ name: "partial" }), source);
      await manager.load(
        makeManifest({ name: "other" }),
        `{ hooks: { onStepFinish: async () => { throw new Error("called"); } } }`
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await manager.coreFor(() => 5000).hook("onChunk", {});
      // Only `partial` subscribes to onChunk.
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        '[Think] Extension "partial" onChunk failed:'
      ]);
      warn.mockRestore();
    });

    it("should catch and report hook errors", async () => {
      const source = `{
        tools: {},
        hooks: {
          beforeTurn: async () => { throw new Error("hook failed"); }
        }
      }`;

      await manager.load(makeManifest({ name: "bad-hook" }), source);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const config = { maxSteps: 2 };
      // The turn goes on with the config it had.
      expect(
        await manager
          .coreFor(() => 5000)
          .hook("beforeTurn", { snapshot: {} as never, config })
      ).toEqual(config);
      expect(String(warn.mock.calls[0]?.[1])).toContain("hook failed");
      warn.mockRestore();
    });
  });
});

describe("ExtensionManager worker id stability", () => {
  function recordingLoader() {
    const ids: string[] = [];
    const loader = {
      get: (id: string, cb: () => unknown) => {
        ids.push(id);
        return (env.LOADER as WorkerLoader).get(id, cb as never);
      }
    } as unknown as WorkerLoader;
    return { ids, loader };
  }

  it("reuses the same worker id across managers for identical extensions", async () => {
    const { ids, loader } = recordingLoader();
    const manifest = makeManifest({ name: "stable" });
    await new ExtensionManager({ loader }).load(
      manifest,
      GREET_EXTENSION_SOURCE
    );
    await new Promise((r) => setTimeout(r, 5));
    await new ExtensionManager({ loader }).load(
      manifest,
      GREET_EXTENSION_SOURCE
    );
    expect(ids[0]).toBe(ids[1]);

    await new ExtensionManager({ loader }).load(manifest, MULTI_TOOL_SOURCE);
    expect(ids[2]).not.toBe(ids[0]);
  });
});

describe("ExtensionManager worker id scoping for host bindings", () => {
  function fakeLoader() {
    const ids: string[] = [];
    const loader = {
      get: (id: string) => {
        ids.push(id);
        return {
          // The extension runtime's entrypoint, with nothing loaded.
          getEntrypoint: () => ({
            describe: async () => ({ hooks: [] }),
            build: async () => ({ tools: [], prompt: [] })
          })
        };
      }
    } as unknown as WorkerLoader;
    return { ids, loader };
  }

  const createHostBinding = () => ({}) as Fetcher;
  const hostManifest = (context: ExtensionManifest["context"] = []) =>
    makeManifest({
      name: "notes",
      permissions: { workspace: "read" },
      context
    });

  it("gives different agents different ids for the same host extension", async () => {
    const { ids, loader } = fakeLoader();
    for (const workerIdScope of ["Agent:a", "Agent:a", "Agent:b"]) {
      await new ExtensionManager({
        loader,
        createHostBinding,
        workerIdScope
      }).load(hostManifest(), GREET_EXTENSION_SOURCE);
    }
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("changes the id when the context labels change", async () => {
    const { ids, loader } = fakeLoader();
    const load = (context: ExtensionManifest["context"]) =>
      new ExtensionManager({
        loader,
        createHostBinding,
        workerIdScope: "Agent:a"
      }).load(hostManifest(context), GREET_EXTENSION_SOURCE);
    await load([{ label: "draft", type: "writable" }]);
    await load([{ label: "final", type: "writable" }]);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("never reuses a host extension id without a scope", async () => {
    const { ids, loader } = fakeLoader();
    for (let i = 0; i < 2; i++) {
      await new ExtensionManager({ loader, createHostBinding }).load(
        hostManifest(),
        GREET_EXTENSION_SOURCE
      );
    }
    expect(ids[1]).not.toBe(ids[0]);
  });
});

describe("ExtensionManager hook timeout", () => {
  it("runs a manager the agent was given under the agent's timeout", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Built as a subclass would build its own, with no timeout of its own.
    const manager = new ExtensionManager({ loader: env.LOADER });
    await manager.load(
      makeManifest({ name: "slow-turn" }),
      `{
        hooks: {
          beforeTurn: async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            return { seed: 1 };
          }
        }
      }`
    );
    const started = Date.now();
    const config = await manager
      .coreFor(() => 20)
      .hook("beforeTurn", {
        snapshot: {
          system: "",
          toolNames: [],
          messageCount: 0,
          continuation: false,
          modelId: "test"
        },
        config: { maxSteps: 2 }
      });
    const waited = Date.now() - started;
    const timedOut = warn.mock.calls.some((call) =>
      String(call[1]).includes("Hook timeout: slow-turn")
    );
    warn.mockRestore();
    expect(config).toEqual({ maxSteps: 2 });
    expect(timedOut).toBe(true);
    expect(waited).toBeLessThan(1500);
  });
});

describe("ExtensionManager network hosts", () => {
  async function fetchThrough(url: string) {
    const agent = await getAgentByName(
      env.ThinkExtensionNetworkAgent,
      "network-hosts"
    );
    return agent.fetchThroughExtension(url) as Promise<{
      status?: number;
      body?: string;
      thrown?: string;
    }>;
  }

  it("refuses a host the manifest does not list", async () => {
    const result = await fetchThrough("https://unlisted.example/path");
    expect(result.status).toBe(403);
    expect(result.body).toContain("The host unlisted.example is not allowed");
  });

  it("refuses a listed host that is a private or local address", async () => {
    const result = await fetchThrough("http://127.0.0.1/secret");
    expect(result.status).toBe(403);
    expect(result.body).toContain("private or local address");
  });

  it("passes a listed host on to the network", async () => {
    const result = await fetchThrough("https://allowed.example/");
    // The host does not exist, so the request fails at the DNS lookup,
    // after the bridge let it through.
    expect(result.thrown).toContain("Network connection failed");
  });
});

describe("ExtensionManager network hosts with an app's own host binding", () => {
  it("keeps the agent's network, since the binding may not serve fetch", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const configs: { globalOutbound?: unknown; env?: unknown }[] = [];
    const loader = {
      get: (_id: string, make: () => { globalOutbound?: unknown }) => {
        configs.push(make());
        return {
          getEntrypoint: () => ({
            describe: async () => ({ hooks: [] }),
            build: async () => ({ tools: [], prompt: [] })
          })
        };
      }
    } as unknown as WorkerLoader;
    // An app's binding that serves the host operations only.
    const createHostBinding = () => ({}) as Fetcher;
    await new ExtensionManager({ loader, createHostBinding }).load(
      makeManifest({
        name: "netonly",
        permissions: { network: ["api.example.com"] }
      }),
      "{ tools: {} }"
    );
    const warned = warn.mock.calls.some((call) =>
      String(call[0]).includes("network hosts are not enforced")
    );
    warn.mockRestore();
    expect(configs).toHaveLength(1);
    expect(configs[0]?.globalOutbound).toBeUndefined();
    expect(configs[0]?.env).toBeUndefined();
    expect(warned).toBe(true);
  });
});

describe("Think — a sandboxed extension's turn controls", () => {
  async function turn(name: string) {
    const agent = await getAgentByName(env.ThinkExtensionTurnAgent, name);
    const result = await agent.testChat("start");
    expect(result.done).toBe(true);
    return agent;
  }

  it("applies the tool choice and step limit an extension's beforeTurn returns", async () => {
    const agent = await turn("turn-controls");
    const { count, toolChoices } = await agent.modelCalls();
    // maxSteps 1: the model is called once although it asked for a tool.
    expect(count).toBe(1);
    expect(toolChoices[0]).toEqual({ type: "required" });
  });

  it("keeps a message an extension sends from beforeTurn on the conversation", async () => {
    const agent = await turn("turn-message");
    const texts = await agent.activeTexts();
    // Before the reply, as Think places it.
    expect(texts.slice(0, 2)).toEqual([
      "user: start",
      "user: from the extension"
    ]);
    expect(texts[2]?.startsWith("assistant: ")).toBe(true);
  });

  it("applies them in a sub-agent, through the root", async () => {
    const parent = await getAgentByName(
      env.ThinkExtensionTurnParent,
      `turn-facet-${crypto.randomUUID()}`
    );
    expect((await parent.kidChat("start")).done).toBe(true);
    const { count, toolChoices } = await parent.kidCalls();
    expect(count).toBe(1);
    expect(toolChoices[0]).toEqual({ type: "required" });
    const texts = await parent.kidTexts();
    expect(texts.slice(0, 2)).toEqual([
      "user: start",
      "user: from the extension"
    ]);
    await vi.waitFor(async () =>
      expect(await parent.kidStreamed()).toBe("hello")
    );
  });

  it("gives a sub-agent's host binding its path and its root's jurisdiction", async () => {
    // Local runs have no jurisdictions, so this checks what the loopback is
    // given; it looks the root up in that jurisdiction, as parentAgent() does.
    const agent = await getAgentByName(
      env.ThinkExtensionTurnAgent,
      `turn-props-${crypto.randomUUID()}`
    );
    const path = [
      { className: "Root", name: "r" },
      { className: "Kid", name: "k" }
    ];
    expect(await agent.hostPropsForTest(path, "eu")).toEqual([
      expect.objectContaining({ agentPath: path, rootJurisdiction: "eu" })
    ]);
    // A root agent's props are as before.
    const [rootProps] = await agent.hostPropsForTest(
      [{ className: "Root", name: "r" }],
      "eu"
    );
    expect(rootProps).toEqual({
      agentPath: undefined,
      rootJurisdiction: undefined
    });
  });

  it("gives onChunk the streamed text", async () => {
    const agent = await turn("turn-chunks");
    await vi.waitFor(async () =>
      expect(await agent.streamedText()).toBe("hello")
    );
  });
});
