> **Unmaintained internal design note.** Nobody keeps this up to date. It may be wrong, and may describe things that never shipped or have since been removed. Don't use it to answer how the SDK behaves; use [the docs](https://developers.cloudflare.com/agents/) and the source.

# Sessions

The design record for `agents/sessions`, the durable conversation-history capability shared by `@cloudflare/think`, `@cloudflare/ai-chat`, and plain Lifecycle Objects.

This file records mechanism and trade-offs. The API tutorial is [docs/agents/sessions.md](../docs/agents/sessions.md); the accepted decision is [rfc-sessions.md](./rfc-sessions.md).

## Shape

A `Sessions` instance owns the `cf_agents_session_*` tables in its Durable Object SQLite database. `sessions.session(id)` returns a lightweight cached handle. The default empty ID is the normal one-conversation-per-object path.

Message rows form a tree through `parent_id`. An append without an explicit parent uses the active leaf. Passing an older parent creates a branch. The active leaf is the session's max-`seq` row. Sessions reads that tail (leaf id and next `seq`) once per object lifetime and keeps it in memory, so a linear append writes no counter or registry row. Nothing else is cached: finding the tail means scanning the session's rows, which is worth one read per wake, and every other aggregate is cheap to derive from content-free rows when it is asked for.

Sessions requires no alarm. It works in root Durable Objects and in facets with isolated SQLite. A parent or router object owns the user-facing conversation directory.

Prompt assembly is not part of this capability. Context blocks, frozen prompts, and their providers live in `agents/context` and compose with a session handle. Sessions stores messages; nothing in it knows what a system prompt is.

**Sessions stores messages. It is not a file store.** A message can reference a file without being one. A message rides in one SQLite row, and a message too large for one row is split across continuation rows in the same Durable Object. Splitting never reclaims database space, so a Durable Object's 10 GB ceiling is the real bound on how much one conversation can hold. An application that handles files should keep them in a file store and put a reference in the message. Think does this with its Workspace, which spills to R2 at 1,500,000 bytes.

## Write economics

A row write on Durable Object SQLite costs roughly 1000 times a row read. That ratio is the constraint the schema is built around.

Every table is `WITHOUT ROWID` with a composite primary key. There is one secondary index, `cf_agents_session_messages_by_seq` on `(session_id, seq)`, and an object only gets it once one of its sessions reaches 3,000 rows (see "Finding the newest row"):

- `cf_agents_session_messages`, keyed `(session_id, id)`: `seq`, parent, `type`, role, the first slice of the message JSON, the count of continuation rows, stamped token estimate, timestamp
- `cf_agents_session_message_chunks`, keyed `(session_id, id, idx)`: the remaining slices of a message too large for one row
- `cf_agents_session_compactions`, keyed `(session_id, to_message_id, seq)`: non-destructive summary ranges, keyed by where each ends, with `resume_id`, the row the visible path continues at below it
- `cf_agents_session_attachment_meta`, keyed `hash`: size, media type and chunk count of one payload
- `cf_agents_session_attachment_chunks`, keyed `(hash, idx)`: the payload bytes, in windows of the shared row budget (7.9 MB)
- `cf_agents_session_attachment_refs`, keyed `(session_id, message_id, hash)`: which messages hold a payload alive
- `cf_agents_session_config`, keyed `(session_id, key)`: lifted session configuration
- `cf_agents_session_annotations`: annotations on messages
- `cf_agents_context_blocks`: context blocks
- `cf_agents_session_fts`: FTS5 index, created by the first `search()` on the object

A text append bills exactly one row write on an object that has never searched. `seq` carries ordering and `type` distinguishes row kinds, so neither needs an index to be useful. A continuation row carries its slice and nothing else, so an over-budget message costs exactly one billed row per slice. The old provider maintained secondary indexes that charged every append for queries used far less often.

State is derived, not maintained. The active leaf and the token estimate that gates auto-compaction both fall out of existing rows; there is no maintained aggregate to drift. An unchanged update writes nothing at all — and the guard compares the FULL reassembled content, not just the slice the message row holds.

Message, continuation, and FTS mutations run in one synchronous SQLite transaction. A message and its continuations always commit, are replaced, and are deleted together.

