---
"agents": patch
"@cloudflare/ai-chat": patch
"@cloudflare/think": patch
---

Chat turns.

- **Upgrade `agents`, `@cloudflare/ai-chat` and `@cloudflare/think` together.** `agents/chat` is internal support for `@cloudflare/ai-chat` and `@cloudflare/think`, and its exports are not kept between releases: `@cloudflare/ai-chat` and `@cloudflare/think` require `agents` 0.35.0 or later, and an older pairing fails at bundle time with a missing export.
- An agent created on the previous release has its storage migrated in place at its first start on this one, once. See [Upgrading from @cloudflare/ai-chat 0.12](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md#upgrading-from-cloudflareai-chat-012) and [Upgrading Think from 0.24](https://github.com/cloudflare/agents/blob/main/docs/think/index.md#upgrading-from-024).
- Rolling back to the previous release after this one has run is not supported.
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
- A chat turn on an agent that is already running costs less SQL than on the previous release, and the same from 1 to 500 turns: about 60 statements and 56 rows read on `AIChatAgent` (was 99 and 78), about 64 and 54 on `Think` (was 84 and 71); an agent's start with its first turn costs less too.
- Think's Workers and React tests, `AIChatAgent` and the React hooks pass on the current AI SDK 7.x releases (`ai` 7.0.188 and `@ai-sdk/react` 4.0.193 when measured); Think's recorded messenger replays were not run on them. On them think 0.24 leaves a paused `execute` execution `input-available` after an approval or a rejection and fails `chat()` client tools over RPC.
- `AIChatAgent` traces each turn: one `invoke_agent` span for each `onChatMessage` call, with the turn's attributes, and a model call wrapped with `wrapAISDK` nests under it instead of opening its own. See [What an AIChatAgent trace shows](https://github.com/cloudflare/agents/blob/main/docs/agents/observability.md#what-an-aichatagent-trace-shows).
- `AIChatAgent` no longer opens the `clear_previous_chat_state`, `restore_chat_request_context` and `initialize_resumable_stream` spans (their steps are gone), and its turn spans carry no `cloudflare.agents.turn.generation`; `persist_chat_result` covers storing the reply only.
- In `AIChatAgent`, `getCurrentAgent().connection` is read live: a tool still running when the tab that asked closes sees no connection while that tab is gone; 0.12 kept returning the closed one.
- When the tab that asked reconnects under the same id while its turn runs, `getCurrentAgent().connection` in the turn's tools is the tab's new connection; the previous release gave `undefined`.
- `AIChatAgent` sends the other tabs the stored message list a second time when a reply ends, so they hold the reply as it is stored; a turn sends other tabs about twice the bytes it did on the previous release (about 211 KB against 107 KB at 500 messages).
- A client tool that needs approval runs in the page once the user approves, and the reply continues once with its result; the previous release left the call approved and never ran it. `useAgentChat` calls `onToolCall` for an approved call only when its tool is one the page declared in `tools`: an approved tool the page did not declare is taken to be the server's.
