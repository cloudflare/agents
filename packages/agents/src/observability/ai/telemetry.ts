/**
 * `cloudflareTelemetry()`: an AI SDK v7 `Telemetry` integration that records
 * GenAI spans over `otlpTracing()`.
 *
 * The SDK calls the event callbacks around its operation lifecycle and wraps
 * model calls and tool execution through `executeLanguageModelCall` and
 * `executeTool`. Spans are matched by `callId` (and `toolCallId` for tools),
 * never by ambient state, so concurrent operations in one isolate stay apart.
 * Every callback fails open: a tracing failure never stops the model or tool
 * work, runs it twice, or replaces an error the work threw.
 */
import { TraceAttribute } from "../genai/attributes";
import {
  finishAttributes,
  metadataAttributes,
  modelCallSpan,
  operationSpan,
  toolCallSpan
} from "../genai/telemetry";
import type { SemanticContext } from "../genai/telemetry";
import type { TracingContent } from "../otlp/recording";
import {
  OTLP_TRACER_LIMITS,
  otlpSpans,
  resolveTracing,
  setErrorRecording,
  type OTLPSpanHandle,
  type OTLPSpans,
  type TracingConfig
} from "../otlp/tracing";
import type { AgentSpan, TraceAttributes } from "../tracing/tracer";
import {
  modelInputAttributes,
  outputMessageAttributes,
  toolDefinitionsAttributes,
  toolInputAttributes,
  toolOutputAttributes
} from "./content";
import { readNumber, readString } from "./read";
import { resolveRecording } from "./recording";
import {
  extractAISDKTokenUsage,
  extractFinishReason,
  extractRequestSummary,
  extractResponseInfo,
  finishAttributesFromResult
} from "./wrapper/extract";

export type CloudflareTelemetryOptions = TracingContent & {
  /** The tracing instance, or options to create one. */
  readonly tracing: TracingConfig;
  /** Store model input/output on chat spans (gen_ai.input.messages / output.messages). Default false. */
  readonly storeMessages?: boolean;
  /** Store tool arguments/results on execute_tool spans. Default false. */
  readonly storeTools?: boolean;
};

type TelemetryEvent = {
  readonly callId?: string;
  readonly operationId?: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly instructions?: unknown;
  readonly messages?: unknown;
  readonly prompt?: unknown;
  readonly tools?: unknown;
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly maxOutputTokens?: number;
  readonly presencePenalty?: number;
  readonly frequencyPenalty?: number;
  readonly seed?: number;
  readonly functionId?: string;
  readonly runtimeContext?: unknown;
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
  readonly aiVersion?: string;
};

type LanguageModelCallEndEvent = {
  readonly callId?: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly finishReason?: unknown;
  readonly usage?: unknown;
  readonly content?: unknown;
  readonly responseId?: string;
  readonly performance?:
    | { readonly timeToFirstOutputMs?: number | undefined }
    | undefined;
  readonly functionId?: string;
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
  readonly aiVersion?: string;
};

type ToolCallShape = {
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
};

type ToolExecutionEndEvent = {
  readonly callId?: string;
  readonly toolCall?: ToolCallShape | undefined;
  readonly toolOutput?:
    | {
        readonly type?: string;
        readonly toolCallId?: string;
        readonly output?: unknown;
        readonly error?: unknown;
      }
    | undefined;
};

type ExecuteLanguageModelCallOptions<T> = {
  readonly callId: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly instructions?: unknown;
  readonly messages?: unknown;
  readonly tools?: unknown;
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly maxOutputTokens?: number;
  readonly presencePenalty?: number;
  readonly frequencyPenalty?: number;
  readonly seed?: number;
  readonly functionId?: string;
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
  readonly execute: () => PromiseLike<T>;
};

type ExecuteToolOptions<T> = {
  readonly callId: string;
  readonly toolCallId: string;
  readonly toolCall?: ToolCallShape | undefined;
  readonly execute: () => PromiseLike<T>;
};

