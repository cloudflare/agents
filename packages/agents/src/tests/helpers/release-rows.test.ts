import { describe, expect, it } from "vitest";
import {
  EXTRA_ENDED_STREAM_ID,
  blocksNotBesideTheirStream,
  releaseRowsNotKept,
  withSessionsExtras
} from "./release-rows";
import type { ReleaseDump } from "./release-storage";

const dump = (tables: ReleaseDump["tables"]): ReleaseDump => ({
  build: "rel",
  master: [],
  tables,
  kv: {},
  alarm: null,
  rowsAreComplete: true
});

const message = (id: string, seq: number, content = `{"id":"${id}"}`) => ({
  session_id: "",
  id,
  seq,
  parent_id: null,
  type: "message",
  role: "user",
  content,
  content_chunks: 0,
  token_estimate: 1,
  created_at: seq,
  content_hash: null
});

describe("releaseRowsNotKept", () => {
  const released = dump({
    cf_agents_session_messages: { rows: [message("a", 1), message("b", 2)] },
    cf_agents_streams: {
      rows: [{ stream_id: "s1", state: "streaming", chunk_count: 0 }]
    }
  });

  it("is empty when every release row is held with its values, extra columns and rows aside", () => {
    expect(
      releaseRowsNotKept(released, {
        cf_agents_session_messages: [
          { ...message("a", 1), added_by_this_version: 1 },
          message("b", 2),
          message("c", 3)
        ],
        cf_agents_streams: [
          { stream_id: "s1", state: "streaming", chunk_count: 0 }
        ]
      })
    ).toEqual([]);
  });

  it("names a row that is gone", () => {
    expect(
      releaseRowsNotKept(released, {
        cf_agents_session_messages: [message("a", 1)],
        cf_agents_streams: [
          { stream_id: "s1", state: "streaming", chunk_count: 0 }
        ]
      })
    ).toEqual(["cf_agents_session_messages /b: gone"]);
  });

  it("finds a stream row in an instance of its table, and names one held twice", () => {
    const row = { stream_id: "s1", state: "streaming", chunk_count: 0 };
    const messages = [message("a", 1), message("b", 2)];
    expect(
      releaseRowsNotKept(released, {
        cf_agents_session_messages: messages,
        cf_agents_streams__c_think_2dharness: [row]
      })
    ).toEqual([]);
    expect(
      releaseRowsNotKept(released, {
        cf_agents_session_messages: messages,
        cf_agents_streams: [row],
        cf_agents_streams__c_think_2dharness: [row]
      })
    ).toEqual(["cf_agents_streams s1: held 2 times"]);
  });

  it("counts a row held only in a table the class does not read as gone", () => {
    const row = { stream_id: "s1", state: "streaming", chunk_count: 0 };
    const rows = {
      cf_agents_session_messages: [message("a", 1), message("b", 2)],
      cf_agents_streams__c_other: [row]
    };
    expect(releaseRowsNotKept(released, rows)).toEqual([]);
    expect(
      releaseRowsNotKept(
        released,
        rows,
        [],
        (table) =>
          !table.includes("__") || table.endsWith("__c_think_2dharness")
      )
    ).toEqual(["cf_agents_streams s1: gone"]);
  });

  it("names a copy left in a table the class does not read as a second copy", () => {
    const row = { stream_id: "s1", state: "streaming", chunk_count: 0 };
    expect(
      releaseRowsNotKept(
        released,
        {
          cf_agents_session_messages: [message("a", 1), message("b", 2)],
          cf_agents_streams: [row],
          cf_agents_streams__c_think_2dharness: [row]
        },
        [],
        (table) =>
          table.endsWith("__c_think_2dharness") || !table.includes("stream")
      )
    ).toEqual(["cf_agents_streams s1: held 2 times"]);
  });

  it("names a changed release column, unless the caller excepts it", () => {
    const rows = {
      cf_agents_session_messages: [
        message("a", 1, '{"id":"a","changed":true}'),
        message("b", 2)
      ],
      cf_agents_streams: [
        { stream_id: "s1", state: "completed", chunk_count: 0 }
      ]
    };
    expect(releaseRowsNotKept(released, rows)).toEqual([
      'cf_agents_session_messages /a: content was "{\\"id\\":\\"a\\"}", is "{\\"id\\":\\"a\\",\\"changed\\":true}"',
      'cf_agents_streams s1: state was "streaming", is "completed"'
    ]);
    expect(
      releaseRowsNotKept(released, rows, ["cf_agents_streams.state"])
    ).toEqual([
      'cf_agents_session_messages /a: content was "{\\"id\\":\\"a\\"}", is "{\\"id\\":\\"a\\",\\"changed\\":true}"'
    ]);
  });

  it("excepts a Streams column only for a stream the release left streaming", () => {
    const withEnded = dump({
      cf_agents_streams: {
        rows: [
          { stream_id: "open", state: "streaming", metadata: "{}" },
          { stream_id: "ended", state: "completed", metadata: "{}" }
        ]
      },
      cf_agents_stream_blocks: {
        rows: [
          { stream_id: "open", block: 0, updated_at: 1 },
          { stream_id: "ended", block: 0, updated_at: 1 }
        ]
      }
    });
    const rows = {
      cf_agents_streams: [
        { stream_id: "open", state: "completed", metadata: '{"o":1}' },
        { stream_id: "ended", state: "aborted", metadata: '{"o":1}' }
      ],
      cf_agents_stream_blocks: [
        { stream_id: "open", block: 0, updated_at: 2 },
        { stream_id: "ended", block: 0, updated_at: 2 }
      ]
    };
    expect(
      releaseRowsNotKept(withEnded, rows, [
        "cf_agents_streams.state",
        "cf_agents_streams.metadata",
        "cf_agents_stream_blocks.updated_at"
      ])
    ).toEqual([
      'cf_agents_streams ended: state was "completed", is "aborted"',
      'cf_agents_streams ended: metadata was "{}", is "{\\"o\\":1}"',
      "cf_agents_stream_blocks ended/0: updated_at was 1, is 2"
    ]);
  });
});

