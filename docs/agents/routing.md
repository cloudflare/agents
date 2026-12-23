# Routing

This guide explains how requests are routed to agents, how naming works, and patterns for organizing your agents.

---

## How Routing Works

When a request comes in, `routeAgentRequest()` examines the URL and routes it to the appropriate agent instance:

```
https://your-worker.dev/agents/{agent-name}/{instance-name}
                              └─────┬─────┘ └─────┬──────┘
                            Class name      Unique instance ID
                            (kebab-case)
```

**Example URLs:**

| URL                        | Agent Class | Instance   |
| -------------------------- | ----------- | ---------- |
| `/agents/counter/user-123` | `Counter`   | `user-123` |
| `/agents/chat-room/lobby`  | `ChatRoom`  | `lobby`    |
| `/agents/my-agent/default` | `MyAgent`   | `default`  |

---

## Name Resolution

Agent class names are automatically converted to kebab-case for URLs:

| Class Name    | URL Path                   |
| ------------- | -------------------------- |
| `Counter`     | `/agents/counter/...`      |
| `MyAgent`     | `/agents/my-agent/...`     |
| `ChatRoom`    | `/agents/chat-room/...`    |
| `AIAssistant` | `/agents/ai-assistant/...` |

The router matches both the original name and kebab-case version, so these all work:

- `useAgent({ agent: "Counter" })` → `/agents/counter/...`
- `useAgent({ agent: "counter" })` → `/agents/counter/...`

---

## Basic Usage

### `routeAgentRequest()`

The main entry point for agent routing. Handles both HTTP requests and WebSocket upgrades:

```typescript
import { routeAgentRequest } from "agents";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // Route to agents - returns Response or undefined
    const agentResponse = await routeAgentRequest(request, env);

    if (agentResponse) {
      return agentResponse;
    }

    // No agent matched - handle other routes
    return new Response("Not found", { status: 404 });
  }
};
```

### `getAgentByName()`

Get a specific agent instance for server-side RPC calls or request forwarding:

```typescript
import { getAgentByName, routeAgentRequest } from "agents";

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    // API endpoint that interacts with an agent
    if (url.pathname === "/api/increment") {
      const counter = await getAgentByName(env.Counter, "global-counter");
      const newCount = await counter.increment();
      return Response.json({ count: newCount });
    }

    // Regular agent routing
    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
};
```

---

## Building Agent URLs

Use `buildAgentPath()` when a server, external provider, or client needs the canonical pathname for a known root-first Agent identity. It handles the top-level route and every nested `/sub/...` hop:

```typescript
import { buildAgentPath, buildAgentUrl } from "agents";

const address = [
  { className: "Inbox", name: userId },
  { className: "Chat", name: chatId }
];

buildAgentPath(address, { leafPath: "/callbacks/job" });
// /agents/inbox/{userId}/sub/chat/{chatId}/callbacks/job

buildAgentUrl("https://app.example.com", address, {
  leafPath: "/callbacks/job"
});
// URL("https://app.example.com/agents/inbox/...")
```

Inside an Agent, `this.selfPath` has the required root-first shape. If the root Durable Object binding name differs from its class name, pass that binding name as `rootBinding`. The pathname works for both HTTP and WebSocket traffic. For a custom top-level prefix, pass the same `prefix` to `buildAgentPath()` and `routeAgentRequest()`.

