import { AsyncLocalStorage } from "node:async_hooks";
import { __DO_NOT_USE_WILL_BREAK__agentContext as agentContext } from "../../../internal_context";
import type { AISDKInstrumentationOptions } from "../options";
import { readString } from "../read";
import { resolveRecording, type AISDKRecording } from "../recording";
import {
  cloudflareTelemetry,
  markHostOperationSpan,
  type AISDKTelemetry
} from "../telemetry";
import { TraceAttribute } from "../../genai/attributes";
import {
  isOTLPSpanHandle,
  setErrorRecording,
  resolveTracing,
  type OTLPSpanHandle,
  type TracingConfig
} from "../../otlp/tracing";
import {
  metadataAttributes,
  operationSpan,
  operationSpanName
} from "../../genai/telemetry";
import type { SemanticContext } from "../../genai/telemetry";
import { writeSpanAttributes } from "../../tracing/tracer";
import type { TraceAttributes } from "../../tracing/tracer";
import type {
  AgentSpan,
  AgentTracer,
  SpanIdentity
} from "../../tracing/tracer";
import {
  extractModelInfo,
  extractRequestSummary,
  finishAttributesFromResult
} from "./extract";
import type { ModelInfo } from "./extract";
import { wrapModel } from "./model";
import { finishWhenStreamCompletes, observeStream } from "./streams";
import {
  recordApprovalSegment,
  recordDeniedApprovalResponses,
  wrapToolApprovalPolicy,
  wrapTools
} from "./tools";
import type {
  AISDKCallParams,
  AISDKOperation,
  AISDKWrapLanguageModel
} from "./types";

type AISDKOperationName =
  | "generateObject"
  | "generateText"
  | "streamObject"
  | "streamText";

export type { AISDKNamespace } from "./types";

/** Tracing configuration for the AI SDK compatibility wrapper. */
export type AISDKWrapperInstrumentation = {
  readonly options?: AISDKInstrumentationOptions;
  readonly tracer: AgentTracer;
  /**
   * The OTLP tracing the tracer came from, when it is one. On AI SDK v7 the
   * wrapper composes `cloudflareTelemetry()` into the call's telemetry instead
   * of proxying the model and tools.
   */
  readonly tracing?: TracingConfig;
};

/**
 * Wraps an AI SDK namespace object with tracing while preserving its public
 * shape and overloaded call signatures across supported majors.
 */
export function createAISDKWrapper<T extends Record<string, unknown>>(
  ai: T,
  instrumentation: AISDKWrapperInstrumentation
): T {
  const target = isModuleNamespace(ai) ? Object.setPrototypeOf({}, ai) : ai;
  // Cache wrappers so repeated property reads return the same function
  // (memoization patterns like `wrapped.streamText === wrapped.streamText`).
  const wrapperCache = new Map<PropertyKey, AISDKOperation>();
  const tracing =
    instrumentation.tracing === undefined
      ? undefined
      : resolveTracing(instrumentation.tracing);
  const resolved =
    tracing === instrumentation.tracing
      ? instrumentation
      : { ...instrumentation, tracing };
  const options = resolved.options;
  // One integration for every call through this wrapper, not one per call.
  const telemetry =
    tracing !== undefined && isAISDKV7(ai)
      ? cloudflareTelemetry({
          tracing,
          storeMessages: options?.storeMessages,
          storeTools: options?.storeTools,
          content: options?.content,
          messages: options?.messages,
          systemInstructions: options?.systemInstructions,
          errors: options?.errors,
          tools: options?.tools,
          toolCalls: options?.toolCalls
        })
      : undefined;

  return new Proxy(target, {
    get(proxyTarget, property, receiver) {
      const original = Reflect.get(proxyTarget, property, receiver) as unknown;

      if (isWrappedOperationName(property) && typeof original === "function") {
        let wrapper = wrapperCache.get(property);
        if (!wrapper) {
          wrapper = createOperationWrapper(
            property,
            toAISDKOperation(original),
            readWrapLanguageModel(ai),
            resolved,
            telemetry
          );
          wrapperCache.set(property, wrapper);
        }
        return wrapper;
      }

      return original;
    }
  }) as T;
}

