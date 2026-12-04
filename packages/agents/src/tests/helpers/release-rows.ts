/**
 * The ROWS of Sessions and Streams across the upgrade, for the migration
 * units M8 (Sessions) and M9 (Streams). `release-storage.ts` compares what
 * the storage is made of; this compares what it holds:
 *
 * - `withSessionsExtras(dump)` adds to a release dump what the recorded
 *   objects did not have: a compaction over the start of the transcript and
 *   a message stored in continuation chunks, both in the release's own
 *   table shapes.
 * - `heldRows(ctx)` reads every row of every Sessions and Streams table,
 *   whatever instance the table belongs to.
 * - `releaseRowsNotKept(dump, rows)` lists each row the release left that
 *   is not there any more with the same values.
 *
 * A Streams table may be renamed by the migration to the instance a class
 * uses (`cf_agents_streams` to `cf_agents_streams__c_think_2dharness`): a
 * release row is looked for in the table of its name and in every instance
 * of it. A compaction keeps its seven release columns; `resume_id` is this
 * version's and is checked by its own assertion.
 */
import type { ReleaseDump } from "./release-storage";

type Row = Record<string, unknown>;

/** The tables whose rows M8 and M9 answer for, by the release's names. */
export const SESSIONS_TABLES = [
  "cf_agents_session_messages",
  "cf_agents_session_message_chunks",
  "cf_agents_session_compactions",
  "cf_agents_session_config",
  "cf_agents_session_attachment_meta",
  "cf_agents_session_attachment_chunks",
  "cf_agents_session_attachment_refs",
  "cf_agents_context_blocks"
] as const;
export const STREAMS_TABLES = [
  "cf_agents_streams",
  "cf_agents_stream_blocks"
] as const;

/** What names one row of a table: its primary key in the release. */
const KEYS: Record<string, string[]> = {
  cf_agents_session_messages: ["session_id", "id"],
  cf_agents_session_message_chunks: ["session_id", "id", "idx"],
  cf_agents_session_compactions: ["session_id", "id"],
  cf_agents_session_config: ["session_id", "key"],
  cf_agents_session_attachment_meta: ["hash"],
  cf_agents_session_attachment_chunks: ["hash", "idx"],
  cf_agents_session_attachment_refs: ["session_id", "message_id", "hash"],
  cf_agents_context_blocks: ["label"],
  cf_agents_streams: ["stream_id"],
  cf_agents_stream_blocks: ["stream_id", "block"]
};

/** The compaction and the chunked message `withSessionsExtras` adds. */
export const EXTRA_COMPACTION_ID = "cmp-release-1";
/** The stream that had ended, with one block, `withSessionsExtras` adds. */
export const EXTRA_ENDED_STREAM_ID = "stream-release-ended";
export const EXTRA_SUMMARY = "SUMMARY of the first exchange, by the release.";

/**
 * The dump with a compaction over its first exchange and its third message
 * stored in two continuation chunks, as the release stores them: the
 * message row keeps the head of the content, `content_chunks` says how many
 * rows continue it. A dump with a stream gets a second one that had ended,
 * with one block: the recorded objects hold only a reply still streaming.
 * Returns the ids a test needs to say what must be read.
 */
