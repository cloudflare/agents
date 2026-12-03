import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import released from "../../../agents/src/tests/helpers/release-dumps/chat.json";
import type { ChatRecoveryTestAgent } from "./worker";

/**
 * What the upgrade makes of each row ai-chat 0.12 left in its own tables
 * (unit M7 of the migration): the agent-tool runs and milestones of an
 * agent that ran as an agent tool, the request context, and the recovery
 * progress row. Every test writes the release's tables from its own DDL (a
 * dump the release wrote) with a row in each state it could leave, starts
 * this version over them, and reads what this version holds.
 *
 * - Each row is here once, with what the row said.
 * - A second start changes nothing.
 * - An object the release never ran on has none of it.
 *
 * These hold before M7 too: they are what M7 must keep. The tests named
 * "(M7)" fail until the migration drops the tables and what remembered a
 * carry beside them.
 */

const namespace =
  env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>;

const stubOf = (name: string) => namespace.get(namespace.idFromName(name));

const CONTEXT = "cf_ai_chat_request_context";
const PROGRESS = "cf_agents_chat_progress";
const RUNS = "cf_ai_chat_agent_tool_runs";
const MILESTONES = "cf_ai_chat_agent_tool_milestones";
const TABLES = [PROGRESS, MILESTONES, RUNS, CONTEXT];
/** What tells this version the release ran here. */
const RELEASE_KEY = "cf_agents:schema_version";
/** The mark that the request context rows were carried, kept beside them. */
const CONTEXT_CARRIED_KEY = "cf_ai_chat:request_context_carried";
/** The definition an AIChatAgent's turns run under. */
const TURN = "__cf_ai_chat_turn";

type Row = Record<string, string | number | null>;
type Run = { runId: string; status: string; [field: string]: unknown };

const T = 1_796_263_000_000;

/** A run row with every column of the release's table: NULL unless given. */
const runRow = (given: Row): Row => ({
  ...(Object.fromEntries(
    (released.tables[RUNS].cols as Array<{ name: string }>).map((column) => [
      column.name,
      null
    ])
  ) as Row),
  ...given
});

/** One row per settled state the release could leave. */
const settledRunRows: Row[] = [
  runRow({
    run_id: "done",
    request_id: "req-done",
    status: "completed",
    input_json: JSON.stringify({ q: 1 }),
    output_json: JSON.stringify("the answer"),
    summary: "s",
    started_at: T,
    completed_at: T + 5,
    progress_json: JSON.stringify({ fraction: 0.5, message: "half" }),
    last_signal_at: T + 3,
    event_delivery: "terminal"
  }),
  runRow({
    // Completed with nothing to show.
    run_id: "done-bare",
    request_id: "req-done-bare",
    status: "completed",
    started_at: T + 1,
    completed_at: T + 6
  }),
  runRow({
    run_id: "failed",
    request_id: "req-failed",
    status: "error",
    error_message: "boom",
    started_at: T + 2,
    completed_at: T + 7
  }),
  runRow({
    run_id: "failed-bare",
    request_id: "req-failed-bare",
    status: "error",
    started_at: T + 3,
    completed_at: T + 8
  }),
  runRow({
    run_id: "stopped",
    request_id: "req-stopped",
    status: "aborted",
    error_message: "stopped by the user",
    started_at: T + 4,
    completed_at: T + 9
  }),
  runRow({
    run_id: "stopped-bare",
    request_id: "req-stopped-bare",
    status: "aborted",
    started_at: T + 5,
    completed_at: T + 10
  })
];

const milestoneRows: Row[] = [
  {
    run_id: "done",
    sequence: 1,
    name: "found",
    data_json: JSON.stringify({ n: 1 }),
    at: T + 2
  },
  { run_id: "done", sequence: 2, name: "checked", data_json: null, at: T + 4 }
];

const settled = (
  id: string,
  status: string,
  at: [number, number],
  rest: Record<string, unknown>,
  agentTool: Record<string, unknown> = {}
): Run => ({
  runId: `agent-tool:${id}`,
  definition: TURN,
  status,
  attempt: 1,
  metadata: { agentTool: { runId: id, startMessageId: null, ...agentTool } },
  ...rest,
  createdAt: at[0],
  settledAt: at[1]
});

