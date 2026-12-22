import { env } from "cloudflare:workers";
import * as ai from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import type { MCPClientManager } from "../../mcp/client";
import { memoryExporter, otlpTracing } from "../../observability";
import { wrapAISDK } from "../../observability/ai";
import { wrapTools } from "../../observability/ai/wrapper/tools";
import { RecordingTracer } from "../observability/recording-tracer";
import { withMcpHarness } from "../shared/mcp-harness";

type Tools = Record<
  string,
  { execute: (...args: unknown[]) => Promise<unknown> }
>;

/** Connects to the test McpAgent over RPC, as `addMcpServer(name, env.MCP_OBJECT)` does. */
async function connectRpc(manager: MCPClientManager): Promise<string> {
  const name = `tool-spans-${crypto.randomUUID()}`;
  const { id } = await manager.connect(`rpc:${name}`, {
    transport: { type: "rpc", namespace: env.MCP_OBJECT, name }
  });
  await manager.discoverIfConnected(id);
  return id;
}

/** Registers a server on the network whose `callTool` is `callTool`. */
async function stubHttp(
  manager: MCPClientManager,
  callTool: () => Promise<never>
): Promise<string> {
  await manager.registerServer("remote", {
    url: "https://mcp.example.com/mcp?token=secret",
    name: "remote",
    callbackUrl: "http://localhost:3000/callback",
    client: {},
    transport: { type: "streamable-http" }
  });
  const conn = manager.mcpConnections.remote;
  conn.connectionState = "ready";
  conn.client.callTool = callTool;
  return "remote";
}

/** Runs `execute` as a tool the AI SDK wrapper traces, and returns its span. */
async function traceTool(execute: () => unknown) {
  const tracer = new RecordingTracer();
  const tools = wrapTools(tracer, { lookup: { execute } }, false, {}) as Tools;
  const outcome = await tools.lookup
    .execute({}, { toolCallId: "call-1", messages: [] })
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
  expect(tracer.spans).toHaveLength(1);
  return { span: tracer.spans[0], outcome };
}

