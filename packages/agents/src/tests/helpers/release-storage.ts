/**
 * Storage as the previous release left it, for upgrade tests, and the check
 * that an upgraded object ends with the storage of one born on this version.
 *
 * - `seedReleaseStorage(ctx, dump)` replaces an object's storage with a dump
 *   the release itself wrote. Call it from a fixture method, then end the
 *   isolate (`ctx.abort()`): the next call starts this version over it.
 * - `storageShape(ctx)` reads what the storage is made of: tables, their
 *   columns, their indexes, and the KV keys with ids masked.
 * - `expectBornHereShape(migrated, bornHere)` lists what differs.
 *
 * The shape is read from `PRAGMA table_info`, `table_list` and the index
 * pragmas, not by comparing `sqlite_master.sql`: `ALTER TABLE ... RENAME`
 * rewrites that text, so two tables with the same columns can carry
 * different text. What no pragma gives is read from that text, as SQLite
 * reads it: a table's CHECK constraints, a partial index's WHERE, and the
 * text of a trigger or a view.
 *
 * COMPARED: the tables; per table whether it has a rowid, whether it is
 * STRICT, its CHECK constraints, its columns (name, type, NOT NULL,
 * default, place in the primary key, order); its indexes (name, the key
 * columns with their order and collation, UNIQUE, a partial index's
 * WHERE); triggers and views; the KV keys, ids masked; whether an alarm is
 * set.
 *
 * NOT COMPARED: the rows (what a table holds is each migration unit's own
 * test; a table's row COUNT is read only for the sub-agent allowance, see
 * `shapeDifferences`); the KV VALUES; the alarm's TIME; foreign keys and generated
 * columns (none in these tables today); the page layout of the file.
 *
 * A FALSE difference this can report, never a hidden one: a name that
 * spells an SQL word keeps its quotes when read from SQL text, so
 * `CHECK ("key" > 0)` and `CHECK (key > 0)` read as two constraints though
 * SQLite takes both as the column. No table here has such a CHECK.
 */
import { expect } from "vitest";

/** A dump of one object, as `auditDump` of the audit probe writes it. */
export type ReleaseDump = {
  /** Which build wrote it (`rel` for the previous release). */
  build: string;
  /** Where the dump came from. */
  source?: string;
  /** `sqlite_master`, in name order. */
  master: Array<{
    type: string;
    name: string;
    tbl: string;
    sql: string | null;
  }>;
  /**
   * Per table: its columns, its row count and rows. In a sample dump
   * (`rowsAreComplete` not set) `rows` holds at most two rows with values
   * turned to text (a NULL reads `"null"`), and a table without a rowid has
   * `error` and no rows: such rows are not replayed.
   */
  tables: Record<
    string,
    {
      cols?: unknown[];
      n?: number;
      rows?: Array<Record<string, unknown>>;
      error?: string;
    }
  >;
  /**
   * Every KV key. In a sample dump a value is its text, cut at 400
   * characters: one that parses as JSON is stored as the parsed value.
   */
  kv: Record<string, unknown>;
  alarm: number | null;
  /**
   * Set by a dump that holds every row of every table with its real values
   * (a blob as `{ $blob: <base64> }`). Only then are rows replayed.
   */
  rowsAreComplete?: boolean;
};

type Sql = DurableObjectState["storage"]["sql"];

const isOurs = (name: string) =>
  !name.startsWith("_cf_") && !name.startsWith("sqlite_");

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

function userTables(sql: Sql): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    )
    .toArray()
    .map((row) => row.name)
    .filter(isOurs);
}

/**
 * Replaces the object's storage with the dump: every table and KV key the
 * object has is removed, then the dump's tables, indexes, views and
 * triggers are created from the release's own DDL, its KV keys are
 * written, and (for a complete dump) its rows are inserted. Its alarm is
 * NOT set here (see `armReleaseAlarm`).
 *
 * Returns what it left out, so a test can say so: tables whose rows a sample
 * dump does not hold.
 */
