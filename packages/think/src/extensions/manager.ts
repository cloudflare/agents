/**
 * ExtensionManager — loads, manages, and exposes tools from extension Workers.
 *
 * Extensions are sandboxed Workers created via WorkerLoader. Each extension
 * declares tools (with JSON Schema inputs) and permissions. The manager:
 *
 * 1. Wraps extension source in a Worker module with describe/execute RPC
 * 2. Loads it via WorkerLoader with permission-gated bindings
 * 3. Discovers tools via describe() RPC call
 * 4. Exposes them as AI SDK tools via getTools()
 *
 * Each loaded Worker is an extension handle of the extension core
 * (`agents/internal`), which builds the tools and runs the hooks.
 *
 * Extension source format — a JS object expression with `tools` and
 * `hooks`:
 *
 * ```js
 * ({
 *   tools: {
 *     greet: {
 *       description: "Greet someone",
 *       parameters: { name: { type: "string" } },
 *       required: ["name"],
 *       execute: async (args, host) => `Hello, ${args.name}!`
 *     }
 *   }
 * })
 * ```
 *
 * The `host` parameter in execute is provided via `env.host` — a loopback
 * binding that resolves the parent agent and delegates workspace operations
 * (gated by permissions). See HostBridgeLoopback.
 */
import type { ToolSet } from "ai";
import {
  ExtensionManager as ExtensionCore,
  loadInWorker,
  toolsOf,
  type ToolEntry,
  type WorkerExtensionHandle
} from "agents/internal";
import {
  releasedHookRules,
  sanitizeName,
  wrapExtensionSource,
  type ReleasedHooks
} from "./released";
import type {
  ExtensionManifest,
  ExtensionPermissions,
  ExtensionInfo
} from "./types";

export { sanitizeName };

interface LoadedExtension {
  manifest: ExtensionManifest;
  handle: WorkerExtensionHandle<ReleasedHooks>;
  /** Its tools, as it built them at load: a released extension's are fixed. */
  entries: readonly (readonly [string, ToolEntry])[];
}

/** Shape persisted to DO storage for each extension. */
interface PersistedExtension {
  manifest: ExtensionManifest;
  source: string;
}

const STORAGE_PREFIX = "ext:";

export interface ExtensionManagerOptions {
  /** WorkerLoader binding for creating sandboxed extension Workers. */
  loader: WorkerLoader;
  /**
   * Durable Object storage for persisting extensions across hibernation.
   * If provided, loaded extensions survive DO restarts. Call `restore()`
   * on each turn to rebuild in-memory state from storage.
   */
  storage?: DurableObjectStorage;
  /**
   * Factory that creates a loopback Fetcher for workspace access, given
   * an extension's declared permissions. The returned binding is injected
   * into the extension worker's `env.host`.
   *
   * If not provided, extensions receive no host binding (workspace tools
   * will get `null` for the host parameter).
   *
   * Typically wired up using HostBridgeLoopback via `ctx.exports`:
   * ```typescript
   * createHostBinding: (permissions, ownContextLabels) =>
   *   ctx.exports.HostBridgeLoopback({
   *     props: { agentClassName: "ChatSession", agentId: ctx.id.toString(), permissions, ownContextLabels }
   *   })
   * ```
   */
  createHostBinding?: (
    permissions: ExtensionPermissions,
    ownContextLabels: string[]
  ) => Fetcher;
  /**
   * Identifies the agent that `createHostBinding` binds to (for example
   * `${className}:${ctx.id}`). It is part of the Dynamic Worker id of
   * extensions that receive `env.host`, so a cached worker is never shared
   * with another agent. Without it, such extensions get a fresh id per
   * manager instance.
   */
  workerIdScope?: string;
}

/** Host binding factories whose bindings are `HostBridgeLoopback`s. */
const GATEWAYS = new WeakSet<object>();

/**
 * Mark `createHostBinding` as making `HostBridgeLoopback` bindings, which
 * also enforce an extension's network hosts.
 *
 * @internal
 */
export function asNetworkGateway<F extends object>(createHostBinding: F): F {
  GATEWAYS.add(createHostBinding);
  return createHostBinding;
}

const DEFAULT_HOOK_TIMEOUT_MS = 5000;

export class ExtensionManager {
  #loader: WorkerLoader;
  #storage: DurableObjectStorage | null;
  #createHostBinding:
    | ((
        permissions: ExtensionPermissions,
        ownContextLabels: string[]
      ) => Fetcher)
    | null;
  #workerIdScope: string;
  #extensions = new Map<string, LoadedExtension>();
  readonly #core: ExtensionCore<ReleasedHooks>;
  #restored = false;
  #warnedContextType = false;
  #warnedNetwork = false;
  #onUnload:
    | ((name: string, contextLabels: string[]) => void | Promise<void>)
    | null = null;