/** The run each of those rows is, field for field. */
const settledRuns: Run[] = [
  settled(
    "done",
    "completed",
    [T, T + 5],
    { result: { requestId: "agent-tool:done", status: "completed" } },
    {
      terminalOnly: true,
      // Its last progress, at the time of its last signal.
      progress: { fraction: 0.5, message: "half", at: T + 3 },
      "milestone:1": { name: "found", sequence: 1, at: T + 2, data: { n: 1 } },
      "milestone:2": { name: "checked", sequence: 2, at: T + 4 },
      result: { output: "the answer", summary: "s" }
    }
  ),
  settled(
    "done-bare",
    "completed",
    [T + 1, T + 6],
    { result: { requestId: "agent-tool:done-bare", status: "completed" } },
    { result: {} }
  ),
  settled("failed", "error", [T + 2, T + 7], {
    error: { name: "Error", message: "boom" }
  }),
  settled("failed-bare", "error", [T + 3, T + 8], {
    error: { name: "Error", message: "Agent tool run failed" }
  }),
  settled("stopped", "aborted", [T + 4, T + 9], {
    reason: "stopped by the user"
  }),
  settled("stopped-bare", "aborted", [T + 5, T + 10], {})
];

const clientTools = [
  { name: "t", description: "d", parameters: { type: "object" } }
];
const contextRows: Row[] = [
  { key: "lastClientTools", value: JSON.stringify(clientTools) },
  { key: "lastBody", value: JSON.stringify({ a: 1 }) }
];

/** The progress row the release wrote. */
const progressRow = released.tables[PROGRESS].rows[0] as Row;

type Seeded = {
  runs?: Row[];
  milestones?: Row[];
  context?: Row[];
  progress?: Row[];
};