type OperationEndEvent = {
  readonly callId?: string;
  readonly finishReason?: unknown;
  readonly usage?: unknown;
  readonly totalUsage?: unknown;
  readonly toolCalls?: unknown;
  readonly response?: unknown;
  readonly model?: unknown;
};

/**
 * The structural contract of an AI SDK v7 `Telemetry` integration. Only the
 * callbacks this integration implements are declared; it is assignable to
 * `import("ai").Telemetry` without a runtime or type dependency on `ai`.
 */
export type AISDKTelemetry = {
  readonly onStart?: (event: TelemetryEvent) => void;
  readonly onEnd?: (event: OperationEndEvent) => void;
  readonly onAbort?: (event: { readonly callId?: string }) => void;
  readonly onError?: (event: unknown) => void;
  readonly onLanguageModelCallEnd?: (event: LanguageModelCallEndEvent) => void;
  readonly onToolExecutionEnd?: (event: ToolExecutionEndEvent) => void;
  readonly executeLanguageModelCall?: <T>(
    options: ExecuteLanguageModelCallOptions<T>
  ) => PromiseLike<T>;
  readonly executeTool?: <T>(options: ExecuteToolOptions<T>) => PromiseLike<T>;
};

type OperationName =
  | "generateText"
  | "streamText"
  | "generateObject"
  | "streamObject";

type OperationState = {
  readonly callId: string;
  readonly span: OTLPSpanHandle;
  /** False when the span belongs to a host operation the integration joined. */
  readonly owned: boolean;
  readonly operation: OperationName;
  readonly context: SemanticContext;
};

type ToolState = {
  readonly key: string;
  readonly callId: string;
  readonly span: OTLPSpanHandle;
  readonly spans: OTLPSpans;
};

/**
 * Operation spans a host opened with `openAISDKOperation()`. The host owns
 * their lifetime, so an integration joins them instead of opening a second
 * `invoke_agent`.
 */
/** What adds up over a host operation's calls: token counts, tool calls. */
const SUMMED = (key: string) =>
  key.startsWith("gen_ai.usage.") ||
  key.startsWith("cloudflare.agents.usage.") ||
  key === TraceAttribute.Cloudflare.ToolCount;

const hostOperationSpans = new WeakMap<AgentSpan, SemanticContext>();

/** Finish attributes already written to a joined host span, by attribute. */
const hostTotals = new WeakMap<AgentSpan, Map<string, number>>();

/**
 * @internal Marks an operation span a host owns (opened by
 * `openAISDKOperation()`) so `cloudflareTelemetry()` joins it rather than
 * opening a second `invoke_agent`.
 */
export function markHostOperationSpan(
  span: AgentSpan,
  context: SemanticContext = {}
): void {
  hostOperationSpans.set(span, context);
}

