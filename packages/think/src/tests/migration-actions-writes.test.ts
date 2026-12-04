import { describe, expect, it } from "vitest";
import { releasedActionsMigration } from "../action-ledger";

/**
 * What the action step writes to the key-value store: each of
 * think@0.24.0's three keys is deleted only when it is there, so an object
 * with nothing of 0.24.0's actions writes nothing.
 */
describe("the action step's key deletes", () => {
  const KEYS = [
    "cf_think_deferred_resolved_pauses",
    "cf_think_action_ledger:last_swept_at",
    "cf_think_action_pending_approvals:last_swept_at"
  ];

  /** A storage with no table of 0.24.0's, and the keys in `held`. */
  function recording(held: Record<string, unknown>) {
    const deleted: string[] = [];
    const storage = {
      sql: {
        exec: () => {
          throw new Error("no such table");
        }
      },
      kv: {
        get: (key: string) => held[key],
        delete: (key: string) => {
          deleted.push(key);
        }
      }
    } as unknown as { sql: SqlStorage; kv: SyncKvStorage };
    return { storage, deleted };
  }
  const step = releasedActionsMigration(() => true);

  it("deletes no key that is not there", () => {
    const { storage, deleted } = recording({});
    step(storage);
    expect(deleted).toEqual([]);
  });

  it("deletes each key that is there, and only those", () => {
    const { storage, deleted } = recording({
      [KEYS[1]]: 1,
      [KEYS[2]]: 2
    });
    step(storage);
    expect(deleted).toEqual([KEYS[1], KEYS[2]]);
  });

  it("deletes the resolved-pauses key once its entries are runs", () => {
    const { storage, deleted } = recording({ [KEYS[0]]: [] });
    step(storage);
    expect(deleted).toEqual([KEYS[0]]);
  });
});
