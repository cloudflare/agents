# Models for pi-ai

`agents/models/pi-ai` is the [pi-ai](https://github.com/earendil-works/pi/tree/main/packages/ai)
twin of [`agents/models/ai-sdk`](./models.md): the same `createAI` factory, the same options,
the same gateway, returning pi-ai `Model` objects instead of AI SDK ones. Use it with pi-ai's
`stream`/`complete`, with [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable)'s
`Harness`, or with any framework built on a pi-ai `Models` registry.

## The rule

**Workers AI is the catalog Cloudflare keeps up with. Every other vendor is pi-ai's.**

`agents` ships no vendor ids, wire formats, thinking rules or effort tables for any model
that is not `@cf/…`. A third-party model comes from pi-ai's own registry — the package that
tracks that vendor — and `agents` only routes it through AI Gateway. So there are two call
forms:

```ts
import { createAI } from "agents/models/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";

const ai = createAI({ binding: env.AI, id: "prod", cacheTtl: 60 });

ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"); // Workers AI: our catalog, our compat layer
ai(getBuiltinModel("anthropic", "claude-opus-4-8")); // their model, our transport
```

For convenience, pi-ai also ships a generated catalog of the models Cloudflare's gateway
serves, so a `<provider>/<id>` string resolves without importing anything:

```ts
ai("anthropic/claude-opus-4.8"); // the same model, as AI Gateway's catalog names it
ai("openai/gpt-5.4");
ai("google/gemini-4-neon");
```

pi-ai's gateway catalog lists no Google models, so the `google/` ids come from pi-ai's own Google
registry (`@earendil-works/pi-ai/providers/google`), listed under the ids AI Gateway's catalog
serves them by: the Gemini models, with Google's `-preview` suffix dropped as the catalog drops it
(`google/gemini-3.1-pro` is Google's `gemini-3.1-pro-preview`).

Any other string is a `TypeError` that names the way in. There is no prefix guessing here by
design: a model this package cannot name exactly is yours to construct.

1. **Workers AI ids start with `@cf/`.** Everything else is a vendor's, and comes from a
   vendor registry pi-ai maintains.
2. **The gateway is an option, not a product.** Caching, logging, metadata, timeouts and
   retries are options on `createAI`, on the model, or on the call; the `default` gateway is
   created on first use.
3. **No provider keys.** AI Gateway holds the credential — unified billing, or a key you
   store on the gateway (BYOK) — so nothing vendor-shaped needs a secret in your Worker.
4. **The binding, or an account id and token.** Workers AI and catalog models go through
   `env.AI.run`, other model objects through the binding's `fetch` to AI Gateway's
   provider-native path. With [an account id and API token](#account-id-and-api-token) the
   same requests go over HTTP instead.

## Quick start

```typescript
// cloudflare.config.ts
export default defineConfig({
  worker: {
    ...worker,
    env: { AI: bindings.ai({ dev: { remote: true } }) }
  }
});
```

```sh
npm install agents @earendil-works/pi-ai
```

```ts
import { createAI } from "agents/models/pi-ai";

export default {
  async fetch(_request: Request, env: { AI: Ai }) {
    const ai = createAI({ binding: env.AI });
    const reply = await ai.complete(
      ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
      {
        messages: [{ role: "user", content: "Hello", timestamp: Date.now() }]
      }
    );
    // `content` is an array of parts — text, thinking, tool calls.
    const text = reply.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    return Response.json({ text });
  }
};
```

### Account id and API token

To use a gateway in another account, or to call from outside a Worker, pass `accountId` and
`apiToken` instead of `binding`. Everything else is the same, and the gateway still defaults to
`default`:

```ts
const ai = createAI({
  accountId: "27b146402af2103944379f33841b6234",
  apiToken: env.CLOUDFLARE_API_TOKEN,
  gateway: "project-gateway"
});
```

Workers AI and catalog models go to AI Gateway's
[REST API](https://developers.cloudflare.com/ai-gateway/usage/rest-api/), which runs them on
`/run` as `env.AI.run` does. Other model objects go to the provider-native path on
`gateway.ai.cloudflare.com`, with the token as `cf-aig-authorization`. Create the token with
**Workers AI Read** and **AI Gateway Run**; it is sent to those two hosts only.

## Where a model comes from

```ts
// 1. Workers AI — ours.
ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017");

// 2. pi-ai's Cloudflare AI Gateway catalog — a string, resolved by pi, not us.
ai("anthropic/claude-opus-4.8");

// 2b. An AI Gateway dynamic route — the route on the gateway picks the model.
ai("dynamic/support");

// 3. Any pi-ai model object, from any registry you imported.
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
const claude = anthropicProvider()
  .getModels()
  .find((m) => m.id === "claude-opus-4-8")!;
ai(claude);
```

Forms 2 and 3 keep the model's own metadata verbatim — `api`, `compat`, `thinkingLevelMap`,
cost, context window, max tokens. That metadata is why Claude Opus gets
`thinking: { type: "adaptive" }` and GPT-5 gets `reasoning.effort`: the model's author said
so, and this package does not second-guess it. Form 3 never mutates the object you
passed; the options ride on a copy.

A `dynamic/<route>` id runs on `env.AI.run` with the Workers AI wire, under the gateway the
route was created on. It answers in the chat-completions shape whichever model the route
picked, and takes the same metadata defaults and overrides as a Workers AI id.

If **every target** of a route is Workers AI, opt in per model with `workersAI: true`:

```ts
const model = ai("dynamic/query-rewrite", {
  workersAI: true,
  reasoningEffort: null
});
```

This applies the generic Workers AI request profile, so `chatTemplateKwargs` is sent and
`reasoningEffort: null` becomes `chat_template_kwargs: { enable_thinking: false }`. The
underlying model must support turning thinking off; the route name does not reveal
model-family-specific quirks. Do not enable it for mixed-provider routes. It is ignored on
other ids and is not inherited by fallback legs; pass `ai("dynamic/backup", { workersAI: true })`
as the leg to opt one in. Without it, a route keeps the strict OpenAI behaviour.

## Running a model

The instance carries pi-ai's four entry points, so nothing global is registered:

```ts
const model = ai("anthropic/claude-opus-4.8");
const context = {
  messages: [{ role: "user", content: "Hi", timestamp: Date.now() }]
};

const message = await ai.complete(model, context); // AssistantMessage
for await (const event of ai.stream(model, context)) {
  // AssistantMessageEvent: text_delta, thinking_delta, toolcall_*, done, error
}
await ai.completeSimple(model, context, { reasoning: "low" }); // SimpleStreamOptions
ai.streamSimple(model, context, { reasoning: "high", maxTokens: 2048 });
```

### With pi-durable

pi-durable's `Harness` takes a `Models` registry. Register the provider on one and name the
model by id:

```ts
import { Harness } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";

const models = createModels();
models.setProvider(ai.provider);
const harness = await Harness.open(storage, { models, registry }, context);
// a session's model: { provider: "cloudflare", modelId: "anthropic/claude-opus-4.8" }
```

A session stores its model as `{ provider, modelId }`, not as a model object, so use the
`@cf/…` and `<provider>/<id>` forms there. Options given to `ai(model, options)` do not reach a
session; set them on `createAI` instead.

A model stream that is cut off, or that sends nothing for `streamIdleTimeoutMs`, ends in an error
pi-ai's `isRetryableAssistantError()` treats as transient, so the harness retries the turn under
its retry settings rather than failing it.

`ai.streamFn` is `streamSimple`, bound, for frameworks that take a stream function, such as
pi-agent-core's `Agent({ streamFn })`.

### With a pi-ai `Models` registry

```ts
import { createModels } from "@earendil-works/pi-ai/models";

const models = createModels();
models.setProvider(ai.provider); // provider id: "cloudflare"
models.getModel("cloudflare", "anthropic/claude-opus-4.8");
models.streamSimple(ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"), context);
```

The provider's static list is every Workers AI id pi-ai knows plus every `<provider>/<id>` in
its Cloudflare AI Gateway catalog, so `cloudflare/<id>` specifiers resolve. A model object
you pass to `ai(model)` streams whether or not it is on that list.

## Options

Gateway options may be given flat or nested, on any of the three layers:

```ts
const ai = createAI({ binding: env.AI, id: "prod", cacheTtl: 60 });

ai("anthropic/claude-opus-4.8", {
  gateway: { id: "my-gateway" }, // or a string id
  cacheTtl: 3600, // the same keys, flat
  skipCache: false,
  cacheKey: "greeting-v1",
  collectLog: true,
  metadata: { team: "growth" },
  eventId: "turn-17",
  requestTimeoutMs: 30_000,
  retries: { maxAttempts: 3, backoff: "exponential", retryDelayMs: 500 },
  byokAlias: "team-a", // which stored BYOK key, by alias
  fallback: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"], // ids or models, in any mix
  headers: { "x-request-source": "docs" },
  sessionAffinity: "chat-42", // Workers AI prefix-cache routing
  reasoningEffort: "low", // "low" | "medium" | "high" | null
  chatTemplateKwargs: { enable_thinking: false } // Workers AI only
});
```

`reasoningEffort` and `chatTemplateKwargs` are Workers AI settings. On a model object or a
`<slug>/<id>` model they are not sent; the drop is recorded on the message as a
`cloudflare-compat` diagnostic, and the pi `reasoning` level (mapped by the model's own
metadata) is the way to ask a vendor model to think. A string in `fallback` follows the same
rule as `ai(string)`: a `@cf/` id or a registry-known `<slug>/<id>`, never a raw vendor id.

The `@cf/` form also takes pi-ai metadata overrides — `name`, `contextWindow`, `maxTokens`,
`reasoning`, `input`, `cost`, `streamIdleTimeoutMs` — because the Workers AI catalog moves
faster than any generated registry. A model object brings its own; nothing here overrides it.

A pi-ai model is plain data, and these per-model options ride on it under symbol keys, which
`JSON.stringify` and `structuredClone` drop. Routing survives that — a model stored in `Agent`
state and read back still reaches its vendor under the vendor's own id — but the options do
not, so re-apply them with `ai(model, options)` after loading if the model carried any.

Per call, pi-ai's own options map onto the same layers: `headers` are merged last, `metadata`
(scalars) joins the gateway metadata, `sessionId` sets session affinity, and `reasoning` (a pi
thinking level) is remapped through the model's own `thinkingLevelMap` — as far as the wire
can carry it; see [thinking shapes](#thinking-shapes) for the one limit. Precedence is call,
then model, then `createAI` settings.

With a `sessionId`, an Anthropic model whose `baseUrl` is `api.anthropic.com` uses pi-ai's message
threads, and AI Gateway forwards the `thread` field, so later requests send only the new messages.
A thread expires after a few minutes idle; when Anthropic can no longer continue one, pi-ai sends
the whole conversation again as a new thread. To send the whole conversation every time, set `disableContinuation: true` on the call or
`compat.supportsMessageThreads: false` on the model.

## How a request travels

| Model                                   | `api`                  | Through the binding                                           | With an account id and token                                       |
| --------------------------------------- | ---------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------ |
| `@cf/…`, `dynamic/…`                    | `cloudflare-ai`        | `env.AI.run` + Cloudflare's compat layer                      | the REST API + Cloudflare's compat layer                           |
| `anthropic/…` from pi's gateway catalog | `anthropic-messages`   | `env.AI.run` → AI Gateway `/run`, Messages in and out         | the REST API's `/ai/v1/messages` → AI Gateway `/run`               |
| `openai/…` from pi's gateway catalog    | `openai-responses`     | `env.AI.run` → AI Gateway `/run`, Responses in and out        | the REST API's `/ai/v1/responses` → AI Gateway `/run`              |
| `google/…` from pi's Google registry    | `google-generative-ai` | `env.AI.run` → AI Gateway `/run`, Generate Content in and out | the REST API's `/ai/run` as `{ model, input }` → AI Gateway `/run` |
| Any other model object                  | its own `api`          | the binding's `fetch` → AI Gateway's provider-native path     | `gateway.ai.cloudflare.com` → the provider-native path             |

A model from pi's Cloudflare AI Gateway catalog runs on `env.AI.run` under the gateway's
catalog id (`anthropic/claude-opus-4.8`). pi-ai spells Claude ids as Anthropic does
(`claude-opus-4-8`), so `agents` lists and resolves them with the catalog's dot instead. The body is pi-ai's own,
built by pi-ai's converter for the model's `api`, and it is sent in that format: `/run`
converts nothing, so the answer, streams included, is the shape pi-ai's stream processors
read. `/run` picks the provider and bills through Unified Billing or a key stored on the
gateway.

A `google/…` model's body is Google's own Generate Content request, built by pi-ai's Google
implementation, and `/run` takes it as the model's input. Google's format carries each function
call's thought signature, which Gemini 3 and later require back on the next request. Through the
binding, the input asks `/run` to stream, so the answer streams and resumes like the other catalog
models. The REST API's `/ai/run` doesn't stream: with an account id and token, a `google/…` model
gets one whole response in the REST API's envelope, which reaches pi-ai's parser as a stream of one
event.

Any other model object — one from pi's Anthropic, OpenAI, Google or Groq registry, with the
vendor's own id — goes to AI Gateway's **provider-native path** through the binding's `fetch`, with
the provider slug taken from the model's `baseUrl` host. A Google model goes to `google-ai-studio`
as Google's streaming call (`v1beta/models/<id>:streamGenerateContent?alt=sse`). The gateway forwards it to the vendor with
the credential it holds and streams the vendor's own SSE back untouched.

Either way no vendor credential leaves your Worker, and the model's `api`, `provider` and
`id` are never rewritten, so thinking signatures, Gemini's thought signatures and encrypted
reasoning items replay on the next turn.

A tool call another model made has no Gemini thought signature, and Gemini 3 and later refuse a
turn that sends one back without it. So when a turn moves onto such a Gemini model (a fallback
chain's next leg, say), the first call of each of those steps carries Google's documented
placeholder signature instead. The model counts as Gemini 3 or later when pi-ai's
`compat.requiresToolCallId` says so; pi-ai's Google catalog sets it on every Gemini model. A
model object you build yourself without it is judged by its id, so set it to `true` for a Gemini 3
or later id that names no version, such as `gemini-helium`.

The `api` markers in that table are the only ones this package routes, and the table is the
whole list: `cloudflare-ai`, `anthropic-messages`, `openai-responses`, `openai-completions`,
`google-generative-ai`. Check your model's `api` before you pass it — several pi registries
declare something else and are not routable today, among them `mistral`
(`mistral-conversations`), `google-vertex`, `amazon-bedrock`, `azure-openai-responses` and
`openai-codex`.

Workers AI stays on `env.AI.run`. Its departures from strict OpenAI chat completions (native
events, heartbeats, per-delta usage, per-family request quirks) are absorbed by the same
compat layer the [AI SDK provider](./models.md) uses, so the parser only ever sees strict
OpenAI chunks. Anything the layer had to drop is recorded on the message as a
`cloudflare-compat` diagnostic.

An `api` this package cannot route, or a `baseUrl` whose host AI Gateway does not serve, ends
the stream with an `error` event naming it.

### Output limit

Some Workers AI models stop at 256 tokens when a request sets no `maxTokens`: Llama, Mistral,
gpt-oss, Granite and Qwen 2.5. For these, `streamSimple` and `completeSimple` send the model's own
`maxTokens`, fitted into what the input leaves of its context window, as pi-ai does for its own
providers. That covers the Pi harness, which sets no `maxTokens` for a turn or, from Pi 1.12, for a
compaction summary. If the input leaves room for fewer than 256 tokens, they send no cap, because it
would only shorten the reply. Every other model gets no cap and writes up to its own limit. `stream`
and `complete` send only the `maxTokens` you pass.

pi-ai doesn't list every Workers AI model. One it doesn't list is taken to have a 128,000-token
context window and to write up to 8,192 tokens. If its real limits are lower, pass them:
`ai(id, { contextWindow, maxTokens })`.

### Thinking shapes

On the `openai-completions` wire this package builds one thinking shape: OpenAI's
`reasoning_effort`, with the level remapped through the model's own `thinkingLevelMap`, and
only when the model reasons and its `compat` does not say `supportsReasoningEffort: false`.

A model whose `compat.thinkingFormat` is anything else — `deepseek`, `zai`, `openrouter`,
`together`, `ant-ling`, `qwen`, `qwen-chat-template`, `chat-template`, `string-thinking` — has
its reasoning level **dropped**, and the drop recorded on the message as a `cloudflare-compat`
diagnostic. Those shapes are the vendor's, and building them here would mean keeping vendor
wire formats in `agents`, which is the one thing this package does not do: reach such a model
through pi-ai's own provider if you need its thinking shape. The `anthropic-messages` and
`openai-responses` wires build the thinking shape their own model metadata declares.

The `google-generative-ai` wire builds pi-ai's own Gemini thinking config: a `thinkingLevel`
for Gemini 3 and later, mapped through the model's `thinkingLevelMap` (so `xhigh` reaches only a
model that declares it), and a `thinkingBudget` for Gemini 2.5. On `/run` the level is sent in
lowercase, as the catalog documents it. With no level, pi-ai turns thinking off, except on
Gemini 2.5 Pro, which cannot turn it off: that model gets no budget and thinks as much as it
decides to.

## Unified billing and BYOK

Most vendors work with no key at all: the gateway bills them to your Cloudflare account. A
vendor that is not on unified billing answers with its own error until you store a key on the
gateway — Google AI Studio, reached through a routable model, returns `403 unregistered
callers`. That error is the vendor's, surfaced as-is; the gateway's own failures (no such
gateway, an unpaid account) become a `CloudflareAIError`, so fallback and retry treat them the
way they treat Workers AI failures. A model whose `api` is not one of the five routed markers
never gets that far: the stream ends with an `error` event naming the `api`.

`byokAlias` picks a stored key by alias when the gateway holds several for one provider. It is
sent as `cf-aig-byok-alias` on a catalog model and on any other model object. `zdr` turns Zero
Data Retention on or off for a Unified Billing request, and applies to model objects outside
pi's gateway catalog only: `/run` does not read it.

## Observability

Every assistant message carries a `cloudflare` diagnostic with the gateway correlation for its
response:

```ts
const message = await ai.complete(model, context);
const cloudflare = message.diagnostics?.find(
  (d) => d.type === "cloudflare"
)?.details;
// { model, gateway, provider?, specifier?, logId?, eventId?, cacheStatus?,
//   step?, traceId?, runId? }
```

A failed dispatch ends the stream with an `error` event whose message carries a
`cloudflare-error` diagnostic (`status`, `code`, `logId`). `onResponse` fires with the raw status
and headers of every response, as it does in pi-ai: a vendor's error response and the gateway's own
failure included, so a caller can read headers such as `retry-after` off a failed request. It
reports each request the provider sends, once: the reconnects of a [resumed stream](#stream-resume)
continue that request and are not reported again.

## Stream resume

Through the binding, a model from pi's AI Gateway catalog streams from `/run`, which names the run in
`cf-aig-run-id` and keeps its events. If the connection drops, the provider reconnects through
the binding and replays from the last complete event, so the stream continues with nothing lost
or repeated. It gives up after five drops or once the gateway no longer holds the run, and an
abort never resumes. Workers AI streams and models on the provider-native path have no run id
and are not resumed. The run id is on the `cloudflare` diagnostic as `runId`.

## Fallback

```ts
ai(claude, { fallback: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"] });
```

Legs may be Workers AI ids or models, in any mix. They are tried in order: a leg is abandoned
when its stream ends with an `error` before it produced any output, and once a leg has
produced output it is committed to. The message that answers carries a `cloudflare-fallback`
diagnostic listing the abandoned attempts, and `message.model` names the model that actually
answered.

A leg travels with the chain's gateway options — the chain's `id`, `cacheTtl` and the rest win
over a leg's own, and `metadata` merges — as they do in the [AI SDK provider](./models.md). A
leg built as `ai(model, options)` keeps everything else it was built with. A leg named by a
`@cf/` id has no options of its own, so it also inherits the chain's `headers`, session
affinity and Workers AI knobs; it never inherits the chain's model metadata (`name`, `cost`,
`contextWindow`, `maxTokens`, `reasoning`, `input`), which describes the model it was written
on — the leg's usage and cost are its own registry entry's.

## Images

```ts
const images = ai.images("@cf/black-forest-labs/flux-1-schnell", { steps: 8 });
const result = await ai.generateImages(images, {
  input: [{ type: "text", text: "A red bicycle" }]
});
```

Image generation is Workers AI only. The knobs a model takes are the model's:
`flux-1-schnell` takes a prompt and `steps` and nothing else, so `width`,
`height`, `seed`, `guidance` and `negativePrompt` are dropped for it and listed
in a `cloudflare-compat` diagnostic on the result rather than sent and ignored.
The FLUX.2 models (`@cf/black-forest-labs/flux-2-klein-9b`, `flux-2-klein-4b`
and `flux-2-dev`) take `width`, `height`, `seed` and `guidance`, `steps` on
`flux-2-dev` only, and up to four image input parts as reference images. They
take multipart form data, which goes straight to Workers AI, so the gateway
options do not apply to them. Every other model in the catalog takes the full
set.

Workers AI image models are sized in pixels, with `width` and `height`. pi-ai's own
`aspectRatio` and `size` options (`"16:9"`, `"2K"`) have no Workers AI equivalent: pi-ai hands
them to the image service as they are, and Workers AI does not read them. They are dropped and
listed in the same diagnostic.

## Requirements

This subpath needs `@earendil-works/pi-ai` 1.11 or 1.12 (`~1.11.0 || ~1.12.0`), an optional peer of `agents`. `agents`
takes no vendor package as a dependency, optional or otherwise. An unlisted `@cf/` id resolves with default metadata (a
128k context window, 8192 output tokens, zero cost); pass overrides when you know better.

## See also

- [Models for the AI SDK](./models.md) — the same factory for the Vercel AI SDK
- [pi-ai](https://github.com/earendil-works/pi/tree/main/packages/ai) and
  [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable)