/** An AI SDK v7 `Telemetry` integration over `otlpTracing()`. */
export function cloudflareTelemetry(
  options: CloudflareTelemetryOptions
): AISDKTelemetry {
  const tracing = resolveTracing(options.tracing);
  const recording = resolveRecording(tracing, options);
  // The v7 integration always records OTLP spans, so content is fitted to
  // the OTLP limits even if the tracer did not declare them.
  const limits = tracing.tracer.limits ?? OTLP_TRACER_LIMITS;
  const operations = new Map<string, OperationState>();
  const chats = new Map<string, OTLPSpanHandle>();
  const tools = new Map<string, ToolState>();

  const getSpans = (): OTLPSpans | undefined => {
    try {
      return otlpSpans(tracing);
    } catch {
      return undefined;
    }
  };

  const sumOnHost = (
    span: AgentSpan,
    attributes: TraceAttributes
  ): TraceAttributes => {
    let totals = hostTotals.get(span);
    if (totals === undefined) {
      totals = new Map();
      hostTotals.set(span, totals);
    }
    const summed: Record<string, TraceAttributes[string]> = {};
    for (const [key, value] of Object.entries(attributes)) {
      if (typeof value === "number" && SUMMED(key)) {
        const total = (totals.get(key) ?? 0) + value;
        totals.set(key, total);
        summed[key] = total;
      } else {
        summed[key] = value;
      }
    }
    return summed;
  };

  const cleanupChildren = (callId: string, cause?: unknown): void => {
    for (const [key, tool] of tools) {
      if (tool.callId !== callId) continue;
      tools.delete(key);
      if (cause !== undefined) safeFail(tool.span, cause);
      else safeFinish(tool.span);
    }
    const chat = chats.get(callId);
    if (chat !== undefined) {
      chats.delete(callId);
      if (cause !== undefined) safeFail(chat, cause);
      else safeFinish(chat);
    }
  };

  const onStart = (event: TelemetryEvent): void => {
    try {
      const callId = readString(event.callId);
      const operation = operationName(event.operationId);
      if (callId === undefined || operation === undefined) return;
      const spans = getSpans();
      if (spans === undefined) return;

      const current = spans.current();
      const host = current && hostOperationSpans.get(current);
      const context = semanticContext(event, host ?? tracing);
      const runtimeContext = readRecord(event.runtimeContext);
      const spec = operationSpan({
        attributes: metadataAttributes(
          runtimeContext,
          TraceAttribute.Cloudflare.RuntimeContextPrefix
        ),
        context,
        model: readString(event.modelId),
        operation,
        provider: readString(event.provider),
        request: extractRequestSummary({ ...event }, operation)
      });

      if (current && host) {
        // Join the host's operation: describe it, but leave its lifetime to
        // the host.
        current.writeAttributes(spec.attributes);
        operations.set(callId, {
          callId,
          span: current,
          owned: false,
          operation,
          context
        });
        return;
      }

      const span = spans.start(spec.name, spec.attributes);
      setErrorRecording(span, recording.errors);
      operations.set(callId, {
        callId,
        span,
        owned: true,
        operation,
        context
      });
    } catch {
      // Tracing must never break the operation.
    }
  };

  const onEnd = (event: OperationEndEvent): void => {
    try {
      const callId = readString(event.callId);
      if (callId === undefined) return;
      const state = operations.get(callId);
      operations.delete(callId);
      cleanupChildren(callId);

      let attributes: TraceAttributes = {};
      try {
        attributes = finishAttributesFromResult(event, {
          includeResponse: true
        });
      } catch {
        // End the span with what it has rather than leaking it.
      }

      if (state === undefined) return;
      if (state.owned) state.span.finish(attributes);
      else state.span.writeAttributes(sumOnHost(state.span, attributes));
    } catch {
      // Tracing must never break the operation.
    }
  };

  const onAbort = (event: { readonly callId?: string }): void => {
    try {
      const callId = readString(event.callId);
      if (callId === undefined) return;
      const state = operations.get(callId);
      operations.delete(callId);
      const canceled = cancellation();
      cleanupChildren(callId, canceled);

      if (state === undefined) return;
      if (state.owned) state.span.fail(canceled);
      else {
        state.span.writeAttributes({
          "cloudflare.agents.canceled": true
        });
      }
    } catch {
      // Tracing must never break the operation.
    }
  };

  const onError = (event: unknown): void => {
    try {
      const record = readRecord(event);
      const callId = readString(record?.callId);
      if (callId === undefined) return;
      const error = record?.error;
      const state = operations.get(callId);
      operations.delete(callId);
      cleanupChildren(callId, error);

      if (state === undefined) return;
      if (state.owned) state.span.fail(error);
      else state.span.writeAttributes(errorAttributes(error));
    } catch {
      // Tracing must never break the operation.
    }
  };

  const executeLanguageModelCall = <T>(
    callOptions: ExecuteLanguageModelCallOptions<T>
  ): PromiseLike<T> => {
    const execute = callOptions.execute;
    const callId = readString(callOptions.callId);
    let opened:
      | { readonly span: OTLPSpanHandle; readonly spans: OTLPSpans }
      | undefined;

    try {
      const spans = getSpans();
      if (spans !== undefined && callId !== undefined) {
        const state = operations.get(callId);
        const operation = state?.operation ?? "generateText";
        const tools = recording.tools();
        const spec = modelCallSpan({
          attributes: {
            ...modelInputAttributes(callOptions, recording, limits),
            ...toolDefinitionsAttributes(
              callOptions.tools,
              tools !== "off",
              limits,
              { namesOnly: tools === "names" }
            )
          },
          context: state?.context,
          model: readString(callOptions.modelId),
          operation: isStreamOperation(operation) ? "doStream" : "doGenerate",
          provider: readString(callOptions.provider),
          request: extractRequestSummary({ ...callOptions }, operation)
        });
        const span = spans.start(spec.name, spec.attributes, state?.span);
        setErrorRecording(span, recording.errors);
        opened = { span, spans };
      }
    } catch {
      opened = undefined;
    }

    if (opened === undefined) return execute();

    const { span, spans } = opened;
    let ran = false;
    let outcome: PromiseLike<T>;
    try {
      outcome = spans.run(span, () => {
        ran = true;
        return execute();
      });
    } catch (error) {
      if (!ran) {
        safeFail(span, error);
        return execute();
      }
      safeFail(span, error);
      throw error;
    }

    return Promise.resolve(outcome).then(
      (value) => {
        // The successful attempt's span receives onLanguageModelCallEnd's
        // finish attributes.
        if (callId !== undefined) chats.set(callId, span);
        return value;
      },
      (error: unknown) => {
        // A failed retry attempt ends as its own failed chat span.
        safeFail(span, error);
        throw error;
      }
    );
  };

  const onLanguageModelCallEnd = (event: LanguageModelCallEndEvent): void => {
    try {
      const callId = readString(event.callId);
      if (callId === undefined) return;
      const span = chats.get(callId);
      if (span === undefined) return;
      chats.delete(callId);

      let attributes: TraceAttributes = {};
      try {
        const timeToFirstMs = readNumber(
          event.performance?.timeToFirstOutputMs
        );
        const messages = recording.messages();
        attributes = {
          ...finishAttributes({
            finishReason: extractFinishReason(event),
            response: extractResponseInfo({
              responseId: readString(event.responseId),
              responseModel: readString(event.modelId)
            }),
            timeToFirstChunkSeconds:
              timeToFirstMs === undefined ? undefined : timeToFirstMs / 1000,
            usage: extractAISDKTokenUsage(event)
          }),
          ...outputMessageAttributes(
            event,
            messages,
            limits,
            messages ? recording.messageOptions() : undefined
          )
        };
      } catch {
        // Finish the span with what it has rather than leaking it.
      }
      safeFinish(span, attributes);
    } catch {
      // Tracing must never break the operation.
    }
  };

  const executeTool = <T>(
    toolOptions: ExecuteToolOptions<T>
  ): PromiseLike<T> => {
    const execute = toolOptions.execute;
    const callId = readString(toolOptions.callId);
    const toolCallId =
      readString(toolOptions.toolCallId) ??
      readString(toolOptions.toolCall?.toolCallId);
    let opened: ToolState | undefined;

    try {
      const spans = getSpans();
      if (
        spans !== undefined &&
        callId !== undefined &&
        toolCallId !== undefined
      ) {
        const state = operations.get(callId);
        const toolCall = toolOptions.toolCall;
        const toolName = readString(toolCall?.toolName) ?? "tool";
        const spec = toolCallSpan({
          context: state?.context,
          operation: "tool.execute",
          toolCallId,
          toolName
        });
        const span = spans.start(
          spec.name,
          {
            ...spec.attributes,
            ...toolInputAttributes(
              toolCall?.input,
              recording.toolCalls(),
              limits
            )
          },
          state?.span
        );
        const key = `${callId}:${toolCallId}`;
        setErrorRecording(span, recording.errors);
        opened = { key, callId, span, spans };
        tools.set(key, opened);
      }
    } catch {
      opened = undefined;
    }

    if (opened === undefined) return execute();

    const { key, span, spans } = opened;
    let ran = false;
    let outcome: PromiseLike<T>;
    try {
      outcome = spans.run(span, () => {
        ran = true;
        return execute();
      });
    } catch (error) {
      if (!ran) {
        safeFail(span, error);
        tools.delete(key);
        return execute();
      }
      // Let onToolExecutionEnd classify the tool error; the SDK catches it
      // and notifies the end callback.
      throw error;
    }

    return Promise.resolve(outcome).then(
      (value) => value,
      (error: unknown) => {
        throw error;
      }
    );
  };

  const onToolExecutionEnd = (event: ToolExecutionEndEvent): void => {
    try {
      const callId = readString(event.callId);
      const toolCallId =
        readString(event.toolCall?.toolCallId) ??
        readString(event.toolOutput?.toolCallId);
      if (callId === undefined || toolCallId === undefined) return;
      const key = `${callId}:${toolCallId}`;
      const state = tools.get(key);
      if (state === undefined) return;
      tools.delete(key);

      const toolOutput = event.toolOutput;
      if (toolOutput?.type === "tool-error") {
        state.span.fail(toolOutput.error);
        return;
      }
      safeFinish(
        state.span,
        toolOutputAttributes(toolOutput?.output, recording.toolCalls(), limits)
      );
    } catch {
      // Tracing must never break the operation.
    }
  };

  return {
    onStart,
    onEnd,
    onAbort,
    onError,
    onLanguageModelCallEnd,
    executeLanguageModelCall,
    executeTool,
    onToolExecutionEnd
  };
}

