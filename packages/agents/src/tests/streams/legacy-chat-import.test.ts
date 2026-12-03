import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { StreamBenchObject } from "../capabilities/streams-bench";

describe("legacy chat stream import", () => {
  it("drops the old tables at the root once their streams are imported", async () => {
    const stub = env.StreamBenchObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: StreamBenchObject) => {
      const { chunks, tables } = await instance.probeLegacyImport(false);
      expect(chunks).toBe(1);
      expect(tables).toEqual([]);
    });
  });

  it("empties the old tables in a facet instead of dropping them", async () => {
    // A facet that drops old indexed tables at its first start after an
    // upgrade can reset its tree's storage on a deployment; deleting the
    // rows is safe.
    const stub = env.StreamBenchObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: StreamBenchObject) => {
      const { chunks, tables } = await instance.probeLegacyImport(true);
      expect(chunks).toBe(1);
      expect(tables).toEqual([
        "cf_ai_chat_stream_chunks",
        "cf_ai_chat_stream_metadata"
      ]);
    });
  });
  it("counts the progress an earlier release kept into Streams' counters once: a root drops its table, a sub-agent empties it", async () => {
    for (const facet of [false, true]) {
      const stub = env.StreamBenchObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: StreamBenchObject) => {
        expect(await instance.probeLegacyProgressImport(facet)).toEqual({
          // The retired total and the seeded pre-derivation total.
          marker: 7,
          tables: facet ? ["cf_agents_chat_progress"] : [],
          rowsLeft: 0
        });
      });
    }
  });

  it("makes no counters table until something is counted", async () => {
    const stub = env.StreamBenchObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: StreamBenchObject) => {
      expect(await instance.probeCountersTableAfterStart()).toBe(false);
    });
  });
});
