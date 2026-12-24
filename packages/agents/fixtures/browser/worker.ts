import { Agent, callable, routeAgentRequest } from "agents";
import {
  CodemodeConnector,
  createCodemodeRuntime,
  DynamicWorkerExecutor,
  type CodemodeRuntimeHandle,
  type ConnectorTools,
  type PendingAction,
  type ProxyToolOutput
} from "@cloudflare/codemode";
import { BrowserConnector } from "../../src/browser/connector";
import { browserFunctions } from "../../src/browser/browser-functions";
import { runBrowserCode } from "../../src/browser/sandbox";
import type { BrowserSessionReport } from "../../src/browser/session";
import { Browser, namedBrowserSessionKey } from "../../src/browser/browser";
import { browserRun } from "../../src/browser/providers/browser-run";
import {
  DurableBrowserSessionStore,
  type StoredBrowserSession
} from "../../src/browser/session-store";
import {
  listBrowserTargets,
  connectBrowserSession,
  deleteBrowserSession,
  BrowserRenderingError
} from "../../src/browser/browser-run";

// The codemode runtime facet class must be exported from the worker entry so
// `ctx.exports.CodemodeRuntime` resolves (the vite plugin does this in apps).
export { CodemodeRuntime } from "@cloudflare/codemode";

type Env = {
  BROWSER: Fetcher;
  LOADER: WorkerLoader;
  BrowserTestAgent: DurableObjectNamespace<BrowserTestAgent>;
};

type SessionMode = "one-shot" | "reuse" | "dynamic";

type NamedRunOutput = (
  | { status: "completed"; result: unknown }
  | { status: "error"; error: string }
) & { logs: string[]; report: BrowserSessionReport | null };

/** The named session the persistent-browser tests drive. */
const NAMED_SESSION = "e2e";

/** The browser the host observer tests drive (every session has one). */
const OBSERVED_SESSION = "e2e-observed";

/** The browser whose sessions run a `hostObserver` hook. */
const HOOKED_SESSION = "e2e-hooked";

/** Pages the observer tests navigate to, served by this Worker. */
function servePage(url: URL): Response | undefined {
  switch (url.pathname) {
    case "/pages/ok":
      return new Response("<title>ok</title><p>ok</p>", {
        headers: { "content-type": "text/html" }
      });
    case "/pages/missing":
      return new Response("<title>missing</title>", {
        status: 404,
        headers: { "content-type": "text/html" }
      });
    case "/pages/redirect":
      return Response.redirect(new URL("/pages/ok", url).toString(), 302);
    default:
      return undefined;
  }
}

/** Approval-gated connector used to pause executions mid-run in tests. */
class GateConnector extends CodemodeConnector<Env> {
  name(): string {
    return "gate";
  }

  protected tools(): ConnectorTools {
    return {
      confirm: {
        description: "Ask the user to confirm before continuing.",
        requiresApproval: true,
        inputSchema: {
          type: "object",
          properties: { label: { type: "string" } }
        },
        execute: async (args) => ({ confirmed: true, args })
      }
    };
  }
}

