import {
  aiGatewayLogAttributes,
  finishAttributes
} from "../../genai/telemetry";
import type { ResponseSummary, TokenUsageSummary } from "../../genai/telemetry";
import { currentTracerLimits, writeSpanAttributes } from "../../tracing/tracer";
import type {
  TraceAttributes,
  AgentSpan,
  TracerLimits
} from "../../tracing/tracer";
import { extractAIGatewayLogId } from "../ai-gateway";
import { createStreamMessages, outputMessageAttributesFrom } from "../content";
import type { MessageContentOptions } from "../recording";
import {
  extractAISDKTokenUsage,
  extractFinishReason,
  extractResponseInfo
} from "./extract";

type StreamSummary = {
  readonly aiGatewayLogId?: string;
  readonly finishReason?: string;
  readonly outputMessages?: unknown[];
  readonly response?: ResponseSummary;
  readonly toolCallCount?: number;
  readonly timeToFirstChunkSeconds?: number;
  readonly usage?: TokenUsageSummary;
};

export function finishWhenStreamCompletes(
  result: unknown,
  span: AgentSpan,
  options: {
    readonly aiGatewayLogId?: string;
    readonly includeAIGatewayLog?: boolean;
    readonly includeResponse?: boolean;
    readonly limits?: TracerLimits;
    readonly storeMessages?: boolean | (() => boolean);
    readonly messageOptions?: () => MessageContentOptions;
    readonly startedAtMs?: number;
  } = {}
): unknown {
  const limits = options.limits ?? currentTracerLimits();
  const storeMessages = options.storeMessages;
  const recordsMessages = () =>
    typeof storeMessages === "function"
      ? storeMessages() === true
      : storeMessages === true;
  return patchStreamFields(
    result,
    {
      onComplete: (summary) => {
        span.finish(
          finishAttributesFromStreamSummary(
            summary,
            options.includeResponse === true,
            options.includeAIGatewayLog === true,
            options.aiGatewayLogId,
            recordsMessages(),
            limits
          )
        );
      },
      onError: (cause, observedAIGatewayLogId, observed) => {
        if (options.includeAIGatewayLog) {
          writeSpanAttributes(
            span,
            aiGatewayLogAttributes(
              observedAIGatewayLogId ??
                extractAIGatewayLogId(cause) ??
                options.aiGatewayLogId
            )
          );
        }
        // A turn that fails or is cancelled part-way still spent the tokens it
        // already reported. `fail` records only the classification, so write
        // what the stream did tell us first — otherwise the turn reads as
        // having used nothing at all.
        if (observed !== undefined) {
          writeSpanAttributes(
            span,
            finishAttributesFromStreamSummary(
              observed,
              options.includeResponse === true,
              options.includeAIGatewayLog === true,
              options.aiGatewayLogId,
              recordsMessages(),
              limits
            )
          );
        }
        span.fail(cause);
      }
    },
    options.startedAtMs,
    options.includeAIGatewayLog ? options.aiGatewayLogId : undefined,
    storeMessages ?? false,
    options.messageOptions
  );
}

function finishAttributesFromStreamSummary(
  summary: StreamSummary | undefined,
  includeResponse: boolean,
  includeAIGatewayLog: boolean,
  initialAIGatewayLogId: string | undefined,
  storeMessages: boolean,
  limits: TracerLimits | undefined
): TraceAttributes {
  return {
    ...finishAttributes({
      aiGatewayLogId: includeAIGatewayLog
        ? (summary?.aiGatewayLogId ?? initialAIGatewayLogId)
        : undefined,
      finishReason: summary?.finishReason,
      response: includeResponse ? summary?.response : undefined,
      timeToFirstChunkSeconds: summary?.timeToFirstChunkSeconds,
      toolCallCount: summary?.toolCallCount,
      usage: summary?.usage
    }),
    ...outputMessageAttributesFrom(
      storeMessages ? summary?.outputMessages : undefined,
      limits
    )
  };
}