See [Sub-agents](./sub-agents.md#direct-http-and-websocket-urls) for callbacks, webhooks, custom routing, and name-encoding details.

---

## Instance Naming Patterns

The instance name (the last part of the URL) determines which agent instance handles the request. Each unique name gets its own isolated agent with its own state.

### Per-User Agents

Each user gets their own agent instance:

```typescript
// Client
const agent = useAgent({
  agent: "UserProfile",
  name: `user-${userId}` // e.g., "user-abc123"
});
```

```
/agents/user-profile/user-abc123  → User abc123's agent
/agents/user-profile/user-xyz789  → User xyz789's agent (separate instance)
```

### Shared Rooms

Multiple users share the same agent instance:

```typescript
// Client
const agent = useAgent({
  agent: "ChatRoom",
  name: roomId // e.g., "general" or "room-42"
});
```

```
/agents/chat-room/general  → All users in "general" share this agent
```

### Global Singleton

A single instance for the entire application:

```typescript
// Client
const agent = useAgent({
  agent: "AppConfig",
  name: "default" // Or any consistent name
});
```

### Dynamic Naming

Generate instance names based on context:

```typescript
// Per-session
const agent = useAgent({
  agent: "Session",
  name: sessionId
});

// Per-document
const agent = useAgent({
  agent: "Document",
  name: `doc-${documentId}`
});

// Per-game
const agent = useAgent({
  agent: "Game",
  name: `game-${gameId}-${Date.now()}`
});
```

---

## Routing Options

Both `routeAgentRequest()` and `getAgentByName()` accept options for customizing routing behavior.

### CORS

For cross-origin requests (common when your frontend is on a different domain):

```typescript
const response = await routeAgentRequest(request, env, {
  cors: true // Enable default CORS headers
});
```

Or with custom CORS headers:

```typescript
const response = await routeAgentRequest(request, env, {
  cors: {
    "Access-Control-Allow-Origin": "https://myapp.com",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  }
});
```

### Location Hints

For latency-sensitive applications, hint where the agent should run:

```typescript
// With getAgentByName
const agent = await getAgentByName(env.MyAgent, "instance-name", {
  locationHint: "enam" // Eastern North America
});

// With routeAgentRequest (applies to all matched agents)
const response = await routeAgentRequest(request, env, {
  locationHint: "enam"
});
```

Available location hints: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me`

### Jurisdiction

For data residency requirements:

```typescript
// With getAgentByName
const agent = await getAgentByName(env.MyAgent, "instance-name", {
  jurisdiction: "eu" // EU jurisdiction
});

// With routeAgentRequest (applies to all matched agents)
const response = await routeAgentRequest(request, env, {
  jurisdiction: "eu"
});
```

### Props

Since agents are instantiated by the runtime rather than constructed directly, `props` provides a way to pass initialization arguments:

```typescript
const agent = await getAgentByName(env.MyAgent, "instance-name", {
  props: {
    userId: session.userId,
    config: { maxRetries: 3 }
  }
});
```

Props are passed to the agent's `onStart` lifecycle method:

```typescript
class MyAgent extends Agent<Env, State> {
  private userId?: string;
  private config?: { maxRetries: number };

  async onStart(props?: { userId: string; config: { maxRetries: number } }) {
    this.userId = props?.userId;
    this.config = props?.config;
  }
}
```

When using `props` with `routeAgentRequest`, the same props are passed to whichever agent matches the URL. This works well for universal context like authentication:

```typescript
export default {
  async fetch(request, env) {
    const session = await getSession(request);
    return routeAgentRequest(request, env, {
      props: { userId: session.userId, role: session.role }
    });
  }
};
```

For agent-specific initialization, use `getAgentByName` instead where you control exactly which agent receives the props.

### Hooks

`routeAgentRequest` supports hooks for intercepting requests before they reach agents. Each hook receives the request and the Agent the router matched: `className` is the Durable Object binding name in `env`, and `name` is the instance name.

```typescript
const response = await routeAgentRequest(request, env, {
  onBeforeConnect: (req, { className, name }) => {
    // Called before WebSocket connections
    // Return a Response to reject, Request to modify, or void to continue
  },
  onBeforeRequest: (req, { className, name }) => {
    // Called before HTTP requests
    // Return a Response to reject, Request to modify, or void to continue
  }
});
```

These hooks are useful for authentication and validation. See [Routing with Authentication](#routing-with-authentication).

---

## Custom URL Routing

For advanced use cases where you need control over the URL structure, you can bypass the default `/agents/{agent}/{name}` pattern.

### Using `basePath` (Client-Side)

The `basePath` option lets clients connect to any URL path:

```typescript
// Client connects to /user instead of /agents/user-agent/...
const agent = useAgent({
  agent: "UserAgent", // Required but ignored when basePath is set
  basePath: "user" // → connects to /user
});
```

This is useful when:

- You want clean URLs without the `/agents/` prefix
- The instance name is determined server-side (e.g., from auth/session)
- You're integrating with an existing URL structure

### Server-Side Instance Selection

When using `basePath`, the server must handle routing. Use `getAgentByName()` to get the agent instance, then forward the request with `fetch()`:

```typescript
export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    // Custom routing - server determines instance from session
    if (url.pathname === "/user") {
      const session = await getSession(request);
      const agent = await getAgentByName(env.UserAgent, session.userId);
      return agent.fetch(request); // Forward request directly to agent
    }

    // Default routing for standard /agents/... paths
    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
};
```

### Custom Path with Dynamic Instance

Route different paths to different instances:

```typescript
// Route /chat/{room} to ChatRoom agent
if (url.pathname.startsWith("/chat/")) {
  const roomId = url.pathname.replace("/chat/", "");
  const agent = await getAgentByName(env.ChatRoom, roomId);
  return agent.fetch(request);
}

