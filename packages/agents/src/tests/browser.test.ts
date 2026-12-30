import { describe, expect, it, vi } from "vitest";
import {
  Browser,
  type BrowserOptions,
  DEFAULT_BROWSER_NAME,
  DEFAULT_BROWSER_SCOPE,
  namedBrowserSessionKey
} from "../browser/browser";
import {
  BROWSER_SESSION_KEEP_ALIVE_DEFAULT_MS,
  type BrowserRunOptions,
  browserRun
} from "../browser/providers/browser-run";
import {
  type BrowserBinding,
  openOneShotBrowserSession,
  type OneShotBrowserSessionOptions
} from "../browser/browser-run";
import type {
  BrowserSessionLock,
  BrowserSessionStore,
  ListableBrowserSessionStore,
  StoredBrowserSession
} from "../browser/session-store";

class MemorySessionStore implements BrowserSessionStore {
  sessions = new Map<string, StoredBrowserSession>();
  /** Keys whose lock is currently held — locks must never span network calls. */
  heldKeys = new Set<string>();
  #queues = new Map<string, Promise<void>>();

  async acquireLock(key: string): Promise<BrowserSessionLock> {
    const previous = this.#queues.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    this.#queues.set(
      key,
      previous.then(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          })
      )
    );
    await previous;
    this.heldKeys.add(key);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.heldKeys.delete(key);
        release();
      }
    };
  }

  async get(key: string) {
    return this.sessions.get(key);
  }
  async set(key: string, session: StoredBrowserSession) {
    this.sessions.set(key, session);
  }
  async delete(key: string) {
    this.sessions.delete(key);
  }
  async list(prefix: string) {
    const result = new Map<string, StoredBrowserSession>();
    for (const [key, session] of this.sessions) {
      if (key.startsWith(prefix)) result.set(key, session);
    }
    return result;
  }
}

/** A CDP WebSocket stub that acks accept/close — enough for connect tests. */
class FakeSocket {
  closeCount = 0;
  #listeners = new Map<string, Array<(event: unknown) => void>>();
  accept(): void {}
  send(_data: string): void {}
  addEventListener(type: string, fn: (event: unknown) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(fn);
    this.#listeners.set(type, list);
  }
  close(): void {
    this.closeCount++;
    this.emit("close");
  }
  /** Fire listeners without a caller-side close — peer closure / errors. */
  emit(type: string, event: unknown = {}): void {
    for (const fn of this.#listeners.get(type) ?? []) fn(event);
  }
}

interface RecordedRequest {
  url: string;
  method: string;
  upgrade: boolean;
  body?: unknown;
}

function createFakeBrowser(options?: {
  /** Statuses to return (once each) from /json/list liveness probes. */
  listStatuses?: number[];
  /** Statuses to return (once each) from session DELETE calls. */
  deleteStatuses?: number[];
  /** Upgrade requests return a response with no WebSocket. */
  failUpgrades?: boolean;
  /** Statuses to return (once each, no WebSocket) from upgrade requests. */
  upgradeStatuses?: number[];
  /** Awaited before each session create responds — for race orchestration. */
  onCreate?: () => Promise<void> | void;
  /** Awaited before each liveness probe responds. */
  onList?: () => Promise<void> | void;
  /** Awaited before each session DELETE responds. */
  onDelete?: () => Promise<void> | void;
  /** Awaited before each WebSocket upgrade responds. */
  onUpgrade?: () => Promise<void> | void;
  /** Called on every fetch — for lock-discipline assertions. */
  onFetch?: () => void;
}) {
  const requests: RecordedRequest[] = [];
  const sockets: FakeSocket[] = [];
  let created = 0;
  const listStatuses = [...(options?.listStatuses ?? [])];
  const deleteStatuses = [...(options?.deleteStatuses ?? [])];
  const upgradeStatuses = [...(options?.upgradeStatuses ?? [])];

  const browser = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      options?.onFetch?.();
      const url = String(input);
      const method = init?.method ?? "GET";
      const upgrade = new Headers(init?.headers).get("Upgrade") === "websocket";
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, upgrade, body });

      if (upgrade) {
        await options?.onUpgrade?.();
        if (options?.failUpgrades) return new Response(null, { status: 502 });
        const upgradeStatus = upgradeStatuses.shift();
        if (upgradeStatus) return new Response(null, { status: upgradeStatus });
        const socket = new FakeSocket();
        sockets.push(socket);
        const sessionId =
          url.match(/\/browser\/(session-[^/?]+)/)?.[1] ?? "session-upgraded";
        const response = new Response(null, {
          headers: { "cf-browser-session-id": sessionId }
        });
        Object.defineProperty(response, "webSocket", { value: socket });
        return response;
      }
      if (method === "POST") {
        await options?.onCreate?.();
        created++;
        return Response.json({ sessionId: `session-${created}` });
      }
      if (method === "DELETE") {
        await options?.onDelete?.();
        const status = deleteStatuses.shift();
        return new Response(null, { status: status ?? 204 });
      }
      if (url.endsWith("/json/protocol")) {
        return Response.json({
          domains: [{ domain: "Page", commands: [{ name: "navigate" }] }]
        });
      }
      if (url.endsWith("/json/list")) {
        await options?.onList?.();
        const status = listStatuses.shift();
        if (status) return new Response(null, { status });
        return Response.json([{ id: "target-1", type: "page" }]);
      }
      return new Response(null, { status: 204 });
    }
  };

  return { browser, requests, sockets };
}

