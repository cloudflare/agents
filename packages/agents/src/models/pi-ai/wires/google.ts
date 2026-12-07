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
 * own format carries it on the `functionCall` part, where chat completions
 * has nowhere to put it.
 *
 * The SDK always asks for a stream. The provider-native path answers with
 * Google's own server-sent events; `/run` may answer with one whole response
 * instead, bare or in the REST API's envelope, which is handed to the SDK as a
 * stream of one event.
 *
 * The model object is never rewritten, so a later turn replaying a thought
 * signature is recognised as the same model's.
 */

import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream
} from "@earendil-works/pi-ai";
import type { GoogleOptions } from "@earendil-works/pi-ai/api/google-generative-ai";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import {
  errorFromResponse,
  unwrapEnvelope,
  type Transport
} from "../../core/transport";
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
 * The `/run` input for the SDK's request body. The catalog documents Gemini's
 * thinking levels in lowercase (`thinkingLevel: "xhigh"`), as Google's own
 * REST examples do, where the SDK sends the enum's names (`XHIGH`); the level
 * is sent the way the catalog spells it.
 */
function runInput(sent: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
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
    const sent = (await new Request(input, init).json()) as Record<
      string,
      unknown
    >;
    // The SDK names the model in the URL, never the body, and its key
    // header stays behind: the gateway holds the key.
    const body = catalogIdOf(model) === undefined ? sent : runInput(sent);
    try {
      const response = await sendGateway(
        request,
        transport,
        body,
        googleVendorHeaders(),
        "generate-content",
        onResponse
      );
      if (!response.ok) {
        // The SDK reads the vendor's error from the response; the typed
        // Cloudflare error is kept in case the stream ends with it.
        transportError = await errorFromResponse(response.clone(), {
          model: model.id,
          requestBodyValues: body,
          url: transport.url
        });
        return response;
      }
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
          failFrom(event.error);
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

  /** Ends the stream with the transport's own error, keeping any content. */
  function failFrom(message: typeof placeholder): void {
    if (correlation !== undefined) attachCorrelation(message, correlation);
    failStream(
      outer,
      message,
      hookError !== undefined ? hookError.error : transportError,
      options.signal
    );
  }

  return outer;
}
