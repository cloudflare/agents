import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  SdkHttpError,
  type ClientCapabilities,
  type ClientContext,
  type DiscoverResult,
  type ElicitRequest,
  type ElicitResult,
  type McpSubscription,
  type Prompt,
  type Resource,
  type ResourceTemplateType as ResourceTemplate,
  type ServerCapabilities,
  type SSEClientTransportOptions,
  type StreamableHTTPClientTransportOptions,
  type Tool
} from "@modelcontextprotocol/client";
import { Emitter, type Event } from "../../core/events";
import type { MCPObservabilityEvent } from "../../observability/mcp";
import {
  observeToolCallRequests,
  type MCPConnectionIdentity
} from "../../observability/mcp-tool-call";
import { raceWithSignal } from "../abort";
import {
  fetchMcpPrompts,
  fetchMcpResources,
  fetchMcpResourceTemplates,
  fetchMcpTools
} from "./catalog";
import type { AgentMcpOAuthProvider } from "./do-oauth-client-provider";
import { AuthorizationTurns, type TransportFetch } from "./authorization-turns";
import { fetchWithinUrlPolicy } from "./url-policy";
import {
  advertisedElicitation,
  createMcpSdkClient,
  normalizeMcpClientOptions
} from "./runtime";
export { elicitationCapabilitiesFromHandlers } from "./runtime";
import {
  isTransportNotImplemented,
  isAuthorizationRefused,
  isUnauthorized,
  toErrorMessage
} from "./errors";
import { RPCClientTransport, type RPCClientTransportOptions } from "../rpc";
import type {
  BaseTransportType,
  HttpTransportType,
  TransportType,
  McpClientOptions
} from "../types";

/**
 * Connection state machine for MCP client connections.
 *
 * State transitions:
 * - Non-OAuth: init() → CONNECTING → DISCOVERING → READY
 * - OAuth: init() → AUTHENTICATING → (callback) → CONNECTING → DISCOVERING → READY
 * - Any state can transition to FAILED on error
 */
export const MCPConnectionState = {
  /** Waiting for OAuth authorization to complete */
  AUTHENTICATING: "authenticating",
  /** Establishing transport connection to MCP server */
  CONNECTING: "connecting",
  /** Transport connection established */
  CONNECTED: "connected",
  /** Discovering server capabilities (tools, resources, prompts) */
  DISCOVERING: "discovering",
  /** Fully connected and ready to use */
  READY: "ready",
  /** Connection failed at some point */
  FAILED: "failed"
} as const;

/**
 * Connection state type for MCP client connections.
 */
export type MCPConnectionState =
  (typeof MCPConnectionState)[keyof typeof MCPConnectionState];

/**
 * Transport options for MCP client connections.
 * Combines transport-specific options with auth provider and type selection.
 */
export type MCPTransportOptions = (
  | SSEClientTransportOptions
  | StreamableHTTPClientTransportOptions
  | RPCClientTransportOptions
) & {
  authProvider?: AgentMcpOAuthProvider;
  type?: TransportType;
  /**
   * Headers sent with every HTTP request, for servers that take a static
   * credential instead of OAuth. Stored with the server, so restored
   * connections send them too.
   */
  headers?: HeadersInit;
};

/**
 * Apply `headers` to an HTTP transport's options. The SDK transports only
 * read `requestInit`, and the SSE stream only `eventSourceInit.fetch`.
 * Headers already in `requestInit` win.
 */
function withStaticHeaders<
  T extends StreamableHTTPClientTransportOptions | SSEClientTransportOptions
>(options: T & { headers?: HeadersInit }): T {
  const { headers } = options;
  if (!headers) return options;
  const merge = (overrides: HeadersInit | undefined) => {
    const merged = new Headers(headers);
    new Headers(overrides).forEach((value, key) => merged.set(key, value));
    return merged;
  };
  const sse = options as SSEClientTransportOptions;
  const streamFetch = sse.eventSourceInit?.fetch ?? options.fetch ?? fetch;
  return {
    ...options,
    requestInit: {
      ...options.requestInit,
      headers: merge(options.requestInit?.headers)
    },
    eventSourceInit: {
      ...sse.eventSourceInit,
      fetch: (url, init) =>
        streamFetch(url, {
          ...init,
          // The SDK's headers win, whatever shape they arrive in.
          headers: Object.fromEntries(
            merge(init.headers)
          ) as typeof init.headers
        })
    }
  };
}

