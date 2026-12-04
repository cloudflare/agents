/**
 * Durable incremental output for Lifecycle Objects. `Streams` owns the
 * `cf_agents_streams` and `cf_agents_stream_blocks` tables: an ordered,
 * durable chunk log per stream with a monotonic cursor, replay-then-tail
 * reads, and terminal status that doubles as recovery evidence for the
 * Tasks capability (which composes through checkpointed cursors, never
 * imports).
 *
 * Streams consumes only the standard capability services — storage and
 * events. It needs no alarm, so it also works on facets. Live fanout is
 * in-isolate: a Durable Object executes in one isolate at a time, so every
 * concurrent reader shares the producer's isolate; readers that outlive an
 * isolate replay from their cursor on reconnect.
 */

import { LifecycleCapability } from "../lifecycle/capability";
import { hasTable } from "../lifecycle/schema";
import { ROW_VALUE_BYTES } from "../internal/platform-limits";
import { SqlError } from "../sql-error";
import { SqlName } from "../sql-name";
import {
  StreamClosedError,
  StreamNotFoundError,
  StreamSerializationError
} from "./errors";
import type {
  StreamChunk,
  StreamChunkRow,
  StreamJson,
  StreamListOptions,
  StreamOpenOptions,
  StreamReadBatchesOptions,
  StreamReadOptions,
  StreamRow,
  StreamSettleOptions,
  StreamState,
  StreamStatus,
  StreamWriter,
  StreamBatching
} from "./types";

const CURRENT_STREAM_SCHEMA_VERSION = 2;

/**
 * A block row grows by UPDATE until its body reaches this many characters,
 * then the next append opens a new block. Sized well under the row budget
 * so a 1 MiB chunk always fits in a fresh block, and small enough
 * that a replay page parses one block at a time.
 */
const BLOCK_MAX_CHARS = 256 * 1024;

type Buffered = { readonly firstSeq: number; readonly jsons: string[] };

/** The seq after a buffer's last chunk. */
function bufferEnd(buffer: Buffered | undefined): number | undefined {
  return buffer && buffer.firstSeq + buffer.jsons.length;
}
/** Rows read per page while folding one stream's v1 chunk rows into blocks. */
const LEGACY_FOLD_PAGE_ROWS = 500;

/** Default ceiling for one serialized chunk (1 MiB). */
export const DEFAULT_MAX_CHUNK_BYTES = 1_048_576;

const MAX_STREAM_ID_LENGTH = 256;
const READ_BATCH_SIZE = 100;
const DEFAULT_LIST_LIMIT = 100;

const utf8 = new TextEncoder();

/**
 * Policy for a Streams capability.
 *
 * @experimental The API surface may change before stabilizing.
 */
export interface StreamsOptions {
  /**
   * This instance's name, for more than one Streams in one Durable Object:
   * each named instance keeps its own streams, apart from the default
   * (unnamed) one and from each other. A lowercase letter, then up to 31
   * lowercase letters, digits or hyphens.
   *
   * @experimental The API surface may change before stabilizing.
   */
  readonly name?: string;
  /** Ceiling for one serialized chunk. Default: 1 MiB. */
  readonly maxChunkBytes?: number;
}

/**
 * @internal Synchronous operations returned by
 * {@link Streams.__DO_NOT_USE_WILL_BREAK__sync}. For same-isolate first-party
 * machinery only (the chat `ReplyStreams` adapter); every method bypasses
 * `lifecycle.ready()`, so the caller owns startup ordering.
 */
export interface StreamsSyncInternal {
  /** The largest chunk, serialized, this capability stores (`maxChunkBytes`). */
  readonly maxChunkBytes: number;
  /** Idempotent DDL — safe to call before the Lifecycle starts. */
  ensureTables(): void;
  getStream(streamId: string): StreamRow | undefined;
  /** Insert a live stream row (no idempotency — caller checks first). */
  insertStream(
    streamId: string,
    tag: string | null,
    metadata: Record<string, StreamJson> | undefined
  ): void;
  /** Replace a stream row's metadata, whatever its state. */
  setMetadata(streamId: string, metadata: Record<string, StreamJson>): void;
  /**
   * A buffered append of a chunk given as its JSON text and its UTF-8
   * size: the caller serialized and measured it once and checked its own
   * size limit (at most `ROW_VALUE_BYTES`, so it fits a row). It gets its seq now and waits in memory with the
   * stream's earlier buffered chunks; all of them are written in one row
   * write (a new block, or the newest one with `fillBlocks`) once
   * `maxChunks` or `maxBytes` is reached, on `flush()`, before a writer's
   * `append` to the same stream, or when the stream settles (dropped
   * by a cutover that discards). A crash loses what is buffered: at most
   * `maxChunks - 1` chunks.
   */
  appendJson(
    streamId: string,
    json: string,
    bytes: number,
    batch: StreamBatching
  ): number;
  /** Write a stream's buffered chunks now, or every stream's. */
  flush(streamId?: string): void;
  /**
   * The seqs a stream holds: `oldest` is the first stored seq (`head` when
   * none is), `head` the next seq to assign, buffered chunks included.
   */
  bounds(streamId: string): { oldest: number; head: number };
  /** Whether `seq` is a stored chunk of the stream (not in a hole). */
  holds(streamId: string, seq: number): boolean;
  /**
   * Bring the stream back to `maxChunks` chunks and `maxBytes` stored
   * UTF-8 bytes by deleting its oldest blocks, never the newest, once it
   * passes either limit by an eighth: a log at its limit trims once per
   * eighth of it, in one range delete, not on every write. Totals are read
   * once per isolate and kept in memory.
   */
  trim(
    streamId: string,
    retention: { maxChunks: number; maxBytes: number }
  ): void;
  /**
   * The newest chunk's timestamp, or null for an empty log. One PK-served
   * read — the per-append liveness signal retention sweeps verify against
   * (a live row's `updated_at` is set at open and not bumped by appends).
   */
  lastChunkAt(streamId: string): number | null;
  /**
   * Segments durably appended so far: the chunk log's tail, read in the
   * calling synchronous block. Zero for an unknown stream.
   */
  cursor(streamId: string): number;
  /**
   * Observe every deletion of a stream's rows — the public `delete()`, the
   * aperture's own deletes, and a cutover's discard — with the row and its
   * cursor as they were just before removal, in the same synchronous block
   * (and, for a cutover, the same transaction). Hooks must be synchronous
   * and must not await: the cutover runs them inside `transactionSync`.
   * The chat adapter uses this to keep its recovery progress marker exact
   * however a chat row leaves the table. Returns the unsubscribe: an owner
   * constructed again (a host whose startup retried) must drop its earlier
   * hook, or a deletion is observed once per construction.
   */
  onDelete(hook: (row: StreamRow, cursor: number) => void): () => void;
  /**
   * Idempotent settlement with events and reader wakeup. With `options`,
   * the settle, the caller's `commit` writes and the log discard run in
   * one SQLite transaction (see {@link StreamSettleOptions}). Returns
   * whether the stream transitioned; on a repeat or a deleted stream the
   * `commit` callback does not run.
   */
  settle(
    streamId: string,
    state: "completed" | "errored",
    reason: string | null,
    options?: StreamSettleOptions
  ): boolean;
  /**
   * A counter kept with this Streams, 0 when never set. Its table is made
   * by the first write, so a Streams nobody counts with has none and a
   * start reads nothing for it.
   */
  counter(name: string): number;
  /** Add `delta` to a counter: one row write. */
  addToCounter(name: string, delta: number): void;
  /** Set a counter: one row write. */
  setCounter(name: string, value: number): void;
  /** Delete a stream and its chunks regardless of state. */
  deleteUnchecked(streamId: string): void;
  /** Delete many streams and their chunks regardless of state, silently. */
  deleteMany(streamIds: string[]): void;
  /**
   * One page of a stream's chunk log from `fromSeq` (inclusive), ordered by
   * seq: at most `limit` chunks, and no more chunks once the page holds
   * `maxChars` characters of chunk JSON (always at least one). Paged rather
   * than read-it-all so replaying a large stream holds one page of chunks
   * in memory, not the whole turn.
   */
  readChunks(
    streamId: string,
    fromSeq: number,
    limit: number,
    maxChars?: number
  ): StreamChunkRow[];
  /** Every stream row, newest first (created_at, then insertion order). */
  listRows(): StreamRow[];
  /**
   * Every row carrying a tag, newest first, optionally narrowed to one
   * state. Tags are non-unique and the table is shared across producers,
   * so callers apply their own ownership filter (e.g. chat's metadata
   * marker) rather than trusting the newest row.
   */
  rowsByTag(tag: string, state?: StreamState): StreamRow[];
  /**
   * Import one historical stream row verbatim (migrations, test seeding):
   * explicit timestamps and count, no events, no wakeups.
   */
  importStream(row: {
    streamId: string;
    state: StreamState;
    tag: string | null;
    metadata: Record<string, StreamJson> | undefined;
    chunkCount: number;
    createdAt: number;
    updatedAt: number;
    closedAt: number | null;
  }): void;
  /**
   * Import one historical chunk at the log's tail: one INSERT, nothing else.
   * The stream row is not touched — importers pass the final `chunkCount`
   * and `updatedAt` to {@link importStream}, so the row is exact at rest
   * without a per-chunk row write.
   */
  importChunk(streamId: string, chunk: StreamJson, createdAt: number): void;
}

