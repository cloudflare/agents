/**
 * `agents/models/ai-sdk` — Cloudflare's AI SDK provider.
 *
 * Two call forms, through the `AI` binding or, with `{ accountId, apiToken }`,
 * over HTTP:
 *
 * 1. **A string** runs on `env.AI.run`: `ai("@cf/…")` is a Workers AI model,
 *    `ai("<author>/<model>")` a model from the AI Gateway catalog in the
 *    gateway's own spelling (`anthropic/claude-opus-4.8`), and
 *    `ai("dynamic/<route>")` a dynamic route on your gateway. Every one speaks
 *    chat completions, so one request builder and one parser serve them all.
 * 2. **A vendor's own model**, `ai(anthropic("claude-opus-4-8"))`, goes to AI
 *    Gateway's provider-native path unchanged: the vendor's package builds the
 *    request and parses the answer, and only the transport is ours.
 *
 * The gateway is an option, not a product: caching, logging, metadata,
 * timeouts and retries are options on the call, the `default` gateway is
 * created on first use, and Unified Billing means no vendor key.
 *
 * ```ts
 * import { createAI } from "agents/models/ai-sdk";
 * import { createAnthropic } from "@ai-sdk/anthropic";
 * import { generateText } from "ai";
 *
 * const ai = createAI({ binding: env.AI, id: "prod" });
 * const anthropic = createAnthropic({ apiKey: "cloudflare" });
 *
 * await generateText({ model: ai("anthropic/claude-opus-4.8"), prompt: "Hi" });
 * await generateText({ model: ai(anthropic("claude-opus-4-8")), prompt: "Hi" });
 * ```
 *
 * @module
 */

import type {
  EmbeddingModelV4,
  Experimental_DecisionModelV4 as DecisionModelV4,
  ImageModelV4,
  LanguageModelV4,
  RerankingModelV4,
  SpeechModelV4,
  TranscriptionModelV4
} from "@ai-sdk/provider";
import type {
  CloudflareDecisionModelId,
  CloudflareEmbeddingModelId,
  CloudflareImageModelId,
  CloudflareRerankingModelId,
  CloudflareSpeechModelId,
  CloudflareTranscriptionModelId
} from "../core/catalog";
import { requireLanguageModelId } from "./errors";
import { CloudflareDecisionModel } from "./models/decision";
import { CloudflareEmbeddingModel } from "./models/embedding";
import { GatewayLanguageModel, routed } from "./models/gateway";
import { CloudflareImageModel } from "./models/image";
import {
  CloudflareLanguageModel,
  type LanguageModelConfig
} from "./models/language";
import { CloudflareRerankingModel } from "./models/reranking";
import { CloudflareSpeechModel } from "./models/speech";
import { CloudflareTranscriptionModel } from "./models/transcription";
import {
  gatewayLayerOf,
  mergeModelOptions,
  optionsOf,
  type AISettings,
  type CloudflareLanguageModelId,
  type FallbackLeg,
  type GatewayModelOptions,
  type ModalityOptions,
  type ModelOptions,
  type RoutedModelOptions
} from "./settings";
import { createTransport } from "./transport";

export type {
  CatalogModelId,
  CloudflareDecisionModelId,
  CloudflareEmbeddingModelId,
  CloudflareImageModelId,
  CloudflareRerankingModelId,
  CloudflareSpeechModelId,
  CloudflareTranscriptionModelId,
  DynamicRouteId,
  KnownEmbeddingModelId,
  KnownImageModelId,
  KnownLanguageModelId,
  KnownSpeechModelId,
  WorkersAIModelId
} from "../core/catalog";
export {
  CloudflareAIError,
  type CloudflareAIAttempt,
  type CloudflareAIErrorCode
} from "./errors";
export { GatewayLanguageModel } from "./models/gateway";
export type { CloudflareMetadata } from "./models/language";
export type {
  AISettings,
  CloudflareLanguageModelId,
  FallbackLeg,
  GatewayModelOptions,
  GatewayOptions,
  ModalityOptions,
  ModelOptions,
  ProviderGatewaySettings,
  RoutedModelOptions,
  VendorKeyOptions
} from "./settings";

/** Whether a value is a model object rather than a model id. */
function isModel(value: unknown): value is LanguageModelV4 {
  return typeof value === "object" && value !== null;
}

/**
 * The provider `createAI` returns. Call it with a model id — a Workers AI id,
 * an AI Gateway catalog id, or a dynamic route — or with a model another
 * provider built.
 *
 * It satisfies `ProviderV4`, so it drops into
 * `createProviderRegistry({ cloudflare: ai })` and into
 * `globalThis.AI_SDK_DEFAULT_PROVIDER`, where the AI SDK resolves a bare
 * `model: "@cf/…"` or `"openai/gpt-5.5"` string through it.
 */
