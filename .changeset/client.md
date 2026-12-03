---
"agents": patch
"@cloudflare/ai-chat": patch
---

Clients.

- `useAgent` and `AgentClient` wait up to 15 s for the handshake (was 4 s) and spread their reconnects.
- A tab joining a running reply gets live chunks, and each request's end once, also after a stop or reconnect (#2703, #3068, #3074, #3135, #3064).
- A request's end is sent once to a socket, and a tab that asks to resume a request whose end it already has is told there is nothing to resume.
- A tab that opens a sub-agent's chat while a reply streams no longer shows a chunk of the reply as a second message.
- After a reconnect, `useAgentChat` shows an accepted turn as busy, and Stop cancels it (#2741).
- A client reconnecting to a sub-agent before its old socket closed gets frames (#2709).
- After a sub-agent's reply is recovered from an interruption, the chat shown in a tab that stayed connected to it matches the stored reply without a reload.
- While a reply is recovered after the connection dropped, `useAgentChat` no longer reports the `error` status or calls `onError`; it reports them only if the reply cannot be resumed.
- A sub-agent's `connection.setState()` is no longer undone by the next message on the same connection.
- While a reply is recovered after an interruption, `useAgentChat` shows it as one message while it streams; with current AI SDK versions it showed a second message until the reply ended.
- When a reply's stream is cut, the chat transport ends it with a `TypeError` whose message starts with the text it used before (`WebSocket closed mid-stream`); it ended it with an error part carrying exactly that text, which the AI SDK reported as an `Error`. Code that matches on the start of the message keeps working.
