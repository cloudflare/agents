# Configuration

This guide covers everything you need to configure agents for local development and production deployment, including `cloudflare.config.ts` setup, type generation, environment variables, and the Cloudflare dashboard.

Agents projects use the [Cloudflare CLI](https://developers.cloudflare.com/cf/) (`cf`). If your project still has a `wrangler.jsonc` or `wrangler.toml`, run `npx cf migrate` first. Refer to [Migrate a Wrangler project](https://developers.cloudflare.com/cf/wrangler/migrate/).

## cloudflare.config.ts

The `cloudflare.config.ts` file configures your Cloudflare Worker and its bindings. Here's a complete example for an agents project:

```typescript
import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

const worker = defineWorker({
  name: "my-agent-app",
  entrypoint,
  compatibilityDate: "2025-01-01",
  compatibilityFlags: ["nodejs_compat"],

  // Required: every agent class is a Durable Object with SQLite storage
  exports: {
    MyAgent: exports.durableObject({ storage: "sqlite" }),
    ChatAgent: exports.durableObject({ storage: "sqlite" })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      // Durable Object bindings for agents
      MyAgent: bindings.durableObject({ worker, exportName: "MyAgent" }),
      ChatAgent: bindings.durableObject({ worker, exportName: "ChatAgent" }),

      // Static assets binding (optional)
      ASSETS: bindings.assets(),

      // AI binding (optional, for Workers AI)
      AI: bindings.ai({ dev: { remote: true } })
    }
  }
});
```

The bindings to your own agents pass `worker` (the value from `defineWorker()`), not the Worker's name, so that they are typed. With a name, `env.MyAgent` is an untyped `DurableObjectNamespace`, and calls such as `getAgentByName(env.MyAgent, name)` do not typecheck.

### Key Fields

#### compatibilityFlags

The `nodejs_compat` flag is **required** for agents:

```typescript
compatibilityFlags: ["nodejs_compat"];
```

This enables Node.js compatibility mode, which agents depend on for crypto, streams, and other Node.js APIs.

#### Durable Object bindings

Each agent class needs a binding in `env`:

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: {
      // Property name on `env` (env.Counter): exported class name (must match exactly)
      Counter: bindings.durableObject({ worker, exportName: "Counter" })
    }
  }
});
```

| Field        | Description                                                      |
| ------------ | ---------------------------------------------------------------- |
| key in `env` | The property name on `env`. Use this in code: `env.Counter`      |
| `worker`     | The Worker that defines the class. For your own agents, `worker` |
| `exportName` | Must match the exported class name exactly                       |

**When the binding name and class name differ:**

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: {
      COUNTER_DO: bindings.durableObject({ worker, exportName: "CounterAgent" }) // env.COUNTER_DO, export class CounterAgent
    }
  }
});
```

This is useful when you want environment variable-style naming (`COUNTER_DO`) but more descriptive class names (`CounterAgent`).

#### exports

`exports` tells Cloudflare how to set up storage for your Durable Objects:

```typescript
const worker = defineWorker({
  // ...
  exports: {
    MyAgent: exports.durableObject({ storage: "sqlite" })
  }
});
```