  constructor(options: ExtensionManagerOptions) {
    this.#loader = options.loader;
    this.#storage = options.storage ?? null;
    this.#createHostBinding = options.createHostBinding ?? null;
    this.#workerIdScope = options.workerIdScope ?? crypto.randomUUID();
    this.#core = new ExtensionCore(
      releasedHookRules(() => this.#hookTimeoutMs())
    );
  }

  #hookTimeoutMs: () => number = () => DEFAULT_HOOK_TIMEOUT_MS;

  /**
   * @internal The extension core these extensions run on, with the agent's
   * hook timeout per call from now on.
   */
  coreFor(timeoutMs: () => number): ExtensionCore<ReleasedHooks> {
    this.#hookTimeoutMs = timeoutMs;
    return this.#core;
  }

  /**
   * Restore extensions from DO storage after hibernation.
   *
   * Idempotent — skips extensions already in memory. Call this at the
   * start of each chat turn (e.g. in onChatMessage before getTools).
   */
  async restore(): Promise<void> {
    if (this.#restored || !this.#storage) return;
    this.#restored = true;

    const entries = await this.#storage.list<PersistedExtension>({
      prefix: STORAGE_PREFIX
    });

    for (const persisted of entries.values()) {
      if (this.#extensions.has(persisted.manifest.name)) continue;
      await this.#loadInternal(persisted.manifest, persisted.source);
    }
  }

  /**
   * Load an extension from source code.
   *
   * The source is a JS object expression with `tools` and `hooks`. Each
   * tool has `description`, `parameters` (JSON Schema properties), optional
   * `required` array, and an `execute` async function.
   *
   * @returns Summary of the loaded extension including discovered tools.
   */
  async load(
    manifest: ExtensionManifest,
    source: string
  ): Promise<ExtensionInfo> {
    if (this.#extensions.has(manifest.name)) {
      throw new Error(
        `Extension "${manifest.name}" is already loaded. Unload it first.`
      );
    }

    const info = await this.#loadInternal(manifest, source);

    // Persist to storage so it survives hibernation
    if (this.#storage) {
      await this.#storage.put<PersistedExtension>(
        `${STORAGE_PREFIX}${manifest.name}`,
        { manifest, source }
      );
    }