/** What adds up over an operation's calls: token counts, tool calls. */
const SUMMED = (key: string) =>
  key.startsWith("gen_ai.usage.") ||
  key.startsWith("cloudflare.agents.usage.") ||
  key === TraceAttribute.Cloudflare.ToolCount;

/**
 * The operation span a host opened for the work running now, if it did:
 * a wrapped AI SDK call made inside it is part of that operation and opens
 * no operation span of its own.
 */
const hostOperation = new AsyncLocalStorage<AISDKOperationTrace>();

/**
 * @internal Run `work` inside an operation span its host opened
 * ({@link openAISDKOperation}): with the span active, and so that a
 * wrapped `streamText` / `generateText` call made by `work` (an app's own,
 * through {@link createAISDKWrapper}) joins it: the call describes the
 * host's span, its `chat` and `execute_tool` spans are that span's
 * children, and what it used is noted on it. On v7 with OTLP tracing the
 * integration joins the marked host span and adds up what each call used.
 * The host ends the span.
 */
export function runInAISDKOperation<R>(
  trace: AISDKOperationTrace,
  work: () => R
): R {
  return trace.run(() => hostOperation.run(trace, work));
}

/** One operation span over model calls its host makes one at a time. */
export type AISDKOperationTrace = {
  /** Identity defaults for calls joined to this turn. */
  readonly context?: SemanticContext;
  /** Whether anything is listening: a host can skip work only a span needs. */
  readonly traced: boolean;
  /**
   * The span's IDs and start time, on an OTLP span: what a host keeps to
   * open the same span in a later invocation (`openAISDKOperation`'s
   * `resumes`). Absent on native tracing, which can't set IDs.
   */
  readonly identity?: SpanIdentity;
  /** Run `work` with the operation span active: what it traces is a child. */
  run<R>(work: () => R): R;
  /** `model` with each call traced as a `chat` span. */
  model<M>(model: M): M;
  /**
   * Describe the operation from a model call's arguments (its model, its
   * request settings): for a span opened before they were known.
   */
  describe(params: AISDKCallParams): void;
  /**
   * Record what became of a tool call that waits on an approval and did
   * not run here: asked for, refused, or approved and answered by a hook.
   * An `execute_tool` span with a `tool_approval` under it, as the wrapped
   * call writes.
   */
  approval(
    toolName: string,
    toolCallId: string,
    state: "requested" | "denied" | "approved"
  ): void;
  /**
   * @internal Add what one model call of the operation reported (its
   * finish attributes) to the span, which stays open. Token counts add up
   * over the operation's calls; the rest is the last call's.
   */
  note(attributes: TraceAttributes): void;
  /** End the span with the operation's totals: the AI SDK's result shape. */
  finish(result?: unknown): void;
  /**
   * End the span as failed (or cancelled, for an abort), with the totals
   * of what ran before it, if any.
   */
  fail(cause: unknown, result?: unknown): void;
};

/**
 * @internal For a host that makes an operation's model calls itself, one
 * `streamText` call a step (a harness that runs its own tool loop): ONE
 * operation span for all of them, as one multi-step `streamText` call gets
 * from {@link createAISDKWrapper}. The span is named from `params` (the
 * agent's name in its telemetry settings) and described from them; a host
 * that opens it before its first model call describes it again then
 * (`describe`). The caller MUST call `finish` or `fail`, unless the work goes
 * on in a later invocation: that one opens the span again with `resumes`
 * (the `identity` this one had), and ends it, so the operation is one span.
 */
