---
"agents": patch
"@cloudflare/ai-chat": patch
"@cloudflare/think": patch
---

Chat turns.

- **Upgrade `agents`, `@cloudflare/ai-chat` and `@cloudflare/think` together.** `@cloudflare/ai-chat` and `@cloudflare/think` require `agents` 0.35.0 or later. Released `@cloudflare/ai-chat` 0.12.x and `@cloudflare/think` 0.24.x can't run a turn on this `agents`, so `agents/chat` no longer keeps exports for them. `TurnQueue`, `SubmitConcurrencyController`, `AbortRegistry`, `ResumableStream`, `ContinuationState`, `AutoContinuationController`, `buildInClauseStrings`, `enforceRowSizeLimit`, `byteLength`, `KV_DELETE_MAX_KEYS`, `MAX_BOUND_PARAMS` and `isPlatformFailure` are removed, and an old pairing fails at bundle time with a missing export.
- A message sent while a turn runs is stored when its own turn starts, so the transcript reads `U1, A1, U2, A2`.
- Waiting messages are dropped only by a clear, and a cancelled or superseded one stays so across a restart (#2928).
- A stop also drops waiting auto-continuations, an `aborted` result carries `reason: "stopped"` or `"interrupted"`, and an `autoContinue` tool result answered just before a restart still continues the reply (#3101, #3142).
- New events: `chat:request:failed`, `chat:stream:stalled`, `chat:continuation:dropped`, and Think's `tool:result`, `tool:approval`, `message:cancel`.
- A tool answer that arrives while a continuation runs now schedules the next continuation, which starts one coalesce window after the running reply ends; a stop that drops it reports its own request id instead of `null`.
- A tab that asks to resume right after answering a client tool is told to wait for the continuation, even when the answer is still being stored; it used to be told there was nothing to resume.
- A resume request that names several requests gets the end of each one that ended, not only the newest, also when the tab is parked on a continuation or offered a pending error.
- After a tool answer or an approval, the continuation's chunks reach each tab once, live; the tab that answered is no longer also sent a replay of them.
- An `AIChatAgent` request whose `onChatMessage` returns no response ends with `outcome: "skipped"`.
- A clear keeps nothing of an `AIChatAgent` turn it reaches, and a request that was still waiting ends with `outcome: "skipped"`.
- An `AIChatAgent` turn that recovery gives up on reports its end to `onChatResponse` once, with `status: "error"` and the terminal message, after `onExhausted`.
- `AIChatAgent` turns store their messages directly, so a `persistMessages` override no longer sees a turn's writes.
- A request context over the row budget is no longer kept in memory.
- A tab that reconnects learns how a request ended by naming it in its resume request, as the client does; a tab that names none is told of the newest end only when it was an error.
- A reply that completed is kept as stored, and `Think` leaves the reasoning it ends in out of the model request only; a reply cut off in its reasoning is still removed. See [Reasoning at the end of a reply](https://github.com/cloudflare/agents/blob/main/docs/agents/client-tools-continuation.md#reasoning-at-the-end-of-a-reply).