| Entry                                                    | Description                                                 |
| -------------------------------------------------------- | ----------------------------------------------------------- |
| `exports.durableObject({ storage: "sqlite" })`           | Agent classes that use SQLite storage (state persistence)   |
| `exports.durableObject({ state: "deleted" })`            | Classes being removed                                       |
| `exports.durableObject({ state: "renamed", renamedTo })` | Classes being renamed (see [Migrations](#migrations) below) |

#### assets

For serving static files (HTML, CSS, JS), add an assets binding and choose how requests are handled:

```typescript
const worker = defineWorker({
  // ...
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      ASSETS: bindings.assets() // Optional: binding for programmatic access
    }
  }
});
```

The folder of static files is a build setting, not part of `cloudflare.config.ts`. With the Cloudflare Vite plugin, the client build is the assets directory. With Wrangler's bundler, set `assetsDirectory` in `wrangler.config.ts`.

With a binding, you can serve assets programmatically:

```typescript
export default {
  async fetch(request: Request, env: Env) {
    // static assets are served by the worker automatically by default

    // route the request to the appropriate agent
    const agentResponse = await routeAgentRequest(request, env);
    if (agentResponse) return agentResponse;

    // add your own routing logic here if you want to handle requests that are not for agents
    return new Response("Not found", { status: 404 });
  }
};
```

#### ai

For Workers AI integration:

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: {
      AI: bindings.ai({ dev: { remote: true } })
    }
  }
});
```

Workers AI can't run locally, so `dev: { remote: true }` is needed for `cf dev` to send model calls to Cloudflare; without it they can fail with `Binding AI needs to be run remotely`.

Access in your agent:

```typescript
const response = await this.env.AI.run(
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  {
    prompt: "Hello!"
  }
);
```

## TypeScript Configuration

The Agents SDK ships a shared `tsconfig.json` that sets all the compiler options needed for agents projects — including the `ES2021` target required for `@callable()` decorators, strict mode, bundler module resolution, and Workers types.

Extend it in your `tsconfig.json`:

```json
{
  "extends": "agents/tsconfig"
}
```

This is equivalent to:

```json
{
  "compilerOptions": {
    "target": "ES2021",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "jsx": "react-jsx",
    "module": "ES2022",
    "moduleResolution": "bundler",
    "types": ["node", "@cloudflare/workers-types", "vite/client"],
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "strict": true,
    "skipLibCheck": true
  }
}
```

`cloudflare.config.ts` imports your entrypoint with `with { type: "cf-worker" }`, which TypeScript accepts only with `"module": "esnext"` (or `nodenext` or `preserve`). Set it, and include the generated types:

```json
{
  "extends": "agents/tsconfig",
  "include": ["**/*", ".cloudflare/types"],
  "compilerOptions": {
    "module": "esnext"
  }
}
```

You can override other options as needed:

```json
{
  "extends": "agents/tsconfig",
  "compilerOptions": {
    "jsx": "preserve"
  }
}
```

> **Warning:** Do not set `"experimentalDecorators": true`. The Agents SDK uses [TC39 standard decorators](https://github.com/tc39/proposal-decorators), not TypeScript legacy decorators. Enabling `experimentalDecorators` applies an incompatible transform that silently breaks `@callable()` at runtime.

## Vite Configuration

The Agents SDK provides a Vite plugin that handles TC39 decorator transforms. Vite 8 uses Oxc for transpilation, which does not yet support TC39 decorators — without this plugin, `@callable()` and other decorators will fail at runtime.

Add the plugin to your `vite.config.ts`:

```typescript
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [agents(), react(), cloudflare()]
});
```

The `agents()` plugin is safe to include even if your project does not use decorators. It only runs the transform on files that contain `@` syntax.

### Turndown Stub

By default, the `agents()` Vite plugin also replaces imports of the `turndown`
package with a Worker-safe stub. This prevents `just-bash`, used by Think's
workspace `bash` tool and skill scripts, from pulling `turndown`'s Node DOM
fallback into the Worker bundle. That fallback expects Node's global `require()`,
which is not available in Workers.

If your app imports `turndown` directly for HTML-to-Markdown conversion, disable
the stub so your import resolves to the real package:

```typescript
export default defineConfig({
  plugins: [agents({ stubTurndown: false }), react(), cloudflare()]
});
```

When the stub is enabled and app code calls `turndown()`, the stub throws an
error that points back to this option.

The starter template and all examples include this plugin by default.

## Generating Types

`cf` generates TypeScript types for your bindings from `cloudflare.config.ts`.

### Automatic Generation

Run the types command:

```bash
npx cf workers types
```

This creates or updates `.cloudflare/types/index.d.ts` with your `Env` type. Add `.cloudflare/` to `.gitignore`, and include `.cloudflare/types` in `tsconfig.json`. `cf dev` and `cf build` also regenerate the file.

### Without Runtime Types

For cleaner output (recommended for agents, which get runtime types from `@cloudflare/workers-types` through `agents/tsconfig`):

```bash
npx cf workers types --no-include-runtime
```

This generates just your bindings without Cloudflare runtime types.

### Example Generated Output

The generated file derives `Env` from `cloudflare.config.ts`, so each binding is typed by its builder:

```typescript
// .cloudflare/types/index.d.ts (generated)
type __Config = import("cf/config").UnwrapConfig<
  typeof import("../../cloudflare.config").default