export function openAISDKOperation(
  ai: Record<string, unknown>,
  instrumentation: AISDKWrapperInstrumentation,
  params: AISDKCallParams,
  resumes?: SpanIdentity
): AISDKOperationTrace {
  const operationName: AISDKOperationName = "streamText";
  const wrapLanguageModel = readWrapLanguageModel(ai);
  const tracing =
    instrumentation.tracing === undefined
      ? undefined
      : resolveTracing(instrumentation.tracing);
  const recording = resolveRecording(tracing, instrumentation.options ?? {});
  return instrumentation.tracer.openSpan(
    operationSpanName(agentNameForCall(params) ?? tracing?.agentName),
    {},
    (operationSpan): AISDKOperationTrace => {
      if (!operationSpan.isTraced) {
        operationSpan.finish();
        return {
          traced: false,
          run: (work) => work(),
          model: (model) => model,
          describe() {},
          approval() {},
          note() {},
          finish() {},
          fail() {}
        };
      }
      const context = semanticContext(params, tracing);
      if (isOTLPSpanHandle(operationSpan)) {
        // An AI SDK v7 integration called inside this operation joins the
        // host's span instead of opening a second `invoke_agent`.
        markHostOperationSpan(operationSpan, context);
      }
      writeSpanAttributes(
        operationSpan,
        operationSpanForCall(
          operationName,
          extractModelInfo(params.model),
          params,
          instrumentation.options,
          context
        ).attributes
      );
      // The span is active here: work run through the snapshot later is
      // traced under it.
      const active = AsyncLocalStorage.snapshot();
      // Token counts noted so far, by attribute: they add up over the calls.
      const counted = new Map<string, number>();
      return {
        traced: true,
        ...(isOTLPSpanHandle(operationSpan) && {
          identity: identityOf(operationSpan)
        }),
        context,
        run: (work) => active(work),
        model: <M>(model: M): M =>
          // SAFETY: `wrapModel` returns the model it was given, wrapped.
          wrapModel(
            instrumentation.tracer,
            wrapLanguageModel,
            model,
            operationName,
            recording,
            context
          ) as M,
        describe: (described) =>
          writeSpanAttributes(
            operationSpan,
            operationSpanForCall(
              operationName,
              extractModelInfo(described.model),
              described,
              instrumentation.options,
              semanticContext(described, context)
            ).attributes
          ),
        approval: (toolName, toolCallId, state) =>
          active(() =>
            recordApprovalSegment(
              instrumentation.tracer,
              toolName,
              toolCallId,
              state,
              context
            )
          ),
        note: (attributes) => {
          const summed: Record<string, TraceAttributes[string]> = {};
          for (const [key, value] of Object.entries(attributes)) {
            if (typeof value === "number" && SUMMED(key)) {
              const total = (counted.get(key) ?? 0) + value;
              counted.set(key, total);
              summed[key] = total;
            } else {
              summed[key] = value;
            }
          }
          writeSpanAttributes(operationSpan, summed);
        },
        finish: (result) =>
          operationSpan.finish(
            result === undefined
              ? undefined
              : finishAttributesFromResult(result, { includeResponse: false })
          ),
        fail: (cause, result) => {
          if (result !== undefined) {
            writeSpanAttributes(
              operationSpan,
              finishAttributesFromResult(result, { includeResponse: false })
            );
          }
          operationSpan.fail(cause);
        }
      };
    },
    resumes && { resumes }
  );
}

function identityOf(span: OTLPSpanHandle): SpanIdentity {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    startTime: span.startTime
  };
}

function readWrapLanguageModel(
  ai: Record<string, unknown>
): AISDKWrapLanguageModel | undefined {
  const value = ai.wrapLanguageModel;
  if (typeof value !== "function") {
    return undefined;
  }

  // SAFETY: This is a vendored structural contract shared by the supported AI
  // SDK majors; the public wrapper preserves the caller's installed SDK type.
  return value as AISDKWrapLanguageModel;
}

function toAISDKOperation(value: unknown): AISDKOperation {
  // SAFETY: The proxy only calls this after selecting known AI SDK operation
  // export names. The wrapper uses the narrow params fields it reads/replaces.
  return value as AISDKOperation;
}