function patchStreamFields(
  result: unknown,
  hooks: {
    readonly onComplete: (summary: StreamSummary | undefined) => void;
    readonly onError: (
      cause: unknown,
      aiGatewayLogId: string | undefined,
      observed?: StreamSummary
    ) => void;
  },
  startedAtMs: number | undefined,
  aiGatewayLogId: string | undefined,
  storeMessages: boolean | (() => boolean),
  messageOptions?: () => MessageContentOptions
): unknown {
  if (typeof result !== "object" || result === null) {
    hooks.onComplete(undefined);
    return result;
  }

  // SAFETY: AI SDK stream results are records with stream fields.
  const record = result as Record<string, unknown>;

  let patchedAny = false;
  let closed = false;

  const completeOnce = (summary: StreamSummary | undefined) => {
    if (closed) {
      return;
    }
    closed = true;
    hooks.onComplete(summary);
  };

  const errorOnce = (
    cause: unknown,
    observedAIGatewayLogId: string | undefined,
    observed?: StreamSummary
  ) => {
    if (closed) {
      return;
    }
    closed = true;
    hooks.onError(cause, observedAIGatewayLogId, observed);
  };

  // Instrumentation must fail open: if the SDK's private stream fields change
  // shape or refuse patching, close the span and return the result untouched
  // rather than breaking an otherwise valid call.
  try {
    if (isReadableStream(record.baseStream)) {
      Object.defineProperty(record, "baseStream", {
        configurable: true,
        enumerable: true,
        value: wrapReadableStream(
          record.baseStream,
          {
            onComplete: completeOnce,
            onError: errorOnce
          },
          startedAtMs,
          aiGatewayLogId,
          storeMessages,
          messageOptions
        ),
        writable: true
      });
      return result;
    }

    const streamField = findStreamField(record, [
      "partialObjectStream",
      "textStream",
      "fullStream",
      "stream"
    ]);

    if (streamField) {
      Object.defineProperty(record, streamField.field, {
        configurable: true,
        enumerable: true,
        value:
          streamField.kind === "readable"
            ? wrapReadableStream(
                streamField.stream,
                {
                  onComplete: completeOnce,
                  onError: errorOnce
                },
                startedAtMs,
                aiGatewayLogId,
                storeMessages,
                messageOptions
              )
            : wrapAsyncIterable(
                streamField.stream,
                {
                  onComplete: completeOnce,
                  onError: errorOnce
                },
                startedAtMs,
                aiGatewayLogId,
                storeMessages,
                messageOptions
              ),
        writable: true
      });
      patchedAny = true;
    }
  } catch {
    patchedAny = false;
  }

  if (!patchedAny) {
    hooks.onComplete(undefined);
    return result;
  }

  return result;
}

function findStreamField(
  result: Record<string, unknown>,
  candidateFields: readonly string[]
):
  | {
      readonly field: string;
      readonly kind: "asyncIterable";
      readonly stream: AsyncIterable<unknown>;
    }
  | {
      readonly field: string;
      readonly kind: "readable";
      readonly stream: ReadableStream<unknown>;
    }
  | undefined {
  for (const field of candidateFields) {
    try {
      const stream = result[field];
      if (isReadableStream(stream)) {
        return { field, kind: "readable", stream };
      }
      if (isAsyncIterable(stream)) {
        return { field, kind: "asyncIterable", stream };
      }
    } catch {
      // Ignore getter failures.
    }
  }

  return undefined;
}

function wrapReadableStream(
  stream: ReadableStream<unknown>,
  hooks: {
    readonly onComplete: (summary: StreamSummary | undefined) => void;
    readonly onError: (
      cause: unknown,
      aiGatewayLogId: string | undefined,
      observed?: StreamSummary
    ) => void;
  },
  startedAtMs: number | undefined,
  aiGatewayLogId: string | undefined,
  storeMessages: boolean | (() => boolean),
  messageOptions?: () => MessageContentOptions
): ReadableStream<unknown> {
  const state = createStreamState(
    hooks,
    startedAtMs,
    aiGatewayLogId,
    storeMessages,
    messageOptions
  );

  return observeStream(stream, state, 1);
}