describe("withSessionsExtras", () => {
  it("adds a compaction over the first exchange and stores the third message in chunks that join to its content", () => {
    const whole = '{"id":"c","text":"0123456789abcdefghij"}';
    const {
      dump: extended,
      compacted,
      chunked
    } = withSessionsExtras(
      dump({
        cf_agents_session_messages: {
          rows: [
            message("a", 1),
            message("b", 2),
            message("c", 3, whole),
            message("d", 4)
          ]
        }
      })
    );
    expect(compacted).toEqual(["a", "b"]);
    expect(chunked).toEqual({ id: "c", content: whole });
    const stored = (
      extended.tables.cf_agents_session_messages.rows as Array<{
        id: string;
        content: string;
        content_chunks: number;
      }>
    ).find((row) => row.id === "c");
    const chunks = extended.tables.cf_agents_session_message_chunks
      .rows as Array<{ idx: number; content: string }>;
    expect(stored?.content_chunks).toBe(2);
    expect(
      (stored?.content ?? "") + chunks.map((chunk) => chunk.content).join("")
    ).toBe(whole);
    expect(extended.tables.cf_agents_session_compactions.rows).toMatchObject([
      { from_message_id: "a", to_message_id: "b", seq: 1 }
    ]);
    // No stream in the dump: none is added.
    expect(extended.tables.cf_agents_streams).toBeUndefined();
  });

  it("adds a stream that had ended, with its block, before the one still streaming", () => {
    const { dump: extended } = withSessionsExtras(
      dump({
        cf_agents_session_messages: {
          rows: [
            message("a", 1),
            message("b", 2),
            message("c", 3),
            message("d", 4)
          ]
        },
        cf_agents_streams: {
          rows: [
            {
              stream_id: "open",
              state: "streaming",
              metadata: "{}",
              created_at: 100_000
            }
          ]
        },
        cf_agents_stream_blocks: { rows: [{ stream_id: "open", block: 0 }] }
      })
    );
    expect(extended.tables.cf_agents_streams.rows).toMatchObject([
      {
        stream_id: EXTRA_ENDED_STREAM_ID,
        state: "completed",
        closed_at: 41_000
      },
      { stream_id: "open", state: "streaming" }
    ]);
    expect(extended.tables.cf_agents_stream_blocks.rows).toMatchObject([
      { stream_id: EXTRA_ENDED_STREAM_ID, block: 0, seq_from: 0, seq_to: 2 },
      { stream_id: "open", block: 0 }
    ]);
  });
});

describe("blocksNotBesideTheirStream", () => {
  const block = { stream_id: "s1", block: 0 };
  it("is empty when each block's stream is in the same instance's table", () => {
    expect(
      blocksNotBesideTheirStream({
        cf_agents_streams: [{ stream_id: "s0" }],
        cf_agents_stream_blocks: [{ stream_id: "s0", block: 0 }],
        cf_agents_streams__c_think_2dharness: [{ stream_id: "s1" }],
        cf_agents_stream_blocks__c_think_2dharness: [block]
      })
    ).toEqual([]);
  });

  it("names a block left in the default table after its stream moved", () => {
    expect(
      blocksNotBesideTheirStream({
        cf_agents_stream_blocks: [block],
        cf_agents_streams__c_think_2dharness: [{ stream_id: "s1" }]
      })
    ).toEqual([
      "cf_agents_stream_blocks s1/0: its stream is not in cf_agents_streams"
    ]);
  });
});