function isModuleNamespace(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  if (value.constructor?.name === "Module") {
    return true;
  }

  try {
    const keys = Object.keys(value);
    const firstKey = keys[0];
    if (firstKey === undefined) {
      return false;
    }

    const descriptor = Object.getOwnPropertyDescriptor(value, firstKey);
    return descriptor
      ? !descriptor.configurable && !descriptor.writable
      : false;
  } catch {
    return false;
  }
}

function createOperationWrapper(
  operationName: AISDKOperationName,
  operation: AISDKOperation,
  wrapLanguageModel: AISDKWrapLanguageModel | undefined,
  instrumentation: AISDKWrapperInstrumentation,
  telemetry: AISDKTelemetry | undefined
): AISDKOperation {
  const tracing =
    instrumentation.tracing === undefined
      ? undefined
      : resolveTracing(instrumentation.tracing);
  const recording = resolveRecording(tracing, instrumentation.options ?? {});

  // Only the span NAME is computed before the sampling check (it is required
  // to open a span at all, and needs a single metadata property the SDK reads
  // anyway). The full attribute spec — metadata enumeration, request fields,
  // context allowlists — is computed lazily, after isTraced confirms someone
  // is listening, so untraced calls never touch caller getters beyond that.
  /**
   * The call as part of the operation span its host opened: no operation
   * span of its own.
   */
  const joined = (
    host: AISDKOperationTrace,
    params: AISDKCallParams,
    args: unknown[]
  ): unknown => {
    host.describe(params);
    const context = semanticContext(params, host.context);
    recordDeniedApprovalResponses(
      instrumentation.tracer,
      params.messages,
      context
    );
    const hasModelSpan = canWrapModel(wrapLanguageModel, params.model);
    const result = operation(
      operationParamsForCall(
        params,
        operationName,
        wrapLanguageModel,
        instrumentation.tracer,
        recording,
        context,
        isAISDKInvocationBounded(params)
      ),
      ...args
    );
    // The host's span is not this call's to end: what the call reports
    // is noted on it.
    // A call that fails or is stopped part-way still used what it
    // reported: that is written before `fail`, and noted too.
    const noting: AgentSpan & {
      writeAttributes(attributes: TraceAttributes): void;
    } = {
      isTraced: true,
      finish: (attributes) => host.note(attributes ?? {}),
      writeAttributes: (attributes) => host.note(attributes),
      fail() {}
    };
    if (isStreamOperation(operationName)) {
      return finishWhenStreamCompletes(result, noting, {
        includeResponse: !hasModelSpan
      });
    }
    return Promise.resolve(result).then((settled) => {
      host.note(
        finishAttributesFromResult(settled, { includeResponse: !hasModelSpan })
      );
      return settled;
    });
  };

  if (isStreamOperation(operationName)) {
    return (params, ...args) => {
      // v7 with OTLP tracing: `cloudflareTelemetry()` records the operation,
      // model and tool spans itself, so the wrapper leaves the model and tools
      // alone and only composes its integration into the call's telemetry.
      // Object operations stay on the wrapper: v7 runs their model call
      // outside `executeLanguageModelCall`, so the integration would write
      // no `chat` span for them.
      if (telemetry !== undefined && usesIntegration(operationName)) {
        // The SDK tees each projection for replay, so reader cancellation
        // need not reach the provider or trigger the SDK's onAbort callback.
        let callId: string | undefined;
        let cancelled = false;
        const cancel = () => {
          cancelled = true;
          if (callId) telemetry.onAbort?.({ callId });
        };
        const result = operation(
          integrationParams(params, {
            ...telemetry,
            onStart(event) {
              callId = event.callId;
              telemetry.onStart?.(event);
              if (cancelled) cancel();
            }
          }),
          ...args
        );
        if (!result || typeof result !== "object") return result;
        // Accessing a projection creates a reader, so only observe streams
        // the caller actually asks for. Do not touch the SDK's replay buffer.
        let readers = 0;
        return new Proxy(result, {
          get(target, key) {
            const value: unknown = Reflect.get(target, key);
            if (
              !(value instanceof ReadableStream) ||
              (key !== "stream" &&
                key !== "fullStream" &&
                key !== "textStream" &&
                key !== "elementStream" &&
                key !== "partialOutputStream" &&
                key !== "experimental_partialOutputStream")
            )
              return value;
            readers++;
            return observeStream(value, {
              cancel() {
                if (--readers === 0) cancel();
              }
            });
          }
        });
      }
      const host = hostOperation.getStore();
      if (host?.traced && operationName === "streamText") {
        return joined(host, params, args);
      }
      const boundToInvocation = isAISDKInvocationBounded(params);
      return instrumentation.tracer.openSpan(
        operationSpanName(agentNameForCall(params) ?? tracing?.agentName),
        {},
        (operationSpan) => {
          setErrorRecording(operationSpan, recording.errors);
          // Untraced invocations take the pristine path: original params, no
          // tool wrapping, no model middleware, no stream patching.
          if (!operationSpan.isTraced) {
            operationSpan.finish();
            return operation(params, ...args);
          }

          const context = semanticContext(params, tracing);
          const span = operationSpanForCall(
            operationName,
            extractModelInfo(params.model),
            params,
            instrumentation.options,
            context
          );
          writeSpanAttributes(operationSpan, span.attributes);
          recordDeniedApprovalResponses(
            instrumentation.tracer,
            params.messages,
            context
          );

          const startedAtMs = Date.now();
          const result = operation(
            operationParamsForCall(
              params,
              operationName,
              wrapLanguageModel,
              instrumentation.tracer,
              recording,
              context,
              boundToInvocation
            ),
            ...args
          );
          const hasModelSpan = canWrapModel(wrapLanguageModel, params.model);

          return finishWhenStreamCompletes(result, operationSpan, {
            includeResponse: !hasModelSpan,
            startedAtMs: hasModelSpan ? undefined : startedAtMs
          });
        },
        boundToInvocation ? { boundToInvocation: true } : undefined
      );
    };
  }

  return async (params, ...args) => {
    if (telemetry !== undefined && usesIntegration(operationName)) {
      return operation(integrationParams(params, telemetry), ...args);
    }
    const host = hostOperation.getStore();
    if (host?.traced && operationName === "generateText") {
      return joined(host, params, args);
    }
    const boundToInvocation = isAISDKInvocationBounded(params);
    return instrumentation.tracer.withSpan(
      operationSpanName(agentNameForCall(params) ?? tracing?.agentName),
      {},
      async (operationSpan) => {
        setErrorRecording(operationSpan, recording.errors);
        if (!operationSpan.isTraced) {
          return operation(params, ...args);
        }

        const context = semanticContext(params, tracing);
        const span = operationSpanForCall(
          operationName,
          extractModelInfo(params.model),
          params,
          instrumentation.options,
          context
        );
        writeSpanAttributes(operationSpan, span.attributes);
        recordDeniedApprovalResponses(
          instrumentation.tracer,
          params.messages,
          context
        );

        const result = await operation(
          operationParamsForCall(
            params,
            operationName,
            wrapLanguageModel,
            instrumentation.tracer,
            recording,
            context,
            boundToInvocation
          ),
          ...args
        );

        operationSpan.finish(
          finishAttributesFromResult(result, {
            includeResponse: !canWrapModel(wrapLanguageModel, params.model)
          })
        );
        return result;
      },
      boundToInvocation ? { boundToInvocation: true } : undefined
    );
  };
}

