import { records } from "../otlp/recording";
import type { TracingContent } from "../otlp/recording";
import { recordingOf } from "../otlp/tracing";
import type { OTLPTracing } from "../otlp/tracing";
import type { AISDKStorageOptions } from "./options";

/** Options for formatting message content on a span. */
export type MessageContentOptions = {
  /**
   * Whether tool calls and results embedded in messages may be recorded.
   * Legacy `storeMessages` kept them even when `storeTools` was off; the
   * newer recording policy omits them unless `toolCalls` allows them.
   */
  readonly includeToolCalls?: boolean;
  readonly includeErrors?: () => boolean;
};

/** How much of a tool definition to record. */
export type ToolDefinitionsMode = "off" | "names" | "full";

/**
 * The recording policy resolved for one wrapper or integration: the
 * instrumentation's options layered over the tracing instance's policy, plus
 * the legacy `storeMessages` / `storeTools` fallbacks.
 */
export type AISDKRecording = {
  readonly legacyMessages: boolean;
  /** Whether any Pi-style recording option was set. */
  readonly newPolicy: boolean;
  /** Whether input/output messages are recorded now. */
  messages(): boolean;
  systemInstructions(): boolean;
  errors(): boolean;
  /** Whether tool arguments/results are recorded now. */
  toolCalls(): boolean;
  /** Whether tool definitions are recorded now, and how fully. */
  tools(): ToolDefinitionsMode;
  /** Options for formatting recorded messages now. */
  messageOptions(): MessageContentOptions;
};

/**
 * Resolve the recording policy for an AI SDK wrapper or telemetry integration.
 * Explicit recording options override the tracing instance's policy per rung;
 * legacy `storeMessages` / `storeTools` remain fallbacks when no newer option
 * overrides them.
 */
export function resolveRecording(
  tracing: OTLPTracing | undefined,
  options: AISDKStorageOptions & TracingContent = {}
): AISDKRecording {
  const fromTracing: TracingContent = tracing ? recordingOf(tracing) : {};
  const policy: TracingContent = {
    content: options.content ?? fromTracing.content,
    messages: options.messages ?? fromTracing.messages,
    systemInstructions:
      options.systemInstructions ?? fromTracing.systemInstructions,
    errors: options.errors ?? fromTracing.errors,
    tools: options.tools ?? fromTracing.tools,
    toolCalls: options.toolCalls ?? fromTracing.toolCalls
  };
  const legacyMessages = options.storeMessages === true;
  const legacyTools = options.storeTools === true;
  const newPolicy = Object.values(policy).some((value) => value !== undefined);

  const messages = () => records(policy, "messages", legacyMessages);
  const toolCalls = () => records(policy, "toolCalls", legacyTools);
  const tools = (): ToolDefinitionsMode => {
    if (!newPolicy) return "off";
    return records(policy, "tools", false) ? "full" : "names";
  };
  const errors = () => records(policy, "errors");
  const messageOptions = (): MessageContentOptions =>
    newPolicy
      ? { includeToolCalls: toolCalls(), includeErrors: errors }
      : { includeToolCalls: true };

  return {
    legacyMessages,
    systemInstructions: () => records(policy, "systemInstructions"),
    errors,
    newPolicy,
    messages,
    toolCalls,
    tools,
    messageOptions
  };
}
