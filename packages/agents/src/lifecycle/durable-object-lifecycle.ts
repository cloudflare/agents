import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";
import { armFacetWake, registerFacetWakeArmer } from "./facet-wake";
import { liveWakePhase, registerLiveWakePhase } from "./live-wake";

import { publishDiagnosticsEvent } from "../observability/diagnostics";
import {
  CapabilityRunner,
  type DurableObjectCapability,
  type LifecycleEvent,
  type LifecycleEventSink
} from "./capability-runner";
import { backoffDelay } from "../retries";
import { abortWithoutAlarmRetry } from "./abort";
import {
  HOST_SCHEMA_ID,
  LIFECYCLE_SCHEMA_ID,
  type LifecycleSchema,
  registerSchemaHandles,
  SchemaVersions
} from "./schema";
import { JobDriver, type JobDeferral, type JobDispatch } from "./job-driver";
import {
  HOST_JOB_CAPABILITY,
  JobQueue,
  type LifecycleJob,
  type LifecycleJobs,
  type LifecycleJobPushOptions
} from "./job-queue";
import {
  bindLifecycleCapability,
  capabilityInstallOrder,
  checkDerivedName,
  instanceSuffix,
  lifecycleCapabilityId,
  LifecycleCapability,
  type LifecycleHostContextScope,
  type LifecycleRouteAddress,
  type LifecycleServices,
  type LifecycleStatus
} from "./capability";
import {
  runInLifecycleHostContext,
  runWithoutCurrentAgent,
  type LifecycleObject
} from "./current-agent";
import { isBenignTeardownError } from "./transport-errors";
import type { WSMessage } from "./types";

export {
  type CapabilityRequestContext,
  type CapabilityWebSocketUpgradeContext,
  type LifecycleEvent,
  type CapabilityStartContext,
  type DurableObjectCapability,
  type MemoryLimitContext
} from "./capability-runner";
export {
  type LifecycleJobContext,
  type LifecycleJobs,
  type LifecycleJob,
  type LifecycleJobOutcome,
  type LifecycleJobPushOptions
} from "./job-queue";
export * from "./types";

const LEGACY_NAME_STORAGE_KEY = "__ps_name";

/**
 * Route envelope and job owner of the facet wake. A facet has no alarm:
 * its Lifecycle asks its root to hold one job per facet path ("arm"), and
 * the root calls down to run the facet's due jobs ("drive").
 */
const FACET_WAKE = "cf:facet-wake";

/**
 * How long the root waits on a facet's drive before it lets the call run on
 * by itself: a slow job in one facet must not hold the root's own jobs and
 * the facet's siblings for the job's whole length.
 */
const FACET_DRIVE_BUDGET_MS = 5_000;
/** The root's wake for a facet whose drive outran the budget or was busy. */
const FACET_DRIVE_RECHECK_MS = 30_000;
/**
 * Drives of one facet path that may end without a reply (the isolate was
 * reset, for example by a job over the memory limit, which takes the root
 * with it) before the root backs off that path.
 */
const FACET_DRIVE_UNREPORTED_LIMIT = 3;
/** Longest back-off between drives of a path that keeps ending unreported. */
const FACET_DRIVE_MAX_BACKOFF_MS = 60 * 60_000;

type FacetDriveCount = { readonly count: number; readonly at: number };

/** The root's storage key counting one path's drives that never replied. */
function facetDriveKey(key: string): string {
  return `cf_agents:facet_drives:${key}`;
}

/** When a path whose drives keep ending unreported may be driven again. */
function facetDriveNotBefore(drives: FacetDriveCount | undefined): number {
  if (!drives || drives.count < FACET_DRIVE_UNREPORTED_LIMIT) return 0;
  const over = drives.count - FACET_DRIVE_UNREPORTED_LIMIT;
  // No jitter: this is recomputed from the stored count on every check, so
  // the same count must give the same time.
  return (
    drives.at +
    backoffDelay(over + 1, {
      baseMs: FACET_DRIVE_RECHECK_MS,
      maxMs: FACET_DRIVE_MAX_BACKOFF_MS,
      jitter: false
    })
  );
}

/**
 * In a facet, per job: its attempts that started and never settled. A job
 * over the memory limit there resets the whole tree before the facet can
 * count a strike, and its owner may rewrite the row (and its attempt count)
 * on the next start, so the count is kept apart from the row.
 */
const FACET_UNSETTLED_PREFIX = "cf_agents:facet_unsettled:";

/** Unsettled attempts after which a facet seals the job instead of running it. */
const FACET_UNSETTLED_LIMIT = 3;

/** First wait before a facet reports its wake again after a failed report. */
const FACET_REPORT_RETRY_MS = 100;
/** Longest wait between report retries. */
const FACET_REPORT_RETRY_MAX_MS = 30_000;

/**
 * TEMPORARY: owners that hand over rows an earlier release kept on the root
 * for a facet. Each joins this list in the change that moves it into the
 * facet's own queue.
 */
const LEGACY_HANDOVER_OWNERS: readonly string[] = [
  "queue",
  "scheduler",
  "tasks"
];

type FacetWakeMessage =
  | {
      readonly type: "arm";
      readonly time: number | null;
      readonly stamp: number;
    }
  | { readonly type: "drive" };

/** A facet's drive reply: its next due time, or busy with another drive. */
type FacetDriveReply =
  | { readonly next: number | null; readonly stamp: number }
  | { readonly busy: true };

/** The root's wake job payload: the facet's address and its latest stamp. */
type FacetWakePayload = LifecycleRouteAddress & { readonly stamp?: number };

/**
 * The root's wake job for one facet path: its own owner id, so a facet that
 * keeps failing holds back only its own wake and not its siblings'.
 */
function facetWakeOwner(key: string): string {
  return `${FACET_WAKE}:${key}`;
}

function facetWakeJobId(key: string): string {
  return `facet:${key}`;
}

function mutableRequest(request: Request): Request {
  return new Request(request);
}

/**
 * Decode props from the internal lifecycle props header.
 *
 * Handles both base64-encoded lifecycle props and, for
 * backwards compatibility with stubs/requests created by older versions,
 * raw JSON. Base64 never starts with `{` or `[`, so a leading brace/bracket
 * unambiguously identifies the legacy raw-JSON form.
 */
function decodeProps(header: string): unknown {
  const trimmed = header.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const binary = atob(header);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Internal envelope transported between routed Lifecycle instances. */
export type LifecycleRouteEnvelope = {
  readonly capability: string;
  readonly source: LifecycleRouteAddress | undefined;
  readonly payload: unknown;
};

/** Internal transport supplied by a host with routed child Lifecycles. */
export type LifecycleRouteTransport = {
  readonly source: LifecycleRouteAddress | undefined;
  /**
   * The class and name of the root this object's tree hangs from, itself at
   * a root: the same string everywhere in the tree (see `live-wake.ts`).
   */
  readonly treeRoot: string;
  readonly toRoot: (envelope: LifecycleRouteEnvelope) => Promise<unknown>;
  readonly to: (
    target: LifecycleRouteAddress,
    envelope: LifecycleRouteEnvelope
  ) => Promise<unknown>;
};

/**
 * The response to a failed `fetch` when the host's `onFetchError` gives none.
 * It never carries the error: its message and stack can reveal internals to
 * callers that are not authenticated.
 */
function defaultFetchErrorResponse(request: Request): Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Internal Server Error", { status: 500 });
  }
  // Accept the socket and close it at once: browsers show a failed upgrade's
  // close code, but devtools hide the body of an HTTP error response to one.
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(1011, "Uncaught exception during session setup");
  return new Response(null, { status: 101, webSocket: pair[0] });
}

type LifecycleHost<Env extends object, Props extends object> = LifecycleObject<
  Env,
  Props
> & {
  readonly ctx: DurableObjectState;
  readonly constructor: { readonly name: string };
};