Bulk deletion uses one recursive rewire and one set-based delete. Deleting a linear prefix rewrites only the first surviving boundary child rather than one child per deleted message.

## Finding the newest row

An append attaches to the session's newest row, the one with the highest `seq`, and Sessions keeps it in memory. On the first touch of a session in an isolate, and after any delete, it is found again. Without an index that is a scan of the session's own rows (its key prefix), 2 rows read per stored row: 2,000,001 rows, 0.25-0.4 s deployed, for a 1M-row session.

Once a session holds 3,000 stored rows, Sessions creates `cf_agents_session_messages_by_seq` on `(session_id, seq)` and the lookup reads one row. The number comes from prices. A row written costs about 1,000 rows read, a wake appends about 3 rows, the index adds one write per append and costs about N row writes to build, and a session is assumed to have as many wakes ahead as it has had. The index pays when N > 3 x 1,000. Rows are counted, not read off the newest `seq`, which stays high after retention trims a chat. The newest `seq` is kept as an upper bound on the rows, through appends too, and the session is counted (one `count(*)`) only when that bound reaches 3,000; if it holds fewer, the bound drops to the count. Building the index is best-effort: one that fails (the database near its size limit) leaves the scan in place. An object whose sessions all stay below that never pays a write for an index it doesn't need, which covers most chats. The index is on the table, so once one session reaches 3,000 rows every session in that object pays the extra write per append. Ordering by rowid is not an option: the table is `WITHOUT ROWID`, and as a rowid table the text key would need its own index, which also writes 2 rows per insert.

## History reads

What the model sees is resolved from the leaf. One recursive CTE walks ids, parent ids, roles and token estimates from the leaf towards the root. At each row it probes `(session_id, to_message_id)` for the newest overlay ending there whose `resume_id` is known. If there is one, the walk yields the overlay's summary and continues at `resume_id` (`''` ends the walk at the root). Otherwise it yields the row and continues at its parent. Content never rides the recursion. Nothing below an overlay is read, so a read costs the visible path and not the stored history: a session compacted to 24 messages reads under 300 rows at 500, 10,000 or 100,000 stored rows. No depth bound is needed, because `seq` falls at every step, including the jump: an append needs an existing parent, deletes rewire to an ancestor, and `addCompaction` checks that its start is an ancestor of its end.

The walk ends at the root, at a caller's byte budget (`truncated: true`), or where a newest-first consumer stops. Readers that must start at the root (`getHistory()`, `history()`, `getHistoryRowStats()`) hold one entry per visible message before reading content. That list is bounded at 200,000 entries, about 16 MiB, and past it the read throws an error that says to read newest-first, use `getRecentHistory()`, or compact. It never returns a shorter path. Newest-first reads (`history({ newestFirst: true })`) are point reads: one statement per step reads the row with its content and probes for an overlay, so a tool-call owner lookup three messages back reads a handful of rows.

`getHistoryRowStats()` is the raw stored path: every row on it, rows under an overlay included. Its callers count stored rows (AIChatAgent retention, ThinkHarness `fork`, Think media eviction).

When two overlays end on the same path, the walk applies the one it reaches first, the newest by `seq` at that row. Overlays `compact()` writes always keep the previous start and end later, so this matches the earlier root-first rule for them. Hand-written overlapping ranges can differ: for A = m4..m100 and B = m50..m200, B applies and m4..m49 show.

Sessions then fetches message content in windows bounded by both 50 rows and 4 MiB of stored JSON. In workerd the SQLite allocator shares the isolate's memory budget with the JS heap, so an oversized transient result set surfaces as `SQLITE_NOMEM` rather than as slow I/O. Both bounds exist for that reason.

`history()` releases each content window after yielding it. `historyBatches()` adds a caller-selected batch bound. `getHistory()` deliberately materializes the full path for compatibility callers.

`getRecentHistory(maxBytes)` materializes a suffix of the visible path under an explicit byte budget. An overlay is charged its summary. Each row is charged its FULL stored size — the message row, every continuation row it was split across, and the attachment bytes it re-inflates — so a 12 MB message is charged 12 MB, not the 7.9 MB its first slice occupies. Charging only the message row would let a short transcript of split messages blow the isolate's memory while reporting a tiny budget usage. There is no message-count floor beneath the budget: a floor that admitted rows regardless of size would defeat the bound it sits under. The newest message is always returned. `totalContentBytes` is the size of the visible path. Once the budget stops the read, the walk finishes its current batch and stops, so on a long path the total is the stored size of the part it measured. A walk to the root just to total the bytes would cost a never-compacted 1M-row session a million steps on every cold start.