function operationName(value: unknown): OperationName | undefined {
  switch (value) {
    case "ai.generateText":
      return "generateText";
    case "ai.streamText":
      return "streamText";
    case "ai.generateObject":
      return "generateObject";
    case "ai.streamObject":
      return "streamObject";
    default:
      return undefined;
  }
}

function isStreamOperation(operation: OperationName): boolean {
  return operation === "streamText" || operation === "streamObject";
}

function semanticContext(
  event: {
    readonly runtimeContext?: unknown;
    readonly functionId?: unknown;
  },
  host?: SemanticContext
): SemanticContext {
  const runtime = readRecord(event.runtimeContext);
  const read = (key: string, semanticKey: string): string | undefined =>
    readString(runtime?.[key] ?? runtime?.[semanticKey]);

  return {
    agentId: read("agentId", "gen_ai.agent.id") ?? host?.agentId,
    agentName:
      read("agentName", "gen_ai.agent.name") ??
      readString(event.functionId) ??
      host?.agentName,
    agentVersion:
      read("agentVersion", "gen_ai.agent.version") ?? host?.agentVersion,
    conversationId:
      read("conversationId", "gen_ai.conversation.id") ?? host?.conversationId
  };
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function cancellation(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function errorAttributes(error: unknown): TraceAttributes {
  const type =
    typeof error === "object" && error !== null && "name" in error
      ? readString((error as { readonly name?: unknown }).name)
      : undefined;
  return {
    [TraceAttribute.General.ErrorType]:
      type ?? (typeof error === "string" ? "string" : "unexpected")
  };
}

function safeFinish(span: OTLPSpanHandle, attributes?: TraceAttributes): void {
  try {
    span.finish(attributes);
  } catch {
    // Tracing must never break the operation.
  }
}

function safeFail(span: OTLPSpanHandle, cause: unknown): void {
  try {
    span.fail(cause);
  } catch {
    // Tracing must never break the operation.
  }
}
