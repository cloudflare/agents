import type { PartySocket } from "partysocket";
import { usePartySocket } from "partysocket/react";
import { useCallback, useRef, use, useMemo, useState, useEffect } from "react";
import type { MCPServersState, RPCRequest, RPCResponse } from "./";
import type {
  AgentConnectionError,
  AgentPromiseReturnType,
  AgentStub,
  CallOptions,
  OptionalAgentMethods,
  RequiredAgentMethods,
  StreamOptions,
  UntypedAgentStub
} from "./client";
import type { ClientParameters } from "./serializable";
import {
  createStubProxy,
  DEFAULT_CALL_TIMEOUT_MS,
  AgentConnectionError as AgentConnectionErrorCtor,
  createCloseClassifier,
  nativeCall,
  NativeCallQueue,
  splitCallOptions
} from "./client";
import {
  firstRetryDelay,
  isLocalClose,
  reconnectDefaults,
  reconnectTimingFor
} from "./reconnect-timing";
import {
  boundCapnWebSocket,
  type CapnWebSocket
} from "./websockets/capnweb-socket";
import {
  CAPNWEB_TRANSPORT_QUERY,
  CAPNWEB_TRANSPORT_VALUE,
  type AgentTransport
} from "./websockets/transport-protocol";
import { buildSubAgentPathUnchecked } from "./sub-routing";
import { SOCKET_ADDRESS_PENDING } from "./socket-address";
import {
  camelCaseToKebabCase,
  normalizeBasePath,
  normalizePrefix
} from "./utils";
import { MessageType } from "./types";

export type { AgentTransport } from "./websockets/transport-protocol";
import {
  agentToolEventDedupeKey,
  applyAgentToolEvent,
  createAgentToolEventState,
  type AgentToolEventMessage,
  type AgentToolEventState,
  type AgentToolRunPart,
  type AgentToolRunState
} from "./chat/agent-tools";

type QueryObject = Record<string, string | null>;
type TerminalReconnectOptions = {
  shouldReconnectOnClose?: (event: CloseEvent) => boolean;
};

interface CacheEntry {
  promise: Promise<QueryObject>;
  expiresAt: number;
}

const queryCache = new Map<string, CacheEntry>();

type SocketDestination = {
  host?: string;
  basePath?: string;
  party?: string;
  prefix?: string;
  room?: string;
  path?: string;
  protocol?: string;
  protocols?: unknown;
};

function socketDestinationKey(options: SocketDestination): string {
  return JSON.stringify([
    options.host ?? null,
    options.basePath ?? null,
    options.party ?? null,
    options.prefix ?? null,
    options.room ?? null,
    options.path ?? null,
    options.protocol ?? null,
    options.protocols ?? null
  ]);
}

type ReadyEntry = {
  promise: Promise<void>;
  resolve: () => void;
  resolved: boolean;
};

function createReadyEntry(): ReadyEntry {
  let resolvePromise!: () => void;
  const entry: ReadyEntry = {
    promise: new Promise<void>((r) => {
      resolvePromise = r;
    }),
    resolved: false,
    resolve: () => {
      entry.resolved = true;
      resolvePromise();
    }
  };
  return entry;
}

/**
 * Sockets that opened since their last close. PartySocket reports a failed
 * upgrade with the same synthetic close as `reconnect()`; a failed upgrade
 * never opened, so only a socket that did can have closed on purpose. A
 * `reconnect()` during a handshake is therefore treated as a failure and
 * waits the reconnect delay; the hook's own internal reconnects make the
 * call itself no signal.
 */
const openedSockets = new WeakSet<PartySocket>();

/** The host `usePartySocket` connects to when none is given. */
function defaultSocketHost(): string {
  return typeof window !== "undefined"
    ? window.location.host
    : "dummy-domain.com";
}

function createCacheKey(
  agentNamespace: string,
  name: string | undefined,
  subChainOrDeps: ReadonlyArray<{ agent: string; name: string }> | unknown[],
  deps?: unknown[]
): string {
  // Backwards-compatible overload: if called with 3 args, the third
  // argument is `deps` and `subChain` defaults to empty. With 4 args,
  // the third is the sub-chain. This keeps existing callers (and
  // the `_testUtils` surface) working while letting new callers
  // include the nested chain in the cache key.
  //
  // Empty sub-chain must produce the same key as the old 3-arg
  // form, so nested-addressing code can opt-in without invalidating
  // existing caches.
  if (deps === undefined) {
    return JSON.stringify([
      agentNamespace,
      name || "default",
      ...(subChainOrDeps as unknown[])
    ]);
  }
  const subChain = subChainOrDeps as ReadonlyArray<{
    agent: string;
    name: string;
  }>;
  if (subChain.length === 0) {
    return JSON.stringify([agentNamespace, name || "default", ...deps]);
  }
  return JSON.stringify([
    agentNamespace,
    name || "default",
    subChain.map((s) => [s.agent, s.name]),
    ...deps
  ]);
}

/** Build a URL path tail `/sub/{agent-kebab}/{name}/...` from a sub chain. */
function buildSubPath(
  subChain: ReadonlyArray<{ agent: string; name: string }>,
  extraPath?: string
): string {
  return buildSubAgentPathUnchecked(
    subChain.map((step) => ({ className: step.agent, name: step.name })),
    extraPath
  );
}

function getCacheEntry(key: string): CacheEntry | undefined {
  const entry = queryCache.get(key);
  if (!entry) return undefined;

  if (Date.now() >= entry.expiresAt) {
    queryCache.delete(key);
    return undefined;
  }

  return entry;
}

function setCacheEntry(
  key: string,
  promise: Promise<QueryObject>,
  cacheTtl: number
): CacheEntry {
  const entry: CacheEntry = {
    promise,
    expiresAt: Date.now() + cacheTtl
  };
  queryCache.set(key, entry);
  return entry;
}

function deleteCacheEntry(key: string): void {
  queryCache.delete(key);
}