/**
 * Boundary wrapping user callbacks that capabilities run through
 * `LifecycleServices.runInHostContext`. The default boundary is
 * {@link runInLifecycleHostContext}; a host composition root may substitute
 * its own invocation wrapper (Agent adds tracing span scope). The optional
 * scope carries the live connection/request the callback runs on behalf of.
 */
export type LifecycleHostInvoker = <T>(
  run: () => T,
  scope?: LifecycleHostContextScope
) => T;

const lifecycleEventSinks = new WeakMap<object, LifecycleEventSink>();
const lifecycleRouteTransports = new WeakMap<object, LifecycleRouteTransport>();
const lifecycleHostInvokers = new WeakMap<object, LifecycleHostInvoker>();
const facetWakeForgetters = new WeakMap<
  object,
  (key: string) => Promise<void>
>();

export { armFacetWake };

/**
 * @internal At the root: drop the wake jobs of a facet path and every path
 * below it, when that sub-tree is deleted.
 */
const schemaForgetters = new WeakMap<object, (id: string) => void>();

/**
 * @internal Drop capability `id`'s schema version in `lifecycle`, so its
 * migration steps run again (tests that re-run a migration).
 */
export function forgetSchemaVersion(lifecycle: object, id: string): void {
  schemaForgetters.get(lifecycle)?.(id);
}

/** What a Lifecycle holds, by capability id. */
export type LifecycleInstances = {
  /** Installed capability ids, in install order. */
  readonly installed: readonly string[];
  /**
   * With `stored`: ids that hold data here but are not installed: owners
   * of queued jobs, and named instances' tables (`__n_` / `__c_`).
   */
  readonly stored?: readonly string[];
};

const instanceListers = new WeakMap<
  object,
  (stored: boolean) => LifecycleInstances
>();

/**
 * @internal The capability instances of `lifecycle`. `stored` also reads
 * what is kept for instances nobody installed; it scans the schema and the
 * job queue, so never call it on a hot path.
 */
export function lifecycleInstances(
  lifecycle: object,
  options: { stored?: boolean } = {}
): LifecycleInstances {
  const list = instanceListers.get(lifecycle);
  if (!list) throw new Error("Not a Lifecycle");
  return list(options.stored ?? false);
}

export function forgetFacetWakes(
  lifecycle: object,
  key: string
): Promise<void> {
  return facetWakeForgetters.get(lifecycle)?.(key) ?? Promise.resolve();
}

/**
 * Startup tokens of the Lifecycles whose startup the current async context
 * is running inside. The scope holds opaque tokens, never a Lifecycle: every
 * promise reaction created during startup keeps this async context, and
 * workerd does not trace async context values during GC. A pending promise
 * stored on a capability would otherwise keep an evicted object alive.
 */
const lifecycleStartupScope = new AsyncLocalStorage<ReadonlySet<object>>();

/** @internal Adapt the host invocation boundary at a composition root. */
export function setLifecycleHostInvoker<
  Env extends object,
  Props extends object
>(lifecycle: Lifecycle<Env, Props>, invoker: LifecycleHostInvoker): void {
  lifecycleHostInvokers.set(lifecycle, invoker);
}

/** @internal Supply a host's routed Lifecycle transport. */
export function setLifecycleRouteTransport<
  Env extends object,
  Props extends object
>(lifecycle: Lifecycle<Env, Props>, transport: LifecycleRouteTransport): void {
  lifecycleRouteTransports.set(lifecycle, transport);
}

/** @internal Adapt Lifecycle's default diagnostics sink at a composition root. */
export function setLifecycleEventSink<Env extends object, Props extends object>(
  lifecycle: Lifecycle<Env, Props>,
  sink: LifecycleEventSink
): void {
  lifecycleEventSinks.set(lifecycle, sink);
}

/** Configuration accepted when constructing a {@link Lifecycle}. */
export type LifecycleOptions = {
  /**
   * Consecutive alarm invocations that may end in a Durable Object
   * memory-limit reset before the circuit breaker (#1825) seals recovery
   * work instead of backing it off. Default: 3.
   */
  readonly maxAlarmMemoryLimitStrikes?: number;
};

/**
 * Installs and coordinates the runtime lifecycle for a Durable Object.
 *
 * Construct this as an instance field on a class that directly extends
 * `DurableObject`, then call {@link Lifecycle.installHandlers}
 * from that class's constructor.
 */
/**
 * A named instance's jobs handle: every job id it sees is its own, and is
 * stored as `<id>:<job id>`, since a job id is unique in the queue whoever
 * owns it.
 */
function namedInstanceJobs(
  jobs: LifecycleJobs,
  capabilityId: string
): LifecycleJobs {
  const prefix = `${capabilityId}:`;
  const stored = (id: string) => `${prefix}${id}`;
  return Object.freeze({
    // A job with no id gets one here, so it is stored under the prefix too.
    push: async (options: LifecycleJobPushOptions) =>
      ownJob(
        await jobs.push({
          ...options,
          id: stored(options.id ?? crypto.randomUUID())
        }),
        prefix
      ),
    cancel: (id: string) => jobs.cancel(stored(id)),
    reschedule: (id: string, time: number) => jobs.reschedule(stored(id), time),
    get: (id: string) => {
      const job = jobs.get(stored(id));
      return job && ownJob(job, prefix);
    },
    list: () => jobs.list().map((job) => ownJob(job, prefix)),
    rearm: () => jobs.rearm(),
    attemptsCounted: (id: string) => jobs.attemptsCounted(stored(id))
  });
}

/** A stored job as its named instance sees it: its id without the prefix. */
function ownJob(job: LifecycleJob, prefix: string): LifecycleJob {
  return job.id.startsWith(prefix)
    ? { ...job, id: job.id.slice(prefix.length) }
    : job;
}

/** A named instance's event payload carries its name. */
function withInstance(payload: unknown, instance: string): unknown {
  return payload !== null && typeof payload === "object"
    ? { ...(payload as object), instance }
    : { value: payload, instance };
}

/** The dispatch hooks a catch-all can monopolize; uniqueness is per hook. */
const CATCH_ALL_HOOKS = ["onRequest", "onWebSocketUpgrade"] as const;

export class Lifecycle<
  Env extends object = Cloudflare.Env,
  Props extends object = object
