import { Agent, type Connection, type ConnectionContext } from "../../index.ts";
import {
  type AgentMcpOAuthProvider,
  DurableObjectOAuthClientProvider
} from "../../mcp/client/do-oauth-client-provider";
import { MCPAuthorizationRequiredError } from "../../mcp/client/errors";
import type { ServerLanes } from "../../mcp/client/server-lanes";
import {
  ageAuthorizationRounds,
  expireOAuthStates
} from "../shared/mcp-time-travel";

/** Where the OAuth callback sends the browser, by outcome. */
export const OAUTH_SUCCESS_PATH = "/oauth/success";
export const OAUTH_ERROR_PATH = "/oauth/error";

/** What `addMcpServer` produced, in a shape that crosses RPC. */
export type AddServerOutcome =
  | { id: string; state: "ready" }
  | { id: string; state: "authenticating"; authUrl: string }
  | { state: "error"; message: string };

/** What an MCP request produced, in a shape that crosses RPC. */
export type RequestOutcome =
  | { ok: true; text: string }
  | {
      ok: false;
      name: string;
      message: string;
      authorizationRequired: boolean;
      authUrl?: string;
    };

/** A server as `getMcpServers()` reports it to the UI. */
export type ServerView = {
  state: string;
  auth_url: string | null;
  error: string | null;
};

function failure(error: unknown): RequestOutcome {
  const err = error instanceof Error ? error : new Error(String(error));
  return {
    ok: false,
    name: err.name,
    message: err.message,
    authorizationRequired: error instanceof MCPAuthorizationRequiredError,
    authUrl:
      error instanceof MCPAuthorizationRequiredError ? error.authUrl : undefined
  };
}

/** The first text in an MCP result, whatever its shape. */
function firstText(result: unknown): string {
  const record = result as {
    content?: Array<{ text?: string }>;
    contents?: Array<{ text?: string }>;
    messages?: Array<{ content?: { text?: string } }>;
  };
  return (
    record.content?.[0]?.text ??
    record.contents?.[0]?.text ??
    record.messages?.[0]?.content?.text ??
    ""
  );
}

/**
 * An Agent that uses MCP servers the way an application does: `addMcpServer`,
 * `this.mcp` requests, AI SDK tools and `getMcpServers`. Its OAuth callbacks
 * arrive through the worker's `routeAgentRequest`. MCP integration tests drive
 * it over RPC; methods return failures as values, because an Agent method
 * that rejects over RPC also surfaces as an unhandled rejection in the
 * Workers test pool.
 */
export class McpIntegrationAgent extends Agent {
  /** Every state each server was broadcast in since this instance started. */
  readonly #history = new Map<string, ServerView[]>();
  /** While set, the provider's next state check waits for it, as I/O would. */
  private _stateCheckGate: Promise<void> | undefined;
  private _openStateCheck = () => {};
  private _stateChecksWaiting = 0;
  /** Per server, lane work that was queued and has not started yet. */
  readonly #laneWaiting = new Map<string, number>();
  #lanesWatched = false;
  /** Per server, OAuth flows waiting for an earlier flow to finish. */
  readonly #turnsWaiting = new Map<string, number>();

  /**
   * The default provider, except that a state check can be made to wait,
   * like a provider whose storage does I/O (`holdStateCheck`).
   */
  override createMcpOAuthProvider(callbackUrl: string): AgentMcpOAuthProvider {
    const agent = this;
    return new (class extends DurableObjectOAuthClientProvider {
      override async checkState(state: string) {
        const gate = agent._stateCheckGate;
        if (gate) {
          agent._stateCheckGate = undefined;
          agent._stateChecksWaiting += 1;
          await gate;
          agent._stateChecksWaiting -= 1;
        }
        return super.checkState(state);
      }
    })(this.ctx.storage, this.name, callbackUrl);
  }

  /** Make the provider's next state check wait until `releaseStateCheck`. */
  holdStateCheck(): void {
    this._stateCheckGate = new Promise((resolve) => {
      this._openStateCheck = resolve;
    });
  }

  releaseStateCheck(): void {
    this._stateCheckGate = undefined;
    this._openStateCheck();
  }

  stateChecksWaiting(): number {
    return this._stateChecksWaiting;
  }

