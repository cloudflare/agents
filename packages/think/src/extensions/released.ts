/**
 * Think's released extension format, on the one extension core
 * (`agents/internal`): the `{ tools, hooks }` source an extension is
 * written in, as an extension function the core's runtime runs; the
 * released hooks (`beforeTurn`, `beforeToolCall`, `afterToolCall`,
 * `onStepFinish`, `onChunk`) and how they combine; and the JSON snapshot
 * each one sends, which an extension's hook code reads.
 *
 * @internal
 */
import type { HookHandler, HookRules } from "agents/internal";
import type { ThinkModel, TurnConfig, TurnContext } from "../turn-types";

/**
 * Best-effort JSON-safe normalization. Strips functions, AbortSignals,
 * symbols, and replaces `Error` instances with `{ name, message, stack }`.
 * Falls back to `String(value)` for anything that won't round-trip.
 */
function jsonSafe(value: unknown, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return value;
  if (t === "bigint") return String(value);
  if (t === "function" || t === "symbol") return undefined;
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (Array.isArray(value)) return value.map((v) => jsonSafe(v, depth + 1));
  if (t === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Skip non-cloneable hosts like AbortSignal which carry event listeners.
      if (v instanceof AbortSignal) continue;
      const safe = jsonSafe(v, depth + 1);
      if (safe !== undefined) out[k] = safe;
    }
    return out;
  }
  try {
    return String(value);
  } catch {
    return undefined;
  }
}

/**
 * Serializable snapshot of TurnContext.
 * Passed to extension Workers during beforeTurn hook dispatch.
 * Plain data — no methods, no functions, no classes.
 */
interface TurnContextSnapshot {
  system: string;
  toolNames: string[];
  messageCount: number;
  continuation: boolean;
  body?: Record<string, unknown>;
  modelId: string;
  requestId?: string;
  trigger?: string;
}

/**
 * Create a serializable snapshot from a TurnContext.
 *
 * Pass `model` when `beforeTurn` already overrode it: `ctx.model` lazily
 * resolves the default model, which may need an AI binding the turn never uses.
 */
export function createTurnContextSnapshot(
  ctx: TurnContext,
  model: ThinkModel = ctx.model
): TurnContextSnapshot {
  return {
    system: ctx.system,
    toolNames: Object.keys(ctx.tools),
    messageCount: ctx.messages.length,
    continuation: ctx.continuation,
    body: ctx.body,
    modelId:
      typeof model === "string"
        ? model
        : (((model as unknown as Record<string, unknown>).modelId as string) ??
          "unknown"),
    ...(ctx.requestId !== undefined && { requestId: ctx.requestId }),
    ...(ctx.trigger !== undefined && { trigger: ctx.trigger })
  };
}

// ── Per-tool / per-step / per-chunk snapshots ─────────────────────────
// These are observation-only snapshots — extensions cannot return data
// that influences the turn (block/substitute/cancel etc.). Keep the
// payloads small; extensions that need richer state should subscribe
// to `beforeTurn` (which gives them the full TurnContextSnapshot) and
// stash references there.

/** Snapshot for the `beforeToolCall` hook. */
interface ToolCallStartSnapshot {
  toolName: string;
  toolCallId: string;
  input: unknown;
  stepNumber: number | undefined;
  dynamic?: boolean;
}

/** Snapshot for the `afterToolCall` hook. */
interface ToolCallFinishSnapshot {
  toolName: string;
  toolCallId: string;
  input: unknown;
  stepNumber: number | undefined;
  durationMs: number;
  success: boolean;
  output?: unknown;
  /** Normalized error: `{ name, message, stack }` for Error instances, otherwise `String(error)`. */
  error?: unknown;
  dynamic?: boolean;
}

/** Snapshot for the `onStepFinish` hook. */
interface StepFinishSnapshot {
  stepNumber: number;
  finishReason: string;
  text: string;
  reasoningText: string | undefined;
  toolCallCount: number;
  toolResultCount: number;
  usage:
    | {
        inputTokens: number | undefined;
        outputTokens: number | undefined;
        totalTokens: number | undefined;
        reasoningTokens: number | undefined;
        cachedInputTokens: number | undefined;
      }
    | undefined;
  /** Provider-specific metadata (e.g. Anthropic cache accounting). */
  providerMetadata: Record<string, unknown> | undefined;
}

/** Snapshot for the `onChunk` hook. High-frequency — keep minimal. */
interface ChunkSnapshot {
  type: string;
  text?: string;
  toolName?: string;
  toolCallId?: string;
}

