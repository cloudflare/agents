# Models

`agents/models/ai-sdk` is Cloudflare's AI SDK provider. It takes two call
forms, through the `AI` binding or
[an account id and API token](#account-id-and-api-token):

```ts
// A string runs on env.AI.run.
ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"); // Workers AI
ai("anthropic/claude-opus-4.8"); // the AI Gateway catalog
ai("dynamic/support"); // a dynamic route on your gateway

// A vendor's own model goes to AI Gateway's provider-native path.
ai(anthropic("claude-opus-4-8"));
```

A string needs no vendor package and no vendor key: AI Gateway's catalog names
the model, picks the provider, converts the request, and bills through Unified
Billing or a key stored on the gateway. A model object keeps the vendor's own
request and parser, so every vendor feature its package supports works.

## The canon, in five lines

1. **A string is Cloudflare's.** `@cf/<author>/<model>` is Workers AI,
   autocompleted from `@cloudflare/workers-types`; `<author>/<model>` is the
   AI Gateway catalog, in the gateway's spelling; `dynamic/<route>` is a
   [dynamic route](#dynamic-routes). All three run on `env.AI.run`, and any
   other string is a `TypeError` naming the three forms.
2. **`ai(model)` is any AI SDK v4 model**, sent to AI Gateway's
   [provider-native path](#model-objects). Its provider builds the request,
   parses the response, and handles its own errors; only the transport is
   ours.
3. **The gateway is an option, not a product.** Caching, logging, metadata,
   timeouts and retries are options on the call; the `default` gateway is
   created for you on first use.
4. **Unified billing means no vendor key.** The gateway holds the credential:
   Cloudflare's, or a key you store on the gateway (BYOK).
5. One factory: `createAI` — text, embeddings, images, speech, transcription,
   reranking and decisions all come off it, and it is a full `ProviderV4`.

## Quick start

Requirements: `ai@^7` and `@ai-sdk/provider@^4.0.22` must both be
resolvable — they are optional peers of `agents`, so install them alongside it.
Add a vendor provider only if you want to pass that vendor's model objects:

```sh
pnpm add ai @ai-sdk/provider
pnpm add @ai-sdk/anthropic   # only for ai(anthropic("…"))
```

```ts
import { createAI } from "agents/models/ai-sdk";
import { generateText } from "ai";

export default {
  async fetch(request: Request, env: Env) {
    // Inside a Worker: keyless, using the AI binding.
    const ai = createAI({ binding: env.AI, id: "default", cacheTtl: 60 });

    const workersAI = await generateText({
      model: ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
      prompt: "Say hello in three words"
    });

    const claude = await generateText({
      model: ai("anthropic/claude-opus-4.8"),
      prompt: "Say hello in three words"
    });

    return Response.json({ workersAI: workersAI.text, claude: claude.text });
  }
};
```

Your `cloudflare.config.ts` needs the binding:

```typescript
export default defineConfig({
  worker: {
    ...worker,
    env: { AI: bindings.ai({ dev: { remote: true } }) }
  }
});
```

Streaming, tools, and structured output are ordinary AI SDK calls, on every
form:

```ts
const result = streamText({
  model: ai("openai/gpt-5.5"),
  prompt: "Write a haiku about durable objects"
});
return result.toTextStreamResponse();
```

Embeddings come from the same provider:

```ts
import { embedMany } from "ai";

const { embeddings } = await embedMany({
  model: ai.embedding("@cf/baai/bge-base-en-v1.5"),
  values: ["hello", "world"]
});
```

### Account id and API token

To use a gateway in another account, or to call from outside a Worker, pass
`accountId` and `apiToken` instead of `binding`:

```ts
const ai = createAI({
  accountId: "27b146402af2103944379f33841b6234",
  apiToken: env.CLOUDFLARE_API_TOKEN,
  gateway: "project-gateway"
});
```

The call forms and options are the same, and the gateway still defaults to
`default`. A string goes to AI Gateway's
[REST API](https://developers.cloudflare.com/ai-gateway/usage/rest-api/)
(`api.cloudflare.com/client/v4/accounts/{accountId}/ai/...`), which runs it on
`/run` as `env.AI.run` does. A model object goes to the provider-native path,
`gateway.ai.cloudflare.com/v1/{accountId}/{gateway}/{provider}/...`, with the
token as `cf-aig-authorization`. The token is sent to those two hosts only.

Create the token with **Workers AI Read** for strings and **AI Gateway Run**
for model objects.

## Registry and default provider

`createAI` returns a full `ProviderV4`, so it drops into both places the AI SDK
resolves a model from a string alone:

```ts
import { createProviderRegistry, generateText } from "ai";

// A registry: `cloudflare:` names this provider.
const registry = createProviderRegistry({ cloudflare: ai });
await generateText({
  model: registry.languageModel("cloudflare:anthropic/claude-opus-4.8"),
  prompt: "Hi"
});

// Or install it globally: bare strings then resolve through this provider.
globalThis.AI_SDK_DEFAULT_PROVIDER = createAI({ binding: env.AI });
await generateText({
  model: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  prompt: "Hi"
});
```

Every modality is on the registry too (`registry.imageModel`,
`registry.textEmbeddingModel`, and so on), because each `ProviderV4` method is
implemented. The default provider is process-wide: set it once, where you build
the Worker's `env`-dependent state.

## Catalog models

A catalog id is `<author>/<model>` in the
[AI Gateway catalog](https://developers.cloudflare.com/ai/models/)'s own
spelling — `anthropic/claude-opus-4.8`, `openai/gpt-5.5`, `cloudflare/auto`. The spelling is the gateway's, not the vendor's:
`anthropic/claude-opus-4.8`, not `claude-opus-4-8`.

The request goes through `env.AI.run(id, body, { gateway, openaiEndpoint })`
to AI Gateway's `/run`. The body is chat completions and the answer comes back
as chat completions, whichever provider served it: `/run` converts to and from
the provider's format. The gateway owns the rest:

- **Credentials.** Unified Billing bills the model to your Cloudflare account,
  so there is no vendor key. A provider key stored on the gateway (BYOK) is
  used instead when one is configured.
- **Providers.** A catalog model can have several providers behind it; `/run`
  picks one and retries across them.
- **Errors.** A failure — an unknown model, an unpaid account, an upstream
  error — comes back as a `CloudflareAIError`, the same type as a Workers AI
  failure.

The request is built as strict OpenAI. `reasoningEffort` travels as
`reasoning_effort`, the output cap as `max_completion_tokens`, and
`chatTemplateKwargs`, which only Workers AI takes, is dropped with a warning.

A streamed answer from a model whose native format is Anthropic Messages (the
Claude models) comes back from `/run` in Anthropic events rather than chat
completions. This provider reads those events as chat completions (text,
reasoning, tool calls, finish reason and usage), so the stream looks the same
whatever model served it. `byokAlias` picks a stored key by alias; it is sent
as `cf-aig-byok-alias`, which `/run` reads.

## Model objects

A vendor's own AI SDK model goes to AI Gateway's **provider-native path**,
unchanged. `ai(model)` clones the model per call and swaps the `fetch` its
provider would have used for one that sends the same request (method,
headers, body) through the binding:

```ts
env.AI.fetch(
  `https://workers-binding.ai/ai-gateway/gateways/${gateway}/anthropic/v1/messages`,
  { method, headers, body } // the vendor's own, plus cf-aig-* gateway headers
);
```

The provider slug and path come from the request URL's host (`api.anthropic.com`
is `anthropic`, `api.openai.com` is `openai`, and so on for every gateway
provider). A host the gateway has no provider for is a `TypeError` naming it.
What comes back is the vendor's own response, parsed by the vendor's own code,
streams included. Your model object is never mutated.

```ts
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";

const anthropic = createAnthropic({ apiKey: "cloudflare" }); // placeholder
const openai = createOpenAI({ apiKey: "cloudflare" });

ai(anthropic("claude-opus-4-8")); // Anthropic Messages, the vendor's own id
ai(openai("gpt-5-mini")); // OpenAI Responses
ai.routed(openai.transcription("whisper-1")); // multipart bodies travel too
```

The vendor's id is the vendor's spelling (`claude-opus-4-8`), because its
package picks capabilities from it. Gateway options travel as `cf-aig-*`
headers. A model whose provider hides its settings (one already wrapped in
middleware, or hand-written) is a `TypeError`; wrap first, then apply
middleware:

```ts
wrapLanguageModel({ model: ai(anthropic("claude-opus-4-8")), middleware });
```

### Unified billing and BYOK

The vendor's credential header (`authorization`, `x-api-key`,
`x-goog-api-key`, `api-key`) is stripped by default, so the gateway supplies
the key: Unified Billing, or a key stored on the gateway. Unified Billing needs
authentication turned on for the gateway.

To use a key you hold yourself, give it to the vendor's provider and set
`vendorKey: "request"`, which forwards the credential instead of stripping it:

```ts
const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY });
const model = ai(anthropic("claude-opus-4-8"), { vendorKey: "request" });
```

`vendorKey` belongs to the model it is set on. A fallback leg does not inherit
it, so a chain can mix a model on your key with one on Unified Billing.

`byokAlias` picks a stored key by alias when the gateway holds several for one
provider, and `zdr` turns Zero Data Retention on (`true`) or off (`false`) for
a Unified Billing request, whatever the gateway's own setting. On a model
object both travel as headers (`cf-aig-byok-alias`, `cf-aig-zdr`). `zdr`
applies to model objects only: `/run` does not read it.

A vendor's own error, such as a bad model id or a rejected parameter, stays the
vendor's, raised by its provider in its own error type. Only the gateway's own
failures, such as no such gateway or an unpaid account, become a
`CloudflareAIError`.

## Dynamic routes

An [AI Gateway dynamic route](https://developers.cloudflare.com/ai-gateway/features/dynamic-routing/)
is called by name, as `dynamic/<route>`. The route configured on the gateway
picks the model (conditions, percentages, rate and budget limits, its own
fallbacks), and the call goes through `env.AI.run` like a Workers AI model:

```ts
const ai = createAI({ binding: env.AI, id: "prod" });

await generateText({ model: ai("dynamic/support"), prompt: "Hi" });
ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
  fallback: ["dynamic/support"]
});
```

The route belongs to a gateway, so set the gateway `id` it was created on. It
answers in the OpenAI chat-completions shape whatever model served it, so the
request is built as strict OpenAI: `chatTemplateKwargs` is dropped with a
warning, because the route may not land on Workers AI. A dynamic route is a
language model only, and the modality methods refuse it, including as a
fallback leg.

If **every target** of a route is Workers AI, opt in per model with
`workersAI: true` (the [pi-ai provider](./models-pi-ai.md) takes the same option):

```ts
const model = ai("dynamic/query-rewrite", {
  workersAI: true,
  reasoningEffort: null
});
await generateText({ model, prompt: "Rewrite this search query: ..." });
```

This applies the generic Workers AI request profile: `chatTemplateKwargs` is
forwarded, and `reasoningEffort: null` becomes
`chat_template_kwargs: { enable_thinking: false }`. You can also set
`chatTemplateKwargs: { enable_thinking: false }` directly. The underlying
model must support turning thinking off; the route name does not reveal
model-family-specific quirks. Do not enable this for mixed-provider routes.

`workersAI` is a model-construction option, not a
`providerOptions.cloudflare` option. It is ignored on non-route ids and is
not inherited by fallback legs. To opt in a fallback route, pass a model
object built with `ai("dynamic/route", { workersAI: true })`. Without the
opt-in, the strict OpenAI behavior is unchanged.

## Other modalities

Images, speech, transcription, reranking and decisions come off the same provider, the
same Workers AI catalog, and the same options. Each has a short name and the
`ProviderV4` alias (`ai.image` / `ai.imageModel`, and so on).

```ts
import { generateImage, generateSpeech, rerank, transcribe } from "ai";

