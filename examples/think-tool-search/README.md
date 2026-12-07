# Think Tool Search

A Think agent whose tool list stays the same on every turn, while a search tool reaches whichever of 30 tools the user can use this turn.

## Run

You need `cf` signed in (`npx cf auth login`) to an account with Workers AI access. The example uses `bindings.ai({ dev: { remote: true } })`, so local development calls Workers AI.

```bash
pnpm install
pnpm run start
```

Open the local URL and send one of the prompts. Then connect an app in the sidebar (Slack, say) and ask about it. For each turn the sidebar shows the tools the model got, a digest of their definitions, and how many input tokens the provider read from its cache.

## Why the tool list should not change

The provider caches the start of each request: tool definitions first, then the system prompt, then the messages. A turn that sends the same start as the last one reads it from cache. A turn whose tool list changed sends a new start, and the provider has to read the whole conversation again at full price. On `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, cached input costs $0.006 per million tokens against $0.30 uncached.

So when the tools a user can reach change (they connect an app, their role changes, the message comes from somewhere else), change what a search finds, not the tool list.

## How it works

The model always gets two tools, `search_tools` and `call_tool` (`src/tool-search.ts`). `beforeTurn` decides what they can reach this turn; `getTools()` never changes:

```ts
export class ToolSearchAgent extends Think<Env, DemoState> {
  #catalog: TurnCatalog = { available: {}, unavailable: {} };

  override getTools() {
    return createToolSearchTools(() => this.#catalog);
  }

  override beforeTurn(ctx: TurnContext) {
    // The workspace here; ctx.body, ctx.messenger or ctx.messages work too.
    this.#catalog = turnCatalogFor(this.state.workspace);
    // Offer only these two tools, not Think's workspace file tools.
    return { activeTools: ["search_tools", "call_tool"] };
  }
}
```

- `search_tools` returns up to five matches with their input schemas. It also names matching tools the user cannot reach, and why, so the model can say what would unlock them.
- `call_tool` looks the tool up in the catalog of the turn it runs in, validates the input against the tool's schema and runs it. A tool the model found on an earlier turn but that is out of reach now (its app was disconnected) is refused with the reason.
- `call_tool` asks for approval when the tool it runs does. Refunds and merges pause for the user to approve, as they would if the model called them directly.

The workspace (connected apps and role) lives in agent state, changed through `@callable` methods, so a client cannot claim to be an admin in its request.

**Naive mode** in the sidebar sends the reachable tools to the model directly. Its tool list changes whenever the workspace does. On the next turn the provider can only reuse the cached prefix up to the first tool that changed, so the first model call reads the rest of the conversation again at full price. The agent registers every tool in both modes and picks with `activeTools`, because a call waiting for approval can only run if its tool is still registered when the user answers.

## Tests

```bash
pnpm test
```

The tests cover search, refusal of disconnected and admin-only tools, input validation and approval.

## Related

- [`codemode-connectors`](../codemode-connectors): the other answer to a big or changing set of tools. The model writes code that searches, describes and calls connector methods, and can combine several calls in one step. If its connectors change per turn, give the code tool a fixed `description`, since the default one lists the connectors.
- [`dynamic-tools`](../dynamic-tools): tools the browser defines at runtime.
