---
"@cloudflare/think": patch
"agents": patch
---

In Think (and `ThinkHarness`), a model response that is cut off (its stream ends with no finish signal, no error and no abort) is recovered as an interruption instead of settling the turn as completed. This needs a model client that reports the cut: the current AI SDK 7 provider packages, `createAI` from `agents/models/ai-sdk` and `workers-ai-provider` 4 do; with AI SDK 6 provider packages it is unchanged.
