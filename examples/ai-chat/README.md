# AI Chat Example

A complete chat application built with `@cloudflare/ai-chat` showcasing the recommended patterns.

## What it demonstrates

**Server (`src/server.ts`):**

- `toUIMessageStreamResponse()` -- the simplest streaming pattern
- [`browserTool`](../../docs/agents/browse-the-web.md#persistent-browser) from `agents/browser/ai-sdk` -- one Chromium browser that stays open between turns, so tabs, cookies and logins carry over
- Server-side tools with `execute` (weather lookup)
- Client-side tools without `execute` (browser timezone)
- Tool approval with `needsApproval` (calculation with amount threshold)
- `pruneMessages()` for managing LLM context in long conversations
- `maxPersistedMessages` for storage management
- client resumable streaming on reconnect, plus always-on Durable Object eviction recovery: an interrupted turn (deploy/OOM/hibernation mid-stream) self-resumes from its persisted partial, and clients see a live "recovering…" status (also replayed on reconnect)

**Client (`src/client.tsx`):**

- `useAgentChat` with `onToolCall` for client-side tool execution
- `addToolApprovalResponse` for approve/reject UI
- `body` option for sending custom data with every request
- Tool part rendering, including inline browser screenshots
- Kumo design system components

## Running

```bash
npm install
npm start
```

Uses Workers AI (no API key needed) with `@cf/deepseek-ai/deepseek-v4.1-flash-1017`.

The Browser Run binding is configured with `remote: true`, so the browser runs remotely while the rest of the Worker runs locally. No separate browser process is required.

## Try it

- "Open https://example.com and tell me the page title" -- opens the page and reads its title
- Then "Follow the link on that page and tell me where it goes" -- continues in the same browser, on the page left open by the last turn
- "Visit https://developers.cloudflare.com/agents/ and summarize the page" -- opens a page and reads its text
- "Take a screenshot of https://example.com" -- captures the page and renders the image inline
- "Visit https://example.com, list its links, and take a screenshot" -- several steps in one request
- "What's the weather in London?" -- server-side tool, executes automatically
- "What timezone am I in?" -- client-side tool, browser provides the result
- "What is 5000 + 3000?" -- asks for approval first, because a number is over 1000
- Have a long conversation -- old tool calls are pruned from LLM context automatically

An idle browser closes after 10 minutes, and the next request starts a new one. Pass `keepAliveMs` (up to 20 minutes) to `browserRun()` to keep it longer. **Clear** empties the chat and closes the browser too, so its tabs, cookies and logins are gone.

## Before you deploy it

This example has no sign-in, and every visitor connects to the same `ChatAgent` instance. They share one chat and one browser, including its tabs and any sites it is logged in to. Before you put it somewhere public, add authentication and give each user their own instance: see [Routing with Authentication](../../docs/agents/routing.md#routing-with-authentication).