describe("MCP tool calls on execute_tool spans", () => {
  it("describes the call, both ends of it and how it went", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await connectRpc(manager);
      const tools = manager.getAITools({ serverId: id });
      const key = Object.keys(tools).find((k) => k.endsWith("_greet"))!;
      const tracer = new RecordingTracer();
      const wrapped = wrapTools(tracer, tools, false, {}) as Tools;

      const result = await wrapped[key].execute(
        { name: "Ada" },
        { toolCallId: "call-1", messages: [] }
      );

      expect(tracer.spans.map((s) => s.name)).toEqual([`execute_tool ${key}`]);
      const { attributes } = tracer.spans[0];
      expect(attributes).toMatchObject({
        "gen_ai.operation.name": "execute_tool",
        // The name the model called; the server's own is separate.
        "gen_ai.tool.name": key,
        "gen_ai.tool.type": "extension",
        "mcp.method.name": "tools/call",
        "mcp.protocol.version": expect.any(String),
        "jsonrpc.request.id": expect.stringMatching(/^\d+$/),
        "cloudflare.mcp.tool.name": "greet",
        "cloudflare.mcp.client.name": "test-client",
        "cloudflare.mcp.client.version": "1.0.0",
        "cloudflare.mcp.server.name": "test-server",
        "cloudflare.mcp.server.version": "1.0.0",
        "cloudflare.mcp.outcome": "success",
        "cloudflare.mcp.response.size": JSON.stringify(result).length
      });
      // An RPC server isn't on the network.
      expect(attributes).not.toHaveProperty("server.address");
      expect(attributes).not.toHaveProperty("network.transport");
      expect(attributes).not.toHaveProperty("error.type");
    }));

  it("records a failed MCP tool as tool_error, through any wrapper", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await connectRpc(manager);
      const [, failing] = Object.entries(
        manager.getAITools({ serverId: id })
      ).find(([name]) => name.endsWith("_failingTool"))!;

      const { span, outcome } = await traceTool(() =>
        failing.execute!({}, {} as never)
      );

      expect(outcome).toMatchObject({ error: { message: "always fails" } });
      expect(span.attributes).toMatchObject({
        "gen_ai.tool.type": "extension",
        "cloudflare.mcp.tool.name": "failingTool",
        "cloudflare.mcp.outcome": "tool_error",
        "cloudflare.mcp.response.size": expect.any(Number),
        "error.type": "tool_error"
      });
      expect(span.status).toEqual({ code: "error" });
    }));

  it("leaves a tool that handles an isError result itself successful", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await connectRpc(manager);

      const { span, outcome } = await traceTool(async () => {
        await manager.callTool({ serverId: id, name: "failingTool" });
        return "handled";
      });

      expect(outcome).toEqual({ value: "handled" });
      expect(span.attributes["cloudflare.mcp.outcome"]).toBe("tool_error");
      expect(span.attributes).not.toHaveProperty("error.type");
      expect(span.status).toBeUndefined();
    }));

  it("records the first call of a tool that makes several", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await connectRpc(manager);

      const { span } = await traceTool(async () => {
        await manager.callTool({
          serverId: id,
          name: "greet",
          arguments: { name: "Ada" }
        });
        await manager.callTool({ serverId: id, name: "failingTool" });
      });

      expect(span.attributes).toMatchObject({
        "gen_ai.tool.name": "lookup",
        "cloudflare.mcp.tool.name": "greet",
        "cloudflare.mcp.outcome": "success"
      });
    }));

  it("describes a call a streaming tool makes", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await connectRpc(manager);
      const tracer = new RecordingTracer();
      const tools = wrapTools(
        tracer,
        {
          stream: {
            async *execute() {
              yield "calling";
              yield await manager.callTool({
                serverId: id,
                name: "greet",
                arguments: { name: "Ada" }
              });
            }
          }
        },
        false,
        {}
      ) as unknown as Record<
        string,
        { execute: (...args: unknown[]) => AsyncIterable<unknown> }
      >;

      for await (const _ of tools.stream.execute({}, { toolCallId: "c" })) {
        // Drain it.
      }

      expect(tracer.spans[0].attributes).toMatchObject({
        "cloudflare.mcp.tool.name": "greet",
        "cloudflare.mcp.outcome": "success"
      });
    }));

  it("leaves a tool that calls no MCP server a function", async () => {
    const { span } = await traceTool(async () => "ok");
    expect(span.attributes["gen_ai.tool.type"]).toBe("function");
    expect(span.attributes).not.toHaveProperty("mcp.method.name");
  });

  it("records a server's host and port, and nothing else of its URL", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await stubHttp(manager, async () => {
        throw new TypeError("fetch failed");
      });

      const { span } = await traceTool(() =>
        manager.callTool({ serverId: id, name: "lookup" })
      );

      expect(span.attributes).toMatchObject({
        "server.address": "mcp.example.com",
        "server.port": 443,
        "network.transport": "tcp",
        "network.protocol.name": "http",
        "cloudflare.mcp.outcome": "server_error",
        "error.type": "TypeError"
      });
      expect(JSON.stringify(span.attributes)).not.toContain("secret");
    }));

  it.each([
    [{ code: -32602 }, "invalid_request", "-32602", "-32602"],
    [{ code: -32603 }, "server_error", "-32603", "-32603"],
    [{ code: "REQUEST_TIMEOUT" }, "server_error", undefined, "Error"],
    [{ status: 403 }, "auth_failed", undefined, "Error"],
    [
      { name: "UnauthorizedError" },
      "auth_failed",
      undefined,
      "UnauthorizedError"
    ],
    [{ name: "AbortError" }, "cancelled", undefined, undefined]
  ])("records %o as %s", (fields, outcome, rpcCode, errorType) =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const error = Object.assign(new Error("failed"), fields);
      const id = await stubHttp(manager, async () => {
        throw error;
      });

      const { span, outcome: settled } = await traceTool(() =>
        manager.callTool({ serverId: id, name: "lookup" })
      );

      expect(settled).toHaveProperty("error");
      expect(span.attributes["cloudflare.mcp.outcome"]).toBe(outcome);
      expect(span.attributes["rpc.status_code"]).toBe(rpcCode);
      expect(span.attributes["error.type"]).toBe(errorType);
    })
  );

  it("records a call its caller aborted as cancelled", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await stubHttp(manager, async () => {
        throw new Error("stopped");
      });

      const { span } = await traceTool(() =>
        manager.callTool(
          { serverId: id, name: "lookup" },
          { signal: AbortSignal.abort() }
        )
      );

      expect(span.attributes["cloudflare.mcp.outcome"]).toBe("cancelled");
    }));

  it("describes calls on AI SDK v7 spans over OTLP", () =>
    withMcpHarness(async (harness) => {
      const manager = harness.createManager();
      const id = await connectRpc(manager);
      const tools = manager.getAITools({ serverId: id });
      const named = (suffix: string) =>
        Object.keys(tools).find((k) => k.endsWith(suffix))!;
      const exporter = memoryExporter();
      const tracing = otlpTracing({ exporter, runtime: null });
      const usage = {
        inputTokens: {
          cacheRead: undefined,
          cacheWrite: undefined,
          noCache: 1,
          total: 1
        },
        outputTokens: { reasoning: undefined, text: 1, total: 1 }
      };
      let requests = 0;
      const model = new MockLanguageModelV4({
        doGenerate: async () =>
          requests++ === 0
            ? {
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call-1",
                    toolName: named("_greet"),
                    input: JSON.stringify({ name: "Ada" })
                  },
                  {
                    type: "tool-call",
                    toolCallId: "call-2",
                    toolName: named("_failingTool"),
                    input: "{}"
                  }
                ],
                finishReason: { raw: "tool-calls", unified: "tool-calls" },
                usage,
                warnings: []
              }
            : {
                content: [{ type: "text", text: "done" }],
                finishReason: { raw: "stop", unified: "stop" },
                usage,
                warnings: []
              }
      });

      await wrapAISDK(ai, { tracing }).generateText({
        model,
        prompt: "Greet Ada",
        stopWhen: ai.isStepCount(2),
        tools: tools as ai.ToolSet
      });
      await tracing.flush();

      const spanOf = (name: string) =>
        exporter.spans().find((s) => s.name === `execute_tool ${named(name)}`);
      expect(spanOf("_greet")).toMatchObject({
        attributes: {
          "gen_ai.tool.type": "extension",
          "mcp.method.name": "tools/call",
          "cloudflare.mcp.tool.name": "greet",
          "cloudflare.mcp.outcome": "success"
        },
        status: { code: 0 }
      });
      expect(spanOf("_failingTool")).toMatchObject({
        attributes: {
          "cloudflare.mcp.outcome": "tool_error",
          "error.type": "tool_error"
        },
        status: { code: 2 }
      });
    }));
});
