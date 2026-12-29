# Adding Agents to an Existing Project

This guide shows how to add agents to an existing Cloudflare Workers project. If you're starting fresh, see [Getting Started](./getting-started.md) instead.

---

## Prerequisites

- An existing Cloudflare Workers project with `cloudflare.config.ts`. If it still has `wrangler.jsonc` or `wrangler.toml`, run `npx cf migrate` first; refer to [Migrate a Wrangler project](https://developers.cloudflare.com/cf/wrangler/migrate/).
- Node.js 22.23+, 24.22+ or 26.12+ (the versions `cf` supports)
- For local development and tests: `cf` with `@cloudflare/vite-plugin` 2.0 or `wrangler` 4.163.0 or later and, if you test with Vitest, `@cloudflare/vitest-plugin` 1.9.1 or later. Agents store up to 8 MB in one SQLite row, as production allows. Older local runtimes, including every `@cloudflare/vitest-pool-workers` release, store about 2.2 MB per row and fail larger writes with `SQLITE_TOOBIG`.

---

## 1. Install the Package

```bash
npm install agents
```

For React applications, no additional packages are needed—React bindings are included.

For Hono applications:

```bash
npm install agents hono-agents
```

---

## 2. Create an Agent

Create a new file for your agent (e.g., `src/agents/counter.ts`):

```typescript
import { Agent, callable } from "agents";

type CounterState = {
  count: number;
};

export class Counter extends Agent<Env, CounterState> {
  initialState: CounterState = { count: 0 };

  @callable()
  increment() {
    this.setState({ count: this.state.count + 1 });
    return this.state.count;
  }

  @callable()
  decrement() {
    this.setState({ count: this.state.count - 1 });
    return this.state.count;
  }
}
```

---

## 3. Update cloudflare.config.ts

Add the Durable Object export and binding:

```typescript
import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const worker = defineWorker({
  name: "my-existing-project",
  entrypoint,
  compatibilityDate: "2025-01-01",
  compatibilityFlags: ["nodejs_compat"], // Required for agents

  // Add this section
  exports: {
    Counter: exports.durableObject({ storage: "sqlite" })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      // Your existing bindings stay here

      // Add this binding
      Counter: bindings.durableObject({ worker, exportName: "Counter" })
    }
  }
});
```

**Key points:**

- The key in `env` becomes the property on `env` (e.g., `env.Counter`)
- `exportName` must match your exported class name exactly
- `storage: "sqlite"` enables SQLite storage for state persistence
- The `nodejs_compat` flag is required for the agents package
- Bind to `worker` (the `defineWorker()` value), not the Worker's name, so that `env.Counter` is typed. Refer to [Configuration](./configuration.md)

---

## 4. Configure TypeScript and Vite

If you use `@callable()` decorators, you need two build configurations.

**tsconfig.json** — extend `agents/tsconfig` (or add `"target": "ES2021"` manually). Set `"module": "esnext"` for the `cf-worker` import in `cloudflare.config.ts`, and include the generated types:

```json
{
  "extends": "agents/tsconfig",
  "include": ["**/*", ".cloudflare/types"],
  "compilerOptions": {
    "module": "esnext"
  }
}
```

If you have an existing `tsconfig.json` with custom settings, you can extend and override:

```json
{
  "extends": "agents/tsconfig",
  "compilerOptions": {
    "paths": { "~/*": ["./src/*"] }
  }
}
```

**vite.config.ts** — add the `agents()` plugin (handles TC39 decorator transforms for Vite 8):

```typescript
import agents from "agents/vite";

export default defineConfig({
  plugins: [
    agents()
    // ... your existing plugins
  ]
});
```

If your project does not use Vite, the `tsconfig.json` change alone is sufficient — your bundler must support TC39 decorators (stage 3, version `2023-11`).

---

## 5. Export the Agent Class

Your agent class must be exported from your main entry point. Update your `src/index.ts`:

```typescript
// Export the agent class (required for Durable Objects)
export { Counter } from "./agents/counter";

// Your existing exports...
export default {
  // ...
};
```

---

## 6. Wire Up Routing

Choose the approach that matches your project structure:

### Plain Workers (fetch handler)

```typescript
import { routeAgentRequest } from "agents";
export { Counter } from "./agents/counter";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // Try agent routing first
    const agentResponse = await routeAgentRequest(request, env);
    if (agentResponse) return agentResponse;

    // Your existing routing logic
    const url = new URL(request.url);
    if (url.pathname === "/api/hello") {
      return Response.json({ message: "Hello!" });
    }

    return new Response("Not found", { status: 404 });
  }
};
```

### Hono

```typescript
import { Hono } from "hono";
import { agentsMiddleware } from "hono-agents";
export { Counter } from "./agents/counter";

const app = new Hono<{ Bindings: Env }>();

// Add agents middleware - handles WebSocket upgrades and agent HTTP requests
app.use("*", agentsMiddleware());

// Your existing routes continue to work
app.get("/api/hello", (c) => c.json({ message: "Hello!" }));

export default app;
```

### With Static Assets

If you're serving static assets alongside agents:

```typescript
import { routeAgentRequest } from "agents";
export { Counter } from "./agents/counter";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // Try agent routing first
    const agentResponse = await routeAgentRequest(request, env);
    if (agentResponse) return agentResponse;

    // Fall back to static assets
    return env.ASSETS.fetch(request);
  }
};
```

Make sure your `cloudflare.config.ts` has the assets binding:

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: {
      ASSETS: bindings.assets()
    }
  }
});
```

---

## 7. Add TypeScript Types

Regenerate your `Env` type so it includes the agent namespace:

```bash
npx cf workers types --no-include-runtime
```

This writes `.cloudflare/types/index.d.ts` from `cloudflare.config.ts`. `env.Counter` is now a `DurableObjectNamespace<Counter>`, next to your existing bindings. Add `.cloudflare/` to `.gitignore`.

---

## 8. Connect from the Frontend

### React

```tsx
import { useAgent } from "agents/react";

