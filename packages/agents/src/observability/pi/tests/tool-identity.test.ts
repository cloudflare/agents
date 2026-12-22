import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall
} from "@earendil-works/pi-ai";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { describeMcpToolCall } from "../../mcp-tool-call";
import type { ExportedSpan, PiToolCall, PiTracingOptions } from "../index";
import { openTestAgent } from "./harness";

const Forecast = obj({ city: str() });

const agents: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
});

/** Has the model call a `forecast` tool once, and returns the call's span. */
async function forecastSpan(
  identifyTool?: PiTracingOptions["identifyTool"],
  work: () => Promise<unknown> = async () => {}
): Promise<ExportedSpan> {
  const tool: ToolRegistration<typeof Forecast> = {
    name: "forecast",
    description: "Get a forecast.",
    parameters: Forecast,
    replay: "safe",
    execute: async () => {
      await work();
      return { output: [{ type: "text", text: "sunny" }] };
    }
  };
  // SAFETY: as `TOOLS` in ./harness: pi validates arguments against the tool's own schema.
  const extension: Extension = {
    name: "forecasts",
    tools: [tool as ToolRegistration]
  };
  const agent = await openTestAgent({
    responses: [
      fauxAssistantMessage(fauxToolCall("forecast", { city: "London" }), {
        stopReason: "toolUse"
      }),
      fauxAssistantMessage(fauxText("Sunny."))
    ],
    extensions: [extension],
    ...(identifyTool ? { identifyTool } : {})
  });
  agents.push(agent);
  expect((await agent.ask("Forecast?")).status).toBe("done");
  const spans = (await agent.spans()).filter(
    (s) => s.attributes["gen_ai.operation.name"] === "execute_tool"
  );
  expect(spans).toHaveLength(1);
  return spans[0];
}

const mcpCall = () =>
  describeMcpToolCall(
    "get_forecast",
    () => ({
      url: new URL("https://weather.example.com/mcp"),
      transport: "streamable-http",
      protocolVersion: "2025-11-25",
      sessionId: undefined,
      client: { name: "agent", version: "1.0.0" },
      server: { name: "weather", version: "2.0.0" }
    }),
    undefined,
    async () => ({ content: [] })
  );

describe("pi tool identity", () => {
  it("names and types a call as identifyTool says, but for tracing's own keys", async () => {
    const calls: PiToolCall[] = [];
    const span = await forecastSpan((call) => {
      calls.push(call);
      return {
        name: "weather.forecast",
        type: "datastore",
        attributes: {
          "app.region": "eu",
          "gen_ai.tool.name": "ignored",
          "pi.anything": "ignored"
        }
      };
    });

    expect(calls).toEqual([
      { name: "forecast", arguments: { city: "London" } }
    ]);
    expect(span.name).toBe("execute_tool weather.forecast");
    expect(span.attributes).toMatchObject({
      "gen_ai.tool.name": "weather.forecast",
      "gen_ai.tool.type": "datastore",
      "app.region": "eu"
    });
    expect(span.attributes).not.toHaveProperty("pi.anything");
  });

  it("names the span with shortName when name is too long to", async () => {
    const name = "x".repeat(300);
    const span = await forecastSpan(() => ({ name, shortName: "short" }));
    expect(span.name).toBe("execute_tool short");
    expect(span.attributes["gen_ai.tool.name"]).toBe(name);
  });

  it("keeps pi's name when identifyTool throws or says nothing", async () => {
    for (const identify of [
      () => undefined,
      () => {
        throw new Error("no");
      }
    ]) {
      const span = await forecastSpan(identify);
      expect(span.name).toBe("execute_tool forecast");
      expect(span.attributes["gen_ai.tool.type"]).toBe("function");
    }
  });

  it("describes an MCP call the tool makes on its span", async () => {
    const span = await forecastSpan(undefined, mcpCall);
    expect(span.name).toBe("execute_tool forecast");
    expect(span.attributes).toMatchObject({
      "gen_ai.tool.name": "forecast",
      "gen_ai.tool.type": "extension",
      "mcp.method.name": "tools/call",
      "server.address": "weather.example.com",
      "cloudflare.mcp.tool.name": "get_forecast",
      "cloudflare.mcp.server.name": "weather",
      "cloudflare.mcp.outcome": "success",
      "cloudflare.mcp.response.size": 14
    });
  });

  it("keeps the type identifyTool gave an MCP call", async () => {
    const span = await forecastSpan(() => ({ type: "datastore" }), mcpCall);
    expect(span.attributes["gen_ai.tool.type"]).toBe("datastore");
    expect(span.attributes["mcp.method.name"]).toBe("tools/call");
  });
});
