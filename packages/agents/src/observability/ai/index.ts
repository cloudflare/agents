import type { AISDKInstrumentationOptions } from "./options";
import { createAISDKWrapper } from "./wrapper/wrap";
import { resolveTracing } from "../otlp/tracing";
import { tracer } from "../tracing/cloudflare";

/**
 * Wraps an AI SDK namespace with tracing.
 */
export function wrapAISDK<T extends Record<string, unknown>>(
  ai: T,
  options: AISDKInstrumentationOptions = {}
): T {
  const tracing =
    options.tracing === undefined ? undefined : resolveTracing(options.tracing);
  return createAISDKWrapper(ai, {
    options,
    tracing,
    tracer: tracing?.tracer ?? tracer
  });
}

export type {
  AISDKInstrumentationOptions,
  AISDKStorageOptions
} from "./options";
export {
  cloudflareTelemetry,
  type CloudflareTelemetryOptions
} from "./telemetry";
