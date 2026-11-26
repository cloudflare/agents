---
"agents": patch
---

`agents/models/pi-ai` image generation lists pi-ai's `aspectRatio` and `size` options, which Workers AI image models do not take, in its `cloudflare-compat` diagnostic instead of dropping them silently. See [Images](https://github.com/cloudflare/agents/blob/main/docs/agents/models-pi-ai.md#images).