const { image } = await generateImage({
  model: ai.image("@cf/black-forest-labs/flux-1-schnell"),
  prompt: "A cyberpunk lizard"
});

const { audio } = await generateSpeech({
  model: ai.speech("@cf/deepgram/aura-1"),
  text: "Hello from Cloudflare."
});

const { text } = await transcribe({
  model: ai.transcription("@cf/openai/whisper-large-v3-turbo"),
  audio: audio.uint8Array
});

const { rerankedDocuments } = await rerank({
  model: ai.reranking("@cf/baai/bge-reranker-base"),
  documents: ["a cyberpunk lizard", "a rainy Tuesday"],
  query: "Which one is cooler?"
});
```

Bytes stay bytes and base64 stays base64: some models answer with a raw body
(`image/png`, `audio/mpeg`) and some with JSON (`{ image }`, `{ audio }`), the
content type decides, and nothing is converted on the way through. The media
type comes off the bytes rather than the model name — the flux models answer
with JPEG where the others answer with PNG.

Per-call knobs go under `providerOptions.cloudflare`, next to the gateway
options:

| Modality      | Call options used                                        | `providerOptions.cloudflare`                               |
| ------------- | -------------------------------------------------------- | ---------------------------------------------------------- |
| Image         | `prompt`, `n`, `size`, `seed`, `files`, `mask`           | `steps`, `guidance`, `negativePrompt`, `strength`          |
| Speech        | `text`, `voice` → `speaker`, `outputFormat` → `encoding` | —                                                          |
| Transcription | `audio`, `mediaType`                                     | `language`, `task`, `initialPrompt`, `prefix`, `vadFilter` |
| Reranking     | `query`, `documents`, `topN` → `top_k`                   | —                                                          |
| Decision      | `state`, `questions`                                     | —                                                          |

Anything a model cannot take comes back in `warnings` rather than being sent:
`aspectRatio` everywhere, `size`/`seed`/`guidance` on `flux-1-schnell` (which
takes only a prompt and steps), `speed` and `instructions` on every speech
model, and `language` on Aura, which takes its language from the model id
(`@cf/deepgram/aura-2-es`). Object documents are stringified for reranking, with
a `compatibility` warning.

The run path generates one image per call, so `maxImagesPerCall` is 1 and
`generateImage` fans a larger `n` out into parallel calls.

The FLUX.2 models (`@cf/black-forest-labs/flux-2-klein-9b`, `flux-2-klein-4b`
and `flux-2-dev`) take multipart form data rather than JSON, and the provider
sends it as that, straight to Workers AI, so the gateway options do not apply
and a `warnings` entry says so when any are set. They take `size`, `seed` and
`guidance`, `steps` on `flux-2-dev` only (the klein models always run four),
and up to four reference images from the prompt's `images`, which the prompt
can refer to as image 0 to image 3:

```ts
const { image } = await generateImage({
  model: ai.image("@cf/black-forest-labs/flux-2-klein-9b"),
  prompt: { text: "Put the lizard from image 0 in the snow", images: [lizard] },
  size: "1024x768"
});
```

`@cf/deepgram/nova-3` takes its audio as a raw body (`audio: { body,
contentType }`), and the provider sends it as one. Of the transcription options
it takes `language`; the whisper-only ones come back in `warnings`.
`@cf/deepgram/flux` takes websocket connections only, so it throws a
`CloudflareAIError` before any request is made.

### Decisions with Clef

`ai.decision` (alias `ai.decisionModel`) answers typed questions about one
shared state with Clef (`@cf/cloudflare/clef`, `@cf/cloudflare/clef-flash`,
`@cf/cloudflare/clef-2` or `@cf/cloudflare/clef-omni`),
through the AI SDK's `experimental_decide`. It is experimental, as that API
is, and may change in a minor release:

```ts
import { experimental_decide as decide } from "ai";