// Route /doc/{id} to Document agent
if (url.pathname.startsWith("/doc/")) {
  const docId = url.pathname.replace("/doc/", "");
  const agent = await getAgentByName(env.Document, docId);
  return agent.fetch(request);
}
```

### Receiving the Instance Identity (Client-Side)

When using `basePath`, the client doesn't know which instance it connected to until the server tells it. The agent automatically sends its identity on connection:

```typescript
const agent = useAgent({
  agent: "UserAgent",
  basePath: "user",
  onIdentity: (name, agentType) => {
    console.log(`Connected to ${agentType} instance: ${name}`);
    // e.g., "Connected to user-agent instance: user-123"
  }
});

// Reactive state - re-renders when identity is received
return (
  <div>
    {agent.identified ? `Connected to: ${agent.name}` : "Connecting..."}
  </div>
);
```

For `AgentClient`:

```typescript
const agent = new AgentClient({
  agent: "UserAgent",
  basePath: "user",
  host: "example.com",
  onIdentity: (name, agentType) => {
    // Update UI with actual instance name
    setInstanceName(name);
  }
});

// Wait for identity before proceeding
await agent.ready;
console.log(agent.name); // Now has the server-determined name
```

### Handling Identity Changes on Reconnect

If the identity changes on reconnect (e.g., session expired and user logs in as someone else), you can handle it with `onIdentityChange`:

```typescript
const agent = useAgent({
  agent: "UserAgent",
  basePath: "user",
  onIdentityChange: (oldName, newName, oldAgent, newAgent) => {
    console.log(`Session changed: ${oldName} → ${newName}`);
    // Refresh state, show notification, etc.
  }
});
```

If `onIdentityChange` is not provided and identity changes, a warning is logged to help catch unexpected session changes.

### Sub-Paths with `path` Option

Append additional path segments to the URL:

```typescript
// With basePath: /user/settings
useAgent({ agent: "UserAgent", basePath: "user", path: "settings" });

// Standard routing: /agents/my-agent/room/settings
useAgent({ agent: "MyAgent", name: "room", path: "settings" });
```

### Disabling Identity for Security

If your instance names contain sensitive data (session IDs, internal user IDs), you can disable identity sending:

```typescript
class SecureAgent extends Agent {
  // Don't expose instance names to clients
  static options = { sendIdentityOnConnect: false };
}
```

When identity is disabled:

- `agent.identified` stays `false`
- `agent.ready` never resolves (use state updates instead)
- `onIdentity` and `onIdentityChange` are never called

### When to Use Custom Routing

| Scenario                          | Approach                                |
| --------------------------------- | --------------------------------------- |
| Standard agent access             | Default `/agents/{agent}/{name}`        |
| Instance from auth/session        | `basePath` + `getAgentByName` + `fetch` |
| Clean URLs (no `/agents/` prefix) | `basePath` + custom routing             |
| Legacy URL structure              | `basePath` + custom routing             |
| Complex routing logic             | Custom routing in Worker                |

### Request Flow with Custom Routing

```
┌─────────────────┐
│  /user request  │
│  (basePath)     │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  Worker fetch   │
│  getSession()   │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│ getAgentByName  │
│ (session.userId)│
└────────┬────────┘
         │ agent.fetch(request)
         ▼
┌─────────────────┐
│ Agent Instance  │
│ onConnect() or  │
│ onRequest()     │
└─────────────────┘
```

---

## Sub-Paths and HTTP Methods

Requests can include sub-paths after the instance name. These are passed to your agent's `onRequest()` handler:

```
/agents/api/v1/users       → agent: "api", instance: "v1", path: "/users"
/agents/api/v1/users/123   → agent: "api", instance: "v1", path: "/users/123"
```

Handle sub-paths in your agent:

```typescript
export class API extends Agent<Env> {
  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // url.pathname contains the full path including /agents/api/v1/...
    // Extract the sub-path after your agent's base path
    const path = url.pathname.replace(/^\/agents\/api\/[^/]+/, "");

    if (request.method === "GET" && path === "/users") {
      return Response.json(await this.getUsers());
    }

    if (request.method === "POST" && path === "/users") {
      const data = await request.json();
      return Response.json(await this.createUser(data));
    }

