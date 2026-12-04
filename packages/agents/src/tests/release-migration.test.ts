import { describe, expect, it } from "vitest";
import {
  migrateReleaseStorage,
  removeReleaseTable
} from "../release-migration";

describe("the release-storage migration", () => {
  // A storage that only runs the transaction's body: what the runner asks
  // of it.
  const storage = {
    sql: {},
    kv: {},
    transactionSync: <T>(body: () => T) => body()
  } as unknown as DurableObjectStorage;

  it("refuses a step that returns a promise: it would go on after the transaction", () => {
    let next = false;
    expect(() =>
      migrateReleaseStorage(storage, [
        // SAFETY: what a step must not be, for the test.
        (async () => {}) as never,
        () => {
          next = true;
        }
      ])
    ).toThrow(/must be synchronous/);
    // The step after it did not run.
    expect(next).toBe(false);
  });

  it("opens no transaction with no step", () => {
    let opened = false;
    migrateReleaseStorage(
      {
        ...storage,
        transactionSync: () => {
          opened = true;
        }
      } as unknown as DurableObjectStorage,
      []
    );
    expect(opened).toBe(false);
  });
});

describe("removing a table of the release", () => {
  /** A storage that records the statements it is given. */
  function recording(options: { facet: boolean; rows: number }) {
    const statements: string[] = [];
    const storage = {
      kv: {
        get: (key: string) =>
          key === "cf_agents_is_facet" ? options.facet : undefined
      },
      sql: {
        exec: (statement: string) => {
          statements.push(statement);
          return {
            toArray: () =>
              statement.startsWith("SELECT") && options.rows > 0 ? [{}] : []
          };
        }
      }
    } as unknown as { sql: SqlStorage; kv: SyncKvStorage };
    return { storage, statements };
  }
  const writes = (statements: string[]) =>
    statements.filter((statement) => !statement.startsWith("SELECT"));

  it("a root drops it", () => {
    const { storage, statements } = recording({ facet: false, rows: 0 });
    removeReleaseTable(storage, "cf_old");
    expect(writes(statements)).toEqual(["DROP TABLE cf_old"]);
  });

  it("a sub-agent empties it when it holds a row", () => {
    const { storage, statements } = recording({ facet: true, rows: 2 });
    removeReleaseTable(storage, "cf_old");
    expect(writes(statements)).toEqual(["DELETE FROM cf_old"]);
  });

  it("a sub-agent writes nothing when it holds no row", () => {
    const { storage, statements } = recording({ facet: true, rows: 0 });
    removeReleaseTable(storage, "cf_old");
    expect(writes(statements)).toEqual([]);
  });
});