const { answers } = await decide({
  model: ai.decision("@cf/cloudflare/clef"),
  state: "Checkout has been failing for every customer for the last hour.",
  questions: {
    urgent: { type: "boolean", instructions: "Is this urgent?" },
    team: {
      type: "choice",
      instructions: "Which team should handle it?",
      criteria: { billing: "Payments", technical: "Outages and errors" }
    },
    severity: {
      type: "score",
      instructions: "How severe is the customer impact?",
      criteria: ["None", "Minor", "Major", "Critical"]
    }
  }
});

answers.urgent.probability; // P(yes), sent to Clef as a `noul` question
```

`ai.decision` needs `ai@7.0.133` or later, with `@ai-sdk/provider@4.0.22` or
later. Earlier versions of `ai` pass the state through unconverted, which
throws a `TypeError` here, or lack `experimental_decide` altogether.
`experimental_evaluate`, its older name, calls the same model and needs the same
versions.

Clef answers `boolean`, `choice` and `score` questions, and needs
`instructions` on every one: the AI SDK allows a question without them, but
here it throws before any request. The state is text, JSON, or a list of parts:
text and JSON parts become Clef's `state`, and PNG, JPEG or WebP images,
audio and video go beside it. All four variants take images, Clef 2 up to 32;
only Clef Omni takes audio and video. The model checks its own limits and
rejects a request over them, naming the limit, so a fallback leg that takes
more can still answer. Media goes inline: the AI SDK fetches a file given by
URL first; from `ai@7.0.172` it does so only when you pass
`experimental_download`. A part no Clef variant can read, such as a PDF,
throws before any request, rather than being dropped. Each answer's `confidence` (and, for a score, its `legend`) is in
`providerMetadata.cloudflare.answers`. `maxOutputTokens` and `reasoning` come
back in `warnings`.

## Options

Options can be set in three places. Precedence is per-call > per-model >
provider.

```ts
// Provider-wide
const ai = createAI({ binding: env.AI, id: "prod", metadata: { app: "demo" } });

