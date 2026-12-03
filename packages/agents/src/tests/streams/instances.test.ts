import { describe, expect, it } from "vitest";
import { Streams } from "../../streams";
import { moveReleaseStreams } from "../../streams/release-migration";
import type { StreamChunk } from "../../streams";
import { withCapabilityHarness } from "../shared/capability-harness";
import { describeInstanceConformance } from "../shared/instance-conformance";

/**
 * More than one Streams in one object (INSTANCES.md, I2): a named instance
 * has its own tables, index and schema key; the default keeps today's.
 */

const BATCH = { maxChunks: 4, maxBytes: 1_000_000 };

async function collect(
  iterator: AsyncGenerator<StreamChunk, void, undefined>
): Promise<unknown[]> {
  const chunks: unknown[] = [];
  for await (const chunk of iterator) chunks.push(chunk.chunk);
  return chunks;
}

/** Append `n` chunks through the buffered path, as a log does. */
function appendBuffered(streams: Streams, streamId: string, n: number) {
  const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
  for (let i = 0; i < n; i++) {
    const json = JSON.stringify({ i });
    sync.appendJson(streamId, json, json.length, BATCH);
  }
}

/** A closed stream, a live tagged one, and a buffered log trimmed. */
async function smoke(streams: Streams) {
  const writer = await streams.open("s1", { tag: "t", metadata: { a: 1 } });
  writer.append("one");
  writer.append("two");
  writer.close();
  const live = await streams.open("s2", { tag: "t" });
  live.append("live");
  const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
  sync.ensureTables();
  sync.insertStream("log", null, { epoch: "e" });
  appendBuffered(streams, "log", 40);
  sync.flush("log");
  sync.trim("log", { maxChunks: 8, maxBytes: 1_000_000 });
  (await streams.open("gone")).close();
  await streams.delete("gone");
}

