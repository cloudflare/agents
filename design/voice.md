# Voice Pipeline — Design (Experimental)

> **Status: experimental.** The voice API is in `agents/voice` and will break between releases. See `docs/agents/voice.md` for user-facing docs.

How the voice pipeline works and why it is built this way.

## Architecture

### Why WebSocket-native (no SFU)

A voice agent is a 1:1 conversation. The browser has `getUserMedia()` for the mic and Web Audio API for playback. Audio flows as binary WebSocket frames over the connection the Agent already has.

What you give up:

- Multi-participant (does not apply to 1:1)
- WebRTC-grade network resilience (TCP head-of-line blocking on bad networks)
- Tightly coupled echo cancellation (browser AEC via `getUserMedia` constraints still works)

SFU integration is documented as an advanced option in `docs/agents/voice.md`.

## Pipeline stages

**Client-side speech detection (UI only)** — AudioWorklet monitors RMS. `start_of_speech` / `end_of_speech` messages drive local UI state (speaking indicators, audio level). The server ignores these for STT — the model handles turn detection. This makes the client thinner and more portable (mobile, embedded, etc. clients only need mic capture + WebSocket).

**Interrupt handling** — on interrupt, the LLM+TTS pipeline is aborted but the transcriber session stays alive. The model continues receiving audio and will detect the next turn naturally. This is simpler than the old per-utterance model where interrupt required aborting the STT session, clearing buffers, and resetting EOT state.

## Key decisions

### `onTurn` return type: `string | AI SDK fullStream | AsyncIterable<string> | ReadableStream`

Simple responses return a string (one TTS call). Streaming responses return AI SDK `fullStream`, an `AsyncIterable<string>`, or a `ReadableStream` (sentence-chunked TTS). AI SDK `textStream` still works but is deprecated for voice because it omits non-text events that mark speech boundaries. `iterateText()` normalizes supported sources into `AsyncIterable<string>`.

### `AudioConnectionManager`

Shared state manager for both mixins. Owns the `Map`/`Set` instances for audio buffers, streaming STT sessions, and pipeline `AbortController`s. Key invariants:

- `initConnection()` is idempotent — duplicate `start_call` does not wipe buffered audio.
- `clearAudioBuffer()` only operates on existing connections — calling it before `start_call` does not create a phantom entry.
- `cleanup()` aborts everything: pipeline, STT session, audio buffer.
- `isInCall()` checks buffer map membership. This is the authoritative in-call signal.

## Wire protocol

### Protocol versioning

Mismatch logs a warning. Future: server may reject incompatible clients.

## Client-side (`VoiceClient`)

### React hooks

`useVoiceAgent` accepts `enabled?: boolean` as a React lifecycle gate. While disabled, the hook keeps the exposed state in the idle/disconnected shape and does not construct or connect a `VoiceClient`. Enabling the hook creates a client with the current options; disabling it tears down the active client. This keeps credential/bootstrap readiness in the React hook module instead of forcing callers to provide dormant `VoiceTransport` adapters.

## Tradeoffs

- **No hibernation for withVoiceInput** — simpler implementation, but mid-call hibernation loses state. Acceptable for voice input UIs where calls are short.
- **No multi-participant** — WebSocket-only means no SFU-grade multi-party. Fine for 1:1 voice agents.
- **TCP head-of-line blocking** — WebSocket over TCP, not WebRTC. On degraded networks, audio may stall. SFU option exists for critical use cases.
- **MIN_SENTENCE_LENGTH = 10** — balances avoiding false splits on abbreviations ("Dr.", "U.S.") against latency for short responses ("Sure!"). May need tuning.
- **No audio format auto-negotiation** — server always sends its configured format. `preferred_format` is advisory only.
