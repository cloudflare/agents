---
"agents": patch
---

`agents/models/pi-ai`: replies from Workers AI's Llama, Mistral, gpt-oss, Granite and Qwen 2.5 models no longer stop at 256 tokens when `streamSimple` or the Pi harness sets no `maxTokens`. See [Models for pi-ai](https://github.com/cloudflare/agents/blob/main/docs/agents/models-pi-ai.md#output-limit).
