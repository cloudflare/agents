import {
  subscribe as dcSubscribe,
  unsubscribe as dcUnsubscribe
} from "node:diagnostics_channel";
import type { ObservabilityEvent } from "./emitter";
export { channels } from "./diagnostics";
export { genericObservability } from "./emitter";
export type { Observability, ObservabilityEvent } from "./emitter";
export { experimental_registerOpenTelemetry } from "./otel";
export {
  memoryExporter,
  type ExportedSpan,
  type MemoryExporter,
  type OTLPSink,
  type OTLPTraceRequest,
  type TracingWarning,
  type TracingWarningName
} from "./otlp/otlp";
export {
  otlpTracing,
  type OTLPTracing,
  type OTLPTracingOptions,
  type Recording,
  type TracingConfig,
  type TracingContent
} from "./otlp/tracing";

/**
 * Channel keys whose diagnostics channel name differs from `agents:${key}`.
 * Keep this in sync with {@link channels} for any camelCase key that maps to a
 * snake_case diagnostics channel.
 */
const CHANNEL_DIAGNOSTIC_NAME_OVERRIDES: Partial<Record<string, string>> = {
  agentTool: "agents:agent_tool"
};

/**
 * Maps each channel key to the observability events it carries.
 */
export type ChannelEventMap = {
  state: Extract<ObservabilityEvent, { type: `state:${string}` }>;
  rpc: Extract<ObservabilityEvent, { type: "rpc" | `rpc:${string}` }>;
  message: Extract<
    ObservabilityEvent,
    {
      type:
        | `message:${string}`
        | `tool:${string}`
        | `submission:${string}`
        | `action:${string}`;
    }
  >;
  chat: Exclude<
    Extract<ObservabilityEvent, { type: `chat:${string}` }>,
    { type: `chat:transcript:${string}` }
  >;
  transcript: Extract<
    ObservabilityEvent,
    { type: `transcript:${string}` | `chat:transcript:${string}` }
  >;
  fiber: Extract<ObservabilityEvent, { type: `fiber:${string}` }>;
  agentTool: Extract<ObservabilityEvent, { type: `agent_tool:${string}` }>;
  schedule: Extract<
    ObservabilityEvent,
    { type: `schedule:${string}` | `queue:${string}` }
  >;
  lifecycle: Extract<
    ObservabilityEvent,
    { type: "connect" | "disconnect" | "destroy" }
  >;
  workflow: Extract<ObservabilityEvent, { type: `workflow:${string}` }>;
  mcp: Extract<ObservabilityEvent, { type: `mcp:${string}` }>;
  email: Extract<ObservabilityEvent, { type: `email:${string}` }>;
  channel: Extract<
    ObservabilityEvent,
    { type: `channel:${string}` | `notice:${string}` }
  >;
};

/**
 * Subscribe to a typed observability channel.
 *
 * ```ts
 * import { subscribe } from "agents/observability";
 *
 * const unsub = subscribe("rpc", (event) => {
 *   console.log(event.payload.method); // fully typed
 * });
 * ```
 *
 * @returns A function that unsubscribes the callback.
 */
export function subscribe<K extends keyof ChannelEventMap>(
  channelKey: K,
  callback: (event: ChannelEventMap[K]) => void
): () => void {
  const name =
    CHANNEL_DIAGNOSTIC_NAME_OVERRIDES[channelKey] ?? `agents:${channelKey}`;
  const handler = (message: unknown, _name: string | symbol) =>
    callback(message as ChannelEventMap[K]);
  dcSubscribe(name, handler);
  return () => dcUnsubscribe(name, handler);
}
