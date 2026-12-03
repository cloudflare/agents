import { describe, expect, it } from "vitest";
import { migrateReleaseStorage } from "../release-migration";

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
