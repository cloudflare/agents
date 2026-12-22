# Event logs

**Internal.** Not a public API. Nothing new from the slim-hosts work is exposed to apps until it has shipped inside `Think` and `AIChatAgent` for a release and is shown correct ([rfc-slim-hosts.md](./rfc-slim-hosts.md#exposure)). Sibling packages import it from `agents/internal`.

How the WebSockets capability numbers, stores, and replays outbound events. Code: `packages/agents/src/websockets/event-log.ts`, `event-log-protocol.ts`, `packages/agents/src/event-log-client.ts`.

## How it works

### Storage: a stream

A buffered write goes into a new block: one INSERT per flush, no read, and no rewrite of an earlier block (an UPDATE that grew a 256 KB block cost 160-480 ms of CPU per 2,000 publishes on a deployment). A flush that would pass the row limit is split into several blocks, written in one transaction. The sync aperture is one object per `Streams`, built on first use. The open block of a buffered stream is kept in memory after the first read. An event is serialized once: the live frame and the stored chunk are the same text.

## Guarantees

- **Durable:** every `publish` before its frame leaves; batched events at their write; the epoch; trimming; which logs each connection follows.
- **In memory, lost in a crash:** a batch's unwritten events (at most `maxEvents - 1`, at most `maxDelayMs` old); the cached open block and totals (read again on first use).
- **Client memory:** the cursor and the state built on it. A page reload starts with a resync.
- **Delivery:** in `seq` order, at least once across reconnects. No per-client cursor or acknowledgement on the server. The client drops events at or before its cursor.
- **Snapshot:** `snapshot(connection)` runs in the same synchronous block that reads the head, so the snapshot and the resync's `seq` agree, provided the producer changes the state and publishes in one synchronous block.

## Key decisions

- **A Streams stream, not tables of its own** (one-log). Its first version had two tables with their own batching, trimming, epoch and crash gap. Streams now has buffered appends, head trim and the crash hole, so one chunk store serves both, and a later chat log can be a view over a turn's stream without writing a chunk twice.
- **A hole, not a gap row.** The first version marked every row written while a batch was open (`open_until`) and wrote a gap row on the next start. The hole needs neither: the next isolate skips `maxEvents + 1` seqs, and a cursor in a hole resyncs.
- **Cap, not split.** An event larger than one row is refused before it gets a `seq`. Splitting would let a reader see half an event and makes replay reassemble rows. Producers with huge values cut them at their own level (chat already truncates tool outputs for persistence).
- **Subscriptions are frames, not URL parameters.** A connection follows several logs and can start or stop following without reconnecting.
- **The client resyncs on the first subscription.** A client with no state has nothing to apply events to, so it always starts from the snapshot.
- **A synchronous snapshot.** An async snapshot would let events land between the snapshot and the head, and the client would apply some twice. Durable Object SQLite reads are synchronous, so the restriction costs nothing for state the object holds.

## Tradeoffs

- Every live event reads each connection's attachment to check its subscriptions. Cheap for a handful of connections per object; a cache would help an object with hundreds.
- A crashed batch costs clients that saw its tail a full resync, even when nothing was in fact lost.
- Retention waits for an eighth of slack and deletes whole blocks, so a log can hold up to an eighth more than its limits plus one flush (125 extra one-event rows at a 1,000-event limit).
- Retention runs only for declared logs. Rows of a log a deploy stopped declaring stay in the tables until something deletes them.
- The followed log names live in the connection's hibernation attachment beside user state, which the runtime caps at 2 KB. Keep log names short; a connection following many long-named logs can overflow it.

## Inspiration

The [durability](https://durability.shirei.dev/) socket primitive: outbound events stored with a sequence before they are pushed, cursor replay or snapshot resync, and no per-client acknowledgements. The batching, the epoch and the crash gap are ours.