function creates(requests: RecordedRequest[]) {
  return requests.filter((r) => r.method === "POST" && !r.upgrade);
}
function deletes(requests: RecordedRequest[], sessionId?: string) {
  return requests.filter(
    (r) => r.method === "DELETE" && (!sessionId || r.url.includes(sessionId))
  );
}

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(condition()).toBe(true);
}

/** A promise a test settles by hand, to hold a Browser Run call open. */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** What a call gets when `close()` ends it before it finished. */
const CLOSED_DURING_CALL =
  'Browser "checkout" was closed while it was starting or connecting. Call again to start a new browser.';

/** A standalone `Browser` over `binding` — a custom store needs no Lifecycle. */
function createBrowser(
  binding: BrowserBinding,
  store: ListableBrowserSessionStore,
  options: Omit<BrowserOptions, "provider" | "store"> & {
    run?: BrowserRunOptions;
  } = {}
): Browser {
  const { run, ...rest } = options;
  return new Browser({ provider: browserRun(binding, run), store, ...rest });
}

describe("new Browser", () => {
  it("derives its Lifecycle capability id from its name", () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    expect(createBrowser(browser, store).capabilityId).toBe("browser:default");
    expect(
      createBrowser(browser, store, { name: "research" }).capabilityId
    ).toBe("browser:research");
  });

  it("rejects an empty name", () => {
    const { browser } = createFakeBrowser();
    expect(() =>
      createBrowser(browser, new MemorySessionStore(), { name: " " })
    ).toThrow("Browser names must be non-empty");
  });
});

