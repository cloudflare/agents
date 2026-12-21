import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SessionHarnessObject } from "../capabilities/sessions";
import type { SessionChangeEvent, SessionMessage } from "../../sessions";
import {
  REPLAY_ITEM_BYTES as SEARCH_INDEX_BYTES,
  REPLAY_PAGE_BYTES
} from "../../internal/platform-limits";
import { MAX_INLINE_ROW_BYTES, splitContent } from "../../sessions/chunking";

/**
 * Capability-level Sessions tests: the capability installed on a minimal
 * real Durable Object through a real Lifecycle over real SQLite, with no
 * fakes at all.
 *
 * Sessions is a MESSAGE store. A message rides in one row until its
 * serialized JSON exceeds `MAX_INLINE_ROW_BYTES`; then it is split across
 * continuation rows and reassembled on read. Nothing is truncated, and no
 * message is too large to store.
 */

/** A payload no single message row can hold. */
const OVER_BUDGET_BYTES = MAX_INLINE_ROW_BYTES + 256 * 1024;

function sqlOf(instance: object): SqlStorage {
  // SAFETY: tests read the object's own storage.
  return (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
}

function text(id: string, body: string, role = "user"): SessionMessage {
  return { id, role, parts: [{ type: "text", text: body }] };
}

/**
 * Prose no single row can hold. Chunking tests use text, not media: an image
 * leaves the message for the attachment store before the row is ever measured,
 * so it never reaches the chunker.
 */
function bigText(id: string): SessionMessage {
  return text(id, "z".repeat(OVER_BUDGET_BYTES));
}

function imageMessage(id: string, payloadBytes: number): SessionMessage {
  const payload = btoa("p".repeat(payloadBytes));
  return {
    id,
    role: "user",
    parts: [
      { type: "text", text: "see attached" },
      {
        type: "file",
        mediaType: "image/png",
        filename: "pic.png",
        url: `data:image/png;base64,${payload}`
      }
    ]
  };
}

async function collect(
  iterator: AsyncGenerator<SessionMessage, void, undefined>
): Promise<SessionMessage[]> {
  const messages: SessionMessage[] = [];
  for await (const message of iterator) messages.push(message);
  return messages;
}

describe("Sessions capability", () => {
  it("appends a chain, follows the latest leaf, and round-trips content", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      const first = await session.appendMessage(text("m1", "hello"));
      expect(first.inserted).toBe(true);
      await session.appendMessage(text("m2", "hi there", "assistant"));
      await session.appendMessage(text("m3", "follow-up"));

      const history = await session.getHistory();
      expect(history.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
      expect(history[0].parts[0].text).toBe("hello");

      const leaf = await session.getLatestLeaf();
      expect(leaf?.id).toBe("m3");
      expect(await session.getHistoryRowStats()).toHaveLength(3);

      const streamed = await collect(session.history());
      expect(streamed.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    });
  });

  it("is idempotent on message ids and returns the existing stored row", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("dup", "first"));
      const second = await session.appendMessage(text("dup", "second"));
      expect(second).toMatchObject({
        inserted: false,
        message: { id: "dup", parts: [{ type: "text", text: "first" }] }
      });
      const stored = await session.getMessage("dup");
      expect(stored?.parts[0].text).toBe("first");
      expect(await session.getHistoryRowStats()).toHaveLength(1);
    });
  });

  it("branches with an explicit parent and lists siblings", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("a", "root"));
      await session.appendMessage(text("b1", "answer one", "assistant"));
      await session.appendMessage(text("b2", "answer two", "assistant"), {
        parentId: "a"
      });

      const branches = await session.getBranches("a");
      expect(branches.map((m) => m.id).sort()).toEqual(["b1", "b2"]);

      // The most recent append is the active tip, even for a branch append.
      const history = await session.getHistory();
      expect(history.map((m) => m.id)).toEqual(["a", "b2"]);

      // A leaf-addressed read follows the other branch.
      const other = await session.getHistory({ leafId: "b1" });
      expect(other.map((m) => m.id)).toEqual(["a", "b1"]);
    });
  });

  it("treats null parent as root and falls back to root for foreign parents", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("r1", "one"));
      await session.appendMessage(text("r2", "two"), { parentId: null });
      expect((await session.getHistory()).map((m) => m.id)).toEqual(["r2"]);

      await session.appendMessage(text("r3", "three"), {
        parentId: "not-a-real-id"
      });
      expect((await session.getHistory()).map((m) => m.id)).toEqual(["r3"]);
    });
  });

  it("updates messages in place and returns null for unknown ids", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("u1", "before"));
      const updated = await session.updateMessage(text("u1", "after"));
      expect(updated?.parts[0].text).toBe("after");
      expect((await session.getMessage("u1"))?.parts[0].text).toBe("after");

      // An absent id is a miss, not a failure: no row, no throw, no event.
      expect(await session.updateMessage(text("missing", "nope"))).toBeNull();
      expect(await session.getMessage("missing")).toBeNull();
    });
  });

  it("builds the FTS index on the first search, never on append", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("plain", "the quick brown fox"));
      // An object that has never searched pays nothing for an index.
      expect(
        instance
          .tableNames()
          .some((name) => name.startsWith("cf_agents_session_fts"))
      ).toBe(false);

      // The first search creates the index and backfills existing rows.
      const hits = await session.search("quick brown");
      expect(hits.map((hit) => hit.id)).toEqual(["plain"]);
      expect(instance.tableNames()).toContain("cf_agents_session_fts");
    });
  });

  it("indexes the first row budget of a message whose text is larger than a row", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.search("warm");
      // 3 MB of text: stored across continuation rows, more than one FTS
      // row can hold.
      const body = `needle ${"x ".repeat(MAX_INLINE_ROW_BYTES / 2 + 100_000)}`;
      await session.appendMessage(text("big", body));
      expect((await session.search("needle")).map((hit) => hit.id)).toEqual([
        "big"
      ]);
      const [stored] = await session.getHistory();
      expect(stored.parts[0]).toMatchObject({ text: body });
    });
  });

  it("does not index a word the search budget cuts in two", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.search("warm");
      // The budget ends three bytes into "needle".
      const prefix = `${"x".repeat(SEARCH_INDEX_BYTES - 4)} `;
      await session.appendMessage(text("cut", `${prefix}needle and more`));
      expect(await session.search("nee")).toEqual([]);
      expect(await session.search("needle")).toEqual([]);
    });
  });

  it("treats punctuation as a word boundary at the search budget", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.search("warm");
      // A comma, then a word the budget cuts three bytes in.
      await session.appendMessage(
        text("comma", `${"x".repeat(SEARCH_INDEX_BYTES - 4)},needle more`)
      );
      expect(await session.search("nee")).toEqual([]);
      // A whole word right before a comma at the budget stays searchable.
      await session.appendMessage(
        text("whole", `${"y".repeat(SEARCH_INDEX_BYTES - 7)} needle,more`)
      );
      expect((await session.search("needle")).map((hit) => hit.id)).toEqual([
        "whole"
      ]);
    });
  });

  it("keeps a combining mark and an emoji whole at the search budget", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.search("warm");
      // The budget ends right before a combining accent, inside the word.
      await session.appendMessage(
        text("accent", `${"x".repeat(SEARCH_INDEX_BYTES - 5)} nee\u0301dle`)
      );
      expect(await session.search("nee")).toEqual([]);
      // The separator before the cut word is an emoji (two UTF-16 units).
      await session.appendMessage(
        text(
          "emoji",
          `start ${"y".repeat(SEARCH_INDEX_BYTES - 13)}\u{1F600}abcdef`
        )
      );
      const [hit] = await session.search("start");
      expect(hit.id).toBe("emoji");
      expect(hit.content).not.toMatch(
        /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/
      );
      expect(hit.content.endsWith("y")).toBe(true);
    });
  });

  it("indexes the first 1.9 MB of a message's text, though the row holds more", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      // Stored before the index exists, then after: both are indexed alike.
      await session.appendMessage(
        text("old", `early ${"x ".repeat(SEARCH_INDEX_BYTES / 2)}late`)
      );
      expect(instance.contentChunks("", "old")).toBe(0);
      expect((await session.search("early")).map((hit) => hit.id)).toEqual([
        "old"
      ]);
      expect(await session.search("late")).toEqual([]);
      await session.deleteMessages(["old"]);
      // One row (under MAX_INLINE_ROW_BYTES), with a word past the search
      // budget: a search returns its hits' indexed text, so it stays small.
      await session.appendMessage(
        text("long", `early ${"x ".repeat(SEARCH_INDEX_BYTES / 2)}late`)
      );
      expect(instance.contentChunks("", "long")).toBe(0);
      expect((await session.search("early")).map((hit) => hit.id)).toEqual([
        "long"
      ]);
      expect(await session.search("late")).toEqual([]);
      const [hit] = await session.search("early");
      expect(new TextEncoder().encode(hit.content).length).toBeLessThanOrEqual(
        SEARCH_INDEX_BYTES
      );
    });
  });

  it("returns search hits until their text passes REPLAY_PAGE_BYTES", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.search("warm");
      // Twelve 1.8 MB hits: 21.6 MB by count, so only the first ones that
      // fit in REPLAY_PAGE_BYTES come back, in rank order.
      for (let i = 0; i < 12; i++) {
        await session.appendMessage(
          text(`big-${i}`, `needle ${"x ".repeat(900_000)}`)
        );
      }
      const hits = await session.search("needle");
      const bytes = hits.reduce(
        (sum, hit) => sum + new TextEncoder().encode(hit.content).length,
        0
      );
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.length).toBeLessThan(12);
      expect(bytes).toBeLessThanOrEqual(REPLAY_PAGE_BYTES);
      // A narrow query is still limited by count only.
      await session.appendMessage(text("small", "haystack"));
      expect((await session.search("haystack")).map((h) => h.id)).toEqual([
        "small"
      ]);
    });
  });

  it("backfills a split message whose id another session's indexed message shares", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      await instance.sessions
        .session("a")
        .appendMessage(
          text(
            "same",
            `alpha ${"x ".repeat(MAX_INLINE_ROW_BYTES / 2 + 100_000)}`
          )
        );
      await instance.sessions
        .session("b")
        .appendMessage(
          text(
            "same",
            `beta ${"x ".repeat(MAX_INLINE_ROW_BYTES / 2 + 100_000)}`
          )
        );
      // An earlier release's index holding only session a's copy.
      sqlOf(instance).exec(
        `CREATE VIRTUAL TABLE cf_agents_session_fts
         USING fts5(id UNINDEXED, session_id UNINDEXED, role UNINDEXED, content, tokenize='porter unicode61')`
      );
      sqlOf(instance).exec(
        `INSERT INTO cf_agents_session_fts (id, session_id, role, content)
         VALUES ('same', 'a', 'user', 'alpha')`
      );
    });
    // Start on the upgraded code with that index in place.
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      expect(
        (await instance.sessions.session("b").search("beta")).map((h) => h.id)
      ).toEqual(["same"]);
      expect(await instance.sessions.session("a").search("alpha")).toHaveLength(
        1
      );
    });
  });

  it("indexes the split messages an index from an earlier release left out", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(
        text("big", `needle ${"x ".repeat(MAX_INLINE_ROW_BYTES / 2 + 100_000)}`)
      );
      await session.appendMessage(
        text(
          "big2",
          `haystack ${"x ".repeat(MAX_INLINE_ROW_BYTES / 2 + 100_000)}`
        )
      );
      // The index as an earlier release built it: no marker, one split
      // message missing and one already indexed.
      sqlOf(instance).exec(
        `CREATE VIRTUAL TABLE cf_agents_session_fts
         USING fts5(id UNINDEXED, session_id UNINDEXED, role UNINDEXED, content, tokenize='porter unicode61')`
      );
      sqlOf(instance).exec(
        `INSERT INTO cf_agents_session_fts (id, session_id, role, content)
         VALUES ('big2', '', 'user', 'haystack')`
      );
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      expect((await session.search("needle")).map((hit) => hit.id)).toEqual([
        "big"
      ]);
      // Once: a second search finds it once, not twice.
      expect(await session.search("needle")).toHaveLength(1);
      // The one already indexed is not indexed again.
      expect(await session.search("haystack")).toHaveLength(1);
    });
  });

  it("refreshes the search row when only a message's role changes", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.search("warm");
      await session.appendMessage(text("r", "the quick brown fox", "user"));
      await session.updateMessage(
        text("r", "the quick brown fox", "assistant")
      );
      expect(await session.search("quick")).toMatchObject([
        { id: "r", role: "assistant" }
      ]);
    });
  });

  it("backfills a message stored across continuation rows on the first search", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      // Stored before anything searched: split across continuation rows.
      await session.appendMessage(
        text("big", `needle ${"x ".repeat(MAX_INLINE_ROW_BYTES / 2 + 100_000)}`)
      );
      expect((await session.search("needle")).map((hit) => hit.id)).toEqual([
        "big"
      ]);
    });
  });

  it("splices children to the grandparent on mid-chain delete", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("s1", "one"));
      await session.appendMessage(text("s2", "two"));
      await session.appendMessage(text("s3", "three"));

      await session.deleteMessages(["s2"]);
      // The legacy provider left a gap here, silently truncating history to
      // just the leaf. Splicing keeps the older rows reachable.
      expect((await session.getHistory()).map((m) => m.id)).toEqual([
        "s1",
        "s3"
      ]);

      await session.deleteMessages(["s3"]);
      expect((await session.getHistory()).map((m) => m.id)).toEqual(["s1"]);
      expect((await session.getLatestLeaf())?.id).toBe("s1");
    });
  });

  it("bulk-deletes spans and rewires surviving branch boundaries", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("root", "root"));
      await session.appendMessage(text("left-1", "left one"));
      await session.appendMessage(text("left-2", "left two"));
      await session.appendMessage(text("left-leaf", "left leaf"));
      await session.appendMessage(text("right", "right"), {
        parentId: "root"
      });

      await session.deleteMessages(["left-1", "left-2"]);
      expect(
        (await session.getHistory({ leafId: "left-leaf" })).map(
          (message) => message.id
        )
      ).toEqual(["root", "left-leaf"]);
      expect(
        (await session.getHistory({ leafId: "right" })).map(
          (message) => message.id
        )
      ).toEqual(["root", "right"]);

      await session.deleteMessages(["root", "left-leaf"]);
      expect(
        (await session.getHistory({ leafId: "right" })).map((m) => m.id)
      ).toEqual(["right"]);
    });
  });

  it("clears messages and compactions", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("c1", "one"));
      await session.appendMessage(text("c2", "two"));
      await session.addCompaction("summary", "c1", "c2");
      await session.clearMessages();
      expect(await session.getHistory()).toEqual([]);
      expect(await session.getCompactions()).toEqual([]);
      expect(await session.getLatestLeaf()).toBeNull();
    });
  });

  it("renders compaction overlays and extends them iteratively", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      for (let i = 1; i <= 4; i++) {
        await session.appendMessage(
          text(`m${i}`, `message ${i}`, i % 2 === 0 ? "assistant" : "user")
        );
      }
      await session.addCompaction("first summary", "m1", "m2");
      let history = await session.getHistory();
      expect(history).toHaveLength(3);
      expect(history[0].id).toMatch(/^compaction_/);
      expect(history[0].parts[0].text).toBe("first summary");
      expect(history.slice(1).map((m) => m.id)).toEqual(["m3", "m4"]);

      // An iterative compact() extends the existing overlay's range.
      session.onCompaction(async (messages) => ({
        fromMessageId: messages[0].id,
        toMessageId: "m3",
        summary: "extended summary"
      }));
      const result = await session.compact();
      expect(result?.fromMessageId).toBe("m1");
      history = await session.getHistory();
      expect(history).toHaveLength(2);
      expect(history[0].parts[0].text).toBe("extended summary");
      expect(history[1].id).toBe("m4");
    });
  });

  it("never stores a compaction overlay echoed back as a write (#1984)", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      for (let i = 1; i <= 4; i++) {
        await session.appendMessage(
          text(`m${i}`, `message ${i}`, i % 2 === 0 ? "assistant" : "user")
        );
      }
      await session.addCompaction("summary", "m1", "m2");
      const [overlay] = await session.getHistory();
      expect(overlay.id).toMatch(/^compaction_/);

      const events: SessionChangeEvent[] = [];
      instance.sessions.subscribe((event) => {
        events.push(event);
      });

      // A client posts its whole transcript back, overlay included. Every
      // write aperture drops it without storing a row or announcing a change.
      expect(await session.appendMessage(overlay)).toEqual({
        inserted: false,
        message: overlay
      });
      expect(
        await session.upsertMessage(overlay, { source: "client" })
      ).toEqual({ inserted: false, message: overlay });
      expect(await session.updateMessage(overlay)).toBeNull();
      const sync = session.__DO_NOT_USE_WILL_BREAK__sync().upsert(overlay);
      expect(sync.result.inserted).toBe(false);
      await sync.after();

      expect(await session.getMessage(overlay.id)).toBeNull();
      expect(instance.messageRows("").map((row) => row.id)).toEqual([
        "m1",
        "m2",
        "m3",
        "m4"
      ]);
      expect(events).toEqual([]);

      // The next real message still attaches to the real leaf.
      await session.appendMessage(text("m5", "next"));
      expect((await session.getHistory()).map((m) => m.id)).toEqual([
        overlay.id,
        "m3",
        "m4",
        "m5"
      ]);
      expect(instance.messageRows("").at(-1)).toMatchObject({
        id: "m5",
        parent_id: "m4"
      });
    });
  });

  it("hides overlay rows stored before the write guard and re-parents their children (#1984)", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      for (let i = 1; i <= 4; i++) {
        await session.appendMessage(
          text(`m${i}`, `message ${i}`, i % 2 === 0 ? "assistant" : "user")
        );
      }
      await session.addCompaction("summary", "m1", "m2");
      const [overlay] = await session.getHistory();

      // Reproduce an affected session: the echoed overlay was stored as a
      // real row under the leaf. Import is verbatim and bypasses the guard.
      await session.importMessage(overlay, { parentId: "m4", createdAt: 5 });

      // The stray row is the newest row, but never the visible leaf.
      expect((await session.getLatestLeaf())?.id).toBe("m4");
      expect((await session.getHistory()).map((m) => m.id)).toEqual([
        overlay.id,
        "m3",
        "m4"
      ]);

      // The next turn attaches beneath the stray row, which is exactly how
      // affected sessions look in storage.
      await session.appendMessage(text("m5", "after the echo"));
      expect(instance.messageRows("").at(-1)).toMatchObject({
        id: "m5",
        parent_id: overlay.id
      });

      // Every read shows the overlay once, with the stray row's child in its
      // place as a child of the stray row's parent.
      const expected = [overlay.id, "m3", "m4", "m5"];
      expect((await session.getHistory()).map((m) => m.id)).toEqual(expected);
      expect(
        (await collect(session.history({ newestFirst: true }))).map((m) => m.id)
      ).toEqual([...expected].reverse());
      expect(
        (await session.getRecentHistory(1024 * 1024)).messages.map((m) => m.id)
      ).toEqual(expected);
      expect((await session.getHistoryRowStats()).map((row) => row.id)).toEqual(
        ["m1", "m2", "m3", "m4", "m5"]
      );
      expect((await session.getBranches("m4")).map((m) => m.id)).toEqual([
        "m5"
      ]);
      expect((await session.getLatestLeaf())?.id).toBe("m5");

      // A branch off the child still walks through the hidden row.
      await session.appendMessage(text("m6", "branch"), { parentId: "m5" });
      expect(
        (await session.getHistory({ leafId: "m6" })).map((m) => m.id)
      ).toEqual([overlay.id, "m3", "m4", "m5", "m6"]);
    });
  });

  it("keeps an imported compaction summary that this session has no overlay for", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const source = instance.sessions.session("source");
      for (let i = 1; i <= 4; i++) {
        await source.appendMessage(
          text(`m${i}`, `message ${i}`, i % 2 === 0 ? "assistant" : "user")
        );
      }
      await source.addCompaction("earlier discussion", "m1", "m2");

      // A cross-object move imports what `history()` yields, summary
      // included. The destination holds no compaction record for it, so the
      // stored summary is the only copy of the compacted prefix.
      const destination = instance.sessions.session("destination");
      let parentId: string | null = null;
      let createdAt = 1;
      for await (const message of source.history()) {
        await destination.importMessage(message, {
          parentId,
          createdAt: createdAt++
        });
        parentId = message.id;
      }

      const expected = (await source.getHistory()).map((m) => m.id);
      expect(expected[0]).toMatch(/^compaction_/);
      const imported = await destination.getHistory();
      expect(imported.map((m) => m.id)).toEqual(expected);
      expect(imported[0].parts[0].text).toBe("earlier discussion");
      expect(
        (await collect(destination.history({ newestFirst: true }))).map(
          (m) => m.id
        )
      ).toEqual([...expected].reverse());
      expect((await destination.getHistoryRowStats()).map((r) => r.id)).toEqual(
        expected
      );
      expect(
        (await destination.getBranches(expected[0])).map((m) => m.id)
      ).toEqual(["m3"]);
    });
  });

  it("lists a hidden overlay row's children among their siblings in seq order", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("m1", "question"));
      await session.appendMessage(text("m2", "answer", "assistant"));
      const compaction = await session.addCompaction("summary", "m1", "m2");
      const overlayId = `compaction_${compaction.id}`;

      // m2's children in insertion order: the stray overlay row, a sibling
      // branch, then the stray row's own child.
      await session.importMessage(
        { id: overlayId, role: "assistant", parts: [] },
        { parentId: "m2", createdAt: 3 }
      );
      await session.appendMessage(text("alt", "branch"), { parentId: "m2" });
      await session.appendMessage(text("next", "follow-up"), {
        parentId: overlayId
      });

      expect((await session.getBranches("m2")).map((m) => m.id)).toEqual([
        "alt",
        "next"
      ]);
    });
  });

  it("hides an overlay row before a later compaction on a newest-first read", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("m1", "question"));
      await session.appendMessage(text("m2", "answer", "assistant"));
      const first = await session.addCompaction("first summary", "m1", "m2");
      const overlayId = `compaction_${first.id}`;
      await session.importMessage(
        text(overlayId, "first summary", "assistant"),
        {
          parentId: "m2",
          createdAt: 3
        }
      );
      await session.appendMessage(text("m3", "more"));
      await session.appendMessage(text("m4", "reply", "assistant"));
      await session.appendMessage(text("m5", "latest"));
      await session.addCompaction("second summary", "m3", "m4");

      // Reaching m4, a compaction's end, the newest-first walk replays the
      // older prefix from path ids, where the stored echo sits between spans.
      const forward = (await session.getHistory()).map((m) => m.id);
      const backward = (
        await collect(session.history({ newestFirst: true }))
      ).map((m) => m.id);
      expect(backward).toEqual([...forward].reverse());
      expect(backward.filter((id) => id === overlayId)).toHaveLength(1);
      expect(backward).toHaveLength(3);
    });
  });

  it("counts every visible row past 10,001 rows and never a hidden overlay row", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      let parentId: string | null = null;
      let createdAt = 0;
      const importNext = async (message: SessionMessage) => {
        await session.importMessage(message, {
          parentId,
          createdAt: createdAt++
        });
        parentId = message.id;
      };
      for (let i = 0; i < 10_000; i++) await importNext(text(`cap-${i}`, "x"));
      // A record stored by an earlier release whose anchors never applied:
      // it hides its echoed row and nothing else.
      sqlOf(instance).exec(
        `INSERT INTO cf_agents_session_compactions
          (session_id, to_message_id, seq, id, summary, from_message_id, resume_id, created_at)
         VALUES ('', 'gone-b', 1, 'legacy', 's', 'gone-a', NULL, 0)`
      );
      await importNext(text("compaction_legacy", "s", "assistant"));
      await importNext(text("cap-10000", "x"));

      const perRow = (await session.getHistoryRowStats())[0].tokenEstimate;
      let compactions = 0;
      session
        .onCompaction(async () => {
          compactions++;
          return null;
        })
        .compactAfter(perRow * 10_002);

      // 10,002 visible rows: at the threshold. The hidden row does not count.
      await session.appendMessage(text("cap-10001", "x"));
      expect(compactions).toBe(0);
      // There is no cap: one more row is over.
      await session.appendMessage(text("cap-10002", "x"));
      expect(compactions).toBe(1);
    });
  }, 120_000);

  it("applies an overlay on a path past 10,001 rows that holds a hidden overlay row", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      let parentId: string | null = null;
      let createdAt = 0;
      const importNext = async (message: SessionMessage) => {
        await session.importMessage(message, {
          parentId,
          createdAt: createdAt++
        });
        parentId = message.id;
      };
      for (let i = 0; i < 10_000; i++) await importNext(text(`cap-${i}`, "x"));
      const compaction = await session.addCompaction("s", "cap-0", "cap-1");
      await importNext(text(`compaction_${compaction.id}`, "s", "assistant"));
      await importNext(text("cap-10000", "x"));
      await importNext(text("cap-10001", "x"));

      // The summary, cap-2..cap-9999, cap-10000, cap-10001. The echoed
      // overlay row is walked through and not shown.
      const recent = await session.getRecentHistory(Number.MAX_SAFE_INTEGER);
      expect(recent.messages).toHaveLength(10_001);
      expect(recent.messages[0].id).toBe(`compaction_${compaction.id}`);
      expect(recent.messages[1].id).toBe("cap-2");
      expect(recent.truncated).toBe(false);
    });
  }, 120_000);

  it("auto-compacts past the threshold using the derived token estimate", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      let compactions = 0;
      session
        .onCompaction(async (messages) => {
          compactions++;
          if (messages.length < 2) return null;
          return {
            fromMessageId: messages[0].id,
            toMessageId: messages[messages.length - 2].id,
            summary: "auto summary"
          };
        })
        .compactAfter(100);

      await session.appendMessage(text("t1", "short"));
      expect(compactions).toBe(0);

      await session.appendMessage(text("t2", "y".repeat(600), "assistant"));
      expect(compactions).toBe(1);
      const history = await session.getHistory();
      expect(history[0].parts[0].text).toBe("auto summary");
    });
  });

  it("keeps the auto-compaction estimate current across updates and branches", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      let compactions = 0;
      session
        .onCompaction(async (messages) => {
          compactions++;
          if (messages.length < 2) return null;
          return {
            fromMessageId: messages[0].id,
            toMessageId: messages[messages.length - 2].id,
            summary: "auto summary"
          };
        })
        .compactAfter(100);

      // Two small rows: the memoised total sits under the threshold.
      await session.appendMessage(text("u1", "short"));
      await session.appendMessage(text("u2", "short", "assistant"));
      expect(compactions).toBe(0);

      // An update that grows a counted row moves the total with it: the
      // next append sees the transcript over the threshold.
      await session.updateMessage(text("u2", "y".repeat(600), "assistant"));
      await session.appendMessage(text("u3", "short"));
      expect(compactions).toBe(1);

      // A branch append leaves the grown row off the active path, so the
      // total is re-derived for the new leaf rather than carried over.
      await session.appendMessage(text("b1", "short", "assistant"), {
        parentId: "u1"
      });
      expect(compactions).toBe(1);
      await session.appendMessage(text("b2", "short"));
      expect(compactions).toBe(1);
    });
  });

  it("forgets a rolled-back append's share of the estimate and the tail", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      let compactions = 0;
      session
        .onCompaction(async (messages) => {
          compactions++;
          if (messages.length < 2) return null;
          return {
            fromMessageId: messages[0].id,
            toMessageId: messages[messages.length - 2].id,
            summary: "auto summary"
          };
        })
        .compactAfter(100);

      await session.appendMessage(text("r1", "short"));
      expect(compactions).toBe(0);

      // A large row is written inside a transaction that then rolls back.
      // Its estimate and its place as the leaf must go with it.
      instance.appendThenRollback(text("r2", "y".repeat(600), "assistant"));
      expect(await session.getMessage("r2")).toBeNull();

      await session.appendMessage(text("r3", "short", "assistant"));
      expect(compactions).toBe(0);
      expect((await session.getHistory()).map((m) => m.id)).toEqual([
        "r1",
        "r3"
      ]);
    });
  });

  it("stamps a digest of the stored form on every write", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("k1", "first body"));
      const appended = instance.contentHash("", "k1");
      expect(appended).toMatch(/^[0-9a-f]{64}$/);

      // An identical re-send is decided by the digest and changes nothing.
      await session.updateMessage(text("k1", "first body"));
      expect(instance.contentHash("", "k1")).toBe(appended);

      // A changed body restamps.
      await session.updateMessage(text("k1", "second body"));
      const updated = instance.contentHash("", "k1");
      expect(updated).toMatch(/^[0-9a-f]{64}$/);
      expect(updated).not.toBe(appended);
    });
  });

  it("falls back to the stored content for a row written before the digest", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(text("k1", "first body"));
      const events: SessionChangeEvent[] = [];
      instance.sessions.subscribe((event) => {
        events.push(event);
      });

      // An undigested row still absorbs an identical re-send — and stamps a
      // digest, so it pays the read-back at most once.
      instance.clearContentHash("", "k1");
      await session.updateMessage(text("k1", "first body"));
      expect(events).toEqual([]);
      expect(instance.contentHash("", "k1")).toMatch(/^[0-9a-f]{64}$/);

      // And an undigested row that really changed is written and dispatched.
      instance.clearContentHash("", "k1");
      await session.updateMessage(text("k1", "second body"));
      expect(events.map((event) => event.type)).toEqual(["update"]);
      expect((await session.getMessage("k1"))?.parts[0].text).toBe(
        "second body"
      );
    });
  });

  it("falls back across the continuation rows of an undigested large row", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      const body = "y".repeat(MAX_INLINE_ROW_BYTES + 1024 * 1024);
      await session.appendMessage(text("s1", body));
      expect(instance.continuationRows("", "s1").length).toBeGreaterThan(0);

      // The reassembled compare spans the continuations, so a change that
      // lands past the first row's budget is still seen as a change.
      instance.clearContentHash("", "s1");
      await session.updateMessage(text("s1", `${body}!`));
      expect((await session.getMessage("s1"))?.parts[0].text).toBe(`${body}!`);
    });
  });

  it("keeps counting the estimate past 10,001 rows", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      let parentId: string | null = null;
      for (let i = 0; i < 10_000; i++) {
        await session.importMessage(text(`cap-${i}`, "x"), {
          parentId,
          createdAt: i
        });
        parentId = `cap-${i}`;
      }
      // Every row estimates the same, and the estimate keeps counting past
      // the 10,001 rows a read used to stop at.
      const perRow = (await session.getHistoryRowStats())[0].tokenEstimate;
      let compactions = 0;
      session
        .onCompaction(async () => {
          compactions++;
          return null;
        })
        .compactAfter(perRow * 10_002);

      await session.appendMessage(text("cap-10000", "x"));
      await session.appendMessage(text("cap-10001", "x"));
      expect(compactions).toBe(0);
      await session.appendMessage(text("cap-10002", "x"));
      expect(compactions).toBe(1);
    });
  }, 120_000);

  it("streams history in bounded batches", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      for (let i = 0; i < 5; i++) {
        await session.appendMessage(text(`batch-${i}`, "x".repeat(100)));
      }

      const batches: SessionMessage[][] = [];
      for await (const batch of session.historyBatches({ batchSize: 2 })) {
        batches.push(batch);
      }
      expect(batches.map((batch) => batch.length)).toEqual([2, 2, 1]);

      const oneMessageBytes = new TextEncoder().encode(
        JSON.stringify(text("batch-0", "x".repeat(100)))
      ).byteLength;
      const byteBatches: SessionMessage[][] = [];
      for await (const batch of session.historyBatches({
        batchSize: 50,
        maxBatchBytes: oneMessageBytes + 10
      })) {
        byteBatches.push(batch);
      }
      expect(byteBatches).toHaveLength(5);
    });
  });

  it("streams history newest first and stops hydrating when the consumer stops", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      for (let i = 0; i < 6; i++) {
        await session.appendMessage(text(`n${i}`, `body ${i}`));
      }
      // Compaction overlays collapse the same span in either direction.
      await session.addCompaction("summary of n1..n2", "n1", "n2");

      const forward: string[] = [];
      for await (const message of session.history()) forward.push(message.id);
      const backward: string[] = [];
      for await (const message of session.history({ newestFirst: true })) {
        backward.push(message.id);
      }
      expect(backward).toEqual([...forward].reverse());
      expect(backward.slice(0, 3)).toEqual(["n5", "n4", "n3"]);
      expect(backward.at(-1)).toBe("n0");
      expect(backward.find((id) => id.startsWith("compaction_"))).toBeDefined();

      // Breaking out after the first message returns the leaf alone.
      let first: SessionMessage | undefined;
      for await (const message of session.history({ newestFirst: true })) {
        first = message;
        break;
      }
      expect(first?.id).toBe("n5");

      // A branch leaf reads that branch, newest first.
      await session.appendMessage(text("branch", "alt"), { parentId: "n2" });
      const branch: string[] = [];
      for await (const message of session.history({
        leafId: "branch",
        newestFirst: true
      })) {
        branch.push(message.id);
      }
      expect(branch[0]).toBe("branch");
      expect(branch.at(-1)).toBe("n0");
    });
  });

  it("reports imports and direct compactions on the change feed", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      const events: SessionChangeEvent[] = [];
      instance.sessions.subscribe((event) => {
        events.push(event);
      });
      await session.appendMessage(text("e0", "first"));
      await session.appendMessage(text("e1", "second"));
      await session.importMessage(text("imported", "moved in"), {
        parentId: "e1",
        createdAt: 1
      });
      await session.addCompaction("first two", "e0", "e1");

      expect(events.map((event) => event.type)).toEqual([
        "append",
        "append",
        "import",
        "compaction"
      ]);
      const imported = events[2];
      expect(imported.type === "import" && imported.message.id).toBe(
        "imported"
      );
      expect(imported.type === "import" && imported.parentId).toBe("e1");
      const compaction = events[3];
      expect(
        compaction.type === "compaction" && compaction.compaction.summary
      ).toBe("first two");
    });
  });

  describe("mirror", () => {
    type Cached = SessionMessage & { cached: true };

    it("reduces appends, updates, deletes, and clears onto a host array", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const host = { messages: [] as Cached[] };
        const applied: Array<[string, string, boolean]> = [];
        session.mirror<Cached>({
          get: () => host.messages,
          set: (messages) => {
            host.messages = messages;
          },
          transform: (message) => ({ ...message, cached: true }),
          onApplied: (event, message, previous) => {
            applied.push([event.type, message.id, previous !== undefined]);
          }
        });

        await session.appendMessage(text("a", "one"));
        await session.appendMessage(text("b", "two"));
        await session.appendMessage(text("a", "duplicate"));
        expect(host.messages.map((m) => [m.id, m.cached])).toEqual([
          ["a", true],
          ["b", true]
        ]);

        await session.updateMessage(text("b", "two, edited"));
        expect(host.messages[1].parts).toEqual([
          { type: "text", text: "two, edited" }
        ]);

        // A host that reassigns its array is followed, not shadowed.
        host.messages = host.messages.filter((m) => m.id !== "a");
        await session.updateMessage(text("a", "not cached"));
        expect(host.messages.map((m) => m.id)).toEqual(["b"]);

        await session.appendMessage(text("c", "three"));
        await session.deleteMessages(["b"]);
        expect(host.messages.map((m) => m.id)).toEqual(["c"]);

        await session.clearMessages();
        expect(host.messages).toEqual([]);

        expect(applied).toEqual([
          ["append", "a", false],
          ["append", "b", false],
          ["update", "b", true],
          ["append", "c", false]
        ]);
      });
    });

    it("lets the host intercept events and ignores other sessions", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session("mine");
        let cache: SessionMessage[] = [];
        const intercepted: string[] = [];
        const unsubscribe = session.mirror({
          get: () => cache,
          set: (messages) => {
            cache = messages;
          },
          intercept: (event) => {
            if (event.type === "append" && event.parentId !== undefined) {
              intercepted.push(`branch:${event.message.id}`);
              return true;
            }
            if (event.type === "import") {
              intercepted.push(`import:${event.message.id}`);
            }
            return false;
          }
        });

        await session.appendMessage(text("root", "hi"));
        await session.appendMessage(text("alt", "branch"), {
          parentId: "root"
        });
        await session.importMessage(text("moved", "in"), {
          parentId: "root",
          createdAt: 1
        });
        await instance.sessions.session("theirs").appendMessage(text("x", "!"));
        expect(cache.map((m) => m.id)).toEqual(["root"]);
        expect(intercepted).toEqual(["branch:alt", "import:moved"]);

        unsubscribe();
        await session.appendMessage(text("after", "gone"));
        expect(cache.map((m) => m.id)).toEqual(["root"]);
      });
    });
  });

  it("budgets recent history with a floor and honest truncation", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      for (let i = 0; i < 6; i++) {
        await session.appendMessage(text(`m${i}`, "z".repeat(200)));
      }
      const stats = await session.getHistoryRowStats();
      expect(stats).toHaveLength(6);
      const perRow = stats[0].bytes;
      expect(stats[0].tokenEstimate).toBeGreaterThan(0);

      // The budget counts each message's stored bytes.
      const recent = await session.getRecentHistory(perRow * 2 + 10);
      expect(recent.messages).toHaveLength(2);
      expect(recent.truncated).toBe(true);
      expect(recent.totalContentBytes).toBe(
        stats.reduce((sum, row) => sum + row.bytes, 0)
      );

      // The budget is a hard ceiling with no count floor under it: a floor
      // that admitted rows regardless of size would defeat the bound it sits
      // under. A budget nothing fits still returns the newest message, because
      // returning nothing is worse.
      const starved = await session.getRecentHistory(1);
      expect(starved.messages.map((m) => m.id)).toEqual(["m5"]);
      expect(starved.truncated).toBe(true);
    });
  });

  it("a byte budget admits as many small messages as their stored bytes fit, as the release's did", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      // 300 messages of about 200 stored bytes, and a 20,000-byte budget:
      // the fixture of a small hydration window.
      for (let i = 0; i < 300; i++) {
        await session.importMessage(text(`w${i}`, "z".repeat(150)), {
          parentId: i === 0 ? null : `w${i - 1}`,
          createdAt: i
        });
      }
      const stats = await session.getHistoryRowStats();
      const perRow = stats[0].bytes;
      // What fits by stored bytes alone: the longest suffix within 20,000.
      let fits = 0;
      for (let used = 0, i = stats.length - 1; i >= 0; i--) {
        used += stats[i].bytes;
        if (used > 20_000) break;
        fits++;
      }
      expect(perRow).toBeGreaterThan(150);
      expect(fits).toBeGreaterThan(50);

      const recent = await session.getRecentHistory(20_000);
      expect(recent.messages).toHaveLength(fits);
      expect(recent.messages.at(-1)?.id).toBe("w299");
      expect(recent.truncated).toBe(true);
    });
  });

  it("reads every row of a path past 10,001 rows; a budgeted read returns its newest 10,001, truncated", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      // Import is the cheap write path: no sanitize, no change feed.
      let parentId: string | null = null;
      for (let i = 0; i < 10_002; i++) {
        await session.importMessage(text(`cap-${i}`, "x"), {
          parentId,
          createdAt: i
        });
        parentId = `cap-${i}`;
      }
      // The budgeted read stops at 10,001 messages whatever the budget, as
      // the released read did; `getHistory()` reads them all.
      const all = await session.getRecentHistory(Number.MAX_SAFE_INTEGER);
      expect(all.messages).toHaveLength(10_001);
      expect(all.messages[0].id).toBe("cap-1");
      expect(all.messages.at(-1)?.id).toBe("cap-10001");
      expect(all.truncated).toBe(true);
      expect(await session.getHistory()).toHaveLength(10_002);
      expect(await session.getHistoryRowStats()).toHaveLength(10_002);

      const lastFive = (await session.getHistoryRowStats())
        .slice(-5)
        .reduce((sum, row) => sum + row.bytes, 0);
      const budgeted = await session.getRecentHistory(lastFive + 1);
      expect(budgeted.messages.map((m) => m.id)).toEqual([
        "cap-9997",
        "cap-9998",
        "cap-9999",
        "cap-10000",
        "cap-10001"
      ]);
      expect(budgeted.truncated).toBe(true);
      // The read stops soon after the budget: it measured more than the
      // budget and never walked to the root to total the rest.
      expect(budgeted.totalContentBytes).toBeGreaterThan(lastFive);
      expect(budgeted.totalContentBytes).toBeLessThan(all.totalContentBytes);
    });
  }, 120_000);

  it("dispatches the change feed in order with stored messages", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const events: SessionChangeEvent[] = [];
      instance.sessions.subscribe((event) => {
        events.push(event);
      });
      const session = instance.sessions.session();
      await session.appendMessage(text("e1", "one"));
      await session.appendMessage(text("e1", "dup"));
      await session.updateMessage(text("e1", "two"));
      await session.deleteMessages(["e1"]);
      await session.clearMessages();

      expect(events.map((event) => event.type)).toEqual([
        "append",
        "append",
        "update",
        "delete",
        "clear"
      ]);
      const first = events[0];
      if (first.type !== "append") throw new Error("expected append");
      expect(first.inserted).toBe(true);
      expect(first.message.id).toBe("e1");
      const second = events[1];
      if (second.type !== "append") throw new Error("expected append");
      expect(second.inserted).toBe(false);
    });
  });

  it("strips reserved metadata only from client-source writes", async () => {
    const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
      const session = instance.sessions.session();
      await session.appendMessage(
        {
          ...text("server-msg", "trusted"),
          metadata: { channel: "email", other: 1 }
        },
        { source: "server" }
      );
      expect((await session.getMessage("server-msg"))?.metadata).toEqual({
        channel: "email",
        other: 1
      });

      await session.appendMessage(
        {
          ...text("client-msg", "untrusted"),
          metadata: { channel: "forged", other: 2 }
        },
        { source: "client" }
      );
      expect((await session.getMessage("client-msg"))?.metadata).toEqual({
        other: 2
      });

      await session.updateMessage(
        {
          ...text("server-msg", "client rewrite"),
          metadata: { turnMetadata: { admin: true }, other: 3 }
        },
        { source: "client" }
      );
      expect((await session.getMessage("server-msg"))?.metadata).toEqual({
        other: 3
      });
    });
  });

  describe("row chunking", () => {
    it("splits at the row budget, not before", () => {
      expect(splitContent("x".repeat(MAX_INLINE_ROW_BYTES))).toHaveLength(1);
      expect(splitContent("x".repeat(MAX_INLINE_ROW_BYTES + 1))).toHaveLength(
        2
      );
    });

    it("keeps a message just under the row budget in one row", async () => {
      // A real row near the budget: it must fit what the runtime stores.
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const original = text("mid", "z".repeat(MAX_INLINE_ROW_BYTES - 1_000));
        await session.appendMessage(original);

        expect(instance.contentChunks("", "mid")).toBe(0);
        expect(await session.getMessage("mid")).toEqual(original);
      });
    });

    it("keeps a message the row can hold in exactly one row", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const small = imageMessage("small", 128);
        await session.appendMessage(small);

        expect(instance.contentChunks("", "small")).toBe(0);
        expect(instance.continuationRows("", "small")).toEqual([]);
        expect((await session.getMessage("small"))?.parts[1].url).toBe(
          small.parts[1].url
        );
      });
    });

    it("splits an over-budget message and reads it back byte for byte", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const original = bigText("img");
        await session.appendMessage(original);

        const chunks = instance.contentChunks("", "img");
        expect(chunks).toBeGreaterThan(0);
        const rows = instance.continuationRows("", "img");
        expect(rows.map((row) => row.idx)).toEqual(
          Array.from({ length: chunks ?? 0 }, (_, index) => index + 1)
        );
        // Every slice respects the byte budget SQLite actually enforces.
        for (const row of rows) {
          expect(row.bytes).toBeLessThanOrEqual(MAX_INLINE_ROW_BYTES);
        }

        expect(await session.getMessage("img")).toEqual(original);
      });
    });

    it("round-trips a text part three rows long", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const body = "t".repeat(2 * MAX_INLINE_ROW_BYTES + 200_000);
        const original = text("big-text", body);
        await session.appendMessage(original);

        // Three rows at most the budget each: the message row and two
        // continuations.
        expect(instance.contentChunks("", "big-text")).toBe(2);
        const stored = await session.getMessage("big-text");
        expect(stored?.parts[0].text).toBe(body);
        expect(stored).toEqual(original);
      });
    });

    it("round-trips a tool output over the row budget", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const body = "o".repeat(MAX_INLINE_ROW_BYTES + 1_000_000);
        const original: SessionMessage = {
          id: "tool-out",
          role: "assistant",
          parts: [
            {
              type: "tool-inspect",
              toolCallId: "call-1",
              state: "output-available",
              input: { path: "/big" },
              output: { frames: [{ body }] }
            }
          ]
        };
        await session.appendMessage(original);

        expect(instance.contentChunks("", "tool-out")).toBeGreaterThan(0);
        expect(await session.getMessage("tool-out")).toEqual(original);
      });
    });

    it("sends a 2 MB image to the attachment store, not the chunker", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const original = imageMessage("png", 2 * 1000 * 1000);
        await session.appendMessage(original);

        // The two mechanisms do not overlap: media is extracted by type before
        // the row is measured, so the row never grows enough to need splitting.
        expect(instance.contentChunks("", "png")).toBe(0);
        expect(instance.continuationRows("", "png")).toEqual([]);
        expect(instance.attachmentRecords()).toHaveLength(1);

        const stored = await session.getMessage("png");
        expect(stored?.parts[1].url).toBe(original.parts[1].url);
      });
    });

    it("never splits a surrogate pair, and rejoins multi-byte content exactly", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        // 4-byte emoji repeated past the row budget, so a boundary lands in
        // the middle of the run and would split a pair if it were naive.
        const body = `${"🙂".repeat(MAX_INLINE_ROW_BYTES / 4)}é漢${"🙂".repeat(200_000)}`;
        const original = text("emoji", body);
        await session.appendMessage(original);

        expect(instance.contentChunks("", "emoji")).toBeGreaterThan(0);
        const stored = await session.getMessage("emoji");
        expect(stored?.parts[0].text).toBe(body);
        expect(stored?.parts[0].text?.length).toBe(body.length);
      });
    });

    it("deletes surplus continuations when a message shrinks", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        await session.appendMessage(
          text("shrink", "s".repeat(2 * MAX_INLINE_ROW_BYTES + 200_000))
        );
        expect(instance.contentChunks("", "shrink")).toBe(2);

        await session.updateMessage(
          text("shrink", "s".repeat(MAX_INLINE_ROW_BYTES + 200_000))
        );
        expect(instance.contentChunks("", "shrink")).toBe(1);
        expect(
          instance.continuationRows("", "shrink").map((r) => r.idx)
        ).toEqual([1]);

        await session.updateMessage(text("shrink", "tiny"));
        expect(instance.contentChunks("", "shrink")).toBe(0);
        expect(instance.continuationRows("", "shrink")).toEqual([]);
        expect((await session.getMessage("shrink"))?.parts[0].text).toBe(
          "tiny"
        );
      });
    });

    it("compares the FULL reassembled content in the no-op guard", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const body = "g".repeat(MAX_INLINE_ROW_BYTES + 1_000_000);
        await session.appendMessage(text("guard", body));
        expect(instance.contentChunks("", "guard")).toBeGreaterThan(0);

        const events: SessionChangeEvent[] = [];
        instance.sessions.subscribe((event) => {
          events.push(event);
        });
        // Identical: nothing is written even though slice 0 alone matches
        // many other messages that share the same opening bytes.
        await session.updateMessage(text("guard", body));
        expect(events).toEqual([]);

        // A change confined to the LAST continuation still counts as changed.
        await session.updateMessage(text("guard", `${body}!`));
        expect(events.map((event) => event.type)).toEqual(["update"]);
        expect((await session.getMessage("guard"))?.parts[0].text).toBe(
          `${body}!`
        );
      });
    });

    it("removes continuations on delete and on clear", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        await session.appendMessage(bigText("d1"));
        await session.appendMessage(bigText("d2"));
        expect(instance.continuationRowCount()).toBeGreaterThan(1);

        await session.deleteMessages(["d1"]);
        expect(instance.continuationRows("", "d1")).toEqual([]);
        expect(instance.continuationRows("", "d2").length).toBeGreaterThan(0);

        await session.clearMessages();
        expect(instance.continuationRowCount()).toBe(0);
      });
    });

    it("imports an over-budget message verbatim across continuations", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const original = bigText("i-media");
        await session.importMessage(original, {
          parentId: null,
          createdAt: 1000
        });

        expect(instance.contentChunks("", "i-media")).toBeGreaterThan(0);
        expect(await session.getMessage("i-media")).toEqual(original);
      });
    });

    it("counts continuation bytes in row stats and the hydration budget", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        await session.appendMessage(text("h0", "z".repeat(200)));
        await session.appendMessage(bigText("h1"));
        await session.appendMessage(text("h2", "z".repeat(200)));

        const rows = await session.getHistoryRowStats();
        const [, bigRow, leafRow] = rows;
        // `bytes` is the whole message, not just the slice the row holds.
        expect(bigRow.bytes).toBeGreaterThan(MAX_INLINE_ROW_BYTES);

        // A budget that covers the big row's FULL size reaches it.
        const generous = await session.getRecentHistory(
          bigRow.bytes + leafRow.bytes + 64
        );
        expect(generous.messages.map((m) => m.id)).toEqual(["h1", "h2"]);

        // A budget sized to slice 0 alone does not, because the continuation
        // bytes are charged too (#1710).
        const tight = await session.getRecentHistory(
          MAX_INLINE_ROW_BYTES + leafRow.bytes
        );
        expect(tight.messages.map((m) => m.id)).toEqual(["h2"]);
        expect(tight.truncated).toBe(true);
      });
    });
  });

  describe("slice boundaries", () => {
    const budget = 16;

    it("rejoins to the original string exactly", () => {
      const inputs = [
        "",
        "a",
        "x".repeat(1000),
        "🙂".repeat(97),
        `${"é".repeat(31)}🙂${"漢".repeat(29)}`,
        JSON.stringify({ parts: [{ text: `🙂é漢${"z".repeat(500)}` }] })
      ];
      for (const input of inputs) {
        expect(splitContent(input, budget).join("")).toBe(input);
      }
    });

    it("keeps every slice inside the BYTE budget", () => {
      const encoder = new TextEncoder();
      for (const slice of splitContent("🙂é漢".repeat(200), budget)) {
        expect(encoder.encode(slice).byteLength).toBeLessThanOrEqual(budget);
      }
    });

    it("never leaves a lone surrogate at a boundary", () => {
      // Every boundary of a pure-emoji string is a candidate pair split.
      for (const slice of splitContent("🙂".repeat(500), budget)) {
        expect(slice.length % 2).toBe(0);
        for (let i = 0; i < slice.length; i += 2) {
          expect(slice.charCodeAt(i)).toBeGreaterThanOrEqual(0xd800);
          expect(slice.charCodeAt(i)).toBeLessThanOrEqual(0xdbff);
          expect(slice.charCodeAt(i + 1)).toBeGreaterThanOrEqual(0xdc00);
          expect(slice.charCodeAt(i + 1)).toBeLessThanOrEqual(0xdfff);
        }
      }
    });

    it("returns one slice for content that fits", () => {
      expect(splitContent("small", budget)).toEqual(["small"]);
      expect(splitContent("")).toEqual([""]);
    });
  });

  describe("search", () => {
    it("maintains the index once it exists", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        await session.appendMessage(text("s1", "the quick brown fox"));
        expect((await session.search("quick brown")).map((h) => h.id)).toEqual([
          "s1"
        ]);
        // Rows written after the first search are indexed as they land...
        await session.appendMessage(text("s2", "a lazy dog"));
        expect((await session.search("lazy dog")).map((h) => h.id)).toEqual([
          "s2"
        ]);
        // ...updates replace the entry, and deletes drop it.
        await session.updateMessage(text("s2", "an alert cat"));
        expect(await session.search("lazy dog")).toEqual([]);
        await session.deleteMessages(["s1"]);
        expect(await session.search("quick brown")).toEqual([]);
      });
    });
  });

  describe("verbatim import", () => {
    it("imports historical messages with an explicit parent and timestamp", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        await session.importMessage(text("i1", "first"), {
          parentId: null,
          createdAt: 1000
        });
        await session.importMessage(text("i2", "second"), {
          parentId: "i1",
          createdAt: 2000
        });

        expect((await session.getMessage("i1"))?.parts[0].text).toBe("first");
        expect((await session.getLatestLeaf())?.id).toBe("i2");
        expect((await session.getHistory()).map((m) => m.id)).toEqual([
          "i1",
          "i2"
        ]);
        expect(instance.messageRows("")).toEqual([
          { id: "i1", seq: 1, type: "message", parent_id: null },
          { id: "i2", seq: 2, type: "message", parent_id: "i1" }
        ]);
      });
    });

    it("is idempotent on message ids and reports only the row it wrote", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const events: SessionChangeEvent[] = [];
        instance.sessions.subscribe((event) => {
          events.push(event);
        });
        const session = instance.sessions.session();
        await session.importMessage(text("i1", "first"), {
          parentId: null,
          createdAt: 1000
        });
        await session.importMessage(text("i1", "duplicate root"), {
          parentId: null,
          createdAt: 3000
        });

        expect((await session.getMessage("i1"))?.parts[0].text).toBe("first");
        expect((await session.getHistory()).map((m) => m.id)).toEqual(["i1"]);
        // An import is a migration, not a turn: a host cache marks itself
        // stale on the `import` event rather than mirroring the row, and the
        // ignored duplicate reports nothing at all.
        expect(events.map((event) => event.type)).toEqual(["import"]);
      });
    });

    it("stores the message verbatim", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        const original = imageMessage("i-media", 1_200_000);
        await session.importMessage(original, {
          parentId: null,
          createdAt: 1000
        });

        expect(await session.getMessage("i-media")).toEqual(original);
      });
    });
  });

  describe("schema", () => {
    it("keys every table without a rowid and owns no context table", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        await instance.sessions.session().appendMessage(text("s", "schema"));

        for (const table of [
          "cf_agents_session_messages",
          "cf_agents_session_message_chunks",
          "cf_agents_session_compactions",
          "cf_agents_session_config"
        ]) {
          expect(instance.isWithoutRowid(table)).toBe(true);
        }

        // Ordering is `ORDER BY seq`, never rowid, and rows carry a type.
        expect(instance.columnNames("cf_agents_session_messages")).toEqual([
          "session_id",
          "id",
          "seq",
          "parent_id",
          "type",
          "role",
          "content",
          "content_chunks",
          "token_estimate",
          "created_at",
          // The digest of the stored form, stamped by the write that
          // produced the row. Nullable: rows older than the column have none.
          "content_hash"
        ]);
        // A continuation row carries its slice and nothing else: no media
        // type, no size, no hash. It is the message row's tail, not a record.
        expect(
          instance.columnNames("cf_agents_session_message_chunks")
        ).toEqual(["session_id", "id", "idx", "content"]);
        // Nothing survives of the attachment store.
        expect(instance.tableNames()).not.toContain(
          "cf_agents_session_attachments"
        );
        // Context blocks belong to `agents/context`, which creates the table
        // lazily. Sessions must not create it.
        expect(instance.tableNames()).not.toContain("cf_agents_context_blocks");
      });
    });

    it("keys messages by (session_id, id), so ids may repeat across sessions", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const left = instance.sessions.session("left");
        const right = instance.sessions.session("right");
        await left.appendMessage(text("shared", "left body"));
        await right.appendMessage(text("shared", "right body"));

        expect((await left.getMessage("shared"))?.parts[0].text).toBe(
          "left body"
        );
        expect((await right.getMessage("shared"))?.parts[0].text).toBe(
          "right body"
        );
        await right.updateMessage(text("shared", "right rewritten"));
        expect((await left.getMessage("shared"))?.parts[0].text).toBe(
          "left body"
        );

        await left.deleteMessages(["shared"]);
        expect(await right.getMessage("shared")).not.toBeNull();
      });
    });
  });

  describe("no-op writes", () => {
    it("dispatches no change event when an update changes nothing", async () => {
      const stub = env.SessionHarnessObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: SessionHarnessObject) => {
        const session = instance.sessions.session();
        await session.appendMessage(text("noop", "same body"));

        const events: SessionChangeEvent[] = [];
        instance.sessions.subscribe((event) => {
          events.push(event);
        });
        // The stored form is byte-identical, so nothing is written and the
        // host cache is never invalidated. `storage-ops-bench` pins the
        // billed cost of this path at zero rows.
        const result = await session.updateMessage(text("noop", "same body"));
        expect(result?.parts[0].text).toBe("same body");
        expect(events).toEqual([]);
      });
    });
  });
});