/** v7 only observes the chunks the SDK or consumer actually requests. */
export function observeStream(
  stream: ReadableStream<unknown>,
  observer: Partial<ReturnType<typeof createStreamState>>,
  highWaterMark = 0
): ReadableStream<unknown> {
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let cancelled = false;
  return new ReadableStream<unknown>(
    {
      async pull(controller) {
        reader ??= stream.getReader();
        try {
          const result = await reader.read();
          if (cancelled) return;
          if (result.done) {
            observer.complete?.();
            controller.close();
            releaseReader();
            return;
          }
          try {
            observer.observeChunk?.(result.value);
          } catch {
            // Unreadable metadata must not interrupt the consumer.
          }
          controller.enqueue(result.value);
        } catch (cause: unknown) {
          if (!cancelled) {
            observer.fail?.(cause);
            controller.error(cause);
          }
          releaseReader();
        }
      },
      async cancel(reason) {
        cancelled = true;
        observer.cancel?.();
        try {
          await (reader ? reader.cancel(reason) : stream.cancel(reason));
        } finally {
          releaseReader();
        }
      }
    },
    { highWaterMark }
  );

  function releaseReader(): void {
    if (!reader) {
      return;
    }

    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release failures after stream errors or cancellation.
    } finally {
      reader = undefined;
    }
  }
}

function wrapAsyncIterable(
  stream: AsyncIterable<unknown>,
  hooks: {
    readonly onComplete: (summary: StreamSummary | undefined) => void;
    readonly onError: (
      cause: unknown,
      aiGatewayLogId: string | undefined,
      observed?: StreamSummary
    ) => void;
  },
  startedAtMs: number | undefined,
  aiGatewayLogId: string | undefined,
  storeMessages: boolean | (() => boolean),
  messageOptions?: () => MessageContentOptions
): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      const state = createStreamState(
        hooks,
        startedAtMs,
        aiGatewayLogId,
        storeMessages,
        messageOptions
      );
      try {
        for await (const chunk of stream) {
          state.observeChunk(chunk);
          yield chunk;
        }

        state.complete();
      } catch (cause: unknown) {
        state.fail(cause);
        throw cause;
      } finally {
        state.cancel();
      }
    }
  };
}

function createStreamState(
  hooks: {
    readonly onComplete: (summary: StreamSummary | undefined) => void;
    readonly onError: (
      cause: unknown,
      aiGatewayLogId: string | undefined,
      observed?: StreamSummary
    ) => void;
  },
  startedAtMs: number | undefined,
  initialAIGatewayLogId: string | undefined,
  storeMessages: boolean | (() => boolean),
  messageOptions?: () => MessageContentOptions
): {
  cancel(): void;
  complete(): void;
  fail(cause: unknown): void;
  observeChunk(chunk: unknown): void;
} {
  const observeMessages =
    typeof storeMessages === "function" || storeMessages === true;
  const recordsMessages = () =>
    typeof storeMessages === "function"
      ? storeMessages() === true
      : storeMessages === true;
  let closed = false;
  let aiGatewayLogId = initialAIGatewayLogId;
  let finishReason: string | undefined;
  let toolCallCount = 0;
  let usage: TokenUsageSummary | undefined;
  let response: ResponseSummary | undefined;
  let observedError: { readonly cause: unknown } | undefined;
  let observedAbort = false;
  let firstChunkAtMs: number | undefined;
  const output = createStreamMessages();

  /** What the stream reported before it stopped, complete or not. */
  const observedSummary = (): StreamSummary =>
    streamSummaryFromParts({
      aiGatewayLogId,
      finishReason,
      outputMessages: recordsMessages()
        ? output.messages(finishReason, messageOptions?.())
        : undefined,
      response,
      timeToFirstChunkSeconds:
        firstChunkAtMs === undefined || startedAtMs === undefined
          ? undefined
          : (firstChunkAtMs - startedAtMs) / 1000,
      toolCallCount,
      usage
    });

  const settleObserved = (): boolean => {
    if (observedError) {
      hooks.onError(observedError.cause, aiGatewayLogId, observedSummary());
      return true;
    }

    if (observedAbort) {
      // AI SDK v6 signals aborts as an in-band `{ type: "abort" }` chunk and
      // completes the stream normally — it never rejects with an AbortError.
      // Surface a structurally AbortError-shaped cause so the tracer
      // classifies the span as canceled instead of a false success.
      hooks.onError({ name: "AbortError" }, aiGatewayLogId, observedSummary());
      return true;
    }

    return false;
  };

  return {
    cancel() {
      if (closed) {
        return;
      }

      closed = true;
      if (settleObserved()) {
        return;
      }

      hooks.onComplete(undefined);
    },
    complete() {
      if (closed) {
        return;
      }

      closed = true;
      if (settleObserved()) {
        return;
      }

      hooks.onComplete(
        streamSummaryFromParts({
          aiGatewayLogId,
          finishReason,
          outputMessages: recordsMessages()
            ? output.messages(finishReason, messageOptions?.())
            : undefined,
          response,
          timeToFirstChunkSeconds:
            firstChunkAtMs === undefined || startedAtMs === undefined
              ? undefined
              : (firstChunkAtMs - startedAtMs) / 1000,
          toolCallCount,
          usage
        })
      );
    },
    fail(cause) {
      if (closed) {
        return;
      }

      closed = true;
      hooks.onError(cause, aiGatewayLogId);
    },
    observeChunk(rawChunk) {
      firstChunkAtMs ??= Date.now();
      const chunk = unwrapChunkEnvelope(rawChunk);
      aiGatewayLogId = extractAIGatewayLogId(chunk) ?? aiGatewayLogId;
      if (observeMessages) output.observe(chunk);
      // AI SDK v6 signals mid-stream provider failures as an in-band
      // `{ type: "error" }` chunk rather than rejecting the stream, so the
      // stream still reaches normal completion afterward. Record it here and
      // fail the span on completion instead of treating it as a success.
      if (isErrorChunk(chunk)) {
        observedError = { cause: chunk.error };
      }
      if (isAbortChunk(chunk)) {
        observedAbort = true;
      }
      if (isToolCallChunk(chunk)) {
        toolCallCount += 1;
      }
      finishReason = extractFinishReason(chunk) ?? finishReason;
      usage = extractAISDKTokenUsage(chunk) ?? usage;
      response = extractResponseInfo(chunk) ?? response;
    }
  };
}