// Export for testing purposes
export const _testUtils = {
  queryCache,
  setCacheEntry,
  getCacheEntry,
  deleteCacheEntry,
  clearCache: () => queryCache.clear(),
  createStubProxy,
  createCacheKey
};

/**
 * Options for the useAgent hook
 * @template State Type of the Agent's state
 */
export type UseAgentOptions<State = unknown> = Omit<
  Parameters<typeof usePartySocket>[0],
  "party" | "room" | "query"
> &
  TerminalReconnectOptions & {
    /** Name of the agent to connect to (ignored if basePath is set) */
    agent: string;
    /** Name of the specific Agent instance (ignored if basePath is set) */
    name?: string;
    /**
     * Full URL path - bypasses agent/name URL construction.
     * When set, the client connects to this path directly.
     * Server must handle routing manually (e.g., with getAgentByName + fetch).
     * @example
     * // Client connects to /user, server routes based on session
     * useAgent({ agent: "UserAgent", basePath: "user" })
     */
    basePath?: string;
    /**
     * Wire the connection travels on. `"cf-websocket"` (default) is a
     * hibernating WebSocket where `call()` sends JSON `rpc` frames.
     * `"capnweb"` carries protocol frames over a Cap'n Web session whose
     * root also serves the host's `callables` natively, so `call()` and
     * `stub` invoke them directly and an `RpcTarget` result is a live stub.
     * The Durable Object stays in memory while a capnweb connection is open.
     * Identity, state, and reconnection behave the same on both.
     * @experimental The `"capnweb"` transport is experimental.
     */
    transport?: AgentTransport;
    /** Query parameters - can be static object or async function */
    query?: QueryObject | (() => Promise<QueryObject>);
    /** Dependencies for async query caching */
    queryDeps?: unknown[];
    /** Cache TTL in milliseconds for auth tokens/time-sensitive data */
    cacheTtl?: number;
    /** Called when the Agent's state is updated */
    onStateUpdate?: (state: State, source: "server" | "client") => void;
    /** Called when a state update fails (e.g., connection is readonly) */
    onStateUpdateError?: (error: string) => void;
    /** Called when MCP server state is updated */
    onMcpUpdate?: (mcpServers: MCPServersState) => void;
    /**
     * Called when the server sends the agent's identity on connect.
     * Useful when using basePath, as the actual instance name is determined server-side.
     * @param name The actual agent instance name
     * @param agent The agent class name (kebab-case)
     */
    onIdentity?: (name: string, agent: string) => void;
    /**
     * Called when identity changes on reconnect (different instance than before).
     * If not provided and identity changes, a warning will be logged.
     * @param oldName Previous instance name
     * @param newName New instance name
     * @param oldAgent Previous agent class name
     * @param newAgent New agent class name
     */
    onIdentityChange?: (
      oldName: string,
      newName: string,
      oldAgent: string,
      newAgent: string
    ) => void;
    /**
     * Additional path to append to the URL.
     * Works with both standard routing and basePath.
     * @example
     * // With basePath: /user/settings
     * { basePath: "user", path: "settings" }
     * // Standard: /agents/my-agent/room/settings
     * { agent: "MyAgent", name: "room", path: "settings" }
     */
    path?: string;
    /**
     * Connect to a sub-agent (facet) via its parent. Flat array,
     * root-first. Each step addresses one parent↔child hop.
     *
     * The hook's returned `.agent` / `.name` report the **leaf**
     * identity (the deepest entry in `sub`), so downstream hooks
     * like `useAgentChat` see the child they actually talk to.
     * `.path` exposes the full chain for observability, deep links,
     * and reconnect keying.
     *
     * @example
     * ```ts
     * // Two-level nesting: Inbox (Alice) → Chat (abc)
     * useAgent({
     *   agent: "inbox", name: userId,
     *   sub: [{ agent: "chat", name: chatId }]
     * });
     *
     * // Three-level: tenant → inbox → chat
     * useAgent({
     *   agent: "tenant", name: tenantId,
     *   sub: [
     *     { agent: "inbox", name: userId },
     *     { agent: "chat",  name: chatId }
     *   ]
     * });
     * ```
     *
     * @experimental The API surface may change before stabilizing.
     */
    sub?: ReadonlyArray<{ agent: string; name: string }>;
    /**
     * Default timeout (in milliseconds) applied to non-streaming `call()`s
     * that don't pass an explicit `timeout`. Acts as a backstop so calls
     * whose response is lost (e.g. the connection is replaced mid-flight)
     * reject instead of hanging forever.
     *
     * Defaults to 30 000 ms. Set to `0` to disable the default timeout.
     * Streaming calls never get a default timeout (long-lived streams are
     * legitimate); pass an explicit `timeout` to bound them.
     */
    defaultCallTimeout?: number;
    /** Called when the connection closes with a terminal code and will not reconnect. */
    onConnectionError?: (error: AgentConnectionError) => void;
  };

type OptionalArgsAgentMethodCall<AgentT> = <
  K extends keyof OptionalAgentMethods<AgentT>
>(
  method: K,
  args?: ClientParameters<OptionalAgentMethods<AgentT>[K]>,
  options?: CallOptions | StreamOptions
) => AgentPromiseReturnType<AgentT, K>;

type RequiredArgsAgentMethodCall<AgentT> = <
  K extends keyof RequiredAgentMethods<AgentT>
>(
  method: K,
  args: ClientParameters<RequiredAgentMethods<AgentT>[K]>,
  options?: CallOptions | StreamOptions
) => AgentPromiseReturnType<AgentT, K>;

type AgentMethodCall<AgentT> = OptionalArgsAgentMethodCall<AgentT> &
  RequiredArgsAgentMethodCall<AgentT>;

type UntypedAgentMethodCall = <T = unknown>(
  method: string,
  args?: unknown[],
  options?: CallOptions | StreamOptions
) => Promise<T>;

/**
 * React hook for connecting to an Agent
 */
