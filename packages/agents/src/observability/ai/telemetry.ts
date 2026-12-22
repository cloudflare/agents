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
  aiGatewayLogAttributes,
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
import { runInToolSpan } from "../tracing/tool-span";
import type { AgentSpan, TraceAttributes } from "../tracing/tracer";
import {
  modelInputAttributes,
  outputMessageAttributes,
  toolDefinitionsAttributes,
  toolInputAttributes,
  toolOutputAttributes
} from "./content";
import { extractAIGatewayLogId } from "./ai-gateway";
import { observeStream } from "./wrapper/streams";
import {
  approvalResponses,
  recordApprovalChild,
  recordApprovalSegment
} from "./wrapper/tools";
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
  /** Store model input/output on chat spans (gen_ai.input.messages / output.messages). Default true. */
  readonly storeMessages?: boolean;
  /** Store tool arguments/results on execute_tool spans. Default true. */
  readonly storeTools?: boolean;
};

type RecordingFlags = {
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
};

type TelemetryEvent = RecordingFlags & {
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
  readonly aiVersion?: string;
};

type LanguageModelCallEndEvent = RecordingFlags & {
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
  readonly aiVersion?: string;
};

type ToolCallShape = {
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
};

type ToolExecutionEndEvent = RecordingFlags & {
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

type ExecuteLanguageModelCallOptions<T> = RecordingFlags & {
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
  readonly execute: () => PromiseLike<T>;
};

type ExecuteToolOptions<T> = RecordingFlags & {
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
  readonly onStepEnd?: (event: {
    readonly callId?: string;
    readonly content?: unknown;
  }) => void;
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

type OperationState = RecordingFlags & {
  chat?: OTLPSpanHandle;
  // Keep completed tools only through step end, when automatic approvals
  // arrive and need the corresponding execution as their parent.
  tools?: Map<string, OTLPSpanHandle>;
  approved?: Set<string>;
  streamError?: unknown;
  readonly span: OTLPSpanHandle;
  /** False when the span belongs to a host operation the integration joined. */
  readonly owned: boolean;
  readonly operation: OperationName;
  readonly context: SemanticContext;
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

  // Early v7 releases forward raw events even when recording is disabled.
  // Error messages can contain either side of a request.
  const errorsFor = (flags: RecordingFlags, state?: OperationState) =>
    flags.recordInputs === false ||
    flags.recordOutputs === false ||
    state?.recordInputs === false ||
    state?.recordOutputs === false
      ? () => false
      : recording.errors;

  let spans: OTLPSpans;
  try {
    spans = otlpSpans(tracing);
  } catch {
    return {};
  }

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

  // Dropping one entry retires the whole tree. Late provider completions
  // and duplicate terminal callbacks cannot reopen a cancelled operation.
  const takeOperation = (callId: string, cause?: unknown) => {
    const state = operations.get(callId);
    if (!state) return;
    operations.delete(callId);
    const close = (span: OTLPSpanHandle) => {
      if (cause === undefined) safeFinish(span);
      else safeFail(span, cause);
    };
    state.tools?.forEach(close);
    if (state.chat) close(state.chat);
    state.chat = undefined;
    state.tools?.clear();
    return state;
  };

  const approval = (
    state: OperationState,
    toolName: string,
    id: string,
    decision: "requested" | "approved" | "denied"
  ) => {
    const parent = state.tools?.get(id);
    spans.run(parent ?? state.span, () => {
      const record = parent ? recordApprovalChild : recordApprovalSegment;
      record(tracing.tracer, toolName, id, decision, state.context);
    });
  };

  // Automatic decisions accompany requests in the completed step. Manual
  // responses instead arrive in the next call's input messages.
  const onStepEnd: AISDKTelemetry["onStepEnd"] = (event) => {
    const state = operations.get(event.callId ?? "");
    if (!state) return;
    try {
      if (!Array.isArray(event.content)) return;
      for (const part of event.content) {
        const item = readRecord(part);
        const call = readRecord(item?.toolCall);
        const id = readString(call?.toolCallId);
        const name = readString(call?.toolName);
        if (!id || !name) continue;
        if (item?.type === "tool-approval-request" && !item.isAutomatic) {
          approval(state, name, id, "requested");
        } else if (item?.type === "tool-approval-response") {
          approval(state, name, id, item.approved ? "approved" : "denied");
        }
      }
    } catch {
      // Malformed step data must not affect execution.
    } finally {
      state.tools?.clear();
    }
  };

  const onStart = (event: TelemetryEvent): void => {
    try {
      const callId = readString(event.callId);
      const operation = operationName(event.operationId);
      if (callId === undefined || operation === undefined) return;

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

      const joined = current && host ? current : undefined;
      const span = joined ?? spans.start(spec.name, spec.attributes);
      if (joined) joined.writeAttributes(spec.attributes);
      else setErrorRecording(span, errorsFor(event));
      const state: OperationState = {
        span,
        owned: !joined,
        operation,
        context,
        recordInputs: event.recordInputs,
        recordOutputs: event.recordOutputs
      };
      operations.set(callId, state);
      for (const decision of approvalResponses(event.messages)) {
        if (decision.approved)
          (state.approved ??= new Set()).add(decision.toolCallId);
        else approval(state, decision.toolName, decision.toolCallId, "denied");
      }
    } catch {
      // Tracing must never break the operation.
    }
  };

  const finishCall = (
    state: OperationState,
    span: OTLPSpanHandle,
    event: unknown,
    attributes: TraceAttributes
  ) => {
    if (extractFinishReason(event) === "error")
      state.streamError ??= new Error("Model call failed");
    const cause = state.streamError;
    if (span === state.span && !state.owned) {
      // Only the host can end a joined operation.
      span.writeAttributes(sumOnHost(span, attributes));
      if (cause !== undefined) span.writeAttributes(errorAttributes(cause));
    } else if (cause !== undefined) {
      span.writeAttributes(attributes);
      safeFail(span, cause);
    } else safeFinish(span, attributes);
  };

  const onEnd = (event: OperationEndEvent): void => {
    try {
      const callId = readString(event.callId);
      if (callId === undefined) return;
      const state = takeOperation(callId);
      if (!state) return;

      let attributes: TraceAttributes = {};
      try {
        attributes = finishAttributesFromResult(event, {
          includeResponse: true
        });
      } catch {
        // End the span with what it has rather than leaking it.
      }

      finishCall(state, state.span, event, attributes);
    } catch {
      // Tracing must never break the operation.
    }
  };

  const onAbort = (event: { readonly callId?: string }): void => {
    try {
      const callId = readString(event.callId);
      if (callId === undefined) return;
      const canceled = cancellation();
      const state = takeOperation(callId, canceled);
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
      const state = takeOperation(callId, error);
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
    const state = callId && operations.get(callId);
    if (!state) return execute();
    let span: OTLPSpanHandle;
    try {
      const operation = state.operation;
      const inputs =
        state.recordInputs !== false && callOptions.recordInputs !== false;
      const tools = inputs ? recording.tools() : "off";
      const spec = modelCallSpan({
        attributes: {
          ...(inputs && modelInputAttributes(callOptions, recording, limits)),
          ...toolDefinitionsAttributes(
            callOptions.tools,
            tools !== "off",
            limits,
            { namesOnly: tools === "names" }
          )
        },
        context: state.context,
        model: readString(callOptions.modelId),
        operation: isStreamOperation(operation) ? "doStream" : "doGenerate",
        provider: readString(callOptions.provider),
        request: extractRequestSummary({ ...callOptions }, operation)
      });
      span = spans.start(spec.name, spec.attributes, state.span);
      setErrorRecording(span, errorsFor(callOptions, state));
      // A stream retry can replace an attempt without a terminal callback.
      if (state.chat)
        safeFail(
          state.chat,
          state.streamError ?? new Error("Model stream retried")
        );
      state.chat = span;
      state.streamError = undefined;
    } catch {
      return execute();
    }
    const failed = (error: unknown) => {
      if (state.chat === span) state.chat = undefined;
      noteGateway(span, error);
      safeFail(span, error);
    };
    let ran = false;
    let outcome: PromiseLike<T>;
    try {
      outcome = spans.run(span, () => {
        ran = true;
        return execute();
      });
    } catch (error) {
      failed(error);
      if (!ran) return execute();
      throw error;
    }

    return Promise.resolve(outcome).then(
      (value) => {
        noteGateway(span, value);
        if (state.chat !== span || !isStreamOperation(state.operation))
          return value;
        try {
          const result = readRecord(value);
          if (result?.stream instanceof ReadableStream) {
            // The raw provider stream is the only place v7 exposes in-band
            // errors and Gateway metadata together with the model attempt.
            result.stream = observeStream(result.stream, {
              cancel() {
                // The SDK also cancels the provider before retrying an
                // in-band error. Only a consumer abort ends the whole turn.
                if (state.chat === span && state.streamError === undefined)
                  onAbort({ callId });
              },
              observeChunk(chunk) {
                if (state.chat !== span) return;
                const part = readRecord(chunk);
                if (part?.type === "error")
                  state.streamError =
                    part.error ?? new Error("Model stream failed");
                if (
                  part?.type === "response-metadata" ||
                  part?.type === "finish"
                )
                  noteGateway(span, chunk);
              }
            });
          }
        } catch {
          // A readonly result still gets its terminal telemetry callbacks.
        }
        return value;
      },
      (error: unknown) => {
        failed(error);
        throw error;
      }
    );
  };

  const onLanguageModelCallEnd = (event: LanguageModelCallEndEvent): void => {
    try {
      const callId = readString(event.callId);
      if (callId === undefined) return;
      const state = operations.get(callId);
      if (!state?.chat) return;
      const span = state.chat;
      state.chat = undefined;

      let attributes: TraceAttributes = {};
      try {
        const timeToFirstMs = readNumber(
          event.performance?.timeToFirstOutputMs
        );
        const messages =
          event.recordOutputs !== false &&
          state.recordOutputs !== false &&
          recording.messages();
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
      finishCall(state, span, event, attributes);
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
    const state = callId && operations.get(callId);
    if (!state || !toolCallId) return execute();
    let span: OTLPSpanHandle;
    try {
      const toolCall = toolOptions.toolCall;
      const toolName = readString(toolCall?.toolName) ?? "tool";
      const spec = toolCallSpan({
        context: state.context,
        operation: "tool.execute",
        toolCallId,
        toolName
      });
      span = spans.start(
        spec.name,
        {
          ...spec.attributes,
          ...toolInputAttributes(
            toolCall?.input,
            state.recordInputs !== false &&
              toolOptions.recordInputs !== false &&
              recording.toolCalls(),
            limits
          )
        },
        state.span
      );
      setErrorRecording(span, errorsFor(toolOptions, state));
      (state.tools ??= new Map()).set(toolCallId, span);
      if (state.approved?.delete(toolCallId)) {
        approval(state, toolName, toolCallId, "approved");
      }
    } catch {
      return execute();
    }

    let ran = false;
    try {
      const toolSpan = span;
      return spans.run(toolSpan, () => {
        ran = true;
        return runInToolSpan(toolSpan, execute);
      });
    } catch (error) {
      // Once started, the SDK reports tool errors via onToolExecutionEnd.
      if (ran) throw error;
      safeFail(span, error);
      state.tools.delete(toolCallId);
      return execute();
    }
  };

  const onToolExecutionEnd = (event: ToolExecutionEndEvent): void => {
    try {
      const callId = readString(event.callId);
      const toolCallId =
        readString(event.toolCall?.toolCallId) ??
        readString(event.toolOutput?.toolCallId);
      if (callId === undefined || toolCallId === undefined) return;
      const state = operations.get(callId);
      const span = state?.tools?.get(toolCallId);
      if (!state || !span) return;

      const toolOutput = event.toolOutput;
      if (toolOutput?.type === "tool-error") {
        span.fail(toolOutput.error);
        return;
      }
      safeFinish(
        span,
        toolOutputAttributes(
          toolOutput?.output,
          event.recordOutputs !== false &&
            state.recordOutputs !== false &&
            recording.toolCalls(),
          limits
        )
      );
    } catch {
      // Tracing must never break the operation.
    }
  };

  return {
    onStart,
    onStepEnd,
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

function noteGateway(span: OTLPSpanHandle, value: unknown) {
  try {
    const id = extractAIGatewayLogId(value);
    if (id) span.writeAttributes(aiGatewayLogAttributes(id));
  } catch {
    // Provider metadata is best effort.
  }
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
