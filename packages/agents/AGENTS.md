# AGENTS.md — packages/agents

The core Agents SDK, published to npm as `agents`. This is the most complex package in the monorepo.

## Package exports

Each export maps to a public entry point that users `import` from. These are the boundaries of the public API — changes here need a changeset.

| Import path                               | Source file(s)                                | Purpose                                                                                                                                       |
| ----------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents`                                  | `src/index.ts`                                | Agent base class, routing, connections, RPC, state, scheduling, SQL                                                                           |
| `agents/client`                           | `src/client.ts`                               | Browser/Node WebSocket client (`AgentClient`) via partysocket                                                                                 |
| `agents/lifecycle`                        | `src/lifecycle/index.ts`                      | Composable Durable Object lifecycle and hibernating connections                                                                               |
| `agents/harness/pi`                       | `src/harness/pi/index.ts`                     | pi-durable hosted in a Durable Object (`PiHarness`)                                                                                           |
| `agents/harness/think`                    | `src/harness/think/index.ts`                  | Experimental: Think's agent loop as a Lifecycle capability (`ThinkHarness`, `ThinkChat`)                                                      |
| `agents/harness/container`                | `src/harness/container/index.ts`              | Experimental: an agent CLI (Claude Code, Codex) in a Container, driven from a Durable Object (`ContainerHarness`, presets, `ContainerEgress`) |
| `agents/harness/container/daemon`         | `src/harness/container/daemon/index.ts`       | Experimental: the runtime-agnostic core of the daemon that runs in the container                                                              |
| `agents/harness/container/runtime`        | `src/harness/container/runtime/index.ts`      | Experimental: the daemon's Node runtime and `cliAdapter`, for images that bring their own CLI                                                 |
| `agents/harness/store`                    | `src/harness/store/index.ts`                  | Experimental: a harness-agnostic session store on a Durable Object's SQLite (`HarnessStore`)                                                  |
| `agents/react`                            | `src/react.tsx`                               | `useAgent` React hook, state sync, RPC from components                                                                                        |
| `agents/chat`                             | `src/chat/index.ts`                           | Shared chat primitives used by `@cloudflare/ai-chat` and `@cloudflare/think`                                                                  |
| `agents/chat/transport`                   | `src/chat/transport.ts`                       | Framework-neutral WebSocket chat transport for AI SDK clients                                                                                 |
| `agents/mcp`                              | `src/mcp/index.ts`                            | Compatibility barrel plus retained legacy `McpAgent`/transport APIs                                                                           |
| `agents/mcp/server`                       | `src/mcp/server/index.ts`                     | Isolated Agents wrapper for SDK v2 stateless servers                                                                                          |
| `agents/mcp/client`                       | `src/mcp/client/index.ts`                     | MCP client manager (connect to remote MCP servers from an Agent)                                                                              |
| `agents/email`                            | `src/email.ts`                                | Email routing, resolvers, header signing                                                                                                      |
| `agents/workflows`                        | `src/workflows.ts`                            | `AgentWorkflow` — Workflows integrated with Agents                                                                                            |
| `agents/schedule`                         | `src/schedule.ts`                             | Deprecated scheduling-parser compatibility entry point                                                                                        |
| `agents/internal`                         | `src/internal/index.ts`                       | Internal sibling-package support for Think and AIChatAgent (Inbox, Approvals, KeepAlive, event logs, declared schedules). Not a public API    |
| `agents/schedules`                        | `src/schedules/index.ts`                      | Dependency-light Lifecycle Scheduler primitive and runtime types                                                                              |
| `agents/schedules/parser`                 | `src/schedules/parser.ts`                     | Zod-based natural-language scheduling prompt and schema helpers                                                                               |
| `agents/observability`                    | `src/observability/index.ts`                  | Observability event types and emitters; `experimental_registerOpenTelemetry()` (OpenTelemetry API on Workers tracing)                         |
| `agents/observability/pi`                 | `src/observability/pi/index.ts`               | Experimental: OpenTelemetry GenAI traces of a pi-durable harness (`piTracing`), sent to the `otlp` binding                                    |
| `agents/models/ai-sdk`                    | `src/models/ai-sdk/index.ts`                  | `createAI` for the AI SDK — model ids on `env.AI.run`, vendor model objects on AI Gateway's provider-native path                              |
| `agents/models/pi-ai`                     | `src/models/pi-ai/index.ts`                   | `createAI` for pi-ai — Workers AI ids, vendor models routed through AI Gateway                                                                |
| `agents/ai-chat-agent`                    | `src/ai-chat-agent.ts`                        | Legacy AI chat agent (prefer `@cloudflare/ai-chat`)                                                                                           |
| `agents/ai-react`                         | `src/ai-react.tsx`                            | Legacy AI React hooks (prefer `@cloudflare/ai-chat`)                                                                                          |
| `agents/tsconfig`                         | `agents.tsconfig.json`                        | Shared TypeScript config for all projects in the repo                                                                                         |
| `agents/vite`                             | `src/vite.ts`                                 | Vite plugin — TC39 decorator transforms and the `turndown` stub                                                                               |
| `agents/skills`                           | `src/skills/index.ts`                         | Agent Skills — `SKILL.md` parser, Workspace/R2/manifest sources, catalog, runner                                                              |
| `agents/skills/tools/ai-sdk`              | `src/skills/tools/ai-sdk.ts`                  | AI SDK tools for a skill catalog — `createSkillTools`                                                                                         |
| `agents/skills/runner`                    | `src/skills/runner.ts`                        | Experimental skill script runner (`runner`); loads `just-bash` and codemode                                                                   |
| `agents/experimental/webmcp`              | `src/experimental/webmcp.ts`                  | WebMCP adapter — bridges MCP tools to Chrome's `navigator.modelContext`                                                                       |
| `agents/browser`                          | `src/browser/index.ts`                        | `Browser`, `browserRun()`, `BrowserSession`, CDP helpers, Quick Action primitives, deprecated `BrowserConnector` (needs codemode)             |
| `agents/browser/ai`                       | `src/browser/ai.ts`                           | Deprecated AI SDK tools — `createBrowserTools` (codemode) + `createQuickActionTools`                                                          |
| `agents/browser/ai-sdk`                   | `src/browser/tools/ai-sdk.ts`                 | AI SDK `browserTool` for a persistent `Browser` (+ `createQuickActionTools` re-export)                                                        |
| `agents/browser/tanstack-ai`              | `src/browser/tools/tanstack-ai.ts`            | TanStack AI `browserTool` for a persistent `Browser` (+ deprecated `createBrowserTools`)                                                      |
| `agents/browser/pi`                       | `src/browser/tools/pi.ts`                     | pi-durable `browserTool` for a persistent `Browser`                                                                                           |
| `agents/websearch`                        | `src/web/search/index.ts`                     | Web Search API sources (`createAIWebSearch`, `createHTTPWebSearch`), `WebSearchError`, renderer                                               |
| `agents/websearch/pi`                     | `src/web/search/tools/pi.ts`                  | pi harness `webSearchTool`                                                                                                                    |
| `agents/websearch/ai-sdk`                 | `src/web/search/tools/ai-sdk.ts`              | AI SDK `webSearchTool`                                                                                                                        |
| `agents/websearch/tanstack-ai`            | `src/web/search/tools/tanstack-ai.ts`         | TanStack AI `webSearchTool`                                                                                                                   |
| `agents/webfetch`                         | `src/web/fetch/index.ts`                      | Direct fetch source (`createDirectWebFetch`), `fetchWeb()`, `WebFetchError`, renderer                                                         |
| `agents/webfetch/pi`                      | `src/web/fetch/tools/pi.ts`                   | pi harness `webFetchTool`                                                                                                                     |
| `agents/webfetch/ai-sdk`                  | `src/web/fetch/tools/ai-sdk.ts`               | AI SDK `webFetchTool`                                                                                                                         |
| `agents/webfetch/tanstack-ai`             | `src/web/fetch/tools/tanstack-ai.ts`          | TanStack AI `webFetchTool`                                                                                                                    |
| `agents/voice`                            | `src/voice/index.ts`                          | Voice server mixins, contracts, Workers AI providers, text, and SFU helpers                                                                   |
| `agents/voice/types`                      | `src/voice/types.ts`                          | Dependency-light Voice protocol and provider contracts                                                                                        |
| `agents/voice/client`                     | `src/voice/client.ts`                         | Framework-neutral browser Voice client                                                                                                        |
| `agents/voice/react`                      | `src/voice/react.tsx`                         | React Voice hooks                                                                                                                             |
| `agents/voice/errors`                     | `src/voice/errors.ts`                         | Provider error and logging helpers                                                                                                            |
| `agents/voice/workers-ai`                 | `src/voice/workers-ai.ts`                     | Workers AI speech providers                                                                                                                   |
| `agents/voice/sfu`                        | `src/voice/sfu.ts`                            | Realtime SFU and audio conversion helpers                                                                                                     |
| `agents/voice/text`                       | `src/voice/text.ts`                           | Sentence and streamed-text helpers                                                                                                            |
| `agents/experimental/channels`            | `src/experimental/channels/index.ts`          | Turn protocol, Channels capability and ChannelGateway                                                                                         |
| `agents/experimental/channels/email`      | `src/experimental/channels/email/index.ts`    | Email Channel: Workers Email sending and MIME ingress                                                                                         |
| `agents/experimental/channels/slack`      | `src/experimental/channels/slack/index.ts`    | Slack Channel                                                                                                                                 |
| `agents/experimental/channels/telegram`   | `src/experimental/channels/telegram/index.ts` | Telegram Channel                                                                                                                              |
| `agents/experimental/channels/web`        | `src/experimental/channels/web/index.ts`      | Web Channel and its wire protocol                                                                                                             |
| `agents/experimental/channels/web/client` | `src/experimental/channels/web/client.ts`     | Browser client for the Web Channel                                                                                                            |
| `agents/experimental/channels/web/ai-sdk` | `src/experimental/channels/web/ai-sdk.ts`     | AI SDK ChatTransport over the Web Channel                                                                                                     |

`@cloudflare/think` and the pi harness (`agents/harness/pi`) consume `agents/skills`.

## Source layout

```
src/
  index.ts              # Agent class (~6000 lines) — the core of everything
  client.ts             # AgentClient (browser WebSocket client)
  react.tsx             # useAgent hook
  sub-routing.ts        # Nested /sub/... routing helpers + getSubAgentByName
  email.ts              # Email routing utilities
  workflows.ts          # AgentWorkflow base class
  schedule.ts           # Deprecated parser compatibility re-export
  schedules/            # Scheduler capability, runtime types, and parsing helpers
  serializable.ts       # RPC serialization types
  types.ts              # Shared message type enums
  utils.ts              # Helpers (camelCaseToKebabCase, etc.)
  internal_context.ts   # Agent compatibility re-export of lifecycle host context
  agent-routing.ts      # Agent URL routing, named lookup, CORS, placement, retries

  lifecycle/            # Public Durable Object lifecycle composition
    index.ts            # Intentionally small public lifecycle surface
    current-agent.ts    # LifecycleObject host context and getCurrentAgent()
    durable-object-lifecycle.ts # Runtime handlers and capabilities
    connection.ts       # Hibernating WebSocket connection management

  chat/                 # Shared chat toolkit (mostly for sibling packages)
    index.ts            # Barrel for shared chat primitives
    lifecycle.ts        # Shared hook/result types (AIChatAgent + Think)
    protocol.ts         # Chat protocol constants
    turn-queue.ts       # Serialized chat turns / concurrency strategies
    resumable-stream.ts # Chunk persistence + replay
    ...                 # Sanitization, tool-state, continuation, etc.

  mcp/                  # MCP (Model Context Protocol) subsystem
    index.ts            # Compatibility barrel; public legacy imports stay stable
    types.ts            # Shared MCP types
    rpc.ts              # RPC transports shared by client + server
    abort.ts            # Shared abort/race helper
    client/             # MCP client submodule (agents/mcp/client)
      index.ts          # Public exports for agents/mcp/client
      manager.ts        # MCPClientManager: public API and Lifecycle hooks, delegates to:
      servers.ts        #   each server's connection life; decides retry or stop after a failure
      authorization.ts  #   links, OAuth callbacks, re-authorization during requests
      connection.ts
      rpc.ts            # Persisted RPC binding restoration
      storage.ts
      catalog.ts
      invoker.ts
      runtime.ts
      transports.ts
      errors.ts
      do-oauth-client-provider.ts
      x402.ts           # x402 payment protocol for MCP
    server/             # MCP server submodule (agents/mcp/server)
      index.ts          # Isolated SDK v2 stateless server entry
      handler-stateless.ts # SDK v2 Worker wrapper (Stateless + Legacy compatibility)
      handler-legacy-compat.ts # SDK v2 transport for Legacy compatibility
      handler-compat.ts # v1/v2 compatibility overload retained on agents/mcp
      legacy-agent.ts   # Deprecated SDK v1 McpAgent implementation
      handler-legacy.ts # Explicit SDK v1 handler
      transport.ts      # McpAgent SSE + Streamable HTTP transports
      worker-transport.ts
      auth-context.ts
      event-store.ts
      sse-keepalive.ts
      utils.ts

  observability/        # Observability event system and tracing
    index.ts            # agents/observability barrel
    emitter.ts          # genericObservability (imported by the main entry)
    base.ts
    agent.ts            # Agent-level events
    mcp.ts              # MCP-level events
    tracing/            # Native Workers tracing: AgentTracer, native span types
    otel/               # experimental_registerOpenTelemetry(): OpenTelemetry API on native tracing
    pi/                 # agents/observability/pi: GenAI spans from pi-durable's telemetry, OTLP/JSON export

  codemode/             # Experimental code generation
    ai.ts

  models/               # Model providers (one createAI() per framework, same skeleton)
    core/               # Framework-neutral, not exported: binding transport, gateway options, Workers AI ids, SSE, errors
      transport.ts      #   env.AI.run + env.AI.gateway(id).run (universal), envelope unwrap, errors
      settings.ts       #   AISettings (binding only), GatewayOptions/ModelOptions, option merging
      catalog.ts        #   WorkersAIModelId + per-modality id types (Workers AI only)
      gateway-providers.ts # AI Gateway provider table: vendor host -> slug, endpoint, auth headers to strip
      chat-completions/ # Workers AI <-> strict OpenAI chat-completions compat (quirk table, request/response/stream)
      sse.ts            #   SSE decoder TransformStream
      errors.ts         #   CloudflareAIError + status classification
      images.ts         #   image input helpers
    ai-sdk/             # agents/models/ai-sdk — AI SDK v4 models over core
      index.ts          #   createAI + public types (the only public entry)
      settings.ts       #   ModelOptions, fallback legs, providerOptions.cloudflare parsing
      errors.ts         #   APICallError lift over core errors
      transport.ts      #   core transport with errors lifted
      models/           #   language.ts (model ids, env.AI.run), gateway.ts (model objects, provider-native), embedding/image/
                        #   transcription/speech/reranking/decision/modality.ts, fallback.ts
      wires/            #   chat-completions.ts, shared.ts (model ids speak chat completions; objects bring their own wire)
    pi-ai/              # agents/models/pi-ai — pi-ai models over core
      index.ts          #   createAI + public types
      settings.ts       #   pi call options -> resolved request
      catalog.ts        #   Workers AI models + pi's Cloudflare AI Gateway registry lookup
      routing.ts        #   pi model -> gateway provider slug + endpoint
      errors.ts         #   pi error events + diagnostics
      models/           #   language.ts, fallback.ts, image.ts
      wires/            #   chat-completions.ts, responses.ts, anthropic.ts, shared.ts (pi's own converters)

  skills/               # Agent Skills (https://agentskills.io)
    index.ts            # Package entry
    skill.ts            # Skill type and spec frontmatter rules (SkillName, no yaml)
    resource.ts         # Resource paths, kinds, encodings
    result.ts           # SkillResult — expected failures as values
    source.ts           # SkillSource port, listings, shared directory indexer
    workspace.ts        # workspace() source (Computer Workspace, read live)
    r2.ts               # r2() source (read-only R2-backed skills)
    manifest.ts         # manifest() source (skills defined in code; fromManifest alias)
    catalog.ts          # loadSkillCatalog — merge sources, prompt, activation
    markdown.ts         # parseSkill / formatSkill (SKILL.md text, loads yaml)
    tree.ts             # Shared directory indexer for Workspace and R2
    tools/ai-sdk.ts     # createSkillTools — AI SDK tools (agents/skills/tools/ai-sdk)
    script.ts           # Script runner types
    script-workspace.ts # Workspace access for running scripts
    runner.ts           # Experimental script runner (agents/skills/runner) + capability bridge

  experimental/         # Experimental features (published but unstable)
    webmcp.ts           # WebMCP adapter (browser-side, uses MCP SDK client)

  browser/              # Browser Run integration (experimental)
    index.ts            # Barrel for agents/browser
    browser-run.ts      # Low-level Browser Run REST/binding calls + errors
    cdp-connection.ts   # CdpConnection — one Chrome DevTools Protocol WebSocket
    browser.ts          # Browser — one named persistent browser (Lifecycle capability)
    providers/          # browserRun() + its adapter; provider-adapter.ts is the internal seam Browser calls
    connector.ts        # deprecated BrowserConnector — codemode connector + session helpers
    session-store.ts    # Durable session-id store + sweep
    live-view.ts        # Live View URL minting shared by Browser and BrowserConnector
    spec.ts             # CDP protocol spec loader (cdp.spec())
    quick-actions.ts    # Stateless Quick Action primitives (browserMarkdown, …)
    ai.ts               # deprecated createBrowserTools (codemode) + createQuickActionTools (deprecated)
    session.ts          # BrowserSession — one run's CDP session: active tab, handles, error hints, report
    browser-functions.ts # the `browser` API model code calls: functions, docs, CDP rules
    sandbox.ts          # runs browserTool's code in a Dynamic Worker with a `browser` global
    browser-tool.ts     # harness-neutral browserTool core shared by the tools/ adapters
    truncate.ts         # truncateResult, copied from codemode
    tool-helpers.ts     # model-output + ctx helpers shared by ai.ts and the tools/ adapters
    tanstack-ai.ts      # legacy createBrowserTools for TanStack AI (re-exported by tools/tanstack-ai.ts)
    tools/              # browserTool adapters for a persistent Browser: ai-sdk.ts, tanstack-ai.ts, pi.ts

  web/                  # Tools that reach the public web
    url-policy.ts       # URL + host checks shared by web_fetch and Think's fetch tools
    abortable.ts        # Race a promise against an AbortSignal
    search/             # web_search tool over Cloudflare's Web Search API (beta)
      index.ts          # Barrel for agents/websearch
      contract.ts       # Tool name, description, input/output types, renderer
      source.ts         # WebSearchSource: AI binding + HTTP sources, WebSearchError
      tool.ts           # harness-neutral core shared by the adapters
      tools/            # pi.ts, ai-sdk.ts, tanstack-ai.ts adapters; input-schema.ts (zod, shared)
    fetch/              # web_fetch tool: read a URL as Markdown, JSON, or text (beta)
      index.ts          # Barrel for agents/webfetch, plus fetchWeb()
      contract.ts       # Tool name, description, input/output types, windowing, renderer
      source.ts         # WebFetchSource, createDirectWebFetch, WebFetchError
      convert.ts        # Content-type classification, charset decoding, toMarkdown, JSON
      tool.ts           # harness-neutral core shared by the adapters
      tools/            # pi.ts, ai-sdk.ts, tanstack-ai.ts adapters; input-schema.ts (zod, shared)

  voice/                # Voice server, client, React, provider, SFU, and text entries
  channels/             # Messaging core and Channels: slack/, telegram/, email/, web/

  core/                 # Internal utilities
    events.ts           # DisposableStore