export function useAgent<State = unknown>(
  options: UseAgentOptions<State>
): Omit<PartySocket, "path"> & {
  agent: string;
  name: string;
  /** Full root-first address chain, including leaf. Single entry when `sub` isn't set. */
  path: ReadonlyArray<{ agent: string; name: string }>;
  identified: boolean;
  ready: Promise<void>;
  state: State | undefined;
  connectionError: AgentConnectionError | null;
  setState: (state: State) => void;
  call: UntypedAgentMethodCall;
  stub: UntypedAgentStub;
  getHttpUrl: () => string;
};
export function useAgent<
  AgentT extends {
    get state(): State;
  },
  State
>(
  options: UseAgentOptions<State>
): Omit<PartySocket, "path"> & {
  agent: string;
  name: string;
  path: ReadonlyArray<{ agent: string; name: string }>;
  identified: boolean;
  ready: Promise<void>;
  state: State | undefined;
  connectionError: AgentConnectionError | null;
  setState: (state: State) => void;
  call: AgentMethodCall<AgentT>;
  stub: AgentStub<AgentT>;
  getHttpUrl: () => string;
};
export function useAgent<State>(options: UseAgentOptions<unknown>): Omit<
  PartySocket,
  "path"
> & {
  agent: string;
  name: string;
  path: ReadonlyArray<{ agent: string; name: string }>;
  identified: boolean;
  ready: Promise<void>;
  state: State | undefined;
  connectionError: AgentConnectionError | null;
  setState: (state: State) => void;
  call: UntypedAgentMethodCall | AgentMethodCall<unknown>;
  stub: UntypedAgentStub;
  getHttpUrl: () => string;
} {
  const agentNamespace = camelCaseToKebabCase(options.agent);
  // NOTE: `path` is destructured out (as `userPath`) so it does NOT
  // end up in `restOptions`. Spreading `restOptions` after the
  // computed `path: combinedPath` would otherwise let the user's raw
  // `path` overwrite the combined sub-agent URL, dropping every
  // `/sub/{child}/{name}` segment on the way to the socket.
  const {
    query,
    queryDeps,
    cacheTtl,
    sub: subOption,
    path: userPath,
    defaultCallTimeout,
    onConnectionError,
    shouldReconnectOnClose,
    transport = "cf-websocket",
    ...restOptions
  } = options;
  // PartySocket keeps reconnection, buffering, and backoff; the transport
  // only swaps the socket class it instantiates. The bound subclass hands
  // the hook each live Cap'n Web socket so `call()` can invoke natively.
  const capnWebRef = useRef<CapnWebSocket | null>(null);
  const transportRef = useRef(transport);
  transportRef.current = transport;
  // Native calls issued before the Cap'n Web socket is open wait here
  // instead of degrading to JSON frames; flushed on open, rejected on a
  // permanent close.
  const nativeQueueRef = useRef(new NativeCallQueue());
  const socketClass = useMemo(
    () =>
      transport === "capnweb"
        ? {
            WebSocket: boundCapnWebSocket((socket) => {
              capnWebRef.current = socket;
            })
          }
        : {},
    [transport]
  );

  const subChain = useMemo(
    () => (subOption ?? []).map((s) => ({ agent: s.agent, name: s.name })),
    // Stable serialization — deep changes re-memoize.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(subOption ?? [])]
  );

  // The "leaf" is the deepest entry in the chain; it's what
  // downstream code (useAgentChat etc.) should see as the
  // authoritative identity.
  const leafAgent =
    subChain.length > 0 ? subChain[subChain.length - 1].agent : options.agent;
  const leafName =
    subChain.length > 0
      ? subChain[subChain.length - 1].name
      : options.name || "default";

  // Full root-first chain, including the leaf. Exposed as `.path`
  // and used for cache keying so nested sessions with the same leaf
  // name don't collide.
  const fullPath = useMemo(
    () => [
      { agent: options.agent, name: options.name || "default" },
      ...subChain
    ],
    [options.agent, options.name, subChain]
  );

  // Keep track of pending RPC calls.
  //
  // Each entry is tagged with the socket the request was transmitted on
  // (`sentOn`). Requests are only handed to a socket once it's OPEN —
  // until then they stay queued here (`sentOn: null`). This matters
  // because `usePartySocket` *replaces* the socket object whenever
  // connection options change (async query refresh, path change, etc.):
  // anything buffered inside a replaced socket is lost forever, and a
  // call transmitted on a replaced socket can never receive its
  // response. Tagging lets us:
  // - flush still-queued requests on whichever socket connects next
  //   (safe: they were never transmitted, so no double-execution risk)
  // - reject calls transmitted on a socket that closed or was replaced
  //   (their response can never arrive)
  // - avoid rejecting calls in flight on the *new* socket when a stale
  //   close event from an old socket trickles in
  const pendingCallsRef = useRef(
    new Map<
      string,
      {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
        stream?: StreamOptions;
        timeoutId?: ReturnType<typeof setTimeout>;
        /** Serialized RPC request, kept so it can be (re)transmitted */
        request: string;
        /** Socket the request was transmitted on; null while queued */
        sentOn: PartySocket | null;
      }
    >()
  );

  // Always points at the socket from the latest render. `call`,
  // `setState`, and the queue-flushing logic go through this ref so
  // that stale `agent` references held by old effect closures still
  // route their traffic to the live socket instead of a dead one.
  const socketRef = useRef<PartySocket | null>(null);

  const defaultCallTimeoutRef = useRef(
    defaultCallTimeout ?? DEFAULT_CALL_TIMEOUT_MS
  );
  defaultCallTimeoutRef.current = defaultCallTimeout ?? DEFAULT_CALL_TIMEOUT_MS;

  /** Reject (and remove) every pending call transmitted on `socket`. */
  const rejectCallsSentOn = (socket: PartySocket, reason: string) => {
    const error = new Error(reason);
    for (const [id, pending] of pendingCallsRef.current) {
      if (pending.sentOn === socket) {
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        pendingCallsRef.current.delete(id);
        pending.reject(error);
        pending.stream?.onError?.(reason);
      }
    }
  };

  /** Transmit queued (never-sent) calls if the live socket is open. */
  const flushQueuedCalls = () => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== socket.OPEN) return;
    for (const pending of pendingCallsRef.current.values()) {
      if (pending.sentOn === null) {
        socket.send(pending.request);
        pending.sentOn = socket;
      }
    }
    const native =
      transportRef.current === "capnweb" ? capnWebRef.current : null;
    if (native) nativeQueueRef.current.flush(native);
  };

  /** Reject (and remove) every still-queued (never transmitted) call. */
  const rejectQueuedCalls = (reason: string) => {
    nativeQueueRef.current.rejectAll(reason);
    const error = new Error(reason);
    for (const [id, pending] of pendingCallsRef.current) {
      if (pending.sentOn === null) {
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        pendingCallsRef.current.delete(id);
        pending.reject(error);
        pending.stream?.onError?.(reason);
      }
    }
  };

  const cacheKey = useMemo(
    () =>
      createCacheKey(agentNamespace, options.name, subChain, queryDeps || []),
    [agentNamespace, options.name, subChain, queryDeps]
  );

  // Track current cache key in a ref for use in onClose handler.
  // This ensures we invalidate the correct cache entry when the connection closes,
  // even if the component re-renders with different props before onClose fires.
  // We update synchronously during render (not in useEffect) to avoid race
  // conditions where onClose could fire before the effect runs.
  const cacheKeyRef = useRef(cacheKey);
  cacheKeyRef.current = cacheKey;

  const ttl = cacheTtl ?? 5 * 60 * 1000;

  // Track cache invalidation to force re-render when TTL expires
  const [cacheInvalidatedAt, setCacheInvalidatedAt] = useState<number>(0);

  // Disable socket while waiting for async query to refresh after disconnect
  const isAsyncQuery = query && typeof query === "function";
  const [awaitingQueryRefresh, setAwaitingQueryRefresh] = useState(false);

  // Get or create the query promise
  const queryPromise = useMemo(() => {
    // Re-run when cache is invalidated after TTL expiry
    void cacheInvalidatedAt;

    if (!query || typeof query !== "function") {
      return null;
    }

    // Always check cache first to deduplicate concurrent requests
    const cached = getCacheEntry(cacheKey);
    if (cached) {
      return cached.promise;
    }

    // Create new promise
    const promise = query().catch((error) => {
      console.error(
        `[useAgent] Query failed for agent "${options.agent}":`,
        error
      );
      deleteCacheEntry(cacheKey);
      throw error;
    });

    // Always cache to deduplicate concurrent requests
    setCacheEntry(cacheKey, promise, ttl);

    return promise;
  }, [cacheKey, query, options.agent, ttl, cacheInvalidatedAt]);

  // Schedule cache invalidation when TTL expires
  useEffect(() => {
    if (!queryPromise || ttl <= 0) return;

    const entry = getCacheEntry(cacheKey);
    if (!entry) return;

    const timeUntilExpiry = entry.expiresAt - Date.now();

    // Always set a timer (with min 0ms) to ensure cleanup function is returned
    const timer = setTimeout(
      () => {
        deleteCacheEntry(cacheKey);
        setCacheInvalidatedAt(Date.now());
      },
      Math.max(0, timeUntilExpiry)
    );

    return () => clearTimeout(timer);
  }, [cacheKey, queryPromise, ttl]);

  let resolvedQuery: QueryObject | undefined;

  if (query) {
    if (typeof query === "function") {
      // Use React's use() to resolve the promise
      const queryResult = use(queryPromise!);

      // Check for non-primitive values and warn
      if (queryResult) {
        for (const [key, value] of Object.entries(queryResult)) {
          if (
            value !== null &&
            value !== undefined &&
            typeof value !== "string" &&
            typeof value !== "number" &&
            typeof value !== "boolean"
          ) {
            console.warn(
              `[useAgent] Query parameter "${key}" is an object and will be converted to "[object Object]". ` +
                "Query parameters should be string, number, boolean, or null."
            );
          }
        }
        resolvedQuery = queryResult;
      }
    } else {
      // Sync query - use directly
      resolvedQuery = query;
    }
  }

  // Re-enable socket after async query resolves. Fresh parameters make
  // PartySocket open a new socket, whose first dial has no delay; after a
  // drop (not a clean local close) wait until this hook's reconnect time
  // first, so the clients of an Agent that restarted do not all come back
  // at once. The time is fixed at the drop, so query refreshes arriving
  // meanwhile do not push it back.
  const reopenAtRef = useRef(0);
  useEffect(() => {
    if (!awaitingQueryRefresh || resolvedQuery === undefined) return;
    const delay = reopenAtRef.current - Date.now();
    if (delay <= 0) {
      setAwaitingQueryRefresh(false);
      return;
    }
    const timer = setTimeout(() => setAwaitingQueryRefresh(false), delay);
    return () => clearTimeout(timer);
  }, [awaitingQueryRefresh, resolvedQuery]);

  // Track agent state for reactivity — updated on server broadcasts and client setState
  const [agentState, setAgentState] = useState<State | undefined>(undefined);
  const [connectionError, setConnectionError] =
    useState<AgentConnectionError | null>(null);
  const connectionErrorRef = useRef<AgentConnectionError | null>(null);
  const connectionErrorAddressKeyRef = useRef<string | null>(null);
  const shouldReconnectOnCloseRef = useRef(shouldReconnectOnClose);
  shouldReconnectOnCloseRef.current = shouldReconnectOnClose;
  const maxRetriesRef = useRef(restOptions.maxRetries);
  maxRetriesRef.current = restOptions.maxRetries;
  const [closeClassifier] = useState(() =>
    createCloseClassifier({
      socket: () => socketRef.current,
      shouldReconnectOnClose: () => shouldReconnectOnCloseRef.current,
      maxRetries: () => maxRetriesRef.current
    })
  );
  const classifyReconnect = closeClassifier.shouldReconnectOnClose;

  // Store identity in React state for reactivity. Seed with the
  // leaf's address — what the server will echo back in
  // `cf_agent_identity`.
  // `destination` records which socket destination the identity came from,
  // so an address change can stop exposing the previous agent's identity
  // before the new socket reports its own.
  // Picked once per hook: PartySocket recreates the socket when these
  // options change.
  const [reconnectTiming] = useState(reconnectDefaults);
  const [identity, setIdentity] = useState(() => ({
    name: leafName,
    agent: camelCaseToKebabCase(leafAgent),
    identified: false,
    destination: null as string | null
  }));

  // Track previous identity for change detection
  const previousIdentityRef = useRef<{
    name: string | null;
    agent: string | null;
  }>({ name: null, agent: null });

  // Ready promise - resolves when identity is received, resets on close
  // One entry per socket destination, so `ready` for a newly requested
  // agent is not the previous agent's resolved promise.
  const readyRef = useRef(new Map<string, ReadyEntry>());
  const readyFor = (destination: string): ReadyEntry => {
    let entry = readyRef.current.get(destination);
    if (!entry) {
      entry = createReadyEntry();
      readyRef.current.set(destination, entry);
    }
    return entry;
  };
  // A still-pending promise is kept, so a caller already awaiting it is
  // resolved by the next identity rather than left on a replaced promise.
  const resetReady = (destination: string) => {
    if (readyRef.current.get(destination)?.resolved !== false) {
      readyRef.current.set(destination, createReadyEntry());
    }
  };

  const mutableAgentRef = useRef<{
    agent: string;
    name: string;
    identified: boolean;
    state: State | undefined;
  } | null>(null);

  // Combine the sub-agent chain with the user-provided `path`.
  // Order matters: `/sub/{child}/{name}/...` comes before `path` so
  // the server sees the hierarchy it expects.
  const combinedPath = useMemo(
    () => buildSubPath(subChain, userPath),
    [subChain, userPath]
  );

  // If basePath is provided, use it directly; otherwise construct from agent/name
  // The transport rides in the query too, so it is part of PartySocket's
  // socket key: changing `transport` reconnects on the new wire.
  const socketQuery =
    transport === "capnweb"
      ? { ...resolvedQuery, [CAPNWEB_TRANSPORT_QUERY]: CAPNWEB_TRANSPORT_VALUE }
      : resolvedQuery;

  const socketOptions = options.basePath
    ? {
        path: combinedPath || undefined,
        query: socketQuery,
        ...restOptions,
        basePath: normalizeBasePath(options.basePath),
        ...reconnectTimingFor(restOptions, reconnectTiming),
        ...socketClass,
        shouldReconnectOnClose: classifyReconnect
      }
    : {
        party: agentNamespace,
        prefix: "agents",
        room: options.name || "default",
        path: combinedPath || undefined,
        query: socketQuery,
        ...restOptions,
        ...(typeof options.prefix === "string"
          ? { prefix: normalizePrefix(options.prefix) }
          : {}),
        ...reconnectTimingFor(restOptions, reconnectTiming),
        ...socketClass,
        shouldReconnectOnClose: classifyReconnect
      };

  const socketEnabled = !awaitingQueryRefresh && (restOptions.enabled ?? true);

  // Identifies *which agent instance* this hook is addressing. Queued
  // (never-transmitted) RPC calls are only safe to flush onto a later
  // socket if it still points at the same instance — a call composed for
  // agent "alpha" must not execute on agent "beta" just because the
  // `name` prop changed while the call was waiting for a connection.
  // Credentials (query params) are deliberately excluded: a token
  // refresh doesn't change where calls go.
  // The wire is part of the address: queued calls belong to a transport as
  // much as to an instance, so switching `transport` rejects them rather
  // than flushing a native call onto a JSON socket or vice versa.
  const addressKey = JSON.stringify([
    options.host ?? null,
    options.basePath ?? null,
    agentNamespace,
    options.name || "default",
    combinedPath || null,
    transport
  ]);
  const destination = socketDestinationKey({
    ...socketOptions,
    host: socketOptions.host || defaultSocketHost()
  });
  // The seeded identity (before any identity message) belongs to the
  // destination of the first render.
  const seedDestinationRef = useRef(destination);
  const visibleConnectionError =
    connectionErrorAddressKeyRef.current === addressKey
      ? connectionError
      : null;
  connectionErrorRef.current = visibleConnectionError;

  // Connect-sequence progress per socket: whether the state frame has
  // landed, and an identity held back until it does.
  const connectProgressRef = useRef(
    new WeakMap<
      PartySocket,
      { stateSeen: boolean; pendingIdentity: [string, string] | null }
    >()
  );
  const connectProgress = (socket: PartySocket | null) => {
    if (!socket) return { stateSeen: false, pendingIdentity: null };
    let progress = connectProgressRef.current.get(socket);
    if (!progress) {
      progress = { stateSeen: false, pendingIdentity: null };
      connectProgressRef.current.set(socket, progress);
    }
    return progress;
  };

  const applyIdentity = (
    newName: string,
    newAgent: string,
    identifiedSocket: PartySocket | null
  ) => {
    const oldName = previousIdentityRef.current.name;
    const oldAgent = previousIdentityRef.current.agent;

    const currentAgent = mutableAgentRef.current;
    if (currentAgent) {
      currentAgent.name = newName;
      currentAgent.agent = newAgent;
      currentAgent.identified = true;
    }

    // Update reactive state (triggers re-render)
    const identifiedDestination = identifiedSocket
      ? socketDestinationKey(identifiedSocket.partySocketOptions)
      : null;
    setIdentity({
      name: newName,
      agent: newAgent,
      identified: true,
      destination: identifiedDestination
    });

    // Resolve ready promise
    if (identifiedDestination !== null) {
      readyFor(identifiedDestination).resolve();
    }

    // Detect identity change on reconnect
    if (
      oldName !== null &&
      oldAgent !== null &&
      (oldName !== newName || oldAgent !== newAgent)
    ) {
      if (options.onIdentityChange) {
        options.onIdentityChange(oldName, newName, oldAgent, newAgent);
      } else {
        const agentChanged = oldAgent !== newAgent;
        const nameChanged = oldName !== newName;
        let changeDescription = "";
        if (agentChanged && nameChanged) {
          changeDescription = `agent "${oldAgent}" → "${newAgent}", instance "${oldName}" → "${newName}"`;
        } else if (agentChanged) {
          changeDescription = `agent "${oldAgent}" → "${newAgent}"`;
        } else {
          changeDescription = `instance "${oldName}" → "${newName}"`;
        }
        console.warn(
          `[agents] Identity changed on reconnect: ${changeDescription}. ` +
            "This can happen with server-side routing (e.g., basePath with getAgentByName) " +
            "where the instance is determined by auth/session. " +
            "Provide onIdentityChange callback to handle this explicitly, " +
            "or ignore if this is expected for your routing pattern."
        );
      }
    }

    // Track for next change detection
    previousIdentityRef.current = { name: newName, agent: newAgent };

    // Call onIdentity callback
    options.onIdentity?.(newName, newAgent);
  };

  const agent = usePartySocket({
    ...socketOptions,
    enabled: socketEnabled,
    onOpen: (event: Event) => {
      const opened = event.target as PartySocket | null;
      if (opened) openedSockets.add(opened);
      connectionErrorAddressKeyRef.current = null;
      setConnectionError(null);
      // The socket is open: transmit any RPC requests that were issued
      // while disconnected (or while a previous socket was being
      // replaced). They were never handed to a socket before, so this
      // cannot double-execute anything server-side.
      flushQueuedCalls();
      options.onOpen?.(event);
    },
    onMessage: (message) => {
      if (typeof message.data === "string") {
        let parsedMessage: Record<string, unknown>;
        try {
          parsedMessage = JSON.parse(message.data);
        } catch (_error) {
          // silently ignore invalid messages for now
          // TODO: log errors with log levels
          return options.onMessage?.(message);
        }
        if (parsedMessage.type === MessageType.CF_AGENT_IDENTITY) {
          const identifiedSocket =
            (message.target as PartySocket | null) ?? socketRef.current;
          const newName = parsedMessage.name as string;
          const newAgent = parsedMessage.agent as string;
          const progress = connectProgress(identifiedSocket);
          // The server flags an identity whose state frame is next, so
          // `ready` never resolves with the stored state still missing.
          if (parsedMessage.stateFollows === true && !progress.stateSeen) {
            progress.pendingIdentity = [newName, newAgent];
            return;
          }
          applyIdentity(newName, newAgent, identifiedSocket);
          return;
        }
        if (parsedMessage.type === MessageType.CF_AGENT_STATE) {
          setAgentState(parsedMessage.state as State);
          // Before `ready` can resolve below: a caller awaiting it reads
          // the live object, not the next render.
          if (mutableAgentRef.current) {
            mutableAgentRef.current.state = parsedMessage.state as State;
          }
          const stateSocket =
            (message.target as PartySocket | null) ?? socketRef.current;
          try {
            options.onStateUpdate?.(parsedMessage.state as State, "server");
          } finally {
            const progress = connectProgress(stateSocket);
            progress.stateSeen = true;
            const pending = progress.pendingIdentity;
            if (pending) {
              progress.pendingIdentity = null;
              applyIdentity(pending[0], pending[1], stateSocket);
            }
          }
          return;
        }
        if (parsedMessage.type === MessageType.CF_AGENT_STATE_ERROR) {
          options.onStateUpdateError?.(parsedMessage.error as string);
          return;
        }
        if (parsedMessage.type === MessageType.CF_AGENT_MCP_SERVERS) {
          options.onMcpUpdate?.(parsedMessage.mcp as MCPServersState);
          return;
        }
        if (parsedMessage.type === MessageType.RPC) {
          const response = parsedMessage as RPCResponse;
          const pending = pendingCallsRef.current.get(response.id);
          if (!pending) {
            console.warn(
              `[useAgent] Discarded an RPC response with no matching pending call (id "${response.id}"). ` +
                "The call likely timed out or was rejected when its connection closed before the response arrived."
            );
            return;
          }

          if (!response.success) {
            if (pending.timeoutId) clearTimeout(pending.timeoutId);
            pending.reject(new Error(response.error));
            pendingCallsRef.current.delete(response.id);
            pending.stream?.onError?.(response.error);
            return;
          }

          // Handle streaming responses
          if ("done" in response) {
            if (response.done) {
              if (pending.timeoutId) clearTimeout(pending.timeoutId);
              pending.resolve(response.result);
              pendingCallsRef.current.delete(response.id);
              pending.stream?.onDone?.(response.result);
            } else {
              pending.stream?.onChunk?.(response.result);
            }
          } else {
            // Non-streaming response
            if (pending.timeoutId) clearTimeout(pending.timeoutId);
            pending.resolve(response.result);
            pendingCallsRef.current.delete(response.id);
          }
          return;
        }
      }
      options.onMessage?.(message);
    },
    onClose: (event: CloseEvent) => {
      // Identify which socket actually closed. Close events are
      // dispatched asynchronously, so a close from an old socket that
      // was just replaced can arrive while a new socket is already
      // connecting (or connected). `event.target` is the PartySocket
      // that dispatched the event; fall back to the live socket if the
      // environment doesn't populate it.
      const closedSocket =
        (event.target as PartySocket | null) ?? socketRef.current;
      const isCurrentSocket = closedSocket === socketRef.current;
      const finalClose = closeClassifier.takeFinalClose();
      if (closedSocket) connectProgressRef.current.delete(closedSocket);
      const reconnecting = !!closedSocket?.shouldReconnect && !finalClose;
      const wasOpen =
        closedSocket !== null && openedSockets.delete(closedSocket);

      // Calls transmitted on the closed socket can never receive their
      // response — reject them. Calls still queued (never transmitted)
      // stay pending and are flushed when a socket next opens; calls
      // in flight on a *different* (newer) socket are untouched.
      if (closedSocket) {
        rejectCallsSentOn(closedSocket, "Connection closed");
        if (isCurrentSocket && !reconnecting) {
          rejectQueuedCalls("Connection closed");
        }
      }

      if (isCurrentSocket) {
        // Reset ready state for next connection
        if (closedSocket) {
          resetReady(socketDestinationKey(closedSocket.partySocketOptions));
        }
        if (mutableAgentRef.current) {
          mutableAgentRef.current.identified = false;
        }
        setIdentity((prev) => ({ ...prev, identified: false }));

        if (reconnecting) {
          // Pause reconnection for async queries until fresh query params are ready.
          if (isAsyncQuery) {
            reopenAtRef.current =
              wasOpen && isLocalClose(event)
                ? 0
                : Date.now() +
                  firstRetryDelay(
                    reconnectTimingFor(restOptions, reconnectTiming)
                      .minReconnectionDelay,
                    restOptions.maxReconnectionDelay
                  );
            setAwaitingQueryRefresh(true);
          }

          // Invalidate cache and trigger re-render to fetch fresh query params.
          deleteCacheEntry(cacheKeyRef.current);
          setCacheInvalidatedAt(Date.now());
        }

        if (finalClose) {
          const error = new AgentConnectionErrorCtor(event);
          connectionErrorAddressKeyRef.current = addressKey;
          setConnectionError(error);
          onConnectionError?.(error);
        }
      }

      // Call user's onClose if provided
      options.onClose?.(event);
    }
  }) as PartySocket & {
    agent: string;
    name: string;
    identified: boolean;
    ready: Promise<void>;
    state: State | undefined;
    connectionError: AgentConnectionError | null;
    setState: (state: State) => void;
    call: UntypedAgentMethodCall;
    stub: UntypedAgentStub;
    getHttpUrl: () => string;
  };
  // Update the live-socket ref before anything below can use it.
  socketRef.current = agent;

  // `usePartySocket` swaps in a socket for new options in an effect, so for
  // at least one render after the destination changes (and for as long as
  // the socket is disabled) `agent` still points at the previous one. Query
  // params are not part of the destination: a token refresh reaches the
  // same agent.
  const socketAddressPending =
    socketDestinationKey(agent.partySocketOptions) !== destination;

  // When `usePartySocket` replaces the socket object (connection options
  // changed — async query refresh, path change, enabled toggle, ...) the
  // old socket's event listeners are detached at the same commit, so its
  // final close event may never be observed by our onClose handler.
  // Sweep here instead: anything transmitted on the old socket can never
  // get a response, and the identity it established no longer applies.
  // Queued (never-transmitted) calls survive and flush when the new
  // socket opens.
  const prevSocketRef = useRef<PartySocket | null>(null);
  const prevAddressKeyRef = useRef(addressKey);
  const prevDestinationRef = useRef(destination);
  useEffect(() => {
    const prev = prevSocketRef.current;
    prevSocketRef.current = agent;
    const prevAddress = prevAddressKeyRef.current;
    prevAddressKeyRef.current = addressKey;
    const prevDestination = prevDestinationRef.current;
    prevDestinationRef.current = destination;

    // The caller chose the new destination, so the identity the new socket
    // reports is not an identity change on reconnect. Options the
    // destination ignores (`name` under `basePath`) keep the comparison.
    if (prevDestination !== destination) {
      previousIdentityRef.current = { name: null, agent: null };
    }

    // Destination guard: if the agent address changed (different agent,
    // name, or path — not just refreshed credentials), calls that are
    // still queued were composed for the *old* instance. Reject them
    // before anything can flush them onto the new instance.
    if (prevAddress !== addressKey) {
      connectionErrorAddressKeyRef.current = null;
      setConnectionError(null);
      rejectQueuedCalls(
        "Call discarded: the agent address changed before the request could be sent"
      );
    }

    // Pending entries stay: a caller may still await one, and returning to
    // that destination must resolve the promise it already holds.
    for (const [key, entry] of readyRef.current) {
      if (key !== destination && entry.resolved) readyRef.current.delete(key);
    }

    if (prev && prev !== agent) {
      rejectCallsSentOn(prev, "Connection closed");
      resetReady(socketDestinationKey(agent.partySocketOptions));
      if (mutableAgentRef.current) {
        mutableAgentRef.current.identified = false;
      }
      setIdentity((current) =>
        current.identified ? { ...current, identified: false } : current
      );
    }
    // The helpers only touch refs; re-running on socket/address change is all we need.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, addressKey, destination]);

  // Create the call method. Deliberately dependency-free: it routes
  // through refs, so even a stale `agent` reference captured by an old
  // effect closure issues calls against the live socket.
  const call = useCallback(
    <T = unknown,>(
      method: string,
      args: unknown[] = [],
      options?: CallOptions | StreamOptions
    ): Promise<T> => {
      // On the Cap'n Web transport, callables are native methods on the
      // session root: invoke them directly so an RpcTarget result arrives
      // as a live stub and chained calls pipeline. The JSON `rpc` frame
      // below is the WebSocket wire's protocol.
      if (transportRef.current === "capnweb") {
        const native = capnWebRef.current;
        const socket = socketRef.current;
        if (native && socket?.readyState === WebSocket.OPEN) {
          return nativeCall<T>(
            native,
            method,
            args,
            options,
            defaultCallTimeoutRef.current
          );
        }
        if (
          socket &&
          connectionErrorRef.current &&
          socket.readyState === socket.CLOSED
        ) {
          return Promise.reject(new Error("Connection closed"));
        }
        // Connecting or between reconnects: hold the call as a native call
        // rather than queueing a JSON frame that would change its meaning.
        return nativeQueueRef.current.enqueue<T>(
          method,
          args,
          options,
          defaultCallTimeoutRef.current
        );
      }
      return new Promise((resolve, reject) => {
        const socket = socketRef.current;
        if (
          socket &&
          connectionErrorRef.current &&
          socket.readyState === socket.CLOSED
        ) {
          reject(new Error("Connection closed"));
          return;
        }

        const id = crypto.randomUUID();
        let timeoutId: ReturnType<typeof setTimeout> | undefined;

        const { stream: streamOptions, timeout } = splitCallOptions(options);

        // Apply the default timeout as a backstop for non-streaming
        // calls so a lost response rejects instead of hanging forever.
        // An explicit `timeout` (including 0 = disabled) always wins.
        const effectiveTimeout =
          timeout !== undefined
            ? timeout
            : streamOptions
              ? undefined
              : defaultCallTimeoutRef.current;

        if (effectiveTimeout) {
          timeoutId = setTimeout(() => {
            const pending = pendingCallsRef.current.get(id);
            pendingCallsRef.current.delete(id);
            const errorMessage = `RPC call to ${method} timed out after ${effectiveTimeout}ms`;
            pending?.stream?.onError?.(errorMessage);
            reject(new Error(errorMessage));
          }, effectiveTimeout);
        }

        const rpcRequest: RPCRequest = {
          args,
          id,
          method,
          type: MessageType.RPC
        };
        const request = JSON.stringify(rpcRequest);

        pendingCallsRef.current.set(id, {
          reject,
          resolve: resolve as (value: unknown) => void,
          stream: streamOptions,
          timeoutId,
          request,
          sentOn: null
        });

        // Transmit immediately if the live socket is open; otherwise the
        // request stays queued and is flushed on the next open event.
        // We never hand requests to a non-open socket: its internal
        // buffer is lost forever if the socket gets replaced.
        if (socket && socket.readyState === socket.OPEN) {
          socket.send(request);
          const pending = pendingCallsRef.current.get(id);
          if (pending) pending.sentOn = socket;
        }
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  agent.setState = (newState: State) => {
    // Route through the live socket so stale `agent` references don't
    // write into a replaced socket's dead buffer.
    (socketRef.current ?? agent).send(
      JSON.stringify({ state: newState, type: MessageType.CF_AGENT_STATE })
    );
    if (mutableAgentRef.current) mutableAgentRef.current.state = newState;
    setAgentState(newState);
    options.onStateUpdate?.(newState, "client");
  };

  agent.call = call;
  // Use reactive identity state (updates on identity message). Once the
  // address moves away from the one the identity came from, expose the new
  // leaf until the new socket identifies. A `basePath` connection keeps the
  // server-reported identity: the server owns its name.
  const identityIsCurrent =
    !!options.basePath ||
    (identity.destination ?? seedDestinationRef.current) === destination;
  agent.agent = identityIsCurrent
    ? identity.agent
    : camelCaseToKebabCase(leafAgent);
  agent.name = identityIsCurrent ? identity.name : leafName;
  // Full root-first chain including the leaf. Computed from the
  // user-provided options — the server doesn't need to echo it
  // back because the client already knows. Write past the
  // PartySocket `.path: string` shape via an unknown cast — the
  // overload signatures expose this as `ReadonlyArray<...>`.
  (
    agent as unknown as { path: ReadonlyArray<{ agent: string; name: string }> }
  ).path = fullPath;
  agent.identified = identityIsCurrent && identity.identified;
  agent.ready = readyFor(destination).promise;
  agent.state = agentState;
  agent.connectionError = visibleConnectionError;
  mutableAgentRef.current = agent;
  // Memoize stub so it's referentially stable across renders
  // (call is already stable via useCallback)
  const stub = useMemo(() => createStubProxy(call), [call]);
  agent.stub = stub;
  (agent as { [SOCKET_ADDRESS_PENDING]?: boolean })[SOCKET_ADDRESS_PENDING] =
    socketAddressPending;
  agent.getHttpUrl = () => {
    // The previous socket's URL names the previous agent and carries its
    // credentials.
    if (socketAddressPending) return "";
    // TODO: upstream to partysocket — expose an HTTP URL property
    // @ts-expect-error accessing protected PartySocket internals
    const wsUrl: string = (agent._url as string | null) || agent._pkurl || "";
    return wsUrl.replace("ws://", "http://").replace("wss://", "https://");
  };

  // warn if agent isn't in lowercase
  if (identity.agent !== identity.agent.toLowerCase()) {
    console.warn(
      "Agent name: " +
        identity.agent +
        " should probably be in lowercase. Received: " +
        identity.agent
    );
  }

  // The overload signatures return `Omit<PartySocket, "path"> & { path: ... }`,
  // but `agent` is inferred as the raw PartySocket. Cast to satisfy
  // the overload contract — the runtime override of `agent.path`
  // above ensures the shape matches.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return agent as any;
}

type AgentToolEventAgent = Pick<
  PartySocket,
  "addEventListener" | "removeEventListener"
>;

export function useAgentToolEvents<
  Part extends AgentToolRunPart = AgentToolRunPart
>(options: {
  agent: AgentToolEventAgent;
}): {
  runsById: Record<string, AgentToolRunState<Part>>;
  runsByToolCallId: Record<string, AgentToolRunState<Part>[]>;
  unboundRuns: AgentToolRunState<Part>[];
  getRunsForToolCall(toolCallId: string): AgentToolRunState<Part>[];
  resetLocalState(): void;
} {
  const { agent } = options;
  const [state, setState] = useState<AgentToolEventState<Part>>(() =>
    createAgentToolEventState<Part>()
  );
  const seenRef = useRef(new Set<string>());

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      let message: AgentToolEventMessage;
      try {
        message = JSON.parse(event.data) as AgentToolEventMessage;
      } catch {
        return;
      }
      if (message.type !== "agent-tool-event") return;
      const key = agentToolEventDedupeKey(message);
      if (seenRef.current.has(key)) return;
      seenRef.current.add(key);
      setState((prev) => applyAgentToolEvent<Part>(prev, message));
    };

    agent.addEventListener("message", onMessage);
    return () => agent.removeEventListener("message", onMessage);
  }, [agent]);

  const resetLocalState = useCallback(() => {
    seenRef.current.clear();
    setState(createAgentToolEventState<Part>());
  }, []);

  const getRunsForToolCall = useCallback(
    (toolCallId: string) => state.runsByToolCallId[toolCallId] ?? [],
    [state.runsByToolCallId]
  );

  return {
    ...state,
    getRunsForToolCall,
    resetLocalState
  };
}
