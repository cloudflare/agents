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
 * different text. One thing no pragma gives is read from that text: a
 * table's CHECK constraints.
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
 * object has is removed, then the dump's tables and indexes are created
 * from the release's own DDL, its KV keys are written, and (for a complete
 * dump) its rows are inserted.
 *
 * Returns what it left out, so a test can say so: tables whose rows a sample
 * dump does not hold.
 */
export function seedReleaseStorage(
  ctx: DurableObjectState,
  dump: ReleaseDump
): { tablesSeededEmpty: string[] } {
  const sql = ctx.storage.sql;
  for (const table of userTables(sql)) {
    sql.exec(`DROP TABLE IF EXISTS ${quoted(table)}`);
  }
  for (const [key] of [...ctx.storage.kv.list()]) {
    ctx.storage.kv.delete(key);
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

  for (const [key, value] of Object.entries(dump.kv)) {
    ctx.storage.kv.put(key, dump.rowsAreComplete ? value : kvValue(value));
  }
  return { tablesSeededEmpty: tablesSeededEmpty.sort() };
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
        partial: boolean;
        columns: string[];
      }>;
    }
  >;
  /** The KV keys, ids masked, each once, in order. */
  kvKeys: string[];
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
export function storageShape(
  ctx: DurableObjectState,
  options: { ignoreTable?: (name: string) => boolean } = {}
): StorageShape {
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
        partial: index.partial === 1,
        columns: sql
          .exec<{ name: string | null }>(
            `SELECT name FROM pragma_index_info(${quotedText(index.name)}) ORDER BY seqno`
          )
          .toArray()
          .map((column) => column.name ?? "(expression)")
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
      withoutRowid: listed?.wr === 1,
      strict: listed?.strict === 1,
      checks: checkConstraints(text),
      columns,
      indexes
    };
  }
  const kvKeys = [
    ...new Set([...ctx.storage.kv.list()].map(([key]) => maskIds(key)))
  ].sort();
  return { tables, kvKeys };
}

const quotedText = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * Every `CHECK (...)` of a table's SQL text, in order of their text.
 *
 * Read as SQLite reads it: a string literal is one thing (a bracket or the
 * word CHECK inside it is text, and its spaces are kept), and a quoted
 * name is the name (`"state"`, `` `state` `` and `[state]` read `state`:
 * `ALTER TABLE ... RENAME COLUMN` can leave the quotes). Outside those,
 * runs of spaces read as one.
 */
export function checkConstraints(tableSql: string): string[] {
  const checks: string[] = [];
  let at = 0;
  // The end of the quoted thing that opens at `from`, past its closer.
  const quotedEnd = (from: number): number => {
    const open = tableSql[from];
    const close = open === "[" ? "]" : open;
    let end = from + 1;
    while (end < tableSql.length) {
      if (tableSql[end] === close) {
        // A doubled closer is the character itself.
        if (close !== "]" && tableSql[end + 1] === close) {
          end += 2;
          continue;
        }
        return end + 1;
      }
      end += 1;
    }
    return tableSql.length;
  };
  const opensQuote = (character: string) =>
    character === "'" ||
    character === '"' ||
    character === "`" ||
    character === "[";
  while (at < tableSql.length) {
    const character = tableSql[at];
    if (opensQuote(character)) {
      at = quotedEnd(at);
      continue;
    }
    const word = /^CHECK\s*\(/i.exec(tableSql.slice(at, at + 64));
    const startsWord = at === 0 || !/[A-Za-z0-9_]/.test(tableSql[at - 1]);
    if (!word || !startsWord) {
      at += 1;
      continue;
    }
    at += word[0].length;
    let depth = 1;
    let text = "";
    while (at < tableSql.length && depth > 0) {
      const inside = tableSql[at];
      if (opensQuote(inside)) {
        const end = quotedEnd(at);
        const quoted = tableSql.slice(at, end);
        const name = quoted.slice(1, -1);
        text +=
          inside !== "'" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
            ? name
            : quoted;
        at = end;
        continue;
      }
      if (inside === "(") depth += 1;
      if (inside === ")") depth -= 1;
      if (depth > 0) text += /\s/.test(inside) ? " " : inside;
      at += 1;
    }
    checks.push(squeezeOutsideStrings(text).trim());
  }
  return checks.sort();
}

/** Runs of spaces as one, except inside a string literal. */
function squeezeOutsideStrings(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i];
    if (character === "'") {
      if (inString && text[i + 1] === "'") {
        out += "''";
        i += 1;
        continue;
      }
      inString = !inString;
      out += character;
      continue;
    }
    if (!inString && character === " " && out.endsWith(" ")) continue;
    out += character;
  }
  return out;
}

/**
 * What differs between an upgraded object's storage and that of an object
 * born on this version, one line a difference, in a fixed order.
 */
export function shapeDifferences(
  migrated: StorageShape,
  bornHere: StorageShape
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
      differences.push(`table ${name}: only in the upgraded object`);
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
          `${index.name}(${index.columns.join(", ")})${index.unique ? " UNIQUE" : ""}${index.partial ? " PARTIAL" : ""}`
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
  return differences;
}

/**
 * Fails with the list of differences unless the upgraded object's storage
 * is made of what an object born on this version is made of.
 */
export function expectBornHereShape(
  migrated: StorageShape,
  bornHere: StorageShape
): void {
  expect(shapeDifferences(migrated, bornHere)).toEqual([]);
}
