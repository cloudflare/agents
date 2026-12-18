/**
 * Google Generate Content wire: pi-ai's own Google implementation, over AI
 * Gateway — `/run` for a `google/<id>` catalog model, the provider-native
 * `google-ai-studio` path for any other Google model object.
 *
 * Everything about the wire — request shaping, thinking config, tool calls,
 * stream parsing, thought-signature replay — is pi-ai's, on its own Google
 * GenAI SDK client. The `fetch` given to that client sends the SDK's request
 * through the gateway instead of to Google. That is what keeps Gemini 3 and
 * later working across tool calls: they refuse a request whose function calls
 * come back without the thought signature they were sent with, and Google's
 * own format carries it on the `functionCall` part. pi-ai's chat completions
 * implementation drops the field Google's OpenAI-compatible format carries it
 * in (`extra_content.google.thought_signature`).
 *
 * The SDK always asks for a stream. The provider-native path answers with
 * Google's own server-sent events, and so does `/run` through the binding,
 * whose input asks for a stream. The REST API's `/ai/run` doesn't stream: it
 * answers with one whole response in its envelope, which is handed to the SDK
 * as a stream of one event.
 *
 * The model object is never rewritten, so a later turn replaying a thought
 * signature is recognised as the same model's.
 */

import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream
} from "@earendil-works/pi-ai";
import type { GoogleCompat } from "@earendil-works/pi-ai";
import type { GoogleOptions } from "@earendil-works/pi-ai/api/google-generative-ai";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { CloudflareAIError } from "../../core/errors";
import {
  errorFromResponse,
  unwrapEnvelope,
  type Transport
} from "../../core/transport";
import { wireModelId } from "../catalog";
import { failStream } from "../errors";
import type { WireRequest } from "../settings";
import {
  attachCorrelation,
  catalogIdOf,
  correlationDetails,
  googleVendorHeaders,
  ignoredWorkersAIKnobs,
  recordWarnings,
  responseInfo,
  sendGateway,
  startMessage,
  withIdleDeadline
} from "./shared";

/** The key pi-ai's SDK client is built with. The gateway holds the real one. */
const GATEWAY_HELD_KEY = "held-by-ai-gateway";

/**
 * The Generate Content fields a catalog Gemini model takes on `/run`. The
 * SDK's body has only these today; a field it adds later is left out rather
 * than risked against the catalog's input schema. The provider-native path
 * gets the SDK's body as it is.
 */
const RUN_INPUT_FIELDS = [
  "contents",
  "systemInstruction",
  "generationConfig",
  "safetySettings",
  "tools",
  "toolConfig"
] as const;

/**
 * The `/run` input for the SDK's request body. `/run` streams only when the
 * input asks for it (`stream: true`, which the gateway takes off before it
 * calls Google), so a transport that can stream asks. The catalog documents
 * Gemini's thinking levels in lowercase (`thinkingLevel: "xhigh"`), as
 * Google's own REST examples do, where the SDK sends the enum's names
 * (`XHIGH`); the level is sent the way the catalog spells it.
 */
function runInput(
  sent: Record<string, unknown>,
  stream: boolean
): Record<string, unknown> {
  const input: Record<string, unknown> = stream ? { stream: true } : {};
  for (const name of RUN_INPUT_FIELDS) {
    if (sent[name] !== undefined) input[name] = sent[name];
  }
  const config = input.generationConfig as
    | { thinkingConfig?: { thinkingLevel?: unknown } }
    | undefined;
  const level = config?.thinkingConfig?.thinkingLevel;
  if (typeof level === "string" && config?.thinkingConfig !== undefined) {
    input.generationConfig = {
      ...config,
      thinkingConfig: {
        ...config.thinkingConfig,
        thinkingLevel: level.toLowerCase()
      }
    };
  }
  return input;
}

/**
 * The request body without a zero thinking budget for a model that cannot
 * turn thinking off. pi-ai asks every Gemini 2.5 model with no reasoning level
 * for `thinkingBudget: 0`, and Gemini 2.5 Pro refuses it: its smallest budget
 * is 128. Without the budget the model thinks as much as it decides to.
 * pi-ai's own budget table tells 2.5 Pro apart by its id the same way.
 */
