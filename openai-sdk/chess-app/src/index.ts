import { createMcpHandler } from "agents/mcp/server";
import { routeAgentRequest } from "agents";
import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";

const getWidgetHtml = async (host: string) => {
  let html = await (await env.ASSETS.fetch("http://localhost/")).text();
  html = html.replace(
    "<!--RUNTIME_CONFIG-->",
    `<script>window.HOST = \`${host}\`;</script>`
  );
  return html;
};

function createServer() {
  const server = new McpServer({ name: "Chess", version: "v1.0.0" });

  // Register a UI resource that ChatGPT can render
  server.registerResource(
    "chess",
    "ui://widget/index.html",
    {},
    async (_uri, ctx) => {
      return {
        contents: [
          {
            uri: "ui://widget/index.html",
            mimeType: "text/html+skybridge",
            text: await getWidgetHtml(ctx.http?.req?.headers.get("host") ?? "")
          }
        ]
      };
    }
  );

  // Register a tool that ChatGPT can call to render the UI
  server.registerTool(
    "playChess",
    {
      title: "Renders a chess game menu, ready to start or join a game.",
      annotations: { readOnlyHint: true },
      _meta: {
        "openai/outputTemplate": "ui://widget/index.html",
        "openai/toolInvocation/invoking": "Opening chess widget",
        "openai/toolInvocation/invoked": "Chess widget opened"
      }
    },
    async () => ({
      content: [
        { type: "text" as const, text: "Successfully rendered chess game menu" }
      ]
    })
  );

  return server;
}

// createMcpHandler builds a fresh server from the factory for every request
const mcpHandler = createMcpHandler(createServer);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(req.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(req, env, ctx);
    }

    return (
      (await routeAgentRequest(req, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;

export { ChessGame } from "./chess";
