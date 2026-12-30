/**
 * Keys of the ambient `AiModels` interface (from `@cloudflare/workers-types`)
 * whose model type extends `T`. Kept in step with the installed workers-types
 * version rather than hand-maintained here.
 */
type WorkersAIModelIdsExtending<T> = {
  [K in keyof AiModels]: AiModels[K] extends T ? K : never;
}[keyof AiModels];

/** The `inputs` shape a catalog entry declares. */
type InputsOf<K extends keyof AiModels> = AiModels[K] extends {
  inputs: infer I;
}
  ? I
  : never;

/** The `postProcessedOutputs` shape a catalog entry declares. */
type OutputsOf<K extends keyof AiModels> = AiModels[K] extends {
  postProcessedOutputs: infer O;
}
  ? O
  : never;

/**
 * Catalog keys whose input takes a required `messages` array — every current
 * chat model. Newer entries get their own generated class rather than
 * extending `BaseAiTextGeneration`, so the base-class arm alone misses them.
 */
type ChatCatalogId = {
  [K in keyof AiModels]: Extract<
    InputsOf<K>,
    { messages: unknown }
  > extends never
    ? never
    : K;
}[keyof AiModels];

/**
 * Catalog keys that take text and answer with embedding vectors. Both halves
 * matter: the input test alone also matches translation, classification and
 * speech models, which take `text` but return something else entirely.
 */
type EmbeddingCatalogId = {
  [K in keyof AiModels]: Extract<InputsOf<K>, { text: unknown }> extends never
    ? never
    : Extract<OutputsOf<K>, { data?: number[][] }> extends never
      ? never
      : K;
}[keyof AiModels];

/**
 * Catalog keys that take audio to transcribe. The `audio` key is required on
 * every speech-recognition input and on no other input shape, so the test is
 * exact rather than heuristic.
 */
type TranscriptionCatalogId = {
  [K in keyof AiModels]: Extract<InputsOf<K>, { audio: unknown }> extends never
    ? never
    : K;
}[keyof AiModels];

/**
 * Catalog keys that score a list of contexts against a query — rerankers.
 * `contexts` is required on exactly those inputs.
 */
type RerankingCatalogId = {
  [K in keyof AiModels]: Extract<
    InputsOf<K>,
    { contexts: unknown }
  > extends never
    ? never
    : K;
}[keyof AiModels];

/**
 * Workers AI chat ids newer than the installed `@cloudflare/workers-types`
 * catalog. Curated for autocomplete only; the catalog lives server-side and
 * any slug is accepted. Drop an entry once workers-types lists it.
 */
export type KnownLanguageModelId = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

/**
 * A Workers AI model id.
 *
 * Workers AI is the one catalog this package keeps up with, so this is the
 * only id shape it accepts: `@cf/<author>/<model>`. Autocomplete covers the
 * text-generation catalog from the installed `@cloudflare/workers-types`; the
 * template arm keeps every other `@cf/` slug assignable, because the catalog
 * lives server-side and moves independently of these types.
 *
 * Third-party models are not ids here — they are model objects built by their
 * own provider package and routed through AI Gateway.
 */
export type WorkersAIModelId =
  // `Extract` is the runtime guard written as a type: the ambient catalog also
  // lists `@hf/...` ids, which `ai()` rejects, so they must not be suggested.
  | Extract<
      | ChatCatalogId
      | KnownLanguageModelId
      | Exclude<
          WorkersAIModelIdsExtending<BaseAiTextGeneration>,
          WorkersAIModelIdsExtending<BaseAiTextToImage>
        >,
      `@cf/${string}`
    >
  // `& {}` keeps the literal arms out of the template's shadow: without it
  // TypeScript reduces every suggested id into `@cf/${string}` and stops
  // autocompleting them, exactly as `(string & {})` does elsewhere here.
  | (`@cf/${string}` & {});

/**
 * An AI Gateway dynamic route, by name: `dynamic/<route>`.
 *
 * A dynamic route is configured on the gateway — which models it tries, in
 * which order, with what rate limits or budgets — and called through the
 * Workers AI run path like a model. It answers in the OpenAI chat-completions
 * shape whatever model served it, so it is a language model only.
 */