describe("Streams instances", () => {
  describeInstanceConformance({
    kind: "streams",
    make: (name) => new Streams({ name }),
    smoke
  });

  it("keeps the default instance on the released table, index and key names", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      const { lifecycle, capability } = install(new Streams());
      await lifecycle.start();
      await smoke(capability);
      const names = storage.sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master
           WHERE name LIKE '%cf_agents_stream%' AND name NOT LIKE 'sqlite_%'
           ORDER BY name`
        )
        .toArray()
        .map((row) => row.name);
      expect(names).toEqual([
        "cf_agents_stream_blocks",
        "cf_agents_streams",
        "idx_cf_agents_streams_tag"
      ]);
      expect(
        storage.kv.get<Record<string, number>>("cf_agents:schema_versions")
          ?.streams
      ).toBe(2);
    });
  });

  it("keeps the same stream id and tag apart in two instances", async () => {
    await withCapabilityHarness(async ({ install }) => {
      const plain = new Streams();
      const audit = new Streams({ name: "audit" });
      const { lifecycle } = install(plain);
      lifecycle.use(audit);
      await lifecycle.start();

      const a = await plain.open("s1", { tag: "t" });
      a.append("default");
      a.close();
      const b = await audit.open("s1", { tag: "t" });
      b.append("audit-1");
      b.append("audit-2");

      expect(await collect(plain.read("s1"))).toEqual(["default"]);
      expect((await audit.status("s1"))?.state).toBe("streaming");
      expect((await audit.status("s1"))?.cursor).toBe(2);
      expect((await plain.status("s1"))?.state).toBe("completed");
      expect((await plain.list({ tag: "t" })).map((s) => s.cursor)).toEqual([
        1
      ]);
      expect((await audit.list({ tag: "t" })).map((s) => s.cursor)).toEqual([
        2
      ]);
      expect(
        audit.__DO_NOT_USE_WILL_BREAK__sync().rowsByTag("t", "streaming")
      ).toHaveLength(1);
      expect(
        plain.__DO_NOT_USE_WILL_BREAK__sync().rowsByTag("t", "streaming")
      ).toHaveLength(0);

      expect(await plain.delete("s1")).toBe(true);
      expect(await plain.status("s1")).toBeNull();
      expect((await audit.status("s1"))?.cursor).toBe(2);
      b.close();
      expect(await collect(audit.read("s1"))).toEqual(["audit-1", "audit-2"]);
    });
  });

  it("batches, leaves a hole after a lost buffer and trims the same on a named instance", async () => {
    await withCapabilityHarness(async ({ install }) => {
      const plain = new Streams();
      const audit = new Streams({ name: "audit" });
      const { lifecycle } = install(plain);
      lifecycle.use(audit);
      await lifecycle.start();

      const run = (streams: Streams) => {
        const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
        sync.ensureTables();
        sync.insertStream("log", null, { epoch: "e" });
        appendBuffered(streams, "log", 6);
        sync.flush("log");
        appendBuffered(streams, "log", 30);
        sync.flush("log");
        sync.trim("log", { maxChunks: 8, maxBytes: 1_000_000 });
        return {
          bounds: sync.bounds("log"),
          rows: sync.readChunks("log", 0, 100).map((row) => row.seq)
        };
      };
      expect(run(audit)).toEqual(run(plain));
    });
  });

  it("drops a buffer whose write failed and leaves the same hole on a named instance", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      const plain = new Streams();
      const audit = new Streams({ name: "audit" });
      const { lifecycle } = install(plain);
      lifecycle.use(audit);
      await lifecycle.start();

      const run = (streams: Streams, table: string) => {
        const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
        sync.insertStream("log", null, { epoch: "e" });
        appendBuffered(streams, "log", 3);
        sync.flush("log");
        appendBuffered(streams, "log", 2);
        storage.sql.exec(
          `CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table}
           BEGIN SELECT RAISE(ABORT, 'planted'); END`
        );
        expect(() => sync.flush("log")).toThrow(/planted/);
        storage.sql.exec(`DROP TRIGGER fail_${table}`);
        appendBuffered(streams, "log", 2);
        sync.flush("log");
        return {
          bounds: sync.bounds("log"),
          dropped: [3, 4, 5].map((seq) => sync.holds("log", seq)),
          rows: sync.readChunks("log", 0, 100).map((row) => row.seq)
        };
      };
      const named = run(audit, "cf_agents_stream_blocks__n_audit");
      expect(named.dropped).toEqual([false, false, false]);
      expect(named).toEqual(run(plain, "cf_agents_stream_blocks"));
    });
  });

  /** The release's stream tables (schema v2), a settled and a live stream. */
  function seedReleasedStreams(sql: SqlStorage): void {
    sql.exec(`CREATE TABLE cf_agents_streams (
      stream_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('streaming', 'completed', 'errored')),
      tag TEXT, metadata TEXT, error_message TEXT,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER)`);
    sql.exec(`CREATE INDEX idx_cf_agents_streams_tag
      ON cf_agents_streams(tag, created_at)`);
    sql.exec(`CREATE TABLE cf_agents_stream_blocks (
      stream_id TEXT NOT NULL, block INTEGER NOT NULL,
      seq_from INTEGER NOT NULL, seq_to INTEGER NOT NULL, body TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (stream_id, block)) WITHOUT ROWID`);
    sql.exec(`INSERT INTO cf_agents_streams
      (stream_id, state, tag, chunk_count, created_at, updated_at, closed_at)
      VALUES ('done', 'completed', 'chat', 2, 1, 2, 2),
             ('live', 'streaming', 'chat', 0, 3, 3, NULL)`);
    sql.exec(`INSERT INTO cf_agents_stream_blocks VALUES
      ('done', 0, 0, 2, '{"type":"text","text":"a"},{"type":"text","text":"b"}', 1, 2),
      ('live', 0, 0, 1, '{"type":"text","text":"c"}', 3, 3)`);
  }

  /** Every stream table and index of the object: names, columns, keys. */
  function streamStorage(storage: DurableObjectStorage): unknown {
    const names = [
      ...storage.sql.exec<{ type: string; name: string }>(
        `SELECT type, name FROM sqlite_master
         WHERE name LIKE '%cf_agents_stream%' AND name NOT LIKE 'sqlite_%'
         ORDER BY name`
      )
    ];
    return {
      objects: names.map((entry) => `${entry.type} ${entry.name}`),
      columns: names
        .filter((entry) => entry.type === "table")
        .map((entry) => [
          entry.name,
          [
            ...storage.sql.exec<{ name: string; type: string; pk: number }>(
              `SELECT name, type, pk FROM pragma_table_info('${entry.name}')`
            )
          ].map((column) => `${column.name} ${column.type} ${column.pk}`)
        ]),
      key: storage.kv.get("cf_agents:streams_schema_version")
    };
  }

  it("the release migration's step gives a host's instance the release's streams: a live one goes on, and the storage is a born-here object's", async () => {
    const upgraded = await withCapabilityHarness(
      async ({ install, storage }) => {
        seedReleasedStreams(storage.sql);
        storage.kv.put("cf_agents:streams_schema_version", 2);
        const step = moveReleaseStreams("audit");
        storage.transactionSync(() =>
          step({ sql: storage.sql, kv: storage.kv })
        );
        // Run again, it finds nothing to do.
        storage.transactionSync(() =>
          step({ sql: storage.sql, kv: storage.kv })
        );

        const own = new Streams({ name: "audit" });
        await install(own).lifecycle.start();
        expect(await collect(own.read("done"))).toEqual([
          { type: "text", text: "a" },
          { type: "text", text: "b" }
        ]);
        expect(
          (await own.list({ tag: "chat" })).map((s) => s.streamId)
        ).toEqual(expect.arrayContaining(["done", "live"]));
        // The live stream goes on where it was.
        const resumed = await own.open("live");
        expect(resumed.cursor).toBe(1);
        resumed.append({ type: "text", text: "d" });
        resumed.close();
        expect(await collect(own.read("live"))).toHaveLength(2);
        return streamStorage(storage);
      }
    );
    const bornHere = await withCapabilityHarness(
      async ({ install, storage }) => {
        const own = new Streams({ name: "audit" });
        await install(own).lifecycle.start();
        (await own.open("s")).close();
        return streamStorage(storage);
      }
    );
    expect(upgraded).toEqual(bornHere);
  });

  it("the release migration's step in a sub-agent copies the release's streams and empties its tables: none is dropped or renamed", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      seedReleasedStreams(storage.sql);
      storage.kv.put("cf_agents:streams_schema_version", 2);
      // What a parent stores on a sub-agent it creates.
      storage.kv.put("cf_agents_is_facet", true);
      const released = (streamStorage(storage) as { objects: string[] })
        .objects;
      const step = moveReleaseStreams("audit");
      storage.transactionSync(() => step({ sql: storage.sql, kv: storage.kv }));

      const rows = (table: string) =>
        [...storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`)][0].n;
      // The release's tables and index are still there, holding no row.
      expect((streamStorage(storage) as { objects: string[] }).objects).toEqual(
        expect.arrayContaining(released)
      );
      expect([
        rows("cf_agents_streams"),
        rows("cf_agents_stream_blocks")
      ]).toEqual([0, 0]);
      expect(
        storage.kv.get("cf_agents:streams_schema_version")
      ).toBeUndefined();
      // Run again, it copies nothing twice.
      storage.transactionSync(() => step({ sql: storage.sql, kv: storage.kv }));
      expect([
        rows("cf_agents_streams__n_audit"),
        rows("cf_agents_stream_blocks__n_audit")
      ]).toEqual([2, 2]);

      const own = new Streams({ name: "audit" });
      await install(own).lifecycle.start();
      expect(await collect(own.read("done"))).toEqual([
        { type: "text", text: "a" },
        { type: "text", text: "b" }
      ]);
      const resumed = await own.open("live");
      expect(resumed.cursor).toBe(1);
    });
  });

  it("the release migration's step run late in a sub-agent, after the instance started and holds streams: no duplicate, none lost, a stream it already holds untouched", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      // What a parent stores on a sub-agent it creates.
      storage.kv.put("cf_agents_is_facet", true);
      // This version's instance has started and written: a stream of its
      // own, and the release's live stream the host already moved over and
      // went on with.
      const own = new Streams({ name: "audit" });
      await install(own).lifecycle.start();
      (await own.open("made-here", { tag: "chat" })).close();
      const moved = await own.open("live", { tag: "chat" });
      moved.append({ type: "text", text: "c" });
      moved.append({ type: "text", text: "d" });
      moved.append({ type: "text", text: "e" });
      moved.close();

      seedReleasedStreams(storage.sql);
      // The release's copy of that stream has a second block the instance's
      // does not: it must not be added to the instance's stream.
      storage.sql.exec(`INSERT INTO cf_agents_stream_blocks VALUES
        ('live', 1, 1, 2, '{"type":"text","text":"stale"}', 3, 3)`);
      storage.kv.put("cf_agents:streams_schema_version", 2);
      const step = moveReleaseStreams("audit");
      step({ sql: storage.sql, kv: storage.kv });
      step({ sql: storage.sql, kv: storage.kv });

      const ids = [
        ...storage.sql.exec<{ stream_id: string; n: number }>(
          `SELECT s.stream_id AS stream_id,
             (SELECT COUNT(*) FROM cf_agents_stream_blocks__n_audit b
              WHERE b.stream_id = s.stream_id) AS n
           FROM cf_agents_streams__n_audit s ORDER BY s.stream_id`
        )
      ].map((row) => `${row.stream_id}:${row.n}`);
      // Each stream once; the release's settled one came over with its
      // block; the one the instance already held kept its own blocks.
      expect(ids).toEqual(["done:1", "live:1", "made-here:0"]);
      expect(await collect(own.read("done"))).toEqual([
        { type: "text", text: "a" },
        { type: "text", text: "b" }
      ]);
      expect(await collect(own.read("live"))).toEqual([
        { type: "text", text: "c" },
        { type: "text", text: "d" },
        { type: "text", text: "e" }
      ]);
      expect((await own.status("live"))?.state).toBe("completed");
      // The release's tables are there, holding no row.
      expect(
        [
          ...storage.sql.exec<{ n: number }>(
            `SELECT (SELECT COUNT(*) FROM cf_agents_streams) +
               (SELECT COUNT(*) FROM cf_agents_stream_blocks) AS n`
          )
        ][0].n
      ).toBe(0);
    });
  });

  it("the release migration's step leaves the tables while a per-chunk table older than the release is there", async () => {
    await withCapabilityHarness(async ({ storage }) => {
      seedReleasedStreams(storage.sql);
      storage.sql.exec(
        "CREATE TABLE cf_agents_stream_chunks (stream_id TEXT, seq INTEGER, chunk TEXT, created_at INTEGER)"
      );
      const before = streamStorage(storage);
      moveReleaseStreams("audit")({ sql: storage.sql, kv: storage.kv });
      expect(streamStorage(storage)).toEqual(before);
    });
  });

  it("reads streams written by the released version as the default instance's", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      // The released schema (v2) and its rows, as the release wrote them:
      // a settled stream and a live one mid-turn.
      const sql = storage.sql;
      await storage.put("cf_agents:streams_schema_version", 2);
      sql.exec(`CREATE TABLE cf_agents_streams (
        stream_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('streaming', 'completed', 'errored')),
        tag TEXT, metadata TEXT, error_message TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER)`);
      sql.exec(`CREATE INDEX idx_cf_agents_streams_tag
        ON cf_agents_streams(tag, created_at)`);
      sql.exec(`CREATE TABLE cf_agents_stream_blocks (
        stream_id TEXT NOT NULL, block INTEGER NOT NULL,
        seq_from INTEGER NOT NULL, seq_to INTEGER NOT NULL, body TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (stream_id, block)) WITHOUT ROWID`);
      sql.exec(`INSERT INTO cf_agents_streams
        (stream_id, state, tag, chunk_count, created_at, updated_at, closed_at)
        VALUES ('done', 'completed', 'chat', 2, 1, 2, 2),
               ('live', 'streaming', 'chat', 0, 3, 3, NULL)`);
      sql.exec(`INSERT INTO cf_agents_stream_blocks VALUES
        ('done', 0, 0, 2, '{"type":"text","text":"a"},{"type":"text","text":"b"}', 1, 2),
        ('live', 0, 0, 1, '{"type":"text","text":"c"}', 3, 3)`);

      const plain = new Streams();
      const audit = new Streams({ name: "audit" });
      const { lifecycle } = install(plain);
      lifecycle.use(audit);
      await lifecycle.start();

      expect(await collect(plain.read("done"))).toEqual([
        { type: "text", text: "a" },
        { type: "text", text: "b" }
      ]);
      expect((await plain.status("live"))?.cursor).toBe(1);
      expect(await audit.status("done")).toBeNull();
      expect(await audit.list()).toEqual([]);
      // The live stream goes on where it was.
      const resumed = await plain.open("live");
      resumed.append({ type: "text", text: "d" });
      resumed.close();
      expect(await collect(plain.read("live"))).toHaveLength(2);
      expect(
        storage.kv.get<Record<string, number>>("cf_agents:schema_versions")?.[
          "streams/audit"
        ]
      ).toBe(2);
    });
  });

  it("leaves schema v1's chunk table to the default instance", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      const sql = storage.sql;
      await storage.put("cf_agents:streams_schema_version", 1);
      sql.exec(`CREATE TABLE cf_agents_streams (
        stream_id TEXT PRIMARY KEY, state TEXT NOT NULL, tag TEXT, metadata TEXT,
        error_message TEXT, chunk_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER)`);
      sql.exec(`CREATE TABLE cf_agents_stream_chunks (
        stream_id TEXT NOT NULL, seq INTEGER NOT NULL, chunk TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (stream_id, seq)) WITHOUT ROWID`);
      sql.exec(
        `INSERT INTO cf_agents_streams (stream_id, state, chunk_count, created_at, updated_at)
         VALUES ('old', 'streaming', 2, 1, 1)`
      );
      sql.exec(
        `INSERT INTO cf_agents_stream_chunks VALUES ('old', 0, '"x"', 1), ('old', 1, '"y"', 2)`
      );

      const plain = new Streams();
      const audit = new Streams({ name: "audit" });
      const { lifecycle } = install(audit);
      lifecycle.use(plain);
      await lifecycle.start();

      // The named instance has its own stream "old", and touching it folds
      // nothing of the default's.
      const own = await audit.open("old");
      own.append("mine");
      own.close();
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM cf_agents_stream_chunks"
          )
          .one().n
      ).toBe(2);
      expect(await collect(audit.read("old"))).toEqual(["mine"]);

      const old = await plain.open("old");
      old.close();
      expect(await collect(plain.read("old"))).toEqual(["x", "y"]);
      expect(
        sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name = 'cf_agents_stream_chunks'"
          )
          .toArray()
      ).toEqual([]);
    });
  });

  it("starts with no sqlite_master read, and probes for v1 chunks only on an object that had a schema", async () => {
    const queries = async (
      storage: DurableObjectStorage,
      fn: () => Promise<void>
    ): Promise<string[]> => {
      const sql = storage.sql;
      const exec = sql.exec.bind(sql);
      const seen: string[] = [];
      sql.exec = ((query: string, ...params: SqlStorageValue[]) => {
        seen.push(query);
        return exec(query, ...params);
      }) as typeof sql.exec;
      try {
        await fn();
      } finally {
        sql.exec = exec;
      }
      return seen;
    };
    await withCapabilityHarness(async ({ install, storage }) => {
      const { lifecycle } = install(new Streams());
      const fresh = await queries(storage, () => lifecycle.start());
      expect(
        fresh.filter((q) => /sqlite_master|stream_chunks/.test(q))
      ).toEqual([]);
    });
    await withCapabilityHarness(async ({ install, storage }) => {
      await storage.put("cf_agents:streams_schema_version", 2);
      const { lifecycle } = install(new Streams());
      const started = await queries(storage, () => lifecycle.start());
      expect(started.filter((q) => /sqlite_master/.test(q))).toEqual([]);
      expect(started.filter((q) => /stream_chunks/.test(q))).toEqual([
        "SELECT 1 FROM [cf_agents_stream_chunks] LIMIT 0"
      ]);
    });
  });

  it("folds a named instance's released version key into the record", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      storage.kv.put("cf_agents:streams/audit:streams_schema_version", 2);
      const plain = new Streams();
      const audit = new Streams({ name: "audit" });
      const { lifecycle } = install(plain);
      lifecycle.use(audit);
      await lifecycle.start();

      expect(
        storage.kv.get<Record<string, number>>("cf_agents:schema_versions")?.[
          "streams/audit"
        ]
      ).toBe(2);
      // A named instance never had v1 chunks: its key goes at once.
      expect(
        storage.kv.get("cf_agents:streams/audit:streams_schema_version")
      ).toBe(undefined);
    });
  });
});
