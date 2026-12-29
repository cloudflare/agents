/**
 * Tests for the Executor interface contract and DynamicWorkerExecutor.
 *
 * Uses the Vitest plugin — tests run inside a real Workers runtime
 * with a real WorkerLoader binding, no mocks needed.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { env, RpcTarget } from "cloudflare:workers";
import {
  DynamicWorkerExecutor,
  ToolDispatcher,
  type ResolvedProvider
} from "../executor";
import { createCodeTool } from "../tool";

type ToolFns = Record<string, (...args: unknown[]) => Promise<unknown>>;

/** Helper to wrap raw fns into the default "codemode" provider. */
function codemodeProvider(fns: ToolFns): ResolvedProvider {
  return { name: "codemode", fns };
}

describe("ToolDispatcher", () => {
  it("should dispatch tool calls and return JSON result", async () => {
    const double = vi.fn(async (...args: unknown[]) => {
      const input = args[0] as Record<string, unknown>;
      return { doubled: (input.n as number) * 2 };
    });
    const fns: ToolFns = { double };
    const dispatcher = new ToolDispatcher(fns);

    const resJson = await dispatcher.call("double", JSON.stringify({ n: 5 }));
    const data = JSON.parse(resJson);

    expect(data.result).toEqual({ doubled: 10 });
    expect(double).toHaveBeenCalledWith({ n: 5 });
  });

  it("should return error for unknown tool", async () => {
    const dispatcher = new ToolDispatcher({});

    const resJson = await dispatcher.call("nonexistent", "{}");
    const data = JSON.parse(resJson);

    expect(data.error).toContain("nonexistent");
  });

  it("should return error when tool function throws", async () => {
    const fns: ToolFns = {
      broken: async () => {
        throw new Error("something broke");
      }
    };
    const dispatcher = new ToolDispatcher(fns);

    const resJson = await dispatcher.call("broken", "{}");
    const data = JSON.parse(resJson);

    expect(data.error).toBe("something broke");
  });

  it("should report the error name when a tool throws an empty message", async () => {
    const dispatcher = new ToolDispatcher({
      broken: async () => {
        throw new Error("");
      }
    });

    const data = JSON.parse(await dispatcher.call("broken", "{}"));

    expect(data.error).toBe("Error");
  });

  it("should dispatch omitted args as no arguments", async () => {
    const noArgs = vi.fn(async (...args: unknown[]) => args);
    const fns: ToolFns = { noArgs };
    const dispatcher = new ToolDispatcher(fns);

    const resJson = await dispatcher.call("noArgs");
    const data = JSON.parse(resJson);

    expect(data.result).toEqual([]);
    expect(noArgs).toHaveBeenCalledWith();
  });

  it("should preserve Uint8Array results", async () => {
    const dispatcher = new ToolDispatcher({
      bytes: async () => new Uint8Array([1, 2, 3])
    });

    const resJson = await dispatcher.call("bytes", "{}");
    const data = JSON.parse(resJson);

    expect(data.result).toEqual({
      __codemode_binary_v1__: "Uint8Array",
      data: "AQID"
    });
  });
});

