---
"agents": patch
---

`withX402Client` no longer lets `@x402/core` 2.23+ default spend controls override `maxPaymentValue`, and payment tokens are encoded as UTF-8 so tool descriptions outside Latin-1 no longer break payment. The server decodes tokens as UTF-8 too.