Reading continuations does not cost the common case anything. The bounded window selects message rows exactly as it always did, and issues one extra query for continuations only for the ids in that window whose `content_chunks` is non-zero. A window with no split messages issues no second query at all.

Loaded-skill restoration in `agents/context` uses the same bounded content windows. It does not issue one message query per assistant row.

## Row chunking

A message is stored as one JSON string. The row budget is `ROW_VALUE_BYTES` from `internal/platform-limits.ts` (7,900,000 bytes), shared with Streams. Event logs and the chat hosts' reply streams cap one event lower, at `REPLAY_ITEM_BYTES` (1,900,000). `ROW_VALUE_BYTES` is 100,000 under `SQLITE_ROW_BYTES` (8,000,000), which leaves room for keys and record overhead. 8,000,000 is the lowest row cap of any runtime the SDK supports: production and workerd 1.20260930 or later hold 8,388,637 bytes, and older local workerd holds less and throws `SQLITE_TOOBIG`. A message under that budget occupies one row with `content_chunks = 0`, which is the overwhelmingly common case and costs one billed row write. A message over it is cut into slices: slice 0 stays in the message row, the rest become continuation rows numbered from 1. A read concatenates them back.

Chunking buys nothing in space, and never claimed to: continuation rows live in the same Durable Object as the message they belong to, inside the same 10 GB. Billing counts rows written, not bytes, so a 5 MB message, which fits in one row, costs the same one billed row as a tiny one. A host that wants bytes to leave the object writes them to a file store; Think's Workspace spills to R2 at 1,500,000 bytes.

There is no size ceiling and therefore no size error: `SessionMessageTooLargeError` does not exist.

## Attachments

A part that declares a non-text media type and carries its bytes inline is stored outside the message. The bytes go to a content-addressed store; the part keeps its shape and its `mediaType`, with the payload field replaced by an `attachment:sha256:<hex>` pointer. A read puts the payload back, so a round trip is exact.

The rule is typed, not sized. An image is extracted whether it is 8 KB or 8 MB, and prose is never extracted at any size. That uniformity is the point: a message's stored shape does not depend on how large an image happened to be, so nothing has to explain why one image is a pointer and another is inline.

This is the opposite of an earlier revision, which extracted payloads only when a row was over budget. That made extraction a rescue mechanism competing with row chunking, and it could not even do the job it existed for — extraction needed an extractable leaf, so a row over budget from bloated metadata or thousands of small parts had nothing to extract and failed. The two mechanisms are now independent and never interact: media leaves by type before the row is measured, and chunking is a size backstop for what remains.

### What it costs, honestly

Keeping media out of the message is not free. A 200 KB image bills four rows — the message, one payload chunk, its metadata, and one reference — where inlining billed one. Payload chunks are 7.9 MB, so a 2 MiB image is one chunk and bills four rows too.

What it buys is that the message row stays a few hundred bytes however large the payload is, which is what makes a byte-budgeted read a real bound and a pointer-mode read cheap. Measured against real transcripts, this is also the difference between Claude Code, whose largest message across 82,902 is 481 KB, and pi, which inlines and reaches 2.64 MB.

Because the row no longer reflects what a read materializes, `SessionRowStat.bytes` charges each message for the payloads it points at, at their inlined size. Without that a byte budget would admit a window that hydrates far larger than it measured.

Content addressing here buys idempotency, not space: a replayed append re-derives the same address and writes nothing. Two messages that happen to carry the same image do share a record, but nothing in the design depends on that being common.

Payload lifetime is derived from reference rows. A message that stops pointing at a payload drops its reference, and the payload is deleted once the last one goes. The reference table has no index on `hash`: it takes a write on every media append, and the reachability check that reads it is a scan of a small table, which is far cheaper than maintaining an index on the write path.

### Splitting on bytes, not characters

SQLite's row limit is a **byte** limit and one character can be up to four bytes, so slices are cut by accumulated UTF-8 byte length. Widths come from the code unit directly (1, 2, or 3 bytes; 4 for a surrogate pair) rather than from encoding a copy.