export function withSessionsExtras(dump: ReleaseDump): {
  dump: ReleaseDump;
  /** The messages the compaction covers, in order. */
  compacted: string[];
  /** The message stored in chunks, and its whole content. */
  chunked: { id: string; content: string };
} {
  if (!dump.rowsAreComplete) {
    throw new Error("withSessionsExtras needs a dump that holds every row");
  }
  const copy = JSON.parse(JSON.stringify(dump)) as ReleaseDump;
  const messages = (copy.tables.cf_agents_session_messages?.rows ??
    []) as Row[];
  const path = [...messages].sort((a, b) => Number(a.seq) - Number(b.seq));
  if (path.length < 4) {
    throw new Error("withSessionsExtras needs a transcript of four messages");
  }
  const [first, second, third] = path;
  const sessionId = String(first.session_id ?? "");

  const compactions = (copy.tables.cf_agents_session_compactions ??= {
    rows: []
  });
  compactions.rows = [
    ...(compactions.rows ?? []),
    {
      session_id: sessionId,
      id: EXTRA_COMPACTION_ID,
      seq: 1,
      summary: EXTRA_SUMMARY,
      from_message_id: first.id,
      to_message_id: second.id,
      created_at: Number(second.created_at) + 1
    }
  ];
  compactions.n = compactions.rows.length;

  const whole = String(third.content);
  const cut = Math.floor(whole.length / 3);
  third.content = whole.slice(0, cut);
  third.content_chunks = 2;
  const chunks = (copy.tables.cf_agents_session_message_chunks ??= {
    rows: []
  });
  chunks.rows = [
    ...(chunks.rows ?? []),
    {
      session_id: sessionId,
      id: third.id,
      idx: 0,
      content: whole.slice(cut, 2 * cut)
    },
    {
      session_id: sessionId,
      id: third.id,
      idx: 1,
      content: whole.slice(2 * cut)
    }
  ];
  chunks.n = chunks.rows.length;

  const streams = copy.tables.cf_agents_streams;
  const blocks = copy.tables.cf_agents_stream_blocks;
  const open = (streams?.rows ?? [])[0] as Row | undefined;
  if (streams && blocks && open) {
    const at = Number(open.created_at) - 60_000;
    streams.rows = [
      {
        stream_id: EXTRA_ENDED_STREAM_ID,
        state: "completed",
        tag: "ended-before",
        metadata: open.metadata,
        error_message: null,
        chunk_count: 2,
        created_at: at,
        updated_at: at + 1_000,
        closed_at: at + 1_000
      },
      ...(streams.rows ?? [])
    ];
    streams.n = streams.rows.length;
    blocks.rows = [
      {
        stream_id: EXTRA_ENDED_STREAM_ID,
        block: 0,
        seq_from: 0,
        // Two chunks, written in one go: positions 0 and 1, `seq_to` the
        // position after the last, as `chunk_count` says.
        seq_to: 2,
        body: JSON.stringify([
          JSON.stringify({ type: "text-delta", id: "t", delta: "ended " }),
          JSON.stringify({ type: "text-delta", id: "t", delta: "before" })
        ]),
        created_at: at,
        updated_at: at + 1_000
      },
      ...(blocks.rows ?? [])
    ];
    blocks.n = blocks.rows.length;
  }

  return {
    dump: copy,
    compacted: [String(first.id), String(second.id)],
    chunked: { id: String(third.id), content: whole }
  };
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** A stored value as a test can compare it: a blob as its base64. */
function comparable(value: unknown): unknown {
  if (value instanceof ArrayBuffer) {
    let text = "";
    for (const byte of new Uint8Array(value)) text += String.fromCharCode(byte);
    return { $blob: btoa(text) };
  }
  return value ?? null;
}

/** The release table a table belongs to: itself, or what it is an instance of. */
function familyOf(table: string): string | undefined {
  const base = table.split("__")[0];
  return base in KEYS ? base : undefined;
}

/**
 * Every row of every Sessions and Streams table the object has, by table
 * name, each table's rows in the order of its release key. Reads only.
 */
export function heldRows(ctx: DurableObjectState): Record<string, Row[]> {
  const sql = ctx.storage.sql;
  const held: Record<string, Row[]> = {};
  const tables = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    )
    .toArray()
    .map((row) => row.name);
  for (const table of tables) {
    const family = familyOf(table);
    if (family === undefined) continue;
    const columns = new Set(
      sql
        .exec<{ name: string }>(`PRAGMA table_info(${quoted(table)})`)
        .toArray()
        .map((row) => row.name)
    );
    const order = KEYS[family].filter((column) => columns.has(column));
    held[table] = sql
      .exec(
        `SELECT * FROM ${quoted(table)}${order.length > 0 ? ` ORDER BY ${order.map(quoted).join(", ")}` : ""}`
      )
      .toArray()
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([column, value]) => [
            column,
            comparable(value)
          ])
        )
      );
  }
  return held;
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));

/**
 * Each row the release left in a Sessions or Streams table that the object
 * no longer holds with the same values, one line a row, in a fixed order.
 * Only the release's columns are compared: a column this version adds is
 * not a difference. `except` names columns a unit is allowed to rewrite
 * (`"table.column"`); say why at the call. For a Streams table they hold
 * only for a stream the release left still streaming and its blocks: one
 * that had ended is compared in every column. `readFrom` says which tables the
 * class under test reads (the default ones and its own instance's): a row
 * held only in another instance's table is stored but never read, and
 * counts as gone. Without it every instance counts.
 */