>;
type __WorkerConfig = import("cf/config").UnwrapConfig<__Config["worker"]>;
type __Env = import("cf/config").InferEnv<__WorkerConfig>;

declare namespace Cloudflare {
  interface Env extends __Env {}
}
interface Env extends Cloudflare.Env {}
```

With the configuration above, `env.MyAgent` is a `DurableObjectNamespace<MyAgent>`, `env.AI` is `Ai`, and a `bindings.secret()` named `OPENAI_API_KEY` is a `string`.

### Manual Type Definition

For values that are not in `cloudflare.config.ts`, such as an optional secret, add them to `Cloudflare.Env` in a file of your own:

```typescript
// env.d.ts
declare namespace Cloudflare {
  interface Env {
    // Optional secret: bindings.secret() would make it required at deploy
    WEBHOOK_SECRET?: string;
  }
}
```

### Adding to package.json

Add a script for easy regeneration:

```json
{
  "scripts": {
    "types": "cf workers types --no-include-runtime"
  }
}
```

## Environment Variables & Secrets

### Local Development (.env)

Create a `.env` file for local secrets (add to `.gitignore`):

```bash
# .env
OPENAI_API_KEY=sk-...
GITHUB_WEBHOOK_SECRET=whsec_...
DATABASE_URL=postgres://...
```

Access in your agent:

```typescript
class MyAgent extends Agent<Env> {
  async onStart() {
    const apiKey = process.env.OPENAI_API_KEY;
  }
}
```

### Production Secrets

Declare each secret in `cloudflare.config.ts`, so that it is typed and a deploy without it fails:

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: {
      OPENAI_API_KEY: bindings.secret()
    }
  }
});
```

A new Worker does not exist yet to set a secret on, so its first deploy has to supply the values from a file (`.env` or JSON):

```bash
npx cf deploy --secrets-file .env
```

Every key in the file is uploaded as a secret, whether or not it is declared. In a `.env` file, `$VAR` and `${VAR}` are expanded from your environment, so write a literal dollar sign as `\$`.

Once the Worker exists, add or change secrets with `cf workers secrets`:

```bash
# Add a secret
npx cf workers secrets update OPENAI_API_KEY --worker my-agent-app
# Enter value when prompted

# List secrets
npx cf workers secrets list --worker my-agent-app

# Delete a secret
npx cf workers secrets delete OPENAI_API_KEY --worker my-agent-app
```

In CI, pipe the value in: `echo "$OPENAI_API_KEY" | npx cf workers secrets update OPENAI_API_KEY --worker my-agent-app --type secret_text`.

### Non-Secret Variables

For non-sensitive configuration, use `bindings.text()` in `cloudflare.config.ts`:

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: {
      API_BASE_URL: bindings.text("https://api.example.com"),
      MAX_RETRIES: bindings.text("3"),
      DEBUG_MODE: bindings.text("false")
    }
  }
});
```

Text values are strings. Parse numbers/booleans in code, or use `bindings.json()` for structured values:

```typescript
const maxRetries = parseInt(process.env.MAX_RETRIES, 10);
const debugMode = process.env.DEBUG_MODE === "true";
```

### Environment-Specific Variables

Export a function from `cloudflare.config.ts` and choose values by mode (e.g. staging, production):

```typescript
export default defineConfig(({ mode }) => ({
  worker: {
    name: mode === "staging" ? "my-agent-staging" : "my-agent",
    // ...
    env: {
      API_URL: bindings.text(
        mode === "staging"
          ? "https://staging-api.example.com"
          : "https://api.example.com"
      )
    }
  }
}));
```

Deploy to specific mode:

```bash
npx cf deploy --mode staging
npx cf deploy --mode production
```

## Local Development

### Starting the Dev Server

With Vite (recommended for full stack apps):

```bash
npx vite dev
```

Without Vite:

```bash
npx cf dev
```

### Local State Persistence

Durable Object state is persisted locally in `.cloudflare/state/`, next to `cloudflare.config.ts`:

```
.cloudflare/
└── state/
    └── v3/
        └── do/
            └── my-agent-app-MyAgent/
                └── ... (one SQLite file per agent instance)