A surrogate pair moves as a unit, so a boundary can never land between its halves. A lone surrogate is not valid UTF-8 and SQLite may mangle it, which would silently corrupt the round-trip — the one failure this design must not have. `splitContent(s).join("")` equals `s` exactly, and that is asserted over multi-byte and emoji content that straddles a boundary.

### No upper bound, stated

Sessions imposes no maximum message size, and there is no configurable ceiling to add one. That is deliberate: "nothing is ever too large to store" is the property worth having, and a ceiling would put back the failure mode the pointer contract could not avoid.

The consequence is that one very large write can consume a meaningful share of a Durable Object's 10 GB. Bounding untrusted input is the application's job. `appendMessage(msg, { source: "client" })` sanitizes provider metadata and strips reserved metadata keys; it does not limit size, and the docs say so.

Sessions never truncates. That is the point: a storage layer that silently shortens content makes every downstream correctness question unanswerable — a host cannot tell a model's own brevity from storage having eaten the middle of a tool result, and a replayed turn stops being a replay.

## Search

The FTS index exists only on objects that have searched. The first `search()` creates the virtual table and backfills it in SQL from existing valid message JSON; from then on every write maintains it. An object that never searches creates neither the virtual table nor its shadow tables, and pays nothing per append for an index nothing reads.

This replaced a `searchIndexing` option. Think had enabled it to preserve its legacy behaviour, but nothing in Think ever called `search()`, so every Think append was billing a second row for an index only a subclass could read. Building the index on demand keeps `session.search()` working on both hosts at the cost of one backfill on first use, and deletes the option and its error class.

## Compaction

Compaction stores an overlay that replaces a span at read time. Original rows are never deleted, so a branch stays reconstructible.

`createCompactFunction({ summarize, keepRecentTokens })` is the reference implementation and its whole surface. It protects a fixed head, protects a tail by token budget, aligns both boundaries so a tool call is never separated from its result, summarizes the middle, and folds the previous summary in on later passes. Everything else that used to be an option is now either a constant or the caller's job: a host that wants different boundaries writes its own `CompactionFunction`, which is a one-argument function returning a range and a summary.

`addCompaction(summary, from, to)` throws unless both rows exist and `from` is `to` or an ancestor of it. It stores `resume_id = parent(from)` (`''` for a root). `compact()` extends the overlay the branch shows: the new overlay keeps that overlay's start and `resume_id`, so the head the first compaction kept stays visible however many times it runs.

`compact()` hands the compaction function the oldest part of the visible path that fits 4 MiB (one history chunk: a compaction function gets the part in one call, and a summarizer can't use more than a model's context), each message charged 1 KiB on top of its stored bytes. A round always holds at least one message, so a single oldest message over the budget is handed over alone. A round that holds only the oldest part is marked (an internal symbol on the array) with how many newer visible messages it left out and their estimated tokens. `createCompactFunction` counts those toward its recent tail and protects inside the part only what they fall short of `keepRecentTokens` and of its two-message minimum. Protecting the full tail inside the part would, with short messages, cover the whole part, and an auto-compacting session would run the same empty round on every append. Protecting none would leave a session whose last round is partial with fewer recent messages than configured. Each round reads the whole visible path to find its oldest part, about 2.9 rows per visible row, so a session that never compacted pays that once per round. A path that fits is handed whole. A longer one, a session that never compacted, compacts in rounds: each round summarises its oldest part, the overlay ends inside it, and the next round starts from that summary. The read walks from the leaf, measured and outside any transaction, and keeps only the steps it saw last (the oldest) within the budget, so it never holds an id list of the whole path. A session past the 200,000-message root-first bound can still be compacted, which is what that error tells the caller to do.

Deletes keep overlays applying. An overlay whose end row is deleted ends at that row's nearest surviving ancestor, and one whose `resume_id` row is deleted continues at that row's nearest surviving ancestor. An overlay with nothing left between its continuation and its end covers no row and is deleted. The rewire recursion has no depth bound, and ids are bound 20,000 per statement.

