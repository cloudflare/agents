/**
 * Decisions over the Cloudflare run path: Clef (`@cf/cloudflare/clef`,
 * `@cf/cloudflare/clef-flash`, `@cf/cloudflare/clef-2`,
 * `@cf/cloudflare/clef-omni`) behind the AI SDK's `experimental_decide`.
 *
 * Each variant has its own schema. They share the `state`, `questions` and
 * `images` fields and answer `{ answers, usage }`; only `clef-omni`'s also has
 * `audio` and `videos`. The body's `model` field (`"clef"`, `"clef-flash"`,
 * `"clef-2"`, `"clef-omni"`) must match the slug, so the body is built per leg
 * from the leg's own id. Each variant checks its own media limits (how many
 * images, whether it takes audio or video) and answers a 422 naming what is
 * wrong, so this provider does not repeat those limits.
 *
 * The AI SDK calls a yes/no question `boolean`; Clef calls it `noul` and
 * answers with P(yes) under the same name.
 */

import type {
  Experimental_DecisionModelV4 as DecisionModelV4,
  Experimental_DecisionModelV4Answer as DecisionModelV4Answer,
  Experimental_DecisionModelV4CallOptions as DecisionModelV4CallOptions,
  Experimental_DecisionModelV4Question as DecisionModelV4Question,
  Experimental_DecisionModelV4Result as DecisionModelV4Result,
  JSONObject,
  JSONValue,
  SharedV4Warning
} from "@ai-sdk/provider";
import { imageMediaTypeOf } from "../../core/images";
import { CloudflareAIError } from "../errors";
import type { ModelOptions } from "../settings";
import { count, record, text, toBase64 } from "../wires/shared";
import {
  CloudflareModalityModel,
  unsupported,
  type ModalityAnswer,
  type ModalityConfig,
  type ModalityRequest
} from "./modality";

/** The image types Clef reads. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/**
 * Clef rounds every probability and score to four decimal places. Core widens
 * its distribution-sum and weighted-mean checks by this much.
 */
const CLEF_ROUNDING = { probabilityDecimals: 4, scoreDecimals: 4 };

/** One inline media entry, as Clef reads it. */
interface ClefMedia {
  content_type: string;
  base64: string;
}

/** Clef's `state` and media, read once and sent on every leg. */
interface ClefState {
  state: JSONValue;
  images: ClefMedia[];
  audio: ClefMedia[];
  videos: ClefMedia[];
}

/**
 * Splits the AI SDK's state parts into Clef's `state`, `images`, `audio` and
 * `videos`.
 *
 * Text and JSON parts become the state: a lone part as its own value, several
 * as an array of them, in order. Images, audio and video go to their own
 * fields, which Clef places before the state. Anything no Clef variant can
 * read is refused rather than dropped, because a judgment made on part of the
 * state is a different judgment. It runs before the first leg: a state no leg
 * can read is the caller's error, not a reason to try the next model. How many
 * images, clips or videos a variant takes, and whether it takes audio or video
 * at all, is left to the model, which answers a 422 naming the limit; that
 * lets a call fall back to a variant that takes what the first one refused.
 */
export function splitState(
  state: DecisionModelV4CallOptions["state"]
): ClefState {
  // Before ai@7.0.133 the AI SDK passed the state through as given, a string
  // or JSON, rather than as parts.
  if (!Array.isArray(state)) {
    throw new TypeError(
      "Clef needs the AI SDK to pass the state as parts, which ai@7.0.133 and later do. Upgrade ai."
    );
  }
  const values: JSONValue[] = [];
  const images: ClefMedia[] = [];
  const audio: ClefMedia[] = [];
  const videos: ClefMedia[] = [];
  for (const part of state) {
    if (part.type === "text") {
      values.push(part.text);
      continue;
    }
    if (part.type === "json") {
      values.push(part.value);
      continue;
    }
    const kind = part.mediaType.split("/")[0];
    if (kind !== "image" && kind !== "audio" && kind !== "video") {
      throw new TypeError(
        `Clef reads text, JSON, images, audio and video; a ${part.mediaType} file cannot be part of the state.`
      );
    }
    if (part.data.type !== "data") {
      throw new TypeError(
        "Clef takes media inline, not by URL or reference. Pass the bytes, or pass `experimental_download` so the AI SDK fetches them first."
      );
    }
    const base64 = toBase64(part.data.data);
    if (kind === "audio" || kind === "video") {
      // Clef refuses a bare `audio` or `video` but reads the format from the
      // bytes when given `audio/*` or `video/*`.
      const content_type =
        part.mediaType === kind ? `${kind}/*` : part.mediaType;
      (kind === "audio" ? audio : videos).push({ base64, content_type });
      continue;
    }
    // A bare `image` or `image/*` names no subtype, so the bytes decide it.
    const contentType =
      part.mediaType === "image" || part.mediaType === "image/*"
        ? imageMediaTypeOf(base64)
        : part.mediaType;
    if (!IMAGE_TYPES.has(contentType)) {
      throw new TypeError(
        `Clef reads PNG, JPEG and WebP images, not ${contentType}.`
      );
    }
    images.push({ base64, content_type: contentType });
  }
  return {
    audio,
    images,
    state: values.length === 1 ? values[0] : values,
    videos
  };
}

