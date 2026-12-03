import { describe, expect, it } from "vitest";
import {
  checkConstraints,
  maskIds,
  shapeDifferences,
  type StorageShape
} from "./release-storage";

const table = (
  over: Partial<StorageShape["tables"][string]> = {}
): StorageShape["tables"][string] => ({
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
          kvKeys: []
        },
        { tables: { t: table({ strict: true }) }, kvKeys: [] }
      )
    ).toEqual([
      "table t: WITHOUT ROWID in the upgraded object, has a rowid born here",
      "table t: not STRICT in the upgraded object, STRICT born here",
      "table t: CHECK (state IN ('open', 'closed')) only in the upgraded object"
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
});