`compactAfter(tokenThreshold)` gates on a token estimate summed along the visible walk: stamped per-row estimates, and each overlay as its summary. That is one content-free read per append when a threshold is configured, and it never loads the transcript to decide whether to compact. Model-reported usage remains the authoritative count; the stamped estimate only decides when to look.

Trimming a transcript for a model request is a different concern and lives in `agents/chat` as `truncateOlderMessages`.

## Host mappings

### Think

Think's `ThinkHarness` composes a `Sessions` instance, with the `channel` and `turnMetadata` metadata keys reserved, and a `Streams` instance of its own, and composes context beside them.

Sessions stores settled conversation messages. Streams stores in-flight output and recovery evidence. Neither capability imports the other.

`configureSession(session)` configures compaction on the default handle. `configureContext()` declares prompt blocks, which Think turns into a `ContextBlocks` wired to durable per-agent SQLite: a block with no provider gets storage by label, the frozen prompt is always persisted, and the blocks load during `onStart`. Think subscribes to the Sessions change feed to keep its in-isolate `messages` array coherent.

The handle Think passes to `configureSession` is `ThinkSession`, a forwarding wrapper around the `agents/sessions` handle. It exists so a subclass written against Think 0.17 keeps compiling: the `withContext()` / `withCachedPrompt()` chain is queued and folded into the blocks `configureContext()` returns, the context accessors on the session forward to `this.context`, and `appendMessage` / `getHistory` accept their old positional arguments. It is explicit forwarding rather than a subclass or Proxy because the storage handle keeps its state in `#private` fields. The forwards are deprecated and the wrapper is the one place in Think that knows the old shape.

Row chunking and Think's media eviction are separate concerns and must stay separate. Chunking is storage: a message too large for one row is split and reassembled byte for byte, invisibly and losslessly. Media eviction is a context-window decision owned by Think: aged media is removed from the conversation, visibly and lossily, and preserved as a Workspace file the agent can read back by path.

`mediaEviction` supplies no storage policy at all. `minPartBytes` is Think's context threshold for what leaves the conversation; how Sessions lays a message out in rows is settled by the row budget alone. Eviction reads history with payloads inlined, so it decodes a `data:` URL directly and never has to resolve a pointer itself. Rewriting the message to a marker drops its reference, so the payload is collected — eviction now genuinely reclaims session storage rather than only shortening the context. Its Workspace write, its `[evicted <mediaType>, <bytes> bytes; preserved at <path>]` marker, and its `/attachments/evicted/<id>-<n>.<ext>` paths are unchanged.

Think's startup hydration uses `getRecentHistory(hydrationByteBudget)`, with the budget defaulting to 32 MiB. The budget is a hard ceiling that bounds hydrated memory because row stats charge continuation and attachment bytes; a run of unusually large messages can therefore hydrate fewer than the four messages the model replays at full fidelity, and `getHistory()` still reads the full path.

Think appends a regenerated assistant message under the same user parent, so the prior response remains stored. `getBranches(parentId)` lists alternatives and `getHistory({ leafId })` selects one path.

Reconciliation, current client snapshots, and model assembly still use arrays. Streaming those requires protocol work tracked here rather than hidden inside the replatform.

The primary multi-chat architecture is a directory Durable Object plus one Think Durable Object per conversation, each with its own Sessions capability. Named handles remain available for local namespaces. Facets remain appropriate for subagents and generated-code work with isolated SQLite.

### AIChatAgent

AIChatAgent uses the default handle as a linear chain. It retains its mutable `messages` field, regeneration that stores a new branch and keeps the old reply, `maxPersistedMessages`, v4 conversion, and full-transcript client protocol. There is nothing to configure about storage layout, so `sessionAttachments` is gone; a stored row is exactly what the write returned, so mirroring the change feed into the in-memory cache never costs a re-read.

`messages` is hydrated in `onStart` under `hydrationByteBudget`, not in the constructor, and can be a window of the stored transcript. Retention therefore counts stored rows through `getHistoryRowStats()` rather than the array. `persistMessages` compares each incoming message's JSON against the mirrored array before writing: the array is exactly what storage holds, so an equal string is already stored, and skipping it there is a string compare where letting Sessions discover it would cost a row read and, for media, a base64 decode and SHA-256 of every payload on every turn.

## Migration