/**
 * Durable incremental output for a Lifecycle Object.
 *
 * `open()` a stream, `append()` chunks (synchronous durable writes that wake
 * live readers), and settle it with `close()` or `error()`. `read()` replays
 * persisted chunks from a cursor and then tails live appends; `status()`
 * reports the state and cursor — the recovery evidence a Task's `recover`
 * callback consults after its producer was interrupted.
 *
 * @experimental The API surface may change before stabilizing.
 */
export class Streams extends LifecycleCapability {
  readonly #maxChunkBytes: number;
  /** This instance's tables, resolved once. */
  readonly #tables: {
    readonly streams: SqlName;
    readonly blocks: SqlName;
    readonly counters: SqlName;
  };
  /** The key this instance's schema version had before the one record. */
  readonly #schemaVersionKey: string;
  /** The one-block INSERT, built once from this instance's table. */
  readonly #insertBlock: string;
  /** Wakeup callbacks for readers tailing a live stream, per stream. */
  readonly #wakeups = new Map<string, Set<() => void>>();
  /**
   * Chunks appended with a batch and not written yet, per stream: their
   * serialized texts, byte total and the seq of the first. Bounded by each
   * batch's limits; an entry leaves on flush, settle or delete.
   */
  readonly #buffers = new Map<
    string,
    {
      readonly firstSeq: number;
      readonly jsons: string[];
      /** Each chunk's UTF-8 size, as the caller measured it. */
      readonly sizes: number[];
      bytes: number;
      /** Whether the flush fills the newest block (`fillBlocks`). */
      readonly fill: boolean;
    }
  >();
  /**
   * Streams this isolate created or has buffered into. The first buffer of
   * any other stream starts `maxChunks + 1` seqs past the durable head:
   * what an earlier isolate buffered and lost (a crash, or a dropped
   * buffer of up to `maxChunks`) is never given to a new chunk, and leaves
   * a hole of at least one seq that a reader can detect (`holds`, or a
   * live seq that is not the next one).
   */
  readonly #bufferedHere = new Set<string>();
  /**
   * The first seq a stream's next buffer may use, after a buffer was
   * dropped because its write failed: one past the dropped seqs, so a
   * follower that applied them sees a gap. Leaves with that next buffer,
   * a settle or a delete.
   */
  readonly #seqFloors = new Map<string, number>();
  /**
   * The open block of each stream buffered into, and that it is live: read
   * once, then kept up to date by buffered writes, so a flush costs its one
   * row write and no reads of its own. Dropped on any other write path to
   * the stream (direct append, settle, delete, import).
   */
  readonly #liveTails = new Map<
    string,
    { block: number; seq_to: number; len: number } | null
  >();
  /**
   * Streams inside a discarding cutover's transaction. Their row still
   * reads `streaming` (it is deleted, not stamped settled), so appends from
   * the cutover's `commit` are refused here instead. Empty outside one.
   */
  readonly #discarding = new Set<string>();
  /** Stored chunk and character totals per trimmed stream, read once. */
  readonly #totals = new Map<string, { chunks: number; bytes: number }>();
  /**
   * Whether the schema v1 `cf_agents_stream_chunks` table still exists.
   * Its rows are folded into blocks one stream at a time, on first touch
   * (see {@link #foldLegacyChunks}); the table is dropped once empty.
   */
  #legacyChunkTable = false;

  constructor(options: StreamsOptions = {}) {
    super("streams", options.name);
    this.#tables = {
      streams: new SqlName(this.store.table("streams")),
      blocks: new SqlName(this.store.table("stream_blocks")),
      counters: new SqlName(this.store.table("stream_counters"))
    };
    this.#schemaVersionKey = this.store.key("streams_schema_version");
    // The default's text is the released statement's, byte for byte.
    this.#insertBlock = `INSERT INTO ${this.#tables.blocks}
  (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;
    this.#maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;
  }

  // ── Lifecycle capability hooks ───────────────────────────────────────────

  /** Migrate stream storage during Lifecycle startup. */
  async onStart(): Promise<void> {
    // Probed at most once per start: for the key, then for the fold.
    let legacyTable: boolean | undefined;
    const hasLegacyTable = () =>
      (legacyTable ??=
        this.instanceName === undefined && this.#hasLegacyChunkTable());
    const version = this.lifecycle.schema.migrateSync({
      version: CURRENT_STREAM_SCHEMA_VERSION,
      legacyKey: this.#schemaVersionKey,
      // A released version reads v1 chunks only while this key says v1 or
      // later: it stays until the chunk table is gone, so a rollback still
      // reads them.
      keepLegacyKey: hasLegacyTable,
      steps: { [CURRENT_STREAM_SCHEMA_VERSION]: () => this.#ensureTables() }
    });
    // Schema v1's chunk table only ever belonged to the default instance.
    if (version >= 1 && this.instanceName === undefined) {
      this.#legacyChunkTable = hasLegacyTable();
    }
  }

  // ── Producer surface ─────────────────────────────────────────────────────

  /**
   * Open a stream for writing. Idempotent on the id: reopening a live stream
   * returns a writer positioned at its current cursor; reopening a terminal
   * stream throws {@link StreamClosedError}.
   */
  async open(
    streamId: string,
    options: StreamOpenOptions = {}
  ): Promise<StreamWriter> {
    await this.lifecycle.ready();
    this.#validateStreamId(streamId);

    const existing = this.#getStream(streamId);
    if (existing) {
      if (existing.state !== "streaming") {
        throw new StreamClosedError(
          streamId,
          `already settled as ${existing.state}`
        );
      }
      // The tag is part of the stream's identity, fixed at creation: a
      // reopen naming a different tag is a config conflict, not a resume.
      if (
        options.tag !== undefined &&
        options.tag !== (existing.tag ?? undefined)
      ) {
        throw new Error(
          `Stream "${streamId}" is already open with tag ${JSON.stringify(existing.tag)}; refusing reopen with tag ${JSON.stringify(options.tag)}`
        );
      }
      return this.#writer(streamId);
    }

    const metadataJson = this.#serialize(
      options.metadata,
      `metadata for stream "${streamId}"`
    );
    const now = Date.now();
    this.#sql`
      INSERT INTO ${this.#tables.streams}
        (stream_id, state, tag, metadata, chunk_count, created_at, updated_at)
      VALUES
        (${streamId}, 'streaming', ${options.tag ?? null}, ${metadataJson}, 0, ${now}, ${now})
    `;
    // Born in this isolate: no earlier isolate buffered into it, so a
    // buffered append starts at seq 0.
    this.#bufferedHere.add(streamId);
    this.#emit("stream:opened", { streamId });
    return this.#writer(streamId);
  }

  // ── Consumer surface ─────────────────────────────────────────────────────

  /**
   * Replay persisted chunks from `from` (inclusive), then tail live appends
   * until the stream settles. Ends when the stream reaches a terminal state
   * and every durable chunk has been yielded; a read of an `errored` stream
   * still yields its chunks and then simply ends — consult {@link status}
   * for the terminal outcome. Aborting `options.signal` throws its reason.
   */
  async *read(
    streamId: string,
    options: StreamReadOptions = {}
  ): AsyncGenerator<StreamChunk, void, undefined> {
    const signal = options.signal;
    for await (const batch of this.readBatches(streamId, options)) {
      for (const item of batch) {
        if (signal?.aborted) throw signal.reason ?? new Error("Read aborted");
        yield item;
      }
    }
  }

  /**
   * Batched form of {@link read}: yields non-empty arrays of consecutive
   * chunks instead of one chunk at a time. Replay yields up to
   * `options.batchSize` chunks per array; a live tail yields everything
   * that accumulated since the last wakeup as one array — so a consumer
   * paying per write (an SSE flush, an RPC hop, a history append) pays
   * once per backlog, not once per chunk. Same lifecycle as {@link read}:
   * ends when the stream settles and every durable chunk has been
   * yielded; aborting `options.signal` throws its reason.
   */
  async *readBatches(
    streamId: string,
    options: StreamReadBatchesOptions = {}
  ): AsyncGenerator<StreamChunk[], void, undefined> {
    await this.lifecycle.ready();
    const signal = options.signal;
    if (
      options.batchSize !== undefined &&
      !Number.isFinite(options.batchSize)
    ) {
      throw new RangeError("batchSize must be a finite number");
    }
    if (options.from !== undefined && !Number.isInteger(options.from)) {
      throw new RangeError("from must be an integer");
    }
    const batchSize = Math.max(
      1,
      Math.floor(options.batchSize ?? READ_BATCH_SIZE)
    );
    let next = Math.max(0, options.from ?? 0);
    let signaledUpToDate = false;

    if (this.#state(streamId) === undefined) {
      throw new StreamNotFoundError(streamId);
    }

    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error("Read aborted");

      const rows = this.#readChunks(streamId, next, batchSize);
      if (rows.length > 0) {
        next = rows[rows.length - 1].seq + 1;
        yield rows.map((row) => ({
          seq: row.seq,
          chunk: JSON.parse(row.chunk) as StreamJson
        }));
      }
      if (rows.length === batchSize) continue;

      // A short batch means every durable chunk up to this instant has been
      // yielded — the reader has reached the tail (caught up ≠ ended: a live
      // stream keeps tailing from here).
      if (!signaledUpToDate) {
        signaledUpToDate = true;
        options.onUpToDate?.();
        // The callback is application code and can synchronously append to
        // this same stream — a wake that would fire before any waiter is
        // registered. Re-poll instead of sleeping so that append is never a
        // lost wakeup; everything from the next query to waiter
        // registration is synchronous, so no other append can slip past.
        continue;
      }

      const state = this.#state(streamId);
      if (state === undefined) return; // deleted mid-read: nothing further
      if (state !== "streaming") {
        // Terminal. Appends happen-before settlement (the append fence
        // rejects a settled stream), so a poll that returned zero rows in
        // this same synchronous block proves every durable chunk has been
        // yielded; a non-empty short batch yielded (a suspension point),
        // so re-poll to drain the remainder first.
        if (rows.length === 0) return;
        continue;
      }

      // The yield above was a suspension point: appends made while the
      // consumer held the batch woke no waiter, so re-poll before sleeping.
      if (rows.length > 0) continue;

      // Live tail: wait for the next append or settlement, then re-poll.
      // Wakeups carry no data, so there is nothing to buffer or dedupe.
      await this.#waitForWakeup(streamId, signal);
    }
  }

  /** Read one stream's state and cursor, or null when it does not exist. */
  async status(streamId: string): Promise<StreamStatus | null> {
    await this.lifecycle.ready();
    const row = this.#getStream(streamId);
    return row ? this.#rowToStatus(row) : null;
  }

  /** List streams, newest first. */
  async list(options: StreamListOptions = {}): Promise<StreamStatus[]> {
    await this.lifecycle.ready();
    const states = Array.isArray(options.state)
      ? options.state
      : options.state !== undefined
        ? [options.state]
        : [];
    let query = `SELECT * FROM ${this.#tables.streams} WHERE 1 = 1`;
    const params: (string | number)[] = [];
    if (states.length > 0) {
      query += ` AND state IN (${states.map(() => "?").join(", ")})`;
      params.push(...states);
    }
    if (options.tag !== undefined) {
      query += " AND tag = ?";
      params.push(options.tag);
    }
    query += " ORDER BY created_at DESC, rowid DESC LIMIT ?";
    params.push(options.limit ?? DEFAULT_LIST_LIMIT);
    let rows: unknown[];
    try {
      rows = this.lifecycle.storage.sql.exec(query, ...params).toArray();
    } catch (cause) {
      throw new SqlError(query, cause);
    }
    // SAFETY: the query selects * from Streams' own schema.
    return (rows as StreamRow[]).map((row) => this.#rowToStatus(row));
  }

  /**
   * Delete one terminal stream and its chunk log.
   *
   * @returns True when a terminal stream was deleted; false when none
   * exists. Throws on a live stream — settle it first.
   */
  async delete(streamId: string): Promise<boolean> {
    await this.lifecycle.ready();
    const row = this.#getStream(streamId);
    if (!row) return false;
    if (row.state === "streaming") {
      throw new Error(
        `Cannot delete live stream "${streamId}"; close() or error() it first`
      );
    }
    this.#deleteRows(streamId);
    this.#emit("stream:deleted", { streamId });
    return true;
  }

  // ── Internal sync aperture ───────────────────────────────────────────────

  /**
   * @internal Synchronous storage operations for same-isolate first-party
   * machinery — today the chat `ReplyStreams` adapter, whose whole public
   * surface is synchronous and constructed before the Lifecycle starts.
   * Bypasses `lifecycle.ready()`: the caller owns startup ordering. The
   * invariant-bearing writes (append fence, settlement, wakeups, events) go
   * through the same private methods as the public API, so live readers and
   * diagnostics observe aperture writes exactly like capability writes. Will
   * break without notice; never use from application code.
   */
  __DO_NOT_USE_WILL_BREAK__sync(): StreamsSyncInternal {
    // One object for every caller: building it allocates a closure per
    // method, and hot paths reach the aperture several times per write.
    return (this.#syncAperture ??= this.#buildSyncAperture());
  }

  #syncAperture: StreamsSyncInternal | undefined;

  #buildSyncAperture(): StreamsSyncInternal {
    return {
      maxChunkBytes: this.#maxChunkBytes,
      ensureTables: () => this.#ensureTables(),
      counter: (name) => {
        // PROBE nofail (not for merge): asked before the read.
        if (
          this.#countersTable === undefined &&
          !hasTable(this.lifecycle.storage.sql, this.#tables.counters.name)
        ) {
          this.#countersTable = false;
        }
        if (this.#countersTable === false) return 0;
        try {
          const rows = this.lifecycle.storage.sql
            .exec<{
              value: number;
            }>(`SELECT value FROM ${this.#tables.counters} WHERE key = ?`, name)
            .toArray();
          this.#countersTable = true;
          return rows[0]?.value ?? 0;
        } catch (cause) {
          if (
            !hasTable(this.lifecycle.storage.sql, this.#tables.counters.name)
          ) {
            this.#countersTable = false;
            return 0;
          }
          throw cause;
        }
      },
      addToCounter: (name, delta) =>
        this.#writeCounter(
          `INSERT INTO ${this.#tables.counters} (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = value + excluded.value`,
          name,
          delta
        ),
      setCounter: (name, value) =>
        this.#writeCounter(
          `INSERT INTO ${this.#tables.counters} (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          name,
          value
        ),
      getStream: (streamId) => this.#getStream(streamId),
      insertStream: (streamId, tag, metadata) => {
        this.#validateStreamId(streamId);
        const metadataJson = this.#serialize(
          metadata,
          `metadata for stream "${streamId}"`
        );
        const now = Date.now();
        this.#sql`
          INSERT INTO ${this.#tables.streams}
            (stream_id, state, tag, metadata, chunk_count, created_at, updated_at)
          VALUES
            (${streamId}, 'streaming', ${tag}, ${metadataJson}, 0, ${now}, ${now})
        `;
        // Born in this isolate: no earlier isolate buffered into it.
        this.#bufferedHere.add(streamId);
        this.#emit("stream:opened", { streamId });
      },
      setMetadata: (streamId, metadata) => {
        const metadataJson = this.#serialize(
          metadata,
          `metadata for stream "${streamId}"`
        );
        this.#sql`
          UPDATE ${this.#tables.streams} SET metadata = ${metadataJson}
          WHERE stream_id = ${streamId}
        `;
      },
      appendJson: (streamId, json, bytes, batch) =>
        this.#appendBuffered(streamId, json, bytes, batch),
      flush: (streamId) => {
        if (streamId !== undefined) {
          this.#flushBuffer(streamId);
          return;
        }
        for (const id of [...this.#buffers.keys()]) this.#flushBuffer(id);
      },
      bounds: (streamId) => {
        const head =
          bufferEnd(this.#buffers.get(streamId)) ??
          this.#tail(streamId).nextSeq;
        const oldest = this.#sql<{ seq_from: number | null }>`
          SELECT MIN(seq_from) AS seq_from FROM ${this.#tables.blocks}
          WHERE stream_id = ${streamId}
        `[0]?.seq_from;
        return {
          oldest: oldest ?? this.#buffers.get(streamId)?.firstSeq ?? head,
          head
        };
      },
      holds: (streamId, seq) => {
        const buffer = this.#buffers.get(streamId);
        if (
          buffer &&
          seq >= buffer.firstSeq &&
          seq < buffer.firstSeq + buffer.jsons.length
        ) {
          return true;
        }
        return (
          this.#sql<{ one: number }>`
            SELECT 1 AS one FROM ${this.#tables.blocks}
            WHERE stream_id = ${streamId} AND seq_from <= ${seq} AND seq_to > ${seq}
            LIMIT 1
          `.length > 0
        );
      },
      trim: (streamId, retention) => this.#trim(streamId, retention),
      lastChunkAt: (streamId) => this.#tail(streamId).lastChunkAt,
      cursor: (streamId) => this.#tail(streamId).nextSeq,
      onDelete: (hook) => {
        this.#deleteHooks.push(hook);
        return () => {
          const index = this.#deleteHooks.indexOf(hook);
          if (index !== -1) this.#deleteHooks.splice(index, 1);
        };
      },
      settle: (streamId, state, reason, options) =>
        this.#settle(streamId, state, reason, options),
      deleteUnchecked: (streamId) => {
        const removed = this.#deleteRows(streamId);
        if (removed > 0) this.#emit("stream:deleted", { streamId });
        // Unchecked deletes can remove a live stream: wake tailing readers
        // so they observe the deletion instead of pending forever.
        this.#wake(streamId);
      },
      deleteMany: (streamIds) => {
        for (const streamId of streamIds) {
          this.#deleteRows(streamId);
          this.#wake(streamId);
        }
      },
      readChunks: (streamId, fromSeq, limit, maxChars) =>
        this.#readChunks(streamId, fromSeq, limit, maxChars),
      listRows: () => this.#sql<StreamRow>`
        SELECT * FROM ${this.#tables.streams} ORDER BY created_at DESC, rowid DESC
      `,
      rowsByTag: (tag, state) =>
        state
          ? this.#sql<StreamRow>`
              SELECT * FROM ${this.#tables.streams}
              WHERE tag = ${tag} AND state = ${state}
              ORDER BY created_at DESC, rowid DESC
            `
          : this.#sql<StreamRow>`
              SELECT * FROM ${this.#tables.streams}
              WHERE tag = ${tag}
              ORDER BY created_at DESC, rowid DESC
            `,
      importStream: (row) => {
        this.#validateStreamId(row.streamId);
        const metadataJson = this.#serialize(
          row.metadata,
          `metadata for stream "${row.streamId}"`
        );
        this.#sql`
          INSERT INTO ${this.#tables.streams}
            (stream_id, state, tag, metadata, chunk_count,
             created_at, updated_at, closed_at)
          VALUES
            (${row.streamId}, ${row.state}, ${row.tag}, ${metadataJson},
             ${row.chunkCount}, ${row.createdAt}, ${row.updatedAt},
             ${row.closedAt})
        `;
      },
      importChunk: (streamId, chunk, createdAt) => {
        this.#liveTails.delete(streamId);
        const chunkJson = this.#serialize(
          chunk,
          `chunk for stream "${streamId}"`
        );
        if (chunkJson === null) return;
        this.#writeChunk(streamId, chunkJson, createdAt);
      }
    };
  }

  // ── Writer ───────────────────────────────────────────────────────────────

  #writer(streamId: string): StreamWriter {
    const capability = this;
    return {
      streamId,
      get cursor(): number {
        return capability.#tail(streamId).nextSeq;
      },
      append: (chunk) => this.#append(streamId, chunk),
      close: (options) => this.#settle(streamId, "completed", null, options),
      error: (reason, options) =>
        this.#settle(streamId, "errored", reason ?? null, options)
    };
  }

  #append(streamId: string, chunk: StreamJson): number {
    // Buffered chunks hold earlier seqs: written first, in order.
    this.#flushBuffer(streamId);
    // This path reads and writes the tail itself; the buffered path's
    // cached copy would go stale.
    this.#liveTails.delete(streamId);
    // Serialization runs BEFORE the fence read: JSON.stringify can execute
    // user toJSON() methods, which may synchronously re-enter this stream.
    const chunkJson = this.#serialize(chunk, `chunk for stream "${streamId}"`);
    if (chunkJson === null) {
      throw new StreamSerializationError(
        `chunk for stream "${streamId}"`,
        "chunks must not be undefined"
      );
    }
    // The fence is a read, and its atomicity lives in the isolate's
    // threading model: a Durable Object executes one synchronous block at
    // a time, so the state check, tail read, and block write below cannot
    // interleave with a settle, delete, or another append. Nothing between
    // here and the write may await or call user code — either would
    // reintroduce the lost-update races the old guarded-UPDATE fence
    // prevented, at the cost of one stream-row write per append.
    const state = this.#discarding.has(streamId)
      ? "completed"
      : this.#state(streamId);
    if (state !== "streaming") {
      throw new StreamClosedError(
        streamId,
        state !== undefined ? `already settled as ${state}` : "it was deleted"
      );
    }
    const seq = this.#writeChunk(streamId, chunkJson, Date.now());
    this.#wake(streamId);
    return seq;
  }

  #appendBuffered(
    streamId: string,
    chunkJson: string,
    chunkBytes: number,
    batch: StreamBatching
  ): number {
    if (this.#discarding.has(streamId)) {
      throw new StreamClosedError(streamId, "it is being discarded");
    }
    let skipped = false;
    let buffer = this.#buffers.get(streamId);
    if (!buffer) {
      // The fence, once per isolate: chunks join a buffer only while the
      // stream is live, and settling or deleting it drops the cache.
      if (!this.#liveTails.has(streamId)) {
        const state = this.#state(streamId);
        if (state !== "streaming") {
          throw new StreamClosedError(
            streamId,
            state !== undefined
              ? `already settled as ${state}`
              : "it was deleted"
          );
        }
        const tail = this.#blockTail(streamId);
        this.#liveTails.set(
          streamId,
          tail
            ? { block: tail.block, seq_to: tail.seq_to, len: tail.len }
            : null
        );
      }
      const durable = this.#liveTails.get(streamId)?.seq_to ?? 0;
      const floor = this.#seqFloors.get(streamId);
      this.#seqFloors.delete(streamId);
      skipped = !this.#bufferedHere.has(streamId) || floor !== undefined;
      const firstSeq = Math.max(
        this.#bufferedHere.has(streamId)
          ? durable
          : durable + batch.maxChunks + 1,
        floor ?? 0
      );
      this.#bufferedHere.add(streamId);
      buffer = {
        firstSeq,
        jsons: [],
        sizes: [],
        bytes: 0,
        fill: batch.fillBlocks === true
      };
      this.#buffers.set(streamId, buffer);
    }
    const seq = buffer.firstSeq + buffer.jsons.length;
    buffer.jsons.push(chunkJson);
    buffer.sizes.push(chunkBytes);
    buffer.bytes += chunkBytes + 1;
    // The first chunk after a skip is written at once, so the skip itself
    // is durable: a crash before the next flush cannot make the next
    // isolate hand out these seqs again.
    if (
      skipped ||
      buffer.jsons.length >= batch.maxChunks ||
      buffer.bytes >= batch.maxBytes
    ) {
      this.#flushBuffer(streamId);
    }
    return seq;
  }

  /**
   * Write a stream's buffered chunks as one new block: one INSERT, no read,
   * and no rewrite of an earlier block. With `fillBlocks`, a flush that
   * fits goes into the newest block instead (one UPDATE). Wakes readers.
   */
  #flushBuffer(streamId: string): void {
    const buffer = this.#buffers.get(streamId);
    if (!buffer) return;
    const tail = this.#liveTails.has(streamId)
      ? this.#liveTails.get(streamId)
      : this.#blockTail(streamId);
    const firstBlock = (tail?.block ?? -1) + 1;
    let block = firstBlock;
    const { firstSeq, jsons, sizes } = buffer;
    const at = Date.now();
    // One block per flush, split only where the flush would pass the row
    // budget: each chunk is at most ROW_VALUE_BYTES (callers check), so
    // every block fits a row.
    const rows: (string | number)[][] = [];
    let start = 0;
    while (start < jsons.length) {
      let end = start + 1;
      let bytes = sizes[start];
      while (end < jsons.length && bytes + sizes[end] + 1 <= ROW_VALUE_BYTES) {
        bytes += sizes[end] + 1;
        end += 1;
      }
      const body =
        start === 0 && end === jsons.length
          ? jsons.length === 1
            ? jsons[0]
            : jsons.join(",")
          : jsons.slice(start, end).join(",");
      rows.push([
        streamId,
        block,
        firstSeq + start,
        firstSeq + end,
        body,
        at,
        at
      ]);
      block += 1;
      start = end;
    }
    // Filling: one flush that fits goes into the newest block, right after
    // its last seq (no hole between them), as one UPDATE.
    const body = rows.length === 1 ? String(rows[0][4]) : "";
    const filled =
      buffer.fill &&
      rows.length === 1 &&
      tail != null &&
      tail.seq_to === firstSeq &&
      tail.len + body.length + 1 <= BLOCK_MAX_CHARS
        ? tail
        : undefined;
    try {
      if (filled) {
        this.#sqlWrite(
          `UPDATE ${this.#tables.blocks}
           SET body = body || ',' || ?, seq_to = ?, updated_at = ?
           WHERE stream_id = ? AND block = ?`,
          [body, firstSeq + jsons.length, at, streamId, filled.block]
        );
      } else if (rows.length === 1) this.#sqlWrite(this.#insertBlock, rows[0]);
      else {
        // All blocks or none: a retry writes the same seqs, never half.
        this.lifecycle.storage.transactionSync(() => {
          for (const row of rows) this.#sqlWrite(this.#insertBlock, row);
        });
      }
    } catch (error) {
      // A failed write drops the buffer, as a crash would: a log that kept
      // it would retry a write that may never succeed, and stop. The next
      // buffer starts one past the dropped seqs (a gap a follower sees)
      // and writes its first chunk at once, so it never returns a seq
      // before its reservation is stored. The tail is read again.
      this.#liveTails.delete(streamId);
      this.#buffers.delete(streamId);
      this.#seqFloors.set(streamId, firstSeq + jsons.length + 1);
      throw error;
    }
    this.#buffers.delete(streamId);
    if (filled) block = filled.block + 1;
    if (this.#liveTails.has(streamId)) {
      this.#liveTails.set(streamId, {
        block: block - 1,
        seq_to: firstSeq + jsons.length,
        len: filled
          ? filled.len + body.length + 1
          : String(rows.at(-1)![4]).length
      });
    }
    const totals = this.#totals.get(streamId);
    if (totals) {
      totals.chunks += jsons.length;
      // UTF-8 bytes as SQLite counts them (`length(CAST(body AS BLOB))`),
      // so what a trim subtracts matches what a flush added. `bytes` counts
      // a comma per chunk; a block has one fewer.
      totals.bytes += buffer.bytes - (block - firstBlock);
    }
    this.#wake(streamId);
  }

  #trim(
    streamId: string,
    retention: { maxChunks: number; maxBytes: number }
  ): void {
    let totals = this.#totals.get(streamId);
    if (!totals) {
      const row = this.#sql<{ chunks: number | null; bytes: number | null }>`
        SELECT SUM(seq_to - seq_from) AS chunks,
          SUM(length(CAST(body AS BLOB))) AS bytes
        FROM ${this.#tables.blocks} WHERE stream_id = ${streamId}
      `[0];
      totals = { chunks: row?.chunks ?? 0, bytes: row?.bytes ?? 0 };
      this.#totals.set(streamId, totals);
    }
    const { maxChunks, maxBytes } = retention;
    if (
      totals.chunks <= maxChunks + Math.max(1, Math.floor(maxChunks / 8)) &&
      totals.bytes <= maxBytes + Math.max(1, Math.floor(maxBytes / 8))
    ) {
      return;
    }
    // The newest block is never trimmed, so the head is never reused.
    const newest = (
      this.#liveTails.has(streamId)
        ? this.#liveTails.get(streamId)
        : this.#blockTail(streamId)
    )?.block;
    if (newest === undefined) return;
    let { chunks, bytes } = totals;
    let cut: number | undefined;
    // Read the oldest blocks a page at a time until the rest is in limits.
    // The first page is at most 8 blocks, and no more than the chunk
    // excess (a block holds at least one chunk). After it, a page is the
    // blocks the excess still needs at the sizes seen so far, so a log of
    // one-event blocks and one of full batches both read about what they
    // delete.
    let seen = { blocks: 0, chunks: 0, bytes: 0 };
    let limit =
      chunks > maxChunks ? Math.min(8, Math.ceil(chunks - maxChunks)) : 8;
    pages: while (chunks > maxChunks || bytes > maxBytes) {
      const page = this.#sql<{ block: number; chunks: number; bytes: number }>`
        SELECT block, seq_to - seq_from AS chunks,
          length(CAST(body AS BLOB)) AS bytes
        FROM ${this.#tables.blocks}
        WHERE stream_id = ${streamId} AND block > ${cut ?? -1}
          AND block < ${newest}
        ORDER BY block ASC LIMIT ${limit}
      `;
      if (page.length === 0) break;
      for (const row of page) {
        if (chunks <= maxChunks && bytes <= maxBytes) break pages;
        cut = row.block;
        chunks -= row.chunks;
        bytes -= row.bytes;
        seen = {
          blocks: seen.blocks + 1,
          chunks: seen.chunks + row.chunks,
          bytes: seen.bytes + row.bytes
        };
      }
      // Chunks: at most the chunk excess left, since every block holds one.
      // Bytes give no such bound (one large block can clear the excess), so
      // their estimate asks for at most 8 blocks per page.
      const chunkNeed =
        chunks > maxChunks
          ? Math.min(
              Math.ceil((chunks - maxChunks) / (seen.chunks / seen.blocks)),
              Math.ceil(chunks - maxChunks)
            )
          : 0;
      const byteNeed =
        bytes > maxBytes
          ? Math.min(
              8,
              Math.ceil((bytes - maxBytes) / (seen.bytes / seen.blocks))
            )
          : 0;
      limit = Math.min(256, Math.max(1, chunkNeed, byteNeed));
    }
    if (cut === undefined) return;
    this.#sql`
      DELETE FROM ${this.#tables.blocks}
      WHERE stream_id = ${streamId} AND block <= ${cut}
    `;
    totals.chunks = chunks;
    totals.bytes = bytes;
  }

  /**
   * Append one serialized chunk to the stream's open block, or open a new
   * block when the current one is full. Either way it is one billed row:
   * an UPDATE that grows the block body, or the INSERT of the next block.
   * Blocks are what make cleanup cheap — a stream of thousands of chunks
   * is a handful of rows to delete at cutover, not thousands.
   */
  #writeChunk(streamId: string, chunkJson: string, at: number): number {
    const tail = this.#blockTail(streamId);
    const seq = tail?.seq_to ?? 0;
    if (tail && tail.len + chunkJson.length + 1 <= BLOCK_MAX_CHARS) {
      this.#sql`
        UPDATE ${this.#tables.blocks}
        SET body = body || ',' || ${chunkJson}, seq_to = ${seq + 1}, updated_at = ${at}
        WHERE stream_id = ${streamId} AND block = ${tail.block}
      `;
    } else {
      this.#sql`
        INSERT INTO ${this.#tables.blocks}
          (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
        VALUES
          (${streamId}, ${(tail?.block ?? -1) + 1}, ${seq}, ${seq + 1}, ${chunkJson}, ${at}, ${at})
      `;
    }
    return seq;
  }

  /**
   * One page of chunks from `fromSeq`, in seq order, parsing one block at
   * a time. A block body is the chunks' JSON texts joined by commas, so
   * `[${body}]` parses straight back into the chunk values.
   */
  #readChunks(
    streamId: string,
    fromSeq: number,
    limit: number,
    maxChars = Number.POSITIVE_INFINITY
  ): StreamChunkRow[] {
    this.#foldLegacyChunks(streamId);
    const rows: StreamChunkRow[] = [];
    let chars = 0;
    let block = -1;
    while (rows.length < limit && chars < maxChars) {
      const next = this.#sql<{
        block: number;
        seq_from: number;
        seq_to: number;
        body: string;
        updated_at: number;
      }>`
        SELECT block, seq_from, seq_to, body, updated_at
        FROM ${this.#tables.blocks}
        WHERE stream_id = ${streamId} AND block > ${block} AND seq_to > ${fromSeq}
        ORDER BY block ASC
        LIMIT 1
      `[0];
      if (!next) break;
      block = next.block;
      const chunks = JSON.parse(`[${next.body}]`) as StreamJson[];
      for (
        let seq = Math.max(fromSeq, next.seq_from);
        seq < next.seq_to && rows.length < limit && chars < maxChars;
        seq++
      ) {
        const chunk = JSON.stringify(chunks[seq - next.seq_from]);
        chars += chunk.length;
        rows.push({
          stream_id: streamId,
          seq,
          chunk,
          created_at: next.updated_at
        });
      }
    }
    return rows;
  }

  /** Delete a stream's blocks and row. Returns rows removed from the row table. */
  readonly #deleteHooks: Array<(row: StreamRow, cursor: number) => void> = [];

  /**
   * Remove a stream's row and log. Deletion hooks see the row and its
   * cursor first, so an owner can account for the segments before they are
   * gone; this is the single point every delete path passes through.
   */
  #deleteRows(streamId: string): number {
    this.#buffers.delete(streamId);
    this.#liveTails.delete(streamId);
    this.#totals.delete(streamId);
    this.#bufferedHere.delete(streamId);
    this.#seqFloors.delete(streamId);
    if (this.#deleteHooks.length > 0) {
      const row = this.#getStream(streamId);
      if (row) {
        const cursor = this.#tail(streamId).nextSeq;
        for (const hook of this.#deleteHooks) hook(row, cursor);
      }
    }
    if (this.#legacyChunkTable) {
      // Unfolded v1 rows die with the stream; no point folding them first.
      this.#sql`DELETE FROM cf_agents_stream_chunks WHERE stream_id = ${streamId}`;
      this.#dropLegacyChunkTableIfEmpty();
    }
    this.#sql`DELETE FROM ${this.#tables.blocks} WHERE stream_id = ${streamId}`;
    return this.#sqlWrite(
      `DELETE FROM ${this.#tables.streams} WHERE stream_id = ?`,
      [streamId]
    );
  }

  /**
   * @returns Whether this call transitioned the stream (a repeat, or a
   * deleted stream, is a no-op and returns false: the caller's `commit`
   * does not run and nothing is discarded).
   */
  #settle(
    streamId: string,
    state: Extract<StreamState, "completed" | "errored">,
    reason: string | null,
    options?: StreamSettleOptions
  ): boolean {
    // Buffered chunks are part of what the stream produced: written first,
    // unless the cutover discards the rows anyway. A buffer exists only
    // while the stream is live, so this costs nothing without one.
    if (this.#buffers.has(streamId)) {
      if (options?.discard) this.#buffers.delete(streamId);
      else this.#flushBuffer(streamId);
    }
    this.#liveTails.delete(streamId);
    // A settled stream takes no more buffered chunks.
    this.#bufferedHere.delete(streamId);
    this.#seqFloors.delete(streamId);
    if (!options?.commit && !options?.discard) {
      const settled = this.#settleRow(streamId, state, reason);
      if (settled) this.#emitSettled(streamId, state, reason);
      // Idempotent for recovery callers; readers re-poll and observe the
      // terminal state either way.
      this.#wake(streamId);
      return settled;
    }
    // The cutover: settle, the caller's writes (a session message), and
    // the discard of this stream's rows commit together or not at all. A
    // throwing `commit` rolls everything back and leaves the stream live.
    // Events and wakeups are side effects outside SQLite, so they fire only
    // once the transaction has returned.
    let settled = false;
    let deleted = false;
    const hadLegacy = this.#legacyChunkTable;
    try {
      this.lifecycle.storage.transactionSync(() => {
        // A discarded row is deleted in this transaction, so it is not
        // stamped settled first: one read instead of an UPDATE.
        settled = options.discard
          ? this.#state(streamId) === "streaming"
          : this.#settleRow(streamId, state, reason);
        if (!settled) return;
        if (options.discard) this.#discarding.add(streamId);
        // Reject a native async `commit` before calling it: once started,
        // its code after the first `await` runs outside the transaction and
        // cannot be rolled back, so it must never start. Checked only once
        // the row transitioned, so a repeat stays a no-op; the throw rolls
        // back the settle and leaves the stream live.
        if (
          options.commit &&
          Object.prototype.toString.call(options.commit) ===
            "[object AsyncFunction]"
        ) {
          throw new TypeError(
            "Stream close `commit` must be synchronous; it is an async function."
          );
        }
        const result: unknown = options.commit?.();
        if (
          result !== null &&
          (typeof result === "object" || typeof result === "function") &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          // A non-async function that returns a promise is only caught
          // after it ran: the throw below rolls back its synchronous writes,
          // but not work it scheduled for later. Swallow a native promise's
          // later rejection; never call another thenable's `then`, which
          // could start work the callback only returned.
          if (result instanceof Promise) result.catch(() => {});
          throw new TypeError(
            "Stream close `commit` must be synchronous; it returned a promise."
          );
        }
        if (options.discard) deleted = this.#deleteRows(streamId) > 0;
      });
    } finally {
      this.#discarding.delete(streamId);
      // The settle's tail read may have folded this stream's v1 rows and,
      // if they were the last, dropped the legacy table and cleared the
      // flag — inside the transaction. A rollback restores the table but
      // not the flag, so re-derive it from the schema rather than trust a
      // bit written by a transaction that may not have committed.
      if (hadLegacy && !this.#legacyChunkTable) {
        this.#legacyChunkTable = this.#hasLegacyChunkTable();
      }
    }
    if (settled) this.#emitSettled(streamId, state, reason);
    if (deleted) this.#emit("stream:deleted", { streamId });
    this.#wake(streamId);
    return settled;
  }

  /**
   * The one guarded UPDATE that ends a stream. Settlement is the moment
   * the stream row becomes exact at rest: the same write stamps the final
   * cursor, read from the chunk log's tail in the same synchronous block.
   * While the stream was live, appends wrote only the chunk log — the
   * row's chunk_count and updated_at were not maintained per append.
   * @returns Whether the row transitioned from `streaming`.
   */
  #settleRow(
    streamId: string,
    state: Extract<StreamState, "completed" | "errored">,
    reason: string | null
  ): boolean {
    const finalCursor = this.#tail(streamId).nextSeq;
    const settled = this.#sqlWrite(
      `UPDATE ${this.#tables.streams}
       SET state = ?, error_message = ?, closed_at = ?, updated_at = ?,
           chunk_count = ?
       WHERE stream_id = ? AND state = 'streaming'`,
      [state, reason, Date.now(), Date.now(), finalCursor, streamId]
    );
    return settled > 0;
  }

  #emitSettled(
    streamId: string,
    state: Extract<StreamState, "completed" | "errored">,
    reason: string | null
  ): void {
    this.#emit(state === "completed" ? "stream:closed" : "stream:errored", {
      streamId,
      ...(reason !== null ? { reason } : {})
    });
  }

  // ── Live fanout ──────────────────────────────────────────────────────────

  #wake(streamId: string): void {
    const waiters = this.#wakeups.get(streamId);
    if (!waiters) return;
    this.#wakeups.delete(streamId);
    for (const wake of waiters) wake();
  }

  #waitForWakeup(streamId: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const waiters = this.#wakeups.get(streamId) ?? new Set();
      this.#wakeups.set(streamId, waiters);
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        waiters.delete(wake);
        // The last aborted waiter removes the map entry too, so abandoned
        // streams do not accumulate empty sets for the isolate's lifetime.
        if (waiters.size === 0 && this.#wakeups.get(streamId) === waiters) {
          this.#wakeups.delete(streamId);
        }
        // Resolve rather than reject: the read loop re-checks the signal
        // first and throws its reason from generator context.
        resolve();
      };
      waiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // ── Storage ──────────────────────────────────────────────────────────────

  #validateStreamId(streamId: string): void {
    if (typeof streamId !== "string" || streamId.length === 0) {
      throw new Error("Stream ids must be non-empty strings");
    }
    if (streamId.length > MAX_STREAM_ID_LENGTH) {
      throw new Error(`Stream id exceeds ${MAX_STREAM_ID_LENGTH} characters`);
    }
  }

  #serialize(value: unknown, context: string): string | null {
    if (value === undefined) return null;
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch (error) {
      throw new StreamSerializationError(
        context,
        error instanceof Error ? error.message : String(error)
      );
    }
    if (json === undefined) {
      throw new StreamSerializationError(
        context,
        `value of type ${typeof value} has no JSON representation`
      );
    }
    const bytes = utf8.encode(json).byteLength;
    if (bytes > this.#maxChunkBytes) {
      throw new StreamSerializationError(
        context,
        `serialized size ${bytes} bytes exceeds the ${this.#maxChunkBytes}-byte limit`
      );
    }
    return json;
  }

  #sql<T = Record<string, string | number | boolean | null>>(
    strings: TemplateStringsArray,
    ...values: (string | number | boolean | null | SqlName)[]
  ): T[] {
    const params: (string | number | boolean | null)[] = [];
    let query = strings[0];
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      if (value instanceof SqlName) query += value.name;
      else {
        query += "?";
        params.push(value);
      }
      query += strings[index + 1];
    }
    try {
      // SAFETY: Streams queries select from its own schema; T describes the
      // projected columns of the accompanying query text.
      return [...this.lifecycle.storage.sql.exec(query, ...params)] as T[];
    } catch (cause) {
      throw new SqlError(query, cause);
    }
  }

  #sqlWrite(query: string, params: (string | number | null)[]): number {
    try {
      return this.lifecycle.storage.sql.exec(query, ...params).rowsWritten;
    } catch (cause) {
      throw new SqlError(query, cause);
    }
  }

  #getStream(streamId: string): StreamRow | undefined {
    const rows = this.#sql<StreamRow>`
      SELECT * FROM ${this.#tables.streams} WHERE stream_id = ${streamId}
    `;
    return rows[0];
  }

  /**
   * One stream's state alone — the narrow read for the append fence and the
   * reader loop's liveness checks, which need neither the metadata column
   * nor the (live-stale) counters of the full row.
   */
  #state(streamId: string): StreamState | undefined {
    const rows = this.#sql<{ state: StreamState }>`
      SELECT state FROM ${this.#tables.streams} WHERE stream_id = ${streamId}
    `;
    return rows[0]?.state;
  }

  /**
   * The chunk log's tail: the next append sequence and the newest chunk's
   * timestamp. One PK-served read (`ORDER BY seq DESC LIMIT 1`), and the
   * single derivation point for every cursor and per-append-liveness
   * consumer — while a stream is live, the chunk log is authoritative and
   * the stream row's `chunk_count`/`updated_at` are not maintained.
   */
  #tail(streamId: string): { nextSeq: number; lastChunkAt: number | null } {
    const tail = this.#blockTail(streamId);
    return tail
      ? { nextSeq: tail.seq_to, lastChunkAt: tail.updated_at }
      : { nextSeq: 0, lastChunkAt: null };
  }

  /** The open block: one PK-served read (`ORDER BY block DESC LIMIT 1`). */
  #blockTail(streamId: string) {
    this.#foldLegacyChunks(streamId);
    return this.#sql<{
      block: number;
      seq_to: number;
      updated_at: number;
      len: number;
    }>`
      SELECT block, seq_to, updated_at, length(body) AS len
      FROM ${this.#tables.blocks}
      WHERE stream_id = ${streamId}
      ORDER BY block DESC
      LIMIT 1
    `[0];
  }

  /**
   * Schema v1 → v2 is lazy: the per-chunk `cf_agents_stream_chunks` rows of
   * ONE stream are folded into blocks the first time that stream is
   * touched (a tail read before an append or settle, a replay, a delete).
   * Startup never pays for the whole legacy log, so an object that let a
   * large log accumulate still boots within its memory budget; each fold
   * pages through its stream's rows and writes whole blocks, not one row
   * per chunk. The table is dropped once the last stream's rows are gone.
   */
  #foldLegacyChunks(streamId: string): void {
    if (!this.#legacyChunkTable) return;
    this.lifecycle.storage.transactionSync(() => {
      const tail = this.#sql<{ block: number; seq_to: number }>`
        SELECT block, seq_to FROM ${this.#tables.blocks}
        WHERE stream_id = ${streamId}
        ORDER BY block DESC
        LIMIT 1
      `[0];
      let block = (tail?.block ?? -1) + 1;
      let seq = tail?.seq_to ?? 0;
      let body = "";
      let seqFrom = seq;
      let createdAt = 0;
      let updatedAt = 0;
      const flush = () => {
        if (body === "") return;
        this.#sql`
          INSERT INTO ${this.#tables.blocks}
            (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
          VALUES
            (${streamId}, ${block}, ${seqFrom}, ${seq}, ${body}, ${createdAt}, ${updatedAt})
        `;
        block += 1;
        body = "";
        seqFrom = seq;
      };
      let after = -1;
      for (;;) {
        const rows = this.#sql<{
          seq: number;
          chunk: string;
          created_at: number;
        }>`
          SELECT seq, chunk, created_at FROM cf_agents_stream_chunks
          WHERE stream_id = ${streamId} AND seq > ${after}
          ORDER BY seq ASC
          LIMIT ${LEGACY_FOLD_PAGE_ROWS}
        `;
        for (const row of rows) {
          if (
            body !== "" &&
            body.length + row.chunk.length + 1 > BLOCK_MAX_CHARS
          ) {
            flush();
          }
          if (body === "") createdAt = row.created_at;
          body = body === "" ? row.chunk : `${body},${row.chunk}`;
          updatedAt = row.created_at;
          seq += 1;
          after = row.seq;
        }
        if (rows.length < LEGACY_FOLD_PAGE_ROWS) break;
      }
      flush();
      if (after >= 0) {
        this.#sql`DELETE FROM cf_agents_stream_chunks WHERE stream_id = ${streamId}`;
      }
      this.#dropLegacyChunkTableIfEmpty();
    });
  }

  #hasLegacyChunkTable(): boolean {
    return hasTable(this.lifecycle.storage.sql, "cf_agents_stream_chunks");
  }

  #dropLegacyChunkTableIfEmpty(): void {
    const remaining = this.#sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM (SELECT 1 FROM cf_agents_stream_chunks LIMIT 1)
    `[0].n;
    if (remaining > 0) return;
    this.#sqlWrite("DROP TABLE cf_agents_stream_chunks", []);
    this.#legacyChunkTable = false;
    // Nothing a released version reads is left: its version key goes too.
    this.lifecycle.storage.kv.delete(this.#schemaVersionKey);
  }

  #rowToStatus(row: StreamRow): StreamStatus {
    // A live row's stored counters are stale by design (appends write only
    // the chunk log), so cursor and updatedAt are derived from the tail;
    // terminal rows were stamped exact at settle and read straight through.
    let cursor = row.chunk_count;
    let updatedAt = row.updated_at;
    if (row.state === "streaming") {
      const tail = this.#tail(row.stream_id);
      cursor = tail.nextSeq;
      if (tail.lastChunkAt !== null && tail.lastChunkAt > updatedAt) {
        updatedAt = tail.lastChunkAt;
      }
    }
    return {
      streamId: row.stream_id,
      state: row.state,
      cursor,
      ...(row.tag !== null ? { tag: row.tag } : {}),
      ...(row.metadata !== null
        ? {
            metadata: JSON.parse(row.metadata) as Record<string, StreamJson>
          }
        : {}),
      ...(row.error_message !== null ? { error: row.error_message } : {}),
      createdAt: row.created_at,
      updatedAt,
      ...(row.closed_at !== null ? { closedAt: row.closed_at } : {})
    };
  }

  /**
   * Whether this instance's counters table exists, once a read or write
   * found out: a read of a missing table then costs nothing, not a failed
   * query and a probe each time. Only {@link #writeCounter} creates it.
   */
  #countersTable: boolean | undefined;

  /** Run a counter write, making the counters table on the first one. */
  #writeCounter(query: string, name: string, value: number): void {
    const sql = this.lifecycle.storage.sql;
    // PROBE nofail (not for merge): made first when it is not there.
    if (
      this.#countersTable !== true &&
      !hasTable(sql, this.#tables.counters.name)
    ) {
      sql.exec(`CREATE TABLE IF NOT EXISTS ${this.#tables.counters} (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      ) WITHOUT ROWID`);
    }
    try {
      sql.exec(query, name, value);
      this.#countersTable = true;
      return;
    } catch (cause) {
      if (hasTable(sql, this.#tables.counters.name)) {
        throw new SqlError(query, cause);
      }
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS ${this.#tables.counters} (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    ) WITHOUT ROWID`);
    sql.exec(query, name, value);
    this.#countersTable = true;
  }

  #ensureTables(): void {
    const rawSql = (query: string) => {
      try {
        this.lifecycle.storage.sql.exec(query);
      } catch (cause) {
        throw new SqlError(query, cause);
      }
    };
    // The chunk table is WITHOUT ROWID: Cloudflare bills index maintenance
    // as rows written, and an ordinary rowid table maintains a hidden
    // UNIQUE index for its PRIMARY KEY — one extra billed row on every
    // INSERT and DELETE. WITHOUT ROWID makes the PK the table itself, so a
    // chunk append bills exactly one row (see the write-accounting test).
    // The stream metadata table deliberately stays a rowid table: rowid is
    // the insertion-order tiebreak that keeps "newest first" deterministic
    // when rows share a created_at millisecond (stream ids are random),
    // and it costs one billed row per stream open — per turn, never per
    // chunk.
    rawSql(`
      CREATE TABLE IF NOT EXISTS ${this.#tables.streams} (
        stream_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN (
          'streaming', 'completed', 'errored'
        )),
        tag TEXT,
        metadata TEXT,
        error_message TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER
      )`);
    rawSql(`
      CREATE INDEX IF NOT EXISTS ${this.store.index("streams_tag")}
      ON ${this.#tables.streams}(tag, created_at)
    `);
    rawSql(`
      CREATE TABLE IF NOT EXISTS ${this.#tables.blocks} (
        stream_id TEXT NOT NULL,
        block INTEGER NOT NULL,
        seq_from INTEGER NOT NULL,
        seq_to INTEGER NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (stream_id, block)
      ) WITHOUT ROWID`);
  }

  #emit(type: string, payload: Record<string, unknown>): void {
    this.lifecycle.events.emit(type, payload);
  }
}