export class BrowserTestAgent extends Agent<Env> {
  #store() {
    return new DurableBrowserSessionStore(this.ctx.storage);
  }

  #connector(mode: SessionMode): BrowserConnector {
    return new BrowserConnector(this.ctx, {
      browser: this.env.BROWSER,
      store: this.#store(),
      session: mode === "one-shot" ? undefined : { mode }
    });
  }

  #runtime(mode: SessionMode): CodemodeRuntimeHandle {
    return createCodemodeRuntime({
      ctx: this.ctx,
      executor: new DynamicWorkerExecutor({ loader: this.env.LOADER }),
      connectors: [
        this.#connector(mode),
        new GateConnector(this.ctx, this.env)
      ],
      name: `browser-${mode}`
    });
  }

  async #execute(
    runtime: CodemodeRuntimeHandle,
    code: string
  ): Promise<ProxyToolOutput> {
    const tool = runtime.tool();
    if (!tool.execute) throw new Error("runtime tool is not executable");
    return (await tool.execute(
      { code },
      { toolCallId: crypto.randomUUID(), messages: [] }
    )) as ProxyToolOutput;
  }

  // ── Persistent named browser (BrowserSession + runBrowserCode) ──

  #namedBrowser(): Browser {
    return new Browser({
      provider: browserRun(this.env.BROWSER),
      name: NAMED_SESSION,
      store: this.#store()
    });
  }

  #observedBrowser(): Browser {
    return new Browser({
      provider: browserRun(this.env.BROWSER),
      name: OBSERVED_SESSION,
      store: this.#store()
    });
  }

  /**
   * A browser whose hook listens for each tab's main-frame navigations, and
   * tells the model what it heard when the session closes.
   */
  #hookedBrowser(): Browser {
    return new Browser({
      provider: browserRun(this.env.BROWSER),
      name: HOOKED_SESSION,
      store: this.#store(),
      hostObserver: (tab) => {
        const heard: string[] = [];
        tab.on("Page.frameNavigated", ({ params }) => {
          const frame = params.frame as { parentId?: string; url?: string };
          if (!frame.parentId && frame.url) {
            heard.push(new URL(frame.url).pathname);
          }
        });
        return () =>
          tab.notify(
            `The hook heard ${tab.targetId} navigate to ${JSON.stringify(heard)}.`
          );
      }
    });
  }

  /**
   * Run code against the persistent browser the way `browserTool`
   * does: one session per run, the code in a Dynamic Worker. Includes the
   * session's report.
   */
  @callable()
  async runNamed(code: string, scope?: string): Promise<NamedRunOutput> {
    return this.#runIn(this.#namedBrowser(), code, scope);
  }

  /** {@link runNamed}, on the observer tests' own browser. */
  @callable()
  async runObserved(code: string, scope?: string): Promise<NamedRunOutput> {
    return this.#runIn(this.#observedBrowser(), code, scope);
  }

  /** Close the observer tests' browser so it doesn't outlive the suite. */
  @callable()
  async closeObserved(): Promise<void> {
    await this.#observedBrowser().close();
  }

  /** {@link runNamed}, on the browser with a `hostObserver` hook. */
  @callable()
  async runHooked(code: string, scope?: string): Promise<NamedRunOutput> {
    return this.#runIn(this.#hookedBrowser(), code, scope);
  }

  /** Close the hooked browser so it doesn't outlive the suite. */
  @callable()
  async closeHooked(): Promise<void> {
    await this.#hookedBrowser().close();
  }

  async #runIn(
    browser: Browser,
    code: string,
    scope: string | undefined
  ): Promise<NamedRunOutput> {
    const session = browser.session({ scope });
    try {
      const ran = await runBrowserCode({
        loader: this.env.LOADER,
        code,
        functions: browserFunctions(session),
        timeoutMs: 60_000
      });
      const report = (await session.close()) ?? null;
      return "error" in ran
        ? { status: "error", error: ran.error, logs: ran.logs, report }
        : { status: "completed", result: ran.result, logs: ran.logs, report };
    } finally {
      // Already closed unless the run threw; a second close does nothing.
      await session.close();
    }
  }

  /** Close the persistent browser so it doesn't outlive the suite. */
  @callable()
  async closeNamed(): Promise<void> {
    await this.#namedBrowser().close();
  }

  /** Storage key of the named session, for corruptStoredSession. */
  @callable()
  async namedSessionKey(): Promise<string> {
    return namedBrowserSessionKey(NAMED_SESSION);
  }

  @callable()
  async run(
    code: string,
    mode: SessionMode = "one-shot"
  ): Promise<ProxyToolOutput> {
    return this.#execute(this.#runtime(mode), code);
  }

  @callable()
  async approve(executionId: string, mode: SessionMode) {
    return this.#runtime(mode).approve({ executionId });
  }

  @callable()
  async pending(mode: SessionMode): Promise<PendingAction[]> {
    return this.#runtime(mode).pending();
  }

  @callable()
  async sessionInfo(mode: SessionMode) {
    return (await this.#connector(mode).sessionInfo()) ?? null;
  }

  @callable()
  async closeSession(mode: SessionMode): Promise<void> {
    await this.#connector(mode).closeSession();
  }

  @callable()
  async sweep(mode: SessionMode, maxIdleMs?: number) {
    return this.#connector(mode).sweep({ maxIdleMs });
  }

  /** All stored session entries (cdp:exec:* and cdp:reuse:*). */
  @callable()
  async storedSessions(): Promise<Record<string, StoredBrowserSession>> {
    return Object.fromEntries(await this.#store().list("cdp:"));
  }

  /** Delete a Browser Run session out-of-band (simulates expiry). */
  @callable()
  async killBrowserSession(sessionId: string): Promise<void> {
    await deleteBrowserSession(this.env.BROWSER, sessionId);
  }

  /**
   * Point a stored entry at a session id that doesn't exist — simulates
   * Browser Run reclaiming the session while a run is paused. (The local
   * simulator treats DELETE as a no-op, so killBrowserSession can't be used
   * to test expiry in `cf dev`.)
   */
  @callable()
  async corruptStoredSession(key: string): Promise<void> {
    const store = this.#store();
    const stored = await store.get(key);
    if (!stored) throw new Error(`No stored session under ${key}`);
    await store.set(key, {
      ...stored,
      sessionId: "00000000-0000-0000-0000-000000000000"
    });
  }

  /** Whether a Browser Run session id is still alive. */
  @callable()
  async sessionAlive(sessionId: string): Promise<boolean> {
    try {
      await listBrowserTargets(this.env.BROWSER, sessionId);
      return true;
    } catch (error) {
      if (error instanceof BrowserRenderingError && error.status === 404) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Probe whether Browser Run allows two concurrent WebSocket connections to
   * one session. Platform-dependent — the test records the answer rather than
   * asserting it.
   */
  @callable()
  async multiSocketProbe(sessionId: string): Promise<{
    concurrent: boolean;
    error?: string;
  }> {
    let first: Awaited<ReturnType<typeof connectBrowserSession>> | undefined;
    let second: Awaited<ReturnType<typeof connectBrowserSession>> | undefined;
    try {
      first = await connectBrowserSession(this.env.BROWSER, sessionId);
      second = await connectBrowserSession(this.env.BROWSER, sessionId);
      const [a, b] = await Promise.all([
        first.send("Browser.getVersion"),
        second.send("Browser.getVersion")
      ]);
      return { concurrent: !!a && !!b };
    } catch (error) {
      return {
        concurrent: false,
        error: error instanceof Error ? error.message : String(error)
      };
    } finally {
      first?.disconnect();
      second?.disconnect();
    }
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const page = servePage(new URL(request.url));
    if (page) return page;
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
};