export function createToolCallStartSnapshot(event: {
  toolCall: {
    toolName: string;
    toolCallId: string;
    input?: unknown;
    dynamic?: boolean;
  };
  stepNumber: number | undefined;
}): ToolCallStartSnapshot {
  return {
    toolName: event.toolCall.toolName,
    toolCallId: event.toolCall.toolCallId,
    input: jsonSafe(event.toolCall.input),
    stepNumber: event.stepNumber,
    ...(event.toolCall.dynamic !== undefined
      ? { dynamic: event.toolCall.dynamic }
      : {})
  };
}

export function createToolCallFinishSnapshot(event: {
  toolCall: {
    toolName: string;
    toolCallId: string;
    input?: unknown;
    dynamic?: boolean;
  };
  stepNumber: number | undefined;
  durationMs: number;
  success: boolean;
  output?: unknown;
  error?: unknown;
}): ToolCallFinishSnapshot {
  return {
    toolName: event.toolCall.toolName,
    toolCallId: event.toolCall.toolCallId,
    input: jsonSafe(event.toolCall.input),
    stepNumber: event.stepNumber,
    durationMs: event.durationMs,
    success: event.success,
    ...(event.success
      ? { output: jsonSafe(event.output) }
      : { error: jsonSafe(event.error) }),
    ...(event.toolCall.dynamic !== undefined
      ? { dynamic: event.toolCall.dynamic }
      : {})
  };
}

export function createStepFinishSnapshot(event: {
  stepNumber: number;
  finishReason: string;
  text: string;
  reasoningText: string | undefined;
  toolCalls: ReadonlyArray<unknown>;
  toolResults: ReadonlyArray<unknown>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
    cachedInputTokens?: number;
  };
  providerMetadata?: Record<string, unknown>;
}): StepFinishSnapshot {
  return {
    stepNumber: event.stepNumber,
    finishReason: event.finishReason,
    text: event.text,
    reasoningText: event.reasoningText,
    toolCallCount: event.toolCalls.length,
    toolResultCount: event.toolResults.length,
    usage: event.usage
      ? {
          inputTokens: event.usage.inputTokens,
          outputTokens: event.usage.outputTokens,
          totalTokens: event.usage.totalTokens,
          reasoningTokens:
            (
              event.usage as {
                outputTokenDetails?: { reasoningTokens?: number };
                reasoningTokens?: number;
              }
            ).outputTokenDetails?.reasoningTokens ??
            (event.usage as { reasoningTokens?: number }).reasoningTokens,
          cachedInputTokens:
            (
              event.usage as {
                inputTokenDetails?: { cacheReadTokens?: number };
                cachedInputTokens?: number;
              }
            ).inputTokenDetails?.cacheReadTokens ??
            (event.usage as { cachedInputTokens?: number }).cachedInputTokens
        }
      : undefined,
    providerMetadata: event.providerMetadata as
      | Record<string, unknown>
      | undefined
  };
}

export function createChunkSnapshot(event: {
  chunk: { type: string; [key: string]: unknown };
}): ChunkSnapshot {
  const c = event.chunk;
  const snapshot: ChunkSnapshot = { type: c.type };
  // text-delta / reasoning-delta carry `text`
  if (typeof c.text === "string") snapshot.text = c.text;
  // tool-related chunks carry tool identifiers
  if (typeof c.toolName === "string") snapshot.toolName = c.toolName;
  if (typeof c.toolCallId === "string") snapshot.toolCallId = c.toolCallId;
  return snapshot;
}

/**
 * Sanitize a name for use as a tool name prefix.
 * Replaces any non-alphanumeric characters with underscores and
 * collapses consecutive underscores.
 */
