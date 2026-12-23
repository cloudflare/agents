# Agents SDK Playground

An interactive demo application showcasing the major feature areas of the Cloudflare Agents SDK. Use it to learn the SDK, test features, and understand how agents work.

## Getting Started

```bash
# Install dependencies
npm install

# Start the development server
npm start
```

Visit http://localhost:5173 to explore the playground.

## Features

The playground is organized into feature categories, each with interactive demos:

### Core

| Demo            | Description                                                              |
| --------------- | ------------------------------------------------------------------------ |
| **State**       | Real-time state synchronization with `setState()` and `onStateChanged()` |
| **Callable**    | RPC methods using the `@callable` decorator                              |
| **Streaming**   | Streaming responses with `StreamingResponse`                             |
| **Schedule**    | One-time and recurring task scheduling                                   |
| **Connections** | WebSocket lifecycle, client tracking, and broadcasting                   |
| **SQL**         | Direct SQLite queries using `this.sql` template literal                  |
| **Routing**     | Agent naming strategies (per-user, shared, per-session)                  |
| **Readonly**    | Read-only agent access                                                   |
| **Retry**       | Retry with backoff and shouldRetry                                       |

### Durable Execution

| Demo       | Description                                           |
| ---------- | ----------------------------------------------------- |
| **Fibers** | Long-running work with checkpoints and recovery hooks |

### Multi-Agent

| Demo           | Description                                                  |
| -------------- | ------------------------------------------------------------ |
| **Supervisor** | Manager-child agent pattern using `getAgentByName()` for RPC |
| **Chat Rooms** | Lobby with room agents for multi-user chat                   |
| **Workers**    | Fan-out parallel processing                                  |
| **Pipeline**   | Chain of responsibility pattern                              |

### AI

| Demo                 | Description                                                            |
| -------------------- | ---------------------------------------------------------------------- |
| **Chat**             | `AIChatAgent` with message persistence and streaming                   |
| **Tools**            | Client-side tool execution with confirmation flows                     |
| **Codemode**         | AI code generation and editing                                         |
| **Agent Tools**      | Delegate chat work to child agents with inline timelines               |
| **Think + Computer** | Assistant runtime with a durable Computer workspace and code execution |

### MCP (Model Context Protocol)

| Demo             | Description                                             |
| ---------------- | ------------------------------------------------------- |
| **Server**       | Creating MCP servers with tools, resources, and prompts |
| **Client**       | Connecting to external MCP servers                      |
| **OAuth**        | OAuth authentication for MCP connections                |
| **Advanced MCP** | Transports, elicitation, codemode, and x402 patterns    |

### Workflows

| Demo         | Description                                              |
| ------------ | -------------------------------------------------------- |
| **Basic**    | Interactive multi-step workflow simulation with progress |
| **Approval** | Human-in-the-loop approval/rejection patterns            |

### Email

| Demo               | Description                                                   |
| ------------------ | ------------------------------------------------------------- |
| **Receive**        | Receive real emails via Cloudflare Email Routing              |
| **Secure Replies** | Send HMAC-signed replies for secure routing back to the agent |

> **Note:** Email demos require deployment to Cloudflare. A warning banner is shown when running locally.

### Product Integrations

| Demo                    | Description                                                |
| ----------------------- | ---------------------------------------------------------- |
| **Integration Stories** | Email, webhooks, push, A2A, x402, and browser-tool stories |

## Project Structure

```
playground/
├── src/
│   ├── demos/           # Demo pages and agent definitions
│   │   ├── core/        # State, callable, streaming, schedule, etc.
│   │   ├── ai/          # Chat, tools, codemode
│   │   ├── durable/     # Fibers and durable execution
│   │   ├── mcp/         # Server, client, OAuth
│   │   ├── multi-agent/ # Supervisor, chat rooms, workers, pipeline
│   │   ├── workflow/    # Basic, approval
│   │   ├── email/       # Receive, secure replies
│   │   └── integrations/ # Product integration explainers
│   ├── components/      # Shared UI components
│   ├── layout/          # App layout (sidebar, wrapper)
│   ├── hooks/           # React hooks (theme, userId, logs)
│   ├── pages/           # Home page
│   ├── client.tsx       # Client entry point
│   ├── server.ts        # Worker entry point
│   └── styles.css       # Tailwind styles
├── testing.md           # Manual testing guide
├── TODO.md              # Planned improvements
└── cloudflare.config.ts # Cloudflare configuration
```

## Testing

See [testing.md](./testing.md) for a comprehensive guide on manually testing every feature.

## Configuration

Each demo has its own Durable Object agent. The full list of agents and workflows is defined in `cloudflare.config.ts`.

## Environment Variables

For the email demos, set `EMAIL_SECRET` for HMAC-signed replies:

For local development, add it to a `.env` file:

```
EMAIL_SECRET=your-secret-for-email-signing
```

The first deploy of a new Worker is refused unless it supplies this secret, even
if you don't plan to use the email demos, so pass the file:

```bash
npx cf deploy --secrets-file .env
```

Every key in the file is uploaded as a secret, whether or not the app declares it.
In this file `$VAR` and `${VAR}` are expanded from your environment, so write a
literal dollar sign as `\$`. Later deploys only need `npm run deploy`. To change
the secret afterwards:

```bash
npx cf workers secrets update EMAIL_SECRET --worker agents-playground
```

## Email Routing Setup

To test the email demos with real emails:

1. Deploy to Cloudflare: `npm run deploy` (for the first deploy, see [Environment Variables](#environment-variables))
2. Go to Cloudflare Dashboard → Email → Email Routing
3. Add a routing rule to forward emails to your Worker
4. Send emails to:
   - `receive+instanceId@yourdomain.com` → ReceiveEmailAgent
   - `secure+instanceId@yourdomain.com` → SecureEmailAgent

## Dark Mode

Click the theme toggle in the sidebar footer to switch between Light and Dark themes.