  /** The manager's per-server lanes, which order connection work. */
  #lanes(): ServerLanes {
    return (this.mcp as unknown as { _lanes: ServerLanes })._lanes;
  }

  /**
   * Count lane work that waits for its turn, so a test can wait until work
   * it started has queued behind other work, instead of sleeping.
   */
  #watchLanes(): void {
    if (this.#lanesWatched) return;
    this.#lanesWatched = true;
    const lanes = this.#lanes();
    const run = lanes.run.bind(lanes);
    const waiting = this.#laneWaiting;
    lanes.run = <T>(serverId: string, work: () => Promise<T>) => {
      let started = false;
      waiting.set(serverId, (waiting.get(serverId) ?? 0) + 1);
      const begin = () => {
        if (started) return;
        started = true;
        waiting.set(serverId, (waiting.get(serverId) ?? 1) - 1);
      };
      const result = run(serverId, () => {
        begin();
        return work();
      });
      // Cancelled work never starts.
      result.then(begin, begin);
      return result;
    };
  }

  /**
   * Count OAuth flows (refreshes, code exchanges) that wait for an earlier
   * flow on `serverId`'s current connection. Call before starting them.
   */
  watchAuthorizationTurns(serverId: string): void {
    type Turns = { run<T>(flow: () => Promise<T>): Promise<T> };
    const connection = this.mcp.mcpConnections[serverId] as unknown as
      | { _authorizationTurns: Turns }
      | undefined;
    if (!connection) throw new Error(`No connection for ${serverId}`);
    const turns = connection._authorizationTurns;
    const run = turns.run.bind(turns);
    const waiting = this.#turnsWaiting;
    waiting.set(serverId, 0);
    turns.run = <T>(flow: () => Promise<T>) => {
      waiting.set(serverId, (waiting.get(serverId) ?? 0) + 1);
      return run(() => {
        waiting.set(serverId, (waiting.get(serverId) ?? 1) - 1);
        return flow();
      });
    };
  }

  /** OAuth flows on `serverId` that wait for an earlier one to finish. */
  authorizationTurnsWaiting(serverId: string): number {
    return this.#turnsWaiting.get(serverId) ?? 0;
  }

  /** Lane work for `serverId` that is queued and has not started. */
  laneWaiting(serverId: string): number {
    return this.#laneWaiting.get(serverId) ?? 0;
  }

  /** Resolve once no server has lane work queued or running. */
  async lanesIdle(): Promise<void> {
    while (true) {
      const pending = this.#lanes().pending();
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  async onStart(): Promise<void> {
    this.#watchLanes();
    this.mcp.configureOAuthCallback({
      successRedirect: OAUTH_SUCCESS_PATH,
      errorRedirect: OAUTH_ERROR_PATH
    });
    this.mcp.onServerStateChanged(() => {
      for (const id of this.serverIds()) {
        const view = this.server(id);
        if (!view) continue;
        const seen = this.#history.get(id) ?? [];
        seen.push(view);
        this.#history.set(id, seen);
      }
    });
  }

  /** A browser that connects with `?readonly=true` is a view-only viewer. */
  override shouldConnectionBeReadonly(
    _connection: Connection,
    ctx: ConnectionContext
  ): boolean {
    return new URL(ctx.request.url).searchParams.get("readonly") === "true";
  }

  /** Make a connected browser writable, or readonly again. */
  setReadonly(connectionId: string, readonly: boolean): boolean {
    const connection = this.getConnection(connectionId);
    if (!connection) return false;
    this.setConnectionReadonly(connection, readonly);
    return true;
  }

  /** `connectServer` on a sub-agent of this agent. */
  async childConnectServer(
    child: string,
    url: string,
    options: { callbackHost?: string }
  ): Promise<AddServerOutcome> {
    const agent = await this.subAgent(McpIntegrationAgent, child);
    return agent.connectServer(url, options);
  }

  /** Configure elicitation handlers, as an app's onStart does. */
  configureElicitation(): void {
    this.mcp.configureElicitationHandlers({
      form: async () => ({ action: "cancel" })
    });
  }

  /** The OAuth storage keys the default provider holds for a server. */
  async oauthKeys(serverId: string): Promise<string[]> {
    const keys = await this.ctx.storage.list({
      prefix: `/${this.name}/${serverId}/`
    });
    return [...keys.keys()];
  }

  /** The elicitation capability a server's connection advertises. */
  advertisedElicitation(serverId: string): unknown {
    const client = this.mcp.mcpConnections[serverId]?.client as unknown as
      | { _capabilities?: { elicitation?: unknown } }
      | undefined;
    return client?._capabilities?.elicitation ?? null;
  }

  /** The OAuth storage the default provider holds for a server, by key. */
  async oauthStorage(serverId: string): Promise<Record<string, unknown>> {
    const entries = await this.ctx.storage.list({
      prefix: `/${this.name}/${serverId}/`
    });
    return Object.fromEntries(entries);
  }

  /** Every state a server was broadcast in, as a UI listening saw it. */
  serverHistory(serverId: string): ServerView[] {
    return this.#history.get(serverId) ?? [];
  }

  /** Add an MCP server with a single quick attempt per connect. */
  async connectServer(
    url: string,
    options: {
      /** Without one, the agent has no way to ask the user to authorize. */
      callbackHost?: string;
      agentsPrefix?: string;
      id?: string;
      name?: string;
      transport?: "auto" | "streamable-http" | "sse";
      headers?: Record<string, string>;
      /** Quick connect attempts; one by default. */
      maxAttempts?: number;
    }
  ): Promise<AddServerOutcome> {
    try {
      const result = await this.addMcpServer(options.name ?? "files", url, {
        callbackHost: options.callbackHost,
        agentsPrefix: options.agentsPrefix,
        id: options.id,
        retry: { maxAttempts: options.maxAttempts ?? 1 },
        transport: {
          type: options.transport ?? "auto",
          headers: options.headers
        }
      });
      return result.state === "authenticating"
        ? { id: result.id, state: "authenticating", authUrl: result.authUrl }
        : { id: result.id, state: "ready" };
    } catch (error) {
      return {
        state: "error",
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /** `reconnectMcpServer`, as a "Reconnect" button calls it. */
  async reconnect(serverId: string): Promise<AddServerOutcome> {
    try {
      const result = await this.reconnectMcpServer(serverId);
      return result.state === "authenticating"
        ? { id: result.id, state: "authenticating", authUrl: result.authUrl }
        : { id: result.id, state: "ready" };
    } catch (error) {
      return {
        state: "error",
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /** `MCPClientManager.connectToServer`, the manager's own connect. */
  async connectNow(
    serverId: string
  ): Promise<{ state: string; error?: string }> {
    try {
      const result = await this.mcp.connectToServer(serverId);
      return result.state === "failed"
        ? { state: result.state, error: result.error }
        : { state: result.state };
    } catch (error) {
      return {
        state: "rejected",
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /** The deprecated `MCPClientManager.connect`, as RPC servers still use. */
  async connectLegacy(url: string, id: string): Promise<string> {
    try {
      await this.mcp.connect(url, {
        reconnect: { id },
        transport: { type: "streamable-http" }
      });
      return "connected";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async callServerTool(
    serverId: string,
    name: string
  ): Promise<RequestOutcome> {
    try {
      const result = await this.mcp.callTool({ serverId, name, arguments: {} });
      return { ok: true, text: firstText(result) };
    } catch (error) {
      return failure(error);
    }
  }

  async readServerResource(
    serverId: string,
    uri: string
  ): Promise<RequestOutcome> {
    try {
      return {
        ok: true,
        text: firstText(await this.mcp.readResource({ serverId, uri }, {}))
      };
    } catch (error) {
      return failure(error);
    }
  }

  async getServerPrompt(
    serverId: string,
    name: string
  ): Promise<RequestOutcome> {
    try {
      return {
        ok: true,
        text: firstText(await this.mcp.getPrompt({ serverId, name }, {}))
      };
    } catch (error) {
      return failure(error);
    }
  }

  /** Run a server's tool the way the AI SDK does, through `getAITools()`. */
  async executeAITool(serverId: string, name: string): Promise<RequestOutcome> {
    const key = Object.keys(this.mcp.getAITools()).find(
      (candidate) =>
        candidate.endsWith(`_${name}`) &&
        candidate.includes(serverId.replace(/-/g, ""))
    );
    const tool = key ? this.mcp.getAITools()[key] : undefined;
    if (!tool?.execute) {
      return failure(new Error(`No AI tool ${name} for ${serverId}`));
    }
    try {
      const result = await tool.execute(
        {},
        { toolCallId: crypto.randomUUID(), messages: [] }
      );
      return { ok: true, text: firstText(result) };
    } catch (error) {
      return failure(error);
    }
  }

  /** The server as the UI sees it. */
  server(serverId: string): ServerView | undefined {
    const server = this.getMcpServers().servers[serverId];
    return server
      ? { state: server.state, auth_url: server.auth_url, error: server.error }
      : undefined;
  }

  serverIds(): string[] {
    return Object.keys(this.getMcpServers().servers);
  }

  toolNames(): string[] {
    return this.mcp.listTools().map((tool) => tool.name);
  }

  /** Wait for connection work started by callbacks and restores. */
  settle(): Promise<void> {
    return this.mcp.waitForConnections();
  }

  /** `MCPClientManager.closeConnection`: the server stays stored. */
  closeNow(serverId: string): Promise<void> {
    return this.mcp.closeConnection(serverId);
  }

  remove(serverId: string): Promise<void> {
    return this.removeMcpServer(serverId);
  }

  /**
   * Reset the object the way the runtime does when it tears one down: memory
   * is gone, storage stays, and the next call starts a fresh instance.
   */
  restart(): void {
    this.ctx.abort("restarted by test");
  }

  ageAuthorizationRounds(serverId: string, ms: number): void {
    ageAuthorizationRounds(this.ctx.storage, serverId, ms);
  }

  expireOAuthStates(): Promise<void> {
    return expireOAuthStates(this.ctx.storage);
  }
}
