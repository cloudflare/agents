---
"@cloudflare/think": patch
"agents": patch
---

In Think (and `ThinkHarness`), a model response that is cut off (its stream ends with no finish signal, no error and no abort) is recovered as an interruption instead of settling the turn as completed. This needs a model client that reports the cut: the current `@ai-sdk/openai` 4 and `createAI` from `agents/models/ai-sdk` do (other clients that end a cut stream with finish reason `interrupted`, or a raw reason `stream-truncated`, are recovered the same way); with AI SDK 6 provider packages it is unchanged.