    return new Response("Not found", { status: 404 });
  }
}
```

---

## Multiple Agents

You can have multiple agent classes in one project. Each gets its own namespace:

```typescript
// server.ts
export { Counter } from "./agents/counter";
export { ChatRoom } from "./agents/chat-room";
export { UserProfile } from "./agents/user-profile";

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
};
```

```typescript
// cloudflare.config.ts
const worker = defineWorker({
  // ...
  exports: {
    Counter: exports.durableObject({ storage: "sqlite" }),
    ChatRoom: exports.durableObject({ storage: "sqlite" }),
    UserProfile: exports.durableObject({ storage: "sqlite" })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      Counter: bindings.durableObject({ worker, exportName: "Counter" }),
      ChatRoom: bindings.durableObject({ worker, exportName: "ChatRoom" }),
      UserProfile: bindings.durableObject({ worker, exportName: "UserProfile" })
    }
  }
});
```

Each agent is accessed via its own path:

```
/agents/counter/...
/agents/chat-room/...
/agents/user-profile/...
```

---

## Routing to independent Agents

A hub Agent often owns an open-ended set of independent peers: one Durable Object per chat, document, or session for a user. `RoutedAgents` from `agents/routing` codifies that topology as a Lifecycle capability. The hub keeps a durable catalog of public IDs mapped to opaque physical names, and forwards requests under one route segment to the selected Agent:

```typescript
import { Agent, callable, routeAgentRequest } from "agents";
import { RoutedAgents } from "agents/routing";

export class ChatAgent extends Agent<Env> {
  // An ordinary top-level Agent: its own storage, alarms, and placement.
}

