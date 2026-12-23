import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  checkConstraints,
  maskIds,
  seedReleaseStorage,
  settledShape,
  shapeDifferences,
  storageShape,
  whereOfIndex,
  type StorageShape
} from "./release-storage";

const table = (
  over: Partial<StorageShape["tables"][string]> = {}
): StorageShape["tables"][string] => ({
  rows: 0,
  withoutRowid: false,
  strict: false,
  checks: [],
  columns: [
    {
      name: "id",
      type: "TEXT",
      notNull: true,
      defaultValue: null,
      primaryKeyPlace: 1
    }
  ],
  indexes: [],
  ...over
});

describe("the storage shape helper", () => {
  it("reads every CHECK of a table's text, nested brackets included", () => {
    expect(
      checkConstraints(
        `CREATE TABLE t (
          state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
          n INTEGER,
          check ( n > (1 + 2) )
        )`
      )
    ).toEqual(["n > (1 + 2)", "state IN ('open', 'closed')"]);
    expect(checkConstraints("CREATE TABLE t (id TEXT PRIMARY KEY)")).toEqual(
      []
    );
  });

  it("reads a CHECK as SQLite does: a string is one thing, a quoted name is the name", () => {
    // A bracket and the word CHECK inside a string are text.
    expect(
      checkConstraints(
        `CREATE TABLE t (state TEXT DEFAULT 'CHECK (fake)' CHECK (state != ')'))`
      )
    ).toEqual(["state != ')'"]);
    // Spaces inside a string are kept: these two accept different values.
    expect(
      checkConstraints("CREATE TABLE t (s TEXT CHECK (s = 'in  progress'))")
    ).not.toEqual(
      checkConstraints("CREATE TABLE t (s TEXT CHECK (s = 'in progress'))")
    );
    // The quotes a rename can leave around a name say nothing.
    expect(
      checkConstraints(`CREATE TABLE t (state TEXT CHECK ("state"  != ''))`)
    ).toEqual(
      checkConstraints("CREATE TABLE t (state TEXT CHECK (state != ''))")
    );
    expect(
      checkConstraints("CREATE TABLE t (a INT, CHECK ([a] > 0 AND `a` < 9))")
    ).toEqual(["a > 0 AND a < 9"]);
    // A quoted name that spells an SQL word keeps its quotes: the first
    // compares two columns, the second tests for null.
    expect(
      checkConstraints(
        `CREATE TABLE t (a INT, "NULL" INT, CHECK (a IS "NULL"))`
      )
    ).toEqual(['a IS "NULL"']);
    expect(
      checkConstraints(`CREATE TABLE t (a INT, "NULL" INT, CHECK (a IS NULL))`)
    ).toEqual(["a IS NULL"]);
    // A quoted name a letter touches keeps its quotes too.
    expect(
      checkConstraints(`CREATE TABLE t (a INT, b INT, CHECK (a IS"b"))`)
    ).toEqual(['a IS"b"']);
    // A comment is not text: an apostrophe in it opens no string.
    expect(
      checkConstraints(
        `CREATE TABLE t (
          a INT, -- the row's count
          b INT /* it isn't a */ CHECK (b > 0),
          CHECK (a > 0)
        )`
      )
    ).toEqual(["a > 0", "b > 0"]);
    // Any run of spaces before the bracket.
    expect(
      checkConstraints(`CREATE TABLE t (a INT CHECK${" ".repeat(80)}(a > 0))`)
    ).toEqual(["a > 0"]);
    // A name that only ends in the word is not the keyword.
    expect(checkConstraints("CREATE TABLE t (recheck (x) TEXT)")).toEqual([]);
  });

  it("says a CHECK, a rowid and STRICT differ, though the columns are the same", () => {
    expect(
      shapeDifferences(
        {
          tables: {
            t: table({
              checks: ["state IN ('open', 'closed')"],
              withoutRowid: true
            })
          },
          others: [],
          kvKeys: [],
          alarm: "none"
        },
        {
          tables: { t: table({ strict: true }) },
          others: [],
          kvKeys: [],
          alarm: "none"
        }
      )
    ).toEqual([
      "table t: WITHOUT ROWID in the upgraded object, has a rowid born here",
      "table t: not STRICT in the upgraded object, STRICT born here",
      "table t: CHECK (state IN ('open', 'closed')) only in the upgraded object"
    ]);
  });

  it("lets an upgraded sub-agent keep a named release table only while it is empty", () => {
    const shape = (tables: StorageShape["tables"]): StorageShape => ({
      tables,
      others: [],
      kvKeys: [],
      alarm: "none"
    });
    const bornHere = shape({ ours: table() });
    const upgraded = (rows: number) =>
      shape({
        ours: table(),
        released_runs: table({ rows }),
        released_other: table()
      });
    // A root: both extra tables are differences, empty or not.
    expect(shapeDifferences(upgraded(0), bornHere)).toEqual([
      "table released_other: only in the upgraded object",
      "table released_runs: only in the upgraded object"
    ]);
    // A sub-agent: the named table may stay while it holds no row; a table
    // that is not named is still a difference.
    expect(
      shapeDifferences(upgraded(0), bornHere, {
        mayStayEmpty: ["released_runs"]
      })
    ).toEqual(["table released_other: only in the upgraded object"]);
    // With a row in it, the named table is a difference again.
    expect(
      shapeDifferences(upgraded(2), bornHere, {
        mayStayEmpty: ["released_runs"]
      })
    ).toEqual([
      "table released_other: only in the upgraded object",
      "table released_runs: holds 2 rows in the upgraded object (it may stay only empty)"
    ]);
    // The allowance is for a table the born-here object does not have:
    // one both have is compared as ever.
    expect(
      shapeDifferences(shape({ ours: table({ strict: true }) }), bornHere, {
        mayStayEmpty: ["ours"]
      })
    ).toEqual([
      "table ours: STRICT in the upgraded object, not STRICT born here"
    ]);
  });

  it("masks the part of a KV key that names one thing, and no other", () => {
    expect(maskIds("cf_agents:schema_version")).toBe(
      "cf_agents:schema_version"
    );
    expect(
      maskIds("__cf_chat_turn_snapshot:6c12abd8-4643-418a-b09d-640ec3faae3e")
    ).toBe("__cf_chat_turn_snapshot:<id>");
    expect(maskIds("think:failed-with:01JABCDEFGH234567")).toBe(
      "think:failed-with:<id>"
    );
  });

  it("reads a partial index's WHERE as SQLite does", () => {
    expect(
      whereOfIndex(
        `CREATE UNIQUE INDEX one_running ON runs ("lane")  WHERE status = 'running' AND (seq > 0)`
      )
    ).toBe("status = 'running' AND (seq > 0)");
    expect(whereOfIndex("CREATE INDEX by_lane ON runs (lane, seq)")).toBeNull();
    // A column named like the keyword is not the clause.
    expect(whereOfIndex(`CREATE INDEX w ON t ("where", a)`)).toBeNull();
  });

  /** The shape of a scratch object after `ddl`, and with `alarm` set. */
  async function shapeOf(ddl: string[], alarm?: number): Promise<StorageShape> {
    const stub = env.TestChildAgent.get(
      env.TestChildAgent.idFromName(`shape-${crypto.randomUUID()}`)
    );
    return runInDurableObject(stub, async (_instance, state) => {
      for (const statement of ddl) state.storage.sql.exec(statement);
      if (alarm !== undefined) await state.storage.setAlarm(alarm);
      return storageShape(state, {
        ignoreTable: (name) => !name.startsWith("scratch")
      });
    });
  }

  const runs =
    "CREATE TABLE scratch_runs (id TEXT PRIMARY KEY, lane TEXT, seq INTEGER, status TEXT)";

  it("says a wrong predicate on a partial index, an index's order and its collation", async () => {
    const one = (index: string) => shapeOf([runs, index]);
    const bornHere = await one(
      "CREATE UNIQUE INDEX scratch_one ON scratch_runs (lane) WHERE status = 'running'"
    );
    expect(bornHere.tables.scratch_runs.rows).toBe(0);
    expect(bornHere.tables.scratch_runs.indexes).toContainEqual({
      name: "scratch_one",
      unique: true,
      where: "status = 'running'",
      columns: ["lane"]
    });
    // The same index, quoted and spaced another way: no difference.
    expect(
      shapeDifferences(
        await one(
          `CREATE UNIQUE INDEX scratch_one ON scratch_runs ("lane")   WHERE "status"  =  'running'`
        ),
        bornHere
      )
    ).toEqual([]);
    // Another predicate, or none.
    expect(
      shapeDifferences(
        await one(
          "CREATE UNIQUE INDEX scratch_one ON scratch_runs (lane) WHERE status = 'waiting'"
        ),
        bornHere
      )
    ).toEqual([
      "table scratch_runs: index scratch_one(lane) UNIQUE WHERE status = 'waiting' only in the upgraded object",
      "table scratch_runs: index scratch_one(lane) UNIQUE WHERE status = 'running' only in the object born here"
    ]);
    expect(
      shapeDifferences(
        await one("CREATE UNIQUE INDEX scratch_one ON scratch_runs (lane)"),
        bornHere
      )
    ).toHaveLength(2);
    // The order and the collation of a key column.
    expect(
      shapeDifferences(
        await one(
          "CREATE INDEX scratch_by ON scratch_runs (lane COLLATE NOCASE, seq DESC)"
        ),
        await one("CREATE INDEX scratch_by ON scratch_runs (lane, seq)")
      )
    ).toEqual([
      "table scratch_runs: index scratch_by(lane COLLATE NOCASE, seq DESC) only in the upgraded object",
      "table scratch_runs: index scratch_by(lane, seq) only in the object born here"
    ]);
  });

  it("replays a dump's views before its triggers, and its rows before its triggers", async () => {
    const stub = env.TestChildAgent.get(
      env.TestChildAgent.idFromName(`seed-${crypto.randomUUID()}`)
    );
    const rows = await runInDurableObject(stub, async (_instance, state) => {
      await seedReleaseStorage(state, {
        build: "rel",
        rowsAreComplete: true,
        // In name order, as a dump has it: the trigger on the view sorts
        // before the view.
        master: [
          {
            type: "trigger",
            name: "a_on_view",
            tbl: "seeded_view",
            sql: "CREATE TRIGGER a_on_view INSTEAD OF INSERT ON seeded_view BEGIN INSERT INTO seeded (id) VALUES (NEW.id); END"
          },
          {
            type: "trigger",
            name: "b_audit",
            tbl: "seeded",
            sql: "CREATE TRIGGER b_audit AFTER INSERT ON seeded BEGIN INSERT INTO seeded_audit (id) VALUES (NEW.id); END"
          },
          {
            type: "table",
            name: "seeded",
            tbl: "seeded",
            sql: "CREATE TABLE seeded (id TEXT PRIMARY KEY)"
          },
          {
            type: "table",
            name: "seeded_audit",
            tbl: "seeded_audit",
            sql: "CREATE TABLE seeded_audit (id TEXT PRIMARY KEY)"
          },
          {
            type: "view",
            name: "seeded_view",
            tbl: "seeded_view",
            sql: "CREATE VIEW seeded_view AS SELECT id FROM seeded"
          }
        ],
        // The audit row the release's trigger wrote is in the dump.
        tables: {
          seeded: { rows: [{ id: "one" }] },
          seeded_audit: { rows: [{ id: "one" }] }
        },
        kv: {},
        alarm: null
      });
      const sql = state.storage.sql;
      const audited = () =>
        sql
          .exec<{ id: string }>("SELECT id FROM seeded_audit ORDER BY id")
          .toArray();
      const afterTheReplay = audited();
      const triggers = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name"
        )
        .toArray()
        .map((row) => row.name);
      // Both triggers are there and work: a row put in through the view
      // lands in the table, and is audited.
      sql.exec("INSERT INTO seeded_view (id) VALUES ('two')");
      return { afterTheReplay, triggers, afterAnInsert: audited() };
    });
    // Once: the replay did not fire the trigger again.
    expect(rows.afterTheReplay).toEqual([{ id: "one" }]);
    expect(rows.triggers).toEqual(["a_on_view", "b_audit"]);
    expect(rows.afterAnInsert).toEqual([{ id: "one" }, { id: "two" }]);
  });

  it("says a trigger, a view and a set alarm", async () => {
    const plain = await shapeOf([runs]);
    expect(plain.others).toEqual([]);
    expect(plain.alarm).toBe("none");
    const more = await shapeOf(
      [
        runs,
        "CREATE VIEW scratch_running AS SELECT id FROM scratch_runs WHERE status = 'running'",
        "CREATE TRIGGER scratch_stamp AFTER INSERT ON scratch_runs BEGIN UPDATE scratch_runs SET seq = 1 WHERE id = NEW.id; END"
      ],
      Date.now() + 60_000
    );
    // Every object has the same view of what is neither table nor index:
    // read without the scratch filter, a trigger or view is always said.
    expect(shapeDifferences(more, plain)).toEqual([
      "trigger scratch_stamp on scratch_runs: CREATE TRIGGER scratch_stamp AFTER INSERT ON scratch_runs BEGIN UPDATE scratch_runs SET seq = 1 WHERE id = NEW.id; END: only in the upgraded object",
      "view scratch_running: CREATE VIEW scratch_running AS SELECT id FROM scratch_runs WHERE status = 'running': only in the upgraded object",
      "alarm: set in the upgraded object, none born here"
    ]);
  });

  it("returns the shape once it has stopped changing, and says how often it changed", async () => {
    const shapes: StorageShape[] = [
      { tables: {}, others: [], kvKeys: ["a"], alarm: "none" },
      { tables: {}, others: [], kvKeys: ["a", "b"], alarm: "none" },
      { tables: {}, others: [], kvKeys: ["a", "b"], alarm: "none" },
      { tables: { t: table() }, others: [], kvKeys: ["b"], alarm: "none" }
    ];
    let reads = 0;
    const settled = await settledShape(
      async () => shapes[Math.min(reads++, shapes.length - 1)],
      { still: 3, everyMs: 1 }
    );
    expect(settled).toEqual({
      shape: {
        tables: { t: table() },
        others: [],
        kvKeys: ["b"],
        alarm: "none"
      },
      changes: 2
    });
    // The last shape was read three times in a row.
    expect(reads).toBe(6);
  });

  it("fails when the shape never stops changing", async () => {
    let reads = 0;
    await expect(
      settledShape(
        async () => ({
          tables: {},
          others: [],
          kvKeys: [`k${reads++}`],
          alarm: "none"
        }),
        {
          still: 2,
          everyMs: 1,
          timeoutMs: 30
        }
      )
    ).rejects.toThrow(/still changing after 30 ms/);
  });
});