// Per model
const model = ai("anthropic/claude-opus-4.8", { cacheTtl: 3600 });

// Per call
await generateText({
  model,
  prompt: "hi",
  providerOptions: {
    cloudflare: { skipCache: true, metadata: { userId: "u1" } }
  }
});
```

| Option               | Type                                                  | What it does                                                            |
| -------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
| `id`                 | `string`                                              | Gateway id. Defaults to `"default"`, created on first use.              |
| `gateway`            | `string \| GatewayOptions`                            | The same options nested, if you prefer that spelling.                   |
| `skipCache`          | `boolean`                                             | Bypass the gateway cache for this request.                              |
| `cacheTtl`           | `number`                                              | Cache lifetime in seconds.                                              |
| `cacheKey`           | `string`                                              | Explicit cache key instead of the request-derived one.                  |
| `collectLog`         | `boolean`                                             | Whether the gateway stores the request/response in its log.             |
| `metadata`           | `Record<string, string \| number \| boolean \| null>` | Key/values attached to the gateway log entry.                           |
| `eventId`            | `string`                                              | Correlates several requests into one gateway event.                     |
| `requestTimeoutMs`   | `number`                                              | Upstream request timeout.                                               |
| `retries`            | `{ maxAttempts, retryDelayMs, backoff }`              | Server-side retry policy for the upstream provider call.                |
| `byokAlias`          | `string`                                              | A stored BYOK key, by alias. Catalog models and model objects.          |
| `zdr`                | `boolean`                                             | Zero Data Retention on or off (Unified Billing). Model objects only.    |
| `vendorKey`          | `"gateway" \| "request"`                              | Model objects only: forward the vendor key on the request. Per model.   |
| `fallback`           | `(CloudflareLanguageModelId \| LanguageModelV4)[]`    | Models to try, in order, if the primary fails before producing output.  |
| `headers`            | `Record<string, string>`                              | Extra request headers, merged last.                                     |
| `sessionAffinity`    | `string`                                              | Pin same-key requests to one replica for prefix-cache hits.             |
| `reasoningEffort`    | `"low" \| "medium" \| "high" \| null`                 | Workers AI only: explicit effort; `null` turns reasoning off.           |
| `chatTemplateKwargs` | `Record<string, unknown>`                             | Workers AI only: forwarded verbatim, e.g. `{ enable_thinking: false }`. |

The flat gateway keys are sugar: `{ cacheTtl: 60 }` and
`{ gateway: { cacheTtl: 60 } }` mean the same thing, and both merge with the
layers above and below them (`metadata`, `retries` and `headers` merge field by
field).

`fallback` takes model objects only on language models. On the modality
methods (`ai.embedding`, `ai.image`, `ai.speech`, `ai.transcription`,
`ai.reranking`, `ai.decision`) a leg is a Workers AI id, because those run on the Workers AI
run path, which resolves a leg by id and nothing else.

`reasoningEffort` maps onto `reasoning_effort` for every model, and the AI
SDK's unified `reasoning` call option maps onto it when it is not set.
`chatTemplateKwargs` is a Workers AI setting: a catalog model or a dynamic
route drops it with a warning, unless the route opts in with
`workersAI: true` as described in [Dynamic routes](#dynamic-routes).

### `providerOptions.cloudflare`

Anything in the table above can be passed per call under the `cloudflare` key:

```ts
await generateText({
  model: ai("anthropic/claude-opus-4.8"),
  prompt: "hi",
  providerOptions: {
    cloudflare: { metadata: { userId: "u1" }, skipCache: true, cacheTtl: 300 }
  }
});
```

## Fallback

`fallback` tries each leg in order when the primary fails _before_ producing
any output. That covers a rejected request and also a stream that opens and
then fails before its first output part — an `error` part, an error finish, or
a broken body — in which case the failed leg's preamble is dropped and the
answering leg's stream is delivered in its place. Once a leg has produced
output it is the answer, failures and all: by then the caller already has part
of it. A leg is any model id, or any AI SDK language model:

```ts
const model = ai(anthropic("claude-opus-4-8"), {
  fallback: ["openai/gpt-5.5", "@cf/deepseek-ai/deepseek-v4.1-flash-1017"]
});
```

A model object in a chain is routed like `ai(model)`, through the
provider-native path, so a chain can mix catalog ids, Workers AI and a vendor's
own models.

A leg travels with the chain's gateway options: the chain's `id`, `cacheTtl`
and the rest win over a leg's own, `metadata` merges field by field, and
everything else a leg was built with — its `headers`, its Workers AI knobs —
stays the leg's, and so does its `vendorKey`. A leg written as a string follows the same rule as `ai("…")`:
anything that is not one of the three id forms is the same `TypeError`,
whether it was written on the model or per call under
`providerOptions.cloudflare`.

`providerMetadata.cloudflare.model` reports the model that actually answered.
When every leg fails, the thrown `CloudflareAIError` carries an `attempts`
array of `{ model, error }` and the last error as its `cause`.

This loop runs across models. Within one catalog model, `/run` already retries
across that model's providers, and a [dynamic route](#dynamic-routes) runs its
own fallback on the gateway.

## Stream resume

A streamed answer from AI Gateway's `/run` through the binding (a catalog
model or a dynamic route) carries `cf-aig-run-id`, and the gateway keeps every event of the run.
If the connection drops mid-stream, the provider reconnects through the
binding and replays the run from the last complete event, so the stream you
read continues with nothing lost or repeated. There is nothing to configure:

```ts
const result = streamText({ model: ai("anthropic/claude-opus-4.8"), prompt });
// A dropped connection is resumed; result.textStream just keeps going.
```

The run keeps going on the gateway after the connection is gone, so a resume
continues the same answer rather than starting a new one. It gives up, with a
`CloudflareAIError`, after five drops in one stream or once the gateway no
longer holds the run (a few minutes after it ends). Aborting the call never
resumes. The run id is in `providerMetadata.cloudflare.runId`.

Workers AI `@cf/` streams and model objects on the provider-native path have
no run id, so they are not resumed.

## How Workers AI stays OpenAI-shaped

Every `@cf/...` model answers in the OpenAI chat-completions shape, but the run
path adds a few things of its own: a per-chunk usage on every streamed delta, a
`choices: []` heartbeat, a native `{ response: "", usage }` tail with the
cumulative usage, reasoning under either `reasoning` or `reasoning_content`, and
a handful of per-family limits (one family cannot turn reasoning off, another
rejects `response_format`, one older id rejects `tool_choice: "required"`, one
wants nine-character tool-call ids, one streams its answer labelled as reasoning
once thinking is off).

None of that reaches this provider's parsers. A framework-neutral compat layer
in the package core rewrites a strict OpenAI request into what the model accepts
and normalizes responses and streams back into strict OpenAI chunks, keyed by
model family from live conformance captures. The same layer serves the
[pi-ai provider](./models-pi-ai.md), so both frameworks see one behaviour. Where
a feature had to be dropped or changed, the call's `warnings` say so (for
example `reasoning-off` or `tool-choice-required`). A new Workers AI model that
is conformant needs no entry at all.

## Observability: `providerMetadata.cloudflare`

Every result and every stream `finish` part carries typed gateway metadata, so
you never have to walk response objects looking for a log id:

```ts
const { providerMetadata } = await generateText({
  model: ai("anthropic/claude-opus-4.8"),
  prompt: "hi"
});

