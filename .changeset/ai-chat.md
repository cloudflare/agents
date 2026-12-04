---
"@cloudflare/ai-chat": patch
---

`AIChatAgent` and `useAgentChat`. See [Upgrading from ai-chat 0.12](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md#upgrading-from-cloudflareai-chat-012).

- A turn cut off by a restart is recovered under its request id and ends once; a message queued behind it is answered afterwards.
- Rate-limit, transient and overflow errors are retried without `classifyChatError`; `chatRecovery.stableTimeoutMs` is deprecated.
- A continued reply is one assistant message; while it runs, `this.messages` ends in a user message asking the model to carry on.
- A message sent while a turn runs is stored when its own turn starts, so the transcript reads `U1, A1, U2, A2`.
- A new message sent while a reply waits on a client tool or an approval is answered, with the waiting call failed first.
- `continueLastTurn()` is skipped while the reply waits on a client tool or an approval; recovery no longer calls an overridden one.
- Turns store their messages directly: a `persistMessages` override no longer sees a turn's writes.
- `getCurrentAgent().connection` in a turn is the asking tab while it is connected, and its new connection after a reconnect.
- Each turn is traced as one `invoke_agent` span; three setup spans are gone.
- `useAgentChat`: a Clear while a reply streams no longer leaves the partial reply, and a recovering reply is not reported as `error`.
