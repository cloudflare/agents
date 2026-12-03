---
"agents": patch
"@cloudflare/ai-chat": patch
"@cloudflare/think": patch
---

Chat turns.

- **Upgrade `agents`, `@cloudflare/ai-chat` and `@cloudflare/think` together.** `agents/chat` is internal support for `@cloudflare/ai-chat` and `@cloudflare/think`, and its exports are not kept between releases: `@cloudflare/ai-chat` and `@cloudflare/think` require `agents` 0.35.0 or later, and an older pairing fails at bundle time with a missing export.
- An object upgraded to this release keeps the tables the previous release reads as that release wrote them. What this release settles for an item it took over from them (a parked approval, a keyed action, a submission, a sub-agent run) it settles there too, so after a rollback the previous release does not offer or run it again.
- You can roll back to the previous release and forward again, also a second time: the previous release starts and serves, and its tables are kept until a later release. Limits: the compactions table is rebuilt (the previous release works with it), on an agent created on this release a keyed action that ran can run again if its key reaches the previous release, a fiber started under a key on this release runs once more on the previous release if the same key is used there, on the previous release an idle sub-agent's scheduled tasks wait until that sub-agent is next used, a schedule a sub-agent made on this release does not run on the previous release (it runs once after you roll forward, when its parent agent next runs), after a rollback and roll-forward an idle agent whose only due work is a reply that was cut finishes it the next time it is used, when the user sent a newer message on the previous release during the rollback, a reply `Think` was writing on this release at the rollback is given up, not finished (`onChatError` once; the conversation goes on from the latest exchange), and `AIChatAgent` finishes such a reply and stores it after the newer exchange, and a submission that was running when you upgraded is answered by this release only: after a rollback the previous release reads its status as `carried` and a cancel made there changes nothing, and it is answered once after you roll forward (if you stay on the previous release, submit it again under a new id and a new idempotency key). The full list is under [Rolling back](https://developers.cloudflare.com/agents/harnesses/think/upgrading/#rolling-back).
- A message sent while a turn runs is stored when its own turn starts, so the transcript reads `U1, A1, U2, A2`.
- Waiting messages are dropped only by a clear, and a cancelled or superseded one stays so across a restart (#2928).
- A stop also drops waiting auto-continuations, an `aborted` result carries `reason: "stopped"` or `"interrupted"`, and an `autoContinue` tool result answered just before a restart still continues the reply (#3101, #3142).
- New events: `chat:request:failed`, `chat:stream:stalled`, `chat:continuation:dropped`, and Think's `tool:result`, `tool:approval`, `message:cancel`.
- A tool answer that arrives while a continuation runs schedules the next continuation, which starts one coalesce window after the running reply ends; a stop that drops it reports its own request id.
- A tab that asks to resume right after answering a client tool is told to wait for the continuation, even when the answer is still being stored.
- A resume request that names several requests gets the end of each one that ended, not only the newest, also when the tab is parked on a continuation or offered a pending error.
- A tab that answers a tool call is no longer sent its continuation's end a second time when the continuation ends before the tab acknowledges the offer.
- After a tool answer or an approval, the continuation's chunks reach each tab once, live, the tab that answered included.
- An `AIChatAgent` request whose `onChatMessage` returns no response ends with `outcome: "skipped"`.
- An `AIChatAgent` turn that recovery gives up on reports its end to `onChatResponse` once, with `status: "error"` and the terminal message, after `onExhausted`.
- `AIChatAgent` turns store their messages directly, so a `persistMessages` override no longer sees a turn's writes.
- A request context over the row budget is not kept in memory.
- A tab that reconnects learns how a request ended by naming it in its resume request, as the client does; a tab that names none is told of the newest end only when it was an error.
- A reply that completed is kept as stored, and `Think` leaves the reasoning it ends in out of the model request only; a reply cut off in its reasoning is still removed. See [Reasoning at the end of a reply](https://github.com/cloudflare/agents/blob/main/docs/agents/client-tools-continuation.md#reasoning-at-the-end-of-a-reply).
- A client that reconnects after a reply ended in an error is sent the stored messages, which hold the partial reply, and then the error; the reply's chunks are not replayed.
- Think's Workers and React tests, `AIChatAgent` and the React hooks pass on the current AI SDK 7.x releases (`ai` 7.0.187 and `@ai-sdk/react` 4.0.192 when measured); Think's recorded messenger replays were not run on them. On them think 0.24 leaves a paused `execute` execution `input-available` after an approval or a rejection and fails `chat()` client tools over RPC. One difference is open on them: a tab that loses its connection a second time while a recovered reply streams shows that reply as two messages until it ends; on the previous release Think showed the same and `AIChatAgent` ended the tab in an error.
