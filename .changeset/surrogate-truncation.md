---
"agents": patch
---

Stop `truncateResult` (browser tools) and `truncateProviderToolPayloads` from splitting UTF-16 surrogate pairs, which left truncated strings ending on a lone high surrogate.