export interface AI {
  /**
   * A language model: `@cf/…` (Workers AI), `<author>/<model>` (the AI
   * Gateway catalog, in its spelling), or `dynamic/<route>`.
   */
  (modelId: CloudflareLanguageModelId, options?: ModelOptions): LanguageModelV4;
  /**
   * Any AI SDK v4 language model, sent to AI Gateway's provider-native path
   * with its own request and parser.
   */
  (model: LanguageModelV4, options?: GatewayModelOptions): LanguageModelV4;
  /** The AI SDK provider specification this implements. */
  readonly specificationVersion: "v4";
  /** Same as calling the provider directly. */
  languageModel(
    modelId: CloudflareLanguageModelId,
    options?: ModelOptions
  ): LanguageModelV4;
  languageModel(
    model: LanguageModelV4,
    options?: GatewayModelOptions
  ): LanguageModelV4;
  /** The `ProviderV4` shape: a registry resolves models by string alone. */
  languageModel(modelId: string, options?: ModelOptions): LanguageModelV4;
  /**
   * Any other v4 model a vendor built — embedding, image, speech,
   * transcription — sent to AI Gateway's provider-native path with its own
   * code intact.
   */
  routed<T extends object>(model: T, options?: RoutedModelOptions): T;
  /** A text-embedding model from the Workers AI catalog. */
  embedding(
    modelId: CloudflareEmbeddingModelId,
    options?: ModalityOptions
  ): EmbeddingModelV4;
  /** Alias of {@link AI.embedding}, the `ProviderV4` method name. */
  embeddingModel(
    modelId: CloudflareEmbeddingModelId,
    options?: ModalityOptions
  ): EmbeddingModelV4;
  /**
   * Alias of {@link AI.embedding}.
   *
   * @deprecated `embeddingModel` is the `ProviderV4` name; this is the older
   * `ProviderV2`/`ProviderV3` spelling, kept for one release.
   */
  textEmbeddingModel(
    modelId: CloudflareEmbeddingModelId,
    options?: ModalityOptions
  ): EmbeddingModelV4;
  /** A text-to-image model from the Workers AI catalog. */
  image(
    modelId: CloudflareImageModelId,
    options?: ModalityOptions
  ): ImageModelV4;
  /** Alias of {@link AI.image}, the `ProviderV4` method name. */
  imageModel(
    modelId: CloudflareImageModelId,
    options?: ModalityOptions
  ): ImageModelV4;
  /** A speech-recognition model from the Workers AI catalog. */
  transcription(
    modelId: CloudflareTranscriptionModelId,
    options?: ModalityOptions
  ): TranscriptionModelV4;
  /** Alias of {@link AI.transcription}, the `ProviderV4` method name. */
  transcriptionModel(
    modelId: CloudflareTranscriptionModelId,
    options?: ModalityOptions
  ): TranscriptionModelV4;
  /** A text-to-speech model from the Workers AI catalog. */
  speech(
    modelId: CloudflareSpeechModelId,
    options?: ModalityOptions
  ): SpeechModelV4;
  /** Alias of {@link AI.speech}, the `ProviderV4` method name. */
  speechModel(
    modelId: CloudflareSpeechModelId,
    options?: ModalityOptions
  ): SpeechModelV4;
  /** A reranking model from the Workers AI catalog. */
  reranking(
    modelId: CloudflareRerankingModelId,
    options?: ModalityOptions
  ): RerankingModelV4;
  /** Alias of {@link AI.reranking}, the `ProviderV4` method name. */
  rerankingModel(
    modelId: CloudflareRerankingModelId,
    options?: ModalityOptions
  ): RerankingModelV4;
  /**
   * A decision model — Clef — for the AI SDK's `experimental_decide`.
   *
   * @experimental The AI SDK's decision interface is experimental.
   */
  decision(
    modelId: CloudflareDecisionModelId,
    options?: ModalityOptions
  ): DecisionModelV4;
  /**
   * Alias of {@link AI.decision}, the name the AI SDK resolves strings by.
   *
   * @experimental The AI SDK's decision interface is experimental.
   */
  decisionModel(
    modelId: CloudflareDecisionModelId,
    options?: ModalityOptions
  ): DecisionModelV4;
}

