/**
 * Tests for createCodeTool — the function that wires tools + executor into
 * a single AI SDK tool.
 */
import { describe, it, expect, vi } from "vitest";
import { createCodeTool } from "../tool";
import { z } from "zod";
import type { ToolDescriptors } from "../tool-types";
import type { Executor, ExecuteResult, ResolvedProvider } from "../executor";

/** A mock executor that records calls and returns configurable results. */
function createMockExecutor(result: ExecuteResult = { result: "ok" }) {
  const calls: {
    code: string;
    fnNames: string[];
    providers: ResolvedProvider[];
  }[] = [];
  const executor: Executor = {
    execute: vi.fn(
      async (
        code: string,
        providersOrFns:
          | ResolvedProvider[]
          | Record<string, (...args: unknown[]) => Promise<unknown>>
      ) => {
        const providers = Array.isArray(providersOrFns)
          ? providersOrFns
          : [{ name: "codemode", fns: providersOrFns }];
        const allFnNames = providers.flatMap((p) => Object.keys(p.fns));
        calls.push({ code, fnNames: allFnNames, providers });
        return result;
      }
    )
  };
  return { executor, calls };
}

describe("createCodeTool", () => {
  const tools: ToolDescriptors = {
    getWeather: {
      description: "Get weather for a location",
      inputSchema: z.object({ location: z.string() }),
      execute: async (_args: unknown) => ({ temp: 72 })
    },
    searchWeb: {
      description: "Search the web",
      inputSchema: z.object({ query: z.string() }),
      execute: async (_args: unknown) => ({ results: [] })
    }
  };

  it("should return a tool with correct structure", () => {
    const { executor } = createMockExecutor();
    const codeTool = createCodeTool({ tools, executor });

    expect(codeTool).toBeDefined();
    expect(codeTool.description).toBeDefined();
    expect(codeTool.execute).toBeDefined();
  });

  it("should include tool names in the description", () => {
    const { executor } = createMockExecutor();
    const codeTool = createCodeTool({ tools, executor });

    expect(codeTool.description).toContain("getWeather");
    expect(codeTool.description).toContain("searchWeb");
  });

  it("should include generated types in the description", () => {
    const { executor } = createMockExecutor();
    const codeTool = createCodeTool({ tools, executor });

    // Should contain the generated TypeScript type names
    expect(codeTool.description).toContain("GetWeatherInput");
    expect(codeTool.description).toContain("SearchWebInput");
    expect(codeTool.description).toContain("declare const codemode");
  });

  it("should support custom description with {{types}} placeholder", () => {
    const { executor } = createMockExecutor();
    const codeTool = createCodeTool({
      tools,
      executor,
      description: "Custom prefix.\n\n{{types}}\n\nCustom suffix."
    });

    expect(codeTool.description).toContain("Custom prefix.");
    expect(codeTool.description).toContain("Custom suffix.");
    expect(codeTool.description).toContain("getWeather");
  });

  it("should pass code and extracted fns to executor", async () => {
    const { executor, calls } = createMockExecutor();
    const codeTool = createCodeTool({ tools, executor });

    await codeTool.execute?.(
      { code: "async () => codemode.getWeather({ location: 'NYC' })" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].code).toBe(
      "async () => codemode.getWeather({ location: 'NYC' })"
    );
    expect(calls[0].fnNames).toContain("getWeather");
    expect(calls[0].fnNames).toContain("searchWeb");
  });

  it("should extract working execute functions from tools", async () => {
    const executeSpy = vi.fn(async (_args: unknown) => ({ temp: 99 }));
    const testTools: ToolDescriptors = {
      myTool: {
        description: "Test",
        inputSchema: z.object({ x: z.number() }),
        execute: executeSpy
      }
    };

    let capturedProviders: ResolvedProvider[] = [];
    const executor: Executor = {
      execute: vi.fn(async (_code: string, p: unknown) => {
        const providers = p as ResolvedProvider[];
        capturedProviders = providers;
        const result = await providers[0].fns.myTool({ x: 42 });
        return { result };
      })
    };

    const codeTool = createCodeTool({ tools: testTools, executor });
    await codeTool.execute?.(
      { code: "async () => null" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(executeSpy).toHaveBeenCalledWith({ x: 42 });
    expect(capturedProviders[0].fns.myTool).toBeDefined();
  });

  it("should skip tools without execute functions", async () => {
    const testTools: ToolDescriptors = {
      withExecute: {
        description: "Has execute",
        inputSchema: z.object({}),
        execute: async () => ({})
      },
      withoutExecute: {
        description: "No execute",
        inputSchema: z.object({})
      }
    };

    let capturedFnNames: string[] = [];
    const executor: Executor = {
      execute: vi.fn(async (_code: string, p: unknown) => {
        const providers = p as ResolvedProvider[];
        capturedFnNames = providers.flatMap((pr) => Object.keys(pr.fns));
        return { result: null };
      })
    };

    const codeTool = createCodeTool({ tools: testTools, executor });
    await codeTool.execute?.(
      { code: "async () => null" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(capturedFnNames).toContain("withExecute");
    expect(capturedFnNames).not.toContain("withoutExecute");
  });

  it("should exclude tools with needsApproval: true from fns and description", async () => {
    const testTools = {
      safeTool: {
        description: "Safe tool",
        inputSchema: z.object({}),
        execute: async () => ({ ok: true })
      },
      dangerousTool: {
        description: "Dangerous tool",
        inputSchema: z.object({}),
        execute: async () => ({ deleted: true }),
        needsApproval: true
      }
    };

    let capturedFnNames: string[] = [];
    const executor: Executor = {
      execute: vi.fn(async (_code: string, p: unknown) => {
        const providers = p as ResolvedProvider[];
        capturedFnNames = providers.flatMap((pr) => Object.keys(pr.fns));
        return { result: null };
      })
    };

    const codeTool = createCodeTool({ tools: testTools, executor });

    expect(codeTool.description).toContain("safeTool");
    expect(codeTool.description).not.toContain("dangerousTool");

    await codeTool.execute?.(
      { code: "async () => null" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(capturedFnNames).toContain("safeTool");
    expect(capturedFnNames).not.toContain("dangerousTool");
  });

  it("should exclude tools with needsApproval as a function", async () => {
    const testTools = {
      normalTool: {
        description: "Normal",
        inputSchema: z.object({}),
        execute: async () => ({})
      },
      approvalFnTool: {
        description: "Approval fn",
        inputSchema: z.object({}),
        execute: async () => ({}),
        needsApproval: async () => true
      }
    };

    let capturedFnNames: string[] = [];
    const executor: Executor = {
      execute: vi.fn(async (_code: string, p: unknown) => {
        const providers = p as ResolvedProvider[];
        capturedFnNames = providers.flatMap((pr) => Object.keys(pr.fns));
        return { result: null };
      })
    };

    const codeTool = createCodeTool({ tools: testTools, executor });

    expect(codeTool.description).not.toContain("approvalFnTool");

    await codeTool.execute?.(
      { code: "async () => null" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(capturedFnNames).toContain("normalTool");
    expect(capturedFnNames).not.toContain("approvalFnTool");
  });

  it("should keep tools with needsApproval: false", async () => {
    const testTools = {
      explicitlySafeTool: {
        description: "Explicitly safe",
        inputSchema: z.object({}),
        execute: async () => ({ ok: true }),
        needsApproval: false
      }
    };

    let capturedFnNames: string[] = [];
    const executor: Executor = {
      execute: vi.fn(async (_code: string, p: unknown) => {
        const providers = p as ResolvedProvider[];
        capturedFnNames = providers.flatMap((pr) => Object.keys(pr.fns));
        return { result: null };
      })
    };

    const codeTool = createCodeTool({ tools: testTools, executor });

    expect(codeTool.description).toContain("explicitlySafeTool");

    await codeTool.execute?.(
      { code: "async () => null" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(capturedFnNames).toContain("explicitlySafeTool");
  });

  it("should return { result, logs } on success", async () => {
    const { executor } = createMockExecutor({
      result: { answer: 42 },
      logs: ["hello", "world"]
    });
    const codeTool = createCodeTool({ tools, executor });

    const output = await codeTool.execute?.(
      { code: "async () => 42" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(output).toEqual({
      result: { answer: 42 },
      logs: ["hello", "world"]
    });
  });

  it("should throw when executor returns error", async () => {
    const { executor } = createMockExecutor({
      result: undefined,
      error: "execution failed"
    });
    const codeTool = createCodeTool({ tools, executor });

    await expect(
      codeTool.execute?.(
        { code: "async () => null" },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      )
    ).rejects.toThrow("Code execution failed: execution failed");
  });

  it("should include console output in error message when logs present", async () => {
    const { executor } = createMockExecutor({
      result: undefined,
      error: "runtime error",
      logs: ["debug info", "[error] something went wrong"]
    });
    const codeTool = createCodeTool({ tools, executor });

    await expect(
      codeTool.execute?.(
        { code: "async () => null" },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      )
    ).rejects.toThrow("Console output:");
  });

  it("should include logs in successful output", async () => {
    const { executor } = createMockExecutor({
      result: "ok",
      logs: ["log line 1", "log line 2"]
    });
    const codeTool = createCodeTool({ tools, executor });

    const output = await codeTool.execute?.(
      { code: "async () => 'ok'" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect((output as unknown as Record<string, unknown>)?.logs).toEqual([
      "log line 1",
      "log line 2"
    ]);
  });

  describe("code normalization", () => {
    it("should pass arrow functions through unchanged", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      await codeTool.execute?.(
        { code: "async () => { return 42; }" },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      expect(calls[0].code).toBe("async () => { return 42; }");
    });

    it("should splice return into last expression in named-function-then-call pattern", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      const code = `const fn = async () => { return 42; };\nfn().catch(console.error);`;
      await codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      // AST normalization wraps the last expression in return(...)
      expect(calls[0].code).toContain("async () => {");
      expect(calls[0].code).toContain("return (fn().catch(console.error))");
    });

    it("should not prepend return to declarations on last line", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      const code = `const x = 1;\nconst y = 2;`;
      await codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      expect(calls[0].code).toContain("async () => {");
      expect(calls[0].code).not.toContain("return const");
    });

    it("should not prepend return to control flow on last line", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      const code = `const items = [];\nif (items.length === 0) { return null; }`;
      await codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      expect(calls[0].code).toContain("async () => {");
      expect(calls[0].code).not.toContain("return if");
    });

    it("should not prepend return when last line already has return", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      const code = `const r = await codemode.getWeather({ location: "NYC" });\nreturn r;`;
      await codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      expect(calls[0].code).toContain("async () => {");
      expect(calls[0].code).toContain("return r;");
      expect(calls[0].code).not.toContain("return return");
    });

    it("should drop redundant parentheses around arrow functions", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      const code = `(async () => { return 42; })`;
      await codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      // The arrow node's range excludes the parentheses; callers re-wrap it
      expect(calls[0].code).toBe("async () => { return 42; }");
    });

    it("should handle template literals with backticks in code", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      const code = 'async () => { return `hello ${"world"}`; }';
      await codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      expect(calls[0].code).toBe(code);
    });

    it("should wrap syntax errors as fallback", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      const code = `this is not valid javascript @#$`;
      await codeTool.execute?.(
        { code },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      // Falls back to wrapping in async arrow
      expect(calls[0].code).toContain("async () => {");
      expect(calls[0].code).toContain(code);
    });

    it("should return empty async arrow for empty/whitespace input", async () => {
      const { executor, calls } = createMockExecutor();
      const codeTool = createCodeTool({ tools, executor });

      await codeTool.execute?.(
        { code: "   " },
        {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
      );

      expect(calls[0].code).toBe("async () => {}");
    });
  });

  it("should resolve named providers without dispatch flags", async () => {
    const testTools: ToolDescriptors = {
      writeFile: {
        description: "Write a file",
        inputSchema: z.object({ path: z.string(), content: z.string() }),
        execute: async (_args: unknown) => ({ ok: true })
      }
    };

    let capturedProviders: ResolvedProvider[] = [];
    const executor: Executor = {
      execute: vi.fn(async (_code: string, p: unknown) => {
        capturedProviders = p as ResolvedProvider[];
        return { result: null };
      })
    };

    const codeTool = createCodeTool({
      tools: [{ tools: testTools, name: "state" }],
      executor
    });

    await codeTool.execute?.(
      { code: "async () => null" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect(capturedProviders[0]).toEqual({
      name: "state",
      fns: { writeFile: expect.any(Function) }
    });
  });

  it("should preserve closure state across multiple calls", async () => {
    let counter = 0;
    const testTools: ToolDescriptors = {
      increment: {
        description: "Increment counter",
        inputSchema: z.object({}),
        execute: async () => ({ count: ++counter })
      }
    };

    const executor: Executor = {
      execute: vi.fn(async (_code: string, p: unknown) => {
        const providers = p as ResolvedProvider[];
        const result = await providers[0].fns.increment({});
        return { result };
      })
    };

    const codeTool = createCodeTool({ tools: testTools, executor });

    const r1 = await codeTool.execute?.(
      { code: "call1" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );
    const r2 = await codeTool.execute?.(
      { code: "call2" },
      {} as unknown as Parameters<NonNullable<typeof codeTool.execute>>[1]
    );

    expect((r1 as unknown as Record<string, unknown>)?.result).toEqual({
      count: 1
    });
    expect((r2 as unknown as Record<string, unknown>)?.result).toEqual({
      count: 2
    });
    expect(counter).toBe(2);
  });
});

describe("createCodeTool output cap", () => {
  it("truncates oversized logs and keeps the result", async () => {
    const { executor } = createMockExecutor({
      result: "RETURNED",
      logs: ["A".repeat(200_000)]
    });
    const t = createCodeTool({
      tools: {
        x: {
          description: "x",
          inputSchema: z.object({}),
          execute: async () => 1
        }
      },
      executor
    });
    const out = (await t.execute!(
      { code: "async () => 1" },
      {} as unknown as Parameters<NonNullable<typeof t.execute>>[1]
    )) as { result: unknown; logs: string[] };
    expect(out.result).toBe("RETURNED");
    expect(JSON.stringify(out).length).toBeLessThan(25_000);
    expect(JSON.stringify(out)).toContain("--- TRUNCATED ---");
  });

  it("truncates console output in the failure message", async () => {
    const { executor } = createMockExecutor({
      result: undefined,
      error: "boom",
      logs: ["A".repeat(200_000)]
    });
    const t = createCodeTool({
      tools: {
        x: {
          description: "x",
          inputSchema: z.object({}),
          execute: async () => 1
        }
      },
      executor
    });
    const err = await Promise.resolve(
      t.execute!(
        { code: "async () => 1" },
        {} as unknown as Parameters<NonNullable<typeof t.execute>>[1]
      )
    ).catch((e: Error) => e);
    expect((err as Error).message.length).toBeLessThan(25_000);
    expect((err as Error).message).toContain("--- TRUNCATED ---");
  });

  it("truncates a huge error and keeps the console output", async () => {
    const { executor } = createMockExecutor({
      result: undefined,
      error: "E".repeat(200_000),
      logs: ["seen", "A".repeat(200_000)]
    });
    const t = createCodeTool({
      tools: {
        x: {
          description: "x",
          inputSchema: z.object({}),
          execute: async () => 1
        }
      },
      executor
    });
    const err = await Promise.resolve(
      t.execute?.(
        { code: "async () => 1" },
        {} as unknown as Parameters<NonNullable<typeof t.execute>>[1]
      )
    ).catch((e: Error) => e);
    const { message } = err as Error;
    expect(message.length).toBeLessThan(25_000);
    expect(message).toMatch(/^Code execution failed: E+\n\n--- TRUNCATED ---/);
    expect(message).toContain("Console output:\nseen\nA");
  });

  async function failureMessage(error: string, logs: string[]) {
    const { executor } = createMockExecutor({ result: undefined, error, logs });
    const t = createCodeTool({
      tools: {
        x: {
          description: "x",
          inputSchema: z.object({}),
          execute: async () => 1
        }
      },
      executor
    });
    const err = await Promise.resolve(
      t.execute?.(
        { code: "async () => 1" },
        {} as unknown as Parameters<NonNullable<typeof t.execute>>[1]
      )
    ).catch((e: Error) => e);
    return (err as Error).message;
  }

  it("keeps a failure message that already fits the budget whole", async () => {
    const error = "E".repeat(12_001);
    const logs = ["A".repeat(11_900)];
    const message = await failureMessage(error, logs);
    expect(message).toBe(
      `Code execution failed: ${error}\n\nConsole output:\n${logs[0]}`
    );
    expect(message.length).toBeLessThanOrEqual(24_000);
  });

  it("keeps a truncated failure message within the budget", async () => {
    const message = await failureMessage("E".repeat(200_000), [
      "A".repeat(200_000)
    ]);
    expect(message.length).toBeLessThanOrEqual(24_000);
    expect(message).toMatch(/^Code execution failed: E+\n\n--- TRUNCATED ---/);
    expect(message).toContain("Console output:\nA");
    expect(message.match(/--- TRUNCATED ---/g)).toHaveLength(2);
  });
});

describe("createCodeTool output cap with no return value", () => {
  it("keeps the result key when logs are truncated", async () => {
    const { executor } = createMockExecutor({
      result: undefined,
      logs: ["A".repeat(200_000)]
    });
    const t = createCodeTool({
      tools: {
        x: {
          description: "x",
          inputSchema: z.object({}),
          execute: async () => 1
        }
      },
      executor
    });
    const out = (await t.execute!(
      { code: "async () => {}" },
      {} as unknown as Parameters<NonNullable<typeof t.execute>>[1]
    )) as { result: unknown; logs: string[] };
    expect(out).toHaveProperty("result");
    expect(out.result).toBeUndefined();
    expect(JSON.stringify(out)).toContain("--- TRUNCATED ---");
  });
});
