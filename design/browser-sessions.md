> **Unmaintained internal design note.** Nobody keeps this up to date. It may be wrong, and may describe things that never shipped or have since been removed. Don't use it to answer how the SDK behaves; use [the docs](https://developers.cloudflare.com/agents/) and the source.

# Persistent Browser

**Status:** experimental (`Browser` exported from `agents/browser`)

## Problem

When we tested the original browser tool ([browser-tools.md](./browser-tools.md)) with real models, they spent most of their effort keeping track of the browser instead of doing the task. They looked up and reattached to tabs at the start of most runs, decided when to keep or close browsers, and broke when a tab handle from an earlier run stopped working.

Keeping the browser alive is the host's job. Every run should land in the same browser, and the model should only hear about it when that browser was lost and replaced.

## How it works

A `Browser` is one browser that outlives agent runs. It powers `browserTool`, which lets the model drive the browser by writing CDP code ([browser-tools.md](./browser-tools.md#persistent-browser-tool)). The host can also use it directly.

```ts
import { Browser, browserRun } from "agents/browser";

const browser = new Browser({
  provider: browserRun(env.BROWSER, { recording: true }),
  name: "research" // optional, defaults to "default"
});
```

- **One object, one browser.** The name tells browsers apart when a Durable Object has more than one. The model never sees the name.
- **Provider.** `browserRun(binding, options)` runs the browser on Browser Run. Its options (`keepAliveMs`, `recording`, `guardrails`) apply every time a browser is created, including replacements. `keepAliveMs` defaults to 10 minutes; Browser Run accepts up to 20. Browser Run is the only provider today; bring-your-own-browser would be another one.
- **`connect({ scope })`** reattaches to the browser if it's still running and starts a new one if not. It returns a `CdpConnection`; closing that connection leaves the browser running. `resolve()` does the same without opening a connection.
- **Scopes** say who is driving. Each scope remembers its own active tab (`activeTargetId`, `setActiveTarget`), so two conversations on one browser don't drive each other's page. Cookies, logins, and the tabs themselves are shared. Leaving `scope` out uses `"shared"`.
- **`restarted: true`** means the browser this scope last worked in was lost (closed, idle too long, or crashed), and its tabs and logins are gone, whichever scope noticed first. A scope's first connection reports `false`.
- **`close()`** shuts the browser down. It ends every use of the browser that began before it, whether that use was connected, connecting, or still launching the browser. Open connections drop, and a `resolve()` or `connect()` still in progress rejects. Calls made after it start a new browser.
- **`liveView()`** returns fresh Live View links to the browser's tabs, so a person can watch or take over. It returns `undefined` when there's no running browser.
- **Lifecycle.** Install a `Browser` with `Lifecycle.use()` and it keeps its record in the Durable Object's storage. It never schedules alarms or jobs. Pass your own `store` to use it without Lifecycle.

A Durable Object using its browser directly:

```ts
import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { Browser, browserRun } from "agents/browser";

export class ResearchObject extends DurableObject<Env> {
  readonly browser = new Browser({ provider: browserRun(this.env.BROWSER) });
  readonly lifecycle = Lifecycle.install(this).use(this.browser);

  async fetch(): Promise<Response> {
    const { cdp, restarted } = await this.browser.connect();
    if (restarted) {
      // A new browser: earlier pages are gone.
    }
    try {
      await cdp.send("Page.navigate", { url: "https://example.com" });
    } finally {
      cdp.close(); // the browser keeps running
    }
    return new Response("done");
  }
}
```

On an `Agent`, call `this.lifecycle.use(this.browser)` in the constructor instead.

### Details

- The browser's record is stored at `browser:session:<name>`: the Browser Run session id and timestamps.
- Each scope has a record at `browser:scope:<length of name>:<name>:<scope>`: the Browser Run session it last worked in and its tab there. A scope whose record names an older session was restarted. All of a browser's scope records share one lock. The 100 most recently used are kept; a scope dropped past that starts fresh. Listing them is why `Browser` needs a store with `list`.
- There's no cleanup job. Browser Run shuts down an idle browser on its own, and the next `connect()` notices and starts a new one.
- When a browser is lost or closed, a `browser:retired:<name>` marker is left behind. That marker is how the next `connect()` knows to report `restarted: true`. Markers are never deleted.
- CDP commands and Live View links count as activity and refresh the record at most once a minute. A refresh never brings back a browser that was closed or replaced.
- If two callers start a browser at the same time, the first one wins and the other closes its extra browser. Storage locks never wait on Browser Run network calls.
- If the browser dies between the liveness check and the WebSocket connection, `connect()` starts a new one instead of failing, and reports `restarted: true` to a scope that worked in the old one. If `close()` is what ended the browser, `connect()` rejects instead.
- `Browser` counts `close()` calls in memory. A `resolve()` or `connect()` notes the count when it starts and rejects if it has changed. A launch checks it under the storage lock, just before writing its record: if `close()` was called, it closes its browser and writes only the retired marker.
- When `close()` finds no record but a launch is in progress, it waits for that launch outside the lock, so its result and the marker are right. A launch that fails left nothing to close. Called inside `blockConcurrencyWhile()`, that wait can't finish.
- The count covers one `Browser` object. That's enough with the default store, since a restarted Durable Object's old launches can't write to storage. It doesn't cover several `Browser` objects sharing a custom `store`.

### The host observer

`connect({ hostConnection: true })` (internal) also opens a second CDP connection to the same browser, in parallel with the first, and returns it as `BrowserConnection.hostConnection` (internal), with the `Browser`'s `hostObserver` hook. `BrowserSession` always asks for it and runs its host-only observer on it (see [Browser Tools](./browser-tools.md#the-host-observer)). A raw `connect()` doesn't open one. Every session opens it, with or without a hook, because the observer answers page dialogs, which otherwise hang the tab; it costs about one round trip per session. There's no off switch; `Browser.connect` holds the decision in one place, so if one is added later (it would be `dialogs: false`), it's a few lines there.

- **Why a separate socket.** CDP sessions belong to the connection that made them, so model code on the first socket can't reach or detach the observer's. Opening both at once keeps the cost to about one round trip; opened one after the other, it was a whole extra WebSocket upgrade (about 300 ms).
- **Failure is soft.** If the second socket doesn't open within 2 seconds, the session goes on without it, and a socket that arrives later is closed. Both sockets close together, so the observer never keeps the Durable Object in memory longer than the model's socket did.
- **A provider must say whether a second connection reaches the same browser.** Browser Run's does: it accepts several connections to one session. Kitesurf's doesn't: a Kitesurf browser is its WebSocket, so a second socket would be a second browser. `browserRun()` is the only `Browser` provider today; a provider added later has to declare this, and `Browser` must skip the observer when it can't have one.

## Key decisions

- **The model still writes raw CDP.** A typed set of browser actions was prototyped and parked until tests show it beats raw CDP (see the `park/browser-interaction-contract` branch).
- **The host names the browser, not the model.** `BrowserConnector`, the connector behind `createBrowserTools`, lets the model decide when to keep a browser (its `dynamic` mode). Here the host decides, and a lost browser is always reported, never silently replaced.
- **One object per browser.** An earlier version had one object that managed every browser by name, on top of a separate internal class. The two were hard to tell apart, and naming the browser once up front is simpler.
- **Browser Run handles idle browsers.** An earlier version had a cleanup job. It duplicated `keepAliveMs`, woke idle objects, and could shut down a browser a person was using through Live View, because that traffic never reaches the host.
- **Providers are data; adapters are internal.** `browserRun()` returns a plain config object. `Browser` turns it into an internal `BrowserProviderAdapter` (`providers/provider-adapter.ts`) with one explicit `switch` case per provider kind, and keeps everything else (the record, locks, restart detection, scopes, activity touches) itself. The adapter isn't exported: the set of providers stays closed until a third one is real. Adapters report a lost session as `false` from `isAlive` or a `BrowserSessionGoneError` from `connect`, and throw when they can't tell, so a flaky probe never replaces a live browser.

## Tradeoffs

- `createBrowserTools` still has its own ways of keeping a browser across runs (the connector's `reuse` and `dynamic` modes). They overlap `Browser` until that tool moves onto it.
- Without a cleanup job, the record of a browser that timed out stays in storage until the next `connect()` or `close()`.
- An abandoned browser bills until `keepAliveMs` runs out. Lower it to shut idle browsers down sooner, or raise it (up to 20 minutes) to survive longer gaps between turns.
- Retired markers pile up, one per name ever used. That's fine for a few fixed names; per-user or per-task names would need a way to forget them.
