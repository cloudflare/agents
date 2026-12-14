/**
 * The Worker loader: run an extension module in a dynamic Worker beside
 * the extension runtime (`EXTENSION_WORKER_RUNTIME`), and reach it as an
 * extension handle over Workers RPC. The in-process loader runs the same
 * runtime in this isolate.
 *
 * @internal Sibling-package support through `agents/internal`.
 */
import type {
  Drafts,
  ExtensionHandle,
  HookMap,
  ToolCall,
  ToolEntry
} from "./types";
import {
  EXTENSION_WORKER_RUNTIME,
  EXTENSION_WORKER_RUNTIME_VERSION
} from "./worker-runtime.generated";

/** What {@link loadInWorker} runs, and with what. @internal */
export type WorkerExtension = {
  /** The name it is loaded under. */
  readonly name: string;
  /** The extension module: its default export is the extension function. */
  readonly module: string;
  /** The Worker's `env`: bindings only. */
  readonly env?: Record<string, Fetcher>;
  /**
   * The Worker's network: none (the default), a Fetcher every request goes
   * through, or `"inherit"`, the loading Worker's own.
   */
  readonly network?: Fetcher | "inherit";
  /**
   * JSON that is part of the Worker's id beside its code and config: what
   * its bindings were made for (an agent, its permissions), so a cached
   * Worker is never shared with other bindings.
   */
  readonly scope?: unknown;
  /**
   * Read the extension's build once, at load, when its tools don't depend
   * on the session or on the tools before it: no RPC per build.
   */
  readonly buildOnce?: boolean;
  /** Give a tool call no transcript (`call.messages` sent empty). */
  readonly withoutTranscript?: boolean;
};

/** A handle from {@link loadInWorker}: its tools answer as unloaded after `unload()`. @internal */
export type WorkerExtensionHandle<M extends HookMap> = ExtensionHandle<M> & {
  unload(): void;
};

const NO_DRAFTS: Drafts = { tools: [], prompt: [] };

async function digest(input: unknown): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify(input));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash).slice(0, 16), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

/**
 * Load `extension` in a dynamic Worker of `loader`. The Worker's id is
 * derived from its code and config, so a restart reuses it (Dynamic
 * Workers are billed per distinct id).
 *
 * @internal
 */
export async function loadInWorker<M extends HookMap>(
  loader: WorkerLoader,
  extension: WorkerExtension
): Promise<WorkerExtensionHandle<M>> {
  const env = extension.env ?? {};
  const network = extension.network;
  const id = await digest({
    module: extension.module,
    runtime: EXTENSION_WORKER_RUNTIME_VERSION,
    globalOutbound:
      network === undefined
        ? "null"
        : network === "inherit"
          ? "inherit"
          : "gateway",
    env: Object.keys(env).sort(),
    ...(extension.scope !== undefined && { scope: extension.scope })
  });
  const worker = loader.get(`ext-${extension.name}-${id}`, () => ({
    compatibilityDate: "2025-06-01",
    compatibilityFlags: ["nodejs_compat"],
    mainModule: "runtime.js",
    modules: {
      "runtime.js": EXTENSION_WORKER_RUNTIME,
      "extension.js": extension.module,
      "manifest.js": `export default ${JSON.stringify({ name: extension.name })};`
    },
    // `undefined` inherits the loading Worker's network.
    globalOutbound:
      network === undefined
        ? null
        : network === "inherit"
          ? undefined
          : network,
    ...(Object.keys(env).length > 0 && { env })
  }));
  // SAFETY: the Worker's main module is the extension runtime, whose
  // entrypoint methods are the extension handle's.
  const remote = worker.getEntrypoint() as unknown as ExtensionHandle<M>;
  const described = await remote.describe();
  const fixed: readonly (readonly [string, ToolEntry])[] | undefined =
    extension.buildOnce
      ? (await remote.build(NO_DRAFTS, { session: "" })).tools
      : undefined;
  let unloaded = false;
  const callOf = (call: ToolCall): ToolCall =>
    extension.withoutTranscript ? { ...call, messages: [] } : call;
  return {
    unload: () => {
      unloaded = true;
    },
    describe: async () => described,
    build: async (drafts, build) => {
      if (!fixed) return remote.build(drafts, build);
      const tools = new Map(drafts.tools);
      for (const [name, entry] of fixed) tools.set(name, entry);
      return { tools: [...tools], prompt: drafts.prompt };
    },
    execute: async (tool, input, call, onOutput, invoke) => {
      if (unloaded) {
        return {
          ok: false,
          errorText: `Extension "${extension.name}" has been unloaded. Tool "${tool}" is no longer available.`
        };
      }
      return remote.execute(
        tool,
        input,
        callOf(call),
        (output) => void onOutput(output),
        invoke
      );
    },
    cancel: (call, reason) => {
      void remote.cancel({ id: call.id, session: call.session }, reason);
    },
    validate: (tool, input, build) => remote.validate(tool, input, build),
    modelOutput: (tool, output, build) =>
      remote.modelOutput(tool, output, build),
    needsApproval: (tool, input, call) =>
      remote.needsApproval(tool, input, callOf(call)),
    hook: (name, context) => remote.hook(name, context)
  };
}
