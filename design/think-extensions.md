# ThinkHarness extensions

## How it works

An extension is a function. ThinkHarness runs it once when it loads it, and the function registers what it wants before it returns:

```ts
const houseRules: ThinkExtension = (ctx) => {
  ctx.tools.transform((tools) => tools.delete("exec"));
  ctx.prompt.transform((prompt) =>
    prompt.set("house_rules", { text: "Answer in British English." })
  );
  ctx.on("beforeToolCall", (call) =>
    call.toolName === "write"
      ? { action: "block", reason: "Read only." }
      : undefined
  );
};
```

**Hooks** run in load order:

| Hook                                                    | How the handlers combine                                                                |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `beforeToolCall`                                        | a `run` with a new input passes it on; the first `block` or `substitute` ends the chain |
| `classifyError`                                         | the first class given wins                                                              |
| `onRecovery`                                            | the first `abandon` wins                                                                |
| `afterToolCall`, `onStepFinish`, `onTurnEnd`, `onError` | every handler runs                                                                      |

A handler that throws ends the dispatch with its error, which keeps each ThinkHarness option's contract (a throwing `beforeToolCall` ends the operation `unanswered`). The options' hooks are called as methods of the `hooks` object, as before.

## Extensions Think loads from source

A manifest's `network` hosts are enforced by `HostBridgeLoopback`, the binding the app already re-exports for host access. The extension Worker's `globalOutbound` is that binding, so every `fetch()` it makes arrives at the bridge's `fetch`. The bridge checks the URL with the web tools' URL policy (`allowedHosts` from the manifest, private and local addresses refused) and answers `403` when it fails. It forwards a request that passes with `redirect: "manual"`, so each redirect hop comes back through the check. A TCP socket (`connect()`) from the Worker fails, even to a listed host: the bridge has no way to check a socket, so the outbound refuses it. Before the hosts were enforced, such a socket opened to any host. Without the re-export, or with an app's own `createHostBinding`, which may serve the host operations alone, nothing is known to enforce the list. The Worker then keeps the agent's network as before, and the manager warns once. An extension with no hosts has no network at all.

## Guarantees

The core stores nothing: it adds no row, key or job. One thing is durable, and it predates the core. `Think`'s public `ExtensionManager`, when given `storage`, keeps each extension loaded at run time as `ext:<name>` (manifest and source) in the object's storage, deletes it on `unload`, and `restore()` loads them again after a restart. Moving these records into the manager as a capability comes with run-time loading on ThinkHarness.

In memory, per harness:

- the manager: one entry per loaded extension;
- each runtime: for each session built in this isolate, the latest tool it set under each name. A later build adds and replaces, and never drops a name, so a turn's tools stay callable after another build (a watch, the next turn) leaves one out. Bounded by the tool names it ever set for the session; converted entries in a `WeakMap` keyed by tool object; the calls running now, removed when each ends.

## Tradeoffs

- A build resolves the `tools` and `system` options where the harness used to resolve only the tools, so a per-session `system` function runs on those builds too. It is expected to be cheap and pure.
- A tool's description given as a function is resolved once per tool object, not once per request.
- A turn's build is pinned per attempt, but a tool's functions are looked up by name, so a `tools` function that returns a different function under the same name between two builds runs the newer one.

## Measured

20 zod tools, one build plus what the AI SDK does to send them (Node, in process): 0.025 ms when the `tools` option returns the same tool objects each time (0.13 ms before, because the AI SDK converted every schema per request), 0.29 ms against 0.26 ms when it builds new tool objects on every call.
