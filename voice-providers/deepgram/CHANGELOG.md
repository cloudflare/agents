# @cloudflare/voice-deepgram

## 0.2.2

This release stops Deepgram transcription from losing what people say. An utterance that Deepgram never marked as final was merged into the next turn or lost. It now arrives on its own. You don't need to change anything. To change how long the gap has to be, set the new `utteranceEndMs` option. See [Options](https://github.com/cloudflare/agents/blob/main/voice-providers/deepgram/README.md#options).

### Patch Changes

- [#3555](https://github.com/cloudflare/agents/pull/3555) [`787ee85`](https://github.com/cloudflare/agents/commit/787ee854075daf7c2ead77012f13751115f9fcda) Thanks [@github-actions](https://github.com/apps/github-actions)! - Request `utterance_end_ms` (new `utteranceEndMs` option, default the larger of 1000 and `endpointingMs`, omitted above 5000) and flush buffered finalized segments on `UtteranceEnd`, so utterances that never receive `speech_final` are no longer merged into the next turn or lost. See the [Deepgram provider README](https://github.com/cloudflare/agents/blob/main/voice-providers/deepgram/README.md).

## 0.2.1

### Patch Changes

- [#3554](https://github.com/cloudflare/agents/pull/3554) [`af51d73`](https://github.com/cloudflare/agents/commit/af51d732d66a19959fb1c84710b1f758a401e7bf) Thanks [@github-actions](https://github.com/apps/github-actions)! - Fix `DeepgramSTT` failing to connect on Workers: the WebSocket upgrade now uses an `https://` URL, because `fetch()` rejects `wss://` URLs.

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
