---
"agents": patch
"@cloudflare/think": patch
---

Think: a model call that fails for good, overflows its context past recovery, or whose retry `onChatRecovery` declines, now tells the tab, live and on a later resume, what `onChatError` returned, instead of the provider's own error text.
