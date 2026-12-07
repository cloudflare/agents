# Sub-agent Routing

How the shipped sub-agent / facet system works **today**.

See also:

- [`rfc-sub-agents.md`](./rfc-sub-agents.md) — why sub-agents were added
- [`rfc-sub-agent-routing.md`](./rfc-sub-agent-routing.md) — why external addressability shipped the way it did

## The model

Sub-agents are child Durable Objects created via `parent.subAgent(Cls, name)`.
They are implemented on top of workerd facets (`ctx.facets`) and have:

- their own isolated SQLite storage
- their own in-memory state
- their own WebSocket clients (once addressed through `/sub/...`)
- colocation with the parent on the same machine

## Addressing

The parent DO is always woken first. Its `onBeforeSubAgent(req, { className, name })`
hook can:

- allow the request through (`void`)
- mutate the request (`Request`)
- short-circuit with a response (`Response`)

After a WebSocket upgrade, the root parent keeps the native socket. Every
frame wakes the root, which forwards it to the child over RPC without
re-running `onBeforeSubAgent`; replies come back the same way.

## Parent-owned registry

Each parent maintains a small framework-owned registry in SQLite as a side effect of:

- `subAgent()` — insert-or-ignore
- `deleteSubAgent()` — delete

Applications can keep their own metadata tables (titles, previews, permissions),
but the registry is the source of truth for whether a child exists.

## Broadcasts and state sync

The parent does **not** receive those broadcasts automatically — talk to it via
RPC if you need parent-side side effects.

## Platform limits (measured)

Measured on a deployment on 23 Nov 2026, on a plain Durable Object with a
facet class from the same Worker. The design has to stay inside these.

- **Depth.** A facet tree is at most 4 deep including the root: a root, its
  facets, their facets and one more level. The fourth `ctx.facets.get()` throws
  `Facet nesting depth limit exceeded`. A session's object can therefore hold
  three levels of sub-agents, and a nested agent-tool chain over facets stops
  there.
- **One isolate.** A facet runs in its parent's isolate, on the same thread,
  and shares its `globalThis` and its 128 MB. Facets isolate data, not memory
  or CPU: two facets each running CPU work take about twice as long together,
  and a facet that runs out of memory resets the parent and every sibling.
- **Resets.** A facet that throws keeps running. A facet that calls
  `ctx.abort()` is reset alone; the root keeps its instance, old stubs to that
  facet fail for good and a fresh `ctx.facets.get()` starts a new instance. A
  root `ctx.abort()` resets the whole tree.
- **Storage.** Each facet has its own SQLite database, isolated both ways and
  deleted with the facet. Nothing commits parent and facet rows together, and
  the runtime cannot list facets, which is why the parent keeps the registry.
  A write in a facet follows the same rule as in a root: it is lost to a reset
  that comes before any I/O unless `storage.sync()` ran first. A write the
  facet made before its RPC returned to the parent survived a root reset
  straight after the call.
- **No alarm.** `setAlarm()` in a facet rejects with `Facets currently cannot
  set alarms.`, and one that is not awaited breaks that facet instance. Nothing wakes a
  facet at a time: it starts again only when its parent calls it, or on an
  event of a hibernatable socket it accepted itself, which the SDK never
  lets it do (see Sockets). No capability may call `setAlarm`
  in a facet.
- **Sockets.** The root owns every socket and forwards events to the facet. A
  hibernatable socket a facet accepted itself did wake only the facet, but
  after a deploy it stopped answering without a close frame (2 runs of 2),
  while a root's hibernated sockets survive a deploy.
- **Calls.** A call from parent to facet takes about 0 ms and is not a
  subrequest hop. A `ReadableStream` returned over RPC errors with
  `ReadableStream received over RPC disconnected prematurely.` when its
  producer resets, so a reader needs a cursor and must attach again.

Not measured: how facets are billed, how their CPU is accounted, and whether
an object's facets share a storage total.

## Design tradeoffs

- **Good:** direct child connections, low-latency parent↔child RPC, clean
  parent/index + child/leaf app structure.
- **Good:** parent-owned registry gives us strict gating and enumeration for free.
- **Good:** sub-agent code can use the normal scheduling API even though the
  parent owns the runtime alarm.
- **Tradeoff:** no independent physical alarms on facets; the root parent
  multiplexes wakes for the whole facet tree.
- **Tradeoff:** three levels of sub-agents at most, and one memory limit for
  the tree (see [Platform limits](#platform-limits-measured)).
- **Tradeoff:** `parentAgent(Cls)` only does the one-hop case; deeper ancestor
  lookup stays explicit.