describe("DynamicWorkerExecutor", () => {
  it("should return error and logs when the thrown value cannot be stringified", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const bodies = [
      "throw Object.create(null)",
      'throw { toString() { throw new Error("no string"); } }',
      'const e = new Error("m"); Object.defineProperty(e, "message", { get() { throw new Error("no message"); } }); throw e'
    ];
    for (const body of bodies) {
      const result = await executor.execute(
        `async () => { console.log("seen"); ${body}; }`,
        [codemodeProvider({})]
      );
      expect(result.error).toBe("Unserializable error thrown");
      expect(result.logs).toEqual(["seen"]);
    }
  });

  it("should return a string error and logs when an error's message is not a string", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const cases = [
      ["42", "Error: 42"],
      ['Symbol("s")', "Unserializable error thrown"]
    ];
    for (const [message, error] of cases) {
      const result = await executor.execute(
        `async () => { console.log("seen"); const e = new Error("m"); e.message = ${message}; throw e; }`,
        [codemodeProvider({})]
      );
      expect(result.error).toBe(error);
      expect(result.logs).toEqual(["seen"]);
    }
  });

  it("should report an error thrown with an empty message", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const failed = await executor.execute(
      'async () => { throw new Error(""); }',
      [codemodeProvider({})]
    );
    expect(failed.error).toBe("Error");
    const ok = await executor.execute("async () => { return undefined; }", [
      codemodeProvider({})
    ]);
    expect(ok.error).toBeUndefined();
  });

  it("should report an empty string thrown by code", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const result = await executor.execute('async () => { throw ""; }', [
      codemodeProvider({})
    ]);
    expect(result.error).toBe("");
  });

  it("should fail the run when a tool throws an empty message", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    for (const thrown of [new Error(""), ""]) {
      const result = await executor.execute(
        'async () => { const v = await codemode.boom({}); return { got: v === undefined ? "undefined" : v }; }',
        [
          codemodeProvider({
            boom: async () => {
              throw thrown;
            }
          })
        ]
      );
      expect(result.result).toBeUndefined();
      expect(result.error).toBe("Error");
    }
  });

  it("should support a provider named result", async () => {
    const echo = vi.fn(async (...args: unknown[]) => {
      return (args[0] as { msg: string }).msg;
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const result = await executor.execute(
      'async () => result.echo({ msg: "hello" })',
      [{ name: "result", fns: { echo } }]
    );
    expect(result.error).toBeUndefined();
    expect(result.result).toBe("hello");
    expect(echo).toHaveBeenCalledTimes(1);
  });

  it("should support a provider named __result", async () => {
    const echo = vi.fn(async (...args: unknown[]) => {
      return (args[0] as { msg: string }).msg;
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const result = await executor.execute(
      'async () => __result.echo({ msg: "hello" })',
      [{ name: "__result", fns: { echo } }]
    );
    expect(result.error).toBeUndefined();
    expect(result.result).toBe("hello");
    expect(echo).toHaveBeenCalledTimes(1);
  });

  it("should execute simple code that returns a value", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("async () => 42", [
      codemodeProvider({})
    ]);
    expect(result.result).toBe(42);
    expect(result.error).toBeUndefined();
  });

  it("should call tool functions via codemode proxy", async () => {
    const add = vi.fn(async (...args: unknown[]) => {
      const input = args[0] as Record<string, unknown>;
      return (input.a as number) + (input.b as number);
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      "async () => await codemode.add({ a: 3, b: 4 })",
      [codemodeProvider({ add })]
    );

    expect(result.result).toBe(7);
    expect(add).toHaveBeenCalledWith({ a: 3, b: 4 });
  });

  it("should preserve Uint8Array tool arguments and results", async () => {
    const accept = vi.fn(async (...args: unknown[]) => {
      const input = args[0] as { bytes: Uint8Array };
      expect(input.bytes).toBeInstanceOf(Uint8Array);
      return input.bytes;
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => {
        const bytes = await codemode.accept({ bytes: new Uint8Array([1, 2, 3]) });
        return { isBytes: bytes instanceof Uint8Array, values: Array.from(bytes) };
      }`,
      [codemodeProvider({ accept })]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ isBytes: true, values: [1, 2, 3] });
  });

  it("should preserve Uint8Array positional tool arguments and results", async () => {
    const accept = vi.fn(async (...args: unknown[]) => {
      const [path, bytes] = args as [string, Uint8Array];
      expect(path).toBe("/x.bin");
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(bytes)).toEqual([1, 2, 3]);
      return bytes;
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => {
        const bytes = await state.accept("/x.bin", new Uint8Array([1, 2, 3]));
        return { isBytes: bytes instanceof Uint8Array, values: Array.from(bytes) };
      }`,
      [{ name: "state", fns: { accept } }]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ isBytes: true, values: [1, 2, 3] });
  });

  it("should preserve ArrayBuffer tool arguments and results", async () => {
    const accept = vi.fn(async (...args: unknown[]) => {
      const input = args[0] as { buffer: ArrayBuffer };
      expect(input.buffer).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(input.buffer))).toEqual([4, 5, 6]);
      return input.buffer;
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => {
        const buffer = await codemode.accept({
          buffer: new Uint8Array([4, 5, 6]).buffer
        });
        return {
          isBuffer: buffer instanceof ArrayBuffer,
          values: Array.from(new Uint8Array(buffer))
        };
      }`,
      [codemodeProvider({ accept })]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ isBuffer: true, values: [4, 5, 6] });
  });

  it("should preserve only visible bytes from ArrayBuffer views", async () => {
    const accept = vi.fn(async (...args: unknown[]) => {
      const input = args[0] as { bytes: Uint8Array };
      expect(input.bytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(input.bytes)).toEqual([20, 30]);
      return input.bytes;
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => {
        const source = new Uint8Array([10, 20, 30, 40]);
        const view = source.subarray(1, 3);
        const bytes = await codemode.accept({ bytes: view });
        return Array.from(bytes);
      }`,
      [codemodeProvider({ accept })]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual([20, 30]);
  });

  it("should handle multiple sequential tool calls", async () => {
    const getWeather = vi.fn(async () => ({ temp: 72 }));
    const searchWeb = vi.fn(async (...args: unknown[]) => {
      const input = args[0] as Record<string, unknown>;
      return { results: [`news about ${input.query as string}`] };
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const code = `async () => {
      const weather = await codemode.getWeather({});
      const news = await codemode.searchWeb({ query: "temp " + weather.temp });
      return { weather, news };
    }`;

    const result = await executor.execute(code, [
      codemodeProvider({ getWeather, searchWeb })
    ]);
    expect(result.result).toEqual({
      weather: { temp: 72 },
      news: { results: ["news about temp 72"] }
    });
    expect(getWeather).toHaveBeenCalledTimes(1);
    expect(searchWeb).toHaveBeenCalledTimes(1);
  });

  it("should return a clear error for provider names reserved by the sandbox codec", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("async () => 42", [
      { name: "__stringifyForCodemode", fns: {} }
    ]);

    expect(result.error).toBe(
      'Provider name "__stringifyForCodemode" is reserved'
    );
  });

  it("should return a clear error for provider names that shadow harness globals", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    for (const name of [
      "Promise",
      "setTimeout",
      "Error",
      "String",
      "console",
      "Object",
      "Proxy",
      "JSON",
      "Math",
      "Uint8Array",
      "ArrayBuffer",
      "btoa",
      "atob"
    ]) {
      const result = await executor.execute("async () => 42", [
        { name, fns: {} }
      ]);
      expect(result.error).toBe(`Provider name "${name}" is reserved`);
    }
  });

  it("should return a clear error for a connector named String", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    class NoopConnector extends RpcTarget {
      async callTool(): Promise<unknown> {
        return null;
      }
    }

    const result = await executor.execute("async () => 42", [], {
      connectors: [{ name: "String", binding: new NoopConnector() }]
    });
    expect(result.error).toBe('Connector name "String" is reserved');
  });

  it("should return error when code throws", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      'async () => { throw new Error("boom"); }',
      [codemodeProvider({})]
    );
    expect(result.error).toBe("boom");
  });

  it("should return an error when code throws a non-Error value", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    for (const [code, expected] of [
      ['async () => { throw "x"; }', "x"],
      ["async () => { throw { code: 1 }; }", "[object Object]"],
      ["async () => { throw null; }", "null"],
      ["async () => { throw undefined; }", "undefined"]
    ]) {
      const result = await executor.execute(code, [codemodeProvider({})]);
      expect(result.error).toBe(expected);
    }
  });

  it("should return error when tool function throws", async () => {
    const fail = vi.fn(async () => {
      throw new Error("tool error");
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      "async () => await codemode.fail({})",
      [codemodeProvider({ fail })]
    );
    expect(result.error).toBe("tool error");
  });

  it("should handle concurrent tool calls via Promise.all", async () => {
    const slow = async (...args: unknown[]) => {
      const input = args[0] as Record<string, unknown>;
      return { id: input.id as number };
    };
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const code = `async () => {
      const [a, b, c] = await Promise.all([
        codemode.slow({ id: 1 }),
        codemode.slow({ id: 2 }),
        codemode.slow({ id: 3 })
      ]);
      return [a, b, c];
    }`;

    const result = await executor.execute(code, [codemodeProvider({ slow })]);
    expect(result.result).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("should capture console.log output", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      'async () => { console.log("hello"); console.warn("careful"); return "done"; }',
      [codemodeProvider({})]
    );

    expect(result.result).toBe("done");
    expect(result.logs).toContain("hello");
    expect(result.logs).toContain("[warn] careful");
  });

  it("should handle code containing backticks and template literals", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      'async () => { return `hello ${"world"}`; }',
      [codemodeProvider({})]
    );

    expect(result.result).toBe("hello world");
  });

  it("should block external fetch by default (globalOutbound: null)", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      'async () => { const r = await fetch("https://example.com"); return r.status; }',
      [codemodeProvider({})]
    );

    // fetch should fail because globalOutbound defaults to null
    expect(result.error).toBeDefined();
  });

  it("should preserve closures in tool functions", async () => {
    const secret = "api-key-123";
    const fns: ToolFns = {
      getSecret: async () => ({ key: secret })
    };
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      "async () => await codemode.getSecret({})",
      [codemodeProvider(fns)]
    );
    expect(result.result).toEqual({ key: "api-key-123" });
  });

  it("should pass limits to loader.load()", async () => {
    const seen: unknown[] = [];
    const loader = {
      load: (code: unknown) => {
        seen.push(code);
        return env.LOADER.load(code as never);
      }
    } as unknown as WorkerLoader;
    const executor = new DynamicWorkerExecutor({
      loader,
      limits: { cpuMs: 5_000, subRequests: 10 }
    });
    const result = await executor.execute("async () => 1", [
      codemodeProvider({})
    ]);
    expect(result.result).toBe(1);
    expect((seen[0] as { limits?: unknown }).limits).toEqual({
      cpuMs: 5_000,
      subRequests: 10
    });
  });

  it("should make custom modules importable in sandbox code", async () => {
    const executor = new DynamicWorkerExecutor({
      loader: env.LOADER,
      modules: {
        "helpers.js": 'export function greet(name) { return "hello " + name; }'
      }
    });

    const code = `async () => {
      const { greet } = await import("helpers.js");
      return greet("world");
    }`;

    const result = await executor.execute(code, [codemodeProvider({})]);
    expect(result.result).toBe("hello world");
    expect(result.error).toBeUndefined();
  });

  it("should not allow custom modules to override executor.js", async () => {
    const executor = new DynamicWorkerExecutor({
      loader: env.LOADER,
      modules: {
        "executor.js": "export default class Evil {}"
      }
    });

    // Should still work normally — the reserved key is ignored
    const result = await executor.execute("async () => 1 + 1", [
      codemodeProvider({})
    ]);
    expect(result.result).toBe(2);
    expect(result.error).toBeUndefined();
  });

  it("should normalize code automatically (strip fences, wrap expressions)", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    // Code wrapped in markdown fences — should be stripped and normalized
    const result = await executor.execute("```js\n1 + 1\n```", [
      codemodeProvider({})
    ]);
    expect(result.result).toBe(2);
    expect(result.error).toBeUndefined();
  });

  it("should normalize bare expressions into async arrow functions", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("42", [codemodeProvider({})]);
    expect(result.result).toBe(42);
    expect(result.error).toBeUndefined();
  });

  it("should work with empty providers array", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("async () => 42", []);
    expect(result.result).toBe(42);
    expect(result.error).toBeUndefined();
  });

  it("should sanitize tool names with hyphens and dots", async () => {
    const listIssues = vi.fn(async () => [{ id: 1, title: "bug" }]);
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    // Note: sanitization happens in createCodeTool (tool.ts), not the executor.
    // The executor receives pre-sanitized names.
    const result = await executor.execute(
      "async () => await codemode.github_list_issues({})",
      [codemodeProvider({ github_list_issues: listIssues })]
    );

    expect(result.result).toEqual([{ id: 1, title: "bug" }]);
    expect(listIssues).toHaveBeenCalledWith({});
  });

  it("should include timeout in execution", async () => {
    const executor = new DynamicWorkerExecutor({
      loader: env.LOADER,
      timeout: 100
    });

    const result = await executor.execute(
      "async () => { await new Promise(r => setTimeout(r, 5000)); return 'done'; }",
      [codemodeProvider({})]
    );

    expect(result.error).toContain("timed out");
  });
});

