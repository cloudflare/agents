# MCP architecture

## Terminology

The codebase uses three deliberately distinct terms:

- **Stateless** — the SDK v2 server and client path. A fresh server instance serves each HTTP request. Stateless Elicitation works through multi-round-trip requests (MRTR).
- **Legacy** — retained SDK v1, sessionful server behavior. `McpAgent`, `createLegacyMcpHandler`, and `WorkerTransport` belong here. Legacy Elicitation uses pushed server-to-client requests.
- **Legacy compatibility** — Legacy protocol requests accepted by the Stateless handler without a session. It uses the SDK v2 web-standard transport, not `WorkerTransport`. Catalog and ordinary operation requests work; session operations, pushed server-to-client requests, and SSE recovery do not.

Exact protocol-version strings remain at wire and conformance boundaries, but are not architecture names.

## Public package boundaries

Stateless server constructors and protocol helpers remain owned by `@modelcontextprotocol/server`:

```ts
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
```

Agents does not re-export `McpServer`. Keeping the ownership boundary explicit has three benefits:

1. applications declare and can audit the exact SDK release they use;
2. upstream SDK documentation and types map directly to the import;
3. multiple installed SDK copies are less likely to be hidden behind an Agents alias.

The tradeoff is one additional import and direct peer installation. That is preferable to coupling Agents releases to ownership of the upstream constructor API.

## Lifecycles

### Client

`MCPClientManager` (`src/mcp/client/manager.ts`) is the public API and the Lifecycle hooks; it decides nothing itself. It keeps one `MCPClientConnection` per server and hands every controller one `McpClientContext` (`context.ts`): the connections, the store, the lanes, storage, and the manager's events. Dependencies point one way, top to bottom:

| Module                      | Owns                                                                                                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `servers.ts`                | Each server's life: register, connect, discover, restore, settle, reconnect, close, remove, migrate. `afterFailure` is the one place that decides retry or stop.                                                  |
| `authorization.ts`          | Links and OAuth: entering `authenticating` (round limit, spent links), callbacks, request recovery, provider creation and storage                                                                                 |
| `status.ts`                 | The transitions both share: stop with a recorded failure, ready, save the session                                                                                                                                 |
| `elicitation.ts`            | Elicitation handlers and the capabilities they advertise                                                                                                                                                          |
| `legacy-connect.ts`         | The deprecated `connect()`                                                                                                                                                                                        |
| `server-store.ts`           | Every SQL statement over `cf_agents_mcp_servers`                                                                                                                                                                  |
| `server-lanes.ts`           | One queue of connection work per server; re-entrant for nested calls                                                                                                                                              |
| `authorization-turns.ts`    | One OAuth flow at a time per connection, so concurrent 401s share one client and one link                                                                                                                         |
| `authorization-rounds.ts`   | The step-up round count, as pure functions                                                                                                                                                                        |
| `agent-servers.ts`          | Agent's `addMcpServer()`, `reconnectMcpServer()` and `getMcpServers()` as functions over the manager: id reuse and migration, callback URL, the result or error a settled server gives, the state sent to clients |
| `oauth-callback.ts`         | Callback recognition and parsing, state checks, code exchange, response rendering                                                                                                                                 |
| `catalog.ts`, `ai-tools.ts` | Paginated catalogs, namespaced listings and filters; AI SDK tool conversion                                                                                                                                       |
| `url-policy.ts`             | Stable server ids; the URL policy (`web/url-policy.ts` with loopback allowed) applied to every request a transport sends, redirects included                                                                      |
| `connection.ts`             | Transport selection, the SDK client, catalogs and the connection-level state machine                                                                                                                              |

`servers.ts` reaches `connectToServer` and `discoverIfConnected` through the manager, so a subclass override (or a test spy) sees internal calls too.

Connect, discovery, establish, OAuth callback completion and restore for one server run through its lane, so they never interleave on one connection.

A connect (add, restore, after the OAuth callback, explicit reconnect) makes the server's quick in-place attempts (`retry`, 3 by default) and then settles. A failure is recorded and stays: nothing retries on a timer, and restore shows it without connecting. This matches Claude Code: a few quick attempts, then `failed` until someone reconnects. A refused authorization skips even the quick attempts: a 401 no link can answer, a 403 left after any step-up, or an OAuth error other than `server_error` / `temporarily_unavailable` records `authorization-failed`; anything else records `connect-failed`.

## Tradeoffs

- `agents/mcp` remains broad for backward compatibility; new servers must opt into `agents/mcp/server` to get the isolated graph.
- Legacy compatibility maximizes client reach but cannot emulate a session. Applications requiring Legacy Elicitation or replay must mount a Legacy server.
- Origin validation is enabled by default. `allowedOriginHostnames: "*"` is only appropriate when trusted upstream middleware enforces the required policy.
- Handler-produced protocol errors remain in-band according to MCP transport semantics. Mapping a downstream tool's authentication failure to the endpoint's HTTP authentication status is a separate API/protocol decision, not part of server entry isolation.