describe("Browser.resolve", () => {
  it("creates on first use, pins keep_alive to the 10-minute default, restarted: false", async () => {
    const { browser, requests } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store);

    const resolved = await named.resolve();

    expect(resolved.name).toBe(DEFAULT_BROWSER_NAME);
    expect(resolved.sessionId).toBe("session-1");
    // First use: nothing existed before, so nothing was lost.
    expect(resolved.restarted).toBe(false);

    const [create] = creates(requests);
    expect(create.url).toContain(
      `keep_alive=${BROWSER_SESSION_KEEP_ALIVE_DEFAULT_MS}`
    );

    // The record lives under the named keyspace; sessionId stays internal.
    const stored = store.sessions.get(namedBrowserSessionKey("default"));
    expect(stored?.sessionId).toBe("session-1");
  });

  it("reattaches to a live session without creating", async () => {
    const { browser, requests } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, { name: "checkout" });

    const first = await named.resolve();
    const second = await named.resolve();

    expect(second.sessionId).toBe(first.sessionId);
    expect(second.restarted).toBe(false);
    expect(creates(requests)).toHaveLength(1);
    // Reattach freshens the record so the host sees activity.
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
  });

  it("recreates a dead session and reports restarted: true", async () => {
    // First probe of the stored session fails: expired upstream (410).
    const { browser, requests } = createFakeBrowser({ listStatuses: [410] });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store);

    const first = await named.resolve();
    const second = await named.resolve();

    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.restarted).toBe(true);
    expect(creates(requests)).toHaveLength(2);
  });

  it("keeps the browser when the liveness probe fails for another reason", async () => {
    // A 500 says nothing about whether the browser is gone, so the record
    // must survive and the error reach the caller.
    const { browser, requests } = createFakeBrowser({ listStatuses: [500] });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store);

    const first = await named.resolve();
    await expect(named.resolve()).rejects.toThrow(/500/);

    const again = await named.resolve();
    expect(again.sessionId).toBe(first.sessionId);
    expect(again.restarted).toBe(false);
    expect(creates(requests)).toHaveLength(1);
  });

  it("keeps sessions separate per name", async () => {
    const { browser, requests } = createFakeBrowser();
    const store = new MemorySessionStore();
    const a = await createBrowser(browser, store, {
      name: "research"
    }).resolve();
    const b = await createBrowser(browser, store, {
      name: "checkout"
    }).resolve();

    expect(a.sessionId).not.toBe(b.sessionId);
    expect(creates(requests)).toHaveLength(2);
    expect(store.sessions.has(namedBrowserSessionKey("research"))).toBe(true);
    expect(store.sessions.has(namedBrowserSessionKey("checkout"))).toBe(true);
  });

  it("reapplies durable creation options on every create", async () => {
    // The stored session dies once, forcing a second create.
    const { browser, requests } = createFakeBrowser({ listStatuses: [404] });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, {
      run: {
        keepAliveMs: 30_000,
        recording: true,
        guardrails: { allowedDomains: ["example.com", "*.example.com"] }
      }
    });

    await named.resolve();
    await named.resolve(); // dead — recreated

    const all = creates(requests);
    expect(all).toHaveLength(2);
    for (const create of all) {
      expect(create.url).toContain("keep_alive=30000");
      expect(create.url).toContain("recording=true");
      // Guardrails ride the POST body, per the Browser Run REST contract.
      expect(create.body).toEqual({
        guardrails: { allowedDomains: ["example.com", "*.example.com"] }
      });
    }
  });

  it("reads the provider's options at each create", async () => {
    const { browser, requests } = createFakeBrowser({ listStatuses: [404] });
    const options: BrowserRunOptions = { keepAliveMs: 600_000 };
    const named = new Browser({
      provider: browserRun(browser, options),
      store: new MemorySessionStore()
    });

    await named.resolve();
    options.keepAliveMs = 30_000;
    await named.resolve(); // dead — recreated

    const [first, second] = creates(requests);
    expect(first.url).toContain("keep_alive=600000");
    expect(second.url).toContain("keep_alive=30000");
  });

  it("never holds the store lock across Browser Run calls", async () => {
    const store = new MemorySessionStore();
    const violations: string[] = [];
    const { browser } = createFakeBrowser({
      listStatuses: [410],
      onFetch: () => {
        if (store.heldKeys.size > 0) {
          violations.push([...store.heldKeys].join(","));
        }
      }
    });
    const named = createBrowser(browser, store);

    await named.resolve();
    await named.resolve(); // probe + recreate path
    await named.close();

    expect(violations).toEqual([]);
  });

  it("reports restarted: true to every resolver racing a dead-session recovery", async () => {
    let releaseCreates!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCreates = resolve;
    });
    let createCalls = 0;
    const { browser, requests } = createFakeBrowser({
      listStatuses: [404],
      // Hold every replacement create open so both resolvers are mid-recovery
      // at once — the window where the restart evidence used to vanish.
      onCreate: () => {
        createCalls++;
        return createCalls > 1 ? gate : undefined;
      }
    });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, { name: "checkout" });

    await named.resolve(); // session-1, later found dead

    const a = named.resolve();
    await waitUntil(() => createCalls === 2); // A detected death, is creating
    const b = named.resolve();
    await waitUntil(() => createCalls === 3); // B joined the recovery
    releaseCreates();

    const [first, second] = await Promise.all([a, b]);
    expect(first.sessionId).toBe(second.sessionId); // first-commit-wins
    expect(deletes(requests)).toHaveLength(1); // the redundant browser died
    // Both resolvers lost the prior browser's state — both must say so.
    expect(first.restarted).toBe(true);
    expect(second.restarted).toBe(true);
  });

  it("rejects when the name is used and closed during its create", async () => {
    let releaseFirstCreate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstCreate = resolve;
    });
    let createCalls = 0;
    const { browser, requests } = createFakeBrowser({
      // Hold A's create open; later creates respond immediately.
      onCreate: () => {
        createCalls++;
        return createCalls === 1 ? gate : undefined;
      }
    });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, { name: "checkout" });

    // A finds the name unused and starts creating…
    const a = named.resolve();
    await waitUntil(() => createCalls === 1);
    // …while B uses the name and closes it, emptying the key again.
    const b = await named.resolve();
    expect(b.restarted).toBe(false);
    expect(await named.close()).toBe(true);
    releaseFirstCreate();

    // A began before the close, so it ends too, and its browser with it.
    await expect(a).rejects.toThrow(CLOSED_DURING_CALL);
    expect(deletes(requests)).toHaveLength(2);

    // The name already lost a browser, so the next resolve is a restart.
    const next = await named.resolve();
    expect(next.sessionId).toBe("session-3");
    expect(next.restarted).toBe(true);
  });
});

