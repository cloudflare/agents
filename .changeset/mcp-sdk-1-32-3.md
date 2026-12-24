---
"agents": patch
"@cloudflare/codemode": patch
---

Move the exact `@modelcontextprotocol/sdk` peer and dev dependency from 1.32.2 to 1.32.3; with `WorkerTransport` and an `eventStore`, a `Last-Event-ID` issued before the upgrade now gets a 400, so those clients can't replay missed events and need to open a new stream.