export class UserAgent extends Agent<Env> {
  readonly chats = new RoutedAgents<ChatAgent, { title: string }>({
    namespace: this.env.ChatAgent,
    route: "chats"
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.lifecycle.use(this.chats);
  }

  @callable()
  createChat(title: string) {
    return this.chats.create({ metadata: { title } });
  }

  @callable()
  listChats() {
    return this.chats.list();
  }

  @callable()
  deleteChat(id: string) {
    return this.chats.delete(id);
  }
}

export default {
  async fetch(request: Request, env: Env) {
    // Routes both /agents/user-agent/{id} and the forwarded
    // /agents/user-agent/{id}/chats/{id}/... paths — RoutedAgents claims
    // the latter from inside UserAgent once the request reaches it.
    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
```

The client keeps one connection to the hub and one to the active chat, both addressed through the hub:

```
/agents/user-agent/alice                    -> UserAgent "alice"
/agents/user-agent/alice/chats/{id}         -> the ChatAgent behind that entry
/agents/user-agent/alice/chats/{id}/...     -> same ChatAgent, suffix preserved
```

```tsx
const user = useAgent({ agent: "UserAgent", name: "alice" });
const chat = useAgent({
  agent: "ChatAgent",
  basePath: `agents/user-agent/alice/chats/${encodeURIComponent(chatId)}`
});
```

What the capability guarantees:

- `create()`, `list()`, and `setMetadata()` touch only the hub's SQLite. No target wakes.
- `list()` orders most-recently-updated first, ties broken by write order rather than by the random entry ID. Each write scans the route's own entries to derive that order — an intentional trade for a route sized like one owner's own catalog, not a route meant to hold thousands of entries.
- `get(id)` returns an initialized, typed stub for RPC, or `null` for an unknown or deleted ID.
- A WebSocket upgrade is answered by the target, which then owns the socket. Chat frames never wake the hub. This is the same two-socket shape as connecting to the chat directly, but the hub stays the authority that resolves an ID, so it can gate, migrate, or redirect entries later.
- `delete(id)` hides the entry first, condemns the target, then removes the row. The target wipes its own storage on its next wake, moments later, and the condemned marker survives interruption. A failed call leaves a hidden row, and calling `delete` again retries.
- Physical names are random UUIDs that never leave the hub. Clients only ever see entry IDs.
- `namespace` is any `DurableObjectNamespace`, including a binding to a class exported by another Worker via `script_name`, so the hub and its targets can be deployed and scaled independently.
- Destroying the hub retries condemning every remaining entry before its own storage is wiped, but this is best-effort: the platform wipes the hub's storage right after disposal regardless of outcome, so a target that is still unreachable after retries is orphaned, with no catalog row left to retry from later.

The catalog stores existence, ownership, and application metadata. Conversation data stays in the target, and a target that needs its hub calls back with `getAgentByName(this.env.UserAgent, ownerName)`. When to prefer this over facets is covered in [Dynamic agents](./sub-agents.md#when-to-use-dynamic-agents).

Two sharp edges to design around:

- **Pick a route that can't collide.** Forwarding matches every occurrence of the route segment anywhere in the path, so if the hub's own name, class, or another one of its own routes is also literally `"chats"`, a coincidental match with no active entry behind it returns `404` instead of reaching the hub's own handler for that path.
- **A routed suffix can't address a target's own dynamic agents.** `Agent.fetch()` resolves a `/sub/{class}/{name}` marker against the _hub's_ exported classes before this capability's request handling ever runs, so `/chats/{id}/sub/{class}/{name}` is served as a facet of the hub, not forwarded to the chat. Reach a target's dynamic agents through a direct connection to that target instead of through the hub's route.

---

## Routing with Authentication

Check authentication in the `onBeforeConnect` and `onBeforeRequest` hooks. They run after `routeAgentRequest()` has matched the URL and before it wakes the Agent, and they receive the binding and instance name that the request is about to reach:

```typescript
import { routeAgentRequest } from "agents";

export default {
  async fetch(request: Request, env: Env) {
    const authorize = async (
      req: Request,
      { className, name }: { className: string; name: string }
    ) => {
      const user = await authenticate(req, env);
      if (!user) {
        return new Response("Unauthorized", { status: 401 });
      }

      // Users can only reach their own UserAgent
      if (className !== "UserAgent" || name !== `user-${user.id}`) {
        return new Response("Forbidden", { status: 403 });
      }
    };

    return (
      (await routeAgentRequest(request, env, {
        onBeforeConnect: authorize,
        onBeforeRequest: authorize
      })) ?? new Response("Not found", { status: 404 })
    );
  }
};
```

Set both hooks: `onBeforeConnect` runs for WebSocket upgrades and `onBeforeRequest` for every other request, except that when `cors` is `true` or a headers object, the router answers `OPTIONS` requests itself, before either hook and without reaching the Agent.

Check the `className` and `name` the hooks receive rather than parsing `request.url` yourself. They are what the router resolved, so the check and the routing always agree on which Agent a request reaches. A check that reads the URL separately has to match the router's reading exactly. For example, `routeAgentRequest()` does not match a path with an empty segment before the instance name, such as `//agents/user-agent/alice`.

To pick the instance from the session instead of the URL, use [custom URL routing](#custom-url-routing) with `getAgentByName()`. Do not also call `routeAgentRequest()` on those requests without the hooks, or clients can reach any instance through `/agents/...`.

---

## Request Flow

Here's how a request flows through the system:

```
┌─────────────────┐
│  HTTP Request   │
│  or WebSocket   │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│ routeAgentRequest()
│ Parse URL path  │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│ Find binding in │
│ env by name     │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│ Get/create DO   │
│ by instance ID  │
└────────┬────────┘
         │
         ▼
┌─────────────────────────────────────┐
│           Agent Instance            │
├─────────────────────────────────────┤
│ WebSocket? → onConnect(), onMessage()
│ HTTP?      → onRequest()            │
└─────────────────────────────────────┘
```

---

## Troubleshooting

### "Agent namespace not found"

The error message lists available agents. Check:

1. Agent class is exported from your entry point
2. Class name in code matches `exportName` in `cloudflare.config.ts`
3. URL uses correct kebab-case name

### Request returns 404

1. Verify the URL pattern: `/agents/{agent-name}/{instance-name}`
2. Check that `routeAgentRequest()` is called before your 404 handler
3. Ensure the response from `routeAgentRequest()` is returned (not just called)
4. Check that the path has no empty segments before the instance name. `//agents/my-agent/default` and `/agents//my-agent/default` do not match

### WebSocket will not connect

1. Do not modify the response from `routeAgentRequest()` for WebSocket upgrades
2. Ensure CORS is enabled if connecting from a different origin
3. Check browser dev tools for the actual error

### `basePath` not working

1. Ensure your Worker handles the custom path and forwards to the agent
2. Use `getAgentByName()` + `agent.fetch(request)` to forward requests
3. The `agent` parameter is still required but ignored when `basePath` is set
4. Check that the server-side route matches the client's `basePath`

---

## API Reference

### `routeAgentRequest(request, env, options?)`

Routes a request to the appropriate agent.

| Parameter                 | Type                     | Description                                                                          |
| ------------------------- | ------------------------ | ------------------------------------------------------------------------------------ |
| `request`                 | `Request`                | The incoming request                                                                 |
| `env`                     | `Env`                    | Environment with agent bindings                                                      |
| `options.cors`            | `boolean \| HeadersInit` | Enable CORS headers                                                                  |
| `options.props`           | `object`                 | Props passed to whichever agent handles the request. Sent as JSON, so use plain data |
| `options.locationHint`    | `string`                 | Preferred location for agent instances                                               |
| `options.jurisdiction`    | `string`                 | Data jurisdiction for agent instances                                                |
| `options.onBeforeConnect` | `Function`               | Callback before WebSocket connections, with the matched `{ className, name }`        |
| `options.onBeforeRequest` | `Function`               | Callback before HTTP requests, with the matched `{ className, name }`                |

**Returns:** `Promise<Response \| undefined>` - Response if matched, undefined if no agent route

### `getAgentByName(namespace, name, options?)`

Get an agent instance by name for server-side RPC or request forwarding.

| Parameter              | Type                        | Description                             |
| ---------------------- | --------------------------- | --------------------------------------- |
| `namespace`            | `DurableObjectNamespace<T>` | Agent binding from env                  |
| `name`                 | `string`                    | Instance name                           |
| `options.locationHint` | `string`                    | Preferred location                      |
| `options.jurisdiction` | `string`                    | Data jurisdiction                       |
| `options.props`        | `object`                    | Initialization properties for `onStart` |

**Returns:** `Promise<DurableObjectStub<T>>` - Typed stub for calling agent methods or forwarding requests

### `new RoutedAgents(options)` (from `agents/routing`)

A Lifecycle capability installed on a hub Agent with `this.lifecycle.use(...)`. See [Routing to independent Agents](#routing-to-independent-agents).

| Parameter           | Type                        | Description                                      |
| ------------------- | --------------------------- | ------------------------------------------------ |
| `options.namespace` | `DurableObjectNamespace<T>` | Target binding the entries are created in        |
| `options.route`     | `string`                    | One URL-safe path segment this capability claims |

| Method                      | Returns                                              | Description                                           |
| --------------------------- | ---------------------------------------------------- | ----------------------------------------------------- |
| `create(options?)`          | `Promise<RoutedAgentEntry<Metadata>>`                | Create an entry without waking the target             |
| `get(id)`                   | `Promise<DurableObjectStub<T> \| null>`              | Resolve an active entry to an initialized stub        |
| `list()`                    | `Promise<ReadonlyArray<RoutedAgentEntry<Metadata>>>` | Active entries, most recently updated first           |
| `setMetadata(id, metadata)` | `Promise<boolean>`                                   | Replace an active entry's metadata                    |
| `delete(id)`                | `Promise<boolean>`                                   | Hide the entry, condemn the target, then drop the row |

### `useAgent(options)` / `AgentClient` Options

Client connection options:

| Option             | Type                                             | Description                                          |
| ------------------ | ------------------------------------------------ | ---------------------------------------------------- |
| `agent`            | `string`                                         | Agent class name (required)                          |
| `name`             | `string`                                         | Instance name (default: `"default"`)                 |
| `basePath`         | `string`                                         | Full URL path - bypasses agent/name URL construction |
| `path`             | `string`                                         | Additional path to append to the URL                 |
| `onIdentity`       | `(name, agent) => void`                          | Called when server sends identity                    |
| `onIdentityChange` | `(oldName, newName, oldAgent, newAgent) => void` | Called when identity changes on reconnect            |

**Return value properties (React hook):**

| Property     | Type            | Description                                   |
| ------------ | --------------- | --------------------------------------------- |
| `name`       | `string`        | Current instance name (reactive)              |
| `agent`      | `string`        | Current agent class name (reactive)           |
| `identified` | `boolean`       | Whether identity has been received (reactive) |
| `ready`      | `Promise<void>` | Resolves when identity is received            |

### `Agent.options` (Server)

Static options for agent configuration:

| Option                       | Type      | Default | Description                                          |
| ---------------------------- | --------- | ------- | ---------------------------------------------------- |
| `hibernate`                  | `boolean` | `true`  | Whether the agent should hibernate when inactive     |
| `sendIdentityOnConnect`      | `boolean` | `true`  | Whether to send identity to clients on connect       |
| `hungScheduleTimeoutSeconds` | `number`  | `30`    | Timeout before a running schedule is considered hung |

```typescript
class SecureAgent extends Agent {
  static options = { sendIdentityOnConnect: false };
}
```
