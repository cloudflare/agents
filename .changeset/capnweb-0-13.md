---
"agents": patch
---

Accept `capnweb` 0.13 beside 0.12 (the range is now `^0.12.0 || ^0.13.0`), so an app that installs `capnweb@0.13` itself no longer bundles a second copy. See [the `capnweb` transport](https://github.com/cloudflare/agents/blob/main/docs/agents/client-sdk.md#transport).