describe("code that does not compile", () => {
  /** A loader whose Worker fails with `failure` when it is called. */
  function failingLoader(failure: Error): WorkerLoader {
    return {
      load: () => ({
        getEntrypoint: () => ({
          evaluate: async () => {
            throw failure;
          }
        })
      })
    } as unknown as WorkerLoader;
  }

  // Code that stops too early. The runtime names the `}` or `)` we put after
  // it, which its author never wrote.
  const truncated = [
    "async () => {\n  return 1;",
    "async () => { const value =",
    "const x =",
    "const x = // the rest is missing",
    "return 1 +",
    "return [1, 2",
    "```js\nconst x =\n```"
  ];

  it.each([
    ...truncated.map((code) => [code, "Unexpected end of input"]),
    // Here the author did write the brace.
    ["async () => {\n  const x =\n}", "Unexpected token '}'"],
    ["async () => { const x = ; }", "Unexpected token ';'"],
    ["async () => { return 1; }}", "Unexpected token '}'"],
    ["const a = 1;\nconst b = ;\nreturn a;", "Unexpected token ';'"],
    ["Math.max(1, 2", "missing ) after argument list"]
  ])("returns the syntax error in %j", async (code, error) => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    expect(await executor.execute(code, [])).toEqual({
      result: undefined,
      error
    });
  });

  it("returns a syntax error the loader reports as a SyntaxError", async () => {
    const executor = new DynamicWorkerExecutor({
      loader: failingLoader(new SyntaxError("Unexpected token ';'"))
    });
    expect(await executor.execute("async () => { const x = ; }", [])).toEqual({
      result: undefined,
      error: "Unexpected token ';'"
    });
  });

  // The code tool wraps the code before the executor sees it.
  it.each([
    ...truncated.map((code) => [code, "Unexpected end of input"]),
    ["async () => {\n  const x =\n}", "Unexpected token '}'"],
    ["async () => { return 1; }}", "Unexpected token '}'"]
  ])("gives the model the syntax error in %j", async (code, error) => {
    const codeTool = createCodeTool({
      tools: {},
      executor: new DynamicWorkerExecutor({ loader: env.LOADER })
    });
    await expect(
      codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      )
    ).rejects.toThrow(`Code execution failed: ${error}`);
  });

  it("still rejects when the Worker fails for another reason", async () => {
    const failure = new Error("Network connection lost.");
    const executor = new DynamicWorkerExecutor({
      loader: failingLoader(failure)
    });
    await expect(executor.execute("async () => 1", [])).rejects.toBe(failure);
    await expect(executor.execute("async () => {", [])).rejects.toBe(failure);
  });

  it("still rejects when a module the host passed does not compile", async () => {
    const executor = new DynamicWorkerExecutor({
      loader: env.LOADER,
      modules: { "helpers.js": "export const = 1;" }
    });
    await expect(executor.execute("async () => 1", [])).rejects.toThrow(
      "helpers.js"
    );
    // The runtime reports the module even when the code is broken too.
    await expect(executor.execute("const x = ;", [])).rejects.toThrow(
      "helpers.js"
    );
  });

  it.each([
    ["a bare return", "return 42"],
    ["an arrow function", "async () => 42"],
    ["statements", "const a = 40;\nconst b = 2;\na + b"],
    [
      "a using declaration",
      "async () => { using x = { [Symbol.dispose]() {} }; return 42; }"
    ],
    // acorn refuses `import.defer`, V8 compiles it.
    [
      "syntax acorn does not know",
      'if (false) await import.defer("x.js");\nreturn 42;'
    ]
  ])("runs %s", async (_name, code) => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const { result, error } = await executor.execute(code, []);
    expect(error).toBeUndefined();
    expect(result).toBe(42);
  });
});

