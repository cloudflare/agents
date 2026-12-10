---
"agents": patch
---

A running task's wake now comes every 10 s instead of 5 s, so a chat turn longer than 50 s no longer re-arms its Durable Object alarm more than 10 times a minute (`RecurringDurableObjectAlarmWarning`).