function isAISDKV7(ai: Record<string, unknown>): boolean {
  return typeof ai.registerTelemetry === "function";
}

/**
 * The call's params with `cloudflareTelemetry()` added to the effective
 * integration list, without mutating the caller's params or telemetry object.
 */
function integrationParams(
  params: AISDKCallParams,
  integration: AISDKTelemetry
): AISDKCallParams {
  const existing = telemetryOptions(params);
  // v7 replaces the global list with the per-call list, so the effective
  // existing list has to be spelled out for the SDK.
  const local =
    existing?.integrations != null
      ? asArray(existing.integrations)
      : globalTelemetryIntegrations();
  // `wrapAISDK` is itself the opt-in to Cloudflare tracing: a call that
  // turned telemetry off still gets our integration, and none of the
  // caller's other integrations run.
  const nextTelemetry =
    existing?.isEnabled === false
      ? { ...existing, isEnabled: true, integrations: [integration] }
      : { ...existing, integrations: [...local, integration] };
  return { ...params, telemetry: nextTelemetry };
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [value];
}

function globalTelemetryIntegrations(): readonly unknown[] {
  const global = (
    globalThis as typeof globalThis & {
      AI_SDK_TELEMETRY_INTEGRATIONS?: unknown;
    }
  ).AI_SDK_TELEMETRY_INTEGRATIONS;
  if (global == null) return [];
  return Array.isArray(global) ? global : [global];
}

