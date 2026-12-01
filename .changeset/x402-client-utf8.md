---
"agents": patch
---

`withX402Client` no longer lets the `@x402/core` 2.23+ USD cap override `maxPaymentValue` (its default-asset allowlist still applies, including with `@x402/evm` before 2.23), pays an affordable offer listed after an over-cap one, and encodes payment tokens as UTF-8 so tool descriptions outside Latin-1 no longer break payment. The server decodes UTF-8 tokens and older Latin-1 ones.
