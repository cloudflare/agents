# Sessions

The design record for `agents/sessions`, the durable conversation-history capability shared by `@cloudflare/think`, `@cloudflare/ai-chat`, and plain Lifecycle Objects.

This file records mechanism and trade-offs. The API tutorial is [docs/agents/sessions.md](../docs/agents/sessions.md); the accepted decision is [rfc-sessions.md](./rfc-sessions.md).

## Shape

Sessions requires no alarm. It works in root Durable Objects and in facets with isolated SQLite. A parent or router object owns the user-facing conversation directory.

Prompt assembly is not part of this capability. Context blocks, frozen prompts, and their providers live in `agents/context` and compose with a session handle. Sessions stores messages; nothing in it knows what a system prompt is.

**Sessions stores messages. It is not a file store.** A message can reference a file without being one. A message rides in one SQLite row, and a message too large for one row is split across continuation rows in the same Durable Object. Splitting never reclaims database space, so a Durable Object's 10 GB ceiling is the real bound on how much one conversation can hold. An application that handles files should keep them in a file store and put a reference in the message.

## Write economics

A row write on Durable Object SQLite costs roughly 1000 times a row read. That ratio is the constraint the schema is built around.

## Finding the newest row

Once a session holds 3,000 stored rows, Sessions creates `cf_agents_session_messages_by_seq` on `(session_id, seq)` and the lookup reads one row. The number comes from prices. A row written costs about 1,000 rows read, a wake appends about 3 rows, the index adds one write per append and costs about N row writes to build, and a session is assumed to have as many wakes ahead as it has had. The index pays when N > 3 x 1,000. Rows are counted, not read off the newest `seq`, which stays high after retention trims a chat. The newest `seq` is kept as an upper bound on the rows, through appends too, and the session is counted (one `count(*)`) only when that bound reaches 3,000; if it holds fewer, the bound drops to the count. Building the index is best-effort: one that fails (the database near its size limit) leaves the scan in place. An object whose sessions all stay below that never pays a write for an index it doesn't need, which covers most chats. The index is on the table, so once one session reaches 3,000 rows every session in that object pays the extra write per append. Ordering by rowid is not an option: the table is `WITHOUT ROWID`, and as a rowid table the text key would need its own index, which also writes 2 rows per insert.

## Attachments

A part that declares a non-text media type and carries its bytes inline is stored outside the message. The bytes go to a content-addressed store; the part keeps its shape and its `mediaType`, with the payload field replaced by an `attachment:sha256:<hex>` pointer. A read puts the payload back, so a round trip is exact.

### What it costs, honestly

What it buys is that the message row stays a few hundred bytes however large the payload is, which is what makes a byte-budgeted read a real bound and a pointer-mode read cheap. Measured against real transcripts, this is also the difference between Claude Code, whose largest message across 82,902 is 481 KB, and pi, which inlines and reaches 2.64 MB.

### No upper bound, stated

Sessions imposes no maximum message size, and there is no configurable ceiling to add one. That is deliberate: "nothing is ever too large to store" is the property worth having, and a ceiling would put back the failure mode the pointer contract could not avoid.

The consequence is that one very large write can consume a meaningful share of a Durable Object's 10 GB. Bounding untrusted input is the application's job. `appendMessage(msg, { source: "client" })` sanitizes provider metadata and strips reserved metadata keys; it does not limit size, and the docs say so.

Sessions never truncates. That is the point: a storage layer that silently shortens content makes every downstream correctness question unanswerable — a host cannot tell a model's own brevity from storage having eaten the middle of a tool result, and a replayed turn stops being a replay.

## Host mappings

### Think

Row chunking and Think's media eviction are separate concerns and must stay separate. Chunking is storage: a message too large for one row is split and reassembled byte for byte, invisibly and losslessly. Media eviction is a context-window decision owned by Think: aged media is removed from the conversation, visibly and lossily, and preserved as a Workspace file the agent can read back by path.

Reconciliation, current client snapshots, and model assembly still use arrays. Streaming those requires protocol work tracked here rather than hidden inside the replatform.

## Migration

The legacy-table migration is one way. An object that has woken on a Sessions-backed release has an empty conversation if the code is rolled back, because the old tables are gone and old code recreates them empty. Rolling forward again is safe. The changesets say so, and a deploy that needs a rollback path canaries first.

## Trade-offs

SQLite-native storage removes the old Postgres provider option and its duplicate implementation.

The public handle is the set of calls Think and AIChatAgent make, plus `search()` and `compact()` for subclasses. `fork()`, `listSessions()`, `appendMany()`, `stats()`, and a pointer-mode read option were built and then removed before shipping because no host used them; each was a maintained code path, and `stats()` in particular was a cache with invalidation branches in every write. A capability nobody calls is not free, and a directory of conversations belongs to the application object that owns the user, not to the store.

A change-feed listener runs after the row is committed, so a listener that throws is reported through `session:error` and dispatch continues; it cannot turn a durable write into a rejected call. The `append` event is dispatched before any auto-compaction, so a cache mirror always sees the row that triggered a compaction before it sees the `compact` event.

Extracting media costs extra row writes on every media append, in exchange for a message row whose size is independent of its payloads. Text pays nothing: a prose message is one row, exactly as before.

A read of a split message is one extra query, not one per message: the window queries continuations for exactly the ids that have them. A window of ordinary messages issues none.

There is no ceiling and therefore no size error. A host that accepts arbitrary untrusted input has to bound it itself; Sessions will faithfully store whatever it is handed. Bounding what a model SEES is a different concern and lives in `agents/context`, on the read path, where a cap can change without having destroyed the stored bytes.

## Key decisions

- [rfc-sessions.md](./rfc-sessions.md): capability, schema, ownership, and migration decision
- [rfc-user-chat-durable-objects.md](./rfc-user-chat-durable-objects.md): one Durable Object per conversation behind a per-user hub (supersedes the rejected [rfc-think-multi-session.md](./rfc-think-multi-session.md))
- [rfc-streams.md](./rfc-streams.md): Lifecycle capability and streamed-read precedent
