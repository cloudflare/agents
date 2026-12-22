import type { TracingContent } from "../otlp/recording";
import type { TracingConfig } from "../otlp/tracing";

/** Legacy overrides for messages and tool calls. OTLP defaults to on, native to off. */
export type AISDKStorageOptions = {
  readonly storeMessages?: boolean;
  readonly storeTools?: boolean;
};

/** Legacy storage flags resolved at construction time. */
export type ResolvedAISDKStorageOptions = {
  readonly storeMessages: boolean;
  readonly storeTools: boolean;
};

/** Instrumentation options for the AI SDK v6 and v7 wrapper. */
export type AISDKInstrumentationOptions = AISDKStorageOptions &
  TracingContent & {
    /**
     * Context keys to emit as `cloudflare.agents.runtime_context.{key}`, set
     * once for the wrapper rather than per call.
     *
     * Distinct from the AI SDK's own per-call `telemetry.includeRuntimeContext`,
     * which shares the name but selects keys that map onto the canonical
     * `cloudflare.agents.turn.*` / `cloudflare.agents.metadata.*` attributes.
     *
     * Applies to the wrapper path only (native tracing, and AI SDK v6): the v7
     * OTLP integration path has no equivalent and reads the SDK's per-call
     * `telemetry.includeRuntimeContext` instead.
     */
    readonly includeRuntimeContext?: readonly string[];
    /**
     * Route GenAI spans through this OTLP tracing instead of Workers' native
     * tracing, typically `otlpTracing({ exporter: env.OTLP })`. Left unset,
     * spans go to the native runtime tracer as before.
     */
    readonly tracing?: TracingConfig;
  };