export type DynamicRouteId = `dynamic/${string}`;

/**
 * Whether an id names an AI Gateway dynamic route: `dynamic/` and a route
 * name after it.
 *
 * @experimental This surface is experimental and may change.
 */
export function isDynamicRouteId(modelId: string): modelId is DynamicRouteId {
  return modelId.startsWith("dynamic/") && modelId.length > "dynamic/".length;
}

/**
 * Whether an id names a Workers AI model, served by Workers AI itself rather
 * than by AI Gateway's `/run`.
 *
 * @experimental This surface is experimental and may change.
 */
export function isWorkersAIId(modelId: string): boolean {
  return modelId.startsWith("@cf/") || modelId.startsWith("@hf/");
}

/**
 * A model from the AI Gateway catalog, by its catalog id:
 * `<author>/<model>`, such as `openai/gpt-5.5`,
 * `anthropic/claude-opus-4.8` or `cloudflare/auto`.
 *
 * The catalog id is the gateway's own spelling, which can differ from the
 * vendor's (`claude-opus-4.8`, not `claude-opus-4-8`). It runs on
 * `env.AI.run`, where AI Gateway's `/run` engine picks the provider, converts
 * the request, and bills through Unified Billing or a key stored on the
 * gateway.
 */
export type CatalogModelId = `${string}/${string}`;

/**
 * Whether an id names an AI Gateway catalog model: an author and a model,
 * neither empty, and none of the other id namespaces (`@cf/`, `@hf/`,
 * `dynamic/`).
 *
 * @experimental This surface is experimental and may change.
 */
export function isCatalogModelId(modelId: string): modelId is CatalogModelId {
  if (modelId.startsWith("@") || modelId.startsWith("dynamic/")) return false;
  const slash = modelId.indexOf("/");
  return slash > 0 && slash < modelId.length - 1;
}

/**
 * Whether a string names a language model that runs on `env.AI.run`: a
 * Workers AI id or an AI Gateway dynamic route.
 *
 * @experimental This surface is experimental and may change.
 */
export function isRunPathLanguageModelId(modelId: string): boolean {
  return modelId.startsWith("@cf/") || isDynamicRouteId(modelId);
}

/**
 * Workers AI embedding ids newer than the installed `@cloudflare/workers-types`
 * catalog. Curated for autocomplete only; drop an entry once workers-types
 * lists it.
 */
export type KnownEmbeddingModelId = "@cf/google/embeddinggemma-2";

/**
 * A text-embedding model id accepted by `ai.embedding()`.
 *
 * The modality methods are Workers AI only — there is no vendor route for them
 * — so, like {@link WorkersAIModelId}, they take `@cf/` ids and nothing else.
 */
export type CloudflareEmbeddingModelId =
  | Extract<
      | EmbeddingCatalogId
      | KnownEmbeddingModelId
      | WorkersAIModelIdsExtending<BaseAiTextEmbeddings>,
      `@cf/${string}`
    >
  | (`@cf/${string}` & {});

/**
 * Workers AI text-to-image ids that the generated `AiModels` entries do not
 * classify as {@link BaseAiTextToImage} — the newer partner models get their
 * own generated class instead. Curated for autocomplete only; the catalog
 * lives server-side and any slug is accepted.
 *
 * The FLUX.2 family takes multipart form data rather than JSON; `ai.image()`
 * sends it that way, straight to Workers AI.
 */
export type KnownImageModelId =
  | "@cf/black-forest-labs/flux-1-schnell"
  | "@cf/black-forest-labs/flux-2-dev"
  | "@cf/black-forest-labs/flux-2-klein-4b"
  | "@cf/black-forest-labs/flux-2-klein-9b"
  | "@cf/leonardo/lucid-origin"
  | "@cf/leonardo/phoenix-1.0";

/**
 * An image model id accepted by `ai.image()`.
 */
export type CloudflareImageModelId =
  | Extract<
      WorkersAIModelIdsExtending<BaseAiTextToImage> | KnownImageModelId,
      `@cf/${string}`
    >
  | (`@cf/${string}` & {});

