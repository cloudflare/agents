---
"agents": patch
"@cloudflare/ai-chat": patch
"@cloudflare/think": patch
---

Stored chat messages.

- A new message sent while a reply waits on a client tool or an approval is answered: the pending call is failed first (`chat:transcript:repaired`). On ai-chat 0.12 that message's turn ended in an error with no reply.
- `continueLastTurn()` while the latest reply waits on a client tool or an approval is skipped (`reason: "awaiting-client"`) and leaves the call waiting. Before, it called the model again and the waiting call ended as an error.
- Stored parts keep metadata, file names and steering messages, and a finished streaming tool stays in later turns (#3143, #3145).
- A repeated tool result is a no-op, an early approval keeps the final input, and a failed store reaches `onChatResponse` as `error` (#2981).
- With `maxPersistedMessages`, a tab that still shows messages the limit removed no longer brings them back when it sends its next message.
