---
"agents": patch
---

Fix `truncateOlderMessages()` and `truncateOlderToolResults()` splitting UTF-16 surrogate pairs, which left lone surrogates in truncated text.