/**
 * Workers AI text-to-speech ids without a {@link BaseAiTextToSpeech} entry.
 * Curated for autocomplete only.
 */
export type KnownSpeechModelId =
  | "@cf/deepgram/aura-1"
  | "@cf/deepgram/aura-2-en"
  | "@cf/deepgram/aura-2-es";

/**
 * A text-to-speech model id accepted by `ai.speech()`.
 */
export type CloudflareSpeechModelId =
  | Extract<
      WorkersAIModelIdsExtending<BaseAiTextToSpeech> | KnownSpeechModelId,
      `@cf/${string}`
    >
  | (`@cf/${string}` & {});

/**
 * Deepgram's Flux takes websocket connections only. It stays out of the
 * suggested arm, and the transcription model answers a clear error for it.
 */
type UnsupportedTranscriptionId = "@cf/deepgram/flux";

/**
 * A speech-recognition model id accepted by `ai.transcription()`.
 *
 * Deepgram's Flux (`@cf/deepgram/flux`) is deliberately not suggested: it
 * takes websocket connections only, so this provider answers a clear error
 * for it rather than a 400.
 */
export type CloudflareTranscriptionModelId =
  | Extract<
      | Exclude<TranscriptionCatalogId, UnsupportedTranscriptionId>
      | Exclude<
          WorkersAIModelIdsExtending<BaseAiAutomaticSpeechRecognition>,
          UnsupportedTranscriptionId
        >,
      `@cf/${string}`
    >
  | (`@cf/${string}` & {});

/**
 * A reranking model id accepted by `ai.reranking()`.
 */
export type CloudflareRerankingModelId =
  | Extract<RerankingCatalogId, `@cf/${string}`>
  | (`@cf/${string}` & {});

/**
 * A decision model id accepted by `ai.decision()`: Clef. The installed
 * `@cloudflare/workers-types` catalog does not list it yet, so the known ids
 * are curated here for autocomplete; any `@cf/` slug is accepted.
 *
 * @experimental The AI SDK's decision interface is experimental.
 */
export type CloudflareDecisionModelId =
  | "@cf/cloudflare/clef"
  | "@cf/cloudflare/clef-flash"
  | "@cf/cloudflare/clef-2"
  | "@cf/cloudflare/clef-omni"
  | (`@cf/${string}` & {});

/** `true` when `Id` is in the literal (autocompleted) arm of `T`. */
type Suggests<T, Id extends string> =
  Extract<T, Id> extends never ? false : true;

/**
 * Compile-time guard: the repo-standard models must stay in the literal arms,
 * so a `@cloudflare/workers-types` bump that reshapes the catalog cannot
 * silently drop them into the `(string & {})` arm and stop suggesting them.
 * `tsc` fails on this alias if any of them stops being autocompleted.
 *
 * @internal
 */
export type CatalogAutocompleteCheck<
  T extends [
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true
  ] = [
    Suggests<WorkersAIModelId, "@cf/deepseek-ai/deepseek-v4.1-flash-1017">,
    Suggests<WorkersAIModelId, "@cf/qwen/qwen3.8-27b">,
    Suggests<CloudflareEmbeddingModelId, "@cf/baai/bge-base-en-v1.5">,
    Suggests<CloudflareEmbeddingModelId, "@cf/google/embeddinggemma-2">,
    Suggests<CloudflareImageModelId, "@cf/black-forest-labs/flux-1-schnell">,
    Suggests<CloudflareImageModelId, "@cf/black-forest-labs/flux-2-klein-9b">,
    Suggests<CloudflareSpeechModelId, "@cf/deepgram/aura-1">,
    Suggests<
      CloudflareTranscriptionModelId,
      "@cf/openai/whisper-large-v3-turbo"
    >,
    Suggests<CloudflareRerankingModelId, "@cf/baai/bge-reranker-base">,
    Suggests<CloudflareDecisionModelId, "@cf/cloudflare/clef">,
    Suggests<CloudflareDecisionModelId, "@cf/cloudflare/clef-2">,
    Suggests<CloudflareDecisionModelId, "@cf/cloudflare/clef-omni">
  ]
> = T;