> {
  readonly #host: LifecycleHost<Env, Props>;
  readonly #ctx: DurableObjectState;
  readonly #parentClassName: string;
  readonly #capabilities: DurableObjectCapability<Props>[] = [];
  readonly #capabilityRunner = new CapabilityRunner<Props>(
    () => this.#capabilities
  );
  readonly #jobQueue: JobQueue;
  readonly #jobDriver: JobDriver;

  #status: LifecycleStatus = "zero";
  #alarmRearmQueue: Promise<void> = Promise.resolve();
  #rearmRequestedDuringStart = false;
  #pendingEvents: LifecycleEvent[] = [];
  #alarmsDisabled = false;
  #capabilitiesLocked = false;
  #handlersInstalled = false;

  /**
   * Construct and install a lifecycle in one explicit operation.
   *
   * @param host - The Durable Object whose runtime handlers the lifecycle owns.
   * @returns The installed lifecycle.
   */
  static install<Env extends object, Props extends object = object>(
    host: DurableObject<Env>,
    options?: LifecycleOptions
  ): Lifecycle<Env, Props> {
    const lifecycle = new Lifecycle<Env, Props>(host, options);
    lifecycle.installHandlers();
    return lifecycle;
  }

  /**
   * Bind a lifecycle to a Durable Object instance without mutating its handlers.
   *
   * @param host - The Durable Object whose runtime lifecycle this object owns.
   * @param options - Policy configuration for this lifecycle.
   */
  constructor(host: DurableObject<Env>, options?: LifecycleOptions) {
    // SAFETY: DurableObject exposes ctx as protected to subclasses. The
    // lifecycle is constructed by that subclass with `this`, so this boundary
    // accesses the same runtime-owned context without exposing it publicly.
    this.#host = host as unknown as LifecycleHost<Env, Props>;
    this.#ctx = this.#host.ctx;
    this.#parentClassName = this.#host.constructor.name;
    this.#schemaVersions = new SchemaVersions(this.#ctx.storage);
    // The queue's columns are recorded under the Lifecycle's own entry.
    this.#jobQueue = new JobQueue(
      this.#ctx.storage,
      this.#schemaVersions.forCapability(
        LIFECYCLE_SCHEMA_ID,
        () => this.#status === "starting"
      )
    );
    facetWakeForgetters.set(this, (key) => this.#forgetFacetWakes(key));
    instanceListers.set(this, (stored) => this.#instances(stored));
    schemaForgetters.set(this, (id) => this.#schemaVersions.forget(id));
    registerLiveWakePhase(this, () => this.#liveWakePhase());
    registerFacetWakeArmer(this, (address, time) =>
      this.#holdFacetWake(address, time, 0)
    );
    this.#jobDriver = new JobDriver({
      queue: this.#jobQueue,
      storage: this.#ctx.storage,
      disabled: () => this.#alarmsDisabled,
      started: () => this.isStarted(),
      liveWakePhase: () => this.#liveWakePhase(),
      resolveDispatch: (owner) => this.#resolveJobDispatch(owner),
      maxMemoryLimitStrikes: () => options?.maxAlarmMemoryLimitStrikes,
      onMemoryLimit: async (context) => {
        // Capabilities first (each best-effort inside the runner), then the
        // host hook — a failed capability policy must not silence the host's.
        await this.#capabilityRunner.memoryLimit(context);
        await runInLifecycleHostContext({ host: this.#host }, () =>
          this.#host.onAlarmMemoryLimit?.(context)
        );
      },
      emit: (type, payload) =>
        this.#emitCapabilityEvent({ source: "lifecycle", type, payload }),
      rearm: (deferral) => this.#rearm(deferral),
      drivenByRoot: () => this.#drivingFromRoot,
      commitAttempt: async (jobId, live) => {
        if (!this.#drivingFromRoot) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          return false;
        }
        const kv = this.#ctx.storage.kv;
        const key = FACET_UNSETTLED_PREFIX + jobId;
        const unsettled = kv.get<number>(key) ?? 0;
        // A wake for an attempt still running here renews it: no new
        // attempt, so nothing to count.
        if (!live) {
          if (unsettled >= FACET_UNSETTLED_LIMIT) {
            kv.delete(key);
            return true;
          }
          kv.put(key, unsettled + 1);
        }
        await this.#ctx.storage.sync();
        return false;
      },
      attemptSettled: (jobId) => this.#clearFacetUnsettled(jobId),
      armFallback: async (time) => {
        if (this.#facetAddress()) return;
        await this.#ctx.storage.setAlarm(time);
      },
      // Deferred a tick so the current invocation settles (its RPC/alarm
      // completes and its writes confirm) before the instance resets —
      // `abort()` throws an uncatchable error, mirroring Agent.destroy().
      reset: (reason) => {
        setTimeout(() => abortWithoutAlarmRetry(this.#ctx, reason), 0);
      }
    });
  }

  /**
   * Install platform fetch, alarm, and hibernating WebSocket handlers.
   *
   * Existing handlers are preserved for framework-owned dispatch such as the
   * Agent's sub-agent router and alarm circuit breaker. Calling this method
   * more than once is an error.
   */
  installHandlers(): void {
    if (this.#handlersInstalled) {
      throw new Error(
        "Durable Object lifecycle handlers are already installed"
      );
    }
    this.#handlersInstalled = true;

    const handlers = {
      fetch: this.fetch.bind(this),
      alarm: this.alarm.bind(this),
      webSocketMessage: this.webSocketMessage.bind(this),
      webSocketClose: this.webSocketClose.bind(this),
      webSocketError: this.webSocketError.bind(this)
    };
    for (const [name, handler] of Object.entries(handlers)) {
      if (name in this.#host) continue;
      Object.defineProperty(this.#host, name, {
        value: handler,
        configurable: true
      });
    }
  }

  /**
   * Add a reusable capability before this lifecycle starts.
   *
   * Capabilities dispatch in registration order, except that a capability
   * declaring `claims: "catch-all"` always comes last, whenever it was
   * installed. Catch-alls are unique per dispatch hook: two may coexist
   * when they claim disjoint traffic (one `onRequest`, one
   * `onWebSocketUpgrade`), but a second catch-all for the same hook could
   * never be reached and is refused.
   *
   * @param capability - The capability to add.
   * @returns This lifecycle.
   */
  use(capability: DurableObjectCapability<Props>): this {
    if (this.#capabilitiesLocked) {
      throw new Error("Lifecycle capabilities must be added before startup");
    }
    // What it composes is installed first, in order, then the capability.
    const order =
      capability instanceof LifecycleCapability
        ? capabilityInstallOrder(capability)
        : [capability];
    // The capability given here was not reached through a composer; what
    // it composes was.
    if (capability instanceof LifecycleCapability) {
      checkDerivedName(capability, false);
    }
    for (const each of order) {
      this.#useOne(each as DurableObjectCapability<Props>);
    }
    return this;
  }

  #useOne(capability: DurableObjectCapability<Props>): void {
    const capabilityId = lifecycleCapabilityId(capability);
    if (
      capabilityId &&
      this.#capabilities.some(
        (candidate) => lifecycleCapabilityId(candidate) === capabilityId
      )
    ) {
      const instance = capability as LifecycleCapability;
      const className = capability.constructor.name;
      throw new Error(
        instance.instanceName === undefined
          ? `The default ${className} is already installed. Give this one a name: new ${className}({ name: "…" })`
          : `${className} instance ${JSON.stringify(instance.instanceName)} is already installed. Give this one another name: new ${className}({ name: "…" })`
      );
    }

    const catchAllIndex = this.#capabilities.findIndex(
      (candidate) => candidate.claims === "catch-all"
    );
    if (capability.claims === "catch-all") {
      for (const hook of CATCH_ALL_HOOKS) {
        if (!capability[hook]) continue;
        const rival = this.#capabilities.find(
          (candidate) => candidate.claims === "catch-all" && candidate[hook]
        );
        if (!rival) continue;
        const installed = lifecycleCapabilityId(rival);
        throw new Error(
          `Lifecycle already has a catch-all for ${hook}${
            installed ? ` (${JSON.stringify(installed)})` : ""
          }; a second one could never be reached`
        );
      }
      this.#capabilities.push(capability);
    } else {
      this.#capabilities.splice(
        catchAllIndex === -1 ? this.#capabilities.length : catchAllIndex,
        0,
        capability
      );
    }

    if (capability instanceof LifecycleCapability) {
      bindLifecycleCapability(
        capability,
        this.#servicesForCapability(
          capability.capabilityId,
          capability.instanceName
        )
      );
    }
  }

  #instances(stored: boolean): LifecycleInstances {
    const installed = this.#capabilities
      .map((capability) => lifecycleCapabilityId(capability))
      .filter((id): id is string => id !== undefined);
    if (!stored) return { installed };
    const known = new Set(installed);
    const found = new Set<string>();
    if (this.#jobQueue.hasJobs()) {
      for (const { capability } of this.#ctx.storage.sql
        .exec<{ capability: string }>(
          "SELECT DISTINCT capability FROM cf_agents_jobs"
        )
        .toArray()) {
        if (capability === HOST_JOB_CAPABILITY) continue;
        if (capability.startsWith(`${FACET_WAKE}:`)) continue;
        if (!known.has(capability)) found.add(capability);
      }
    }
    // A named instance's tables end with its suffix; tables whose suffix no
    // installed instance has are listed by name.
    // A table name does not say its kind, only its instance's suffix: a
    // table is listed when no installed instance has that suffix.
    const suffixes = new Set(
      this.#capabilities.flatMap((capability) =>
        capability instanceof LifecycleCapability &&
        capability.instanceName !== undefined
          ? [instanceSuffix(capability.instanceName)]
          : []
      )
    );
    for (const { name } of this.#ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cf_agents_%'"
      )
      .toArray()) {
      const at = name.search(/__[nc]_/);
      if (at === -1) continue;
      if (!suffixes.has(name.slice(at))) found.add(name);
    }
    return { installed, stored: [...found] };
  }

  #servicesForCapability(
    capabilityId: string,
    instanceName?: string
  ): LifecycleServices {
    // A named instance's job ids, socket tags and event payloads carry its
    // id; the default instance's are today's, untouched.
    const named = instanceName !== undefined;
    const tag = (value: string) => (named ? `${capabilityId}:${value}` : value);
    const lifecycle = this;
    const envelope = (payload: unknown): LifecycleRouteEnvelope => ({
      capability: capabilityId,
      source: lifecycleRouteTransports.get(lifecycle)?.source,
      payload
    });
    const services: LifecycleServices = Object.freeze({
      get name() {
        return lifecycle.name;
      },
      className: this.#parentClassName,
      storage: this.#ctx.storage,
      sockets: Object.freeze({
        accept: (ws: WebSocket, tags: string[]) =>
          this.#ctx.acceptWebSocket(ws, named ? tags.map(tag) : tags),
        get: (value?: string) =>
          this.#ctx.getWebSockets(
            value === undefined || !named ? value : tag(value)
          )
      }),
      ready: () => this.#readyForCapabilityOperation(),
      status: () => this.#status,
      jobs: named
        ? namedInstanceJobs(this.#jobsForOwner(capabilityId), capabilityId)
        : this.#jobsForOwner(capabilityId),
      trackAlarmWork: (work: Promise<unknown>) =>
        this.#jobDriver.trackAlarmWork(work),
      runInHostContext: async (
        fn: () => unknown,
        scope?: LifecycleHostContextScope
      ) => this.#runInHostBoundary(fn, scope),
      events: Object.freeze({
        emit: (type: string, payload: unknown) =>
          this.#emitCapabilityEvent({
            // The kind's event, on the kind's channel; the payload says
            // which instance.
            source: named
              ? capabilityId.slice(0, -(instanceName.length + 1))
              : capabilityId,
            type,
            payload: named ? withInstance(payload, instanceName) : payload
          })
      }),
      // Written once at the end of startup; at once after a later migrate.
      schema: this.#schemaVersions.forCapability(
        capabilityId,
        () => this.#status === "starting"
      ),
      routes: Object.freeze({
        get source() {
          return lifecycleRouteTransports.get(lifecycle)?.source;
        },
        toRoot: (payload: unknown) => {
          const transport = lifecycleRouteTransports.get(lifecycle);
          return transport
            ? transport.toRoot(envelope(payload))
            : this.#dispatchRoute(envelope(payload));
        },
        to: (target: LifecycleRouteAddress, payload: unknown) => {
          const transport = lifecycleRouteTransports.get(lifecycle);
          if (!transport) {
            throw new Error(
              "Lifecycle has no transport for routed capabilities"
            );
          }
          return transport.to(target, envelope(payload));
        }
      })
    });
    // A capability reaches the facet wake through its services object.
    registerFacetWakeArmer(services, (address, time) =>
      this.#holdFacetWake(address, time, 0)
    );
    registerLiveWakePhase(services, () => this.#liveWakePhase());
    registerSchemaHandles(services, (id) =>
      this.#schemaVersions.forCapability(id, () => this.#status === "starting")
    );
    return services;
  }

  /**
   * Run a user callback inside the host invocation boundary — plain host
   * context by default, or the composition root's substitute (Agent installs
   * its tracing invocation scope).
   */
  #runInHostBoundary(
    fn: () => unknown,
    scope?: LifecycleHostContextScope
  ): Promise<unknown> {
    const boundary = lifecycleHostInvokers.get(this);
    return Promise.resolve(
      boundary
        ? boundary(fn, scope)
        : runInLifecycleHostContext(
            {
              host: this.#host,
              connection: scope?.connection,
              request: scope?.request
            },
            fn
          )
    );
  }

  #readyForCapabilityOperation(): Promise<void> {
    return this.#ensureInitialized();
  }

  async #dispatchRoute(envelope: LifecycleRouteEnvelope): Promise<unknown> {
    if (envelope.capability === FACET_WAKE) return this.#onFacetWake(envelope);
    await this.#ensureInitialized();
    return runWithoutCurrentAgent(() =>
      this.#capabilityRunner.route(envelope.capability, {
        source: envelope.source,
        payload: envelope.payload
      })
    );
  }

  /** @internal Deliver a generic capability envelope to this Lifecycle. */
  route(envelope: LifecycleRouteEnvelope): Promise<unknown> {
    return this.#dispatchRoute(envelope);
  }

  /** This Lifecycle's address when it runs in a facet, else undefined. */
  #facetAddress(): LifecycleRouteAddress | undefined {
    return lifecycleRouteTransports.get(this)?.source;
  }

  /** Where this tree's live wakes lie; a Lifecycle on its own is a root. */
  #liveWakePhase(): number {
    return liveWakePhase(
      lifecycleRouteTransports.get(this)?.treeRoot ??
        `${this.#parentClassName}:${this.name}`
    );
  }

  /** True while the root is driving this facet's jobs. */
  #drivingFromRoot = false;
  /**
   * The wake time this facet last gave its root. It starts as "none": a
   * facet with no jobs has nothing to tell, and a stale wake the root still
   * holds for it drives it once and is dropped. A facet that starts with
   * jobs still reports them once, in case the root lost its wake.
   */
  #reportedWake: number | null = null;

  async #onFacetWake(envelope: LifecycleRouteEnvelope): Promise<unknown> {
    const message = envelope.payload as FacetWakeMessage;
    if (message.type === "arm") {
      // At the root: hold, move or drop the one wake job for that facet.
      if (!envelope.source) {
        throw new Error("A facet wake needs the facet's address");
      }
      await this.#holdFacetWake(envelope.source, message.time, message.stamp);
      return true;
    }
    // One drive at a time: a root that let a slow drive run on asks again
    // later, and must not start the same jobs twice meanwhile.
    if (this.#drivingFromRoot) return { busy: true } satisfies FacetDriveReply;
    // In the facet: run its due jobs as a root's alarm would, and reply with
    // the next due time. The reply re-arms the root's job, so no report is
    // sent meanwhile; the reply is also what makes the job rows durable
    // before the root acts on it.
    this.#drivingFromRoot = true;
    this.#driveDeferral = undefined;
    try {
      await this.alarm();
    } catch (error) {
      // The driver already held or retried the failing job and re-armed;
      // the root must not treat the facet as failed for it.
      console.error(this.#errorLogPrefix("facet wake"), error);
    } finally {
      this.#drivingFromRoot = false;
    }
    // A held owner's jobs wake after their hold, as at a root.
    const next = this.#wakeTime(this.#driveDeferral);
    this.#driveDeferral = undefined;
    this.#reportedWake = next;
    return { next, stamp: this.#nextWakeStamp() } satisfies FacetDriveReply;
  }

  #lastWakeStamp = 0;

  /**
   * Order this facet's wake messages, so the root never lets an older one
   * (a drive reply that crossed a newer report) replace a newer one.
   */
  #nextWakeStamp(): number {
    this.#lastWakeStamp = Math.max(Date.now(), this.#lastWakeStamp + 1);
    return this.#lastWakeStamp;
  }

  /**
   * At the root: hold, move or drop the wake job of one facet path. A path
   * whose drives keep ending without a reply is not woken before its
   * back-off ends, however often the facet reports. A message older than
   * the one the wake already holds is ignored.
   */
  async #holdFacetWake(
    address: LifecycleRouteAddress,
    time: number | null,
    stamp: number
  ): Promise<void> {
    const jobs = this.#jobsForOwner(facetWakeOwner(address.key));
    const id = facetWakeJobId(address.key);
    const held = jobs.get(id)?.payload as FacetWakePayload | undefined;
    if ((held?.stamp ?? 0) > stamp) return;
    if (time === null) {
      await jobs.cancel(id);
      return;
    }
    const notBefore = facetDriveNotBefore(
      this.#ctx.storage.kv.get<FacetDriveCount>(facetDriveKey(address.key))
    );
    await jobs.push({
      id,
      fn: "wake",
      time: Math.max(time, notBefore),
      payload: {
        key: address.key,
        data: address.data,
        stamp
      } satisfies FacetWakePayload
    });
  }

  /**
   * At the root, on start: make every facet's wake due now (within its
   * back-off). A root that starts may have been reset with its whole tree,
   * and a facet's own start is what recovers its interrupted work, so each
   * facet with jobs is woken once instead of at its next due time. Returns
   * whether any wake moved.
   */
  #facetWakesDueNow(): boolean {
    if (!this.#jobQueue.hasJobs()) return false;
    const now = Date.now();
    const prefix = `${FACET_WAKE}:`;
    const rows = this.#ctx.storage.sql
      .exec<{ capability: string; time: number }>(
        `SELECT capability, time FROM cf_agents_jobs
         WHERE substr(capability, 1, ?) = ?`,
        prefix.length,
        prefix
      )
      .toArray();
    let moved = false;
    for (const { capability, time } of rows) {
      const path = capability.slice(prefix.length);
      // Driven at once, even when its last drive never replied: that is
      // most often an ordinary drive the reset cut off, and a job that keeps
      // ending the isolate is sealed by the facet's own count of unsettled
      // attempts. Only a path whose drives keep dying (the back-off, from
      // the third) waits.
      const drives = this.#ctx.storage.kv.get<FacetDriveCount>(
        facetDriveKey(path)
      );
      const target = Math.max(Math.min(time, now), facetDriveNotBefore(drives));
      if (target === time) {
        // Already due: the alarm may still be a fallback set further out
        // (by the drive the reset cut off), so it is set again. Not when
        // this start runs inside an alarm, whose scan drives it anyway.
        if (time <= now && this.#alarmsRunning === 0) moved = true;
        continue;
      }
      // Retimed in place: its attempt count is the sign that the last drive
      // crashed, which the scan reads to run other owners' jobs first.
      this.#jobQueue.setTime(facetWakeJobId(path), target);
      moved = true;
    }
    return moved;
  }

  /**
   * At the root: drop the wake jobs of a facet path and its descendants,
   * when the sub-tree is deleted.
   */
  async #forgetFacetWakes(key: string): Promise<void> {
    if (!this.#jobQueue.hasJobs()) return;
    const owner = facetWakeOwner(key);
    const rows = this.#ctx.storage.sql
      .exec<{ capability: string }>(
        `SELECT capability FROM cf_agents_jobs
         WHERE capability = ? OR substr(capability, 1, ?) = ?`,
        owner,
        owner.length + 1,
        `${owner}/`
      )
      .toArray();
    for (const { capability } of rows) {
      const path = capability.slice(FACET_WAKE.length + 1);
      await this.#jobsForOwner(capability).cancel(facetWakeJobId(path));
      this.#ctx.storage.kv.delete(facetDriveKey(path));
    }
    // TEMPORARY: rows an earlier release kept on the root for this facet
    // sub-tree, which their owners hand over when they come due. A deleted
    // sub-tree's rows must not reach a sub-agent created later on the same
    // path. Only the owners that hand rows over are matched, never a host's
    // own jobs. Remove with the hand-overs, in the next minor release.
    const legacy = this.#ctx.storage.sql
      .exec<{ capability: string; id: string }>(
        `SELECT capability, id FROM cf_agents_jobs
         WHERE capability IN (${LEGACY_HANDOVER_OWNERS.map(() => "?").join(", ")})
           AND (json_extract(payload, '$.owner_path_key') = ?
             OR substr(json_extract(payload, '$.owner_path_key'), 1, ?) = ?)`,
        ...LEGACY_HANDOVER_OWNERS,
        key,
        key.length + 1,
        `${key}/`
      )
      .toArray();
    for (const { capability, id } of legacy) {
      await this.#jobsForOwner(capability).cancel(id);
    }
  }

  #emitCapabilityEvent(event: LifecycleEvent): void {
    if (event.source.trim() === "" || event.type.trim() === "") {
      throw new Error("Lifecycle events require non-empty source and type");
    }
    if (this.#status !== "started") {
      this.#pendingEvents.push(event);
      return;
    }
    this.#publishCapabilityEvent(event);
  }

  #publishCapabilityEvent(event: LifecycleEvent): void {
    runWithoutCurrentAgent(() => {
      const sink = lifecycleEventSinks.get(this);
      try {
        if (!sink) {
          publishDiagnosticsEvent({
            source: event.source,
            type: event.type,
            agent: this.#parentClassName,
            name: this.name,
            payload: event.payload,
            timestamp: Date.now()
          });
          return;
        }
        const pending = sink(event);
        if (pending !== undefined) {
          this.#ctx.waitUntil(
            Promise.resolve(pending).catch((error) => {
              this.#reportEventSinkFailure(event, error);
            })
          );
        }
      } catch (error) {
        this.#reportEventSinkFailure(event, error);
      }
    });
  }

  #reportEventSinkFailure(event: LifecycleEvent, error: unknown): void {
    console.error(
      `Lifecycle event sink failed for ${event.source}:${event.type}`,
      error
    );
  }

  #deliverPendingEvents(): void {
    for (const event of this.#pendingEvents.splice(0)) {
      this.#publishCapabilityEvent(event);
    }
  }

  /**
   * Execute SQL queries against the Durable Object's database
   * @template T Type of the returned rows
   * @param strings SQL query template strings
   * @param values Values to be inserted into the query
   * @returns Array of query results
   */
  sql<T = Record<string, string | number | boolean | null>>(
    strings: TemplateStringsArray,
    ...values: (string | number | boolean | null)[]
  ) {
    let query = "";
    try {
      // Construct the SQL query with placeholders
      query = strings.reduce(
        (acc, str, i) => acc + str + (i < values.length ? "?" : ""),
        ""
      );

      // Execute the SQL query with the provided values
      return [...this.#ctx.storage.sql.exec(query, ...values)] as T[];
    } catch (error) {
      console.error(`failed to execute sql query: ${query}`, error);
      throw error;
    }
  }

  /**
   * Handle an incoming request for the owning Durable Object.
   *
   * Non-upgrade requests run through the capability middleware chain first,
   * then fall through to the host's `onRequest`.
   */
  async fetch(request: Request): Promise<Response> {
    try {
      const encodedProps = request.headers.get("x-agents-lifecycle-props");
      if (encodedProps) {
        this.#props = decodeProps(encodedProps) as Props;
        request = mutableRequest(request);
        request.headers.delete("x-agents-lifecycle-props");
      }

      await this.#ensureInitialized();

      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        const capabilityResponse = await runWithoutCurrentAgent(() =>
          this.#capabilityRunner.request({ request })
        );
        if (capabilityResponse !== undefined) return capabilityResponse;
        if (this.#host.onRequest) {
          return await runInLifecycleHostContext(
            { host: this.#host, request },
            () => this.#host.onRequest!(request)
          );
        }
        return new Response("Not implemented", { status: 404 });
      } else {
        // Lifecycle does not model WebSockets. A capability that owns
        // connection behavior (e.g. the WebSockets capability) claims the
        // upgrade here; without one, upgrades are not supported.
        const upgradeResponse = await runWithoutCurrentAgent(() =>
          this.#capabilityRunner.webSocketUpgrade({ request })
        );
        if (upgradeResponse !== undefined) return upgradeResponse;

        return new Response(
          "WebSocket upgrades are not enabled on this Durable Object. Install a capability that claims them (e.g. WebSockets).",
          { status: 404 }
        );
      }
    } catch (err) {
      console.error(this.#errorLogPrefix("fetch"), err);
      return this.#respondToFetchError(request, err);
    }
  }

  /** The prefix for an error logged from one of this object's handlers. */
  #errorLogPrefix(handler: string): string {
    return `Error in ${this.#parentClassName}:${this.#ctx.id.name ?? "<unnamed>"} ${handler}:`;
  }

  /**
   * Answer a failed `fetch`: the host's `onFetchError` response if it gives
   * one, otherwise a default that never carries the error.
   */
  async #respondToFetchError(
    request: Request,
    error: unknown
  ): Promise<Response> {
    if (this.#host.onFetchError) {
      try {
        const response = await runInLifecycleHostContext(
          { host: this.#host, request },
          () => this.#host.onFetchError!(request, error)
        );
        if (response instanceof Response) return response;
      } catch (hookError) {
        console.error(this.#errorLogPrefix("onFetchError"), hookError);
      }
    }
    if (!(error instanceof Error)) throw error;
    return defaultFetchErrorResponse(request);
  }

  /** @internal Dispatch a hibernating WebSocket message. */
  async webSocketMessage(ws: WebSocket, message: WSMessage): Promise<void> {
    try {
      await this.#ensureInitialized();

      // Sockets are owned by whichever capability claimed their upgrade
      // (recognized via its own hibernation attachment). Wakes for sockets
      // no capability owns — e.g. `state.acceptWebSocket()` in user code —
      // are ignored.
      await runWithoutCurrentAgent(() =>
        this.#capabilityRunner.webSocketMessage(ws, message)
      );
    } catch (e) {
      console.error(this.#errorLogPrefix("webSocketMessage"), e);
    }
  }

  /** @internal Dispatch a hibernating WebSocket close. */
  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean
  ): Promise<void> {
    try {
      await this.#ensureInitialized();
      // The owning capability also reciprocates the close handshake, as
      // the Hibernation API contract requires.
      await runWithoutCurrentAgent(() =>
        this.#capabilityRunner.webSocketClose(ws, code, reason, wasClean)
      );
    } catch (e) {
      console.error(this.#errorLogPrefix("webSocketClose"), e);
    }
  }

  /** @internal Dispatch a hibernating WebSocket error. */
  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    // Suppress retryable transport-teardown errors on an already closing/closed
    // socket — the connection going away during/after the close handshake, not
    // an application error. Genuine mid-connection (OPEN) errors still reach
    // the owning handler below.
    if (isBenignTeardownError(ws, error)) {
      return;
    }

    try {
      await this.#ensureInitialized();
      await runWithoutCurrentAgent(() =>
        this.#capabilityRunner.webSocketError(ws, error)
      );
    } catch (e) {
      console.error(this.#errorLogPrefix("webSocketError"), e);
    }
  }

  /**
   * Start lifecycle capabilities and the owning Durable Object.
   *
   * Runtime fetch, alarm, and WebSocket entry points call this automatically.
   * RPC methods may call it explicitly because native RPC bypasses fetch.
   *
   * Concurrent callers share one startup and all observe its outcome. A call
   * made from inside that startup, such as a capability or `onStart` calling
   * back into the host, returns immediately instead of waiting on itself.
   *
   * @param props - Optional properties supplied to capability and host startup.
   *   Ignored while a startup is already in flight.
   */
  async start(props?: Props): Promise<void> {
    if (props !== undefined && this.#startup === undefined) {
      this.#props = props;
    }
    await this.#ensureInitialized();
  }

  /**
   * Whether lifecycle startup has completed for this instance.
   *
   * @returns `true` after capabilities and the host `onStart` have finished.
   */
  isStarted(): boolean {
    return this.#status === "started";
  }

  #startup: Promise<void> | undefined;
  /** Marks this Lifecycle in {@link lifecycleStartupScope}. */
  readonly #startupToken = {};

  #ensureInitialized(): Promise<void> {
    if (this.#status === "started") return Promise.resolve();
    if (this.#startup === undefined) {
      // Deferred a tick so `#startup` is assigned before startup can call
      // back into this method synchronously.
      const startup = Promise.resolve()
        .then(() => this.#runStartup())
        .finally(() => {
          if (this.#startup === startup) this.#startup = undefined;
        });
      this.#startup = startup;
      return startup;
    }
    if (lifecycleStartupScope.getStore()?.has(this.#startupToken)) {
      return Promise.resolve();
    }
    return this.#startup;
  }

  /** What {@link internal_beforeStartup} was given, in order. */
  readonly #beforeStartup: Array<() => void | Promise<void>> = [];

  /**
   * @internal Run `prepare` at the beginning of startup, before capabilities
   * are locked and started. It is the last moment a host can add a
   * capability, and the first at which its subclass is fully constructed: a
   * host whose capabilities depend on what a subclass declares (a method
   * that reads the subclass's own fields) reads it here, not in its
   * constructor.
   *
   * If `prepare` throws, startup fails and the next event starts again,
   * calling it again: it must be safe to call twice.
   */
  internal_beforeStartup(prepare: () => void | Promise<void>): void {
    this.#beforeStartup.push(prepare);
  }

  async #runStartup(): Promise<void> {
    if (this.#ctx.id.name === undefined && this.#legacyName === undefined) {
      this.#legacyName = await this.#ctx.storage.get<string>(
        LEGACY_NAME_STORAGE_KEY
      );
    }
    // Fail before host startup if neither native nor migrated identity exists.
    void this.name;

    for (const prepare of this.#beforeStartup) await prepare();
    this.#capabilitiesLocked = true;
    const scope = new Set(lifecycleStartupScope.getStore());
    scope.add(this.#startupToken);
    let error: unknown;
    await this.#ctx.blockConcurrencyWhile(() =>
      lifecycleStartupScope.run(scope, async () => {
        this.#status = "starting";
        try {
          await runWithoutCurrentAgent(() =>
            this.#capabilityRunner.start({ props: this.#props })
          );
          await runInLifecycleHostContext({ host: this.#host }, () =>
            this.#host.onStart?.(this.#props)
          );
          this.#schemaVersions.flush();
          this.#status = "started";
        } catch (cause) {
          this.#status = "zero";
          error = cause;
        }
      })
    );
    // Re-throw outside blockConcurrencyWhile so the input gate is not
    // permanently broken and a later invocation can retry startup.
    if (error) {
      const rearmRequested = this.#rearmRequestedDuringStart;
      this.#rearmRequestedDuringStart = false;
      this.#pendingEvents.length = 0;
      if (rearmRequested) {
        // Jobs pushed or re-timed during the failed startup deferred their
        // re-arm to here. Arm the startup fallback from the current queue so
        // they keep a wake. Best-effort: the startup error is what surfaces.
        await this.#serializeAlarmWrite(() =>
          this.#jobDriver.armStartupFallback()
        ).catch(() => {});
      }
      throw error;
    }
    this.#deliverPendingEvents();
    if (!this.#facetAddress() && this.#facetWakesDueNow()) {
      this.#rearmRequestedDuringStart = true;
    }
    if (this.#rearmRequestedDuringStart) {
      this.#rearmRequestedDuringStart = false;
      await this.rearmAlarm();
      return;
    }
    await this.#restoreLostAlarm();
  }

  /**
   * Wake check: re-arm when the queue holds jobs but no alarm is set. The
   * platform drops an alarm whose handler failed six times in a row, and
   * user code can delete it; either way pending jobs would wait for the next
   * queue mutation. An existing alarm is left alone. Best-effort: a failure
   * here must not fail the startup that woke the object.
   */
  async #restoreLostAlarm(): Promise<void> {
    if (this.#alarmsDisabled) return;
    try {
      if (!this.#jobQueue.hasJobs()) return;
      // A facet has no alarm to read: it tells its root its next wake once
      // per start, in case the root lost it.
      if (
        !this.#facetAddress() &&
        (await this.#ctx.storage.getAlarm()) !== null
      ) {
        return;
      }
      await this.rearmAlarm();
    } catch (error) {
      console.error(this.#errorLogPrefix("wake check"), error);
    }
  }

  #legacyName: string | undefined;

  /**
   * The name used to address this Durable Object.
   *
   * Native `ctx.id.name` is authoritative. A read-only legacy storage fallback
   * lets objects created by older PartyServer releases migrate without new
   * name writes.
   */
  get name(): string {
    const name = this.#ctx.id.name ?? this.#legacyName;
    if (name !== undefined) return name;
    throw new Error(
      `${this.#parentClassName} could not determine its Durable Object name. ` +
        "Address it with idFromName() or getByName(). In local development, " +
        "update your dev server (@cloudflare/vite-plugin or Wrangler) and " +
        "use a current compatibilityDate. " +
        "newUniqueId(), idFromString(), and names over 1,024 bytes do not " +
        "expose ctx.id.name. Alarms created before 2026-03-15 must be " +
        "rescheduled from a named fetch or RPC handler."
    );
  }

  #props?: Props;

  /**
   * The host's scoped access to the Lifecycle work queue. Items pushed here
   * are dispatched to the host's `onJob` inside the host invocation
   * boundary.
   */
  get jobs(): LifecycleJobs {
    return this.#jobsForOwner(HOST_JOB_CAPABILITY);
  }

  /**
   * @internal The host's own schema version (Agent's tables), kept in the
   * same record as every capability's.
   */
  get hostSchema(): LifecycleSchema {
    return (this.#hostSchema ??= this.#schemaVersions.forCapability(
      HOST_SCHEMA_ID,
      () => this.#status === "starting"
    ));
  }

  #hostSchema: LifecycleSchema | undefined;

  /**
   * Forget a facet job's attempt count. Only attempts the root drives are
   * counted, so most jobs have none: a read first saves the delete, which
   * is billed as a write.
   */
  #clearFacetUnsettled(jobId: string): void {
    if (!this.#facetAddress()) return;
    const kv = this.#ctx.storage.kv;
    const key = FACET_UNSETTLED_PREFIX + jobId;
    if (kv.get(key) !== undefined) kv.delete(key);
  }

  #jobsForOwner(owner: string): LifecycleJobs {
    const rearmAfter = async <T>(mutate: () => T): Promise<T> => {
      const result = mutate();
      await this.rearmAlarm();
      return result;
    };
    return Object.freeze({
      push: (options: LifecycleJobPushOptions) =>
        rearmAfter(() => this.#jobQueue.push(owner, options)),
      // Nothing to cancel changes nothing, so the alarm is not recomputed.
      cancel: async (id: string) => {
        const cancelled = this.#jobQueue.cancel(owner, id);
        if (!cancelled) return false;
        // A job pushed again under this id starts with no crashes.
        this.#clearFacetUnsettled(id);
        await this.rearmAlarm();
        return true;
      },
      reschedule: (id: string, time: number) =>
        rearmAfter(() => this.#jobQueue.reschedule(owner, id, time)),
      get: (id: string) => this.#jobQueue.get(owner, id),
      list: () => this.#jobQueue.list(owner),
      rearm: () => this.rearmAlarm(),
      attemptsCounted: (id: string) => {
        if (this.#jobQueue.get(owner, id)) this.#clearFacetUnsettled(id);
      }
    });
  }

  /**
   * Recompute the physical Durable Object alarm from job-queue state.
   *
   * Concurrent requests are serialized so a later durable-state change cannot
   * be overwritten by an earlier alarm calculation. The alarm is written only
   * when its time changes. Queue mutations call this automatically; it stays
   * public for composition roots and tests.
   */
  async rearmAlarm(): Promise<void> {
    return this.#rearm();
  }

  /**
   * Re-arm, optionally around a deferral: the held owners' jobs wake no
   * sooner than its end, every other job at its own time. While an alarm
   * drives jobs and its fallback is the alarm set, this writes nothing: that
   * alarm's final re-arm reads the queue as it then is.
   */
  async #rearm(
    deferral: JobDeferral | undefined = this.#jobDriver.currentDeferral()
  ): Promise<void> {
    if (this.#alarmsDisabled) return;
    if (this.#status === "starting") {
      this.#rearmRequestedDuringStart = true;
      return;
    }

    const facet = this.#facetAddress();
    if (facet) {
      // The root's call that is driving this facet carries the next wake in
      // its reply, held back as this deferral says.
      if (this.#drivingFromRoot) {
        this.#driveDeferral = deferral;
        return;
      }
      await this.#serializeAlarmWrite(async () => {
        if (this.#alarmsDisabled) return;
        await this.#reportWakeToRoot(facet, this.#wakeTime(deferral));
      });
      return;
    }

    await this.#serializeAlarmWrite(async () => {
      if (this.#alarmsDisabled) return;
      const alarm = this.#wakeTime(deferral);
      // Each setAlarm() is billed as a row written, and most queue
      // mutations leave the earliest wake where it was.
      const before = this.#jobDriver.driveFallbackAt;
      const current = await this.#ctx.storage.getAlarm();
      // A drive's fallback stays. Checked last, right before the write: a
      // drive that began during the read has just set its own, whatever the
      // read found. A drive that was running already keeps it only while it
      // is the alarm set: once it fired, the queue needs a wake of its own.
      const fallback = this.#jobDriver.driveFallbackAt;
      if (
        fallback !== undefined &&
        (current === fallback || before !== fallback)
      ) {
        return;
      }
      if (alarm === null) {
        if (current !== null) await this.#ctx.storage.deleteAlarm();
      } else if (current !== alarm) {
        await this.#ctx.storage.setAlarm(alarm);
      }
    });
  }

  /** The next wake: every job at its own time, held owners' after the hold. */
  #wakeTime(deferral?: JobDeferral): number | null {
    return this.#jobQueue.nextAlarmTime(Date.now(), deferral);
  }

  /** The deferral the driver ended a drive from the root with. */
  #driveDeferral: JobDeferral | undefined;

  /**
   * Tell the root this facet's next wake, when it changed. No sync first:
   * the outgoing call already waits for this facet's pending writes (the
   * output gate), and if a reset still loses a row the root was told about,
   * the root's wake only drives the facet once for nothing.
   */
  async #reportWakeToRoot(
    facet: LifecycleRouteAddress,
    time: number | null
  ): Promise<void> {
    if (time === this.#reportedWake) return;
    const transport = lifecycleRouteTransports.get(this);
    if (!transport) return;
    try {
      await transport.toRoot({
        capability: FACET_WAKE,
        source: facet,
        payload: {
          type: "arm",
          time,
          stamp: this.#nextWakeStamp()
        } satisfies FacetWakeMessage
      });
    } catch (error) {
      // The job rows are stored; only the root does not know yet. Report
      // again shortly, backing off, so a later mutation is not the only
      // thing that would repair it (a fresh start reports too).
      this.#retryReport();
      throw error;
    }
    this.#reportFailures = 0;
    this.#reportedWake = time;
  }

  /** Wake reports to the root that failed in a row, for the backoff. */
  #reportFailures = 0;
  #reportRetry: ReturnType<typeof setTimeout> | undefined;

  #retryReport(): void {
    if (this.#reportRetry !== undefined) return;
    this.#reportFailures += 1;
    const delay = backoffDelay(this.#reportFailures, {
      baseMs: FACET_REPORT_RETRY_MS,
      maxMs: FACET_REPORT_RETRY_MAX_MS
    });
    this.#reportRetry = setTimeout(() => {
      this.#reportRetry = undefined;
      this.rearmAlarm().catch(() => {});
    }, delay);
  }

  /**
   * Run an alarm write after every earlier one settles, so a later
   * calculation from fresher queue state always lands last.
   */
  #serializeAlarmWrite(write: () => Promise<void>): Promise<void> {
    const next = this.#alarmRearmQueue.catch(() => {}).then(write);
    this.#alarmRearmQueue = next;
    return next;
  }

  /**
   * Keep work a job handed off at a bounded return inside the current
   * alarm's memory-limit breaker domain (#1825). Hosts call this where a
   * queue-driven callback detaches long work and returns.
   *
   * @returns True when called during an alarm invocation; false otherwise.
   */
  trackAlarmWork(work: Promise<unknown>): boolean {
    return this.#jobDriver.trackAlarmWork(work);
  }

  /** Dispose installed capabilities in reverse registration order. */
  async dispose(): Promise<void> {
    await runWithoutCurrentAgent(() => this.#capabilityRunner.dispose());
  }

  /** Permanently disable and clear alarms during explicit object teardown. */
  async disableAlarms(): Promise<void> {
    this.#alarmsDisabled = true;
    await this.#alarmRearmQueue.catch(() => {});
    const facet = this.#facetAddress();
    if (!facet) {
      await this.#ctx.storage.deleteAlarm();
      return;
    }
    // A facet has no alarm; its root drops its wake job. Best-effort: a
    // facet being destroyed is also removed from the root's sub-tree.
    await this.#reportWakeToRoot(facet, null).catch(() => {});
  }

  /**
   * Run one alarm invocation. The job driver owns the event loop — fallback
   * wakes, due-job dispatch with retry and deferral policy, the alarm
   * memory-limit circuit breaker (#1825) — and re-arms the physical alarm
   * from queue state. The host's `onAlarm()` runs after due jobs, inside
   * the host invocation boundary.
   */
  async alarm(): Promise<void> {
    this.#alarmsRunning++;
    try {
      await this.#jobDriver.runAlarm(
        () => this.#ensureInitialized(),
        () =>
          runInLifecycleHostContext({ host: this.#host }, async () => {
            await this.#host.onAlarm?.();
          })
      );
    } finally {
      this.#alarmsRunning--;
    }
  }

  /** Owners reported missing in this isolate. */
  readonly #reportedMissing = new Set<string>();

  /**
   * A stored job's owner is not installed: the instance itself is missing
   * (a deploy removed or renamed it). Its rows are kept. Reported once per
   * owner per isolate, which is once per start.
   */
  #reportMissingCapability(owner: string): void {
    if (this.#reportedMissing.has(owner)) return;
    this.#reportedMissing.add(owner);
    this.#emitCapabilityEvent({
      source: "lifecycle",
      type: "capability_missing",
      payload: { capability: owner }
    });
  }

  /** Every capability's schema version, in one record. */
  readonly #schemaVersions: SchemaVersions;

  /** Alarm invocations running on this instance. */
  #alarmsRunning = 0;

  /**
   * Resolve a job owner to its dispatch hooks. Host jobs run inside the
   * host invocation boundary; capability jobs run outside ambient host
   * context, like every other capability hook.
   */
  async #resolveJobDispatch(owner: string): Promise<JobDispatch | undefined> {
    if (owner.startsWith(`${FACET_WAKE}:`)) return this.#facetWakeDispatch();
    if (owner === HOST_JOB_CAPABILITY) {
      const host = this.#host;
      if (!host.onJob) return undefined;
      // No host onJobError: a host job's terminal application failure
      // completes it, and the host re-derives its jobs from durable state.
      return {
        onJob: async (context) =>
          runInLifecycleHostContext({ host }, () => host.onJob!(context))
      };
    }
    const capability = await this.#capabilityRunner.findById(owner);
    if (!capability) this.#reportMissingCapability(owner);
    if (!capability?.onJob) return undefined;
    // A named instance sees its job ids without the prefix they are stored
    // under.
    const prefix =
      capability instanceof LifecycleCapability &&
      capability.instanceName !== undefined
        ? `${capability.capabilityId}:`
        : undefined;
    const own = <C extends { job: LifecycleJob }>(context: C): C =>
      prefix === undefined
        ? context
        : { ...context, job: ownJob(context.job, prefix) };
    return {
      onJob: async (context) =>
        runWithoutCurrentAgent(() => capability.onJob!(own(context))),
      onJobError: capability.onJobError
        ? async (context, error) =>
            runWithoutCurrentAgent(() =>
              capability.onJobError!(own(context), error)
            )
        : undefined
    };
  }

  /**
   * At the root: a facet wake job calls down its path and runs the facet's
   * due jobs. The reply is the facet's next due time: the job moves there,
   * or completes when the facet has nothing left. A path that no longer
   * exists completes it too. A failed call goes through the driver's usual
   * failure handling, so a reset facet is retried with a fresh stub.
   */
  #facetWakeDispatch(): JobDispatch | undefined {
    const transport = lifecycleRouteTransports.get(this);
    if (!transport) return undefined;
    const kv = this.#ctx.storage.kv;
    return {
      onJob: async ({ job }) => {
        const payload = job.payload as FacetWakePayload;
        const target: LifecycleRouteAddress = {
          key: payload.key,
          data: payload.data
        };
        const countKey = facetDriveKey(target.key);
        const drives = kv.get<FacetDriveCount>(countKey);
        const notBefore = facetDriveNotBefore(drives);
        if (Date.now() < notBefore) return { rescheduleAt: notBefore };

        // Count the drive before it starts, durably: a facet job that takes
        // the isolate down (memory limit) resets this root too, so nothing
        // after the call would record it. A reply clears the count; a busy
        // reply puts the previous count back.
        const counted: FacetDriveCount = {
          count: (drives?.count ?? 0) + 1,
          at: Date.now()
        };
        kv.put(countKey, counted);
        await this.#ctx.storage.sync();

        // What the reply leaves the path's wake at. A stale path (`false`)
        // has nothing to wake; a failed call counts as unreported and is
        // retried after the back-off, never thrown into this root's driver,
        // whose failure handling belongs to the root's own jobs.
        const settle = (reply: unknown): number | null => {
          if (reply === false) {
            kv.delete(countKey);
            return null;
          }
          if ((reply as FacetDriveReply & { busy?: true }).busy) {
            if (drives) kv.put(countKey, drives);
            else kv.delete(countKey);
            return Date.now() + FACET_DRIVE_RECHECK_MS;
          }
          kv.delete(countKey);
          return (reply as { next: number | null }).next;
        };
        const failed = (error: unknown): number => {
          console.error(this.#errorLogPrefix("facet wake"), error);
          return Math.max(
            Date.now() + FACET_DRIVE_RECHECK_MS,
            facetDriveNotBefore(counted)
          );
        };
        const call = transport
          .to(target, {
            capability: FACET_WAKE,
            source: transport.source,
            payload: { type: "drive" } satisfies FacetWakeMessage
          })
          .then(
            (reply) => ({
              next: settle(reply),
              stamp: (reply as { stamp?: number } | false)
                ? ((reply as { stamp?: number }).stamp ?? 0)
                : 0
            }),
            (error: unknown) => ({ next: failed(error), stamp: 0 })
          );

        let budgetTimer: ReturnType<typeof setTimeout> | undefined;
        const budget = new Promise<"budget">((resolve) => {
          budgetTimer = setTimeout(
            () => resolve("budget"),
            FACET_DRIVE_BUDGET_MS
          );
        });
        try {
          const winner = await Promise.race([call, budget]);
          if (winner !== "budget") {
            return winner.next === null
              ? undefined
              : { rescheduleAt: winner.next };
          }
        } finally {
          clearTimeout(budgetTimer);
        }
        // The facet's drive runs on by itself; its reply moves the path's
        // wake when it comes, unless a newer report got there first.
        // Meanwhile the path keeps a recheck wake.
        this.trackAlarmWork(call);
        void call.then(({ next, stamp }) =>
          this.#holdFacetWake(target, next, stamp).catch((error: unknown) =>
            console.error(this.#errorLogPrefix("facet wake"), error)
          )
        );
        return { rescheduleAt: Date.now() + FACET_DRIVE_RECHECK_MS };
      }
    };
  }
}