/**
 * Send every request an HTTP transport makes (MCP messages, OAuth discovery
 * and token requests, the SSE stream) through the URL policy, redirects
 * included. Apply before {@link withStaticHeaders}, so the static headers
 * are added once per request and a redirect to another origin drops them.
 */
function withUrlPolicy<
  T extends StreamableHTTPClientTransportOptions | SSEClientTransportOptions
>(options: T): T {
  const { eventSourceInit } = options as SSEClientTransportOptions;
  return {
    ...options,
    fetch: fetchWithinUrlPolicy(options.fetch),
    ...(eventSourceInit?.fetch && {
      eventSourceInit: {
        ...eventSourceInit,
        // The SSE stream's fetch is typed with the eventsource package's
        // narrower request and response; at runtime it is a fetch.
        fetch: fetchWithinUrlPolicy(
          eventSourceInit.fetch as TransportFetch
        ) as typeof eventSourceInit.fetch
      }
    })
  };
}

export type MCPClientConnectionResult = {
  state: MCPConnectionState;
  error?: Error;
  transport?: BaseTransportType;
};

/** Result of discovering server capabilities. */
export type MCPDiscoveryResult =
  | { success: true }
  | { success: false; reason: "error" | "stale-session"; error: string };

/**
 * Handler for server-initiated `elicitation/create` requests.
 * Held in memory only — never persisted — so it must be re-supplied when a
 * connection is recreated (e.g. after Durable Object hibernation).
 */
export type MCPElicitationHandler = (
  request: ElicitRequest,
  /** Aborts when the originating MCP call is cancelled or exhausts its total-time budget. */
  signal?: AbortSignal
) => Promise<ElicitResult>;

export type MCPElicitationHandlers = {
  form?: MCPElicitationHandler;
  url?: MCPElicitationHandler;
};

export class MCPClientConnection {
  client: Client;
  connectionState: MCPConnectionState = MCPConnectionState.CONNECTING;
  connectionError: string | null = null;
  lastConnectedTransport: BaseTransportType | undefined;
  instructions?: string;
  tools: Tool[] = [];
  private _transport?:
    | StreamableHTTPClientTransport
    | SSEClientTransport
    | RPCClientTransport;

  /**
   * Transport that received the 401 during the initial connect attempt.
   * Kept so finishAuth() runs on the transport that captured the resource
   * metadata URL from the WWW-Authenticate header — a fresh transport would
   * rediscover from defaults and exchange the code at the wrong token
   * endpoint when the authorization server is not at the default location.
   */
  private _pendingAuthTransport?:
    | StreamableHTTPClientTransport
    | SSEClientTransport
    | RPCClientTransport;
  private _restoredListSubscription?: McpSubscription;
  /**
   * Whether the last connect or discovery failed because authorization was
   * refused in a way retrying cannot change: a 403 from the server, or an
   * OAuth error such as `invalid_target` from the authorization server. The
   * manager stops reconnecting such a server instead of asking again.
   */
  accessRefused = false;
  /** Keeps concurrent `401`s from starting interleaved OAuth flows. */
  private readonly _authorizationTurns = new AuthorizationTurns();
  prompts: Prompt[] = [];
  resources: Resource[] = [];
  resourceTemplates: ResourceTemplate[] = [];
  serverCapabilities: ServerCapabilities | undefined;

  /** True when resuming a streamable-http session without cached capabilities */
  private _probingCapabilities = false;

  /** Whether init() is connecting: its client must not be replaced. */
  private _connecting = false;
  /** The elicitation capability `client` was built to advertise, as JSON. */
  private _advertisedElicitation = "null";

  /** Tracks in-flight discovery to allow cancellation */
  private _discoveryAbortController: AbortController | undefined;

  private readonly _onObservabilityEvent = new Emitter<MCPObservabilityEvent>();
  public readonly onObservabilityEvent: Event<MCPObservabilityEvent> =
    this._onObservabilityEvent.event;

  private readonly _onListChanged = new Emitter<void>();
  public readonly onListChanged: Event<void> = this._onListChanged.event;

  /**
   * Whether the connection advertised the elicitation capability. The SDK
   * client refuses to register an `elicitation/create` request handler when
   * the capability was not declared, so handler registration is gated on
   * this.
   */
  private _elicitationEnabled = false;

