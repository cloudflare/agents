# Agents Microsite

This is the microsite for the Agents project, showcasing features, usage examples etc.

Built with **Astro** and deployed to Cloudflare Workers.

## Getting Started

First, install dependencies and build the Agents SDK, which the MCP server imports. Run this in the root of the repo:

```bash
pnpm install
pnpm exec nx build agents
```

Then run the development server, in `site/agents`:

```bash
npm start
```

Open [http://localhost:4321](http://localhost:4321) with your browser to see the result. The [MCP server](#agents-mcp-server) runs with it, at `/mcp`.

## Cloudflare Deployment

The site is built with Astro and deployed to Cloudflare Workers. This builds and deploys it:

```bash
npm run deploy
```

## Tech Stack

- **Astro** - Modern web framework
- **React** - For interactive components with partial hydration
- **Tailwind CSS** - Utility-first CSS framework
- **Framer Motion** - Animation library
- **GSAP** - Advanced animations
- **Cloudflare Workers** - Deployment platform

# Agents MCP Server

[![Add to Cursor](https://img.shields.io/badge/Add%20to-Cursor-blue)](https://cursor.com/en-US/install-mcp?name=cloudflare-agents&config=eyJ1cmwiOiJodHRwczovL2FnZW50cy5jbG91ZGZsYXJlLmNvbS9tY3AifQ%3D%3D)
[![Add to VS Code](https://img.shields.io/badge/Add%20to-VS%20Code-blue)](vscode:mcp/install?%7B%22name%22%3A%22cloudflare-agents%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fagents.cloudflare.com%2Fmcp%22%7D)

This is an MCP server for anyone building with Agents SDK. It exposes just 1 tool.

```json
{
  "name": "search-agent-docs",
  "description": "Token efficient search of the Cloudflare Agents SDK documentation",
  "inputSchema": {
    "query": {
      "type": "string",
      "description": "query string to search for eg. 'agent hibernate', 'schedule tasks'"
    },
    "k": {
      "type": "number",
      "optional": true,
      "default": 5,
      "description": "number of results to return"
    }
  }
}
```

## Usage

Connect to this MCP server to any MCP Client that supports remote MCP servers.

```txt
https://agents.cloudflare.com/mcp
```

## How it works

It pulls the docs from Github, chunks them with a recursive chunker, and indexes them with Orama. The index is cached in KV for 1 day. Search is BM25 with stemming enabled for better results. This allows "hibernation" to match with "hibernate" allowing for more natural language queries.

### Ratelimiting

To avoid ratelimiting by GitHub, you can set the `GITHUB_TOKEN` secret with `npx cf workers secrets update GITHUB_TOKEN --worker agents-site`. For local development, copy `src/.env_example` to `.env` and replace the placeholder with a real token. Without a token, skip this step: GitHub rejects the placeholder, and searches fail.

## Development

The server runs with the site at `http://localhost:4321/mcp`: see [Getting Started](#getting-started).

You can test this server with the MCP Inspector.

```bash
npx @modelcontextprotocol/inspector
```

## Deployment

To deploy this server to Cloudflare Workers, you can use the following command:

```bash
npm run deploy
```
