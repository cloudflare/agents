import { createWorkersAI } from "workers-ai-provider";
import { routeAgentRequest, callable, type AgentContext } from "agents";
import { Browser, browserRun } from "agents/browser";
import { browserTool } from "agents/browser/ai-sdk";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  streamText,
  convertToModelMessages,
  pruneMessages,
  tool,
  isStepCount
} from "ai";
import { z } from "zod";

/**
 * AI Chat Agent showcasing @cloudflare/ai-chat features:
 * - streamText with toUIMessageStreamResponse (simplest pattern)
 * - Server-side tools with execute
 * - A browser that stays open between turns (browserTool)
 * - Client-side tools (no execute, handled via onToolCall)
 * - Tool approval with needsApproval
 * - Message pruning for long conversations
 * - Storage management with maxPersistedMessages
 * - onChatResponse for broadcasting streaming state
 * - Scheduled proactive messages (server-driven)
 */
export class ChatAgent extends AIChatAgent {
  // Keep the last 200 messages in SQLite storage
  maxPersistedMessages = 200;

  // Every turn runs inside a durable fiber with a keepAlive alarm. After an
  // eviction the DO self-wakes, resumes from the persisted partial, and clients
  // see a live "recovering…" status (also replayed on reconnect).

  // Wait for MCP connections to restore after hibernation before processing messages
  waitForMcpConnections = true;

  // One browser per agent. It stays open between turns, so the next message
  // continues with the same tabs and cookies.
  browser = new Browser({ provider: browserRun(this.env.BROWSER) });

  constructor(ctx: AgentContext, env: Env) {
    super(ctx, env);
    this.lifecycle.use(this.browser);
  }

  onStart() {
    // Configure OAuth popup behavior for MCP servers that require authentication
    this.mcp.configureOAuthCallback({
      customHandler: (result) => {
        if (result.authSuccess) {
          return new Response("<script>window.close();</script>", {
            headers: { "content-type": "text/html" },
            status: 200
          });
        }
        return new Response(
          `Authentication Failed: ${result.authError || "Unknown error"}`,
          { headers: { "content-type": "text/plain" }, status: 400 }
        );
      }
    });
  }

  @callable()
  async addServer(name: string, url: string) {
    return await this.addMcpServer(name, url);
  }

  /**
   * Try a failed server again: forgets why it stopped and connects now,
   * returning a new authorization link if the server needs one.
   */
  @callable()
  async reconnectServer(serverId: string) {
    return await this.reconnectMcpServer(serverId);
  }

  @callable()
  async removeServer(serverId: string) {
    await this.removeMcpServer(serverId);
  }

  /** Close the browser, discarding its tabs, cookies and logins. */
  @callable()
  async closeBrowser() {
    await this.browser.close();
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const mcpTools = this.mcp.getAITools();
    const workersai = createWorkersAI({ binding: this.env.AI });

    const tools = {
      // MCP tools from connected servers
      ...mcpTools,

      // Drives the browser with code the model writes, which runs in Dynamic
      // Workers from env.LOADER
      browser: browserTool({ browser: this.browser, loader: this.env.LOADER }),

      // Server-side tool: executes automatically
      getWeather: tool({
        description: "Get the current weather for a city",
        inputSchema: z.object({
          city: z.string().describe("City name")
        }),
        execute: async ({ city }) => {
          // In a real app, call a weather API
          const conditions = ["sunny", "cloudy", "rainy", "snowy"];
          const temp = Math.floor(Math.random() * 30) + 5;
          return {
            city,
            temperature: temp,
            condition:
              conditions[Math.floor(Math.random() * conditions.length)],
            unit: "celsius"
          };
        }
      }),

      // Client-side tool: no execute, handled by onToolCall in the client
      getUserTimezone: tool({
        description:
          "Get the user's timezone from their browser. Use this when you need to know the user's local time.",
        inputSchema: z.object({})
        // No execute -- the client provides the result via onToolCall
      }),

      // Tool with approval: requires user confirmation before executing
      calculate: tool({
        description:
          "Perform a math calculation with two numbers. Requires approval for large numbers.",
        inputSchema: z.object({
          a: z.number().describe("First number"),
          b: z.number().describe("Second number"),
          operator: z
            .enum(["+", "-", "*", "/", "%"])
            .describe("Arithmetic operator")
        }),
        needsApproval: async ({ a, b }) =>
          Math.abs(a) > 1000 || Math.abs(b) > 1000,
        execute: async ({ a, b, operator }) => {
          const ops: Record<string, (x: number, y: number) => number> = {
            "+": (x, y) => x + y,
            "-": (x, y) => x - y,
            "*": (x, y) => x * y,
            "/": (x, y) => x / y,
            "%": (x, y) => x % y
          };
          if (operator === "/" && b === 0) {
            return { error: "Division by zero" };
          }
          return {
            expression: `${a} ${operator} ${b}`,
            result: ops[operator](a, b)
          };
        }
      })
    };

    const result = streamText({
      abortSignal: options?.abortSignal,
      model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
        sessionAffinity: this.sessionAffinity
      }),
      instructions:
        "You are a helpful assistant. You can check the weather, get the user's timezone, " +
        "run calculations, and browse the web with the browser tool. " +
        "Your browser stays open between messages, so continue from the page it's on. " +
        "For calculations with large numbers (over 1000), you need user approval first.",
      // Prune old tool calls and reasoning to save tokens on long conversations.
      // Passing `tools` lets each tool's `toModelOutput` shrink persisted
      // results (e.g. browser screenshots) when history is replayed.
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages, { tools }),
        toolCalls: "before-last-2-messages",
        reasoning: "before-last-message"
      }),
      tools,
      stopWhen: isStepCount(20)
    });

    return result.toUIMessageStreamResponse();
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
