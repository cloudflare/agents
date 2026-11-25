# Notes: pi-durable on a Durable Object

Working notes from moving this example from pi-agent-core's `AgentHarness`
(0.84, vendored) to `@earendil-works/pi-durable` (npm `^1.0.0`). They
record what we decided, what was hard, and what is still missing. Nothing
here is in `agents`.

## What changed

| Before (#2210)                               | Now                                                              |
| -------------------------------------------- | ---------------------------------------------------------------- |
| pi-agent-core `AgentHarness`                 | pi-durable `Harness`                                             |
| `Tasks` run per lane, replay-driving pi      | one Lifecycle wake job, driven by pi's `onWake`                  |
| intake table for queued submissions          | pi's own inbox                                                   |
| `Streams` log per operation, cursors, replay | pi's conversation view (`conversation.watch()`), with its ops    |
| pi's 7 session tables namespaced by adapter  | pi's own `SqliteStorage` schema, prefixed `pi_` (session store)  |
| own event and message projections            | pi's view and operations on the wire, one projection (`view.ts`) |
| compaction config                            | pi's own compaction, on by default; shown as a summary notice    |

The harness went from about 3,600 lines to under 2,000, with no other SDK
primitive besides Lifecycle jobs. In November 2026 it was cut again, to
about 230 lines, after
[earendil's own Durable Object sample](https://github.com/earendil-works/pi-durable-cloudflare)
showed how little pi needs: the wrapper API went, and apps use pi's
`Harness` directly. It now lives in `packages/agents` as
`agents/harness/pi`, with its models from `agents/models/pi-ai`. The client and the tests use the same
reducer.

## Decision: a Lifecycle job, not Tasks, a driver, or the state machine

pi-durable already is a durable execution engine. It has checkpointed tasks,
ownership trees, abort, replay-safe and unsafe tools, retries, and an inbox,
and its `submit()` is durable before it resolves. Around it, the SDK only has
to do one thing: wake the object when pi has work but no memory. That is one
Lifecycle job, owned by `PiHarness` (`onJob` and `#arm` in `harness.ts`). Before Pi 1.4 it was one job per
session; Pi 1.4's `Harness.wake()` made one job for the whole object enough.

- **Tasks.** This was the old design. Tasks journals steps for replay, and pi
  is already the replay authority, so every Tasks step was a no-op wrapper
  around "ask pi". A capability-owned Tasks driver also needed Tasks'
  internal apertures.
- **Driver (#2396).** We built this on the driver first, and it worked.
  But with pi owning admission and replay, all that was left of the driver
  was a queue row per session plus a heartbeat job. The job alone is the
  durable state. The driver's queue, operation ids, `stop`, `onFail`, and
  retries went unused, and its atomic row-plus-job write needed
  `jobs.pushSync` (#2420). A harness with its own durable engine does not
  need a shared driver, so it is not a primitive to share across harnesses.
- **State machine (#2316–#2338).** #2338 ports the old example onto it with
  a drive/park machine, pass counters, and a poll interval. pi's scheduler
  leaves nothing to drive in passes, and child machines (#2333) overlap with
  pi's own task ownership.

### One wake job

The job, `pi-wake`, is kept at the time `pi.wake()` asks for: its `at`
(the earliest sleep), or, while `active`, a heartbeat a minute out,
whichever is first. With neither there is no job, and no alarm. pi calls
`onWake` after each commit that changes it, and the harness re-arms.

When the job fires, `onJob` calls `pi.resume()`, which runs due sleeps and
picks up what an evicted instance left, then reschedules itself from
`pi.wake()`. It never holds the alarm open: nothing keeps the object in
memory while a tool waits without I/O, so the object can be evicted then,
and the heartbeat restarts it. pi reruns a replay-safe tool and reports an
unsafe one interrupted. A failed dispatch reschedules one heartbeat later.

`onWake` runs after the commit, so an object that dies in between would
strand the new work. `harness.admit(work)` closes that window: it arms the
heartbeat, then runs `work`, which is the app's `submit`, `abort`,
`reset`, or `signal`. A stale heartbeat costs one dispatch that finds
nothing and completes.

`onStart` opens pi, arms from `pi.wake()`, and calls `resume()`, which
covers restarts. A per-session job left by a version before Pi 1.4
completes when it runs, after arming the one wake.

Storage failure: a pi whose storage commit failed closes itself. The next
`harness.pi()`, from a request or the heartbeat, opens a new one over what
was committed, once the old one has closed.

## The harness interface

`harness.pi()` returns pi's own `Harness`, and `harness.admit()` wraps calls
that start work. Conversations, submissions, watches, forks, and models
are pi's API. A session in this app is a pi conversation; the root is
`"1"`.

Transport is not part of the harness. The socket protocol (one session per
socket, a tool list on connect, commands) lives in the app's `sockets.ts` and
`protocol.ts`, and the UI projection in `view.ts`, on pi's API, so another
app could put the same conversations on SSE or RPC instead.

Gaps against a general harness interface:

- **Events have no cursor.** pi's watch always starts from the current view
  (a window can start after the newest entry a client has), and there is no
  event log to replay. That is simpler and correct for UIs, but an
  API that promises "replay from any cursor" cannot be built without a log
  that pi does not keep.

## Decision: table prefixing belongs to pi

pi's SQLite schema uses names such as `tasks`, `entries`, `conversations`,
and `documents`, which can collide with other state in the same object.
The old session store rewrote SQL identifiers using names from pi's
exported `SQLITE_MIGRATIONS`. That rewrite was replaced in #2616.

The current `openPiSessionStore()` in
`packages/agents/src/harness/pi/session-store.ts` delegates to pi's
`openDurableObjectSqliteStorage(storage, { prefix })` adapter from
`@earendil-works/pi-durable/storage/sqlite/cloudflare`. The prefix defaults
to `pi_`; the wrapper rejects prefixes starting with `_cf_` (case-insensitive),
which Durable Objects reserve. Pi owns the schema and prefixing, so a
storage prefix option is no longer an unresolved upstream request.

## Hard or unresolved

### pi's timers were in memory

pi sleeps with `setTimeout`: `runtime.sleep(until)` in the scheduler, which
the generation task uses for retry backoff (`{ phase: "retry", until }`) and
deferred polling (`{ phase: "poll", pollAt }`), and which custom tasks can
call too. The deadline is in the checkpoint, so a restart resumes the sleep
correctly. But a pending timer does not keep a Durable Object alive. If
nothing else is in flight, the object is evicted, the timer is gone, and
nothing wakes it until the next request.

Pi 1.4 records sleeps as scheduler state, and `pi.wake()` returns the
earliest one as `at`. The wake job reschedules itself to `at`, so an
evicted object is restarted when the sleep ends.

The harness passes its own `onWake` to `Harness.open`. pi calls it after
open and whenever `pi.wake()` changes, and then sets no in-memory timer for
a sleeping task: the host's alarm calls `resume()`. So the object can
hibernate while a task sleeps.

Before Pi 1.4 the job read the deadline from pi's `LiveDoc`
(`generation.retry.at`, `generation.deferred.pollAt`), a presentation
document that only covered the generation task.

Pi 1.4 shipped what we asked for here: scheduler-owned sleeps
(`runtime.sleepUntil`, `pi.wake()`) and a callback for the host's alarm
(`onWake`). That removed `#longWait` and made custom task sleeps safe on
Durable Objects.

### Alarm wall time

An alarm's dispatch only calls `resume()` and returns. pi's work that it
starts runs on in the object, kept alive by its own I/O (model streams),
not by the alarm, so the 15-minute alarm limit does not bound a run. A
single model request that streams for more than 15 minutes is still at the
platform's mercy.

### Eviction

`evictDurableObject` waits for in-flight work to drain, and a running model
stream is in flight, so the tests crash the object with
`abortAllDurableObjects()` to test recovery mid-stream. A tool that waits
without I/O is not in flight, so `evictWhenIdle` evicts it, and the test
checks that the heartbeat reruns it.

### Listing conversations

`sockets.reattach()` walks every conversation with
`pi.commit((tx) => tx.scanConversations(...))`. The Harness has no listing
of its own.

### Abort needs tools that honor their signal

`conversation.abort()` resolves only once the conversation is idle. A tool
that ignores `context.abortSignal` hangs it. The test's gate tool had to
check the signal. pi's abort has no grace period.

### Watches are per socket and in memory

This is app glue in `sockets.ts`, not the harness. Each socket gets its own
`conversation.watch()`, with pi's default window, after the client asks with a
`watch` message that carries where its transcript ends. The client merges
every view into a `ConversationTranscript` (`mirror.ts`), so a new view
never replaces what it has. After hibernation or eviction, the host's
`onStart` calls `sockets.reattach()`, which re-watches every socket. A watch
that ends because pi closed is
re-watched from right after the last entry the socket got; the watch's
`harness.pi()` reopens pi.
`ctx.getWebSockets(tag)` finds sockets by tag, but nothing gives the tags of
a socket, so the re-watch walks pi's conversations and looks up each one's tag.

### Surprises in pi

- System-prompt changes are positional entries. On the first turn, the
  `system` message comes after the user's input in the model context. The
  faux script has to skip it to find the prompt.
- pi-ai's `openai-completions` API needs the `openai` SDK at runtime, so
  pi-ai depends on it. The old 0.84 archive did not.
- Chord depends on `esbuild`, which is used only by its Node bundler and is
  never reached from a Worker. It is ~12 MB installed. Worth an upstream ask
  that chord move it to an optional peer.
- The npm release 0.99.1 predates the events API, which is why this example
  was first built against a vendored `main`. **0.99.2 ships it** — plus
  `watchEvents`, `AgentEvent`, `AgentEventStream`, and the compaction types —
  so the vendor is gone and the deps are ordinary npm ranges. The inbox and
  ownership were already in published 0.99.1. Subagents are still absent from
  any published release.

### Workspace tools

The model's tools are computer's `createPiTools`, adapted in
`src/workspace.ts`, not pi's own `read`/`bash`/`edit`/`write` on an
`ExecutionEnv`. computer's set comes with the Workspace's limits, locks and
schemas, and its `exec` runs on a Workspace backend. What came up:

- **Two loop models.** `createPiTools` returns declarations and one
  `execute(call)` for a hand-written loop. pi-durable wants a
  `ToolRegistration` per tool, so the adapter pairs them by name. The
  declarations are plain JSON Schema. pi validates any JSON Schema with
  pi-schema, so only the static type needs a cast.
- **Replay is ours to choose.** computer has no replay notion. Reads,
  searches, whole-file `write` and forced `delete` are marked safe. `edit`
  would fail on text it already replaced, and `exec` runs arbitrary code, so
  both are unsafe.
- **`exec`'s description assumes shells.** It is built for a choice of
  backends and talks about `npm test`. With one JavaScript backend that
  misleads the model, so the adapter replaces the description and the
  `command` parameter's text. It documents the typed `codemode:git`
  interface rather than its `cli()`, which gives the model return values it
  can use directly. The model still sometimes tries `node:path` first; the error
  names the module and it recovers.
- **Git is opt-in twice.** The backend gets `codemode:git` from
  `createGitModule()`, but every call fails until the `Workspace` gets
  `git: createGitClient()`, which needs the optional `@platformatic/vfs`
  peer. Network operations also need `createGitModule({ allowNetwork: true })`.
- **`codemode:git` paths are not the client's.** The git client's types say
  `dir` defaults to `/`. Through `codemode:git` the host resolves `dir`
  against the module's working directory and keeps it inside the backend root. The
  `exec` description follows the bridge.
- **Tool calls run in parallel.** pi runs one round's tool calls at once by
  default. In testing the model sent a `clone` and a `log` in the same
  round, and the `log` ran before the clone finished. Marking `exec`
  `executionMode: "sequential"` would order them; not done yet.

### Build

`vite build` needs `packages/codemode` built, because `agents/skills`
imports the optional `@cloudflare/codemode` peer. This is not new to this
example.

## Not done yet

- Subagents. pi-durable's subagent tools (examples 22 and 23) should work
  unchanged as registered tools. The background variant needs the "live work
  keep-alive" above.
- Compaction. pi compacts on its own by default; the UI shows each
  `pi.compaction` entry as an "Earlier messages summarized" notice. The
  example sets no `CompactionPolicy` or hooks of its own.
- `ExecutionEnv` for pi's own `read`/`bash`/`edit`/`write`. Unused here:
  the Workspace tools come from computer instead (see "Workspace tools").
- Session deletion. pi has no conversation delete.