  constructor(
    public url: URL,
    private readonly _info: ConstructorParameters<typeof Client>[0],
    public options: {
      transport: MCPTransportOptions;
      client: NonNullable<McpClientOptions>;
      elicitationHandlers?: MCPElicitationHandlers;
      /**
       * Client capabilities persisted from a previous session, advertised
       * until handlers are reconfigured after a hibernation restore. Cleared
       * by {@link configureElicitationHandlers} — reconfigured handlers are
       * the source of truth. Explicit `client.capabilities` win per key.
       */
      capabilitySeed?: ClientCapabilities;
      /** SDK discovery result paired with a resumed Stateless HTTP session. */
      discoverResult?: DiscoverResult;
    } = { client: {}, transport: {} }
  ) {
    this.options = {
      ...options,
      client: normalizeMcpClientOptions(options.client)
    };

    this.client = this.createClient();
  }

  private createClient(): Client {
    const created = createMcpSdkClient(
      this._info,
      this.options.client,
      this.options.capabilitySeed,
      this.options.elicitationHandlers,
      {
        tools: (error, tools) => {
          if (!error && tools) this.tools = tools;
          this._onListChanged.fire();
        },
        prompts: (error, prompts) => {
          if (!error && prompts) this.prompts = prompts;
          this._onListChanged.fire();
        },
        resources: (error, resources) => {
          if (!error && resources) this.resources = resources;
          this._onListChanged.fire();
        }
      }
    );
    this._elicitationEnabled = created.elicitationEnabled;
    this._advertisedElicitation = this.elicitationToAdvertise();
    return created.client;
  }

  /**
   * Configure the handler used for server-initiated elicitation requests.
   *
   * If the connection has not been initialized yet, rebuild the SDK client so
   * handler-driven elicitation capabilities are reflected in the initial
   * handshake. A rebuild (rather than `Client.registerCapabilities`) is
   * required because SDK capability registration is merge-only — it cannot
   * un-advertise a mode when handlers are cleared before connecting. Active
   * connections keep their negotiated capabilities until they reconnect.
   */
  configureElicitationHandlers(handlers?: MCPElicitationHandlers): void {
    this.options.elicitationHandlers = handlers;
    // Handlers are now the source of truth — drop the restore seed so
    // clearing the handlers un-advertises the capability on rebuild.
    this.options.capabilitySeed = undefined;

    // A connect in flight runs on the current client: replacing it would
    // leave the connection on a client that never connected. init() connects
    // again when the handshake it made advertised something else.
    if (!this._transport && !this._connecting) {
      this.client = this.createClient();
    }
  }

  /** What a client built now would advertise for elicitation, as JSON. */
  private elicitationToAdvertise(): string {
    return JSON.stringify(
      advertisedElicitation(
        this.options.client,
        this.options.capabilitySeed,
        this.options.elicitationHandlers
      ) ?? null
    );
  }

  /**
   * Connect, and connect again when the elicitation handlers changed during
   * the handshake: apps configure them in `onStart`, while a restored
   * server is already connecting.
   */
  private async connectWithCurrentHandlers(
    transportType: TransportType
  ): Promise<MCPClientConnectionResult> {
    this._connecting = true;
    try {
      let res = await this.tryConnect(transportType);
      // Bounded, so handlers that keep changing cannot hold the connect.
      for (let again = 0; again < 3; again++) {
        if (this._advertisedElicitation === this.elicitationToAdvertise()) {
          break;
        }
        // A 401 keeps its transport for the callback, which builds a new
        // client once the user has authorized.
        if (res.state === MCPConnectionState.AUTHENTICATING) break;
        this._transport = undefined;
        await this.client.close().catch(() => {});
        this.client = this.createClient();
        if (res.state !== MCPConnectionState.CONNECTED) break;
        res = await this.tryConnect(transportType);
      }
      return res;
    } finally {
      this._connecting = false;
    }
  }