function withoutRefusedThinkingOff(
  model: Parameters<typeof wireModelId>[0],
  sent: Record<string, unknown>
): Record<string, unknown> {
  if (!wireModelId(model).includes("2.5-pro")) return sent;
  const config = sent.generationConfig as
    | { thinkingConfig?: { thinkingBudget?: unknown } }
    | undefined;
  if (config?.thinkingConfig?.thinkingBudget !== 0) return sent;
  const { thinkingBudget: _off, ...thinkingConfig } = config.thinkingConfig;
  const { thinkingConfig: _config, ...generationConfig } = config;
  return {
    ...sent,
    generationConfig:
      Object.keys(thinkingConfig).length === 0
        ? generationConfig
        : { ...generationConfig, thinkingConfig }
  };
}

/**
 * The thought signature Google documents for a function call that has no
 * real one: it skips the check for that call.
 */
const PLACEHOLDER_SIGNATURE = "skip_thought_signature_validator";

/**
 * A Gemini model's major version, read from its id as pi-ai's own
 * `getGeminiMajorVersion()` in `google-shared` reads it (not exported):
 * unanchored, because some ids carry a prefix. Only for a model without
 * pi-ai's Gemini flags (see {@link checksThoughtSignatures}).
 */
function geminiMajorVersion(id: string): number | undefined {
  const match = /gemini(?:-live)?-(\d+)/.exec(id.toLowerCase());
  return match?.[1] === undefined ? undefined : Number.parseInt(match[1], 10);
}

/**
 * Google's rolling aliases, which carry no version in their id. They have
 * pointed at Gemini 3 models since January 2026
 * (https://ai.google.dev/gemini-api/docs/changelog#01-21-2026), and pi-ai's
 * registry gives them Gemini 3's thinking levels.
 */
const GEMINI_3_ALIAS = /gemini-(?:pro|flash|flash-lite)-latest$/;

/**
 * Whether a Gemini model checks thought signatures: Gemini 3 and later.
 *
 * pi-ai's catalog sets `compat.requiresToolCallId` on every Google model,
 * true exactly for Gemini 3 and later, from models.dev's thinking levels as
 * well as the id. That catches ids without a version, such as `gemini-helium`
 * and `gemini-robotics-er-2-preview`, which the id alone misses. A model
 * without the flag (one built by hand) falls back to its id, as pi-ai's own
 * Google implementation does. The flag is also true for `claude-*` and
 * `gpt-oss-*` on Google's APIs, which check no signatures, so only Gemini ids
 * read it.
 */
