---
"agents": minor
---

`createAI` adds experimental `ai.decision()` for Clef (`@cf/cloudflare/clef`, `@cf/cloudflare/clef-flash`) with the AI SDK's `experimental_decide`. See [Decisions with Clef](https://github.com/cloudflare/agents/blob/main/docs/agents/models.md#decisions-with-clef). The optional `@ai-sdk/provider` peer range is now `^4.0.22`, because the `agents/models/ai-sdk` types name `Experimental_DecisionModelV4`.