```

## Build

```bash
pnpm run build          # runs tsx scripts/build.ts
```

Uses **tsdown** (ESM-only, with .d.ts generation and sourcemaps). Build entry points are explicitly listed in `scripts/build.ts` — if you add a new export, add it there too.

After build, `oxfmt --write` formats the generated `.d.ts` files.

The `check:exports` script at the repo root verifies that every `exports` entry in `package.json` has a corresponding file in `dist/`.

## Testing

> Repo-wide coverage rollup (feature × layer, CI→layer mapping, skip debt):
> [`../../design/test-coverage-matrix.md`](../../design/test-coverage-matrix.md).

Multiple separate test suites, each with its own vitest config:

### Workers tests (`src/tests/`)

```bash
pnpm run test:workers   # or: pnpm exec vitest -r src/tests
```

Runs inside the Workers runtime via `@cloudflare/vitest-plugin`. Uses a `wrangler.jsonc` to configure Durable Object bindings, queues, workflows, etc. Tests cover: state, scheduling, sub-agent routing, callable methods, WebSocket message handling, email routing, MCP protocol, workflows.

### Faking HTTP servers in integration tests

Use [msw](https://mswjs.io) (`setupServer` from `msw/node`) for any server an integration test talks to over HTTP. It intercepts `fetch` across the test isolate, including code running inside Durable Objects, so the code under test uses its real transport and the test reads like a server, not a stub.

- Start it with `server.listen({ onUnhandledRequest: "error" })` so a request with no handler fails the test.
- Don't assign `globalThis.fetch`, `vi.spyOn(globalThis, "fetch")` or `vi.stubGlobal("fetch", ...)`.
- Don't pass a hand-written `fetch` option (for example a transport's `fetch`) just to fake a server.
- Serve real protocol where the repo has it, for example an MCP endpoint built with `createMcpHandler` rather than hand-rolled JSON-RPC.

`src/tests/mcp/integration/` shows the pattern. Some older tests still mock `fetch`; move them to msw when you touch them.

### Lifecycle and capability tests (`src/tests/lifecycle/`, `src/tests/capabilities/`)

Part of the shared workers project — there is no separate Lifecycle vitest
project or wrangler config. `src/tests/lifecycle/` holds one test file per
Lifecycle functionality: runtime handlers, startup (including failure retry),
alarm arbitration, capability events, capability routing, host context,
hibernating WebSockets, identity, disposal, and fetch failures. Capability contract tests
mirror their source module (`src/tests/schedules/capability.test.ts`,
`src/tests/mcp/client-capability.test.ts`) and drive real harness Durable
Objects defined one-per-capability in `src/tests/capabilities/` — see
`src/tests/capabilities/AGENTS.md` for the pattern.

### React tests (`src/react-tests/`)

```bash
pnpm run test:react     # or: pnpm exec vitest -r src/react-tests
```

Runs in **Playwright (Chromium, headless)** via `vitest-browser-react`. A global setup script starts a miniflare worker on port 18787. Tests cover: `useAgent` hook, cache invalidation, cache TTL, state sync.

### Voice tests (`src/voice/tests/`, `src/voice/react-tests/`)

```bash
pnpm run test:voice:workers
pnpm run test:voice:react
```

The Worker project covers the server mixins, provider contracts, wire protocol,
and eviction behavior. The browser project covers the React hooks.

### Channels tests (`src/experimental/channels/__tests__/`)

```bash
pnpm run test:channels
```

The deterministic suite covers the core and each Channel. Live delivery
checks are serial and stay outside the default test target.

### Node tests (`src/node-tests/`)

```bash
pnpm run test:node      # or: pnpm exec vitest --project node
```

Plain Node.js tests for package entry-point bundle isolation.

### WebMCP tests (`src/webmcp-tests/`)

```bash
pnpm run test:webmcp    # or: vitest --project webmcp
```

Runs in **Playwright (Chromium, headless)** via `@vitest/browser-playwright`. Tests the experimental WebMCP adapter: tool discovery, registration, execution relay, watch mode (SSE re-sync), error handling, and edge cases.

### x402 tests (`src/x402-tests/`)

```bash
pnpm run test:x402     # or: pnpm exec vitest --project x402
```

Focused tests for the x402 payment / auth integration.

### Browser connector e2e tests (`src/browser-tests/`)

```bash
pnpm run test:browser   # or: vitest run --config src/browser-tests/vitest.config.ts
```

Spawns a real `wrangler dev` (local Browser Rendering simulator + worker
loader) and exercises the `BrowserConnector` end to end: CDP spec queries,
`browser_execute` runs, and session lifecycle modes (one-shot, dynamic
promotion, reuse + sweep, survive-a-pause, multi-socket probe). Kept out of
the default `test` target so CI's `nx affected -t test` doesn't require
Chromium — run it locally when touching `src/browser/`.

### OpenTelemetry runtime tests (`src/otel-tests/`)

```bash
pnpm run build
pnpm run test:otel-runtime
```

Packs the package, installs it into a scratch Worker with AI SDK v6, runs
`wrangler dev` (a release with native span IDs), and asserts the span tree
through Local Explorer. Not part of the default `test` target. Unit tests for the bridge run in the `node` project
(`src/node-tests/otel/`) against a model of native tracing.

### Chat primitive tests (`src/chat/__tests__/`)

```bash
pnpm exec vitest --project chat
```

Low-level tests for shared chat primitives in `src/chat/` (turn queue,
resumable streams, sanitization, etc.). These back both
`@cloudflare/ai-chat` and `@cloudflare/think`.

### Type-level tests (`src/tests-d/`)

Files ending in `.test-d.ts`. These use `expectTypeOf` / `assertType` to verify TypeScript types at compile time. They're checked by the typecheck script, not by vitest directly.

### E2E tests (`src/e2e-tests/`)

```bash
pnpm run test:e2e       # or: pnpm exec vitest run -c src/e2e-tests/vitest.config.ts
```

End-to-end tests that start real workers and exercise managed-fiber and facet
recovery across process termination.

### Evals (`evals/`)

```bash
pnpm run evals          # runs evalite inside evals/
```

AI evaluation suite (scheduling accuracy, etc.). Requires API keys in `.env`.

## Key architecture notes

- **Agent directly extends `DurableObject` and composes `Lifecycle`** — the lifecycle installs request, alarm, and always-hibernating WebSocket entry points. Agent adds state sync, RPC, scheduling, SQL, MCP client, email, and workflows.
- **State sync is bidirectional** — `this.setState()` on the server broadcasts to all connected clients; `agent.setState()` from the client sends to the server. Both directions use the same message format (`MessageType.CF_AGENT_STATE`).
- **Client RPC is decorator-gated** — methods on Agent subclasses must use `@callable()` before clients can invoke them through `agent.call("methodName", args)` or `agent.stub.methodName(...)`. Serialization constraints are enforced by the `Serializable` type system (`src/serializable.ts`).
- **Sub-agents are facets** — `subAgent(Cls, name)` creates or resolves a child DO colocated on the same machine. Clients reach a child via `/agents/{parent}/{name}/sub/{child}/{name}` and `useAgent({ sub: [...] })`. Parents gate access with `onBeforeSubAgent`; children reach their parent with `parentAgent(Cls)` or `parentPath`.
- **Lifecycle owns the job queue and the physical alarm** — capabilities and the host push jobs (`capability` + `fn` + due time + payload) into the `cf_agents_jobs` table; Lifecycle drives due jobs as an alarm event loop with retry, deferral, and the memory-limit circuit breaker, and derives the physical alarm from queue state. Queue mutations re-arm automatically. Each capability keeps its own durable state rather than depending on Scheduler.
- **Scheduling uses cron-schedule** — `Scheduler` is the vocabulary over the job queue: it validates schedules, resolves named callbacks, and pushes jobs whose `fn` is the callback name. `Agent` installs the same primitive and delegates `this.schedule()` and related APIs to it. Schedules persist in SQLite and survive hibernation.
- **MCP has separate package boundaries** — `mcp/server/index.ts` is the Stateless Worker wrapper; `mcp/client/manager.ts` (exported from `mcp/client/index.ts`) connects Agents to external servers; `mcp/index.ts` is a compatibility barrel for retained Legacy APIs whose implementation lives in `mcp/server/legacy-agent.ts`.
- **Telemetry has an independent schema version** — `instrumentation_scope.version` is hardcoded to `"1"`; it is not the package version. Notify Workers Observability and any other downstream consumers before bumping it.

## Boundaries

- Every new public export needs: an entry in `package.json` `exports`, a build entry in `scripts/build.ts`, and a changeset
- `src/index.ts` is very large (~6000 lines) — be surgical with edits, understand the full context before changing
- `agents/chat` is published and versioned, but treat it as a sibling-package support layer first, not a broad user-facing surface. Prefer documenting `@cloudflare/ai-chat` / `@cloudflare/think` directly unless a primitive is intentionally shared.
- The lifecycle substrate is vendored under `src/lifecycle` and ISC-attributed. Keep `agents/lifecycle` small: no alternate WebSocket modes, speculative phases, or second Durable Object base class.
- Peer dependencies (`ai`, `@ai-sdk/*`, `react`, `zod`) are optional — guard usage with runtime checks or separate entry points
- Keep Voice and Channels out of `src/index.ts`; their explicit subpaths protect core imports from browser, React, provider, and MIME code
- Keep individual Channels (Slack, Telegram, Email, Web) out of `src/experimental/channels/index.ts`; import internal Voice and chat helpers through relative paths rather than package self-imports

## Related

- **User-facing docs** for the SDK live in `/docs/agents` (see `/docs/AGENTS.md` for writing guidelines)
- **Design decisions** about the SDK live in `/design` (see `/design/AGENTS.md`)
