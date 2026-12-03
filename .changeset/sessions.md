---
"agents": minor
---

Sessions.

- Sessions resolves what the model sees from the newest message back: compaction overlays apply at any length, reads cost what they return, and deleting messages keeps overlays applying (#2871). Behaviour changes: `addCompaction()` throws on anchors that can never apply, overlapping hand-written overlays resolve to the one ending later, and reads that start at the root throw past 200,000 visible messages. Existing overlays are carried forward on start. See [Sessions](https://developers.cloudflare.com/agents/api-reference/sessions/#compaction).
- A cold start of a large chat reads far fewer rows: about 20,000 instead of about 55,000 for 5,000 messages, and about 40,000 instead of 260,000 to 390,000 for 50,000.
- Sessions takes an optional `name` (experimental).
- Long compacted chats no longer send raw history, long sessions load, and search handles large messages and long texts (#3056, #3075, #3124, #3084).
- A request no longer fails with "web_search_call was provided without its required reasoning item" (#3090).
