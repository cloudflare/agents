---
"@cloudflare/voice-elevenlabs": patch
---

`ElevenLabsTTS` now speaks with Eldrin (`6WwXjDDEMyNmFG95zycZ`) by default, because ElevenLabs retires the old default, George (`JBFqnCBsd6RMkjVDRZzb`), on 31 December 2026. If you set `voiceId` to George or another retiring voice, change it yourself, using [ElevenLabs' list of replacements](https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices). ElevenLabs doesn't offer Eldrin through the API on its free plan, so free accounts need to set a `voiceId` they can use. See the [ElevenLabs provider README](https://github.com/cloudflare/agents/blob/main/voice-providers/elevenlabs/README.md#tts-options).