/**
 * Reads only the agent name for the span name, from the same sources and in
 * the same order as {@link semanticContext}, so the span name and
 * `gen_ai.agent.name` never disagree. `functionId` is the AI SDK's canonical
 * projection; an explicit name from v6 metadata or v7 runtime context wins.
 */
function agentNameForCall(params: AISDKCallParams): string | undefined {
  const telemetry = telemetryOptions(params);
  const metadata = telemetryMetadata(params);
  const runtimeContext = runtimeContextRecord(params);

  return (
    metadataValue(metadata, "agentName", "gen_ai.agent.name") ??
    metadataValue(runtimeContext, "agentName", "gen_ai.agent.name") ??
    readString(telemetry?.functionId)
  );
}

function operationParamsForCall(
  params: AISDKCallParams,
  operationName: AISDKOperationName,
  wrapLanguageModel: AISDKWrapLanguageModel | undefined,
  tracer: AgentTracer,
  recording: AISDKRecording,
  context: SemanticContext,
  boundToInvocation = false
): AISDKCallParams {
  const approvedToolCalls = new Map<string, string>();
  return {
    ...params,
    ...(shouldWrapTools(operationName) && params.tools !== undefined
      ? {
          tools: wrapTools(
            tracer,
            params.tools,
            recording.toolCalls,
            context,
            boundToInvocation,
            approvedToolCalls,
            recording.errors
          )
        }
      : {}),
    ...(params.toolApproval !== undefined
      ? {
          toolApproval: wrapToolApprovalPolicy(
            tracer,
            params.toolApproval,
            approvedToolCalls,
            context,
            boundToInvocation
          )
        }
      : {}),
    ...(params.model !== undefined
      ? {
          model: wrapModel(
            tracer,
            wrapLanguageModel,
            params.model,
            operationName,
            recording,
            context,
            boundToInvocation
          )
        }
      : {})
  };
}

function canWrapModel(
  wrapLanguageModel: AISDKWrapLanguageModel | undefined,
  model: unknown
): boolean {
  return (
    wrapLanguageModel !== undefined &&
    typeof model === "object" &&
    model !== null
  );
}

/** The operations v7's integration traces fully: model calls and tools. */
function usesIntegration(operationName: AISDKOperationName): boolean {
  return operationName === "generateText" || operationName === "streamText";
}

function isStreamOperation(operationName: AISDKOperationName): boolean {
  return operationName === "streamObject" || operationName === "streamText";
}

function shouldWrapTools(operationName: AISDKOperationName): boolean {
  return operationName === "generateText" || operationName === "streamText";
}

function isWrappedOperationName(
  value: PropertyKey
): value is AISDKOperationName {
  return (
    value === "generateObject" ||
    value === "generateText" ||
    value === "streamObject" ||
    value === "streamText"
  );
}

