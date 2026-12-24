---
"agents": patch
---

Pi tracing now records a thrown tool's error text as its `execute_tool` span's status message when `errors` allows it. pi puts a throw's text in the result's error `diagnostics`, which the tracer didn't read, and the task's generic `Tool <name> threw` status replaced the message.
