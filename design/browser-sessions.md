# Persistent Browser

**Status:** experimental (`Browser` exported from `agents/browser`)

## Problem

When we tested the original browser tool ([browser-tools.md](./browser-tools.md)) with real models, they spent most of their effort keeping track of the browser instead of doing the task. They looked up and reattached to tabs at the start of most runs, decided when to keep or close browsers, and broke when a tab handle from an earlier run stopped working.

Keeping the browser alive is the host's job. Every run should land in the same browser, and the model should only hear about it when that browser was lost and replaced.

## How it works

A `Browser` is one browser that outlives agent runs. It powers `browserTool`, which lets the model drive the browser by writing CDP code ([browser-tools.md](./browser-tools.md#persistent-browser-tool)). The host can also use it directly.

### The host observer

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
