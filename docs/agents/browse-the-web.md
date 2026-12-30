# Browse the Web

Browser tools give your agents the full Chrome DevTools Protocol (CDP). Instead of a fixed set of actions (click, screenshot, navigate), the model writes code that sends CDP commands to a live browser, so it can use every domain, command, and event in the protocol.

`browserTool` gives the model one browser that stays open between turns, so tabs, cookies, and logins carry over. There is a version for pi, TanStack AI, and the AI SDK.

> `createBrowserTools`, `createBrowserRuntime`, and Quick Actions are deprecated. They are documented under [Deprecated](#deprecated).

## When to use browser tools

Browser tools are useful when your agent needs to:

- **Inspect web pages** — DOM structure, computed styles, accessibility tree
- **Debug frontend issues** — network waterfalls, console errors, performance traces
- **Scrape structured data** — extract content from rendered pages
- **Capture screenshots or PDFs** — visual snapshots of web content
- **Work behind a login** — sign in once and keep the session across turns

For simple page fetches where you do not need a full browser, `fetch()` is simpler. To let a model read pages as Markdown without a browser, use the [`web_fetch` tool](./fetch-the-web.md) from `agents/webfetch`.

## Persistent browser

You create the browser once on your agent and give the model a tool that drives it. The model never starts or closes the browser.

### Setup

Add a [Browser Run](https://developers.cloudflare.com/browser-run/) binding and a Worker Loader binding to your `cloudflare.config.ts`. The model's code runs in Dynamic Workers from the loader.

```ts
// cloudflare.config.ts
const worker = defineWorker({
  // ...
  compatibilityFlags: ["nodejs_compat"]
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      BROWSER: bindings.browser(),
      LOADER: bindings.workerLoader()
    }
  }
});
```

Install `agents` and `@cloudflare/codemode`, plus the package for your harness: the pi packages for [pi-durable](./harnesses/pi.md), `@tanstack/ai` for TanStack AI, or `ai` for the AI SDK.

```sh
npm install agents @cloudflare/codemode
```

`browserTool` does not use codemode, but `agents/browser` still exports the deprecated APIs that do, so your bundler needs it installed. That requirement goes away when those APIs are removed.

Create a `Browser` on your Durable Object and install it on the object's [Lifecycle](./lifecycle.md), which stores the browser's record and keeps it across hibernation:

```ts
import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { Browser, browserRun } from "agents/browser";

export class MyObject extends DurableObject<Env> {
  browser = new Browser({ provider: browserRun(this.env.BROWSER) });
  lifecycle = Lifecycle.install(this).use(this.browser);
}
```

If you use the `Agent` class, it installs its own `Lifecycle`, so call `this.lifecycle.use(this.browser)` in its constructor instead.

Only Chromium on Browser Run is supported.

### pi

Import `browserTool` from `agents/browser/pi` and install it in an extension. It takes an optional `name` (default `"browser"`):

```ts
import { browserTool } from "agents/browser/pi";

this.registry.install({
  name: "browser",
  tools: [browserTool({ browser: this.browser, loader: this.env.LOADER })]
});
```

- A returned screenshot comes back as an image in the tool result, so the model can see the page and a UI can show it from the transcript. pi-ai only sends the image to models that accept images; other models get the text alone.
- Each pi conversation gets its own active tab: `scope` defaults to the calling conversation, so sessions, forks, and subagents on one object do not drive each other's page. Pass `scope` as a string to share one tab, or as a function of the call (`(api) => string`) to choose.
- pi does not rerun a browser call cut off by an eviction, because the code may have clicked or submitted something. The model gets an interrupted result and can try again; the browser itself is still there.

#### In pi's code mode

pi-durable's code mode lets the model write one script that calls several tools. Install it beside the browser tool, and scripts can call `tools.browser({ code })` with no other setup:

```ts
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

this.registry.install(
  createCodemodeExtension({
    sandbox: new RemoteCodemodeSandbox({
      // A CodemodeSandboxDurableObject deployed as its own Worker.
      remote: () => this.env.CODEMODE_SANDBOX.getByName(this.ctx.id.toString())
    })
  })
);
```

- `tools.browser()` resolves to the run as an object, `{ status, executionId, result, error, logs, notice }`, on errors too, so check `status`.
- A screenshot's `result` is an image block. Pass it to `image()` so the model sees it.
- A script's browser calls run in its conversation's tab, one at a time, even under `Promise.all`.
- The browser code is still a string inside the script, and each call runs in its own Dynamic Worker, as a direct call does.

### TanStack AI

Import `browserTool` from `agents/browser/tanstack-ai`. It takes an optional `name` (default `"browser"`) and returns a `ServerTool`:

```ts
import { chat } from "@tanstack/ai";
import { browserTool } from "agents/browser/tanstack-ai";

const stream = chat({
  adapter,
  tools: [browserTool({ browser: this.browser, loader: this.env.LOADER })],
  messages
});
```

The TanStack AI tool does not support screenshots yet. TanStack AI gives the host and the model the same output, so a returned screenshot is replaced with a note, and the tool tells the model to read the page with `Runtime.evaluate` instead.

### AI SDK

Import `browserTool` from `agents/browser/ai-sdk` and pass it wherever you pass AI SDK tools, under any name:

```ts
import { streamText } from "ai";
import { browserTool } from "agents/browser/ai-sdk";

const result = streamText({
  model,
  messages,
  tools: {
    browser: browserTool({ browser: this.browser, loader: this.env.LOADER })
  }
});
```

To show a screenshot, the model returns it from its code. The full result, image included, stays on the message for your UI, and the model gets a short text summary.

### How the tool behaves

- The model writes an async arrow function against a `browser` global: `browser.cdp({ method, params, sessionId })` sends a command, `browser.attachToTarget({ targetId })` switches tabs, `browser.spec()` lists the protocol's domains and `browser.spec({ domain })` returns one, and `browser.getDebugLog()` shows recent traffic. `sessionId: "active"` points at the tab it is working in, and that tab is remembered across turns.
- The code runs in a fresh Dynamic Worker for each call, with no network access: `browser` is its only way out.
- The tool's description covers the `browser` API and the CDP mistakes models commonly make, so the model does not need a discovery pass first.
- If several chats or users share one `Browser` (for example, many threads on one Durable Object), pass each one's id as `scope`: `browserTool({ browser, loader, scope: threadId })`. Each scope keeps its own active tab, so one chat never drives another's page, while cookies and logins stay shared. Tools that leave `scope` out share one tab. Calls in the same scope wait for each other (and for your own sessions opened with `lock: true`); calls in different scopes run in parallel. The wait does not count toward `timeoutMs`.
- The result's `notice` tells the model what happened to its browser: it was lost (idle past `keepAliveMs`, closed, or crashed) and the code ran in a new one, another chat closed its tab or works in it too, the page opened new tabs, the host answered a page dialog or found a tab a dialog left blocked (see [Page dialogs](#page-dialogs)), or your `hostObserver` added a sentence (see [Run your own code on the model's tabs](#run-your-own-code-on-the-models-tabs)).
- Each call times out after `timeoutMs` (default 60 seconds).
- When the harness aborts a call (the user stops the chat, say), a call still waiting for its scope gives up, and a running call ends with an error result and frees its scope. Anything its code already did in the browser stays done.
- Results are cut to about 24,000 characters. A screenshot can be at most 1 MB, so a full-page screenshot of a long page fails; the model is told to capture the viewport or use JPEG instead.

### Configure the browser

Pass options to `browserRun(binding, options)`:

- `keepAliveMs` is how long an idle browser stays alive: 10 minutes by default, up to 20. Browser Run bills the idle time, so a longer value keeps tabs and logins across longer gaps between turns but costs more when a conversation is abandoned.
- `guardrails` restricts which hostnames the browser may reach, for example `{ allowedDomains: ["example.com", "*.example.com"] }`. See [guardrails](https://developers.cloudflare.com/browser-run/features/guardrails/).
- `recording` turns on [session recording](#session-recording).

To have more than one browser on a Durable Object, give each one a different `name` when calling `new Browser()`:

```ts
research = new Browser({
  name: "research",
  provider: browserRun(this.env.BROWSER)
});
```

### Live View and closing

Call `this.browser.liveView()` to get [Live View](https://developers.cloudflare.com/browser-run/features/live-view/) links into the browser's open tabs, so a person can watch or take over, for example to log in. The links are credentials that can only be opened for about five minutes: give them to a trusted person, never to the model. The agent can end its turn and pick up once the person is done.

Call `this.browser.close()` to shut the browser down. It ends every use of the browser that began before it: open connections drop, and a call that was still starting or connecting to the browser fails with an error. The next call starts a new one.

### Driving the browser from your own code

`browser.session()` gives you what the tool's `browser` global is built on: one connection to the browser, with the same `sessionId: "active"` handling and error hints. Close it when you are done to save the scope's active tab and get a report of what happened to the browser:

```ts
const session = this.browser.session({ scope: threadId });
try {
  await session.send({
    method: "Page.navigate",
    params: { url: "https://example.com" },
    sessionId: "active"
  });
} finally {
  const report = await session.close();
  // { restarted, newTabs, tabClosed, tabShared, notices }, or undefined if unused
}
```

`report.notices` is the report as sentences for the model, the ones `browserTool` puts in its `notice`.

To give model-written code the same `browser` object the tool does (in a sandbox of your own, say), pass it `session.functions`, the `browser.*` functions bound to the session, and describe them with `this.browser.functionDocs()`, which returns `{ functions, rules }`: the functions in Markdown and the rules for using them. Add rules about how your code runs, such as timeouts and what happens to screenshots.

Runs in one scope drive one tab, so if yours can overlap with each other or with `browserTool` calls, open the session with `lock: true`. It takes the scope's lock at its first call and holds it until `close()`; other locking sessions in the scope, including `browserTool` runs, wait for it in order rather than fail. Every function in `session.functions`, the hosts functions included, waits for the lock and rejects once the session is closed. Call `await session.lock({ signal })` first to wait up front, outside any time limit of your own. A `signal` bounds only its own call: that call rejects when it aborts, and the session leaves the queue once no call is still waiting. A call without one, such as the wait a function call makes, never gives up. `session.waitedForLockMs` says how long the session waited.

A session that has the lock holds it until `close()`, whatever happens to the run: aborting a signal, losing the browser, or dropping the session does not release it, and the scope's other locking sessions wait until the Durable Object restarts. Close every locking session in a `finally` block or your run's cleanup, including when connecting failed.

For pi's per-conversation tabs, `conversationScope(String(conversationId))` from `agents/browser` returns the scope pi's `browserTool` uses, `conversation:<id>`. It takes a string and throws on an empty one.

### Internal hostnames

Give the browser hostnames that your Durable Object serves instead of the internet: files in an R2 bucket, a folder in its workspace, a dev server in its sandbox, or another Worker. Each host has a `fetch` function that runs in your Durable Object, so it can use its bindings and state:

```ts
import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { Browser, browserRun, type InternalHostMessage } from "agents/browser";
import { z } from "zod";
// Your own code: serve a workspace folder's files, and reach a port on your
// sandbox. Each returns a Response.
import { fetchSandboxPort, serveWorkspaceFolder } from "./hosts";

// Browser Run calls back into your Worker through this entrypoint.
export { InternalHostRouter } from "agents/browser";

export class MyObject extends DurableObject<Env> {
  browser = new Browser({
    provider: browserRun(this.env.BROWSER, {
      guardrails: { allowedDomains: [] }, // internal hosts only
      internalHosts: {
        router: this.ctx.exports.InternalHostRouter,
        hosts: {
          "assets.internal": {
            description: "Your app's static assets, served from an R2 bucket",
            fetch: async (request) => {
              const { pathname } = new URL(request.url);
              const file = await this.env.ASSETS_BUCKET.get(
                decodeURIComponent(pathname.slice(1))
              );
              if (!file) return new Response("Not found", { status: 404 });
              const headers = new Headers();
              file.writeHttpMetadata(headers); // its Content-Type
              return new Response(file.body, { headers });
            }
          },
          "site.internal": {
            description: "A workspace folder, such as a production build",
            target: z.object({
              folder: z
                .string()
                .startsWith("/workspace/")
                .refine((path) => !path.split("/").includes(".."))
            }),
            fetch: (request, { folder }) =>
              serveWorkspaceFolder(folder, request)
          },
          "preview.internal": {
            description: "Your dev servers",
            target: z.object({ port: z.number().int().min(1024) }),
            fetch: (request, { port }) => fetchSandboxPort(port, request)
          },
          "api.internal": { worker: this.env.API }
        }
      }
    })
  });
  lifecycle = Lifecycle.install(this).use(this.browser);

  // InternalHostRouter calls this to reach your Browser.
  fetchInternalHost(message: InternalHostMessage) {
    return this.browser.fetchInternalHost(message);
  }
}
```

- A host with `fetch` always serves the same thing. Add a `target` schema and the model chooses: it calls `browser.assignHost({ host, target })` in its browser code, the target is checked against the schema and stored, and your `fetch` gets it as its second argument. `target` takes a [Standard JSON Schema](https://standardschema.dev) (Zod 4.2+, ArkType, Valibot via its adapter), which types the argument, or a plain JSON Schema object, which leaves it `unknown`.
- Assignments survive the browser being replaced, eviction, and redeploys. An assignable host answers 502 until it is assigned. Call `this.browser.internalHosts.assign()`, `.clear()`, or `.list()` to manage them yourself.
- A host with `worker` (a service binding or a `ctx.exports` entrypoint) goes straight to that Worker, without passing through your Durable Object.
- The browser tool's description lists each host with its description and schema, and its `browser` global gains `listHosts()`, plus `assignHost()` and `clearHost()` when a host is assignable.
- Internal hosts are plain http on port 80. There is no https and no WebSockets, so a dev server's hot reload will not connect.
- At most 8 hostnames, as bare lowercase names ending in `.internal`, `.test`, `.example`, or `.invalid` (`preview.internal`, not `http://preview.internal:5173`). These suffixes never resolve on the internet, so a host cannot shadow a real site. They are fixed when the browser starts. Changing the set replaces the browser on its next use; changing a `fetch` function does not. Pointing a `worker` host at a different Worker does not either, so call `this.browser.close()` after such a change.
- `guardrails` do not apply to internal hosts. `allowedDomains: []` lets the browser reach only them.
- Any plain http page open in the browser can send requests to internal hosts, including a page on another internal host (Chrome blocks this from https pages as mixed content). Use `allowedDomains: []`, and if a host's requests have side effects, check that their `Origin` is that host.
- When a host's `fetch` throws, the browser gets a 502 and the error is logged. The page does not see the error message.
- Internal hosts only work when deployed. In local dev the browser starts without them and logs a warning.
- Install the `Browser` on a top-level Durable Object or agent. Sub-agents are not supported yet.

`InternalHostRouter` reaches your Durable Object by calling its `fetchInternalHost()` method. With more than one `Browser`, pick the one named by `message.browser`. Without the method, the browser shows a 502 that says what to add. `Agent` has the method built in, so on an agent leave it out.

## Session recording

[Session recording](https://developers.cloudflare.com/browser-run/features/session-recording/) captures everything the agent did so you can review it afterward: an [rrweb](https://github.com/rrweb-io/rrweb) capture of DOM changes, input, and navigation (structured JSON, not video). Turn it on with `browserRun(binding, { recording: true })`. A recording is finalized when the browser closes, so note the session id while the browser is alive and fetch the recording later:

```ts
import { getBrowserRecording } from "agents/browser";

const { sessionId } = await this.browser.resolve();
// ...later, after the browser has closed...
const recording = await getBrowserRecording({
  accountId: this.env.CF_ACCOUNT_ID,
  apiToken: this.env.CF_API_TOKEN,
  sessionId
});
// recording.events is keyed by CDP target (one rrweb event array per tab),
// ready to hand to rrweb-player.
```

Retrieval goes through the Browser Run REST API, so it needs an account id and an API token with `Browser Rendering` read access. Recordings are retained for 30 days and capped at 2 hours per session. A recording spans the browser's whole life, across every turn and every scope sharing it. rrweb masks input fields by default, but treat a recording as potentially sensitive.

## Lower-level helpers

For your own integrations, `agents/browser` also exports the pieces `Browser` is built on:

```ts
import {
  connectUrl,
  createBrowserSession,
  connectBrowserSession,
  loadCdpSpec
} from "agents/browser";

// A CDP connection to any endpoint, such as a local Chrome
const connection = await connectUrl("http://localhost:9222");
const version = await connection.send("Browser.getVersion");
connection.close();

// A Browser Run session you manage yourself
const { sessionId } = await createBrowserSession(this.env.BROWSER, {
  guardrails: { allowedDomains: ["example.com"] }
});
const session = await connectBrowserSession(this.env.BROWSER, sessionId, {
  timeoutMs: 30_000
});

// The normalized CDP protocol, read from a live browser
const spec = await loadCdpSpec({ browser: this.env.BROWSER, sessionId });
```

`connectBrowserSession` does not delete the session when the connection closes, so you can reconnect. `loadCdpSpec` without a `sessionId` creates a temporary session to read the protocol, then deletes it.

A custom `BrowserSource` with no `/json/protocol` endpoint or Browser Run binding can build its spec with `normalizeCdpSpec`. Chrome publishes the protocol as `browser_protocol.json` and `js_protocol.json` ([ChromeDevTools/devtools-protocol](https://github.com/ChromeDevTools/devtools-protocol/tree/master/json)). Merge their `domains`, normalize once, and keep the result, since `normalizeCdpSpec` does not cache:

```ts
import { normalizeCdpSpec, type RawCdpProtocol } from "agents/browser";

// Protocol JSON you already have, such as the two published files
declare const browserProtocol: RawCdpProtocol;
declare const jsProtocol: RawCdpProtocol;

const spec = normalizeCdpSpec({
  domains: [...(browserProtocol.domains ?? []), ...(jsProtocol.domains ?? [])]
});
```

### Listening for CDP events

A `CdpConnection`, from any of these or from `browser.connect()`, also delivers CDP events. `on()` returns a function that stops listening, and `waitFor()` resolves with the next matching event:

```ts
const { cdp } = await this.browser.connect();
try {
  const { targetId } = await cdp.send("Target.createTarget", {
    url: "about:blank"
  });
  try {
    const sessionId = await cdp.attachToTarget(targetId);
    await cdp.send("Page.enable", {}, { sessionId });

    const stop = cdp.on(
      "Page.frameNavigated",
      ({ params }) => {
        // params is typed: params.frame is a Frame.
        if (!params.frame.parentId) console.log("navigated", params.frame.url);
      },
      { sessionId }
    );

    // Start waiting before sending the command that causes the event, and
    // await both together.
    await Promise.all([
      cdp.waitFor("Page.loadEventFired", { sessionId, timeoutMs: 30_000 }),
      cdp.send("Page.navigate", { url: "https://example.com" }, { sessionId })
    ]);
    stop();
  } finally {
    // The browser outlives the connection, so close the tab you opened.
    await cdp.send("Target.closeTarget", { targetId });
  }
} finally {
  cdp.disconnect();
}
```

Commands and events are typed from the [`devtools-protocol`](https://www.npmjs.com/package/devtools-protocol) package. `send()` checks a command's params, requires the ones the protocol requires, and resolves with its typed result; any other command name takes any object and resolves with `unknown`. For events, a handler for `Page.frameNavigated` gets that event's `params`, and so do `waitFor()` and its `predicate`. Any other event name, such as Browser Run's own `Cloudflare.handoffComplete`, works too, with untyped `params`. A `CdpEventHandler` with no type argument handles any event, so one handler can listen for several.

Without `sessionId`, a listener hears the event from every CDP session on the connection and from the browser itself. `sessionId: null` hears browser-level events only. Browser Run sends `Cloudflare.handoffComplete` once at browser level and once per attached session on any connection, tagged with that connection's session id, so listen for it with `sessionId: null` to hear it once.

Handlers run synchronously as each event arrives, so code awaiting a command's reply has already seen the events sent before it. A handler that throws is logged and does not stop the others, and no handler runs once the connection ends. Every handler gets the same event object, so its `params` are read-only. `waitFor()` rejects on timeout (by default the connection's command timeout), when its `signal` aborts, and when the connection closes. A wait that rejects before your code awaits it is not reported as an unhandled rejection, so a failed command beside it leaves nothing behind.

### The host observer

Each browser session opens a second CDP connection beside the model's, for the host. Model code cannot see, address, or detach it. It follows the tabs the session works in (page targets only): the scope's tab when the session starts, and each tab the model attaches to. The model's first command to each tab waits for it to be ready there, at most about 250 ms, so it hears the first navigation; later commands do not wait. It costs about one round trip per session. If it cannot connect within 2 seconds, the session goes on without it.

#### Page dialogs

The SDK answers JavaScript dialogs on the host connection as soon as they open, because an unanswered `alert()`, `confirm()`, or `prompt()` blocks every later command in its tab. It accepts `alert` and `beforeunload`, and dismisses `confirm` and `prompt`, so the host never says yes for the model. The model gets a notice for each dialog saying what was asked and how it was answered. To answer yes, model code overrides the dialog in the page before the step that opens it, for example with `window.confirm = () => true` or `window.prompt = () => "answer"`. A dialog that opened before the host could answer it cannot be answered later, and leaves its tab blocked. The model is told to reload or navigate such a tab when a command to it times out, and again when the session closes if the tab still does not respond.

#### Run your own code on the model's tabs

Pass `hostObserver` (experimental) to run your own code on the host connection, once per tab each session works in. It gets the tab, and can return a cleanup that runs when the session closes:

```ts
browser = new Browser({
  provider: browserRun(this.env.BROWSER),
  hostObserver: async (tab) => {
    let failed = 0;
    tab.on("Network.loadingFailed", ({ params }) => {
      // Chrome also reports requests the page cancelled, by navigating away, say.
      if (!params.canceled) failed++;
    });
    tab.on("Page.frameNavigated", ({ params }) => {
      // The main frame only. The URL can carry tokens: redact it before you log it.
      if (!params.frame.parentId) {
        console.log(tab.scope, "navigated to", params.frame.url);
      }
    });
    await Promise.all([tab.send("Network.enable"), tab.send("Page.enable")]);
    // Runs when the session closes, while the connection is still open.
    return () => {
      if (failed > 0) tab.notify(`${failed} requests failed during this run.`);
    };
  }
});
```

- `tab.send()`, `tab.on()`, and `tab.waitFor()` are bound to the host's CDP session on that tab, so `tab.on()` hears only that tab's events. Enable the domains you listen to yourself. `tab.cdp` is the raw connection, for browser-level commands, and `tab.sessionId` is the host's CDP session id on the tab (not `tab.cdp.sessionId`, which is the Browser Run session's id). `tab.targetId` and `tab.scope` say which tab and scope it is.
- The hook returns nothing or a cleanup function. A one-line arrow that returns a command's promise, such as `(tab) => tab.send("Network.enable")`, is a type error: make it async and await the command, `async (tab) => { await tab.send("Network.enable"); }`, so the model's first command waits for it and a failure is logged.
- The hook runs again on the same tab in every session, and with `browserTool` a session is one tool call. Keep state that should outlive a call in your agent.
- It also runs on the scope's tab when the session starts, before the model's first command, even if the model then works in another tab.
- The model's first command to the tab waits for the SDK's setup and your hook's promise together, at most about 250 ms. After that the model goes ahead, your hook keeps running, and a warning is logged.
- A hook or cleanup that throws or rejects is logged and never fails the run. A `tab.waitFor()` still pending when the session closes rejects if your hook awaits it; one nothing awaits is not an unhandled rejection.
- When the session closes, the SDK finishes its own work, then runs the cleanups with the connection still open, for at most about 1 second in all, then closes the connection and collects the notices. A cleanup your hook returns after that second is not run. A cleanup's commands fail if the model closed the tab, which is logged. Listeners end with the connection.
- `tab.notify(sentence)` adds a sentence to the notices the model gets when the session closes (`report.notices`, and the tool's `notice`), after the SDK's own. A session keeps up to 10, each cut to 500 characters. The model reads them as the host speaking, so quote any text the page controls, as the dialog notices do. Anything else the hook learns, it writes to your agent's storage, state, or logs itself.
- The hook is advice, not enforcement. If the host connection does not open, the hook is not called and the session runs without it, and model code can still close a tab or block requests. Do not build an allowlist or any other control on it.
- The SDK answers each dialog before your hook hears it, even from a listener on `tab.cdp`. Your hook can listen to `Page.javascriptDialogOpening`, but do not answer dialogs from it: if it sends `Page.handleJavaScriptDialog`, the SDK has already answered and the command fails with "No dialog is showing". Do not send `Page.disable` on the tab either, because the SDK's dialog answering uses the same CDP session.
- The hook runs in every session, on every tab the model uses. A hook that enables Network parses an event for every request in your Durable Object. A hook that changes what the page does can break it: `Fetch.enable` without answering each `Fetch.requestPaused` hangs every request in the tab.

## Local development

`cf dev` supports Browser Run in local development. `npx cf dev` (or `vite dev` with the Cloudflare Vite plugin) provisions the browser automatically, so the same `browser: env.BROWSER` setup works locally and when deployed.

## Security considerations

- The model's code runs in a fresh Dynamic Worker for every call, with no network access (`fetch` and `connect` are blocked). `browser` is its only way out.
- CDP commands go to your Durable Object over Workers RPC. The WebSocket and the browser stay in your Durable Object, not the sandbox.
- The model cannot close or crash the browser; `Browser.close` and `Browser.crash*` are refused.
- The model cannot intercept requests: `Fetch.enable` and `Network.setRequestInterception` are refused, because its code never receives the events it would have to answer, so every intercepted request would hang the tab. `Network.setBlockedURLs` and `Network.setExtraHTTPHeaders` still work.
- The model cannot get a Live View link: `Cloudflare.getLiveView` and `Cloudflare.handoff` are refused, and so are `Target.sendMessageToTarget` and `Target.exposeDevToolsProtocol`, which could carry those commands inside them.
- Live View links give whoever holds them control of the browser, including its logins. Do not show them to the model or store them.

# Deprecated

These APIs keep working until they are removed, but will not change.

## `createBrowserTools` and `createBrowserRuntime`

> **Deprecated.** Use [`browserTool`](#persistent-browser). Pausing a run with its session kept while a person works in Live View has no replacement yet, so keep using `createBrowserTools` if you rely on it.

`createBrowserTools` returns a `browser_execute` tool that runs the model's code against a browser through a `cdp` connector on a durable codemode runtime. A run can pause for approval and resume with its browser session intact. It needs `@cloudflare/codemode`, the same `BROWSER` and `LOADER` bindings as `browserTool`, and a `CodemodeRuntime` export from your worker (the `@cloudflare/codemode/vite` plugin adds it):

```ts
export { CodemodeRuntime } from "agents/browser";
```

Create the tools inside a Durable Object, such as an Agent:

```ts
import { createBrowserTools } from "agents/browser/ai"; // or agents/browser/tanstack-ai

const tools = createBrowserTools({
  ctx: this.ctx,
  browser: this.env.BROWSER,
  loader: this.env.LOADER,
  session: { mode: "dynamic" }
});
```

| Option       | Type                             | Default       | Description                                                |
| ------------ | -------------------------------- | ------------- | ---------------------------------------------------------- |
| `ctx`        | `DurableObjectState`             | current Agent | The DO hosting the runtime facet and session store         |
| `browser`    | `BrowserBinding`                 | —             | Browser Run binding                                        |
| `cdpUrl`     | `string`                         | —             | A custom CDP endpoint; takes priority over `browser`       |
| `cdpHeaders` | `Record<string, string>`         | —             | Headers for CDP URL discovery (e.g. Cloudflare Access)     |
| `loader`     | `WorkerLoader`                   | required      | Worker Loader binding for sandboxed execution              |
| `session`    | `BrowserConnectorSessionOptions` | `one-shot`    | Session lifecycle mode                                     |
| `store`      | `BrowserSessionStore`            | DO storage    | Durable store for session ids                              |
| `timeout`    | `number`                         | `30000`       | Execution timeout (also the per-CDP-command timeout)       |
| `name`       | `string`                         | `browser`     | Runtime name — the durable identity of executions/snippets |

Session modes:

- **`one-shot`** (default) — a fresh session per execution, closed when it ends.
- **`reuse`** — a named shared session (`{ mode: "reuse", key }`) that persists across executions until closed or swept.
- **`dynamic`** — starts one-shot; the model can keep the session with `cdp.startSession()`.

Set `session: { recording: true }` to record sessions, or `session: { browser: "kitesurf" }` to use Kitesurf (one-shot only). `createBrowserRuntime` takes the same options and also returns the `connector` for host-side calls: `sessionInfo()`, `liveView()`, `closeSession()`, and `sweep()` (call it from a scheduled task to reclaim stale sessions).

The model's `cdp` connector:

| Method                                                        | Description                                                    |
| ------------------------------------------------------------- | -------------------------------------------------------------- |
| `cdp.send({ method, params?, sessionId?, timeoutMs? })`       | Send a CDP command                                             |
| `cdp.attachToTarget({ targetId, timeoutMs? })`                | Attach to a target; returns a `sessionId` that survives resume |
| `cdp.spec()`                                                  | The normalized CDP protocol                                    |
| `cdp.getDebugLog({ limit? })` / `cdp.clearDebugLog()`         | Recent CDP traffic for this execution                          |
| `cdp.getLiveViewUrl({ targetId?, mode? })`                    | A Live View URL for a person to watch or take over             |
| `cdp.startSession()` _(reuse/dynamic)_                        | Keep the shared session; returns its info                      |
| `cdp.sessionInfo()` _(reuse/dynamic)_                         | Shared session info, or `null`                                 |
| `cdp.closeSession()` / `cdp.resetSession()` _(reuse/dynamic)_ | Close, or close and replace, the shared session                |

For a Live View handoff, the model calls `cdp.getLiveViewUrl()`, shows the link to the user, then makes an approval-gated call. The run pauses while the person works in the browser and resumes in the same session. Connector calls are recorded and replayed on resume, so they must be sequential (no `Promise.all`).

## Quick Actions (stateless browsing)

> **Deprecated.** Use [`browserTool`](#persistent-browser) to drive a browser, the [`web_fetch` tool](./fetch-the-web.md) from `agents/webfetch` to read a page, or call the binding's `quickAction()` directly.

[Quick Actions](https://developers.cloudflare.com/browser-run/quick-actions/) are one-shot Browser Run calls that need only the `browser` binding. `createQuickActionTools` turns them into tools, and `createBrowserTools` includes them by default when a `browser` binding is present (pass `quickActions: false` to leave them out):

```ts
import { createQuickActionTools } from "agents/browser/ai";

const tools = createQuickActionTools({
  browser: this.env.BROWSER,
  maxChars: 20_000 // default 50000; 0 turns truncation off
});
// browser_markdown, browser_extract, browser_links, browser_scrape
```

Pass `actions` to choose tools (`browser_content`, raw HTML, is opt-in) and `options` for host-supplied settings such as `cookies`, `authenticate`, or `gotoOptions`. The same calls are exported as functions: `browserMarkdown`, `browserExtract`, and `runQuickAction(browser, action, params)` for the raw `Response`. Quick Actions need a `compatibilityDate` of `2026-03-24` or later, and `dev: { remote: true }` on the browser binding for local `cf dev`.