  /**
   * Initialize a client connection, if authentication is required, the connection will be in the AUTHENTICATING state
   * Sets connection state based on the result and emits observability events
   *
   * @returns Error message if connection failed, undefined otherwise
   */
  async init(): Promise<string | undefined> {
    const transportType = this.options.transport.type;
    if (!transportType) {
      throw new Error("Transport type must be specified");
    }

    // init() can be re-entered after a mid-session 401 → OAuth → reconnect
    // cycle (e.g. scope step-up, token revocation). The SDK client refuses
    // to connect while a previous transport is still attached, so detach it
    // first. Rebuild the client so the new handshake advertises the current
    // handler-derived capabilities — reconnects are documented as the point
    // where handler changes on a live connection take effect.
    if (this._transport) {
      this._transport = undefined;
      try {
        await this.client.close();
      } catch {
        // Closing a transport that just failed auth is best-effort.
      }
      this.client = this.createClient();
    }

    const res = await this.connectWithCurrentHandlers(transportType);

    // Set the connection state
    this.connectionState = res.state;
    this.accessRefused =
      res.state === MCPConnectionState.FAILED &&
      isAuthorizationRefused(res.error);

    // Handle the result and emit appropriate events
    if (res.state === MCPConnectionState.CONNECTED && res.transport) {
      // Set up the elicitation request handler after a successful
      // connection. Only when the capability was advertised — the SDK
      // client throws on registering a handler for an undeclared capability.
      if (this._elicitationEnabled) {
        this.client.setRequestHandler(
          "elicitation/create",
          async (request: ElicitRequest, context: ClientContext) =>
            await this.handleElicitationRequest(request, context.mcpReq.signal)
        );
      }

      this.lastConnectedTransport = res.transport;

      this._onObservabilityEvent.fire({
        type: "mcp:client:connect",
        payload: {
          url: this.url.toString(),
          transport: res.transport,
          state: this.connectionState
        },
        timestamp: Date.now()
      });
      return undefined;
    } else if (res.state === MCPConnectionState.FAILED && res.error) {
      const errorMessage = toErrorMessage(res.error);
      this._onObservabilityEvent.fire({
        type: "mcp:client:connect",
        payload: {
          url: this.url.toString(),
          transport: transportType,
          state: this.connectionState,
          error: errorMessage
        },
        timestamp: Date.now()
      });
      return errorMessage;
    }
    return undefined;
  }

  /**
   * Finish OAuth by probing transports based on configured type.
   * - Explicit: finish on that transport
   * - Auto: try streamable-http, then sse on 404/405/Not Implemented
   */
  private async finishAuthProbe(
    callbackParams: URLSearchParams
  ): Promise<void> {
    if (!this.options.transport.authProvider) {
      throw new Error("No auth provider configured");
    }

    const configuredType = this.options.transport.type;
    if (!configuredType) {
      throw new Error("Transport type must be specified");
    }

    const finishAuth = async (base: HttpTransportType) => {
      const transport = this.getTransport(base);
      let completed = false;
      try {
        if (
          "finishAuth" in transport &&
          typeof transport.finishAuth === "function"
        ) {
          await transport.finishAuth(callbackParams);
          completed = true;
        }
      } finally {
        if (typeof transport.close === "function") {
          await transport.close().catch(() => {});
        }
      }
      if (completed) this.client = this.createClient();
    };

    if (configuredType === "rpc") {
      throw new Error("RPC transport does not support authentication");
    }

    // Prefer the transport that triggered authentication (initial-connect
    // 401, or the active transport for a mid-session 401 such as a scope
    // step-up): it holds the resource metadata URL from the WWW-Authenticate
    // header that finishAuth() needs to locate the authorization server.
    const authTransport = this._pendingAuthTransport ?? this._transport;
    this._pendingAuthTransport = undefined;
    if (
      authTransport &&
      "finishAuth" in authTransport &&
      typeof authTransport.finishAuth === "function"
    ) {
      let completed = false;
      try {
        await authTransport.finishAuth(callbackParams);
        completed = true;
      } finally {
        if (typeof authTransport.close === "function") {
          await authTransport.close().catch(() => {});
        }
        if (this._transport === authTransport) this._transport = undefined;
      }
      if (completed) this.client = this.createClient();
      return;
    }

    if (configuredType === "sse" || configuredType === "streamable-http") {
      await finishAuth(configuredType);
      return;
    }

    // For "auto" mode, try streamable-http first, then fall back to SSE
    try {
      await finishAuth("streamable-http");
    } catch (e) {
      if (isTransportNotImplemented(e)) {
        await finishAuth("sse");
        return;
      }
      throw e;
    }
  }