/** The release's four tables, from its own DDL, with these rows. */
async function seed(
  name: string,
  rows: Seeded,
  options: { releaseRanHere: boolean } = { releaseRanHere: true }
): Promise<void> {
  await runInDurableObject(stubOf(name), async (_instance, state) => {
    const { sql, kv } = state.storage;
    const ofTables = released.master.filter(
      (entry) => TABLES.includes(entry.tbl) && entry.sql !== null
    );
    // The release made every one of them at each start, rows or not.
    for (const entry of ofTables) {
      if (entry.type === "table") sql.exec(entry.sql as string);
    }
    for (const entry of ofTables) {
      if (entry.type === "index") sql.exec(entry.sql as string);
    }
    const insert = (table: string, list: Row[] = []) => {
      for (const row of list) {
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO ${table} (${columns.join(", ")})
           VALUES (${columns.map(() => "?").join(", ")})`,
          ...columns.map((column) => row[column])
        );
      }
    };
    insert(RUNS, rows.runs);
    insert(MILESTONES, rows.milestones);
    insert(CONTEXT, rows.context);
    insert(PROGRESS, rows.progress);
    if (options.releaseRanHere) {
      kv.put(RELEASE_KEY, released.kv[RELEASE_KEY]);
    }
    await state.storage.sync();
  });
}

/** End the isolate as a deploy does, then start this version. */
async function restart(name: string): Promise<void> {
  await runInDurableObject(stubOf(name), (_instance, state) => {
    try {
      state.abort("the upgrade");
    } catch {
      // The abort ends this isolate; the next call starts a new one.
    }
  }).catch(() => undefined);
  await getAgentByName(namespace, name);
}

type Held = {
  /** Every agent-tool run the object holds, by id. */
  runs: Run[];
  /** The request context this version stored, as stored. */
  context: unknown;
  /** The recovery progress counters. */
  progress: Record<string, number>;
  /** The release's tables still there, with their row counts. */
  releasedTables: Record<string, number>;
  /** What remembered a carry, beside the release's rows. */
  carryMarks: string[];
};

async function held(name: string): Promise<Held> {
  const agent = await getAgentByName(namespace, name);
  // Waits for the carry of the request context, then reads it.
  const { stored } = await agent.requestContextStateForTest();
  return runInDurableObject(stubOf(name), (instance, state) => {
    const { sql, kv } = state.storage;
    const tables = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
      )
      .toArray()
      .map((row) => row.name);
    const counters: Record<string, number> = tables.includes(
      "cf_agents_stream_counters"
    )
      ? Object.fromEntries(
          sql
            .exec<{ key: string; value: number }>(
              "SELECT key, value FROM cf_agents_stream_counters"
            )
            .toArray()
            .map((row) => [row.key, row.value])
        )
      : {};
    const { chat_retired_carried: carried, ...progress } = counters;
    return {
      runs: instance.tasks
        .peekList({ definition: TURN, order: "oldest", limit: 1000 })
        .filter((record) => record.runId.startsWith("agent-tool:"))
        .map((record) => ({
          ...record,
          input: instance.tasks.inputOf(record.runId)
        }))
        .sort((a, b) => a.runId.localeCompare(b.runId)) as unknown as Run[],
      context: stored === null ? null : JSON.parse(stored),
      progress,
      releasedTables: Object.fromEntries(
        TABLES.filter((table) => tables.includes(table)).map((table) => [
          table,
          Number(sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n)
        ])
      ),
      carryMarks: [
        ...(kv.get(CONTEXT_CARRIED_KEY) !== undefined
          ? [CONTEXT_CARRIED_KEY]
          : []),
        ...(carried !== undefined ? ["counter chat_retired_carried"] : [])
      ]
    };
  });
}

const byId = (runs: Run[]) =>
  [...runs].sort((a, b) => a.runId.localeCompare(b.runId));

const everything: Seeded = {
  runs: settledRunRows,
  milestones: milestoneRows,
  context: contextRows,
  progress: [progressRow]
};

describe("the rows ai-chat 0.12 left in its own tables, after the upgrade", () => {
  it("has each settled agent-tool run as one run with its state, result, error, progress and milestones", async () => {
    const name = `m7-rows-runs-${crypto.randomUUID()}`;
    await seed(name, { runs: settledRunRows, milestones: milestoneRows });
    await restart(name);

    // One run a row, none besides, each field for field.
    expect((await held(name)).runs).toEqual(byId(settledRuns));
  });

  it("ends a run that was still running, with no turn left to carry, as interrupted by the upgrade", async () => {
    const name = `m7-rows-open-${crypto.randomUUID()}`;
    const before = Date.now();
    await seed(name, {
      runs: [runRow({ run_id: "open", status: "running", started_at: T })]
    });
    await restart(name);

    const { runs } = await held(name);
    expect(runs).toEqual([
      {
        ...settled("open", "error", [T, 0], {
          error: {
            name: "Error",
            message: "Agent tool run was interrupted by an upgrade."
          }
        }),
        // It ends now: the release left no end time.
        settledAt: expect.any(Number)
      }
    ]);
    expect(runs[0].settledAt as number).toBeGreaterThanOrEqual(before);
  });

  it("has the request context: the client tools and the body of the last request", async () => {
    const name = `m7-rows-context-${crypto.randomUUID()}`;
    await seed(name, { context: contextRows });
    await restart(name);

    expect((await held(name)).context).toEqual({
      clientTools,
      body: { a: 1 }
    });
    // And the agent answers the next turn with them.
    const agent = await getAgentByName(namespace, name);
    expect(await agent.requestContextStateForTest()).toMatchObject({
      clientTools: ["t"],
      body: JSON.stringify({ a: 1 })
    });
  });

  it("has the recovery progress the release had counted", async () => {
    const name = `m7-rows-progress-${crypto.randomUUID()}`;
    await seed(name, { progress: [progressRow] });
    await restart(name);

    expect((await held(name)).progress).toEqual({
      chat_retired: progressRow.retired
    });
  });

  it("has the progress an older stream had left, beside the release's own", async () => {
    const name = `m7-rows-progress-legacy-${crypto.randomUUID()}`;
    await seed(name, { progress: [{ key: "chat", retired: 7, legacy: 3 }] });
    await restart(name);

    expect((await held(name)).progress).toEqual({
      chat_retired: 7,
      chat_legacy: 3
    });
  });

  it("changes nothing at the second start", async () => {
    const name = `m7-rows-second-${crypto.randomUUID()}`;
    await seed(name, everything);
    await restart(name);
    const first = await held(name);

    await restart(name);
    // The same runs, context and counts: nothing is carried again (a
    // second count of the progress would double it).
    expect(await held(name)).toEqual(first);
    expect(first.runs).toEqual(byId(settledRuns));
    expect(first.progress).toEqual({ chat_retired: progressRow.retired });
  });

  it("keeps none of the release's tables, and nothing that remembered a carry (M7)", async () => {
    const name = `m7-rows-gone-${crypto.randomUUID()}`;
    await seed(name, everything);
    await restart(name);

    const { releasedTables, carryMarks } = await held(name);
    // The same storage as an object born on this version.
    expect({ releasedTables, carryMarks }).toEqual({
      releasedTables: {},
      carryMarks: []
    });
  });
});

describe("an object ai-chat 0.12 never ran on", () => {
  it("has no agent-tool run, request context, progress or released table", async () => {
    const name = `m7-rows-born-here-${crypto.randomUUID()}`;
    await getAgentByName(namespace, name);
    await restart(name);

    expect(await held(name)).toEqual({
      runs: [],
      context: null,
      progress: {},
      releasedTables: {},
      carryMarks: []
    });
  });

  it("is not migrated: only the release's key starts the migration (M7)", async () => {
    const name = `m7-rows-no-key-${crypto.randomUUID()}`;
    // The release's tables and rows without the key the release leaves:
    // not a state the release makes, so nothing reads them.
    await seed(name, everything, { releaseRanHere: false });
    await restart(name);

    expect(await held(name)).toEqual({
      runs: [],
      context: null,
      progress: {},
      releasedTables: {
        [PROGRESS]: 1,
        [MILESTONES]: milestoneRows.length,
        [RUNS]: settledRunRows.length,
        [CONTEXT]: contextRows.length
      },
      carryMarks: []
    });
  });
});