// ── Multiple provider tests ──────────────────────────────────────────

describe("Multiple providers (namespaces)", () => {
  it("exposes tools under a named provider namespace", async () => {
    const echo = vi.fn(async (args: unknown) => {
      const { msg } = args as { msg: string };
      return { echoed: msg };
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => await myns.echo({ msg: "hello" })`,
      [{ name: "myns", fns: { echo } }]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ echoed: "hello" });
    expect(echo).toHaveBeenCalledWith({ msg: "hello" });
  });

  it("multiple providers each get their own namespace", async () => {
    const storeGet = vi.fn(async () => ({ from: "store" }));
    const cacheGet = vi.fn(async () => ({ from: "cache" }));
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => {
        const a = await store.get({});
        const b = await cache.get({});
        return { a, b };
      }`,
      [
        { name: "store", fns: { get: storeGet } },
        { name: "cache", fns: { get: cacheGet } }
      ]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({
      a: { from: "store" },
      b: { from: "cache" }
    });
    expect(storeGet).toHaveBeenCalledTimes(1);
    expect(cacheGet).toHaveBeenCalledTimes(1);
  });

  it("named provider and codemode.* coexist in the same sandbox", async () => {
    const addFn = vi.fn(async (args: unknown) => {
      const { a, b } = args as { a: number; b: number };
      return a + b;
    });
    const echoFn = vi.fn(async (args: unknown) => {
      const { msg } = args as { msg: unknown };
      return { echoed: msg };
    });
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => {
        const sum = await codemode.add({ a: 3, b: 4 });
        const pong = await echo.ping({ msg: sum });
        return { sum, pong };
      }`,
      [
        { name: "codemode", fns: { add: addFn } },
        { name: "echo", fns: { ping: echoFn } }
      ]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({
      sum: 7,
      pong: { echoed: 7 }
    });
    expect(addFn).toHaveBeenCalledWith({ a: 3, b: 4 });
  });

  it("provider errors propagate as sandbox errors", async () => {
    const failing = async () => {
      throw new Error("provider failed");
    };
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute(
      `async () => await broken.doSomething({})`,
      [{ name: "broken", fns: { doSomething: failing } }]
    );

    expect(result.error).toBe("provider failed");
  });

  it("rejects duplicate provider names", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("async () => 1", [
      { name: "dup", fns: {} },
      { name: "dup", fns: {} }
    ]);

    expect(result.error).toContain("Duplicate");
  });

  it("rejects sanitized tool name collisions", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("async () => 1", [
      {
        name: "codemode",
        fns: {
          "foo-bar": async () => "hyphen",
          foo_bar: async () => "underscore"
        }
      }
    ]);

    expect(result.error).toContain("both sanitize to");
  });

  it("rejects reserved provider names", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("async () => 1", [
      { name: "__dispatchers", fns: {} }
    ]);

    expect(result.error).toContain("reserved");
  });

  it("rejects a provider named __connectors (would shadow the RPC bindings)", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const result = await executor.execute("async () => 1", [
      { name: "__connectors", fns: {} }
    ]);

    expect(result.error).toContain("reserved");
  });
});

describe("provider prelude", () => {
  it("lets a prelude define an own-property fn that shadows the dispatch proxy", async () => {
    const decide = vi.fn(async (...args: unknown[]) => ({
      kind: "execute",
      seq: Number(args[0])
    }));
    const record = vi.fn(async () => true);
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });

    const provider: ResolvedProvider = {
      name: "codemode",
      fns: { decide, record },
      // step() wraps a local closure around host decide/record calls.
      prelude: String.raw`
        codemode.step = async (seq, fn) => {
          const d = await codemode.decide(seq);
          if (d.kind === "replay") return d.result;
          const value = await fn();
          await codemode.record(value);
          return value;
        };`
    };

    const result = await executor.execute(
      `async () => {
        let ran = 0;
        const v = await codemode.step(0, async () => { ran++; return 21 * 2; });
        return { v, ran };
      }`,
      [provider]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ v: 42, ran: 1 });
    expect(decide).toHaveBeenCalledWith(0);
    expect(record).toHaveBeenCalledWith(42);
  });

  it("replays a step result without running the closure", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const provider: ResolvedProvider = {
      name: "codemode",
      fns: {
        decide: async () => ({ kind: "replay", result: "cached" }),
        record: async () => true
      },
      prelude: String.raw`
        codemode.step = async (seq, fn) => {
          const d = await codemode.decide(seq);
          if (d.kind === "replay") return d.result;
          const value = await fn();
          await codemode.record(value);
          return value;
        };`
    };

    const result = await executor.execute(
      `async () => {
        let ran = false;
        const v = await codemode.step(0, async () => { ran = true; return "fresh"; });
        return { v, ran };
      }`,
      [provider]
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ v: "cached", ran: false });
  });
});

// A program may return while a tool call it started is still pending:
// `async () => { t.ping({ x: "slow" }); return 1 }`. The Dynamic Worker is
// counted as in-flight for as long as it has an outstanding call to the host,
// so a pending call must not outlive execute() — otherwise every such program
// leaks a concurrency slot and a Durable Object hits "Dynamic worker
// concurrency limit exceeded" after ten of them.
describe("tool calls left pending when the program returns", () => {
  async function waitFor(check: () => boolean, ms = 2000) {
    const deadline = Date.now() + ms;
    while (!check() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return check();
  }

  // Workers RPC calls `[Symbol.dispose]` on a host RpcTarget once the remote
  // side (the sandbox) has dropped every reference to it and has no call on
  // it outstanding — i.e. once the sandbox no longer holds a request open on
  // the host. Patch the base class to observe that for every target the
  // executor hands the sandbox (connector bindings, tool dispatchers), whether
  // or not it is wrapped.
  let released: RpcTarget[] = [];
  const proto = RpcTarget.prototype as unknown as Record<symbol, unknown>;
  beforeEach(() => {
    released = [];
    proto[Symbol.dispose] = function (this: RpcTarget) {
      released.push(this);
    };
  });
  afterEach(() => {
    delete proto[Symbol.dispose];
  });

  /** A connector binding whose `ping` never settles on the host. */
  class HangingConnector extends RpcTarget {
    calls: Array<{ method: string; args: unknown }> = [];
    callTool(method: string, args: unknown): Promise<unknown> {
      this.calls.push({ method, args });
      return new Promise(() => {});
    }
  }

  it("releases the sandbox's hold on a connector whose call is still pending", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const conn = new HangingConnector();
    const result = await executor.execute(
      `async () => { t.ping({ x: "slow" }); return 1 }`,
      [],
      { connectors: [{ name: "t", binding: conn }] }
    );
    expect(result.error).toBeUndefined();
    expect(result.result).toBe(1);

    // The unawaited call still reaches the host (fire-and-forget works)...
    expect(await waitFor(() => conn.calls.length > 0)).toBe(true);
    expect(conn.calls).toEqual([{ method: "ping", args: { x: "slow" } }]);
    // ...and although the host never settles it, the sandbox must not stay
    // in flight on it once the program has returned.
    expect(await waitFor(() => released.length > 0)).toBe(true);
  });

  it("releases the sandbox's hold on a provider whose call is still pending", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    let calls = 0;
    const result = await executor.execute(
      `async () => { codemode.hang({}); return 1 }`,
      [
        codemodeProvider({
          hang: () => {
            calls++;
            return new Promise(() => {});
          }
        })
      ]
    );
    expect(result.result).toBe(1);
    expect(await waitFor(() => calls > 0)).toBe(true);
    expect(await waitFor(() => released.length > 0)).toBe(true);
  });

  it("does not leak across many programs that leave a connector call pending", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const conn = new HangingConnector();
    // More than the 10 concurrent Dynamic Workers a Durable Object may have.
    for (let i = 0; i < 12; i++) {
      const result = await executor.execute(
        `async () => { t.ping({ i: ${i} }); return ${i} }`,
        [],
        { connectors: [{ name: "t", binding: conn }] }
      );
      expect(result.result).toBe(i);
    }
    expect(await waitFor(() => released.length === 12)).toBe(true);
  });

  it("still delivers results for connector calls the program awaits", async () => {
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    let release: (() => void) | undefined;
    const binding = new (class extends RpcTarget {
      callTool(): Promise<unknown> {
        return new Promise((resolve) => {
          release = () => resolve({ pong: true });
        });
      }
    })();
    const pending = executor.execute(`async () => await t.ping({})`, [], {
      connectors: [{ name: "t", binding }]
    });
    expect(await waitFor(() => release !== undefined)).toBe(true);
    release?.();
    const result = await pending;
    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ pong: true });
  });
});
