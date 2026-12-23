import { Agent } from "../../index.ts";
import type { Connection, WSMessage } from "../../index.ts";
import { Streams } from "../../streams/index.ts";
import { declareEventLog } from "../../websockets/websockets.ts";
import type { WebSockets } from "../../websockets/websockets.ts";

// ── SubAgent: an event log inside a facet ──────────────────────────
// The log's stream lives in the facet's own SQLite; its followers
// connect through the root's `/sub/` route.

export class EventLogSubAgent extends Agent {
  readonly streams = new Streams();
  readonly feed = declareEventLog<unknown>(
    // SAFETY: tests reach Agent's private WebSockets capability to declare a
    // log on it; there is no public Agent API for event logs yet.
    (this as unknown as { _webSockets: WebSockets })._webSockets,
    "feed",
    {
      streams: this.streams,
      retention: { maxEvents: 5 },
      batching: { maxEvents: 3, maxDelayMs: 60_000 }
    }
  );
  #batch: ReturnType<typeof this.feed.batch> | undefined;

  constructor(...args: ConstructorParameters<typeof Agent>) {
    super(...args);
    this.lifecycle.use(this.streams);
  }

  /** `publish:<data>` and `append:<data>` from a follower's own socket. */
  override onMessage(_connection: Connection, message: WSMessage): void {
    if (typeof message !== "string") return;
    if (message.startsWith("publish:")) this.feed.publish(message.slice(8));
    if (message.startsWith("append:")) {
      this.#batch ??= this.feed.batch();
      this.#batch.append(message.slice(7));
    }
  }

  /** Ids of the facet's (bridged) connections. */
  connectionIds(): string[] {
    return [...this.getConnections()].map((connection) => connection.id);
  }

  publish(data: string): number {
    return this.feed.publish(data);
  }

  /**
   * Hand the facet a relayed frame of socket `id` whose copy of the root's
   * state still follows `feed`: one the root sent before this facet's
   * unsubscribe reached it, arriving after that write was done.
   *
   * @returns Whether the socket follows `feed` afterwards.
   */
  async relayOlderRootState(id: string): Promise<boolean> {
    // SAFETY: a test drives the facet's relay entry directly, to order it
    // after the write; a root cannot be made to send an old copy on demand.
    const agents = (
      this as unknown as {
        _dynamicAgents: {
          connectionWritesSettled(id: string): Promise<void>;
          getRawConnectionState(connection: Connection): unknown;
          createBridgeConnection(meta: {
            id: string;
            uri: string | null;
            tags: string[];
            state: unknown;
          }): Connection;
        };
      }
    )._dynamicAgents;
    const connection = this.getConnection(id);
    if (!connection) throw new Error(`no connection ${id}`);
    await agents.connectionWritesSettled(id);
    const ours = agents.getRawConnectionState(connection);
    agents.createBridgeConnection({
      id,
      uri: connection.uri,
      tags: [...connection.tags],
      state: { ...(ours as Record<string, unknown>), _cf_logs: ["feed"] }
    });
    return this.feed.followerIds().includes(id);
  }

  /**
   * Set socket `id`'s state to `next`, wait until the write reached the
   * root, then hand the facet a relayed frame whose copy of the root's
   * state is `older` (one the root sent before the write reached it).
   *
   * @returns The socket's state afterwards.
   */
  async setStateThenRelayOlder(
    id: string,
    next: unknown,
    older: unknown
  ): Promise<unknown> {
    // SAFETY: as in `relayOlderRootState`.
    const agents = (
      this as unknown as {
        _dynamicAgents: {
          connectionWritesSettled(id: string): Promise<void>;
          createBridgeConnection(meta: {
            id: string;
            uri: string | null;
            tags: string[];
            state: unknown;
          }): Connection;
        };
      }
    )._dynamicAgents;
    const connection = this.getConnection(id);
    if (!connection) throw new Error(`no connection ${id}`);
    connection.setState(next);
    await agents.connectionWritesSettled(id);
    agents.createBridgeConnection({
      id,
      uri: connection.uri,
      tags: [...connection.tags],
      state: older
    });
    return this.getConnection(id)?.state;
  }

  head(): { epoch: string; seq: number } {
    return this.feed.head;
  }

  /** Drop the facet's in-memory bridged connections and reload them from the root, as a wake does. */
  async rehydrateConnections(): Promise<void> {
    (
      this as unknown as {
        _dynamicAgents: { clearVirtualConnections(): void };
      }
    )._dynamicAgents.clearVirtualConnections();
    await this._cf_hydrateSubAgentConnectionsFromRoot();
  }

  rows(): { seq_from: number; seq_to: number }[] {
    return this.ctx.storage.sql
      .exec<{ seq_from: number; seq_to: number }>(
        `SELECT seq_from, seq_to FROM cf_agents_stream_blocks
         WHERE stream_id = 'log:feed' ORDER BY block`
      )
      .toArray();
  }
}

/**
 * A root that declares a log of the same name as its facet's, so a test
 * can tell whose log a facet socket's frame reached.
 */
export class EventLogFacetParent extends Agent {
  readonly streams = new Streams();
  readonly feed = declareEventLog<unknown>(
    // SAFETY: as above.
    (this as unknown as { _webSockets: WebSockets })._webSockets,
    "feed",
    { streams: this.streams }
  );

  constructor(...args: ConstructorParameters<typeof Agent>) {
    super(...args);
    this.lifecycle.use(this.streams);
  }

  /** How many sockets the root still holds, sub-agent ones included. */
  rootSocketCount(): number {
    return this.ctx.getWebSockets().length;
  }

  publishRoot(data: string): number {
    return this.feed.publish(data);
  }

  async publishChild(child: string, data: string): Promise<number> {
    return (await this.subAgent(EventLogSubAgent, child)).publish(data);
  }
}