describe("Browser Run typed binding methods", () => {
  function notImplemented(method: string) {
    return new TypeError(
      `The RPC receiver does not implement the method "${method}".`
    );
  }

  it("creates and closes through acquire() and closeSession()", async () => {
    const fake = createFakeBrowser();
    const acquired: unknown[] = [];
    const closed: string[] = [];
    const binding: BrowserBinding = {
      fetch: fake.browser.fetch,
      async acquire(options) {
        acquired.push(options);
        return { sessionId: "session-typed" };
      },
      async closeSession(sessionId) {
        closed.push(sessionId);
        return { status: "closed" };
      }
    };
    const named = createBrowser(binding, new MemorySessionStore(), {
      run: {
        recording: true,
        guardrails: { allowedDomains: ["example.com"] }
      }
    });

    expect((await named.resolve()).sessionId).toBe("session-typed");
    expect(await named.close()).toBe(true);

    expect(acquired).toEqual([
      {
        keepAlive: BROWSER_SESSION_KEEP_ALIVE_DEFAULT_MS,
        recording: true,
        guardrails: { allowedDomains: ["example.com"] }
      }
    ]);
    expect(closed).toEqual(["session-typed"]);
    // Nothing went through the HTTP create and delete routes.
    expect(creates(fake.requests)).toHaveLength(0);
    expect(deletes(fake.requests)).toHaveLength(0);
  });

  it("falls back to HTTP when the binding doesn't have the typed methods", async () => {
    // Fully local dev: the methods look like functions but throw when called.
    const fake = createFakeBrowser();
    const binding: BrowserBinding = {
      fetch: fake.browser.fetch,
      acquire: () => Promise.reject(notImplemented("acquire")),
      closeSession: () => Promise.reject(notImplemented("closeSession"))
    };
    const named = createBrowser(binding, new MemorySessionStore());

    expect((await named.resolve()).sessionId).toBe("session-1");
    expect(await named.close()).toBe(true);

    expect(creates(fake.requests)).toHaveLength(1);
    expect(deletes(fake.requests, "session-1")).toHaveLength(1);
  });

  it("counts a session closeSession() doesn't know as closed", async () => {
    // What Browser Run's binding throws for an unknown session id.
    const fake = createFakeBrowser();
    const binding: BrowserBinding = {
      fetch: fake.browser.fetch,
      acquire: async () => ({ sessionId: "session-typed" }),
      closeSession: () => Promise.reject(new Error("Not Found (status=404)"))
    };
    const named = createBrowser(binding, new MemorySessionStore());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await named.resolve();
    expect(await named.close()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(deletes(fake.requests)).toHaveLength(0);
    warn.mockRestore();
  });

  it("doesn't fall back to HTTP when acquire() fails for another reason", async () => {
    const fake = createFakeBrowser();
    const binding: BrowserBinding = {
      fetch: fake.browser.fetch,
      acquire: () => Promise.reject(new Error("Browser time limit exceeded"))
    };
    const named = createBrowser(binding, new MemorySessionStore());

    await expect(named.resolve()).rejects.toThrow("Browser time limit");
    expect(creates(fake.requests)).toHaveLength(0);
  });
});

describe("Browser.close", () => {
  it("retires the record and deletes the Browser Run session", async () => {
    const { browser, requests } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store);

    await named.resolve();
    const closed = await named.close();

    expect(closed).toBe(true);
    expect(deletes(requests, "session-1")).toHaveLength(1);
    expect(store.sessions.has(namedBrowserSessionKey("default"))).toBe(false);

    // The next resolve is the loud-mortality path.
    const resolved = await named.resolve();
    expect(resolved.restarted).toBe(true);
  });

  it("keeps restart evidence out of the named-session keyspace", async () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    const checkout = createBrowser(browser, store, { name: "checkout" });

    await checkout.resolve();
    await checkout.close();

    // Listing named sessions yields only names that own a browser…
    expect(await store.list(namedBrowserSessionKey(""))).toEqual(new Map());
    // …yet the closed name still remembers it once had one.
    expect((await checkout.resolve()).restarted).toBe(true);
    // A never-used name is still first use.
    const fresh = createBrowser(browser, store, { name: "fresh" });
    expect((await fresh.resolve()).restarted).toBe(false);
  });

  it("retires the record even when the platform delete fails — keep-alive reclaims it", async () => {
    const { browser, requests } = createFakeBrowser({ deleteStatuses: [500] });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store);

    await named.resolve();

    // The delete is best-effort: the retired record is the durable outcome,
    // and the pinned keep_alive reclaims the unreachable browser within 600s.
    expect(await named.close()).toBe(true);
    expect(store.sessions.has(namedBrowserSessionKey("default"))).toBe(false);
    expect(deletes(requests, "session-1")).toHaveLength(1);

    // Closing again is a no-op — the closure already happened.
    expect(await named.close()).toBe(false);
  });

  it("closes quietly when the platform session already expired", async () => {
    const { browser } = createFakeBrowser({ deleteStatuses: [410] });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await named.resolve();
    expect(await named.close()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("returns false when there is nothing to close", async () => {
    const { browser } = createFakeBrowser();
    const named = createBrowser(browser, new MemorySessionStore(), {
      name: "missing"
    });
    expect(await named.close()).toBe(false);
  });

  /** A "checkout" browser whose Nth launch waits for `launches[N]`. */
  function setupLaunches(count: number) {
    const launches = Array.from({ length: count }, () => deferred());
    let started = 0;
    const fake = createFakeBrowser({
      onCreate: () => launches[started++]?.promise
    });
    const store = new MemorySessionStore();
    const named = createBrowser(fake.browser, store, { name: "checkout" });
    return {
      ...fake,
      launches,
      store,
      named,
      launching: (n: number) => waitUntil(() => started === n)
    };
  }

  it("closes a browser that was still launching", async () => {
    const t = setupLaunches(1);
    const first = t.named.resolve();
    await t.launching(1);

    const closing = t.named.close();
    let closed = false;
    void closing.then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // It waits for the launch, without the lock the launch needs.
    expect(closed).toBe(false);
    expect(t.store.heldKeys.size).toBe(0);
    expect(await t.named.liveView()).toBeUndefined();

    t.launches[0].resolve();
    await expect(first).rejects.toThrow(CLOSED_DURING_CALL);
    expect(await closing).toBe(true);
    expect(deletes(t.requests, "session-1")).toHaveLength(1);

    const next = await t.named.resolve();
    expect(next.sessionId).toBe("session-2");
    expect(next.restarted).toBe(true);
  });

  it("closes a launching browser once when called twice", async () => {
    const t = setupLaunches(1);
    const first = t.named.resolve();
    await t.launching(1);

    const closing = Promise.all([t.named.close(), t.named.close()]);
    t.launches[0].resolve();

    await expect(first).rejects.toThrow(CLOSED_DURING_CALL);
    expect(await closing).toEqual([true, true]);
    expect(deletes(t.requests)).toHaveLength(1);
    expect(await t.named.close()).toBe(false);
  });

  it("closes every launch in progress", async () => {
    const t = setupLaunches(2);
    const both = [t.named.resolve(), t.named.resolve()];
    await t.launching(2);

    const closing = t.named.close();
    t.launches[0].resolve();
    t.launches[1].resolve();

    for (const launch of both) {
      await expect(launch).rejects.toThrow(CLOSED_DURING_CALL);
    }
    expect(await closing).toBe(true);
    expect(deletes(t.requests)).toHaveLength(2);
    expect((await t.named.resolve()).sessionId).toBe("session-3");
  });

  it("returns false when the launch it waits for fails", async () => {
    const t = setupLaunches(1);
    const first = t.named.resolve();
    await t.launching(1);

    const closing = t.named.close();
    t.launches[0].reject(new Error("no browsers left"));

    await expect(first).rejects.toThrow("no browsers left");
    expect(await closing).toBe(false);
    // No browser ever started, so nothing was lost.
    expect((await t.named.resolve()).restarted).toBe(false);
  });

  it.each([
    ["before", [1, 0]],
    ["after", [0, 1]]
  ])(
    "leaves alone a browser launched after it was called, started %s the closed one",
    async (_order, finish) => {
      const t = setupLaunches(2);
      const first = t.named.resolve();
      const firstEnded = expect(first).rejects.toThrow(CLOSED_DURING_CALL);
      await t.launching(1);
      const closing = t.named.close();
      const second = t.named.resolve();
      await t.launching(2);

      for (const n of finish) {
        t.launches[n].resolve();
        await (n === 0 ? firstEnded : second);
      }

      expect(await closing).toBe(true);
      const kept = await second;
      expect(deletes(t.requests, kept.sessionId)).toHaveLength(0);
      expect(deletes(t.requests)).toHaveLength(1);
      expect((await t.named.resolve()).sessionId).toBe(kept.sessionId);
    }
  );

  it("ends a resolve that was checking the browser is alive", async () => {
    const probe = deferred();
    let probing = false;
    const { browser, requests } = createFakeBrowser({
      onList: () => {
        probing = true;
        return probe.promise;
      },
      listStatuses: [410]
    });
    const named = createBrowser(browser, new MemorySessionStore(), {
      name: "checkout"
    });
    await named.resolve();

    const reattaching = named.resolve();
    await waitUntil(() => probing);
    expect(await named.close()).toBe(true);
    probe.resolve();

    await expect(reattaching).rejects.toThrow(CLOSED_DURING_CALL);
    expect(creates(requests)).toHaveLength(1);
  });

  it.each([
    ["finds the browser gone", [410], 0],
    ["still opens", [], 1]
  ])(
    "ends a connect whose WebSocket %s, without a new browser",
    async (_upgrade, upgradeStatuses, sockets) => {
      const upgrade = deferred();
      let upgrading = false;
      const fake = createFakeBrowser({
        onUpgrade: () => {
          upgrading = true;
          return upgrade.promise;
        },
        upgradeStatuses
      });
      const store = new MemorySessionStore();
      const named = createBrowser(fake.browser, store, { name: "checkout" });

      const connecting = named.connect();
      await waitUntil(() => upgrading);
      expect(await named.close()).toBe(true);
      upgrade.resolve();

      await expect(connecting).rejects.toThrow(CLOSED_DURING_CALL);
      expect(creates(fake.requests)).toHaveLength(1);
      expect(fake.sockets.map((socket) => socket.closeCount)).toEqual(
        Array(sockets).fill(1)
      );
      expect(store.sessions.has(namedBrowserSessionKey("checkout"))).toBe(
        false
      );
      expect((await named.resolve()).restarted).toBe(true);
    }
  );

  it.each([
    ["saving the browser it launched", 0],
    ["refreshing the record of a live browser", 1]
  ])("ends a resolve that was %s", async (_step, earlierResolves) => {
    const write = deferred();
    let writing = false;
    let holdWrites = false;
    class SlowStore extends MemorySessionStore {
      override async set(key: string, session: StoredBrowserSession) {
        if (holdWrites && key === namedBrowserSessionKey("checkout")) {
          writing = true;
          await write.promise;
        }
        await super.set(key, session);
      }
    }
    const { browser, requests } = createFakeBrowser();
    const named = createBrowser(browser, new SlowStore(), {
      name: "checkout"
    });
    for (let i = 0; i < earlierResolves; i++) await named.resolve();

    holdWrites = true;
    const resolving = named.resolve();
    await waitUntil(() => writing);
    const closing = named.close();
    write.resolve();

    await expect(resolving).rejects.toThrow(CLOSED_DURING_CALL);
    expect(await closing).toBe(true);
    expect(deletes(requests, "session-1")).toHaveLength(1);
  });

  it("ends a resolve that lost to another launch and was closing its own browser", async () => {
    const redundantClose = deferred();
    let deleting = 0;
    const { browser, requests } = createFakeBrowser({
      // Hold only the first DELETE, the redundant browser's.
      onDelete: () => (++deleting === 1 ? redundantClose.promise : undefined)
    });
    const named = createBrowser(browser, new MemorySessionStore(), {
      name: "checkout"
    });

    const first = named.resolve();
    const second = named.resolve();
    const winner = await first;
    await waitUntil(() => deleting === 1);
    expect(await named.close()).toBe(true);
    redundantClose.resolve();

    await expect(second).rejects.toThrow(CLOSED_DURING_CALL);
    expect(deletes(requests, winner.sessionId)).toHaveLength(1);
    expect(deletes(requests)).toHaveLength(2);
  });

  it("ends a connect that was recording its scope, and drops both sockets", async () => {
    const { browser, sockets } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, { name: "checkout" });
    const scopesLock = await store.acquireLock("browser:scope:8:checkout:");

    const connecting = named.connect({ hostConnection: true });
    await waitUntil(() => sockets.length === 2);
    // Let connect() pass the check after its socket opened.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await named.close()).toBe(true);
    await scopesLock.release();

    await expect(connecting).rejects.toThrow(CLOSED_DURING_CALL);
    expect(sockets.map((socket) => socket.closeCount)).toEqual([1, 1]);
  });

  it("ends a connect that was already replacing a browser that died", async () => {
    const retry = deferred();
    let upgrades = 0;
    const { browser, requests } = createFakeBrowser({
      // The first browser is gone by its upgrade; hold the replacement's.
      onUpgrade: () => (++upgrades === 2 ? retry.promise : undefined),
      upgradeStatuses: [410, 410]
    });
    const named = createBrowser(browser, new MemorySessionStore(), {
      name: "checkout"
    });

    const connecting = named.connect();
    await waitUntil(() => upgrades === 2);
    expect(await named.close()).toBe(true);
    retry.resolve();

    await expect(connecting).rejects.toThrow(CLOSED_DURING_CALL);
    expect(creates(requests)).toHaveLength(2);
  });
});