export async function seedReleaseStorage(
  ctx: DurableObjectState,
  dump: ReleaseDump,
  options: {
    /**
     * KV keys that stay the object's own: they are neither removed nor
     * taken from the dump. A sub-agent's identity keys, for one: the dump's
     * name another parent and child than the test's.
     */
    keepKey?: (key: string) => boolean;
  } = {}
): Promise<{ tablesSeededEmpty: string[] }> {
  const sql = ctx.storage.sql;
  for (const table of userTables(sql)) {
    sql.exec(`DROP TABLE IF EXISTS ${quoted(table)}`);
  }
  for (const [key] of [...ctx.storage.kv.list()]) {
    if (!options.keepKey?.(key)) ctx.storage.kv.delete(key);
  }
  for (const entry of sql
    .exec<{ type: string; name: string }>(
      "SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'view')"
    )
    .toArray()) {
    sql.exec(
      `DROP ${entry.type.toUpperCase()} IF EXISTS ${quoted(entry.name)}`
    );
  }

  const ddl = dump.master.filter(
    (entry) => entry.sql !== null && isOurs(entry.name) && isOurs(entry.tbl)
  );
  // Tables first: an index names its table.
  for (const entry of ddl) {
    if (entry.type === "table") sql.exec(entry.sql as string);
  }
  for (const entry of ddl) {
    if (entry.type === "index") sql.exec(entry.sql as string);
  }
  for (const entry of ddl) {
    if (entry.type === "view") sql.exec(entry.sql as string);
  }

  const tablesSeededEmpty: string[] = [];
  for (const [table, held] of Object.entries(dump.tables)) {
    if (!isOurs(table)) continue;
    if (!dump.rowsAreComplete) {
      if (held.error !== undefined || (held.n ?? 0) > 0) {
        tablesSeededEmpty.push(table);
      }
      continue;
    }
    for (const row of held.rows ?? []) {
      const columns = Object.keys(row);
      sql.exec(
        `INSERT INTO ${quoted(table)} (${columns.map(quoted).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...columns.map((column) => sqlValue(row[column]))
      );
    }
  }

  // Triggers last: after the views they may be on, and after the rows,
  // which are the release's rows already (a trigger firing on the replay
  // would write its effect a second time).
  for (const entry of ddl) {
    if (entry.type === "trigger") sql.exec(entry.sql as string);
  }

  for (const [key, value] of Object.entries(dump.kv)) {
    if (options.keepKey?.(key)) continue;
    ctx.storage.kv.put(key, dump.rowsAreComplete ? value : kvValue(value));
  }
  // No alarm yet: one set now could fire in THIS isolate, over the
  // release's storage, before the restart. `armReleaseAlarm` sets the
  // dump's alarm in the call that ends the isolate.
  await ctx.storage.deleteAlarm();
  return { tablesSeededEmpty: tablesSeededEmpty.sort() };
}

/**
 * The alarm as the release left it: set (for the dump's time) or none.
 * Call it last, in the call that ends the isolate (`ctx.abort()` right
 * after), so the alarm fires in the version that starts next.
 */
export async function armReleaseAlarm(
  ctx: DurableObjectState,
  dump: ReleaseDump
): Promise<void> {
  if (dump.alarm === null) {
    await ctx.storage.deleteAlarm();
  } else {
    await ctx.storage.setAlarm(dump.alarm);
  }
  await ctx.storage.sync();
}

/** Whether an alarm is set and its time has come: work is waiting to run. */
export async function alarmIsDue(ctx: DurableObjectState): Promise<boolean> {
  const alarm = await ctx.storage.getAlarm();
  return alarm !== null && alarm <= Date.now();
}

function sqlValue(value: unknown): string | number | null | ArrayBuffer {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    typeof value === "object" &&
    typeof (value as { $blob?: unknown }).$blob === "string"
  ) {
    const bytes = Uint8Array.from(
      atob((value as { $blob: string }).$blob),
      (character) => character.charCodeAt(0)
    );
    return bytes.buffer as ArrayBuffer;
  }
  return JSON.stringify(value);
}

/** A sample dump holds a KV value as text: JSON where it parses. */
function kvValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export type StorageShape = {
  /** Per table, in name order. */
  tables: Record<
    string,
    {
      /**
       * How many rows it holds. Not compared between two objects; read for
       * the one allowance `shapeDifferences` has (`mayStayEmpty`).
       */
      rows: number;
      /** Whether the table has no rowid, and whether it is STRICT. */
      withoutRowid: boolean;
      strict: boolean;
      /**
       * The table's CHECK constraints. No pragma lists them, so they are
       * read from the table's SQL text (see `checkConstraints`); a renamed
       * column reads under its new name there.
       */
      checks: string[];
      /** `PRAGMA table_info`, in column order. */
      columns: Array<{
        name: string;
        type: string;
        notNull: boolean;
        defaultValue: string | null;
        primaryKeyPlace: number;
      }>;
      /**
       * `PRAGMA index_list` with each index's columns. One the engine made
       * for a constraint has no name of its own and reads `(constraint)`.
       */
      indexes: Array<{
        name: string;
        unique: boolean;
        /**
         * A partial index's WHERE, read from the index's SQL text as a
         * CHECK is (see `checkConstraints`); `null` when it has none.
         */
        where: string | null;
        /** Each key column with its order and collation, as it sorts. */
        columns: string[];
      }>;
    }
  >;
  /**
   * What `sqlite_master` holds that is neither a table nor an index: each
   * trigger and view, with its SQL text read as a CHECK is.
   */
  others: string[];
  /** The KV keys, ids masked, each once, in order. */
  kvKeys: string[];
  /** Whether an alarm is set. */
  alarm: "set" | "none";
};

/**
 * The part of a KV key that names one thing (a request, a run, a message):
 * a UUID, or a run of 12 or more letters, digits, `_` and `-` that holds a
 * digit. `cf_agents:schema_version` has no such part; `think:failed-with:
 * 01JABC…` has one.
 */
export function maskIds(key: string): string {
  return key
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<id>"
    )
    .replace(/[A-Za-z0-9_-]{12,}/g, (part) =>
      /\d/.test(part) && !part.includes("_version") ? "<id>" : part
    );
}

/** What the object's storage is made of. Reads only. */
export async function storageShape(
  ctx: DurableObjectState,
  options: {
    ignoreTable?: (name: string) => boolean;
    /** A fixture's own KV keys, by their real name. */
    ignoreKey?: (key: string) => boolean;
  } = {}
): Promise<StorageShape> {
  const sql = ctx.storage.sql;
  const tables: StorageShape["tables"] = {};
  for (const table of userTables(sql)) {
    if (options.ignoreTable?.(table)) continue;
    const columns = sql
      .exec<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>(
        `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(${quotedText(table)}) ORDER BY cid`
      )
      .toArray()
      .map((column) => ({
        name: column.name,
        type: column.type,
        notNull: column.notnull === 1,
        defaultValue: column.dflt_value,
        primaryKeyPlace: column.pk
      }));
    const indexes = sql
      .exec<{ name: string; unique: number; origin: string; partial: number }>(
        `SELECT name, "unique", origin, partial FROM pragma_index_list(${quotedText(table)})`
      )
      .toArray()
      .map((index) => ({
        name: index.origin === "c" ? index.name : "(constraint)",
        unique: index.unique === 1,
        where:
          index.partial === 1
            ? whereOfIndex(
                sql
                  .exec<{ sql: string | null }>(
                    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
                    index.name
                  )
                  .toArray()[0]?.sql ?? ""
              )
            : null,
        columns: sql
          .exec<{ name: string | null; desc: number; coll: string | null }>(
            `SELECT name, "desc", coll FROM pragma_index_xinfo(${quotedText(index.name)}) WHERE key = 1 ORDER BY seqno`
          )
          .toArray()
          .map(
            (column) =>
              `${column.name ?? "(expression)"}${column.desc === 1 ? " DESC" : ""}${column.coll && column.coll !== "BINARY" ? ` COLLATE ${column.coll}` : ""}`
          )
      }))
      .sort((a, b) =>
        `${a.name} ${a.columns.join(",")}`.localeCompare(
          `${b.name} ${b.columns.join(",")}`
        )
      );
    const listed = sql
      .exec<{ wr: number; strict: number }>(
        `SELECT wr, strict FROM pragma_table_list(${quotedText(table)})`
      )
      .toArray()[0];
    const text =
      sql
        .exec<{ sql: string | null }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
          table
        )
        .toArray()[0]?.sql ?? "";
    tables[table] = {
      rows: Number(
        sql
          .exec<{ n: number }>(`SELECT count(*) AS n FROM ${quoted(table)}`)
          .one().n
      ),
      withoutRowid: listed?.wr === 1,
      strict: listed?.strict === 1,
      checks: checkConstraints(text),
      columns,
      indexes
    };
  }
  const others = sql
    .exec<{ type: string; name: string; tbl_name: string; sql: string | null }>(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type NOT IN ('table', 'index') ORDER BY type, name"
    )
    .toArray()
    .filter((entry) => isOurs(entry.name))
    .map(
      (entry) =>
        `${entry.type} ${entry.name}${entry.type === "trigger" ? ` on ${entry.tbl_name}` : ""}: ${readAsSqlite(entry.sql ?? "")}`
    );
  const kvKeys = [
    ...new Set(
      [...ctx.storage.kv.list()]
        .map(([key]) => key)
        .filter((key) => !options.ignoreKey?.(key))
        .map(maskIds)
    )
  ].sort();
  const alarm = (await ctx.storage.getAlarm()) === null ? "none" : "set";
  return { tables, others, kvKeys, alarm };
}

const quotedText = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * SQL words a quoted name may spell. Such a name stays quoted: without its
 * quotes it would read as the word (`a IS "NULL"` compares two columns).
 */
const SQL_WORDS = new Set(
  "ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN BETWEEN BY CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC DETACH DISTINCT DO DROP EACH ELSE END ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN FAIL FALSE FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP GROUPS HAVING IF IGNORE IMMEDIATE IN INDEX INDEXED INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL JOIN KEY LAST LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER OTHERS OUTER OVER PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP REINDEX RELEASE RENAME REPLACE RESTRICT RETURNING RIGHT ROLLBACK ROW ROWID ROWS SAVEPOINT SELECT SET STRICT TABLE TEMP TEMPORARY THEN TIES TO TRANSACTION TRIGGER TRUE UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT".split(
    " "
  )
);

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[A-Za-z0-9_$]/.test(character);

/** The end of the quoted thing that opens at `from`, past its closer. */
function quotedEnd(text: string, from: number): number {
  const open = text[from];
  const close = open === "[" ? "]" : open;
  let end = from + 1;
  while (end < text.length) {
    if (text[end] === close) {
      // A doubled closer is the character itself.
      if (close !== "]" && text[end + 1] === close) {
        end += 2;
        continue;
      }
      return end + 1;
    }
    end += 1;
  }
  return text.length;
}

const opensQuote = (character: string) =>
  character === "'" ||
  character === '"' ||
  character === "`" ||
  character === "[";

/**
 * A piece of SQL text as SQLite reads it, for comparing:
 * - a string literal is kept whole, its spaces too;
 * - a comment (`-- …` to the line's end, `/* … *\/`) reads as a space;
 * - a quoted name reads as the bare name when that changes nothing: it is
 *   a plain identifier, not an SQL word, and no letter touches it
 *   (`ALTER TABLE ... RENAME COLUMN` can leave such quotes);
 * - elsewhere runs of spaces read as one.
 */
export function readAsSqlite(sqlText: string): string {
  let out = "";
  const space = () => {
    if (out !== "" && !out.endsWith(" ")) out += " ";
  };
  let at = 0;
  while (at < sqlText.length) {
    const character = sqlText[at];
    if (character === "-" && sqlText[at + 1] === "-") {
      const end = sqlText.indexOf("\n", at);
      at = end === -1 ? sqlText.length : end + 1;
      space();
      continue;
    }
    if (character === "/" && sqlText[at + 1] === "*") {
      const end = sqlText.indexOf("*/", at + 2);
      at = end === -1 ? sqlText.length : end + 2;
      space();
      continue;
    }
    if (opensQuote(character)) {
      const end = quotedEnd(sqlText, at);
      const quoted = sqlText.slice(at, end);
      const name = quoted.slice(1, -1);
      const bare =
        character !== "'" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
        !SQL_WORDS.has(name.toUpperCase()) &&
        !isWordCharacter(out.at(-1)) &&
        !isWordCharacter(sqlText[end]);
      out += bare ? name : quoted;
      at = end;
      continue;
    }
    if (/\s/.test(character)) space();
    else out += character;
    at += 1;
  }
  return out.trim();
}

/**
 * Every `CHECK (...)` of a table's SQL text, read as `readAsSqlite` reads
 * it, in order of their text.
 */
export function checkConstraints(tableSql: string): string[] {
  const read = readAsSqlite(tableSql);
  const checks: string[] = [];
  const keyword = /CHECK ?\(/iy;
  let at = 0;
  while (at < read.length) {
    if (opensQuote(read[at])) {
      at = quotedEnd(read, at);
      continue;
    }
    keyword.lastIndex = at;
    const found = isWordCharacter(read[at - 1]) ? null : keyword.exec(read);
    if (!found) {
      at += 1;
      continue;
    }
    at += found[0].length;
    const from = at;
    let depth = 1;
    while (at < read.length && depth > 0) {
      if (opensQuote(read[at])) {
        at = quotedEnd(read, at);
        continue;
      }
      if (read[at] === "(") depth += 1;
      if (read[at] === ")") depth -= 1;
      at += 1;
    }
    checks.push(read.slice(from, depth === 0 ? at - 1 : at).trim());
  }
  return checks.sort();
}

/** A partial index's WHERE, from its `CREATE INDEX` text; `null` if none. */
export function whereOfIndex(indexSql: string): string | null {
  const read = readAsSqlite(indexSql);
  const keyword = /WHERE(?![A-Za-z0-9_$])/iy;
  let depth = 0;
  let at = 0;
  while (at < read.length) {
    if (opensQuote(read[at])) {
      at = quotedEnd(read, at);
      continue;
    }
    if (read[at] === "(") depth += 1;
    if (read[at] === ")") depth -= 1;
    keyword.lastIndex = at;
    if (depth === 0 && !isWordCharacter(read[at - 1]) && keyword.test(read)) {
      return read.slice(at + 5).trim();
    }
    at += 1;
  }
  return null;
}

/**
 * The release's three fiber tables. Their rows are moved at the start
 * after the upgrade, as before, and the tables stay, EMPTY, at a root and
 * in a sub-agent: every way of removing them at that start reset a
 * sub-agent's tree on a deployment. The one named exception to "the same
 * storage as an object born here"; dropping them is for a later release.
 */
export const RELEASE_FIBER_TABLES: readonly string[] = [
  "cf_agents_facet_runs",
  "cf_agents_fibers",
  "cf_agents_runs"
];

/**
 * What differs between an upgraded object's storage and that of an object
 * born on this version, one line a difference, in a fixed order.
 */
export function shapeDifferences(
  migrated: StorageShape,
  bornHere: StorageShape,
  options: {
    /**
     * The ONE allowance: release tables the upgraded object may still
     * hold, if they are EMPTY. A root drops the release's tables, but for
     * {@link RELEASE_FIBER_TABLES}. A sub-agent's path is each migration
     * unit's own, the one measured clean for its tables on a deployment;
     * where that path moves the release's rows and leaves the tables,
     * they are named here. A table named here that holds a row is still a
     * difference, and so is any other extra.
     */
    mayStayEmpty?: readonly string[];
  } = {}
): string[] {
  const differences: string[] = [];
  const names = [
    ...new Set([
      ...Object.keys(migrated.tables),
      ...Object.keys(bornHere.tables)
    ])
  ].sort();
  for (const name of names) {
    const ours = migrated.tables[name];
    const theirs = bornHere.tables[name];
    if (!theirs) {
      if (!options.mayStayEmpty?.includes(name)) {
        differences.push(`table ${name}: only in the upgraded object`);
      } else if (ours.rows > 0) {
        differences.push(
          `table ${name}: holds ${ours.rows} ${ours.rows === 1 ? "row" : "rows"} in the upgraded object (it may stay only empty)`
        );
      }
      continue;
    }
    if (!ours) {
      differences.push(`table ${name}: only in the object born here`);
      continue;
    }
    if (ours.withoutRowid !== theirs.withoutRowid) {
      differences.push(
        `table ${name}: ${ours.withoutRowid ? "WITHOUT ROWID" : "has a rowid"} in the upgraded object, ${theirs.withoutRowid ? "WITHOUT ROWID" : "has a rowid"} born here`
      );
    }
    if (ours.strict !== theirs.strict) {
      differences.push(
        `table ${name}: ${ours.strict ? "STRICT" : "not STRICT"} in the upgraded object, ${theirs.strict ? "STRICT" : "not STRICT"} born here`
      );
    }
    for (const check of ours.checks) {
      if (!theirs.checks.includes(check)) {
        differences.push(
          `table ${name}: CHECK (${check}) only in the upgraded object`
        );
      }
    }
    for (const check of theirs.checks) {
      if (!ours.checks.includes(check)) {
        differences.push(
          `table ${name}: CHECK (${check}) only in the object born here`
        );
      }
    }
    const described = (shape: typeof ours) =>
      new Map(
        shape.columns.map((column) => [
          column.name,
          `${column.type}${column.notNull ? " NOT NULL" : ""}${column.defaultValue === null ? "" : ` DEFAULT ${column.defaultValue}`}${column.primaryKeyPlace ? ` PK${column.primaryKeyPlace}` : ""}`
        ])
      );
    const [had, has] = [described(ours), described(theirs)];
    for (const [column, description] of had) {
      const other = has.get(column);
      if (other === undefined) {
        differences.push(
          `table ${name}: column ${column} (${description}) only in the upgraded object`
        );
      } else if (other !== description) {
        differences.push(
          `table ${name}: column ${column} is ${description} in the upgraded object, ${other} born here`
        );
      }
    }
    for (const [column, description] of has) {
      if (!had.has(column)) {
        differences.push(
          `table ${name}: column ${column} (${description}) only in the object born here`
        );
      }
    }
    const order = (shape: typeof ours) =>
      shape.columns.map((column) => column.name).join(", ");
    if (
      had.size === has.size &&
      [...had.keys()].every((column) => has.has(column)) &&
      order(ours) !== order(theirs)
    ) {
      differences.push(
        `table ${name}: column order differs: upgraded (${order(ours)}), born here (${order(theirs)})`
      );
    }
    const indexes = (shape: typeof ours) =>
      shape.indexes.map(
        (index) =>
          `${index.name}(${index.columns.join(", ")})${index.unique ? " UNIQUE" : ""}${index.where === null ? "" : ` WHERE ${index.where}`}`
      );
    const [hadIndexes, hasIndexes] = [indexes(ours), indexes(theirs)];
    for (const index of hadIndexes) {
      if (!hasIndexes.includes(index)) {
        differences.push(
          `table ${name}: index ${index} only in the upgraded object`
        );
      }
    }
    for (const index of hasIndexes) {
      if (!hadIndexes.includes(index)) {
        differences.push(
          `table ${name}: index ${index} only in the object born here`
        );
      }
    }
  }
  for (const other of migrated.others) {
    if (!bornHere.others.includes(other)) {
      differences.push(`${other}: only in the upgraded object`);
    }
  }
  for (const other of bornHere.others) {
    if (!migrated.others.includes(other)) {
      differences.push(`${other}: only in the object born here`);
    }
  }
  for (const key of migrated.kvKeys) {
    if (!bornHere.kvKeys.includes(key)) {
      differences.push(`KV key ${key}: only in the upgraded object`);
    }
  }
  for (const key of bornHere.kvKeys) {
    if (!migrated.kvKeys.includes(key)) {
      differences.push(`KV key ${key}: only in the object born here`);
    }
  }
  if (migrated.alarm !== bornHere.alarm) {
    differences.push(
      `alarm: ${migrated.alarm} in the upgraded object, ${bornHere.alarm} born here`
    );
  }
  return differences;
}

/**
 * The storage shape once the upgraded object is at rest: no work is
 * waiting (`busy` says so: a due alarm, for one) and `still` reads in a
 * row, `everyMs` apart, are the same. Returns that shape and how often it
 * changed while it was watched.
 *
 * An upgraded object has work to continue after its start (a recovery, a
 * queued turn), which makes tables and keys on first use; a list read
 * while that runs would differ from run to run, and on a slow machine the
 * work may not have begun when a short quiet spell ends. A table's row
 * count is part of the shape that must hold still: an object whose rows
 * are still being written is not at rest. The time here is
 * the subject: this waits for the object to come to rest, bounded by
 * `timeoutMs`, and fails if it does not.
 */
export async function settledShape(
  read: () => Promise<StorageShape>,
  options: {
    busy?: () => Promise<boolean>;
    still?: number;
    everyMs?: number;
    timeoutMs?: number;
  } = {}
): Promise<{ shape: StorageShape; changes: number }> {
  const { busy, still = 10, everyMs = 200, timeoutMs = 20_000 } = options;
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  let same = 1;
  let changes = 0;
  while (same < still || (busy !== undefined && (await busy()))) {
    if (Date.now() > deadline) {
      throw new Error(
        `the storage shape was still changing after ${timeoutMs} ms (${changes} changes)`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
    const next = await read();
    if (JSON.stringify(next) === JSON.stringify(last)) {
      same += 1;
    } else {
      same = 1;
      changes += 1;
      last = next;
    }
  }
  return { shape: last, changes };
}

/**
 * Fails with the list of differences unless the upgraded object's storage
 * is made of what an object born on this version is made of.
 */
export function expectBornHereShape(
  migrated: StorageShape,
  bornHere: StorageShape,
  options: { mayStayEmpty?: readonly string[] } = {}
): void {
  expect(shapeDifferences(migrated, bornHere, options)).toEqual([]);
}
