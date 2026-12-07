# Browser Tools

**Status:** experimental (`agents/browser`)

## Problem

Agents need full Chrome DevTools Protocol access — navigation, DOM reads, screenshots, network inspection — without shipping a generated protocol bundle, without handing LLM-generated code a raw network capability, and with one browser whose tabs, cookies, and logins carry over between turns, hibernation, and restarts.

## How It Works

### The host observer

Each `BrowserSession` also opens a host-only observer (`browser/observer.ts`): a second CDP connection to the same browser, opened at the same time as the model's. It attaches to each page the session attaches the model to, enables Page there (all dialog answering needs), and runs its per-tab watchers. The model's first command to a tab waits for the observer's setup and watchers there, at most 250 ms, so the first navigation isn't missed.

- **No record yet.** An earlier version also enabled Network and kept a per-tab record of navigations and each main document's status, redirects and load error in the report's `observed`. Nothing read it, so it was taken out. It comes back in step 2 as a watcher on this seam, switched on by the feature that reads it (tracing), not for every session. Measure its CPU on a streaming page then: nearly all the cost measured earlier was Network events.
- **Why every session has one.** On Browser Run an unanswered `alert()`, `confirm()` or `prompt()` hangs every later command in its tab until it's reloaded, and only a session that had Page enabled when the dialog opened can answer it. So the observer answers them: it accepts `alert` and `beforeunload` and dismisses `confirm` and `prompt`, and the model gets a notice saying how to answer yes (override `window.confirm` or `window.prompt` first). Measured from a Durable Object, it adds about 22 ms per session on a browser that already has the tab, and about 82 ms on a new one (measured when it also enabled Network). There's no off switch; the decision to open it is one line in `Browser.connect`, so a later `dialogs: false` can skip it there. Dialog answering is a built-in watcher with its own list of answered dialogs. A hook that also answers a dialog loses with "No dialog is showing", deterministically, because the built-in answers on the event first, whether the hook listens with `tab.on` or on `tab.cdp`.

Tradeoffs:

- The hook is advisory, not enforcement: model code can still close the tab, block requests, or serve a page from a service worker, and the hook isn't called when the host connection can't open.
- A hook that changes the page can break it (`Fetch.enable` with no handler hangs the tab), and one that enables Network pays for parsing every request's events in the Durable Object. That's the developer's code doing what it was told; the docs say so.
- It doesn't follow popups or targets that aren't pages, and it misses what happens in a tab before the observer attaches (a `Target.createTarget({ url })` tab's first load, say).
- The model can no longer accept a `confirm()` through CDP: the observer answers first.
- It needs a provider whose second connection reaches the same browser (see [Persistent Browser](./browser-sessions.md#the-host-observer)).

## Key Decisions

- **One browser, owned by the host.** The host creates a `Browser` and passes it in; the tool doesn't start, close, or reset browsers, and the model can't either.
- **No codemode.** Each run is a fresh Dynamic Worker with `globalOutbound: null`. Codemode's replay log mattered for pausing inside a run (approvals, handoffs); handing the browser to a person now ends the turn instead, via the host's `browser.liveView()`. `@cloudflare/codemode` must still be installed while `agents/browser` exports the deprecated codemode APIs (`CodemodeRuntime`, `BrowserConnector`); removing them drops it.
- Do not bundle the CDP spec; fetch it from the live browser and normalize it.
- Keep browser state host-side. The sandbox gets RPC functions only.
- **One active tab per scope**, with runs in a scope queued, so conversations sharing a browser don't fight over a tab.
- **Screenshots over 1 MB fail with a hint.** They're kept whole in the chat message for the UI, and a stored message must fit SQLite's row, or the image is compacted away. Failing early lets the model take a smaller one. Other results are cut to about 24,000 characters before they're stored, so they need no limit.

## Tradeoffs

- No pause inside a run: a human handoff ends the turn, and the agent picks up after.
- No `calls` audit log on the result.
- Runtime spec fetches add latency over a bundled JSON; a per-binding in-memory cache keeps it to one fetch per isolate.
- A snippet's last expression isn't returned, to avoid a parser dependency; the `notice` covers it.

# Deprecated

## Codemode connector

`createBrowserTools`, `createBrowserRuntime`, and `BrowserConnector` are deprecated in favour of `browserTool` and won't change. This section records how they work for existing users.

### How it works

#### Session lifecycle

Sessions are acquired against the Browser Rendering binding's REST API (`browser-run.ts`) and tracked in a `BrowserSessionStore` (`DurableBrowserSessionStore` over the DO's storage by default). Three modes:

- **one-shot** (default): a fresh session per codemode execution, stored under `cdp:exec:<executionId>`, torn down in the connector's `disposeExecution` when the execution reaches a terminal status.
- **reuse**: a named session under `cdp:reuse:<key>`, shared across executions; cleaned only by explicit `closeSession` or `sweep()`.
- **dynamic**: starts one-shot; the model can promote the session with `cdp.startSession()`, which moves it to the reuse keyspace so later executions continue in the same browser.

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