describe("Browser.connect", () => {
  it("attaches a CDP socket to the resolved session by name", async () => {
    const { browser, requests, sockets } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store);

    const { cdp, sessionId, restarted } = await named.connect();

    expect(sessionId).toBe("session-1");
    expect(restarted).toBe(false);
    expect(requests.some((r) => r.upgrade)).toBe(true);
    expect(sockets).toHaveLength(1);

    // Closing the socket must NOT delete the named session — it outlives
    // connections by design.
    cdp.close();
    expect(deletes(requests, "session-1")).toHaveLength(0);
  });

  it("reads the CDP spec from the connected browser, not a new one", async () => {
    const { browser, requests } = createFakeBrowser();
    const named = createBrowser(browser, new MemorySessionStore());

    const connected = await named.connect();
    const spec = await connected.spec();

    expect(spec.domains[0].commands[0].method).toBe("Page.navigate");
    expect(
      requests.filter((r) => r.url.endsWith("/json/protocol")).map((r) => r.url)
    ).toEqual([
      "https://localhost/v1/devtools/browser/session-1/json/protocol"
    ]);
    expect(creates(requests)).toHaveLength(1); // only the named browser
  });

  it("replaces a browser that expires between the probe and the upgrade", async () => {
    // The second connection's upgrade finds the browser gone (410).
    const { browser, requests } = createFakeBrowser({
      upgradeStatuses: [0, 410]
    });
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, { name: "checkout" });
    (await named.connect()).cdp.close();

    const connected = await named.connect();

    expect(connected.restarted).toBe(true);
    expect(connected.sessionId).toBe("session-2");
    expect(
      store.sessions.get(namedBrowserSessionKey("checkout"))?.sessionId
    ).toBe("session-2");
    expect(creates(requests)).toHaveLength(2);
  });

  it("does not retry upgrade failures other than 404/410", async () => {
    const { browser } = createFakeBrowser({ upgradeStatuses: [502] });
    const named = createBrowser(browser, new MemorySessionStore());

    await expect(named.connect()).rejects.toThrow(/\(502\)/);
  });

  it("doesn't report a restart to a scope's first connection", async () => {
    const { browser } = createFakeBrowser({ upgradeStatuses: [410] });
    const named = createBrowser(browser, new MemorySessionStore());

    const connected = await named.connect();
    expect(connected.sessionId).toBe("session-2");
    expect(connected.restarted).toBe(false);
  });

  it("records the active tab per scope", async () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, { name: "work" });

    const first = await named.connect();
    expect(first.activeTargetId).toBeUndefined();
    expect(await first.setActiveTarget("target-7")).toBe(true);

    const second = await named.connect();
    expect(second.activeTargetId).toBe("target-7");
    expect(second.scope).toBe(DEFAULT_BROWSER_SCOPE);

    const other = await named.connect({ scope: "other" });
    expect(other.activeTargetId).toBeUndefined();
    expect(await other.targetsInOtherScopes()).toEqual(new Set(["target-7"]));
    expect(await other.setActiveTarget("target-8")).toBe(true);

    expect(await second.setActiveTarget(undefined)).toBe(true);
    expect(
      store.sessions.get(`browser:scope:4:work:${DEFAULT_BROWSER_SCOPE}`)
        ?.activeTargetId
    ).toBeUndefined();
    expect(
      store.sessions.get(`browser:scope:4:work:other`)?.activeTargetId
    ).toBe("target-8");
  });

  it("rejects an empty scope", async () => {
    const { browser } = createFakeBrowser();
    const named = createBrowser(browser, new MemorySessionStore());
    await expect(named.connect({ scope: " " })).rejects.toThrow(/non-empty/);
  });

  it("never resurrects a closed browser when recording the active tab", async () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, { name: "work" });

    const connected = await named.connect();
    await named.close();

    expect(await connected.setActiveTarget("target-1")).toBe(false);
    expect(store.sessions.has(namedBrowserSessionKey("work"))).toBe(false);

    // A replacement browser starts with no active tab.
    const replaced = await named.connect();
    expect(replaced.restarted).toBe(true);
    expect(replaced.activeTargetId).toBeUndefined();
  });

  it("CDP activity refreshes the record's updatedAt", async () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, {
      name: "work",
      touchIntervalMs: 0
    });
    const { cdp } = await named.connect();

    // Pretend the last resolve happened ages ago — from here on, only CDP
    // traffic proves the browser is in use.
    const key = namedBrowserSessionKey("work");
    const stale = {
      ...store.sessions.get(key)!,
      updatedAt: Date.now() - BROWSER_SESSION_KEEP_ALIVE_DEFAULT_MS * 2
    };
    store.sessions.set(key, stale);

    cdp
      .send("Page.navigate", { url: "https://example.com" }, { timeoutMs: 50 })
      .catch(() => {});
    await waitUntil(
      () => store.sessions.get(key)!.updatedAt !== stale.updatedAt
    );
  });

  it("throttles activity touches to the configured interval", async () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    // Default 60s interval: a send right after connect must not write.
    const named = createBrowser(browser, store, { name: "work" });
    const { cdp } = await named.connect();

    const key = namedBrowserSessionKey("work");
    const before = store.sessions.get(key)!;

    cdp
      .send("Page.navigate", { url: "about:blank" }, { timeoutMs: 50 })
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.sessions.get(key)).toEqual(before);
  });

  it("derives the touch interval from a short keep-alive window", async () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    // Short keep-alive, default 60s touch interval: the touch cadence must
    // tighten itself, or a busy browser's record could look older than the
    // window the platform reclaims idle browsers after.
    const named = createBrowser(browser, store, {
      name: "work",
      run: { keepAliveMs: 200 }
    });
    const { cdp } = await named.connect();

    const key = namedBrowserSessionKey("work");
    const stale = {
      ...store.sessions.get(key)!,
      updatedAt: Date.now() - 150
    };
    store.sessions.set(key, stale);

    // Past the derived interval (keepAliveMs / 2 = 100ms) but well inside
    // the 60s default: this send must refresh the record.
    await new Promise((resolve) => setTimeout(resolve, 120));
    cdp
      .send("Page.navigate", { url: "about:blank" }, { timeoutMs: 50 })
      .catch(() => {});
    await waitUntil(
      () => store.sessions.get(key)!.updatedAt !== stale.updatedAt
    );
  });

  it("a late activity touch cannot resurrect a closed session", async () => {
    const { browser } = createFakeBrowser();
    const store = new MemorySessionStore();
    const named = createBrowser(browser, store, {
      name: "work",
      touchIntervalMs: 0
    });
    const { cdp } = await named.connect();

    await named.close();
    const key = namedBrowserSessionKey("work");
    expect(store.sessions.has(key)).toBe(false);

    cdp
      .send("Page.navigate", { url: "about:blank" }, { timeoutMs: 50 })
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.sessions.has(key)).toBe(false);
  });
});

