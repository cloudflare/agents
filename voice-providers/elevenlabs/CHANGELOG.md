# @cloudflare/voice-elevenlabs

## 0.2.1

`ElevenLabsTTS` has a new default voice. ElevenLabs retires the old one, George, on 31 December 2026, so if you don't set `voiceId`, your agent now speaks with Eldrin and will sound different.

### Upgrading

1. **On ElevenLabs' free plan, set a `voiceId`** your account can use through the API. Eldrin needs a paid plan.
2. **If you set `voiceId` to George (`JBFqnCBsd6RMkjVDRZzb`) or another retiring voice, change it.** The package doesn't do it for you. [ElevenLabs lists a replacement for each one](https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices).
3. **To choose your own voice,** pass `voiceId` to `ElevenLabsTTS`. Eldrin's is `6WwXjDDEMyNmFG95zycZ`. See [TTS options](https://github.com/cloudflare/agents/blob/main/voice-providers/elevenlabs/README.md#tts-options).

### Patch Changes

- [#4185](https://github.com/cloudflare/agents/pull/4185) [`6d23a4d`](https://github.com/cloudflare/agents/commit/6d23a4dfffb3a1f105a1bc48215a1d5b59fec0bd) Thanks [@ben-reitz](https://github.com/ben-reitz)! - `ElevenLabsTTS` now speaks with Eldrin (`6WwXjDDEMyNmFG95zycZ`) by default, because ElevenLabs retires the old default, George (`JBFqnCBsd6RMkjVDRZzb`), on 31 December 2026. If you set `voiceId` to George or another retiring voice, change it yourself, using [ElevenLabs' list of replacements](https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices). ElevenLabs doesn't offer Eldrin through the API on its free plan, so free accounts need to set a `voiceId` they can use. See the [ElevenLabs provider README](https://github.com/cloudflare/agents/blob/main/voice-providers/elevenlabs/README.md#tts-options).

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

- [#1912](https://github.com/cloudflare/agents/pull/1912) [`219d59b`](https://github.com/cloudflare/agents/commit/219d59b8524868a9e258ebc3c437618b25e739a1) Thanks [@cjol](https://github.com/cjol)! - Add AssemblyAI and ElevenLabs streaming STT providers for the voice pipeline.
