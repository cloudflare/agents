> **Unmaintained internal design note.** Nobody keeps this up to date. It may be wrong, and may describe things that never shipped or have since been removed. Don't use it to answer how the SDK behaves; use [the docs](https://developers.cloudflare.com/agents/) and the source.

# Browser Tools

**Status:** experimental (`agents/browser`)

## Problem

Agents need full Chrome DevTools Protocol access — navigation, DOM reads, screenshots, network inspection — without shipping a generated protocol bundle, without handing LLM-generated code a raw network capability, and with one browser whose tabs, cookies, and logins carry over between turns, hibernation, and restarts.

## How It Works

`browserTool` gives the model one browser that stays open between runs, so tabs, cookies, and logins carry over. The host owns the browser: it creates one `Browser` ([browser-sessions.md](./browser-sessions.md)), installs it on its Lifecycle, and passes it in with a Worker Loader binding: `browserTool({ browser, loader })`. A tool rebuilt every turn still reaches the same browser. The model can't start, close, or reset it.

There are three `browserTool`s, one per harness: `agents/browser/pi`, `agents/browser/tanstack-ai`, and `agents/browser/ai-sdk`. All three wrap `createBrowserToolCore` (`browser/browser-tool.ts`), which builds the description and runs the code. The adapters differ only in what they hand the model and the host (see [Adapters](#adapters)).

### A run

1. `execute(input, scope)` queues the run behind earlier runs in the same scope on the same `Browser`. The queue lives in the isolate and is keyed by the `Browser` object, so separately built tools share it. Runs in different scopes run in parallel over their own CDP connections, which Browser Run allows.
2. The run opens a `BrowserSession` on the browser for its scope.
3. `runBrowserCode` (`browser/sandbox.ts`) loads the model's code into a fresh Dynamic Worker from `loader`, with no bindings and `globalOutbound: null`. Its only way out is a `browser` global whose calls go over RPC to the session. The run times out after `timeoutMs` (60 seconds by default). The host keeps its own deadline a few seconds later, since the code can cancel the sandbox's timer. Console output is capped at 100 lines.
4. A screenshot result (a png, jpeg or webp of base64 data under 1 MB) is kept whole. Any other result has base64 payloads redacted and is cut to about 24,000 characters, and so is an error.
5. `session.close()` saves the scope's active tab, closes the CDP connection, and returns a report of what happened to the browser.
6. The tool returns `{ status, executionId, result | error, logs?, notice? }`. Errors are returned, not thrown, so the model can read them and try again.

### The `browser` global

- `browser.cdp({ method, params?, sessionId?, timeoutMs? })` sends a CDP command and returns its result.
- `browser.attachToTarget({ targetId })` makes an open tab active and returns a `sessionId` that keeps working in later runs.
- `browser.spec()` lists the protocol's domains with a one-line description each, and `browser.spec({ domain })` returns one domain's commands, events, and types. The whole protocol is about 650 KB, so it's never returned at once. It's fetched from the live browser, normalized, and cached per binding in the isolate.
- `browser.getDebugLog()` and `browser.clearDebugLog()` read and clear recent CDP traffic.

There is nothing for starting, closing, or resetting browsers. `browser/browser-functions.ts` defines these functions, their one-line docs, and the rules for the CDP mistakes models commonly make, all in one table. The sandbox builds the global from the table and the tool builds its description from it, so the model needs no discovery pass, and another runner (a Workspace module, say) can offer the same API.

### `BrowserSession`

`BrowserSession` (`browser/session.ts`, also available as `browser.session({ scope })`) is one run's connection to the browser. It connects on its first call and holds the rules that make CDP usable from model code:

- **`sessionId: "active"`** points at the tab the scope is working in. The `Browser` stores each scope's active tab, so it carries over between runs. Opening a tab with `Target.createTarget` or switching with `browser.attachToTarget` changes it. A scope with no open tab of its own gets a new blank tab, never one already open (even a blank one could be another scope's, or a popup), so Browser Run's initial blank tab goes unused.
- **One active tab per scope.** Conversations sharing one `Browser` pass different `scope`s and stay in their own tabs; cookies and logins are shared. The report says when another scope closed the scope's tab (`tabClosed`) or is working in it too (`tabShared`).
- **Popups don't take over.** Tabs the page opens itself are reported as `newTabs`, and the model decides whether to switch.
- **A lost browser doesn't stop the run.** If the browser expired, was closed, or crashed, connecting replaces it and the code runs in the new one. The report says `restarted`.
- **The model can't close the browser or get a Live View link.** `Browser.close`, `Browser.crash*`, `Cloudflare.getLiveView` and `Cloudflare.handoff` are refused, and so are `Target.sendMessageToTarget` and `Target.exposeDevToolsProtocol`, which could tunnel them.
- **The model can't intercept requests.** `Fetch.enable` and `Network.setRequestInterception` are refused: model code never receives the events it would have to answer (`Fetch.requestPaused`, `Network.requestIntercepted`), so every intercepted request would hang the tab. The error points to `Network.setBlockedURLs` and `Network.setExtraHTTPHeaders`.
- **Helpful errors.** Each function checks its arguments, and common CDP errors come back with a fix: a page command sent without `sessionId`, a CDP session id from an earlier run, an event sent as a command.
- **Screenshots over 1 MB fail** with a hint to capture the viewport or use JPEG (see [Key Decisions](#key-decisions)).

The tool turns the report into the result's `notice`, a sentence for each of restarted, tab closed, tab shared, and new tabs, plus the observer's dialog and blocked-tab notices and any the developer's `hostObserver` hook added. It's all text, so a runner with only a text channel loses nothing.

### The host observer

Each `BrowserSession` also opens a host-only observer (`browser/observer.ts`): a second CDP connection to the same browser, opened at the same time as the model's. It attaches to each page the session attaches the model to, enables Page there (all dialog answering needs), and runs its per-tab watchers. The model's first command to a tab waits for the observer's setup and watchers there, at most 250 ms, so the first navigation isn't missed.

- **One seam: watchers.** A watcher may set up once on the connection (`connect`, called when it opens, before any tab is attached) and once per tab (`watch`, given a tab object: `send`, `on` and `waitFor` bound to the host's session on that tab, `notify`, and the raw `cdp` and `sessionId`), and may return a cleanup. The SDK's built-ins set up first, so they hear each event first; the developer's `hostObserver` hook is a `watch`, run once the setup shows the target is a page. Dialog answering is the only built-in today. It listens in `connect` and routes each event to its tab by session id, so its listener is ahead of any the hook adds, even a raw `tab.cdp.on` from an earlier tab. Later built-ins (tracing, WebMCP) and a `dialogs` policy option would plug in here without restructuring.
- **Where the hook runs.** On the scope's tab when the session starts, as well as each tab the model attaches to, even if the model then works elsewhere: starting there early is what keeps the first command from waiting. Not on a tab whose setup finishes after close has started: nothing would hear what it set up. Its `notify()` sentences are kept whichever tab they came from; the SDK's notices cover only tabs the model worked in.
- **The hook never fails a run.** It's called synchronously so its listeners miss nothing, and a throw or rejection is logged. The 250 ms cap covers it too: past the cap the model goes ahead, the hook keeps running, and a warning is logged (a different one when the SDK's setup, not the hook, was slow). At close: the flush, then every cleanup with the connection still open (bounded to 1 s in all, waiting for a hook still running to return its cleanup; one returned after the bound isn't run), then the socket closes, then the notices are collected. `notify()` is the hook's only channel into the report, because notices are what reach the model on both routes (`browserTool` and Computer). It keeps 10 sentences of 500 characters per session, so a hook that misbehaves can't push the SDK's own notices out of Computer's 16 KiB stderr tail.
- **Why a tab object, not `{ cdp, sessionId }`.** In a per-tab hook, `cdp.on(method, handler)` without `{ sessionId }` hears every tab, and with two tabs runs twice per event. Binding `on` to the tab removes that mistake.
- **No record yet.** An earlier version also enabled Network and kept a per-tab record of navigations and each main document's status, redirects and load error in the report's `observed`. Nothing read it, so it was taken out (it's in git at `a51051972`). It comes back in step 2 as a watcher on this seam, switched on by the feature that reads it (tracing), not for every session. Measure its CPU on a streaming page then: nearly all the cost measured earlier was Network events.
- **Why a second socket.** Chrome keeps CDP sessions per connection, so model code can't address, detach, or disable the observer's sessions, and the observer's traffic stays out of the model's debug log. A session on the model's own socket would need guards for each of those.
- **Why every session has one.** On Browser Run an unanswered `alert()`, `confirm()` or `prompt()` hangs every later command in its tab until it's reloaded, and only a session that had Page enabled when the dialog opened can answer it. So the observer answers them: it accepts `alert` and `beforeunload` and dismisses `confirm` and `prompt`, and the model gets a notice saying how to answer yes (override `window.confirm` or `window.prompt` first). Measured from a Durable Object, it adds about 22 ms per session on a browser that already has the tab, and about 82 ms on a new one (measured when it also enabled Network). There's no off switch; the decision to open it is one line in `Browser.connect`, so a later `dialogs: false` can skip it there. Dialog answering is a built-in watcher with its own list of answered dialogs. A hook that also answers a dialog loses with "No dialog is showing", deterministically, because the built-in answers on the event first, whether the hook listens with `tab.on` or on `tab.cdp`.
- **Blocked tabs.** A dialog that opened before any observer was connected can't be answered. When the observer's setup in a page times out while the browser still answers, the tab is flagged: a model command to it that times out says to reload or navigate it, and so does the close notice, unless the tab answers by then or the model closed it.

Tradeoffs:

- The hook is advisory, not enforcement: model code can still close the tab, block requests, or serve a page from a service worker, and the hook isn't called when the host connection can't open.
- A hook that changes the page can break it (`Fetch.enable` with no handler hangs the tab), and one that enables Network pays for parsing every request's events in the Durable Object. That's the developer's code doing what it was told; the docs say so.
- It doesn't follow popups or targets that aren't pages, and it misses what happens in a tab before the observer attaches (a `Target.createTarget({ url })` tab's first load, say).
- The model can no longer accept a `confirm()` through CDP: the observer answers first.
- It needs a provider whose second connection reaches the same browser (see [Persistent Browser](./browser-sessions.md#the-host-observer)).

### Code shapes

The tool asks for an async arrow function. The sandbox loads the code as an expression first, and if that doesn't parse, once more as a function body. Codemode's `acorn`-based normalizer also returned a snippet's last expression. The sandbox doesn't parse the code, so a function body that comes back `undefined` gets a `notice` telling the model to `return` the value.

### Adapters

- **pi** returns a pi tool named `browser` unless `name` is passed. A screenshot comes back as an image part the model can see. `scope` defaults to the calling conversation, so sessions, forks, and subagents don't drive each other's tab. The tool is marked `replay: "unsafe"`, so a call cut off by an eviction isn't rerun; the model gets an interrupted result.
- **TanStack AI** returns a `ServerTool` named `browser` unless `name` is passed. TanStack AI gives the host and the model the same output, so a screenshot is replaced by a note, and the description tells the model to read the page with `Runtime.evaluate` instead.
- **AI SDK** returns a tool object; the host picks its name, e.g. `tools: { browser: browserTool(...) }`. Its `toModelOutput` turns a screenshot into a short text summary for the model, plus any `notice`; the full output, image included, stays on the message for the UI.

### Live View

Live View is for the host. It calls `browser.liveView()` to give a person a link into the same browser. The agent can end its turn and pick up after the person is done.

## Key Decisions

- **One browser, owned by the host.** The host creates a `Browser` and passes it in; the tool doesn't start, close, or reset browsers, and the model can't either.
- **No codemode.** Each run is a fresh Dynamic Worker with `globalOutbound: null`. Codemode's replay log mattered for pausing inside a run (approvals, handoffs); handing the browser to a person now ends the turn instead, via the host's `browser.liveView()`. `@cloudflare/codemode` must still be installed while `agents/browser` exports the deprecated codemode APIs (`CodemodeRuntime`, `BrowserConnector`); removing them drops it.
- Do not bundle the CDP spec; fetch it from the live browser and normalize it.
- Keep browser state host-side. The sandbox gets RPC functions only.
- **One active tab per scope**, with runs in a scope queued, so conversations sharing a browser don't fight over a tab.
- **Screenshots over 1 MB fail with a hint.** They're kept whole in the chat message for the UI, and a stored value must fit the SDK's row budget (7,900,000 bytes; a deployed SQLite row holds 8,388,637), or the image is compacted away. Failing early lets the model take a smaller one. Other results are cut to about 24,000 characters before they're stored, so they need no limit.

## Tradeoffs

- No pause inside a run: a human handoff ends the turn, and the agent picks up after.
- No `calls` audit log on the result.
- Runtime spec fetches add latency over a bundled JSON; a per-binding in-memory cache keeps it to one fetch per isolate.
- A snippet's last expression isn't returned, to avoid a parser dependency; the `notice` covers it.

## Verification

`browser-session.test.ts` covers `BrowserSession`'s tab handling, scopes, popups, restarts, and errors. `browser-capability.test.ts` runs `browserTool` end to end on an Agent, including the code shapes the sandbox accepts, errors, logs and timeouts. The real-Chrome suite (`src/browser-tests/`) covers the active tab across runs, popups, detach and reattach, the refused `Browser.close`, and restarts.

# Deprecated

## Codemode connector

`createBrowserTools`, `createBrowserRuntime`, and `BrowserConnector` are deprecated in favour of `browserTool` and won't change. This section records how they work for existing users.

### How it works

Browser access is a **codemode connector**. `BrowserConnector` (namespace `cdp`) plugs into a `CodemodeRuntime` — the durable execution facet from `@cloudflare/codemode` — so the model writes TypeScript against `cdp.*` inside the sandbox and every call is recorded in the runtime's abort-and-replay log:

- `cdp.send(args)` issues a CDP command over a host-side WebSocket; `cdp.attachToTarget` attaches to a page target; `cdp.spec` queries the live protocol description (fetched from the browser, normalized, cached per binding). Normalization keeps parameters, return values, and type properties, and domain-qualifies every `$ref` so it matches a type's `name`.
- `cdp.startSession` / `cdp.sessionInfo` / `cdp.closeSession` / `cdp.resetSession` manage session lifetime from inside the sandbox; `getDebugLog` / `clearDebugLog` aid debugging.
- `cdp.getLiveViewUrl({ targetId?, mode? })` returns a [Live View](https://developers.cloudflare.com/browser-run/features/live-view/) link for a tab — a URL a human can open to watch and control the session in real time. The sandbox uses it for human-in-the-loop handoffs: surface the link, then make an approval-gated call so the run pauses (the codemode runtime's durable pause/approve) until the human is done. It's a `reexecute` read — the URL is ephemeral (~5 min) so it must never be pinned in the replay log.
- The sandbox never holds the socket. It sees a typed RPC surface; the WebSocket, the Browser Rendering session, and all session bookkeeping stay on the host.

`createBrowserTools(options)` returns `{ browser_execute }` — one durable tool. `createBrowserRuntime(options)` additionally exposes the runtime handle (approvals, audit, snippets) and the connector (host-side `sessionInfo()` / `liveView()` / `closeSession()` / `sweep()`). `connector.liveView()` returns the shared (reuse/promoted) session's Live View URLs so the _host_ (e.g. an agent UI or a Slack notification) can hand a human a link into a long-lived session.

#### Live View (human-in-the-loop)

Live View rides data that's already in the protocol: every target in a Browser Run session carries a `devtoolsFrontendUrl` (a `live.browser.run` link). The connector exposes it two ways — `cdp.getLiveViewUrl()` for autonomous handoffs from inside a run, and `connector.liveView()` for host-driven handoffs into the shared session — and optionally rewrites the hosted UI's `mode` query param (`tab` for an interactive page view, `devtools` for the full inspector). Because the codemode runtime already supports pausing a run for approval _with the browser session intact_, "human in the loop" is just: get the URL → surface it → make an approval-gated call → resume after the human acts. No new pause machinery is needed.

#### Session lifecycle

Sessions are acquired against the Browser Rendering binding's REST API (`browser-run.ts`) and tracked in a `BrowserSessionStore` (`DurableBrowserSessionStore` over the DO's storage by default). Three modes:

- **one-shot** (default): a fresh session per codemode execution, stored under `cdp:exec:<executionId>`, torn down in the connector's `disposeExecution` when the execution reaches a terminal status.
- **reuse**: a named session under `cdp:reuse:<key>`, shared across executions; cleaned only by explicit `closeSession` or `sweep()`.
- **dynamic**: starts one-shot; the model can promote the session with `cdp.startSession()`, which moves it to the reuse keyspace so later executions continue in the same browser.

Kitesurf can be selected through the session options, but it does not use this session state machine. A Kitesurf browser is the direct `/v1/devtools/browser?browser=kitesurf` WebSocket itself: there is no POST acquire, reconnectable session id, or delete-by-id lifecycle. The current connector keeps that socket only for the current pass and therefore exposes Kitesurf as one-shot: it rejects reuse, dynamic sessions, pause/resume, Live View, recording, and keep-alive rather than silently degrading those requests.

That one-shot restriction is an Agents SDK policy, not proof that Kitesurf cannot preserve state across codemode calls. A future connector could pin the WebSocket in the owning Agent/Durable Object instance and route later executions through the same connection. Tabs, cookies, and page state would survive while that instance and socket remained alive. This would be a weaker, **connection-pinned** or **best-effort reuse** mode—not Browser Run's durable `reuse` mode—because it could not survive socket loss, Durable Object eviction or restart, deployment, or reconnect from storage. It would also need explicit ownership, idle cleanup, concurrency serialization, and loud failure semantics instead of silently opening a fresh browser after connection loss. Keeping the socket open could similarly span a short codemode pause, but not provide the durable long-wait guarantee of a reconnectable Browser Run session. Preserving the socket would not add Live View: Kitesurf exposes neither the session-scoped target routes nor the `Cloudflare.getLiveView` command needed to mint a Live View URL.

Because `disposeExecution` fires only on terminal transitions — never on pause — a session survives an approval pause by design. The stage-1 `onPassEnd` hook closes the cached WebSocket and releases the per-execution lease at the end of every pass (including pauses); on resume the connector reconnects from the stored session id.

#### Pauses, replay, and attach handles

CDP session ids from `Target.attachToTarget` are scoped to one WebSocket connection, but the runtime's log must replay across reconnects. The connector therefore returns stable **attach handles** (`target:<targetId>`) instead of raw session ids and transparently re-attaches when a handle is used on a new connection — resumed code keeps working without knowing the socket changed. In the persistent-browser connector, a raw `Target.attachToTarget` sent through `cdp.send` still returns Chrome's own id, which only lasts for that run; `Target.detachFromTarget` also accepts a handle.

If Browser Rendering expires a session while a pause waits for a human, the resume surfaces a model-facing error ("browser session expired while awaiting approval") and cleans up the stale store entry.

#### Cleanup backstops

- `runtime.expirePaused()` (codemode) handles the orderly case: stale never-approved pauses (and runs stuck `running` after a host crash) are expired and `disposeExecution` reclaims their sessions.
- `connector.sweep()` is the crash backstop — call it from a scheduled task. Shared `cdp:reuse:*` entries are swept after `maxIdleMs` (default 10 min). Per-execution `cdp:exec:*` entries use a much longer window (`maxExecIdleMs`, default 24h — at least the runtime's paused TTL) and are touched on use, so an active or paused-awaiting-approval run is never swept out from under the runtime. A swept exec entry leaves a `closedAt` tombstone so a later resume fails with a clear "expired or was swept" error instead of silently continuing in a fresh browser.

### Key decisions

- **Connector, not bespoke tools.** Riding the codemode runtime buys durability (abort-and-replay, approvals pausing _inside_ a run with the session intact), the discovery surface (`codemode.search`/`describe`), and snippets — none of which the old provider-injection path had.
- Do not bundle the CDP spec; fetch it from the live browser and normalize it (always `name`, `method`/`event`, concrete arrays), memoized per binding.
- Keep browser state host-side. The sandbox gets RPC helpers only.
- Store session ids durably, keyed by execution (one-shot) or name (reuse), so any isolate can resolve them after hibernation.
- Sequential CDP calls only (instructions tell the model not to `Promise.all` connector calls) — replay ordering must be deterministic.
- Short-held locks around store mutations only; sockets are cached per execution with idle-disconnect as a backstop.

### Tradeoffs

- Runtime spec fetches add latency over a bundled JSON; a per-binding in-memory cache keeps it to one fetch per isolate.
- Stable attach handles add a host-side mapping layer, but make pause/resume invisible to model code.
- The local `wrangler dev` Browser Rendering simulator differs from production (DELETE is a no-op, lifecycle events are unreliable), so e2e assertions validate store-level state and simulate expiry at the storage layer.

### Verification

Unit tests (`browser-connector.test.ts`) cover executionId keying, `disposeExecution` idempotency, `onPassEnd` socket release, sweep over both keyspaces (including exec tombstones, touch-on-use, and the loud resume failure after a sweep), concurrent connect dedupe, and the expired-session error. End-to-end tests (`src/browser-tests/`, run via `pnpm run test:browser` — spawns real `wrangler dev` with `browser` + `LOADER` bindings and Chromium) cover one-shot dispose-on-terminal, dynamic promotion surviving terminal, reuse + sweep, survive-a-pause (session intact across approve), the sequential-calls divergence guard, and a concurrent-socket probe.
