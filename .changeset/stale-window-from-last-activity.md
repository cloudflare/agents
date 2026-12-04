---
"@cloudflare/think": patch
"agents": patch
---

A submission whose turn was still working when a restart cut it is continued, however long ago the turn started: `submissionRecoveryStaleMs` now runs from the turn's last activity, not from its start.