function checksThoughtSignatures(
  model: Parameters<typeof wireModelId>[0]
): boolean {
  const id = wireModelId(model).toLowerCase();
  if (!id.includes("gemini")) return false;
  const flag = (model.compat as GoogleCompat | undefined)?.requiresToolCallId;
  if (flag !== undefined) return flag;
  return (geminiMajorVersion(id) ?? 0) >= 3 || GEMINI_3_ALIAS.test(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The request body with Google's placeholder thought signature on each step
 * whose function calls have none, for Gemini 3 and later.
 *
 * Gemini 3 and later refuse, with a 400, a request whose current turn has a
 * step whose first `functionCall` part has no `thoughtSignature`. pi-ai keeps
 * a signature only for the model that made it, so a turn that called tools on
 * another model (a fallback chain's next leg, or another Gemini) and then
 * continues on Gemini sends calls with none. Google's documented answer for
 * history from another model is a placeholder signature
 * (https://ai.google.dev/gemini-api/docs/thought-signatures?generate-content=true,
 * FAQ). It goes on the first call of a step only, the shape Gemini's own
 * answers have with parallel calls, and a step with any signature already is
 * Gemini's own and left as it is. pi-ai stopped sending the placeholder after
 * Vertex AI refused one on a later parallel call
 * (https://github.com/earendil-works/pi/issues/4032), and this wire only
 * sends the Gemini API's format, so it is added here rather than in pi-ai.
 */
function withPlaceholderSignatures(
  model: Parameters<typeof wireModelId>[0],
  sent: Record<string, unknown>
): Record<string, unknown> {
  if (!checksThoughtSignatures(model)) return sent;
  if (!Array.isArray(sent.contents)) return sent;
  let changed = false;
  const contents = sent.contents.map((content: unknown) => {
    if (
      !isRecord(content) ||
      content.role !== "model" ||
      !Array.isArray(content.parts)
    ) {
      return content;
    }
    const parts: unknown[] = content.parts;
    const calls = parts.filter(
      (part): part is Record<string, unknown> =>
        isRecord(part) && part.functionCall !== undefined
    );
    if (
      calls.length === 0 ||
      calls.some((part) => part.thoughtSignature !== undefined)
    ) {
      return content;
    }
    const first = calls[0];
    changed = true;
    return {
      ...content,
      parts: parts.map((part) =>
        part === first
          ? { ...first, thoughtSignature: PLACEHOLDER_SIGNATURE }
          : part
      )
    };
  });
  return changed ? { ...sent, contents } : sent;
}

/**
 * A failed response as pi-ai's retry policy reads one: an error with the
 * status and the response's own `Headers`, so `Retry-After`,
 * `retry-after-ms` and `x-should-retry` decide whether and when it retries,
 * and a requested delay over `maxRetryDelayMs` is refused. Google's SDK and
 * the typed `CloudflareAIError` both leave the headers out. The wire reports
 * the typed error, never this one.
 */
class RetryableResponseError extends Error {
  readonly status: number;
  readonly headers: Headers;

  constructor(error: CloudflareAIError & { status: number }, headers: Headers) {
    super(error.message);
    this.name = "RetryableResponseError";
    this.status = error.status;
    this.headers = headers;
  }
}

/** The error to hand pi-ai's retry policy for a failed request. */
function forRetry(error: unknown, headers?: Headers): unknown {
  if (!(error instanceof CloudflareAIError) || error.status === undefined) {
    return error;
  }
  return new RetryableResponseError(
    error as CloudflareAIError & { status: number },
    headers ?? new Headers(error.responseHeaders)
  );
}

/**
 * The typed error under pi-ai's own message, for a failure pi-ai described
 * itself, such as a server delay longer than `maxRetryDelayMs`.
 */
function withMessage(
  error: CloudflareAIError,
  message: string
): CloudflareAIError {
  return new CloudflareAIError({
    attempts: error.attempts,
    cause: error,
    code: error.code,
    data: error.data,
    isRetryable: error.isRetryable,
    logId: error.logId,
    message,
    model: error.model,
    requestBodyValues: error.requestBodyValues,
    responseBody: error.responseBody,
    responseHeaders: error.responseHeaders,
    status: error.status,
    url: error.url
  });
}

/**
 * pi-ai's provider-neutral tool choice in Google's terms. Google's `ANY`
 * makes the model call a tool; pi-ai's Google options cannot name which one,
 * so a named choice asks for any.
 */
function googleToolChoice(
  choice: WireRequest["toolChoice"]
): GoogleOptions["toolChoice"] {
  if (choice === undefined) return undefined;
  if (choice === "auto" || choice === "none") return choice;
  return "any";
}

/**
 * An answer as the SDK's streaming call reads it: server-sent events of
 * Generate Content responses. A stream is passed on under the idle deadline.
 * A whole JSON answer — bare, in the REST API's `{ success, result }`
 * envelope, or the JSON array Google sends for a stream asked for without
 * `alt=sse` — becomes one event per response. An error response is left for
 * the SDK to read as Google's.
 */
async function asEventStream(
  response: Response,
  request: WireRequest,
  transport: Transport
): Promise<Response> {
  if (!response.ok || response.body === null) return response;
  const body = withIdleDeadline(response.body, request.streamIdleTimeoutMs);
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    return new Response(body, response);
  }
  const text = await new Response(body).text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `AI Gateway answered ${request.model.id} with a body that is neither JSON nor an event stream.`
    );
  }
  // A failure envelope throws the typed gateway error here.
  const result = unwrapEnvelope(parsed, {
    model: request.model.id,
    status: response.status,
    url: transport.url
  });
  const chunks = Array.isArray(result) ? result : [result];
  const headers = new Headers(response.headers);
  headers.set("content-type", "text/event-stream");
  headers.delete("content-length");
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""),
    { headers, status: response.status, statusText: response.statusText }
  );
}