    return info;
  }

  async #loadInternal(
    manifest: ExtensionManifest,
    source: string
  ): Promise<ExtensionInfo> {
    if (
      !this.#warnedContextType &&
      manifest.context?.some((block) => block.type !== undefined)
    ) {
      this.#warnedContextType = true;
      console.warn(
        `[Think] Extension "${manifest.name}": a context block's \`type\` is ignored. An extension writes its blocks with host.setContext(), which its context.write permission governs.`
      );
    }
    const workerModule = wrapExtensionSource(source, manifest.name);
    const permissions = manifest.permissions ?? {};

    // Build env bindings for the dynamic worker. Inject a loopback
    // Fetcher as env.host when the extension declares ANY permission
    // that requires host access (workspace, context, messages, session).
    const workerEnv: Record<string, Fetcher> = {};
    const prefix = sanitizeName(manifest.name);
    const ownLabels = (manifest.context ?? []).map(
      (c) => `${prefix}_${c.label}`
    );
    const needsHost =
      (permissions.workspace ?? "none") !== "none" ||
      permissions.context?.read !== undefined ||
      permissions.context?.write !== undefined ||
      (permissions.messages ?? "none") !== "none" ||
      permissions.session?.sendMessage ||
      permissions.session?.metadata;
    // The listed hosts are enforced by HostBridgeLoopback's `fetch`, which
    // the Worker's fetch() goes through. Only a binding Think created is
    // known to be one; an app's own `createHostBinding` may serve the host
    // operations alone, so its Worker keeps the agent's network, as does
    // one with no binding at all.
    const needsNetwork = (permissions.network?.length ?? 0) > 0;
    const gateway =
      needsNetwork &&
      this.#createHostBinding !== null &&
      GATEWAYS.has(this.#createHostBinding);
    const binding =
      this.#createHostBinding && (needsHost || gateway)
        ? this.#createHostBinding(permissions, ownLabels)
        : undefined;
    if (binding && needsHost) workerEnv.host = binding;

    // No network unless it lists hosts: through the gateway that enforces
    // them, else (with a warning) the agent's own.
    let network: Fetcher | "inherit" | undefined;
    if (needsNetwork) {
      network = gateway && binding ? binding : "inherit";
      if (!gateway && !this.#warnedNetwork) {
        this.#warnedNetwork = true;
        console.warn(
          `[Think] Extension "${manifest.name}": its network hosts are not enforced, so it can reach any host. They are enforced only through the host binding Think creates when the Worker entry re-exports HostBridgeLoopback.`
        );
      }
    }

    // A cached Worker keeps the env and network it was created with, so an
    // id whose Worker carries the host binding also covers the agent and the
    // context labels that binding was made for.
    const worker = await loadInWorker<ReleasedHooks>(this.#loader, {
      name: manifest.name,
      module: workerModule,
      ...(Object.keys(workerEnv).length > 0 && { env: workerEnv }),
      ...(network !== undefined && { network }),
      scope: {
        version: manifest.version,
        permissions,
        ...(binding && {
          hostScope: this.#workerIdScope,
          ownContextLabels: ownLabels
        })
      },
      // A released extension's tools are fixed when it loads.
      buildOnce: true,
      // A released tool gets its arguments and the host, never the
      // transcript.
      withoutTranscript: true
    });
    const handle = releasedHandle(worker);
    const entries = (await handle.build(NO_DRAFTS, { session: "" })).tools;
    this.#core.load(manifest.name, Promise.resolve(handle));
    this.#extensions.set(manifest.name, { manifest, handle, entries });

    return toExtensionInfo(manifest, entries);
  }

  /**
   * Unload an extension, removing its tools from the agent.
   * If an onUnload callback is registered, it fires with the
   * extension's namespaced context labels so the caller can
   * remove context blocks from the Session.
   */
  async unload(name: string): Promise<boolean> {
    const ext = this.#extensions.get(name);
    if (!ext) return false;

    const removed = this.#extensions.delete(name);
    this.#core.unload(name);
    ext.handle.unload();
    if (removed && this.#storage) {
      await this.#storage.delete(`${STORAGE_PREFIX}${name}`);
    }

    if (removed && this.#onUnload) {
      const prefix = sanitizeName(name);
      const contextLabels = (ext.manifest.context ?? []).map(
        (c) => `${prefix}_${c.label}`
      );
      await this.#onUnload(name, contextLabels);
    }

    return removed;
  }

  /**
   * Register a callback invoked when an extension is unloaded.
   * Think uses this to remove the extension's context blocks from Session.
   */
  onUnload(
    cb: (name: string, contextLabels: string[]) => void | Promise<void>
  ): void {
    this.#onUnload = cb;
  }

  /**
   * Get the namespaced context labels for all loaded extensions
   * that declare context blocks in their manifests.
   */
  getContextLabels(): Array<{ extName: string; label: string }> {
    const result: Array<{ extName: string; label: string }> = [];
    for (const ext of this.#extensions.values()) {
      if (!ext.manifest.context) continue;
      const prefix = sanitizeName(ext.manifest.name);
      for (const ctx of ext.manifest.context) {
        result.push({
          extName: ext.manifest.name,
          label: `${prefix}_${ctx.label}`
        });
      }
    }
    return result;
  }

  /**
   * Get extension manifest by name.
   */
  getManifest(name: string): ExtensionManifest | null {
    return this.#extensions.get(name)?.manifest ?? null;
  }

  /**
   * Removed: Think calls each loaded extension's hooks itself, on every
   * turn. Throws an error that says so; delete the call.
   */
  getHookSubscribers(_hookName: string): never {
    throw new Error(
      "ExtensionManager.getHookSubscribers() was removed: Think calls each loaded extension's hooks itself on every turn, so delete the call and the code that called the hooks it returned."
    );
  }

  /**
   * List all loaded extensions.
   */
  list(): ExtensionInfo[] {
    return [...this.#extensions.values()].map((ext) =>
      toExtensionInfo(ext.manifest, ext.entries)
    );
  }

  /**
   * Get AI SDK tools from all loaded extensions.
   *
   * Tool names are prefixed with the sanitized extension name to avoid
   * collisions: e.g. extension "github" with tool "create_pr" → "github_create_pr".
   */
  getTools(): ToolSet {
    const loaded = [...this.#extensions.values()];
    // Each released extension offers the tools it described at load, so
    // the build is the extensions' entries in load order.
    return toolsOf<ReleasedHooks>(
      loaded.flatMap(({ entries }) => entries),
      new Map(loaded.map(({ manifest, handle }) => [manifest.name, handle])),
      ""
    );
  }
}

const NO_DRAFTS = { tools: [], prompt: [] };

/**
 * A released extension's Worker as the core reaches it: `beforeTurn` sends
 * only the snapshot (the config it folds stays here; it holds a model that
 * can't cross), and nothing asks it for approval.
 *
 * @internal
 */
export function releasedHandle(
  worker: WorkerExtensionHandle<ReleasedHooks>
): WorkerExtensionHandle<ReleasedHooks> {
  return {
    ...worker,
    needsApproval: async () => false,
    hook: async (name, context) =>
      worker.hook(
        name,
        // SAFETY: the Worker's `beforeTurn` handler takes the snapshot.
        (name === "beforeTurn"
          ? (context as ReleasedHooks["beforeTurn"][0]).snapshot
          : context) as never
      )
  };
}

function toExtensionInfo(
  manifest: ExtensionManifest,
  entries: readonly (readonly [string, ToolEntry])[]
): ExtensionInfo {
  const prefix = sanitizeName(manifest.name);
  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    tools: entries.map(([name]) => name),
    contextLabels: (manifest.context ?? []).map((c) => `${prefix}_${c.label}`),
    permissions: manifest.permissions ?? {}
  };
}