  /**
   * Complete OAuth authorization
   */
  async completeAuthorization(
    callback: string | URLSearchParams,
    options: { alreadyAccepted?: boolean } = {}
  ): Promise<void> {
    const expectedState = options.alreadyAccepted
      ? MCPConnectionState.CONNECTING
      : MCPConnectionState.AUTHENTICATING;
    if (this.connectionState !== expectedState) {
      throw new Error(
        `Connection must be in ${expectedState} state to complete authorization`
      );
    }

    if (!options.alreadyAccepted) {
      this.connectionState = MCPConnectionState.CONNECTING;
    }

    try {
      // Finish OAuth by probing transports per configuration
      const callbackParams =
        typeof callback === "string"
          ? new URLSearchParams({ code: callback })
          : callback;
      // In a turn of its own: a 401's refresh that started before the
      // exchange finishes first, and one that starts after it finds the
      // newer token.
      await this._authorizationTurns.run(() =>
        this.finishAuthProbe(callbackParams)
      );
    } catch (error) {
      this.connectionState = MCPConnectionState.FAILED;
      throw error;
    }
  }

  /**
   * Discover server capabilities and register tools, resources, prompts, and templates.
   * This method does the work but does not manage connection state - that's handled by discover().
   */
  async discoverAndRegister(): Promise<void> {
    const discoveredCapabilities = this.client.getServerCapabilities();
    const shouldProbeCapabilities =
      !discoveredCapabilities && this.isResumedStreamableHttpSession();

    this.serverCapabilities = discoveredCapabilities;
    this._probingCapabilities = shouldProbeCapabilities;

    if (!discoveredCapabilities && !shouldProbeCapabilities) {
      throw new Error("The MCP Server failed to return server capabilities");
    }

    // Build list of operations to perform based on server capabilities.
    // For resumed streamable-http sessions, the MCP SDK skips initialize()
    // when a sessionId already exists, so a fresh Client instance may not have
    // cached server capabilities yet. In that case, probe the list endpoints
    // directly and treat -32601 as capability absence.
    type DiscoveryResult =
      | string
      | undefined
      | Tool[]
      | Resource[]
      | Prompt[]
      | ResourceTemplate[];
    const operations: Promise<DiscoveryResult>[] = [];
    const operationNames: string[] = [];

    // Instructions (always try to fetch if available)
    operations.push(Promise.resolve(this.client.getInstructions()));
    operationNames.push("instructions");

    if (discoveredCapabilities?.tools || shouldProbeCapabilities) {
      operations.push(this.registerTools());
      operationNames.push("tools");
    }

    if (discoveredCapabilities?.resources || shouldProbeCapabilities) {
      operations.push(this.registerResources());
      operationNames.push("resources");
    }

    if (discoveredCapabilities?.prompts || shouldProbeCapabilities) {
      operations.push(this.registerPrompts());
      operationNames.push("prompts");
    }

    if (discoveredCapabilities?.resources || shouldProbeCapabilities) {
      operations.push(this.registerResourceTemplates());
      operationNames.push("resource templates");
    }

    try {
      const results = await Promise.all(operations);
      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const name = operationNames[i];

        switch (name) {
          case "instructions":
            this.instructions = result as string | undefined;
            break;
          case "tools":
            this.tools = result as Tool[];
            break;
          case "resources":
            this.resources = result as Resource[];
            break;
          case "prompts":
            this.prompts = result as Prompt[];
            break;
          case "resource templates":
            this.resourceTemplates = result as ResourceTemplate[];
            break;
        }
      }
    } catch (error) {
      this._onObservabilityEvent.fire({
        type: "mcp:client:discover",
        payload: {
          url: this.url.toString(),
          error: toErrorMessage(error)
        },
        timestamp: Date.now()
      });

      throw error;
    }
  }

  /**
   * Discover server capabilities with timeout and cancellation support.
   * If called while a previous discovery is in-flight, the previous discovery will be aborted.
   *
   * @param options Optional configuration
   * @param options.timeoutMs Timeout in milliseconds (default: 15000)
   * @returns Result indicating success/failure with optional error message
   */
  async discover(
    options: { timeoutMs?: number } = {}
  ): Promise<MCPDiscoveryResult> {
    const { timeoutMs = 15000 } = options;

    // Check if state allows discovery
    if (
      this.connectionState !== MCPConnectionState.CONNECTED &&
      this.connectionState !== MCPConnectionState.READY
    ) {
      this._onObservabilityEvent.fire({
        type: "mcp:client:discover",
        payload: {
          url: this.url.toString(),
          state: this.connectionState
        },
        timestamp: Date.now()
      });
      return {
        success: false,
        reason: "error",
        error: `Discovery skipped - connection in ${this.connectionState} state`
      };
    }

    // Cancel any previous in-flight discovery
    if (this._discoveryAbortController) {
      this._discoveryAbortController.abort();
      this._discoveryAbortController = undefined;
    }

    // Create a new AbortController for this discovery
    const abortController = new AbortController();
    this._discoveryAbortController = abortController;

    this.connectionState = MCPConnectionState.DISCOVERING;

    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
      // Create timeout promise
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`Discovery timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      });

      // Check if aborted before starting
      if (abortController.signal.aborted) {
        throw new Error("Discovery was cancelled");
      }

      // Create an abort promise that rejects when signal fires
      const abortPromise = new Promise<never>((_, reject) => {
        abortController.signal.addEventListener("abort", () => {
          reject(new Error("Discovery was cancelled"));
        });
      });

      await Promise.race([
        this.discoverAndRegister(),
        timeoutPromise,
        abortPromise
      ]);

      // Clear timeout on success
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }

      // Discovery succeeded - transition to ready
      this.connectionState = MCPConnectionState.READY;

      this._onObservabilityEvent.fire({
        type: "mcp:client:discover",
        payload: {
          url: this.url.toString()
        },
        timestamp: Date.now()
      });

      return { success: true };
    } catch (e) {
      // Always clear the timeout
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }

      // Ordinary discovery failures return to CONNECTED so callers can retry.
      // A 401 is different: the live transport has already produced an OAuth
      // authorization URL, so preserve AUTHENTICATING for the manager to
      // persist and expose that continuation.
      this.connectionState = isUnauthorized(e)
        ? MCPConnectionState.AUTHENTICATING
        : MCPConnectionState.CONNECTED;
      this.accessRefused = isAuthorizationRefused(e);

      const error = e instanceof Error ? e.message : String(e);
      // A restored streamable HTTP session rejected with 404 must be
      // initialized again without its persisted session id.
      const staleSession =
        this._probingCapabilities &&
        e instanceof SdkHttpError &&
        e.status === 404;
      return {
        success: false,
        reason: staleSession ? "stale-session" : "error",
        error
      };
    } finally {
      // Clean up the abort controller
      this._discoveryAbortController = undefined;
    }
  }

  /**
   * Cancel any in-flight discovery operation.
   * Called when closing the connection.
   */
  cancelDiscovery(): void {
    if (this._discoveryAbortController) {
      this._discoveryAbortController.abort();
      this._discoveryAbortController = undefined;
    }
  }

  /**
   * Notification handler registration for tools
   * Should only be called if serverCapabilities.tools exists
   */
  async registerTools(): Promise<Tool[]> {
    if (this._probingCapabilities) {
      this.client.setNotificationHandler(
        "notifications/tools/list_changed",
        async () => {
          this.tools = await this.fetchTools();
          this._onListChanged.fire();
        }
      );
    }
    return this.fetchTools();
  }

  /**
   * Notification handler registration for resources
   * Should only be called if serverCapabilities.resources exists
   */
  async registerResources(): Promise<Resource[]> {
    if (this._probingCapabilities) {
      this.client.setNotificationHandler(
        "notifications/resources/list_changed",
        async () => {
          this.resources = await this.fetchResources();
          this._onListChanged.fire();
        }
      );
    }
    return this.fetchResources();
  }

  /**
   * Notification handler registration for prompts
   * Should only be called if serverCapabilities.prompts exists
   */
  async registerPrompts(): Promise<Prompt[]> {
    if (this._probingCapabilities) {
      this.client.setNotificationHandler(
        "notifications/prompts/list_changed",
        async () => {
          this.prompts = await this.fetchPrompts();
          this._onListChanged.fire();
        }
      );
    }
    return this.fetchPrompts();
  }

  async registerResourceTemplates(): Promise<ResourceTemplate[]> {
    return this.fetchResourceTemplates();
  }

  private catalogFetchOptions() {
    return {
      probing: this._probingCapabilities,
      onCapabilityError: this._capabilityErrorHandler.bind(this)
    };
  }

  async fetchTools() {
    return fetchMcpTools(this.client, this.catalogFetchOptions());
  }

  async fetchResources() {
    return fetchMcpResources(this.client, this.catalogFetchOptions());
  }

  async fetchPrompts() {
    return fetchMcpPrompts(this.client, this.catalogFetchOptions());
  }

  async fetchResourceTemplates() {
    return fetchMcpResourceTemplates(this.client, this.catalogFetchOptions());
  }

  /**
   * Handle elicitation request from server.
   *
   * Delegates to the `elicitationHandlers` connection option when provided.
   *
   * @deprecated Overriding or instance-patching this method directly is
   * deprecated — pass the `elicitationHandlers` connection option instead.
   */
  async handleElicitationRequest(
    request: ElicitRequest,
    signal?: AbortSignal
  ): Promise<ElicitResult> {
    const mode = request.params.mode === "url" ? "url" : "form";
    const handler = this.options.elicitationHandlers?.[mode];
    if (handler) {
      const pending = signal ? handler(request, signal) : handler(request);
      return raceWithSignal(pending, signal);
    }
    if (this.options.elicitationHandlers) {
      throw new Error(
        `No MCP ${mode}-mode elicitation handler configured for this connection.`
      );
    }
    throw new Error(
      "Elicitation handler must be implemented for your platform. Provide the MCPClientConnection elicitationHandlers option, or register handlers through the MCP client manager before connecting."
    );
  }

  private isResumedStreamableHttpSession(): boolean {
    return (
      this._transport instanceof StreamableHTTPClientTransport &&
      typeof this._transport.sessionId === "string"
    );
  }

  /**
   * @internal The transport of the open session, if any. Each connect opens
   * a new one, and init() drops it before reconnecting.
   */
  get session(): object | undefined {
    return this._transport;
  }

  get sessionId(): string | undefined {
    if (this._transport instanceof StreamableHTTPClientTransport) {
      return this._transport.sessionId;
    }

    return undefined;
  }

  /** @internal Clear a restored session before reconnecting. */
  clearResumedSession(): void {
    if ("sessionId" in this.options.transport) {
      delete this.options.transport.sessionId;
    }
  }

  get protocolVersion(): string | undefined {
    if (this._transport instanceof StreamableHTTPClientTransport) {
      return this._transport.protocolVersion;
    }

    return undefined;
  }

  get discoverResult(): DiscoverResult | undefined {
    return this.client.getDiscoverResult();
  }

  /** @internal What a tool span records about this connection, read now. */
  get telemetryIdentity(): MCPConnectionIdentity {
    return {
      url: this.url,
      transport:
        this.getTransportName(this._transport) ?? this.options.transport.type,
      protocolVersion:
        this.client.getNegotiatedProtocolVersion() ?? this.protocolVersion,
      sessionId: this.sessionId,
      client: this._info,
      server: this.client.getServerVersion()
    };
  }

  private async openRestoredListSubscription(): Promise<void> {
    const capabilities = this.client.getServerCapabilities();
    const filter = {
      ...(capabilities?.tools?.listChanged && { toolsListChanged: true }),
      ...(capabilities?.prompts?.listChanged && { promptsListChanged: true }),
      ...(capabilities?.resources?.listChanged && {
        resourcesListChanged: true
      })
    };
    if (Object.keys(filter).length === 0) return;

    try {
      this._restoredListSubscription = await this.client.listen(filter);
    } catch (error) {
      // A restored session is still usable when its optional listen stream
      // cannot be reopened. Surface the error without failing the connection.
      this.client.onerror?.(
        error instanceof Error ? error : new Error(String(error))
      );
    }
  }

  private getTransportName(
    transport?:
      | StreamableHTTPClientTransport
      | SSEClientTransport
      | RPCClientTransport
  ): string | undefined {
    if (transport instanceof StreamableHTTPClientTransport) {
      return "streamable-http";
    }

    if (transport instanceof SSEClientTransport) {
      return "sse";
    }

    if (transport instanceof RPCClientTransport) {
      return "rpc";
    }

    return this.lastConnectedTransport;
  }

  async close(): Promise<void> {
    const transport = this._transport;
    this._transport = undefined;
    await this._restoredListSubscription?.close().catch(() => {});
    this._restoredListSubscription = undefined;
    const url = this.url.toString();
    const transportName = this.getTransportName(transport);

    if (
      transport instanceof StreamableHTTPClientTransport &&
      transport.sessionId
    ) {
      try {
        await transport.terminateSession();
      } catch (error) {
        this._onObservabilityEvent.fire({
          type: "mcp:client:close",
          payload: {
            url,
            transport: transportName,
            state: "error",
            error: toErrorMessage(error),
            phase: "terminate-session"
          },
          timestamp: Date.now()
        });
      }
    }

    try {
      await this.client.close();
    } catch (error) {
      this._onObservabilityEvent.fire({
        type: "mcp:client:close",
        payload: {
          url,
          transport: transportName,
          state: "error",
          error: toErrorMessage(error),
          phase: "client-close"
        },
        timestamp: Date.now()
      });
      throw error;
    }

    this._onObservabilityEvent.fire({
      type: "mcp:client:close",
      payload: {
        url,
        transport: transportName,
        state: "closed"
      },
      timestamp: Date.now()
    });
  }

  /**
   * Get the transport for the client
   * @param transportType - The transport type to get
   * @returns The transport for the client
   */
  getTransport(transportType: BaseTransportType) {
    return observeToolCallRequests(this.createTransport(transportType));
  }

  private createTransport(transportType: BaseTransportType) {
    switch (transportType) {
      case "streamable-http":
        return this.withAuthorizationTurns(
          new StreamableHTTPClientTransport(
            this.url,
            this.authorizationTurnOptions(
              withStaticHeaders(
                withUrlPolicy(
                  this.options.transport as StreamableHTTPClientTransportOptions
                )
              )
            )
          )
        );
      case "sse":
        return this.withAuthorizationTurns(
          new SSEClientTransport(
            this.url,
            this.authorizationTurnOptions(
              withStaticHeaders(
                withUrlPolicy(
                  this.options.transport as SSEClientTransportOptions
                )
              )
            )
          )
        );
      case "rpc":
        return new RPCClientTransport(
          this.options.transport as RPCClientTransportOptions
        );
      default:
        throw new Error(`Unsupported transport type: ${transportType}`);
    }
  }

  /**
   * Take an HTTP transport's OAuth flows one at a time: a `401` waits for the
   * authorization an earlier one started, so concurrent requests share one
   * client registration and one pending link.
   */
  /** Transport options whose `fetch` records the token each 401 carried. */
  private authorizationTurnOptions<
    T extends StreamableHTTPClientTransportOptions | SSEClientTransportOptions
  >(options: T): T {
    if (!this.options.transport.authProvider) return options;
    return {
      ...options,
      fetch: this._authorizationTurns.wrapFetch(options.fetch)
    };
  }

  private withAuthorizationTurns<T extends object>(transport: T): T {
    const { authProvider } = this.options.transport;
    if (authProvider) {
      this._authorizationTurns.wrapTransport(transport, authProvider);
    }
    return transport;
  }

  private async tryConnect(
    transportType: TransportType
  ): Promise<MCPClientConnectionResult> {
    const transports: BaseTransportType[] =
      transportType === "auto" ? ["streamable-http", "sse"] : [transportType];

    for (const currentTransportType of transports) {
      const isLastTransport =
        currentTransportType === transports[transports.length - 1];
      const hasFallback =
        transportType === "auto" &&
        currentTransportType === "streamable-http" &&
        !isLastTransport;

      const transport = this.getTransport(currentTransportType);

      try {
        const prior =
          transport instanceof StreamableHTTPClientTransport &&
          transport.sessionId &&
          this.options.discoverResult
            ? { kind: "modern" as const, discover: this.options.discoverResult }
            : undefined;
        await this.client.connect(transport, prior ? { prior } : undefined);
        this._transport = transport;
        this._pendingAuthTransport = undefined;
        if (prior) await this.openRestoredListSubscription();

        return {
          state: MCPConnectionState.CONNECTED,
          transport: currentTransportType
        };
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));

        if (isUnauthorized(error)) {
          this._pendingAuthTransport = transport;
          return {
            state: MCPConnectionState.AUTHENTICATING
          };
        }

        if (isTransportNotImplemented(error) && hasFallback) {
          // Try the next transport
          continue;
        }

        return {
          state: MCPConnectionState.FAILED,
          error
        };
      }
    }

    // Should never reach here
    return {
      state: MCPConnectionState.FAILED,
      error: new Error("No transports available")
    };
  }

  private _capabilityErrorHandler<T>(empty: T, method: string) {
    return (e: { code: number }) => {
      // server is badly behaved and returning invalid capabilities. This commonly occurs for resource templates
      if (e.code === -32601) {
        const url = this.url.toString();
        this._onObservabilityEvent.fire({
          type: "mcp:client:discover",
          payload: {
            url,
            capability: method.split("/")[0],
            error: toErrorMessage(e)
          },
          timestamp: Date.now()
        });
        return empty;
      }
      throw e;
    };
  }
}