function operationSpanForCall(
  operation: string,
  model: ModelInfo | undefined,
  params: AISDKCallParams,
  options: AISDKInstrumentationOptions | undefined,
  context: SemanticContext
): ReturnType<typeof operationSpan> {
  return operationSpan({
    attributes: {
      ...metadataAttributes(
        includedRuntimeContext(params),
        TraceAttribute.Cloudflare.RuntimeContextPrefix
      ),
      ...metadataAttributes(telemetryMetadata(params)),
      ...contextAttributes(params, options)
    },
    context,
    model: model?.modelId,
    operation,
    provider: model?.provider,
    request: extractRequestSummary(params, operation)
  });
}

/** Reads the per-call `experimental_telemetry.metadata` record, if present. */
function telemetryMetadata(
  params: AISDKCallParams
): Record<string, unknown> | undefined {
  const telemetry = telemetryOptions(params);

  return typeof telemetry?.metadata === "object" && telemetry.metadata !== null
    ? (telemetry.metadata as Record<string, unknown>)
    : undefined;
}

/**
 * The caller's application-data channel: `runtimeContext` on v7, the
 * `experimental_context` it replaced on v6. Read through one accessor so the
 * two majors cannot drift on which one identity and metadata come from.
 */
function runtimeContextRecord(
  params: AISDKCallParams
): Record<string, unknown> | undefined {
  const value = params.runtimeContext ?? params.experimental_context;

  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function telemetryOptions(
  params: AISDKCallParams
): Record<string, unknown> | undefined {
  const telemetryValue = params.telemetry ?? params.experimental_telemetry;

  return typeof telemetryValue === "object" && telemetryValue !== null
    ? (telemetryValue as Record<string, unknown>)
    : undefined;
}

/**
 * The v7 stand-in for `experimental_telemetry.metadata`.
 *
 * v7 dropped `metadata` from its telemetry options; callers put the same
 * values in `runtimeContext` and mark the telemetry-visible ones through the
 * SDK's own `telemetry.includeRuntimeContext`. Running the included subset
 * through {@link metadataAttributes} is what keeps reserved keys — Think's
 * `cloudflare.agents.turn.*` above all — on the attribute names v6 emits, so
 * a query written against v6 traces still matches v7 ones. Everything else
 * passes through as documented, under `cloudflare.agents.runtime_context.*`.
 *
 * Runtime context the caller did not mark as included stays off the span as a
 * passthrough attribute: on v7 this is a general application-data channel, not
 * a telemetry bag. Identity (`agentId`, `agentName`, `agentVersion`,
 * `conversationId`) is separate — {@link semanticContext} reads it regardless,
 * because it names the operation rather than describing it, and v7 left
 * callers nowhere else to put it.
 */
function includedRuntimeContext(
  params: AISDKCallParams
): Record<string, unknown> | undefined {
  const runtimeContext = runtimeContextRecord(params);
  if (runtimeContext === undefined) {
    return undefined;
  }

  const included = includedContextKeys(telemetryOptions(params));
  if (included === undefined) {
    return undefined;
  }

  const projected: Record<string, unknown> = {};
  for (const key of included) {
    if (Object.hasOwn(runtimeContext, key)) {
      projected[key] = runtimeContext[key];
    }
  }

  return projected;
}

/**
 * The keys a caller marked as telemetry-visible.
 *
 * The SDK's own shape is `{ [key]: boolean }`, included only when explicitly
 * true; a plain array of key names is accepted too, since that is the shape of
 * the wrapper's option of the same name and silently ignoring it would be
 * worse than honouring it. There is deliberately no "include everything"
 * shorthand — runtime context routinely carries credentials and user data that
 * no one asked to put on a span.
 */
function includedContextKeys(
  telemetry: Record<string, unknown> | undefined
): string[] | undefined {
  const included = telemetry?.includeRuntimeContext;
  if (Array.isArray(included)) {
    return included.filter((key): key is string => typeof key === "string");
  }
  if (typeof included !== "object" || included === null) {
    return undefined;
  }

  return Object.entries(included as Record<string, unknown>)
    .filter(([, enabled]) => enabled === true)
    .map(([key]) => key);
}

/**
 * Whether the caller explicitly opted a key OUT. Identity is read from runtime
 * context without an opt-in — on v7 there is nowhere else to put it, and
 * requiring one would silently cost every caller `gen_ai.agent.id` — but an
 * explicit `false` is a stated intention and is honoured.
 */
function isExcludedFromContext(params: AISDKCallParams, key: string): boolean {
  const included = telemetryOptions(params)?.includeRuntimeContext;

  return (
    typeof included === "object" &&
    included !== null &&
    !Array.isArray(included) &&
    (included as Record<string, unknown>)[key] === false
  );
}

/**
 * Reads agent/conversation semantic context from the AI SDK's own telemetry
 * fields. The AI SDK maps `functionId` to `gen_ai.agent.name`; an explicit
 * name takes priority. Each field comes from v6 `telemetry.metadata` or, on
 * v7 where that option no longer exists, from `runtimeContext`.
 */
function semanticContext(
  params: AISDKCallParams,
  host?: SemanticContext
): SemanticContext {
  const telemetry = telemetryOptions(params);
  const metadata = telemetryMetadata(params);
  const runtimeContext = runtimeContextRecord(params);

  const fromContext = (key: string, semanticKey: string) =>
    isExcludedFromContext(params, key)
      ? undefined
      : metadataValue(runtimeContext, key, semanticKey);

  return {
    agentId:
      metadataValue(metadata, "agentId", "gen_ai.agent.id") ??
      fromContext("agentId", "gen_ai.agent.id") ??
      host?.agentId,
    agentName:
      metadataValue(metadata, "agentName", "gen_ai.agent.name") ??
      fromContext("agentName", "gen_ai.agent.name") ??
      readString(telemetry?.functionId) ??
      host?.agentName,
    agentVersion:
      metadataValue(metadata, "agentVersion", "gen_ai.agent.version") ??
      fromContext("agentVersion", "gen_ai.agent.version") ??
      host?.agentVersion,
    conversationId:
      metadataValue(metadata, "conversationId", "gen_ai.conversation.id") ??
      fromContext("conversationId", "gen_ai.conversation.id") ??
      host?.conversationId
  };
}

function metadataValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
  semanticKey: string
): string | undefined {
  return readString(metadata?.[key] ?? metadata?.[semanticKey]);
}

