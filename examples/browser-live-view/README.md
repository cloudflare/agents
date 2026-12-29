# Browser Live View

A [Think](https://developers.cloudflare.com/agents/) agent that drives a real
Chrome browser over the Chrome DevTools Protocol and **hands off to a human**
when a step needs one — logging in, solving a CAPTCHA, multi-factor auth, or
entering sensitive data — using [Browser Run Live View](https://developers.cloudflare.com/browser-run/features/live-view/).

## What it demonstrates

- [`browserTool`](../../docs/agents/browse-the-web.md#persistent-browser) gives
  the model one browser that stays open between turns. A page the agent opens
  stays open while the human acts, and the next turn continues against the same
  tabs and cookies.
- `browser.liveView()`, surfaced through a `liveView()` callable, drives the
  **Live browser** panel: it lists the browser's open tabs and a Live View URL
  for each, where a human can watch and take control in real time.
- Live View URLs give whoever holds them control of the browser, so they go to
  the UI and never to the model.

The handoff pattern: the agent opens a page → ends its turn and asks for help →
you complete the step in the Live browser panel → you tell the agent to
continue.

## Running

```bash
pnpm install        # from the repo root
pnpm run start      # from this directory
```

Open the printed URL and try:

- "Open example.com and tell me the page title."
- "Go to a login page and let me sign in, then read my account name."

Then open the **Live browser** panel, complete the step, and reply "continue".

> [!NOTE]
> Live View URLs are minted by the real Browser Run service, so this example
> runs the `browser` (and `AI`) bindings in **remote** mode even during local
> `pnpm run start`. You need a Cloudflare account (`npx cf auth login`). Live View
> is not available against the local Browser Rendering simulator.

## How it works

`src/server.ts` — a `Think` agent:

```ts
browser = new Browser({ provider: browserRun(this.env.BROWSER) });

constructor(ctx: AgentContext, env: Env) {
  super(ctx, env);
  this.lifecycle.use(this.browser);
}

getTools() {
  return {
    browser: browserTool({ browser: this.browser, loader: this.env.LOADER })
  };
}

@callable()
async liveView() {
  return (await this.browser.liveView({ mode: "tab" })) ?? null;
}
```

An idle browser closes after 10 minutes. Pass `keepAliveMs` (up to 20 minutes) to
`browserRun()` to give people longer.

`src/client.tsx` — a chat UI (`useAgent` + `useAgentChat`) plus a Live browser
panel that polls `liveView()` and renders the session as a **tabbed browser**: a
tab strip across the top (labelled by page title, falling back to the hostname
via each target's `pageUrl`) and the selected tab embedded below in a single
iframe. The embedded Live View ships its own back/forward/refresh controls and
URL bar, so the panel just hosts the selected tab and auto-embeds one. The
selection is keyed by stable `targetId`, so the background refresh that re-mints
Live View URLs never reloads the iframe out from under a human mid-task. An
"Open" link is offered as a fallback (some pages block embedding).

## Configuration

`cloudflare.config.ts` binds Workers AI (`AI`), Browser Run (`BROWSER`, remote), and a
Worker Loader (`LOADER`) that runs the model's code in a sandbox.

## Related

- [`examples/ai-chat`](../ai-chat/) — browser tools on `AIChatAgent`
- [Browse the Web](../../docs/agents/browse-the-web.md) — the browser tools guide