/**
 * Refuses a question without instructions before any request. The AI SDK
 * allows one (a `boolean` needs only a criterion), but Clef requires
 * non-empty instructions on every question and answers a 400 that names the
 * wrong fields, which fallback would repeat on every leg.
 */
function checkQuestions(
  questions: DecisionModelV4CallOptions["questions"]
): void {
  for (const [id, question] of Object.entries(questions)) {
    if (question.instructions == null || question.instructions === "") {
      throw new TypeError(
        `Question "${id}" has no instructions; Clef needs instructions on every question.`
      );
    }
  }
}

/**
 * One AI SDK question as Clef reads it. `boolean` is `noul`, and a `null`
 * criteria the AI SDK allows is left out rather than sent.
 */
function toClefQuestion(
  question: DecisionModelV4Question
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    instructions: question.instructions,
    type: question.type === "boolean" ? "noul" : question.type
  };
  if ("criteria" in question && question.criteria != null) {
    body.criteria = question.criteria;
  }
  return body;
}

/** Builds the run-path body for one decision leg. */
export function buildDecisionRequest(
  modelId: string,
  options: DecisionModelV4CallOptions,
  { state, images, audio, videos }: ClefState
): ModalityRequest {
  const warnings: SharedV4Warning[] = [];
  if (options.maxOutputTokens !== undefined) {
    warnings.push(unsupported("maxOutputTokens"));
  }
  if (options.reasoning !== undefined) {
    warnings.push(unsupported("reasoning"));
  }
  const input: Record<string, unknown> = {
    // `@cf/cloudflare/clef-flash` → `clef-flash`: the variant is a body field.
    model: modelId.slice(modelId.lastIndexOf("/") + 1),
    questions: Object.fromEntries(
      Object.entries(options.questions).map(([id, question]) => [
        id,
        toClefQuestion(question)
      ])
    ),
    state
  };
  if (images.length > 0) input.images = images;
  if (audio.length > 0) input.audio = audio;
  if (videos.length > 0) input.videos = videos;
  return { input, warnings };
}

/** Clef's answers, read into the AI SDK's shape plus what only Clef reports. */
interface ReadAnswers {
  answers: Record<string, DecisionModelV4Answer>;
  /** `confidence` and `legend` per question, when Clef sent them. */
  metadata: Record<string, JSONObject>;
}

/** A probability map Clef sent, or `undefined` when it sent none. */
function probabilitiesOf(value: unknown): Record<string, number> | undefined {
  const map = record(value);
  if (map === undefined) return undefined;
  const entries = Object.entries(map);
  return entries.every(([, probability]) => typeof probability === "number")
    ? Object.fromEntries(entries as [string, number][])
    : undefined;
}

/**
 * Reads Clef's `answers`, throwing a provider error for a question left
 * unanswered, an answer type this provider does not know, or one missing its
 * value. It runs inside the fallback loop, so a leg that answers in a shape we
 * cannot use moves on to the next leg.
 */