Lifecycle startup copies legacy `assistant_messages` and `assistant_compactions` rows in SQL, verifies every source row has a copy holding the same payload, and drops the source. There are no tombstones: a 5 GB history kept twice inside a 10 GB object is its own outage. A source whose rows do not all verify is left in place with a `session:migration:incomplete` event and the schema version is not stamped, so the lift retries on a later start rather than stranding rows. `assistant_sessions` and `assistant_fts` are dropped outright; the registry was derived state and the index is rebuilt on first search. `assistant_config` belongs to Think, which lifts its keys into `think_config` and drops it.

Lifecycle startup also lifts AIChatAgent's pre-Sessions table `cf_ai_chat_agent_messages` (the internal `legacyFlatMessages` option, which names the table and passes AIChatAgent's row parser for old message shapes). It imports one linear chain, oldest first, in windows bounded by rows and bytes, and runs on every start while the table exists, whatever the schema version. The table is dropped only when every row has a copy holding the same payload. A row whose id another message holds, or one that fails to parse, keeps the table with a `session:migration:incomplete` event. A row that becomes readable after a later row was lifted stays in the table: importing it then would fork the chain and hide the rows after it. Once the chat has moved on after a partial lift (the session's newest message is not the last lifted row), no further row is imported: it would become the newest message and hide that history. The rest stay in the table and the event repeats on each start.

Schema version 2 rebuilds `cf_agents_session_compactions` under the same name, keyed by its end, with a nullable `resume_id`. Every row is copied, summaries included, with `resume_id` NULL. On every start, overlays with a NULL `resume_id` get one derived: the parent of the start row, or `''` for a root. That covers rows from before the rebuild and rows an earlier release writes after a rollback. An overlay gets one only when its start and end rows exist and the start is not newer than the end; for the newest pending overlay of each session the start must also be an ancestor of the end. The rest stay NULL and never apply, as they never applied before, and their count is reported in `session:overlays:unresolved` on each start. Nothing is deleted. A released session past 10,001 rows (#2871) gets its overlay back at this point. The table keeps its name and the released columns, so an earlier release deployed over it still reads and writes it, with its own behaviour.

The legacy-table migration is one way. An object that has woken on a Sessions-backed release has an empty conversation if the code is rolled back, because the old tables are gone and old code recreates them empty. Rolling forward again is safe. The changesets say so, and a deploy that needs a rollback path canaries first.

Cross-object moves use `importMessage(message, { parentId, createdAt })`: one historical message written verbatim, split the same way an append is, with no change-feed event. It replaced an internal sync aperture, which existed only because import needed to bypass the write pipeline and is not a general-purpose escape hatch anyone should reach for.

## Trade-offs

SQLite-native storage removes the old Postgres provider option and its duplicate implementation.

The public handle is the set of calls Think and AIChatAgent make, plus `search()` and `compact()` for subclasses. `fork()`, `listSessions()`, `appendMany()`, `stats()`, and a pointer-mode read option were built and then removed before shipping because no host used them; each was a maintained code path, and `stats()` in particular was a cache with invalidation branches in every write. A capability nobody calls is not free, and a directory of conversations belongs to the application object that owns the user, not to the store.

A change-feed listener runs after the row is committed, so a listener that throws is reported through `session:error` and dispatch continues; it cannot turn a durable write into a rejected call. The `append` event is dispatched before any auto-compaction, so a cache mirror always sees the row that triggered a compaction before it sees the `compact` event.

Extracting media costs extra row writes on every media append, in exchange for a message row whose size is independent of its payloads. Text pays nothing: a prose message is one row, exactly as before.

A read of a split message is one extra query, not one per message: the window queries continuations for exactly the ids that have them. A window of ordinary messages issues none.

There is no ceiling and therefore no size error. A host that accepts arbitrary untrusted input has to bound it itself; Sessions will faithfully store whatever it is handed. Bounding what a model SEES is a different concern and lives in `agents/context`, on the read path, where a cap can change without having destroyed the stored bytes.

## Key decisions

- [rfc-sessions.md](./rfc-sessions.md): capability, schema, ownership, and migration decision
- [rfc-user-chat-durable-objects.md](./rfc-user-chat-durable-objects.md): one Durable Object per conversation behind a per-user hub
- [rfc-streams.md](./rfc-streams.md): Lifecycle capability and streamed-read precedent