export function sanitizeName(name: string): string {
  if (!name || name.trim().length === 0) {
    throw new Error("Extension name must not be empty");
  }
  return name
    .replace(/[^a-zA-Z0-9]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

type TurnSnapshot = ReturnType<typeof createTurnContextSnapshot>;

/**
 * The released hooks, with the snapshot each extension is sent. Only the
 * snapshot crosses to the extension; `beforeTurn`'s `config` is the fold's
 * starting point and stays here.
 *
 * @internal
 */
export type ReleasedHooks = {
  beforeTurn: [{ snapshot: TurnSnapshot; config: TurnConfig }, TurnConfig];
  beforeToolCall: [unknown, void];
  afterToolCall: [unknown, void];
  onStepFinish: [unknown, void];
  onChunk: [unknown, void];
};

/** @internal */
export type ReleasedHookName = keyof ReleasedHooks;

/**
 * `TurnConfig` fields an extension's `beforeTurn` may set, last write wins.
 * `model` and `tools` are not among them: a sandboxed extension cannot send a
 * `LanguageModel` or an AI SDK tool over RPC. It uses `activeTools` instead.
 */
const EXTENSION_SCALAR_CONFIG_KEYS = [
  "system",
  "messages",
  "activeTools",
  "toolChoice",
  "maxSteps",
  "sendReasoning",
  "maxOutputTokens",
  "temperature",
  "topP",
  "topK",
  "presencePenalty",
  "frequencyPenalty",
  "stopSequences",
  "seed",
  "maxRetries",
  "timeout"
] as const satisfies ReadonlyArray<keyof TurnConfig>;

async function guarded<C, R>(
  hook: ReleasedHookName,
  handler: HookHandler<C, R>,
  context: C,
  timeoutMs: number
): Promise<R | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      handler(context),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Hook timeout: ${handler.extension}`)),
          timeoutMs
        );
      })
    ]);
  } catch (error) {
    console.warn(
      `[Think] Extension "${handler.extension}" ${hook} failed:`,
      error instanceof Error ? error.message : error
    );
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * How the released hooks combine, with `timeoutMs` per call.
 *
 * @internal
 */
export function releasedHookRules(
  timeoutMs: () => number
): HookRules<ReleasedHooks> {
  const observeEach =
    (hook: ReleasedHookName) =>
    async (
      context: unknown,
      handlers: readonly HookHandler<unknown, void>[]
    ): Promise<void> => {
      for (const handler of handlers) {
        await guarded(hook, handler, context, timeoutMs());
      }
    };
  return {
    async beforeTurn({ snapshot: first, config }, handlers) {
      if (handlers.length === 0) return config;
      let snapshot = first;
      const accumulated: TurnConfig = { ...config };
      for (const handler of handlers) {
        const changes = await guarded(
          "beforeTurn",
          handler,
          { snapshot, config: accumulated },
          timeoutMs()
        );
        if (!changes) continue;
        const writable = accumulated as Record<string, unknown>;
        for (const key of EXTENSION_SCALAR_CONFIG_KEYS) {
          const value = changes[key];
          if (value !== undefined) writable[key] = value;
        }
        if (changes.headers !== undefined) {
          accumulated.headers = {
            ...(accumulated.headers ?? {}),
            ...changes.headers
          };
        }
        if (changes.providerOptions !== undefined) {
          accumulated.providerOptions = {
            ...(accumulated.providerOptions ?? {}),
            ...changes.providerOptions
          };
        }
        // The next extension sees this one's changes.
        if (accumulated.system !== undefined) {
          snapshot = { ...snapshot, system: accumulated.system };
        }
        if (accumulated.activeTools !== undefined) {
          snapshot = { ...snapshot, toolNames: accumulated.activeTools };
        }
      }
      return accumulated;
    },
    beforeToolCall: observeEach("beforeToolCall"),
    afterToolCall: observeEach("afterToolCall"),
    onStepFinish: observeEach("onStepFinish"),
    onChunk: observeEach("onChunk")
  };
}

/**
 * Wrap a released extension source (`({ tools: {...}, hooks: {...} })`,
 * both optional) as the extension function the runtime runs: each tool
 * set as `<prefix>_<name>` with its JSON Schema, each hook subscribed.
 * A tool's `execute` and a hook get `(input, host)`, `host` being
 * `env.host` or null.
 */
export function wrapExtensionSource(source: string, name: string): string {
  const prefix = JSON.stringify(sanitizeName(name));
  return `import { env } from "cloudflare:workers";

const __ext = (${source});
if (__ext && typeof __ext === "object" && !("tools" in __ext) && !("hooks" in __ext)) {
  throw new Error(
    "Invalid extension source format. Expected { tools: {...}, hooks: {...} } " +
    "but got a flat object. Wrap your tools in a 'tools' key."
  );
}
const __tools = __ext.tools || {};
const __hooks = __ext.hooks || {};
const __name = ${JSON.stringify(name)};
const __host = () => env.host ?? null;

export default (ctx) => {
  ctx.tools.transform((tools) => {
    for (const [tool, def] of Object.entries(__tools)) {
      tools.set(${prefix} + "_" + tool, {
        description: "[" + __name + "] " + (def.description || tool),
        inputSchema: {
          type: "object",
          properties: def.parameters || {},
          required: def.required || []
        },
        execute: async (args) => {
          if (!def.execute) throw new Error("Unknown tool: " + tool);
          return def.execute(args, __host());
        }
      });
    }
  });
  for (const [hook, fn] of Object.entries(__hooks)) {
    ctx.on(hook, async (snapshot) => {
      const result = await fn(snapshot, __host());
      return hook === "beforeTurn" ? (result ?? {}) : undefined;
    });
  }
};
`;
}