function readAnswers(
  answer: ModalityAnswer,
  questions: DecisionModelV4CallOptions["questions"]
): ReadAnswers {
  const fail = (message: string): CloudflareAIError =>
    new CloudflareAIError({
      code: "provider-error",
      data: answer.json,
      isRetryable: false,
      message,
      model: answer.modelId,
      requestBodyValues: answer.input,
      url: answer.url
    });

  const raw = record(record(answer.json)?.answers);
  if (raw === undefined) {
    throw fail("The decision model answered JSON without an `answers` map.");
  }
  // Entries rather than assignment: a question id may be `__proto__`, which
  // assignment would treat as the map's prototype.
  const answers: [string, DecisionModelV4Answer][] = [];
  const metadata: [string, JSONObject][] = [];
  for (const [id, value] of Object.entries(raw)) {
    // The AI SDK wants exactly the questions asked; one not asked is dropped.
    if (!Object.hasOwn(questions, id)) continue;
    const row = record(value) ?? {};
    const type = text(row.type);
    const probabilities = probabilitiesOf(row.probabilities);
    if (type === "noul") {
      const probability = count(row.noul);
      if (probability === undefined) {
        throw fail(`Question "${id}" came back without a \`noul\` value.`);
      }
      answers.push([id, { probability, type: "boolean" }]);
    } else if (type === "choice") {
      const choice = text(row.choice);
      if (choice === undefined) {
        throw fail(`Question "${id}" came back without a \`choice\`.`);
      }
      answers.push([
        id,
        {
          choice,
          type: "choice",
          ...(probabilities === undefined ? {} : { probabilities })
        }
      ]);
    } else if (type === "score") {
      const score = count(row.score);
      if (score === undefined) {
        throw fail(`Question "${id}" came back without a \`score\`.`);
      }
      answers.push([
        id,
        {
          score,
          type: "score",
          ...(probabilities === undefined ? {} : { probabilities })
        }
      ]);
    } else {
      throw fail(
        `Question "${id}" came back with an answer type this provider does not read: ${JSON.stringify(row.type)}.`
      );
    }

    const extra: JSONObject = {};
    const confidence = count(row.confidence);
    if (confidence !== undefined) extra.confidence = confidence;
    const legend = record(row.legend);
    if (legend !== undefined) extra.legend = legend as JSONObject;
    if (Object.keys(extra).length > 0) metadata.push([id, extra]);
  }
  const answered = new Set(answers.map(([id]) => id));
  for (const id of Object.keys(questions)) {
    if (!answered.has(id)) {
      throw fail(`Question "${id}" came back without an answer.`);
    }
  }
  return {
    answers: Object.fromEntries(answers),
    metadata: Object.fromEntries(metadata)
  };
}

/**
 * An `Experimental_DecisionModelV4` over Clef. `experimental_evaluate`, the
 * AI SDK's older name for `experimental_decide`, calls the same `doDecide`
 * from `ai@7.0.128`; before that it called `doEvaluate`, which this model
 * does not have. `splitState` needs `ai@7.0.133`, which passes state as parts.
 */
export class CloudflareDecisionModel
  extends CloudflareModalityModel
  implements DecisionModelV4
{
  readonly supportedQuestionTypes = ["boolean", "choice", "score"] as const;

  constructor(
    modelId: string,
    options: ModelOptions | undefined,
    config: ModalityConfig
  ) {
    super(modelId, options, config);
  }

  async doDecide(
    options: DecisionModelV4CallOptions
  ): Promise<DecisionModelV4Result> {
    checkQuestions(options.questions);
    const state = splitState(options.state);
    const answer = await this.send({
      abortSignal: options.abortSignal,
      build: (modelId) => buildDecisionRequest(modelId, options, state),
      check: (candidate) => {
        readAnswers(candidate, options.questions);
      },
      headers: options.headers,
      providerOptions: options.providerOptions
    });

    const { answers, metadata } = readAnswers(answer, options.questions);
    const usage = record(record(answer.json)?.usage);
    const cloudflare = record(answer.providerMetadata.cloudflare) ?? {};

    return {
      answers,
      providerMetadata: {
        ...answer.providerMetadata,
        cloudflare: { ...(cloudflare as JSONObject), answers: metadata }
      },
      response: {
        body: answer.json,
        headers: answer.headers,
        modelId: answer.modelId,
        timestamp: answer.timestamp
      },
      rounding: CLEF_ROUNDING,
      usage: {
        inputTokens: count(usage?.input_tokens),
        outputTokens: count(usage?.output_tokens)
      },
      warnings: answer.warnings
    };
  }
}