/** Streams a Generate Content request through pi-ai's implementation. */
export function streamGoogle(
  request: WireRequest,
  transport: Transport
): AssistantMessageEventStream {
  const { model, context, options } = request;
  const outer = createAssistantMessageEventStream();
  const placeholder = startMessage(model);
  let correlation: ReturnType<typeof correlationDetails> | undefined;
  // pi-ai's own implementation ends the stream with its own error event for a
  // failed request, which would lose the typed Cloudflare error. Holding it
  // here lets the wire report it instead.
  let transportError: unknown;
  // What the caller's `onResponse` threw, if it did. It outranks the
  // transport's error: a hook that throws an `AbortError` means stop, so a
  // fallback chain must not try its next leg.
  let hookError: { error: unknown } | undefined;

  // pi-ai's Google implementation reports no responses itself (its SDK owns
  // the request), so every response, failures included, is reported here.
  const onResponse = async (received: Response): Promise<void> => {
    correlation = correlationDetails(request, received, transport);
    try {
      await options.onResponse?.(responseInfo(received), model);
    } catch (error) {
      hookError = { error };
      throw error;
    }
  };

  // pi-ai builds its own Google GenAI SDK client and sends through this
  // fetch, which routes the SDK's request through the gateway. The SDK turns
  // a vendor's error response into its own `ApiError`, which pi-ai reads.
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    transportError = undefined;
    hookError = undefined;
    const sent = withPlaceholderSignatures(
      model,
      withoutRefusedThinkingOff(
        model,
        (await new Request(input, init).json()) as Record<string, unknown>
      )
    );
    // The SDK names the model in the URL, never the body, and its key
    // header stays behind: the gateway holds the key.
    const body =
      catalogIdOf(model) === undefined
        ? sent
        : runInput(sent, transport.runStreams);
    let response: Response;
    try {
      response = await sendGateway(
        request,
        transport,
        body,
        googleVendorHeaders(),
        "generate-content",
        onResponse
      );
    } catch (error) {
      // A gateway failure on `/run`. A hook's error is never retried.
      transportError = error;
      throw hookError === undefined ? forRetry(error) : error;
    }
    if (!response.ok) {
      // Google's error on the provider-native path. The typed error is the
      // one the stream ends with; pi-ai's retry policy gets the headers.
      transportError = await errorFromResponse(response.clone(), {
        model: model.id,
        requestBodyValues: body,
        url: transport.url
      });
      throw forRetry(transportError, response.headers);
    }
    try {
      return await asEventStream(response, request, transport);
    } catch (error) {
      transportError = error;
      throw error;
    }
  };

  const googleOptions: GoogleOptions = {
    ...options,
    // pi-ai requires a credential; the gateway holds the real one, and this
    // placeholder never leaves the fetch above.
    apiKey: GATEWAY_HELD_KEY,
    fetch,
    // Reported by this wire, once per response.
    onResponse: undefined,
    ...(request.toolChoice !== undefined
      ? { toolChoice: googleToolChoice(request.toolChoice) }
      : {})
  };

  void (async () => {
    try {
      const api = googleGenerativeAIApi();
      // `streamSimple` is pi-ai's own reasoning-level mapping: the model's
      // `thinkingLevelMap`, then a thinking level or a token budget by model.
      // pi-ai's Google `streamSimple` hands `toolChoice` to its Google
      // options as given, so `"any"` reaches the request even though the
      // provider-neutral simple options do not name it.
      const inner = request.simple
        ? api.streamSimple(
            model,
            context,
            googleOptions as Omit<GoogleOptions, "toolChoice">
          )
        : api.stream(model, context, googleOptions);
      for await (const event of inner) {
        // A transport failure is ours to report: pi-ai's own error event knows
        // nothing of the gateway's status, code or log id.
        if (
          event.type === "error" &&
          (hookError !== undefined || transportError !== undefined)
        ) {
          failFrom(event.error, event.error.errorMessage);
          return;
        }
        if (event.type === "done" || event.type === "error") {
          const message = event.type === "done" ? event.message : event.error;
          if (correlation !== undefined) {
            attachCorrelation(message, correlation);
          }
          recordWarnings(message, ignoredWorkersAIKnobs(request));
        }
        outer.push(event);
      }
      if (hookError !== undefined || transportError !== undefined) {
        failFrom(placeholder);
        return;
      }
      outer.end(await inner.result());
    } catch (error) {
      failStream(
        outer,
        placeholder,
        hookError !== undefined ? hookError.error : (transportError ?? error),
        options.signal
      );
    }
  })();

  /**
   * Ends the stream with the transport's own error, keeping any content. When
   * pi-ai ended the request with a message of its own rather than the
   * transport's (its retry policy refusing a server's delay), that message is
   * kept on the typed error.
   */
  function failFrom(message: typeof placeholder, piMessage?: string): void {
    if (correlation !== undefined) attachCorrelation(message, correlation);
    const error =
      hookError === undefined &&
      transportError instanceof CloudflareAIError &&
      transportError.status !== undefined &&
      piMessage !== undefined &&
      piMessage !== transportError.message
        ? withMessage(transportError, piMessage)
        : hookError !== undefined
          ? hookError.error
          : transportError;
    failStream(outer, message, error, options.signal);
  }

  return outer;
}