providerMetadata?.cloudflare;
// {
//   model: "anthropic/claude-opus-4.8",
//   gateway: "prod",
//   logId: "01M1KZWN069WWNPC18V05NKHSS",
//   eventId: "7bfd3660-9d0f-4bf7-bf9b-fa90b860456f",
//   requestId: "7bfd3660-9d0f-4bf7-bf9b-fa90b860456f",
//   traceId: "2babd9bbb1984dfc90417e513c60a714",
//   cacheStatus: "MISS",
//   step: 0
// }
```

| Field         | Source header         | Notes                                          |
| ------------- | --------------------- | ---------------------------------------------- |
| `model`       | —                     | The leg that answered, after any fallback.     |
| `gateway`     | —                     | The gateway id, when one handled the request.  |
| `provider`    | —                     | The gateway provider slug, for a model object. |
| `logId`       | `cf-aig-log-id`       | Falls back to the binding's last log id.       |
| `eventId`     | `cf-aig-event-id`     | Correlates the requests of one gateway event.  |
| `requestId`   | `cf-aig-request-id`   | The gateway's id for this request.             |
| `traceId`     | `cf-aig-trace-id`     | The trace this request belongs to.             |
| `runId`       | `cf-aig-run-id`       | Present only when the gateway sends one.       |
| `cacheStatus` | `cf-aig-cache-status` | `HIT` / `MISS`.                                |
| `step`        | `cf-aig-step`         | Which step of a gateway route answered.        |

Every field except `model` is optional, and which ones arrive
depends on the path and the call. Read the fields you find rather than assuming
any particular one is there. `response.headers` and `response.modelId` are
populated too.

## Errors

Failures throw `CloudflareAIError`, which extends the AI SDK's `APICallError`,
so `ai`'s built-in retry loop honours `isRetryable` without extra wiring.

```ts
import { CloudflareAIError } from "agents/models/ai-sdk";

try {
  await generateText({
    model: ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    prompt: "hi"
  });
} catch (error) {
  if (error instanceof CloudflareAIError) {
    error.status; // 402
    error.code; // "gateway-error"
    error.logId; // for the gateway log
    error.model; // which model failed
    error.attempts; // every fallback leg, when there was a chain
  }
}
```

`code` is one of `"auth"`, `"rate-limit"`, `"not-found"`, `"bad-request"`,
`"provider-error"`, `"gateway-error"`, `"unknown"`.

On a model object this covers the gateway's own failures; a vendor's own error
is raised by that vendor's provider in its own error type.

## See also

- [Models for pi-ai](./models-pi-ai.md) — the same factory for pi-ai and pi-durable
- [Cloudflare model catalog](https://developers.cloudflare.com/ai/models/)
- [Worker binding methods](https://developers.cloudflare.com/ai-gateway/usage/worker-binding-methods/)