describe("openOneShotBrowserSession", () => {
  it("creates, connects, and deletes on close — no store involved", async () => {
    const { browser, requests, sockets } = createFakeBrowser();

    const cdp = await openOneShotBrowserSession(browser, {
      guardrails: { allowedDomains: ["example.com"] }
    });

    const [create] = creates(requests);
    expect(create.body).toEqual({
      guardrails: { allowedDomains: ["example.com"] }
    });
    expect(requests.some((r) => r.upgrade)).toBe(true);
    expect(deletes(requests)).toHaveLength(0);

    cdp.close();
    // One-shot means create-and-close: the platform session dies with it.
    await Promise.resolve(); // let the fire-and-forget delete run
    expect(deletes(requests, "session-1")).toHaveLength(1);
    expect(sockets[0].closeCount).toBeGreaterThan(0);
  });

  it("deletes the session when the peer closes the socket", async () => {
    const { browser, requests, sockets } = createFakeBrowser();

    await openOneShotBrowserSession(browser);
    expect(deletes(requests)).toHaveLength(0);

    // The platform hung up — no caller-side close() ever runs. Cleanup
    // must still fire on the terminal socket event.
    sockets[0].emit("close");
    await waitUntil(() => deletes(requests, "session-1").length === 1);
  });

  it("runs delete-on-close exactly once across close() and socket teardown", async () => {
    const { browser, requests, sockets } = createFakeBrowser();

    const cdp = await openOneShotBrowserSession(browser);
    cdp.close(); // FakeSocket.close() also fires the socket's close event
    sockets[0].emit("close"); // and a straggler event must not re-fire it

    await waitUntil(() => deletes(requests, "session-1").length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(deletes(requests, "session-1")).toHaveLength(1);
  });

  it("deletes the created session when attachment fails — no leak", async () => {
    const { browser, requests } = createFakeBrowser({ failUpgrades: true });

    await expect(openOneShotBrowserSession(browser)).rejects.toThrow(
      /WebSocket/
    );

    // The allocated session never got its delete-on-close owner — it must
    // be reclaimed on the failure path, not left to expire.
    expect(creates(requests)).toHaveLength(1);
    expect(deletes(requests, "session-1")).toHaveLength(1);
  });

  it("rejects Chromium-only options smuggled onto kitesurf", async () => {
    const { browser, requests } = createFakeBrowser();

    // The options union forbids these at the type level — the casts simulate
    // plain-JS callers smuggling Chromium-only options past the compiler.
    for (const smuggled of [
      { guardrails: { allowedDomains: ["example.com"] } },
      { keepAliveMs: 30_000 },
      { recording: true }
    ]) {
      await expect(
        openOneShotBrowserSession(browser, {
          browser: "kitesurf",
          ...smuggled
        } as OneShotBrowserSessionOptions)
      ).rejects.toThrow(
        "Kitesurf does not support guardrails, keepAliveMs, or recording"
      );
    }

    // Rejected before any platform work — nothing was created.
    expect(creates(requests)).toHaveLength(0);
  });
});