/**
 * The wrapper-level allowlist, set once for the instrumentation rather than
 * per call. It selects from the same context and lands on the same attributes
 * as the SDK's per-call allowlist: selecting a key through both must produce
 * one attribute, not a canonical one and a `runtime_context.*` near-duplicate.
 */
function contextAttributes(
  params: AISDKCallParams,
  options: AISDKInstrumentationOptions | undefined
): TraceAttributes | undefined {
  const included = options?.includeRuntimeContext;
  if (included === undefined || included.length === 0) {
    return undefined;
  }

  const runtimeContext = runtimeContextRecord(params);
  if (runtimeContext === undefined) {
    return undefined;
  }

  const projected: Record<string, unknown> = {};
  for (const key of included) {
    if (Object.hasOwn(runtimeContext, key)) {
      projected[key] = runtimeContext[key];
    }
  }

  return metadataAttributes(
    projected,
    TraceAttribute.Cloudflare.RuntimeContextPrefix
  );
}

const invocationBounded = Symbol.for(
  "cloudflare.agents.ai-sdk.invocation-bounded"
);

function isAISDKInvocationBounded(params: AISDKCallParams): boolean {
  return (
    (params as Record<PropertyKey, unknown>)[invocationBounded] === true ||
    agentContext.getStore()?.connection !== undefined
  );
}