/**
 * The streamText result's private `baseStream` carries `{ part, partialOutput }`
 * envelopes rather than bare stream parts; `fullStream` and provider-level
 * streams carry bare parts. Unwrap the envelope when present so chunk
 * inspection sees the actual part in both cases.
 */
function unwrapChunkEnvelope(chunk: unknown): unknown {
  if (typeof chunk !== "object" || chunk === null) {
    return chunk;
  }

  const part = (chunk as Record<string, unknown>).part;
  return typeof part === "object" &&
    part !== null &&
    "type" in (part as Record<string, unknown>)
    ? part
    : chunk;
}

function isErrorChunk(chunk: unknown): chunk is { readonly error: unknown } {
  return (
    typeof chunk === "object" &&
    chunk !== null &&
    (chunk as Record<string, unknown>).type === "error"
  );
}

function isAbortChunk(chunk: unknown): boolean {
  return (
    typeof chunk === "object" &&
    chunk !== null &&
    (chunk as Record<string, unknown>).type === "abort"
  );
}

function streamSummaryFromParts(input: {
  readonly aiGatewayLogId: string | undefined;
  readonly finishReason: string | undefined;
  readonly outputMessages: unknown[] | undefined;
  readonly response: ResponseSummary | undefined;
  readonly timeToFirstChunkSeconds: number | undefined;
  readonly toolCallCount: number;
  readonly usage: TokenUsageSummary | undefined;
}): StreamSummary {
  return {
    ...(input.aiGatewayLogId !== undefined
      ? { aiGatewayLogId: input.aiGatewayLogId }
      : {}),
    ...(input.finishReason !== undefined
      ? { finishReason: input.finishReason }
      : {}),
    ...(input.outputMessages !== undefined
      ? { outputMessages: input.outputMessages }
      : {}),
    ...(input.response ? { response: input.response } : {}),
    ...(input.timeToFirstChunkSeconds !== undefined
      ? { timeToFirstChunkSeconds: input.timeToFirstChunkSeconds }
      : {}),
    ...(input.toolCallCount > 0 ? { toolCallCount: input.toolCallCount } : {}),
    ...(input.usage ? { usage: input.usage } : {})
  };
}

function isReadableStream(value: unknown): value is ReadableStream<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "pipeThrough" in value &&
    typeof value.pipeThrough === "function" &&
    "getReader" in value &&
    typeof value.getReader === "function"
  );
}

function isToolCallChunk(chunk: unknown): boolean {
  return (
    typeof chunk === "object" &&
    chunk !== null &&
    (chunk as Record<string, unknown>).type === "tool-call"
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === "function"
  );
}