type CounterState = { count: number };

function CounterWidget() {
  const agent = useAgent<CounterState>({
    agent: "Counter"
  });

  return (
    <div>
      <span>{agent.state?.count ?? 0}</span>
      <button onClick={() => agent.stub.increment()}>+</button>
      <button onClick={() => agent.stub.decrement()}>-</button>
    </div>
  );
}
```

### Vanilla JavaScript

```typescript
import { AgentClient } from "agents/client";

const agent = new AgentClient({
  agent: "Counter",
  name: "user-123", // Optional: unique instance name
  host: window.location.host,
  onStateUpdate: (state) => {
    // Update the DOM when state changes
    document.getElementById("count").textContent = String(state.count);
  }
});

// Call methods — agent.state is also readable directly
document.getElementById("increment").onclick = () => agent.call("increment");
```

---

## Adding Multiple Agents

Add more agents by extending the configuration:

```typescript
// src/agents/chat.ts
export class Chat extends Agent<Env, ChatState> {
  // ...
}

// src/agents/scheduler.ts
export class Scheduler extends Agent<Env> {
  // ...
}
```

Update `cloudflare.config.ts`:

```typescript
const worker = defineWorker({
  // ...
  exports: {
    Counter: exports.durableObject({ storage: "sqlite" }),
    Chat: exports.durableObject({ storage: "sqlite" }),
    Scheduler: exports.durableObject({ storage: "sqlite" })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      Counter: bindings.durableObject({ worker, exportName: "Counter" }),
      Chat: bindings.durableObject({ worker, exportName: "Chat" }),
      Scheduler: bindings.durableObject({ worker, exportName: "Scheduler" })
    }
  }
});
```

Export all agents from your entry point:

```typescript
export { Counter } from "./agents/counter";
export { Chat } from "./agents/chat";
export { Scheduler } from "./agents/scheduler";
```

---

## Common Integration Patterns

### Agents Behind Authentication

Check auth before routing to agents:

```typescript
export default {
  async fetch(request: Request, env: Env) {
    // Check auth for agent routes
    if (request.url.includes("/agents/")) {
      const authResult = await checkAuth(request, env);
      if (!authResult.valid) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    const agentResponse = await routeAgentRequest(request, env);
    if (agentResponse) return agentResponse;

    // ... rest of routing
  }
};
```

### Custom Agent Path Prefix

By default, agents are routed at `/agents/{agent-name}/{instance-name}`. You can customize this:

```typescript
import { routeAgentRequest } from "agents";

const agentResponse = await routeAgentRequest(request, env, {
  prefix: "api/agents" // Now routes at /api/agents/{agent-name}/{instance-name}
});
```

### Accessing Agents from Server Code

You can interact with agents directly from your Worker code:

```typescript
import { getAgentByName } from "agents";

export default {
  async fetch(request: Request, env: Env) {
    if (request.url.endsWith("/api/increment")) {
      // Get a specific agent instance
      const counter = await getAgentByName(env.Counter, "shared-counter");
      const newCount = await counter.increment();
      return Response.json({ count: newCount });
    }
    // ...
  }
};
```

---

## Troubleshooting

### "Agent not found" or 404 errors

1. **Check the export** - Agent class must be exported from your main entry point
2. **Check the binding** - `exportName` in `cloudflare.config.ts` must match the exported class name exactly
3. **Check the route** - Default route is `/agents/{agent-name}/{instance-name}`

### "No such Durable Object class" error

Add the class to `exports` in `cloudflare.config.ts`:

```typescript
const worker = defineWorker({
  // ...
  exports: {
    YourAgentClass: exports.durableObject({ storage: "sqlite" })
  }
});
```

### WebSocket connection fails

Ensure your routing passes the response through unchanged:

```typescript
// ✅ Correct - return the response directly
const agentResponse = await routeAgentRequest(request, env);
if (agentResponse) return agentResponse;

// ❌ Wrong - don't wrap or modify the response
const agentResponse = await routeAgentRequest(request, env);
if (agentResponse) return new Response(agentResponse.body); // Breaks WebSocket
```

### State not persisting

Check that:

1. You're using `this.setState()`, not mutating `this.state` directly
2. The agent class is in `new_sqlite_classes` in migrations
3. You're connecting to the same agent instance name

---

## Next Steps

- [State Management](./state.md) - Deep dive into agent state
- [Scheduling](./scheduling.md) - Background tasks and cron jobs
- [Agent Class](./agent-class.md) - Full lifecycle and methods
- [Client SDK](./client-sdk.md) - Complete client API reference