```

### Clearing Local State

To reset all local Durable Object state, stop the dev server and run:

```bash
rm -rf .cloudflare/state
```

Or keep state somewhere else with `npx cf dev --persist-to <dir>`.

### Inspecting Local SQLite

You can inspect agent state directly:

```bash
# Find the SQLite file
ls .cloudflare/state/v3/do/my-agent-app-MyAgent/

# Open with sqlite3
sqlite3 .cloudflare/state/v3/do/my-agent-app-MyAgent/*.sqlite
```

## Dashboard Setup

### Automatic Resources

When you deploy, Cloudflare automatically creates:

- **Worker** - Your deployed code
- **Durable Object namespaces** - One per agent class
- **SQLite storage** - Attached to each namespace

### Viewing Durable Objects

1. Go to [dash.cloudflare.com](https://dash.cloudflare.com)
2. Select your account → Workers & Pages
3. Click your Worker
4. Go to **Durable Objects** tab

Here you can:

- See all Durable Object namespaces
- View individual object instances
- Inspect storage (keys and values)
- Delete objects

### Real-time Logs

View live logs from your agents:

```bash
npx cf observability tail --worker my-agent-app
```

This streams events from [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), so turn them on first with `observability: { enabled: true }` in `defineWorker()`.

Or in the dashboard:

1. Go to your Worker
2. Click **Logs** tab
3. Enable real-time logs

Filter by:

- Status (success, error)
- Search text
- Sampling rate

### Analytics

The dashboard shows:

- Request count
- Error rate
- CPU time
- Duration percentiles
- Durable Object metrics

## Production Deployment

### Basic Deploy

```bash
npx cf deploy
```

This:

1. Bundles your code
2. Uploads to Cloudflare
3. Applies `exports` changes (new, renamed, and deleted classes)
4. Makes it live on `*.workers.dev`

### Custom Domain

Add a route in `cloudflare.config.ts`:

```typescript
import { triggers } from "cf/config";

const worker = defineWorker({
  // ...
  triggers: [
    triggers.fetch({ pattern: "agents.example.com/*", zone: "example.com" })
  ]
});
```

Or use a custom domain (simpler):

```typescript
const worker = defineWorker({
  // ...
  domains: ["agents.example.com"]
});
```

### Preview Deployments

Deploy without affecting production:

```bash
npx cf deploy --dry-run              # See what would be uploaded
npx cf workers versions create       # Upload new version
npx cf workers deployments create \
  --worker my-agent-app --strategy percentage \
  --versions '[{"version_id":"<NEW_VERSION_ID>","percentage":10},{"version_id":"<CURRENT_VERSION_ID>","percentage":90}]'
                                     # Gradually roll out
```

To try a branch in isolation, `npx cf previews deploy` deploys a [Worker Preview](https://developers.cloudflare.com/cf/projects/#deploy-a-preview).

### Rollbacks

Roll back to a previous version:

```bash
# Find the version to go back to
npx cf workers versions list --worker my-agent-app

# Send all traffic to it
npx cf workers deployments create \
  --worker my-agent-app --strategy percentage \
  --versions '[{"version_id":"<PREVIOUS_VERSION_ID>","percentage":100}]'
```

Rolling back to a version that ran `agents` 0.34, `@cloudflare/ai-chat` 0.12 or `@cloudflare/think` 0.24 (or earlier), after a version on a later release of them has run, is not supported: the upgrade migrates an agent's storage in place. See [Upgrading from @cloudflare/ai-chat 0.12](./chat-agents.md#rolling-back) and [Upgrading Think from 0.24](https://github.com/cloudflare/agents/blob/main/docs/think/index.md#rolling-back).

## Multi-Environment Setup

### Environment Configuration

`cloudflare.config.ts` has no environment blocks to merge. Export a function instead: it receives the mode and returns one complete configuration for it.

```typescript
import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const isStaging = mode === "staging";

  const worker = defineWorker({
    name: isStaging ? "my-agent-staging" : "my-agent-production",
    entrypoint,
    compatibilityDate: "2025-01-01",
    compatibilityFlags: ["nodejs_compat"],
    exports: {
      MyAgent: exports.durableObject({ storage: "sqlite" })
    }
  });

  return {
    worker: {
      ...worker,
      env: {
        MyAgent: bindings.durableObject({ worker, exportName: "MyAgent" }),
        ENVIRONMENT: bindings.text(isStaging ? "staging" : "production")
      }
    }
  };
});
```

### Deploying to Environments

```bash
# Deploy to staging
npx cf deploy --mode staging

# Deploy to production
npx cf deploy --mode production

# Change secrets per environment (each mode is its own Worker)
npx cf workers secrets update OPENAI_API_KEY --worker my-agent-staging
npx cf workers secrets update OPENAI_API_KEY --worker my-agent-production
```

Each mode is its own Worker, so if it declares secrets, its first deploy needs `--secrets-file` as well. See [Production Secrets](#production-secrets).

Without `--mode`, Vite projects use `development` for `cf dev` and `production` for `cf deploy`. Pass the same `--mode` to every command that should see the same configuration.

### Separate Durable Objects

Each mode above deploys a Worker with its own name, and its bindings point at that Worker (`worker`), so each environment gets its own Durable Objects. Staging agents do not share state with production agents.

To bind a namespace that another Worker defines, name that Worker:

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: {
      MyAgent: bindings.durableObject({
        worker: "my-agent-staging", // Different namespace
        exportName: "MyAgent"
      })
    }
  }
});
```

## Migrations

`exports` in `defineWorker()` describes the Durable Object classes your Worker has now. On deploy, Cloudflare compares it with what is deployed and creates, renames, or deletes namespaces to match. There is no ordered list of migrations to maintain.

### Adding a New Agent

Add it to `exports`:

```typescript
exports: {
  ExistingAgent: exports.durableObject({ storage: "sqlite" }),
  NewAgent: exports.durableObject({ storage: "sqlite" })
}
```

### Renaming an Agent Class

Mark the old name as renamed and add the new one:

```typescript
exports: {
  OldName: exports.durableObject({ state: "renamed", renamedTo: "NewName" }),
  NewName: exports.durableObject({ storage: "sqlite" })
}
```

**Important:** Also update:

1. The class name in code
2. The `exportName` in bindings
3. Export statements

After the rename has been deployed, remove the `OldName` entry. The deploy reports it as stale.

### Deleting an Agent Class

Mark it as deleted:

```typescript
exports: {
  AgentToDelete: exports.durableObject({ state: "deleted" }),
  AgentToKeep: exports.durableObject({ storage: "sqlite" })
}
```

**Warning:** This permanently deletes all data for that class.

### Migration Best Practices

1. **Keep `exports` matching what is deployed** - Every live class needs an entry with its storage
2. **Remove a rename or delete entry once it is deployed** - It is only needed for the deploy that applies it
3. **Test locally first** - `exports` changes apply on deploy
4. **Back up production data** - Before renaming or deleting

A Durable Object class change cannot be rolled back to a version from before the change. Use `cf deploy`, not `cf workers versions create`, for versions that add, rename, or delete a class.

## Troubleshooting

### "No such Durable Object class"

The class isn't in `exports`:

```typescript
const worker = defineWorker({
  // ...
  exports: {
    MissingClassName: exports.durableObject({ storage: "sqlite" }) // Add it here
  }
});
```

### "Cannot find module" in types

Regenerate types:

```bash
npx cf workers types --no-include-runtime
```

### Secrets not loading locally

Check that `.env` exists and contains the variable:

```bash
cat .env
# Should show: MY_SECRET=value
```

### `env.MyAgent` is not typed

If `getAgentByName(env.MyAgent, name)` fails to typecheck, the binding names its Worker with a string. Bind to the `defineWorker()` value instead, as in the [complete example](#cloudflareconfigts).