/**
 * Creates a provider over Workers AI and the AI Gateway catalog.
 *
 * A Workers AI id goes to Workers AI and a catalog id or dynamic route to AI
 * Gateway's `/run`, both on `env.AI.run`; a vendor's model object goes to AI
 * Gateway's provider-native path. With `{ accountId, apiToken }` instead of
 * `binding`, the same requests go to the REST API and to
 * `gateway.ai.cloudflare.com`. Gateway
 * options are flat (`id`, `cacheTtl`, …) or nested under `gateway`; per-model
 * options and per-call `providerOptions.cloudflare` override them in that
 * order.
 *
 * ```ts
 * const ai = createAI({ binding: env.AI, id: "prod", cacheTtl: 60 });
 *
 * ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
 * ai("anthropic/claude-opus-4.8", { fallback: ["openai/gpt-5.5"] });
 * ai.embedding("@cf/baai/bge-base-en-v1.5");
 * ai.decision("@cf/cloudflare/clef");
 * ```
 */
export function createAI(settings: AISettings): AI {
  const config: LanguageModelConfig = {
    providerGateway: settings,
    transport: createTransport(settings)
  };

  /**
   * Fallback legs are normalized once, here. A leg written as an id is gated
   * at the line that wrote it; a model object is routed like `ai(model)`.
   *
   * A leg inherits the chain's *gateway* options and nothing else. The rest of
   * the bag — `reasoningEffort`, `chatTemplateKwargs`, `headers`,
   * `sessionAffinity`, `vendorKey` — was written for the model it was written
   * on, and a leg that was configured with its own keeps every one of them.
   */
  const normalize = (
    options?: GatewayModelOptions
  ): GatewayModelOptions | undefined => {
    if (options?.fallback === undefined) return options;
    const inherited: ModelOptions = gatewayLayerOf(options);
    return {
      ...options,
      fallback: options.fallback.map((leg: FallbackLeg) =>
        typeof leg === "string"
          ? requireLanguageModelId(leg)
          : languageModel(leg, inherited)
      )
    };
  };

  function languageModel(
    model: CloudflareLanguageModelId | LanguageModelV4,
    options?: GatewayModelOptions
  ): LanguageModelV4 {
    const resolved = normalize(options);
    if (!isModel(model)) {
      return new CloudflareLanguageModel(
        requireLanguageModelId(model),
        resolved,
        config
      );
    }
    // Already ours: layer the options over the model's own rather than wrap it
    // a second time, so nothing it was configured with is dropped. The merged
    // bag's legs are normalized too, so a chain configured earlier moves with
    // the model onto the gateway named here.
    if (model instanceof CloudflareLanguageModel) {
      const merged = normalize(mergeModelOptions(optionsOf(model), resolved));
      return new CloudflareLanguageModel(model.modelId, merged, config);
    }
    if (model instanceof GatewayLanguageModel) {
      const merged = normalize(mergeModelOptions(optionsOf(model), resolved));
      return new GatewayLanguageModel(model.model, merged, config);
    }
    return new GatewayLanguageModel(model, resolved, config);
  }

  const embedding = (
    modelId: CloudflareEmbeddingModelId,
    options?: ModalityOptions
  ): EmbeddingModelV4 => new CloudflareEmbeddingModel(modelId, options, config);

  const image = (
    modelId: CloudflareImageModelId,
    options?: ModalityOptions
  ): ImageModelV4 => new CloudflareImageModel(modelId, options, config);

  const transcription = (
    modelId: CloudflareTranscriptionModelId,
    options?: ModalityOptions
  ): TranscriptionModelV4 =>
    new CloudflareTranscriptionModel(modelId, options, config);

  const speech = (
    modelId: CloudflareSpeechModelId,
    options?: ModalityOptions
  ): SpeechModelV4 => new CloudflareSpeechModel(modelId, options, config);

  const reranking = (
    modelId: CloudflareRerankingModelId,
    options?: ModalityOptions
  ): RerankingModelV4 => new CloudflareRerankingModel(modelId, options, config);

  const decision = (
    modelId: CloudflareDecisionModelId,
    options?: ModalityOptions
  ): DecisionModelV4 => new CloudflareDecisionModel(modelId, options, config);

  const provider = (
    model: CloudflareLanguageModelId | LanguageModelV4,
    options?: GatewayModelOptions
  ): LanguageModelV4 => languageModel(model, options);

  return Object.assign(provider, {
    decision,
    decisionModel: decision,
    embedding,
    embeddingModel: embedding,
    image,
    imageModel: image,
    languageModel,
    reranking,
    rerankingModel: reranking,
    routed: <T extends object>(model: T, options?: RoutedModelOptions): T =>
      routed(model, options, config),
    specificationVersion: "v4" as const,
    speech,
    speechModel: speech,
    textEmbeddingModel: embedding,
    transcription,
    transcriptionModel: transcription
  }) as AI;
}
