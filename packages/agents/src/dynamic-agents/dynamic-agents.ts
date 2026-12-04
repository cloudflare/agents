import { AsyncLocalStorage } from "node:async_hooks";
import {
  registerUnlistedSockets,
  takeDeliveryReport
} from "./unlisted-sockets";
import {
  CF_EVENT_LOGS_KEY,
  ensureConnectionWrapped,
  setConnectionFlag,
  setConnectionFlagWriter,
  withoutEventLogFlag,
  getConnectionRawState,
  setConnectionProtocolEnabled
} from "../websockets/connection-flags";
import {
  forgetFacetWakes,
  type Connection,
  type LifecycleRouteEnvelope,
  type WSMessage
} from "../lifecycle/durable-object-lifecycle";
import {
  LifecycleCapability,
  type LifecycleRouteAddress
} from "../lifecycle/capability";
import {
  SUB_PREFIX,
  parseSubAgentPath,
  type AgentPathStep
} from "../sub-routing";
import { camelCaseToKebabCase, isInternalJsStubProp } from "../utils";
import {
  agentPathKey,
  isValidParentPath,
  SUB_AGENT_IDENTITY_VERSION_PATH_V2
} from "./identity";
import { DynamicAgentRegistry } from "./registry";
import {
  DynamicAgentConnectionBridge,
  RootDynamicAgentConnectionBridge,
  dynamicAgentRpcReplyContext,
  type DynamicAgentRpcReplyInvocationContext
} from "./bridges";
import type { DynamicAgentHostPort } from "./host";
import {
  isStaleRootChannelError,
  markLiveRoot,
  RootFacetChannel
} from "./root-channel";
import type {
  DynamicAgentBridgeInvocationContext,
  DynamicAgentConnectionBridgeLike,
  DynamicAgentConnectionMeta,
  DynamicAgentConnectionOperationName,
  DynamicAgentPathInvokeEndpoint,
  DynamicAgentWebSocketEndpoint,
  FacetCapableCtx,
  RootFacetRpcSurface,
  StoredDynamicAgentConnection
} from "./types";
import { FACET_FLAG_KEY } from "./facet-flag";
/**
 * Internal key used to remember the outer `/sub/...` URL for a
 * WebSocket accepted by the parent on behalf of a child facet.
 * Hibernated events then wake the parent, which forwards frames to
 * the child over serializable RPC while keeping native WebSocket I/O
 * parent-owned.
 *
 * Storage-frozen — never rename.
 */
export const CF_SUB_AGENT_OUTER_URL_KEY = "_cf_subAgentOuterUrl";
export const CF_SUB_AGENT_TAGS_KEY = "_cf_subAgentTags";
/**
 * When a sub-agent's socket became a recipient of its broadcasts (ms): the
 * root stamps it when it accepts the socket, and the sub-agent stamps it
 * again when it takes the socket's connect in, since the root sends it no
 * broadcast before that. A facet compares it with when it broadcast a frame
 * during its start, before it knew its sockets, to tell whether the socket
 * got that frame.
 * Storage-frozen — never rename.
 */
export const CF_SUB_AGENT_ACCEPTED_AT_KEY = "_cf_subAgentAcceptedAt";

/** When the root accepted `connection`, if it was routed to a sub-agent. */
export function connectionAcceptedAt(
  connection: Connection
): number | undefined {
  const raw = getConnectionRawState(connection);
  const flag = raw?.[CF_SUB_AGENT_ACCEPTED_AT_KEY];
  if (typeof flag === "number") return flag;
  const own = (connection as { acceptedAt?: unknown }).acceptedAt;
  return typeof own === "number" ? own : undefined;
}
/**
 * Set on a socket closed because its sub-agent was deleted. Its late
 * message/close events are dropped, so they can't reach a same-name
 * replacement created after the delete. Storage-frozen — never rename.
 */
export const CF_SUB_AGENT_DELETED_KEY = "_cf_subAgentDeleted";

/** Consecutive sends queued for one sub-agent connection. */
type PendingConnectionSends = {
  messages: Array<string | ArrayBuffer | ArrayBufferView>;
  size: number;
};

/**
 * A batch takes no send that would grow it past this size (string length or
 * byte length), so one root call stays far below the RPC message size limit.
 * A larger send goes alone, as it did before batching.
 */
const MAX_CONNECTION_SEND_BATCH_SIZE = 1_000_000;

function connectionSendSize(
  message: string | ArrayBuffer | ArrayBufferView
): number {
  return typeof message === "string" ? message.length : message.byteLength;
}

/** Wire-frozen internal header carrying the outer URL on WS upgrades. */
export const SUB_AGENT_OUTER_URL_HEADER = "x-cf-agents-subagent-url";

/**
 * The close frame a rejected sub-agent WebSocket receives in place of the
 * `onBeforeSubAgent` response, which a browser cannot read from a failed
 * handshake. A 4xx closes with `4000 + status`, which clients treat as
 * final; anything else closes with 1011 so the client retries.
 */
export function subAgentRejectionClose(response: Response): {
  code: number;
  reason: string;
} {
  const { status } = response;
  const code = status >= 400 && status < 500 ? 4000 + status : 1011;
  return { code, reason: `Sub-agent connection rejected (${status})` };
}

/**
 * Upgrade a rejected sub-agent WebSocket only to close it, so the client
 * sees a close frame instead of a failed handshake that reconnects forever.
 */