export function releaseRowsNotKept(
  dump: ReleaseDump,
  rows: Record<string, Row[]>,
  except: readonly string[] = [],
  readFrom: (table: string) => boolean = () => true
): string[] {
  const lines: string[] = [];
  const stillStreaming = new Set(
    ((dump.tables.cf_agents_streams?.rows ?? []) as Row[])
      .filter((stream) => stream.state === "streaming")
      .map((stream) => String(stream.stream_id))
  );
  const mayMove = (table: string, row: Row) =>
    !(STREAMS_TABLES as readonly string[]).includes(table) ||
    stillStreaming.has(String(row.stream_id));
  for (const table of [...SESSIONS_TABLES, ...STREAMS_TABLES]) {
    const released = (dump.tables[table]?.rows ?? []) as Row[];
    const everywhere = Object.entries(rows).filter(
      ([name]) => familyOf(name) === table
    );
    // Where the class reads it, for "gone" and for what it holds; every
    // instance, for "held twice": a copy left where nobody reads it (a
    // table rows were copied from and not removed) is still a copy.
    const candidates = everywhere
      .filter(([name]) => readFrom(name))
      .flatMap(([, held]) => held);
    const copies = everywhere.flatMap(([, held]) => held);
    for (const row of released) {
      const key = KEYS[table];
      const name = key.map((column) => String(row[column])).join("/");
      const kept = candidates.filter((candidate) =>
        key.every((column) => same(candidate[column], row[column]))
      );
      if (kept.length === 0) {
        lines.push(`${table} ${name}: gone`);
        continue;
      }
      const held = copies.filter((candidate) =>
        key.every((column) => same(candidate[column], row[column]))
      ).length;
      if (held > 1) {
        lines.push(`${table} ${name}: held ${held} times`);
        continue;
      }
      for (const column of Object.keys(row)) {
        if (except.includes(`${table}.${column}`) && mayMove(table, row)) {
          continue;
        }
        if (!same(kept[0][column], row[column])) {
          lines.push(
            `${table} ${name}: ${column} was ${JSON.stringify(comparable(row[column]))?.slice(0, 80)}, is ${JSON.stringify(kept[0][column])?.slice(0, 80)}`
          );
        }
      }
    }
  }
  return lines;
}

/**
 * Each stream block that is not held beside its stream: a block is read
 * from the block table of the instance whose stream table holds its
 * stream, so a block left in another instance's table (the default one,
 * after its stream moved) is stored but never read. One line a block.
 */
export function blocksNotBesideTheirStream(
  rows: Record<string, Row[]>
): string[] {
  const lines: string[] = [];
  for (const [table, held] of Object.entries(rows)) {
    if (familyOf(table) !== "cf_agents_stream_blocks") continue;
    const instance = table.slice("cf_agents_stream_blocks".length);
    const streams = new Set(
      (rows[`cf_agents_streams${instance}`] ?? []).map((row) =>
        String(row.stream_id)
      )
    );
    for (const row of held) {
      if (!streams.has(String(row.stream_id))) {
        lines.push(
          `${table} ${String(row.stream_id)}/${String(row.block)}: its stream is not in cf_agents_streams${instance}`
        );
      }
    }
  }
  return lines;
}

/**
 * The rows once they have stopped changing: reads them until no work is
 * waiting (`busy` says so: a due alarm, for one) and `still` reads in a
 * row, `everyMs` apart, are the same, and returns that one. An upgraded
 * object continues work after its start (the cut reply, a queued request),
 * which writes rows without changing what the storage is made of: a
 * comparison made while that runs would differ from run to run. Fails
 * after `timeoutMs`.
 */
export async function settledRows(
  read: () => Promise<Record<string, Row[]>>,
  options: {
    busy?: () => Promise<boolean>;
    still?: number;
    everyMs?: number;
    timeoutMs?: number;
  } = {}
): Promise<Record<string, Row[]>> {
  const { busy, still = 10, everyMs = 200, timeoutMs = 20_000 } = options;
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  let same = 1;
  while (same < still || (busy !== undefined && (await busy()))) {
    if (Date.now() > deadline) {
      throw new Error(`the rows were still changing after ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
    const next = await read();
    if (JSON.stringify(next) === JSON.stringify(last)) {
      same += 1;
    } else {
      same = 1;
      last = next;
    }
  }
  return last;
}
