# @cloudflare/voice-telnyx

## 0.2.1

### Patch Changes

- [#4014](https://github.com/cloudflare/agents/pull/4014) [`3bbf23d`](https://github.com/cloudflare/agents/commit/3bbf23dcc48b2fc21a137d6b0c470f97eb06b7f0) Thanks [@ben-reitz](https://github.com/ben-reitz)! - Error messages, doc comments and READMEs now describe bindings in `cloudflare.config.ts` and commands from the `cf` CLI instead of `wrangler.jsonc` and Wrangler. See [Configuration](https://github.com/cloudflare/agents/blob/main/docs/agents/configuration.md).

## 0.2.0

### Minor Changes

- [#2225](https://github.com/cloudflare/agents/pull/2225) [`8c8f86d`](https://github.com/cloudflare/agents/commit/8c8f86d84f99397fde06431d78ed1f9a82eda85d) Thanks [@cjol](https://github.com/cjol)! - Use the canonical Voice contracts and error helpers from `agents/voice`.
  Provider package names and exports are unchanged.

## 0.1.0

### Minor Changes

- [#2157](https://github.com/cloudflare/agents/pull/2157) [`f08ee06`](https://github.com/cloudflare/agents/commit/f08ee06fd610756de0d8abf539dfe9b746bdd7c5) Thanks [@cjol](https://github.com/cjol)! - Improve voice lifecycle accuracy, diagnostics, and per-turn timing visibility.

  - Clear stale interim transcripts when calls start, end, disconnect, close, or fail during startup.
  - Emit `speaking` only when the first server audio chunk is sent.
  - Add structured, content-free browser diagnostics and structured Worker error logging without reading arbitrary provider response bodies.
  - Report transcriber startup and runtime failures through `onFatalError`, structured client errors, and reliable call cleanup.
  - Preserve model finish reasons and distinguish no-output, output-limit, content-filtered, and model-error completions.
  - Add stable typed per-turn timing summaries for speech, text, terminal outcomes, model streaming, reasoning exposed by the model stream, and overlapping TTS work through `VoiceClient` and the React hooks.
  - Keep the existing four-field metrics wire shape compatible while making no-audio and streamed TTS accounting consistent.
  - Update the bundled voice providers to propagate lifecycle failures and log errors consistently.

## 0.0.2

### Patch Changes

- [#1461](https://github.com/cloudflare/agents/pull/1461) [`d44f59a`](https://github.com/cloudflare/agents/commit/d44f59adac2d7d97602d60a255bc731e794d3656) Thanks [@whoiskatrin](https://github.com/whoiskatrin)! - Release the Telnyx voice provider package with STT, TTS, and browser telephony support for Cloudflare Agents voice pipelines.