export function rejectSubAgentWebSocket(response: Response): Response {
  const { code, reason } = subAgentRejectionClose(response);
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

/** A facet's stored copy of its root's jurisdiction. */
const ROOT_JURISDICTION_KEY = "cf_agents_root_jurisdiction";

/**
 * How long a facet keeps the channel its root handed it after it was last
 * handed or used. Long enough for the calls a root makes right after it
 * starts a sub-agent; short, since both objects stay in memory meanwhile.
 */
const ROOT_CHANNEL_IDLE_MS = 2_000;

/**
 * The facet-backed dynamic-agent machinery, extracted from the Agent
 * class. One instance per Agent, installed as a Lifecycle capability
 * (`capabilityId: "dynamic-agents"`); the host port documents exactly
 * which Agent internals it touches.
 *
 * The capability claims no runner hooks — four integration points are
 * deliberately wired directly through the Agent composition root
 * instead, because the runner's dispatch contract cannot express them:
 * the `/sub/` upgrade path rewrites the request and *continues* into
 * `lifecycle.fetch` (onRequest can only claim), forwarded WS frames run
 * inside the host's onMessage wrapper *after* the WebSockets capability
 * has claimed the wake, this module *implements* the lifecycle route
 * transport rather than consuming it, and facet-context restore has
 * load-bearing startup ordering inside the host's startup span.
 *
 * Nothing here renames any wire- or storage-visible identifier: the
 * `_cf_*` RPC method names and route key formats are frozen.
 *
 * @internal
 */
export class DynamicAgentsInternal extends LifecycleCapability {
  #host: DynamicAgentHostPort;

  /** The parent-side registry of spawned dynamic agents. */
  readonly registry: DynamicAgentRegistry;

  /** Per-frame bridge context while a forwarded WS event runs in a facet. */
  #bridgeContext = new AsyncLocalStorage<DynamicAgentBridgeInvocationContext>();

  /**
   * Facet-side virtual connections: real WebSockets owned by the ROOT
   * DO, mirrored here as `Connection`-shaped objects whose operations
   * route back through the live frame bridge or the root over RPC.
   */
  #virtualConnections = new Map<string, StoredDynamicAgentConnection>();

  /**
   * Whether `#virtualConnections` has been seeded from the root's sockets
   * since this instance started. Until then the mirror can miss hibernated
   * root sockets, so it cannot prove a broadcast has no recipients.
   */
  #virtualConnectionsHydrated = false;
  #virtualConnectionsHydration?: Promise<void>;

  /** Per-connection operation queues (send/setState/close ordering). */
  #connectionOperationTails = new Map<string, Promise<void>>();
  /** State writes of a virtual connection still on their way to the root. */
  #pendingStateWrites = new Map<string, number>();
  /**
   * Sockets addressed to this facet whose state it wrote. Only that facet
   * writes a socket's user state, so its copy is the newest from then on,
   * for the same reason as {@link #ownFlags}. A facet a socket only passes
   * through keeps the root's copy once its own write has landed.
   */
  #ownStates = new Set<string>();
  /**
   * Sockets whose event-log flag this facet wrote. Only the facet a socket
   * is addressed to writes that flag, so its copy is the newest from then
   * on: a frame the root sent before the write reached it carries an older
   * one, and can arrive after the write is done.
   */
  #ownFlags = new Set<string>();

  /**
   * The newest queued send batch per connection, while it can still take
   * sends: it has not started and nothing was queued behind it.
   */
  #openConnectionSendBatches = new Map<string, PendingConnectionSends>();

  /** One-way barrier so facet broadcasts wait for older queued operations. */
  #broadcastOperationTail?: Promise<void>;
  /**
   * A broadcast that waits for older operations and goes to the root over
   * a call of its own. A later send waits for it (#2055): it would
   * otherwise queue behind the same older operation and reach the root
   * first.
   */
  #queuedBroadcastTail?: Promise<void>;
  /**
   * The sockets whose connect this sub-agent is handling and has not taken
   * in yet (its tags are being read): a broadcast made now leaves them out.
   */
  readonly #connecting = new Set<string>();
  /** How many connects this sub-agent has taken in, in this isolate. */
  #takeIns = 0;
  /** By socket: its place in that count, while the socket is open. */
  readonly #takenInOrder = new Map<string, number>();
  /**
   * By socket: the last queued broadcast the socket is a recipient of. A
   * send to a socket waits for that one only: a broadcast it is left out of
   * (it was taken in after the broadcast was made, or is named in its
   * `without`) cannot reach it out of order, so a socket that connects
   * while a long reply streams does not wait behind the reply's backlog.
   */
  readonly #queuedBroadcastFor = new Map<
    string,
    { completion: Promise<void>; settled: boolean }
  >();

  /**
   * The channel to the root: at the root, the one it hands its facets; in
   * a facet, the one its parent handed down at the latest init. Calls
   * through it do not loop back into the runtime as a root stub does.
   */
  #rootChannel?: RootFacetRpcSurface;

  /** In a facet: the jurisdiction its root was addressed in, if any. */
  #rootJurisdiction?: string;

  /** In a facet: the jurisdiction its root was addressed in, if any. */
  get rootJurisdiction(): string | undefined {
    return this.#rootJurisdiction;
  }

  constructor(host: DynamicAgentHostPort) {
    super("dynamic-agents");
    registerUnlistedSockets(host, () => this.broadcastsToUnlistedSockets);
    this.#host = host;
    // The newest instance of this object in the isolate; a channel an older
    // instance handed out stops working.
    markLiveRoot(host.ctx.id.toString(), host);
    this.registry = new DynamicAgentRegistry({
      sql: host.sql.bind(host),
      execRawSql: (sql) => void host.ctx.storage.sql.exec(sql)
    });
  }

  lifecycleRouteAddress(): LifecycleRouteAddress | undefined {
    if (!this.#host._isFacet) return undefined;
    const key = agentPathKey(this.#host.selfPath);
    return key ? { key, data: JSON.stringify(this.#host.selfPath) } : undefined;
  }

  async routeLifecycleToRoot(
    envelope: LifecycleRouteEnvelope
  ): Promise<unknown> {
    if (!this.#host._isFacet) return this.#host.lifecycle.route(envelope);
    return (await this.rootAlarmOwner())._cf_routeLifecycle(
      undefined,
      envelope
    );
  }

  async routeLifecycleToTarget(
    target: LifecycleRouteAddress,
    envelope: LifecycleRouteEnvelope
  ): Promise<unknown> {
    let targetPath: AgentPathStep[];
    try {
      targetPath = JSON.parse(target.data) as AgentPathStep[];
    } catch {
      throw new Error("Lifecycle route target is not a valid Agent path");
    }

    const selfPath = this.#host.selfPath;
    if (!this.#host._isSameAgentPathPrefix(selfPath, targetPath)) {
      throw new Error(
        `Lifecycle route does not descend from ${JSON.stringify(selfPath)}.`
      );
    }
    if (selfPath.length === targetPath.length) {
      return this.#host.lifecycle.route(envelope);
    }

    const next = targetPath[selfPath.length];
    if (!this.#host.hasSubAgent(next.className, next.name)) {
      const stalePath = targetPath.slice(0, selfPath.length + 1);
      if (this.#host._isFacet) {
        await (await this.rootAlarmOwner())._cf_cleanupFacetPrefix(stalePath);
      } else {
        await this.cleanupPrefix(stalePath);
      }
      return false;
    }

    const child = await this.#host._cf_resolveSubAgent(
      next.className,
      next.name
    );
    return (
      child as unknown as {
        _cf_routeLifecycle(
          target: LifecycleRouteAddress,
          envelope: LifecycleRouteEnvelope
        ): Promise<unknown>;
      }
    )._cf_routeLifecycle(target, envelope);
  }

  /** Body of the single native-RPC aperture for routed Lifecycle capabilities. */
  routeLifecycle(
    target: LifecycleRouteAddress | undefined,
    envelope: LifecycleRouteEnvelope
  ): Promise<unknown> {
    return target
      ? this.routeLifecycleToTarget(target, envelope)
      : this.#host.lifecycle.route(envelope);
  }

  /**
   * What this agent hands a child facet as its channel to the root: a root
   * its own, a facet the one it was handed.
   */
  /** The direct children this root has handed their sockets in this isolate. */
  readonly #metasGiven = new Set<string>();

  /**
   * At a root: the sockets addressed to a direct child, read here, where
   * they are held, and handed to the child with its init, so that a child's
   * start makes no call back into the root (each such call is a new
   * request on the root, one hop deeper: a root that wakes many children
   * in one invocation ran out of subrequest depth). Once per child in this
   * isolate: a child that is already up has them. A child of a sub-agent
   * gets none and reads the root itself.
   */
  async #metasForChild(
    className: string,
    name: string
  ): Promise<DynamicAgentConnectionMeta[] | undefined> {
    if (this.#host._isFacet) return undefined;
    if (this.#metasGiven.has(`${className}\0${name}`)) return undefined;
    return this.connectionMetas([...this.#host.selfPath, { className, name }]);
  }

  #channelForChildren(): RootFacetRpcSurface | undefined {
    if (this.#host._isFacet) {
      // Handing it on is a use of it: a facet that goes on starting
      // sub-agents of its own keeps it while it does.
      this.#holdRootChannel();
      return this.#rootChannel;
    }
    this.#rootChannel ??= new RootFacetChannel(
      this.#host as unknown as RootFacetRpcSurface,
      this.#host.ctx.id.toString(),
      (body) => this.#host._runFacetInitInvocation(body)
    );
    return this.#rootChannel;
  }

  /** Calls to the root through the channel that have not returned. */
  #rootChannelCalls = 0;
  #rootChannelTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Keep the channel a facet was handed for a moment longer. A facet that
   * holds it holds a live call path into its root, and neither object can
   * leave memory while it does: so it is let go once the facet has been
   * quiet, and the calls after that go through a stub of the root. The
   * root hands a new one the next time it starts this facet.
   */
  #holdRootChannel(): void {
    if (!this.#host._isFacet || !this.#rootChannel) return;
    if (this.#rootChannelTimer !== undefined) {
      clearTimeout(this.#rootChannelTimer);
    }
    this.#rootChannelTimer = setTimeout(() => {
      this.#rootChannelTimer = undefined;
      if (this.#rootChannelCalls > 0) this.#holdRootChannel();
      else this.#releaseRootChannel();
    }, ROOT_CHANNEL_IDLE_MS);
  }

  /** Let go of the channel a facet was handed: its calls go through a stub. */
  #releaseRootChannel(): void {
    if (!this.#host._isFacet) return;
    const channel = this.#rootChannel as
      | (RootFacetRpcSurface & { [Symbol.dispose]?: () => void })
      | undefined;
    this.#rootChannel = undefined;
    if (this.#rootChannelTimer !== undefined) {
      clearTimeout(this.#rootChannelTimer);
      this.#rootChannelTimer = undefined;
    }
    try {
      channel?.[Symbol.dispose]?.();
    } catch {
      // Already gone with the root that handed it.
    }
  }

  /** @internal Whether this facet holds a channel to its root now. */
  holdsRootChannel(): boolean {
    return this.#host._isFacet && this.#rootChannel !== undefined;
  }

  async rootAlarmOwner(): Promise<RootFacetRpcSurface> {
    if (!this.#host._isFacet || !this.#rootChannel) return this.rootStub();
    // Each call takes the channel current when it is made: an init between
    // two calls of one caller (a nested delete) replaces and disposes the
    // old one. A channel from a root instance that has since been replaced
    // refuses the call before running it; the call is made through a stub
    // instead, and the channel dropped until the next init. Any other
    // failure is the call's own.
    type Call = (...args: unknown[]) => Promise<unknown>;
    const byName = (target: unknown, name: string) =>
      (target as Record<string, Call>)[name];
    return new Proxy({} as RootFacetRpcSurface, {
      get: (_target, prop) => {
        if (typeof prop !== "string" || !prop.startsWith("_cf_")) {
          return undefined;
        }
        return async (...args: unknown[]) => {
          const channel = this.#rootChannel;
          if (!channel) return byName(this.rootStub(), prop)(...args);
          this.#rootChannelCalls += 1;
          try {
            return await byName(channel, prop)(...args);
          } catch (error) {
            if (!isStaleRootChannelError(error)) throw error;
            if (this.#rootChannel === channel) this.#releaseRootChannel();
            return byName(this.rootStub(), prop)(...args);
          } finally {
            this.#rootChannelCalls -= 1;
            this.#holdRootChannel();
          }
        };
      }
    });
  }

  /**
   * A stub of the root, for a call that may end the calling facet (its own
   * destroy): measured in the test runtime, a facet deleted while its call
   * through the channel is open takes the whole process down.
   */
  rootStub(): RootFacetRpcSurface {
    const root = this.#host._parentPath[0];
    if (!root) {
      throw new Error("Facet routing requires a root parent.");
    }

    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    const binding = ctx.exports?.[root.className] as
      | DurableObjectNamespace
      | undefined;
    if (!binding) {
      throw new Error(
        `Unable to resolve root "${root.className}" for facet routing.`
      );
    }

    // Every root endpoint on this surface starts the root's lifecycle itself,
    // so a plain stub is enough. `getAgentByName()` would spend an extra
    // `__unsafe_ensureInitialized` round trip on every broadcast and send.
    const namespace = this.#inRootJurisdiction(binding);
    return namespace.get(
      namespace.idFromName(root.name)
    ) as unknown as RootFacetRpcSurface;
  }

  /**
   * The root's namespace in the root's jurisdiction: the same name outside
   * it is another Durable Object (#2470).
   */
  #inRootJurisdiction(binding: DurableObjectNamespace): DurableObjectNamespace {
    const jurisdiction = this.#rootJurisdiction;
    return jurisdiction
      ? binding.jurisdiction(jurisdiction as DurableObjectJurisdiction)
      : binding;
  }

  /** What this agent hands a child facet as its root's jurisdiction. */
  #jurisdictionForChildren(): string | undefined {
    return this.#host._isFacet
      ? this.#rootJurisdiction
      : this.#host.ctx.id.jurisdiction;
  }

  rootResolvesToSelf(): boolean {
    const root = this.#host._parentPath[0];
    if (!root) return false;

    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    const binding = ctx.exports?.[root.className] as
      | DurableObjectNamespace
      | undefined;
    if (!binding?.idFromName) return false;

    return this.#inRootJurisdiction(binding)
      .idFromName(root.name)
      .equals(this.#host.ctx.id);
  }

  /**
   * Clean root-owned bookkeeping for a sub-tree of facets: the root's
   * facet wakes for it, and rows an earlier release kept for it on the root.
   */
  async cleanupPrefix(ownerPath: ReadonlyArray<AgentPathStep>): Promise<void> {
    const prefix = agentPathKey(ownerPath);
    if (prefix) {
      await forgetFacetWakes(this.#host.lifecycle, prefix);
    }
  }

  /**
   * Invoke an RPC method on the host Agent or a descendant facet
   * identified by a root-first path. Used by AgentWorkflow to route
   * callbacks and `this.agent` calls back to the exact sub-agent that
   * started a workflow.
   */
  async invokeAgentPath(
    targetPath: ReadonlyArray<AgentPathStep>,
    method: string,
    args: unknown[]
  ): Promise<unknown> {
    await this.#host.__unsafe_ensureInitialized();

    const selfPath = this.#host.selfPath;
    if (!this.#host._isSameAgentPathPrefix(selfPath, targetPath)) {
      throw new Error(
        `Workflow origin path does not descend from ${JSON.stringify(selfPath)}.`
      );
    }

    if (selfPath.length === targetPath.length) {
      // Match real DO-stub RPC semantics: refuse JS-internal probes
      // (`constructor`, `toString`, symbol keys, thenable checks, …) and
      // anything inherited from `Object.prototype` so a facet-origin workflow
      // cannot reach a method surface a top-level workflow's stub would deny.
      // The framework's own `_workflow_*` / `_cf_*` RPC methods and any
      // user-defined Agent methods live on the subclass prototype, not
      // `Object.prototype`, so they remain callable.
      const target = this.#host as unknown as Record<string, unknown>;
      const fn = target[method];
      if (
        isInternalJsStubProp(method) ||
        method in Object.prototype ||
        typeof fn !== "function"
      ) {
        throw new Error(
          `Workflow origin method "${method}" is not callable on ${
            (this.#host as unknown as { constructor: { name: string } })
              .constructor.name
          }.`
        );
      }
      return await (fn as (...methodArgs: unknown[]) => unknown).apply(
        this.#host,
        args
      );
    }

    const next = targetPath[selfPath.length];
    if (!this.#host.hasSubAgent(next.className, next.name)) {
      throw new Error(
        `Workflow origin sub-agent ${next.className} "${next.name}" no longer exists.`
      );
    }

    const stub = await this.resolve(next.className, next.name);
    const handle = stub as unknown as {
      _cf_invokeAgentPath(
        path: ReadonlyArray<AgentPathStep>,
        method: string,
        args: unknown[]
      ): Promise<unknown>;
    };
    return await handle._cf_invokeAgentPath(targetPath, method, args);
  }

  /**
   * Recursively destroy a descendant facet identified by `targetPath`.
   * Walks down from `selfPath` until reaching the target's immediate
   * parent, where it cancels the target's parent-owned schedules (and
   * any descendants), removes the target from the registry, and calls
   * `ctx.facets.delete` to wipe the target's storage.
   */
  async destroyDescendant(
    targetPath: ReadonlyArray<AgentPathStep>
  ): Promise<void> {
    const selfPath = this.#host.selfPath;

    if (targetPath.length === 0) {
      throw new Error(
        "_cf_destroyDescendantFacet: target path must not be empty."
      );
    }
    if (selfPath.length >= targetPath.length) {
      throw new Error(
        "_cf_destroyDescendantFacet: target must be a strict descendant."
      );
    }
    if (!this.#host._isSameAgentPathPrefix(selfPath, targetPath)) {
      throw new Error(
        "_cf_destroyDescendantFacet: target path does not descend from this agent."
      );
    }

    // The root owns every schedule row; cancel the target's prefix
    // upfront so we don't have to make an extra round trip back from
    // each intermediate hop.
    if (this.#host._parentPath.length === 0) {
      await this.cleanupPrefix(targetPath);
    }

    if (selfPath.length === targetPath.length - 1) {
      // We are the immediate parent of the target — perform the local
      // facet teardown the same way `delete` does.
      const target = targetPath[targetPath.length - 1];
      const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
      if (!ctx.facets) {
        throw new Error(
          "destroy() (delegated from facet) is not supported in this runtime — " +
            "`ctx.facets` is unavailable. " +
            "Update to the latest `compatibility_date` in your wrangler.jsonc."
        );
      }
      await this.#closeConnectionsForDeletedPath(targetPath);
      await this.#emptyChild(target.className, target.name);
      try {
        ctx.facets.delete(`${target.className}\0${target.name}`);
      } catch {
        // no-op — facet wasn't registered (already deleted / never spawned)
      }
      this.registry.forget(target.className, target.name);
      return;
    }

    // Recurse one step deeper.
    const next = targetPath[selfPath.length];
    if (!this.#host.hasSubAgent(next.className, next.name)) {
      // Already gone — schedules are cleared, nothing more to do.
      return;
    }
    const stub = await this.resolve(next.className, next.name);
    const handle = stub as unknown as {
      _cf_destroyDescendantFacet(
        targetPath: ReadonlyArray<AgentPathStep>
      ): Promise<void>;
    };
    await handle._cf_destroyDescendantFacet(targetPath);
  }

  /**
   * Shared facet resolution — takes a CamelCase class name string
   * (matching `ctx.exports`) rather than a class reference. Both
   * `subAgent(cls, name)` and `_cf_invokeSubAgent(className, ...)`
   * funnel through here so registry bookkeeping and the
   * `_cf_initAsFacet` handshake are consistent.
   */
  async resolve(className: string, name: string): Promise<unknown> {
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    if (!ctx.facets || !ctx.exports) {
      throw new Error(
        "subAgent() is not supported in this runtime — " +
          "`ctx.facets` / `ctx.exports` are unavailable. " +
          "Update to the latest `compatibility_date` in your wrangler.jsonc."
      );
    }
    if (camelCaseToKebabCase(className) === SUB_PREFIX) {
      // Any class whose kebab-cased name equals the `sub` URL
      // separator would make `/agents/.../sub/sub/...` ambiguous.
      // `Sub`, `SUB`, and `Sub_` all kebab-case to `"sub"` — catch
      // them uniformly rather than listing each spelling.
      throw new Error(
        `Sub-agent class name "${className}" kebab-cases to "${SUB_PREFIX}", ` +
          `which collides with the reserved URL separator — rename the ` +
          `class (e.g. "SubThing" or "Subtask").`
      );
    }
    const Cls = ctx.exports[className];
    if (!Cls) {
      throw new Error(
        `Sub-agent class "${className}" not found in worker exports. ` +
          `Make sure the class is exported from your worker entry point ` +
          `and that the export name matches the class name.`
      );
    }
    if (name.includes("\0")) {
      // Null char is reserved for the facet composite key delimiter —
      // letting it through would corrupt the `${class}\0${name}` key.
      throw new Error(
        `Sub-agent name contains null character (\\0), which is reserved.`
      );
    }
    // Composite key: class name + NUL + facet name, so two different
    // classes can share the same user-facing name.
    const facetKey = `${className}\0${name}`;

    // Derive the child's ancestor chain: our own `parentPath` +
    // `{ class: this.constructor.name, name: this.name }`. Inductive
    // across recursive nesting.
    const childParentPath = this.#host.selfPath;
    const childPath = [...childParentPath, { className, name }];

    // For nested facets, the immediate parent is itself facet-only
    // and is not expected to expose namespace helpers. Use the root
    // supervisor namespace instead; path-v2 identities are scoped to
    // the full logical path while legacy rows continue using bare names.
    const rootClassName =
      this.#host._parentPath[0]?.className ??
      (this.#host as unknown as { constructor: { name: string } }).constructor
        .name;
    const rootNs = ctx.exports[rootClassName];
    if (!rootNs?.idFromName) {
      // Minification is the most common cause of this error in
      // production builds: aggressive bundlers rewrite class
      // identifiers to short ids, so `this.constructor.name`
      // becomes something like `_a` and the ctx.exports lookup
      // misses. Detect that case and append a hint, otherwise
      // the message is mysterious.
      //
      // Heuristic: optional leading underscore(s), then 1–3
      // lowercase letters/digits starting with a letter (e.g.
      // `_a`, `_ab`, `_a1`, `__a`). Real class names like
      // `MyAgent` or `_UnboundParent` start with an uppercase
      // letter and won't match.
      const looksMinified = /^_*[a-z][a-z0-9]{0,2}$/.test(rootClassName);
      const minificationHint = looksMinified
        ? ` The class name "${rootClassName}" looks minified — make sure your bundler preserves class names (e.g. esbuild's \`keepNames: true\`).`
        : "";
      throw new Error(
        `Sub-agent bootstrap requires the root agent class "${rootClassName}" to be available as a Durable Object namespace, but ctx.exports["${rootClassName}"] is missing or doesn't expose idFromName.${minificationHint} Make sure the root agent class is exported under that class name and registered in your wrangler.jsonc durable_objects.bindings.`
      );
    }
    this.#refuseWhileEmptying();
    const identity = await this.registry.identity(className, name, childPath);
    // A delete may have started while the identity was worked out.
    this.#refuseWhileEmptying();
    const facetId = rootNs.idFromName(identity.name);
    const stub = ctx.facets.get(facetKey, () => ({
      class: Cls as DurableObjectClass,
      id: facetId
    }));

    // Record before initialization so a successfully-initialized facet is
    // not left without identity metadata if the parent is interrupted after
    // the child RPC returns. Roll back only rows this call created.
    //
    // A facet may start a workflow from onStart(); workflow callbacks route
    // through the parent registry and must be able to find this in-flight
    // child, so recording before the init RPC is also what lets those
    // callbacks resolve.
    this.registry.record(className, name, identity);

    // Initialize the child as a facet via a single RPC that runs
    // inside the child's isolate. Avoids the cross-DO I/O error that
    // the previous `stub.fetch(req)` path triggered by handing a
    // parent-owned Request across the isolate boundary.
    //
    // The parent may be inside a WebSocket/message request context here.
    // Clear native context handles before the child facet RPC so workerd
    // never sees parent-owned I/O attached to child initialization.
    try {
      await this.#host._runFacetInitInvocation(async () => {
        await (
          stub as unknown as {
            _cf_initAsFacet(
              name: string,
              parentPath: ReadonlyArray<{ className: string; name: string }>,
              identityName: string,
              rootChannel?: RootFacetRpcSurface,
              rootJurisdiction?: string,
              connectionMetas?: DynamicAgentConnectionMeta[]
            ): Promise<void>;
          }
        )._cf_initAsFacet(
          name,
          childParentPath,
          identity.name,
          this.#channelForChildren(),
          this.#jurisdictionForChildren(),
          await this.#metasForChild(className, name)
        );
        this.#metasGiven.add(`${className}\0${name}`);
      });
    } catch (error) {
      if (!identity.existing) {
        this.registry.forget(className, name);
      }
      throw error;
    }

    return stub;
  }

  /**
   * Non-creating counterpart to {@link resolve} for WebSocket message/close
   * forwarding. Returns `null` when the child has no registry row, and never
   * writes one. The connection's initial connect already went through
   * {@link resolve} on this hop, so the runtime/export checks there hold.
   */
  async #resolveExisting(
    className: string,
    name: string
  ): Promise<unknown | null> {
    const row = this.registry.row(className, name);
    if (!row) return null;

    const ctx = this.#host.ctx as unknown as FacetCapableCtx;
    const identityName =
      row.identity_version === SUB_AGENT_IDENTITY_VERSION_PATH_V2 &&
      typeof row.identity_name === "string"
        ? row.identity_name
        : name;
    const rootClassName =
      this.#host._parentPath[0]?.className ??
      (this.#host as unknown as { constructor: { name: string } }).constructor
        .name;
    const rootNs = ctx.exports[rootClassName] as unknown as Pick<
      DurableObjectNamespace,
      "idFromName"
    >;
    const stub = ctx.facets.get(`${className}\0${name}`, () => ({
      class: ctx.exports[className] as DurableObjectClass,
      id: rootNs.idFromName(identityName)
    }));

    const childParentPath = this.#host.selfPath;
    try {
      await this.#host._runFacetInitInvocation(async () => {
        await (
          stub as unknown as {
            _cf_initAsFacet(
              name: string,
              parentPath: ReadonlyArray<{ className: string; name: string }>,
              identityName: string,
              rootChannel?: RootFacetRpcSurface,
              rootJurisdiction?: string,
              connectionMetas?: DynamicAgentConnectionMeta[]
            ): Promise<void>;
          }
        )._cf_initAsFacet(
          name,
          childParentPath,
          identityName,
          this.#channelForChildren(),
          this.#jurisdictionForChildren(),
          await this.#metasForChild(className, name)
        );
        this.#metasGiven.add(`${className}\0${name}`);
      });
    } catch (error) {
      // A concurrent delete aborts the facet mid-init; treat that as a drop.
      if (!this.registry.row(className, name)) return null;
      throw error;
    }

    return stub;
  }

  /**
   * Empty a child facet's storage, and its own children's, before the
   * facet is deleted. On deployed Workers, deleting a facet under its
   * `${class}\0${name}` key leaves its storage behind, so the child
   * empties itself from inside. The child is reached without running its
   * start: nothing in it runs again before it is deleted.
   */
  async #emptyChild(className: string, name: string): Promise<void> {
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    const row = this.registry.row(className, name);
    const Cls = ctx.exports?.[className];
    if (!row || !Cls || !ctx.facets) return;
    const rootClassName = this.#rootClassName();
    const rootNs = ctx.exports?.[rootClassName] as unknown as
      | Pick<DurableObjectNamespace, "idFromName">
      | undefined;
    if (!rootNs?.idFromName) return;
    const identityName =
      row.identity_version === SUB_AGENT_IDENTITY_VERSION_PATH_V2 &&
      typeof row.identity_name === "string"
        ? row.identity_name
        : name;
    const stub = ctx.facets.get(`${className}\0${name}`, () => ({
      class: Cls as DurableObjectClass,
      id: rootNs.idFromName(identityName)
    }));
    try {
      await (
        stub as unknown as {
          _cf_emptyFacetStorage(rootClassName: string): Promise<void>;
        }
      )._cf_emptyFacetStorage(rootClassName);
    } catch (error) {
      // The delete goes ahead, as it did before the child emptied itself.
      console.error(
        `[Agent] Could not empty sub-agent ${className} "${name}" before deleting it:`,
        error
      );
    }
  }

  /**
   * Run inside a facet that is about to be deleted: empty its children,
   * then its own storage. `rootClassName` comes from the parent, because
   * this facet's start has not run to restore its path.
   */
  async emptyStorage(rootClassName: string): Promise<void> {
    this.#rootClassNameOverride = rootClassName;
    this.#emptying = true;
    // No sub-agent is made from here on, so this ends; a child recorded
    // before the refusal took hold is read on the next pass.
    for (
      let children = this.registry.list();
      children.length > 0;
      children = this.registry.list()
    ) {
      for (const child of children) {
        await this.#emptyChild(child.className, child.name);
        this.registry.forget(child.className, child.name);
      }
    }
    await this.#host.ctx.storage.deleteAll();
  }

  #rootClassNameOverride: string | undefined;
  #emptying = false;

  #refuseWhileEmptying(): void {
    if (this.#emptying) {
      throw new Error(
        "This sub-agent is being deleted, so it cannot make sub-agents."
      );
    }
  }

  #rootClassName(): string {
    return (
      this.#rootClassNameOverride ??
      this.#host._parentPath[0]?.className ??
      (this.#host as unknown as { constructor: { name: string } }).constructor
        .name
    );
  }

  /**
   * Forcefully abort a running facet. Transitively aborts the child's
   * own children; storage is preserved.
   */
  abort(className: string, name: string, reason?: unknown): void {
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    if (!ctx.facets) {
      throw new Error(
        "abort() is not supported in this runtime — " +
          "`ctx.facets` is unavailable. " +
          "Update to the latest `compatibility_date` in your wrangler.jsonc."
      );
    }
    const facetKey = `${className}\0${name}`;
    ctx.facets.abort(facetKey, reason);
  }

  /**
   * Delete a facet: abort it if running, then permanently wipe its
   * storage. Transitively deletes the child's own children.
   */
  async delete(className: string, name: string): Promise<void> {
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    if (!ctx.facets) {
      throw new Error(
        "delete() is not supported in this runtime — " +
          "`ctx.facets` is unavailable. " +
          "Update to the latest `compatibility_date` in your wrangler.jsonc."
      );
    }
    const facetKey = `${className}\0${name}`;
    const childPath = [...this.#host.selfPath, { className, name }];
    const root = this.#host._isFacet ? await this.rootAlarmOwner() : undefined;

    await this.#closeConnectionsForDeletedPath(childPath, root);
    await this.#emptyChild(className, name);

    // Remove the facet and its registry row before the awaited root
    // bookkeeping below, so a concurrent resolver observes "gone" as early
    // as possible.
    //
    // Idempotent: make `ctx.facets.delete` tolerant of missing keys.
    // workerd throws an opaque "internal error" when the key isn't
    // registered; swallow that so double-delete and
    // delete-never-spawned both succeed silently. The registry DELETE
    // is already idempotent.
    try {
      ctx.facets.delete(facetKey);
    } catch {
      // no-op — facet wasn't registered (already deleted / never spawned)
    }
    this.registry.forget(className, name);

    if (root) {
      await root._cf_cleanupFacetPrefix(childPath);
    } else {
      await this.cleanupPrefix(childPath);
    }
  }

  /**
   * Close every client socket targeting `path` or a descendant, so a client
   * attached to a deleted facet gets an explicit close instead of a socket
   * that goes nowhere (#2003). Only the root owns real sockets.
   */
  async #closeConnectionsForDeletedPath(
    path: ReadonlyArray<AgentPathStep>,
    root?: RootFacetRpcSurface
  ): Promise<void> {
    if (!this.#host._isFacet) {
      this.closeConnectionsForPrefix(path, 1001, "Sub-agent deleted");
      return;
    }
    await (
      root ?? (await this.rootAlarmOwner())
    )._cf_closeSubAgentConnectionsForPrefix(path, 1001, "Sub-agent deleted");
  }

  /** Root-side: close sockets whose `/sub/...` target is under `prefix`. */
  closeConnectionsForPrefix(
    prefix: ReadonlyArray<AgentPathStep>,
    code: number,
    reason: string
  ): void {
    for (const connection of this.#host._webSockets.getConnections()) {
      const targetPath = this.connectionTargetPath(connection);
      if (!targetPath) continue;
      if (!this.#host._isSameAgentPathPrefix(prefix, targetPath)) continue;
      this.#host._unsafe_setConnectionFlag(
        connection,
        CF_SUB_AGENT_DELETED_KEY,
        true
      );
      try {
        connection.close(code, reason);
      } catch {
        // A socket that is already closing can throw; it must not block
        // closing the rest or the deletion that follows.
      }
    }
  }

  // ── WebSocket forwarding + virtual connections ────────────────────────

  /** Drop all facet-side virtual connections (test/rehydration hook). */
  clearVirtualConnections(): void {
    this.#virtualConnections.clear();
    this.#ownFlags.clear();
    this.#ownStates.clear();
    this.#virtualConnectionsHydrated = false;
  }

  /** Resolves once this facet's queued writes to a socket reached the root (test hook). */
  async connectionWritesSettled(id: string): Promise<void> {
    await this.#connectionOperationTails.get(id);
  }

  /** Facet-side lookup of a virtual connection by id. */
  getVirtualConnection(id: string): Connection | undefined {
    const stored = this.#virtualConnections.get(id);
    if (!stored) return undefined;
    return this.createBridgeConnection(stored.meta);
  }

  /** Facet-side iteration over virtual connections, optionally by tag. */
  *getVirtualConnections(tag?: string): Iterable<Connection> {
    for (const stored of this.#virtualConnections.values()) {
      // A socket whose connect is being handled is not a recipient yet
      // (this sub-agent may know it from the root's list): what counts the
      // sockets a frame went to must not count it.
      if (this.#connecting.has(stored.meta.id)) continue;
      if (!tag || stored.meta.tags.includes(tag)) {
        yield this.createBridgeConnection(stored.meta);
      }
    }
  }

  activeBridge(
    connectionId?: string
  ): DynamicAgentConnectionBridgeLike | undefined {
    const context = this.#bridgeContext.getStore();
    if (connectionId !== undefined && context?.connectionId !== connectionId) {
      return undefined;
    }
    return context?.bridge;
  }

  /**
   * Route a virtual sub-agent connection operation through its live frame
   * bridge, or through the durable root Agent after that frame completes.
   * All operations share one per-connection queue. Facet broadcasts wait for
   * older queued operations; failures do not block later work.
   */
  routeConnectionOperation(
    connectionId: string,
    operationName: DynamicAgentConnectionOperationName,
    operation: (bridge: DynamicAgentConnectionBridgeLike) => unknown
  ): void {
    // Anything queued now runs after the open batch, so later sends must not
    // join that batch and overtake it.
    this.#openConnectionSendBatches.delete(connectionId);
    const activeBridge = this.activeBridge(connectionId);
    const olderOperation = this.#connectionOperationTails.get(connectionId);
    // Only sends wait for a queued broadcast: a state or flag write waiting
    // behind one would let the next frame read stale root-owned metadata.
    const own = this.#queuedBroadcastFor.get(connectionId);
    const ownBroadcast = own && !own.settled ? own.completion : undefined;
    const queuedBroadcast =
      operationName !== "send"
        ? undefined
        : ownBroadcast && this.#queuedBroadcastTail
          ? Promise.all([ownBroadcast, this.#queuedBroadcastTail]).then(
              () => {}
            )
          : (ownBroadcast ?? this.#queuedBroadcastTail);
    const previousConnectionOperation =
      olderOperation && queuedBroadcast
        ? Promise.all([olderOperation, queuedBroadcast]).then(() => {})
        : (olderOperation ?? queuedBroadcast);
    let pending: Promise<void>;
    if (activeBridge && !previousConnectionOperation) {
      try {
        pending = Promise.resolve(operation(activeBridge)).then(() => {});
      } catch (error) {
        pending = Promise.reject(error);
      }
    } else {
      pending = (previousConnectionOperation ?? Promise.resolve()).then(
        async () => {
          // A stub, not the channel: socket operations keep their order
          // with the root's own socket events this way (a call through
          // the channel overtook a following message's state, in tests).
          const root = this.rootStub();
          await operation(
            new RootDynamicAgentConnectionBridge(
              root,
              connectionId,
              this.#host.selfPath
            )
          );
        }
      );
    }
    const completion = pending.catch((error: unknown) => {
      this.#reportConnectionOperationFailure(
        connectionId,
        operationName,
        error
      );
    });

    this.#connectionOperationTails.set(connectionId, completion);
    if (operationName === "setFlag") this.#ownFlags.add(connectionId);
    const pendingWrites =
      operationName === "setState" ? this.#pendingStateWrites : undefined;
    if (pendingWrites) {
      pendingWrites.set(
        connectionId,
        (pendingWrites.get(connectionId) ?? 0) + 1
      );
      void completion.then(() => {
        const left = (pendingWrites.get(connectionId) ?? 1) - 1;
        if (left > 0) pendingWrites.set(connectionId, left);
        else pendingWrites.delete(connectionId);
      });
    }
    this.#host.ctx.waitUntil(completion);
    void completion.then(() => {
      if (this.#connectionOperationTails.get(connectionId) === completion) {
        this.#connectionOperationTails.delete(connectionId);
      }
    });
  }

  /**
   * Route a virtual sub-agent connection send. A send that would wait behind
   * another operation joins the waiting send batch instead, so a burst (such
   * as a stream replay) costs one root call, not one per frame (#2820).
   * Order is unchanged: a batch only ever holds consecutive sends.
   */
  routeConnectionSend(
    connectionId: string,
    message: string | ArrayBuffer | ArrayBufferView
  ): void {
    const size = connectionSendSize(message);
    const open = this.#openConnectionSendBatches.get(connectionId);
    if (open && open.size + size <= MAX_CONNECTION_SEND_BATCH_SIZE) {
      open.messages.push(message);
      open.size += size;
      return;
    }

    const batch: PendingConnectionSends = { messages: [message], size };
    let closed = false;
    const close = () => {
      closed = true;
      if (this.#openConnectionSendBatches.get(connectionId) === batch) {
        this.#openConnectionSendBatches.delete(connectionId);
      }
    };
    this.routeConnectionOperation(connectionId, "send", (bridge) => {
      close();
      const [only] = batch.messages;
      return batch.messages.length === 1
        ? bridge.send(only)
        : bridge.sendMany(batch.messages);
    });
    // An idle live frame bridge runs the operation synchronously.
    if (closed) return;
    this.#openConnectionSendBatches.set(connectionId, batch);
    // The operation never runs when resolving the root fails; stop taking
    // sends then too.
    void this.#connectionOperationTails.get(connectionId)?.then(close);
  }

  /**
   * Route a facet broadcast after every older connection operation.
   *
   * This barrier is intentionally one-way: facet startup can broadcast before
   * a child connection has finished initializing its tags and protocol flags.
   * Making those later connection operations wait would let the next frame
   * observe stale root-owned metadata.
   */
  async routeBroadcast(
    ownerPath: ReadonlyArray<AgentPathStep>,
    message: string | ArrayBuffer | ArrayBufferView,
    without?: string[],
    upstreamBridge?: DynamicAgentConnectionBridgeLike
  ): Promise<number | void> {
    const activeBridge = upstreamBridge ?? this.activeBridge();
    // A socket whose connect is being handled is not taken in yet: what is
    // broadcast now is not for it, whenever it reaches the root.
    if (this.#connecting.size > 0) {
      without = [...(without ?? []), ...this.#connecting];
    }
    const previousOperations = new Set([
      ...(this.#broadcastOperationTail ? [this.#broadcastOperationTail] : []),
      ...this.#connectionOperationTails.values()
    ]);
    let pending: Promise<number | void>;
    // The sockets this sub-agent knew when a queued broadcast was made.
    let known: Set<string> | undefined;
    if (activeBridge && previousOperations.size === 0) {
      try {
        pending = Promise.resolve(
          activeBridge.broadcast(ownerPath, message, without)
        );
      } catch (error) {
        pending = Promise.reject(error);
      }
    } else {
      // The sockets this sub-agent knows now, when the broadcast is made:
      // one it takes in while the broadcast waits is not a recipient (its
      // connect brings it up to date), though its mark at the root may be
      // written before the broadcast gets there.
      known = this.#virtualConnectionsHydrated
        ? new Set(this.#virtualConnections.keys())
        : undefined;
      // How many sockets it had taken in then: one taken in while the
      // broadcast waits is left out of it, whether or not this sub-agent
      // has read its sockets from the root yet.
      const takenInThen = this.#takeIns;
      // When it was made: a socket taken in after that is left out of it,
      // so what compares a socket's recipient time with the broadcast's
      // must not see the later time the root sent it.
      const madeAt = Date.now();
      pending = Promise.all(previousOperations).then(async () => {
        const takenInSince: string[] = [];
        for (const [id, order] of this.#takenInOrder) {
          if (order > takenInThen) takenInSince.push(id);
        }
        // A stub, for the same order as the connection operations above.
        const root = this.rootStub();
        const sentAt = await root._cf_broadcastToSubAgent(
          ownerPath,
          message,
          takenInSince.length > 0
            ? [...(without ?? []), ...takenInSince]
            : without
        );
        return typeof sentAt === "number" ? Math.min(sentAt, madeAt) : sentAt;
      });
    }
    const delivered = pending.catch((error: unknown) => {
      console.error("[Agent] Sub-agent broadcast operation failed:", {
        operation: "broadcast",
        error
      });
    });
    const completion = delivered.then(() => {});

    if (!(activeBridge && previousOperations.size === 0)) {
      // A later send must not join a batch opened before this broadcast.
      this.#openConnectionSendBatches.clear();
      if (known) {
        // Its recipients are known: only their later sends wait for it.
        const queued = { completion, settled: false };
        for (const id of known) {
          if (!without?.includes(id)) this.#queuedBroadcastFor.set(id, queued);
        }
        void completion.then(() => {
          queued.settled = true;
        });
      } else {
        // Before this sub-agent has read its sockets a broadcast may reach
        // any of them: every later send waits for it.
        this.#queuedBroadcastTail = completion;
        void completion.then(() => {
          if (this.#queuedBroadcastTail === completion) {
            this.#queuedBroadcastTail = undefined;
          }
        });
      }
    }
    this.#broadcastOperationTail = completion;
    this.#host.ctx.waitUntil(completion);
    void completion.then(() => {
      if (this.#broadcastOperationTail === completion) {
        this.#broadcastOperationTail = undefined;
      }
    });
    return delivered;
  }

  #reportConnectionOperationFailure(
    connectionId: string,
    operation: DynamicAgentConnectionOperationName,
    error: unknown
  ): void {
    console.error("[Agent] Sub-agent connection operation failed:", {
      connectionId,
      operation,
      error
    });
  }

  async broadcastToParent(
    message: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): Promise<void> {
    // Taken before any await: the caller set it for this broadcast.
    const report = takeDeliveryReport();
    if (this.#broadcastHasNoRecipients(without)) return;
    const sentAt = await this.routeBroadcast(
      this.#host.selfPath,
      message,
      without
    );
    if (typeof sentAt === "number") report?.(sentAt);
  }

  /**
   * Whether a hydrated mirror proves no root socket targets this facet
   * outside `without`. Stale mirror entries only cost a root call; a socket
   * missing from a hydrated mirror has not had its connect forwarded here
   * yet, so it has not been through `onConnect`. Synchronous so a skipped
   * broadcast never reorders later operations.
   */
  /**
   * Whether a broadcast now goes to the root's sockets for this facet
   * unfiltered, including ones this facet does not list yet: a facet that
   * has not read its sockets from the root (during its start).
   */
  get broadcastsToUnlistedSockets(): boolean {
    return this.#host._isFacet && !this.#virtualConnectionsHydrated;
  }

  #broadcastHasNoRecipients(without: string[] | undefined): boolean {
    if (!this.#virtualConnectionsHydrated) {
      this.#hydrateVirtualConnectionsInBackground();
      return false;
    }
    for (const id of this.#virtualConnections.keys()) {
      if (!without?.includes(id)) return false;
    }
    return true;
  }

  #hydrateVirtualConnectionsInBackground(): void {
    if (this.#virtualConnectionsHydration) return;
    const hydration = this.hydrateConnectionsFromRoot()
      .catch(() => {
        // Best-effort: the next broadcast retries.
      })
      .finally(() => {
        this.#virtualConnectionsHydration = undefined;
      });
    this.#virtualConnectionsHydration = hydration;
    this.#host.ctx.waitUntil(hydration);
  }

  async broadcastToPath(
    ownerPath: ReadonlyArray<AgentPathStep>,
    message: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): Promise<number | void> {
    if (this.#host._isFacet) {
      return this.routeBroadcast(ownerPath, message, without);
    }

    // When the root sent it, on its own clock: a socket accepted strictly
    // before is one of these (`CF_SUB_AGENT_ACCEPTED_AT_KEY`).
    const sentAt = Date.now();
    for (const connection of this.#host._webSockets.getConnections()) {
      if (without?.includes(connection.id)) continue;
      const targetPath = this.connectionTargetPath(connection);
      if (!targetPath) continue;
      if (!this.isSameAgentPath(targetPath, ownerPath)) continue;
      // The sub-agent has not handled this socket's connect yet (it stores
      // the socket's tags here when it does, before its `onConnect`): what
      // it broadcasts now is not for a socket it does not know. Its connect
      // brings the socket up to date.
      if (!this.#connectHandledByChild(connection)) continue;
      connection.send(message);
    }
    return sentAt;
  }

  /** Whether the sub-agent a root socket is routed to has seen its connect. */
  #connectHandledByChild(connection: Connection): boolean {
    const raw = this.getRawConnectionState(connection);
    return (
      raw != null &&
      typeof raw === "object" &&
      (raw as Record<string, unknown>)[CF_SUB_AGENT_TAGS_KEY] !== undefined
    );
  }

  async connectionMetas(
    ownerPath: ReadonlyArray<AgentPathStep>
  ): Promise<DynamicAgentConnectionMeta[]> {
    const metas: DynamicAgentConnectionMeta[] = [];
    for (const connection of this.#host._webSockets.getConnections()) {
      const meta = this.#connectionMetaForPath(connection, ownerPath);
      if (meta) metas.push(meta);
    }
    return metas;
  }

  /**
   * The root's sockets for a sub-agent connection id, addressed to
   * `ownerPath` (the sub-agent asking). Usually one; two while a client that
   * reconnected with its id (PartySocket reuses `_pk`) is accepted before
   * the root sees its old socket close (#2709). Each operation goes to
   * every one of them: they are the same client, and the old one is
   * closing. A socket with the same id addressed to another sub-agent is a
   * different client and is left alone.
   */
  #childConnections(
    connectionId: string,
    ownerPath: ReadonlyArray<AgentPathStep> | undefined
  ): Connection[] {
    const connections: Connection[] = [];
    for (const connection of this.#host._webSockets.getConnections(
      connectionId
    )) {
      if (connection.id !== connectionId) continue;
      if (!this.connectionHasChildTarget(connection)) continue;
      if (ownerPath && !this.#addressedTo(connection, ownerPath)) continue;
      connections.push(connection);
    }
    return connections;
  }

  /**
   * Whether `connection` is addressed to the sub-agent at `ownerPath`, read
   * the way that sub-agent lists its connections (`connectionMetas`).
   */
  #addressedTo(
    connection: Connection,
    ownerPath: ReadonlyArray<AgentPathStep>
  ): boolean {
    const outerUri = this.#host._unsafe_getConnectionFlag(
      connection,
      CF_SUB_AGENT_OUTER_URL_KEY
    );
    return (
      typeof outerUri === "string" &&
      this.#pathFromOuterUri(outerUri, ownerPath) !== null
    );
  }

  async sendToConnection(
    connectionId: string,
    message: string | ArrayBuffer | ArrayBufferView,
    ownerPath?: ReadonlyArray<AgentPathStep>
  ): Promise<void> {
    for (const connection of this.#childConnections(connectionId, ownerPath)) {
      connection.send(message);
    }
  }

  async sendManyToConnection(
    connectionId: string,
    messages: ReadonlyArray<string | ArrayBuffer | ArrayBufferView>,
    ownerPath?: ReadonlyArray<AgentPathStep>
  ): Promise<void> {
    for (const connection of this.#childConnections(connectionId, ownerPath)) {
      for (const message of messages) connection.send(message);
    }
  }

  async closeConnection(
    connectionId: string,
    code?: number,
    reason?: string,
    ownerPath?: ReadonlyArray<AgentPathStep>
  ): Promise<void> {
    for (const connection of this.#childConnections(connectionId, ownerPath)) {
      connection.close(code, reason);
    }
  }

  async setConnectionState(
    connectionId: string,
    state: unknown,
    ownerPath?: ReadonlyArray<AgentPathStep>
  ): Promise<unknown> {
    let forwarded: unknown = null;
    for (const connection of this.#childConnections(connectionId, ownerPath)) {
      ensureConnectionWrapped(connection);
      connection.setState(withoutEventLogFlag(state));
      forwarded = this.getForwardedState(connection);
    }
    return forwarded;
  }

  /**
   * Root-side: set a sub-agent socket's event-log subscriptions, the one
   * flag a facet writes on its own (see `createBridgeConnection`).
   */
  setConnectionFlag(
    connectionId: string,
    key: string,
    value: unknown,
    ownerPath?: ReadonlyArray<AgentPathStep>
  ): void {
    if (key !== CF_EVENT_LOGS_KEY) return;
    for (const connection of this.#childConnections(connectionId, ownerPath)) {
      setConnectionFlag(connection, key, value);
    }
  }

  #connectionMetaForPath(
    connection: Connection,
    ownerPath: ReadonlyArray<AgentPathStep>
  ): DynamicAgentConnectionMeta | null {
    ensureConnectionWrapped(connection);
    const outerUri = this.#host._unsafe_getConnectionFlag(
      connection,
      CF_SUB_AGENT_OUTER_URL_KEY
    );
    if (typeof outerUri !== "string") return null;

    const target = this.#pathFromOuterUri(outerUri, ownerPath);
    if (!target) return null;

    const raw = this.getRawConnectionState(connection);
    const rawTags =
      raw != null && typeof raw === "object"
        ? (raw as Record<string, unknown>)[CF_SUB_AGENT_TAGS_KEY]
        : undefined;
    const tags = Array.isArray(rawTags)
      ? rawTags.filter((tag): tag is string => typeof tag === "string")
      : [...connection.tags];
    return {
      id: connection.id,
      uri: target.uri,
      tags,
      state: this.getForwardedState(connection),
      acceptedAt: connectionAcceptedAt(connection)
    };
  }

  connectionTargetPath(
    connection: Connection
  ): ReadonlyArray<AgentPathStep> | null {
    ensureConnectionWrapped(connection);
    const outerUri = this.#host._unsafe_getConnectionFlag(
      connection,
      CF_SUB_AGENT_OUTER_URL_KEY
    );
    if (typeof outerUri !== "string") return null;

    return this.#pathFromOuterUri(outerUri)?.path ?? null;
  }

  #pathFromOuterUri(
    outerUri: string,
    stopAt?: ReadonlyArray<AgentPathStep>
  ): { path: ReadonlyArray<AgentPathStep>; uri: string } | null {
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    const knownClasses = ctx.exports ? Object.keys(ctx.exports) : undefined;
    const path: AgentPathStep[] = [...this.#host.selfPath];
    let currentUrl = outerUri;

    while (true) {
      const match = parseSubAgentPath(currentUrl, { knownClasses });
      if (!match) break;
      path.push({ className: match.childClass, name: match.childName });
      const rewritten = new URL(currentUrl);
      rewritten.pathname = match.remainingPath;
      currentUrl = rewritten.toString();
      if (stopAt && this.isSameAgentPath(path, stopAt)) {
        return { path, uri: currentUrl };
      }
    }

    if (path.length === this.#host.selfPath.length) return null;
    if (stopAt) return null;
    return { path, uri: currentUrl };
  }

  isSameAgentPath(
    a: ReadonlyArray<AgentPathStep>,
    b: ReadonlyArray<AgentPathStep>
  ): boolean {
    if (a.length !== b.length) return false;
    return a.every(
      (step, index) =>
        step.className === b[index]?.className && step.name === b[index]?.name
    );
  }

  connectionHasChildTarget(connection: Connection): boolean {
    ensureConnectionWrapped(connection);
    return (
      typeof this.#host._unsafe_getConnectionFlag(
        connection,
        CF_SUB_AGENT_OUTER_URL_KEY
      ) === "string"
    );
  }

  /**
   * Whether this Agent forwards `connection`'s messages to a sub-agent,
   * by the same rule as `forwardWebSocketMessage` (a leading segment that
   * names this Agent itself is skipped).
   */
  connectionRoutesToChild(connection: Connection): boolean {
    ensureConnectionWrapped(connection);
    const outerUri = this.#host._unsafe_getConnectionFlag(
      connection,
      CF_SUB_AGENT_OUTER_URL_KEY
    );
    const uri = typeof outerUri === "string" ? outerUri : connection.uri;
    if (!uri) return false;
    // Event-log fan-out and the chat hosts' dispatch ask for every
    // connection on every frame: parse a URI once per connection object.
    // The answer is kept with the URI it came from, so a bridged
    // connection whose URI is refreshed is parsed again.
    const cached = this.#routesToChild.get(connection);
    if (cached?.uri === uri) return cached.routes;
    const routes = this.#childMatch(uri) !== null;
    this.#routesToChild.set(connection, { uri, routes });
    return routes;
  }

  readonly #routesToChild = new WeakMap<
    Connection,
    { uri: string; routes: boolean }
  >();

  /**
   * The sub-agent a connection URI routes to from here, skipping a leading
   * segment that names this Agent itself; `null` when it ends here.
   */
  #childMatch(uri: string): ReturnType<typeof parseSubAgentPath> {
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    const knownClasses = ctx.exports ? Object.keys(ctx.exports) : undefined;
    const match = parseSubAgentPath(uri, { knownClasses });
    if (
      !match ||
      this.#host._ParentClass.name !== match.childClass ||
      this.#host.name !== match.childName
    ) {
      return match;
    }
    const tailUri = new URL(uri);
    tailUri.pathname = match.remainingPath;
    return parseSubAgentPath(tailUri.toString(), { knownClasses });
  }

  connectionTargetsChild(connection: Connection): boolean {
    if (!connection.uri) return false;
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    return (
      parseSubAgentPath(connection.uri, {
        knownClasses: ctx.exports ? Object.keys(ctx.exports) : undefined
      }) !== null
    );
  }

  requestTargetsChild(request: Request): boolean {
    const ctx = this.#host.ctx as unknown as Partial<FacetCapableCtx>;
    return (
      parseSubAgentPath(request.url, {
        knownClasses: ctx.exports ? Object.keys(ctx.exports) : undefined
      }) !== null
    );
  }

  async forwardWebSocketConnect(
    connection: Connection,
    request: Request,
    options: { gate: boolean }
  ): Promise<boolean> {
    // The root stamps when it accepted the socket, before it wakes the
    // sub-agent, whose start may broadcast to it.
    if (
      !this.#host._isFacet &&
      connectionAcceptedAt(connection) === undefined &&
      this.connectionRoutesToChild(connection)
    ) {
      this.#host._unsafe_setConnectionFlag(
        connection,
        CF_SUB_AGENT_ACCEPTED_AT_KEY,
        Date.now()
      );
    }
    // The socket's first frames wait for this hand-over: a frame handed to
    // the facet before its connect would be handled before `onConnect`.
    return this.#handOverInOrder(
      connection,
      { create: true, request, gate: options.gate },
      (child, meta) =>
        child._cf_handleSubAgentWebSocketConnect(
          this.#createConnectionBridge(connection),
          meta
        )
    );
  }

  #createConnectionBridge(
    connection: Connection
  ): DynamicAgentConnectionBridge {
    // A child-to-parent RPC callback starts a fresh async context. Capture the
    // upstream bridge explicitly while this forwarding frame is still active.
    const upstreamBroadcastBridge = this.#host._isFacet
      ? this.activeBridge(connection.id)
      : undefined;

    return new DynamicAgentConnectionBridge(
      connection,
      (ownerPath, message, without) => {
        if (upstreamBroadcastBridge) {
          return this.routeBroadcast(
            ownerPath,
            message,
            without,
            upstreamBroadcastBridge
          );
        }
        // Dispatch through the host so subclass overrides of the
        // `_cf_broadcastToSubAgent` RPC entry point keep intercepting.
        return this.#host._cf_broadcastToSubAgent(ownerPath, message, without);
      }
    );
  }

  /**
   * Per socket, the connect or frame the facet is being handed now: resolved
   * and removed once its call to the facet has gone out. At most one entry
   * per socket with a hand-over in progress.
   */
  readonly #inboundTails = new Map<string, Promise<void>>();

  async forwardWebSocketMessage(
    connection: Connection,
    message: WSMessage,
    replyBridge?: DynamicAgentConnectionBridge
  ): Promise<boolean> {
    return this.#handOverInOrder(
      connection,
      { create: false },
      (child, meta) => {
        const bridge = this.#createConnectionBridge(connection);
        return child._cf_handleSubAgentWebSocketMessage(
          message,
          bridge,
          meta,
          replyBridge ?? bridge
        );
      }
    );
  }

  async forwardWebSocketClose(
    connection: Connection,
    code: number,
    reason: string,
    wasClean: boolean
  ): Promise<boolean> {
    // A client that reconnected with its id before this socket closed
    // (#2709) is still connected: the sub-agent keeps the connection.
    // Only a socket with the same route is that client: one routed to a
    // descendant of the same sub-agent is not.
    const path = this.connectionTargetPath(connection);
    if (
      path !== null &&
      this.#childConnections(connection.id, path).some(
        (other) =>
          other.readyState === WebSocket.OPEN &&
          this.isSameAgentPath(this.connectionTargetPath(other) ?? [], path)
      )
    ) {
      return true;
    }
    const routed = await this.#resolveConnection(connection, { create: false });
    if (routed.status === "no-match") return false;
    if (routed.status === "dropped") return true;

    await routed.child._cf_handleSubAgentWebSocketClose(
      code,
      reason,
      wasClean,
      this.#createConnectionBridge(connection),
      routed.meta
    );
    return true;
  }

  /**
   * Hand a socket's connect and frames to its facet in the order the socket
   * delivered them (F11). Each waits until the one before it has been
   * handed over, not until the facet handled it: resolving the facet takes
   * a call of its own, and one slower than the next frame's would let that
   * frame go first.
   *
   * @returns False when the socket does not target a sub-agent, or its
   *   connect found no child.
   */
  async #handOverInOrder(
    connection: Connection,
    resolve: { create: boolean; request?: Request; gate?: boolean },
    handOver: (
      child: DynamicAgentWebSocketEndpoint,
      meta: DynamicAgentConnectionMeta
    ) => Promise<void>
  ): Promise<boolean> {
    const previous = this.#inboundTails.get(connection.id);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#inboundTails.set(connection.id, tail);
    const handedOver = () => {
      release();
      if (this.#inboundTails.get(connection.id) === tail) {
        this.#inboundTails.delete(connection.id);
      }
    };
    let handled: Promise<void>;
    try {
      await previous;
      const routed = await this.#resolveConnection(connection, resolve);
      if (routed.status === "no-match") return false;
      // A connect that found no child reports false, as before.
      if (routed.status === "dropped") return !resolve.create;
      handled = handOver(routed.child, routed.meta);
    } finally {
      handedOver();
    }
    await handled;
    return true;
  }

  /**
   * Resolve a connection's `/sub/{class}/{name}` target.
   *
   * `create: true` (the initial connect) may wake or create the child, like
   * `subAgent()`. `create: false` (message/close on an already-forwarded
   * connection) only attaches to a child that still has a registry row; a
   * deleted child resolves to `"dropped"`, which the caller must treat as
   * consumed so a stale frame can't recreate it (#2003).
   */
  async #resolveConnection(
    connection: Connection,
    options: { create: boolean; request?: Request; gate?: boolean }
  ): Promise<
    | { status: "no-match" }
    | { status: "dropped" }
    | {
        status: "ok";
        child: DynamicAgentWebSocketEndpoint;
        meta: DynamicAgentConnectionMeta;
      }
  > {
    ensureConnectionWrapped(connection);
    const outerUri = this.#host._unsafe_getConnectionFlag(
      connection,
      CF_SUB_AGENT_OUTER_URL_KEY
    );
    const uri = typeof outerUri === "string" ? outerUri : connection.uri;
    if (!uri) return { status: "no-match" };
    if (
      this.#host._unsafe_getConnectionFlag(connection, CF_SUB_AGENT_DELETED_KEY)
    ) {
      return { status: "dropped" };
    }

    const match = this.#childMatch(uri);
    if (!match) return { status: "no-match" };

    const { request } = options;
    let forwardReq = request;
    if (request && options.gate) {
      const decision = await this.#host.onBeforeSubAgent(request, {
        className: match.childClass,
        name: match.childName
      });
      if (decision instanceof Response) {
        const { code, reason } = subAgentRejectionClose(decision);
        connection.close(code, reason);
        return { status: "dropped" };
      }
      forwardReq = decision instanceof Request ? decision : request;
    }

    const child = (
      options.create
        ? await this.resolve(match.childClass, match.childName)
        : await this.#resolveExisting(match.childClass, match.childName)
    ) as DynamicAgentWebSocketEndpoint | null;
    if (!child) return { status: "dropped" };

    const childUri = new URL(forwardReq?.url ?? uri);
    childUri.pathname = match.remainingPath;
    const raw = this.getRawConnectionState(connection);
    const rawTags =
      raw != null && typeof raw === "object"
        ? (raw as Record<string, unknown>)[CF_SUB_AGENT_TAGS_KEY]
        : undefined;
    const tags = Array.isArray(rawTags)
      ? rawTags.filter((tag): tag is string => typeof tag === "string")
      : [...connection.tags];

    return {
      status: "ok",
      child,
      meta: {
        id: connection.id,
        uri: childUri.toString(),
        tags,
        state: this.getForwardedState(connection),
        acceptedAt: connectionAcceptedAt(connection),
        // The outer URL belongs to the root-owned socket. A child that saw
        // it would resolve its own connection from the top of the chain,
        // so a third hop routes back to the second one, recursively.
        requestHeaders: forwardReq
          ? [...forwardReq.headers].filter(
              ([name]) => name !== SUB_AGENT_OUTER_URL_HEADER
            )
          : undefined
      }
    };
  }

  async handleWebSocketConnect(
    bridge: DynamicAgentConnectionBridge,
    meta: DynamicAgentConnectionMeta
  ): Promise<void> {
    // A socket that connects follows what the root holds for it: a new
    // socket with an id this facet knew has no subscriptions.
    this.#ownFlags.delete(meta.id);
    this.#ownStates.delete(meta.id);
    await this.runWithBridge(bridge, meta.id, async () => {
      const connection = this.createBridgeConnection(meta);
      const request = new Request(meta.uri ?? "http://placeholder/", {
        headers: meta.requestHeaders
      });
      if (
        await this.forwardWebSocketConnect(connection, request, {
          gate: true
        })
      ) {
        // A nested sub-agent's socket: not one of this sub-agent's.
        return;
      }
      // This sub-agent's own socket, not taken in yet. Whatever the app's
      // hooks below do, it does not stay marked: a socket left marked
      // would be left out of every broadcast.
      this.#connecting.add(meta.id);
      try {
        if (this.#host.shouldConnectionBeReadonly(connection, { request })) {
          this.#host.setConnectionReadonly(connection, true);
        }
        if (!this.#host.shouldSendProtocolMessages(connection, { request })) {
          setConnectionProtocolEnabled(connection, false);
        }

        const childTags = await this.#host.getConnectionTags(connection, {
          request
        });
        (connection as unknown as { tags: string[] }).tags = [
          connection.id,
          ...childTags.filter((tag) => tag !== connection.id)
        ];
      } finally {
        this.#connecting.delete(meta.id);
      }
      // When this sub-agent took the socket in: its broadcasts reach the
      // socket from now, not from when the root accepted it. What records a
      // broadcast against that time (the chat's ends) compares with this.
      this.#takenInOrder.set(connection.id, ++this.#takeIns);
      const takenInAt = Date.now();
      (connection as unknown as { acceptedAt?: number }).acceptedAt = takenInAt;
      this.#host._unsafe_setConnectionFlag(
        connection,
        CF_SUB_AGENT_ACCEPTED_AT_KEY,
        takenInAt
      );
      this.storeVirtualConnection(connection);
      await this.#host.onConnect(connection, { request });
      this.storeVirtualConnection(connection);
      // Publish onConnect state to the root before the first client frame can
      // replace the virtual connection's state with root-owned metadata.
      await this.#connectionOperationTails.get(meta.id);
    });
  }

  async handleWebSocketMessage(
    message: WSMessage,
    bridge: DynamicAgentConnectionBridge,
    meta: DynamicAgentConnectionMeta,
    replyBridge: DynamicAgentConnectionBridge = bridge
  ): Promise<void> {
    const connection = this.createBridgeConnection(meta);
    this.storeVirtualConnection(connection);
    const replyContext: DynamicAgentRpcReplyInvocationContext = {
      bridge: replyBridge
    };
    try {
      await dynamicAgentRpcReplyContext.run(replyContext, () =>
        this.runWithBridge(bridge, meta.id, () =>
          this.#host.onMessage(connection, message)
        )
      );
    } finally {
      replyContext.bridge = undefined;
    }
  }

  async handleWebSocketClose(
    code: number,
    reason: string,
    wasClean: boolean,
    bridge: DynamicAgentConnectionBridge,
    meta: DynamicAgentConnectionMeta
  ): Promise<void> {
    const connection = this.createBridgeConnection(meta);
    this.storeVirtualConnection(connection);
    await this.runWithBridge(bridge, meta.id, () =>
      this.#host.onClose(connection, code, reason, wasClean)
    );
    this.#virtualConnections.delete(meta.id);
    this.#takenInOrder.delete(meta.id);
    this.#connecting.delete(meta.id);
    // A broadcast still queued for this id is kept: a socket that
    // reconnects with the same id must not be sent its connect frames
    // ahead of it.
    const queued = this.#queuedBroadcastFor.get(meta.id);
    if (queued?.settled) {
      this.#queuedBroadcastFor.delete(meta.id);
    } else if (queued) {
      // Once it has settled the entry goes, unless the id is back.
      void queued.completion.then(() => {
        if (
          this.#queuedBroadcastFor.get(meta.id) === queued &&
          !this.#virtualConnections.has(meta.id)
        ) {
          this.#queuedBroadcastFor.delete(meta.id);
        }
      });
    }
    this.#ownFlags.delete(meta.id);
    this.#ownStates.delete(meta.id);
  }

  async runWithBridge<T>(
    bridge: DynamicAgentConnectionBridgeLike,
    connectionId: string,
    fn: () => Promise<T> | T
  ): Promise<T> {
    const context: DynamicAgentBridgeInvocationContext = {
      bridge,
      connectionId
    };
    try {
      return await this.#bridgeContext.run(context, fn);
    } finally {
      // Detached work inherits this context, but a forwarded RPC bridge is only
      // valid until its originating connect, message, or close call completes.
      context.bridge = undefined;
    }
  }

  createBridgeConnection(meta: DynamicAgentConnectionMeta): Connection {
    let stored = this.#virtualConnections.get(meta.id);
    if (stored) {
      // While a write of this facet is still on its way to the root, the
      // root's copy in `meta` is older than ours: keep ours, or the next
      // message would undo the write. The state and the event-log flag
      // are kept apart: a facet's full-state writes never carry the flag,
      // so the flag another facet wrote (a nested follower's subscription)
      // comes from the root even while this facet's own state write waits.
      stored.meta = {
        ...meta,
        state: relayedConnectionState(stored.meta.state, meta.state, {
          stateIsOurs:
            this.#pendingStateWrites.has(meta.id) ||
            this.#ownStates.has(meta.id),
          flagIsOurs: this.#ownFlags.has(meta.id)
        })
      };
      if (stored.connection) {
        (
          stored.connection as unknown as {
            uri: string | null;
            tags: string[];
          }
        ).uri = meta.uri;
        (
          stored.connection as unknown as {
            uri: string | null;
            tags: string[];
          }
        ).tags = meta.tags;
        if (meta.acceptedAt !== undefined) {
          (stored.connection as unknown as { acceptedAt?: number }).acceptedAt =
            meta.acceptedAt;
        }
        return stored.connection;
      }
    } else {
      stored = { meta };
      this.#virtualConnections.set(meta.id, stored);
    }

    const owner = this;
    const getStored = () => this.#virtualConnections.get(meta.id) ?? stored;
    const updateStoredState = (nextState: unknown) => {
      const current = this.#virtualConnections.get(meta.id);
      if (current) {
        current.meta = { ...current.meta, state: nextState };
      }
    };

    const connection = {
      id: meta.id,
      uri: meta.uri,
      tags: meta.tags,
      acceptedAt: meta.acceptedAt,
      get state() {
        return getStored().meta.state;
      },
      setState(next: unknown | ((prev: unknown) => unknown)) {
        const currentState = getStored().meta.state;
        const state = typeof next === "function" ? next(currentState) : next;
        updateStoredState(state);
        if (!owner.connectionRoutesToChild(connection)) {
          owner.#ownStates.add(meta.id);
        }
        owner.routeConnectionOperation(meta.id, "setState", (bridge) =>
          bridge.setState(state)
        );
        return state;
      },
      send(message: string | ArrayBuffer | ArrayBufferView) {
        owner.routeConnectionSend(meta.id, message);
      },
      close(code?: number, reason?: string) {
        owner.routeConnectionOperation(meta.id, "close", (bridge) =>
          bridge.close(code, reason)
        );
      },
      addEventListener() {},
      removeEventListener() {}
    } as unknown as Connection;

    stored.connection = connection;
    ensureConnectionWrapped(connection);
    // The facet's event-log subscriptions go to the root as that one flag,
    // so the root applies them, removal included, over any older full-state
    // write from a facet this socket passes through.
    setConnectionFlagWriter(connection, CF_EVENT_LOGS_KEY, (value, raw) => {
      updateStoredState(raw);
      owner.routeConnectionOperation(meta.id, "setFlag", (bridge) =>
        bridge.setFlag(CF_EVENT_LOGS_KEY, value)
      );
    });
    return connection;
  }

  storeVirtualConnection(connection: Connection): void {
    this.#host._unsafe_setConnectionFlag(connection, CF_SUB_AGENT_TAGS_KEY, [
      ...connection.tags
    ]);
    const stored = this.#virtualConnections.get(connection.id);
    this.#virtualConnections.set(connection.id, {
      meta: {
        id: connection.id,
        uri: connection.uri,
        tags: [...connection.tags],
        state: this.getRawConnectionState(connection),
        acceptedAt: connectionAcceptedAt(connection)
      },
      connection: stored?.connection ?? connection
    });
  }

  /**
   * Restore the facet identity persisted by `init` (wake after
   * hibernation), then best-effort hydrate the virtual connections
   * from the root's WebSocket state.
   */
  async restoreFacetContext(): Promise<void> {
    // One read for all four keys: every agent's start does this, a root's
    // included.
    const stored = await this.#host.ctx.storage.get([
      FACET_FLAG_KEY,
      "cf_agents_facet_name",
      ROOT_JURISDICTION_KEY,
      "cf_agents_parent_path"
    ]);
    if (stored.get(FACET_FLAG_KEY)) this.#host._isFacet = true;

    const storedFacetName = stored.get("cf_agents_facet_name");
    if (typeof storedFacetName === "string") {
      this.#host._facetName = storedFacetName;
    }

    const storedJurisdiction = stored.get(ROOT_JURISDICTION_KEY);
    if (typeof storedJurisdiction === "string") {
      this.#rootJurisdiction = storedJurisdiction;
    }

    const storedParentPath = stored.get("cf_agents_parent_path");
    if (isValidParentPath(storedParentPath)) {
      this.#host._parentPath = storedParentPath;
    }

    // Its root handed them over with the init that started it.
    if (this.#virtualConnectionsHydrated) return;
    try {
      await this.hydrateConnectionsFromRoot();
    } catch (error) {
      console.warn(
        "[Agent] Unable to hydrate sub-agent WebSocket connections:",
        error
      );
    }
  }

  async hydrateConnectionsFromRoot(): Promise<void> {
    if (!this.#host._isFacet || this.#host._parentPath.length === 0) return;

    if (this.rootResolvesToSelf()) {
      // The root stub would resolve back to this blocked Durable Object
      // during startup. The facet view cannot see root-owned hibernated
      // sockets locally, so preserve liveness and skip best-effort hydration.
      return;
    }

    // A stub: this runs in the facet's start, which a root's own start can
    // be waiting on; through the channel the call would wait for that start.
    const root = this.rootStub();
    const metas = await root._cf_subAgentConnectionMetas(this.#host.selfPath);
    for (const meta of metas) {
      // A connection forwarded while the root read was in flight is fresher.
      if (!this.#virtualConnections.has(meta.id)) {
        this.#virtualConnections.set(meta.id, { meta });
      }
    }
    this.#virtualConnectionsHydrated = true;
  }

  getRawConnectionState(connection: Connection): unknown {
    return getConnectionRawState(connection);
  }

  getForwardedState(connection: Connection): unknown {
    const raw = this.getRawConnectionState(connection);
    if (raw == null || typeof raw !== "object") return raw;
    const { [CF_SUB_AGENT_OUTER_URL_KEY]: _, ...rest } = raw as Record<
      string,
      unknown
    >;
    return Object.keys(rest).length > 0 ? rest : null;
  }

  /**
   * Resolve the facet Fetcher for the match and forward the request to
   * it with `/sub/{class}/{name}` stripped.
   */
  async forward(
    req: Request,
    match: {
      childClass: string;
      childName: string;
      remainingPath: string;
    }
  ): Promise<Response> {
    let fetcher: { fetch(r: Request): Promise<Response> };
    try {
      fetcher = (await this.resolve(match.childClass, match.childName)) as {
        fetch(r: Request): Promise<Response>;
      };
    } catch (err) {
      // Keep the wire response terse: don't leak the parent's view of
      // exports or internal error text over HTTP. The full error is
      // still available to developers via worker logs / `console.error`.
      const message = err instanceof Error ? err.message : String(err);
      console.error("[agents] sub-agent route failed:", message);
      if (/null character/i.test(message) || /reserved/i.test(message)) {
        return new Response("Bad Request", { status: 400 });
      }
      return new Response("Not Found", { status: 404 });
    }

    // Rewrite the URL to strip the /sub/{class}/{name} prefix. The
    // child's own fetch then processes either its own request (if
    // no further /sub/... remains) or recurses into its own child.
    const rewritten = new URL(req.url);
    rewritten.pathname = match.remainingPath;
    const forwardedHeaders = new Headers(req.headers);
    const forwardedInit: RequestInit = {
      method: req.method,
      headers: forwardedHeaders
    };
    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      forwardedHeaders.set(SUB_AGENT_OUTER_URL_HEADER, req.url);
    }
    // Hand the body through as a stream. Reading it here (e.g.
    // `await req.arrayBuffer()`) materialises the entire body in the
    // parent DO's isolate, ahead of any application-level intake limit,
    // and re-materialises it once per `/sub/` hop — see #2015.
    if (req.body && req.method !== "GET" && req.method !== "HEAD") {
      forwardedInit.body = req.body;
    }
    const forwarded = new Request(rewritten, forwardedInit);
    return fetcher.fetch(forwarded);
  }

  /**
   * Bridge used by `getSubAgentByName`: resolve the facet and dispatch
   * one RPC method. Stateless — no cached references.
   */
  async invoke(
    className: string,
    name: string,
    method: string,
    args: unknown[]
  ): Promise<unknown> {
    await this.#host.__unsafe_ensureInitialized();
    const stub = await this.resolve(className, name);
    return await this.invokeStubMethod(stub, className, method, args);
  }

  /**
   * Bridge used by `parentAgent()` when the requested parent is itself
   * a facet (and therefore has no top-level env namespace). The root
   * receives the full root-first target path, then each hop delegates
   * to the next facet using that facet's own `ctx.facets`.
   */
  async invokePath(
    path: ReadonlyArray<{ className: string; name: string }>,
    method: string,
    args: unknown[]
  ): Promise<unknown> {
    await this.#host.__unsafe_ensureInitialized();
    const [self, next, ...rest] = path;
    if (!self) {
      throw new Error(`Sub-agent path invocation requires a non-empty path.`);
    }

    const ownClassName = (
      this.#host as unknown as { constructor: { name: string } }
    ).constructor.name;
    if (self.className !== ownClassName || self.name !== this.#host.name) {
      throw new Error(
        `Sub-agent path invocation reached ${ownClassName}("${this.#host.name}") ` +
          `but expected ${self.className}("${self.name}").`
      );
    }

    if (!next) {
      return await this.invokeStubMethod(
        this.#host,
        ownClassName,
        method,
        args
      );
    }

    const child = await this.resolve(next.className, next.name);
    if (rest.length === 0) {
      return await this.invokeStubMethod(child, next.className, method, args);
    }

    const bridge = child as DynamicAgentPathInvokeEndpoint;
    return await bridge._cf_invokeSubAgentPath([next, ...rest], method, args);
  }

  async invokeStubMethod(
    stub: unknown,
    className: string,
    method: string,
    args: unknown[]
  ): Promise<unknown> {
    // Must call `handle[method](...)` in one expression — extracting
    // via `const fn = handle[method]; fn.apply(handle, args)` breaks
    // the workerd RpcProperty binding. (Confirmed by the spike.)
    const handle = stub as unknown as Record<
      string,
      (...a: unknown[]) => Promise<unknown>
    >;
    if (typeof handle[method] !== "function") {
      throw new Error(`Method "${method}" not found on ${className}.`);
    }
    return await handle[method](...args);
  }

  /**
   * Initialize the host agent as a facet in a single RPC. Runs entirely
   * inside the child's isolate, so every storage write and `onStart()`
   * I/O is owned by the child DO.
   */
  async init(
    name: string,
    parentPath: ReadonlyArray<{ className: string; name: string }> = [],
    identityName = name,
    rootChannel?: RootFacetRpcSurface,
    rootJurisdiction?: string,
    connectionMetas?: DynamicAgentConnectionMeta[]
  ): Promise<void> {
    if (connectionMetas) {
      // From the root, which holds the sockets: known before the start
      // below, which then does not ask the root for them.
      for (const meta of connectionMetas) {
        // One forwarded since the root read them is fresher.
        if (!this.#virtualConnections.has(meta.id)) {
          this.#virtualConnections.set(meta.id, { meta });
        }
      }
      this.#virtualConnectionsHydrated = true;
    }
    if (rootJurisdiction && rootJurisdiction !== this.#rootJurisdiction) {
      this.#rootJurisdiction = rootJurisdiction;
      await this.#host.ctx.storage.put(ROOT_JURISDICTION_KEY, rootJurisdiction);
    }
    if (rootChannel) {
      // Kept past this call; the newest one replaces the last.
      const kept = (
        rootChannel as RootFacetRpcSurface & { dup?: () => RootFacetRpcSurface }
      ).dup?.();
      const previous = this.#rootChannel as
        | (RootFacetRpcSurface & { [Symbol.dispose]?: () => void })
        | undefined;
      this.#rootChannel = kept ?? rootChannel;
      if (previous && previous !== this.#rootChannel) {
        previous[Symbol.dispose]?.();
      }
    }
    const routedName = this.#host.lifecycle.name;
    if (routedName !== identityName) {
      throw new Error(
        `Facet bootstrap mismatch: expected routed identity "${identityName}" but got "${routedName}". ` +
          `This usually means the parent passed the wrong id to ctx.facets.get(). ` +
          `See _cf_resolveSubAgent.`
      );
    }

    this.#host._isFacet = true;
    this.#holdRootChannel();
    this.#host._facetName = name;
    this.#host._parentPath = parentPath as AgentPathStep[];
    // The parent initializes the child on every `subAgent()` call, and its
    // identity does not change: one read says whether the keys are stored
    // as given (a facet that wiped its storage has none), instead of three
    // writes each time.
    const identity: Array<[string, unknown]> = [
      [FACET_FLAG_KEY, true],
      ["cf_agents_facet_name", name],
      ["cf_agents_parent_path", parentPath]
    ];
    const stored = await this.#host.ctx.storage.get(
      identity.map(([key]) => key)
    );
    if (
      identity.some(
        ([key, value]) =>
          JSON.stringify(stored.get(key)) !== JSON.stringify(value)
      )
    ) {
      // Persist the agent-specific facet keys in parallel.
      await Promise.all(
        identity.map(([key, value]) => this.#host.ctx.storage.put(key, value))
      );
    }
    // Fire onStart() now since native RPC bypasses lifecycle fetch, which is the
    // entry point that normally triggers it. Protocol broadcasts during this
    // bootstrap window are safe: on a facet `getConnections()` returns only
    // virtual sub-agent connections and `broadcast()` routes to the parent
    // bridge, so neither touches the parent's own WebSocket handles (#1679).
    await this.#host.__unsafe_ensureInitialized();
  }
}

/**
 * @internal The state a facet keeps for a socket when a relayed message
 * brings the root's copy. Each part is its own once this facet has written
 * it and the socket is addressed to it; a facet the socket only passes
 * through keeps its own state while its write is in flight, and never
 * writes the event-log flag. Until then the part is the root's.
 */
export function relayedConnectionState(
  ours: unknown,
  root: unknown,
  pending: { stateIsOurs: boolean; flagIsOurs: boolean }
): unknown {
  const state = pending.stateIsOurs ? ours : root;
  const flagSource = pending.flagIsOurs ? ours : root;
  const flag = isPlainRecord(flagSource)
    ? flagSource[CF_EVENT_LOGS_KEY]
    : undefined;
  const base = withoutEventLogFlag(state);
  if (flag === undefined) return base;
  return { ...(isPlainRecord(base) ? base : {}), [CF_EVENT_LOGS_KEY]: flag };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
