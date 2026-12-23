import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "../index";
import type { TaskRecord } from "../tasks/types";
import releasedRows from "./helpers/release-dumps/action-and-agent-tool-rows.json";

/**
 * What the upgrade makes of each row the release left in
 * `cf_agent_tool_runs` (unit M3 of the migration). Every test writes the
 * release's table from its own DDL and rows (a dump the release wrote, plus
 * rows in each state the release could leave, with every column given),
 * starts this version over it, and reads the runs.
 *
 * - Each row is here as one run under its id, with what the row said.
 * - A second start changes nothing.
 * - An object the release never ran on has no such run and no such table.
 *
 * The first and the last hold before M3 too: they are what M3 must keep.
 * The tests named "(M3)" fail until the migration drops the table.
 */

type Stub = ReturnType<typeof env.TestAgentToolReplayAgent.get>;

const stubOf = (name: string): Stub =>
  env.TestAgentToolReplayAgent.get(
    env.TestAgentToolReplayAgent.idFromName(name)
  );

const TABLE = "cf_agent_tool_runs";
/** What tells this version the release ran here. */
const RELEASE_KEY = "cf_agents:schema_version";
const AWAITED = "__cf_agent_tool";
const DETACHED = "__cf_agent_tool_detached";

type Row = Record<string, string | number | null>;

/** The two rows the release wrote, as it wrote them. */
const dumped = releasedRows.tables[TABLE].rows as Row[];

/** A row with every column of the release's table: NULL unless given. */
const row = (given: Row): Row => ({
  ...(Object.fromEntries(
    Object.keys(dumped[0]).map((column) => [column, null])
  ) as Row),
  agent_type: "TestAgentToolStubChild",
  input_redacted: 1,
  display_order: 0,
  detached: 0,
  ...given
});

const T = 1_796_263_000_000;
const HOUR = 3_600_000;

/** One row per settled state the release could leave. */
const settledRows: Row[] = [
  ...dumped,
  row({
    run_id: "awaited-output",
    parent_tool_call_id: "call-awaited-output",
    input_preview: JSON.stringify({ prompt: "p" }),
    status: "completed",
    summary: "s",
    output_json: JSON.stringify({ answer: 42 }),
    display_metadata: JSON.stringify({ name: "n" }),
    display_order: 3,
    event_delivery: "terminal",
    started_at: T,
    completed_at: T + 5
  }),
  row({
    run_id: "awaited-error",
    parent_tool_call_id: "call-awaited-error",
    status: "error",
    error_message: "child failed",
    started_at: T + 1,
    completed_at: T + 6
  }),
  row({
    run_id: "awaited-interrupted",
    parent_tool_call_id: "call-awaited-interrupted",
    status: "interrupted",
    error_message: "gave up",
    interrupted_reason: "no-progress",
    child_still_running: 1,
    started_at: T + 2,
    completed_at: T + 7
  }),
  row({
    run_id: "detached-delivered",
    status: "completed",
    summary: "done",
    started_at: T + 3,
    completed_at: T + 8,
    detached: 1,
    detached_on_finish: "onDetachedDone",
    detached_notify_source: "src",
    detached_max_budget_at: T + HOUR,
    detached_no_progress_budget_ms: 1234,
    finish_claimed_at: T + 8,
    finish_delivered_at: T + 9,
    last_progress_at: T + 4,
    // The older form: a list of names.
    detached_on_milestones: JSON.stringify(["a", "b"])
  }),
  row({
    run_id: "detached-given-up",
    status: "interrupted",
    error_message: "gave up",
    interrupted_reason: "max-budget",
    child_still_running: 0,
    started_at: T + 4,
    completed_at: T + 9,
    detached: 1,
    detached_on_finish: "onDetachedDone",
    detached_max_budget_at: T + HOUR,
    give_up_claimed_at: T + 9,
    give_up_delivered_at: T + 10,
    detached_on_milestones: JSON.stringify({ names: ["m"], mode: "react" })
  })
];

/** The run each of those rows is, field for field. */
const settledRuns: TaskRecord[] = [
  ...dumped.map((released): TaskRecord => ({
    runId: released.run_id as string,
    definition: AWAITED,
    status: "completed",
    attempt: 0,
    metadata: {
      agentType: released.agent_type,
      parentToolCallId: released.parent_tool_call_id,
      // The release kept the preview as JSON text: this one is a string.
      inputPreview: JSON.parse(released.input_preview as string),
      displayOrder: released.display_order,
      startedAt: released.started_at
    },
    result: {
      runId: released.run_id,
      agentType: released.agent_type,
      status: "completed",
      summary: released.summary,
      // The release kept no output in the row: the child has it.
      outputOnChild: true
    },
    createdAt: released.started_at as number,
    settledAt: released.completed_at as number
  })),
  {
    runId: "awaited-output",
    definition: AWAITED,
    status: "completed",
    attempt: 0,
    metadata: {
      agentType: "TestAgentToolStubChild",
      parentToolCallId: "call-awaited-output",
      inputPreview: { prompt: "p" },
      display: { name: "n" },
      displayOrder: 3,
      eventDelivery: "terminal",
      startedAt: T
    },
    result: {
      runId: "awaited-output",
      agentType: "TestAgentToolStubChild",
      status: "completed",
      output: { answer: 42 },
      summary: "s"
    },
    createdAt: T,
    settledAt: T + 5
  },
  {
    runId: "awaited-error",
    definition: AWAITED,
    status: "completed",
    attempt: 0,
    metadata: {
      agentType: "TestAgentToolStubChild",
      parentToolCallId: "call-awaited-error",
      displayOrder: 0,
      startedAt: T + 1
    },
    result: {
      runId: "awaited-error",
      agentType: "TestAgentToolStubChild",
      status: "error",
      error: "child failed"
    },
    createdAt: T + 1,
    settledAt: T + 6
  },
  {
    runId: "awaited-interrupted",
    definition: AWAITED,
    status: "completed",
    attempt: 0,
    metadata: {
      agentType: "TestAgentToolStubChild",
      parentToolCallId: "call-awaited-interrupted",
      displayOrder: 0,
      startedAt: T + 2
    },
    result: {
      runId: "awaited-interrupted",
      agentType: "TestAgentToolStubChild",
      status: "interrupted",
      error: "gave up",
      reason: "no-progress",
      childStillRunning: true
    },
    createdAt: T + 2,
    settledAt: T + 7
  },
  {
    runId: "detached-delivered",
    definition: DETACHED,
    status: "completed",
    attempt: 0,
    metadata: {
      agentType: "TestAgentToolStubChild",
      displayOrder: 0,
      startedAt: T + 3,
      detached: {
        onFinish: "onDetachedDone",
        notifySource: "src",
        maxBudgetAt: T + HOUR,
        noProgressBudgetMs: 1234,
        onMilestones: { names: ["a", "b"], mode: "narrate" }
      }
    },
    result: {
      runId: "detached-delivered",
      agentType: "TestAgentToolStubChild",
      status: "completed",
      summary: "done",
      // Its finish went out on the release: it is not sent again.
      delivered: true
    },
    createdAt: T + 3,
    settledAt: T + 8
  },
  {
    runId: "detached-given-up",
    definition: DETACHED,
    status: "completed",
    attempt: 0,
    metadata: {
      agentType: "TestAgentToolStubChild",
      displayOrder: 0,
      startedAt: T + 4,
      detached: {
        onFinish: "onDetachedDone",
        maxBudgetAt: T + HOUR,
        onMilestones: { names: ["m"], mode: "react" }
      }
    },
    result: {
      runId: "detached-given-up",
      agentType: "TestAgentToolStubChild",
      status: "interrupted",
      error: "gave up",
      reason: "max-budget",
      childStillRunning: false,
      // Its give-up went out and the child was torn down.
      delivered: true
    },
    createdAt: T + 4,
    settledAt: T + 9
  }
];

/** Rows the release left with work still owed. */
const openRows: Row[] = [
  row({
    run_id: "awaited-running",
    parent_tool_call_id: "call-awaited-running",
    status: "running",
    started_at: T + 20
  }),
  row({
    run_id: "detached-running",
    status: "running",
    started_at: T + 21,
    detached: 1,
    detached_on_finish: "onDetachedDone",
    detached_max_budget_at: T + HOUR
  }),
  row({
    // Finished on the release, its finish not delivered yet.
    run_id: "detached-owed",
    status: "completed",
    summary: "done",
    started_at: T + 22,
    completed_at: T + 23,
    detached: 1,
    detached_on_finish: "onDetachedDone",
    detached_max_budget_at: T + HOUR
  })
];

/** The release's table, from its own DDL, with `rows`. */
async function seed(
  name: string,
  rows: Row[],
  options: { releaseRanHere: boolean } = { releaseRanHere: true }
): Promise<void> {
  await runInDurableObject(stubOf(name), async (_instance, state) => {
    const { sql, kv } = state.storage;
    const ofTable = releasedRows.master.filter((entry) => entry.tbl === TABLE);
    for (const entry of ofTable) {
      if (entry.type === "table") sql.exec(entry.sql);
    }
    for (const entry of ofTable) {
      if (entry.type === "index") sql.exec(entry.sql);
    }
    for (const released of rows) {
      const columns = Object.keys(released);
      sql.exec(
        `INSERT INTO ${TABLE} (${columns.join(", ")})
         VALUES (${columns.map(() => "?").join(", ")})`,
        ...columns.map((column) => released[column])
      );
    }
    if (options.releaseRanHere) {
      kv.put(RELEASE_KEY, releasedRows.kv[RELEASE_KEY]);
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
  await getAgentByName(env.TestAgentToolReplayAgent, name);
}

type Held = {
  /** Every agent-tool run the object holds, oldest first. */
  runs: TaskRecord[];
  /** Whether the release's table is there, and how many rows it has. */
  releasedRows: number | null;
};

async function held(name: string): Promise<Held> {
  return runInDurableObject(stubOf(name), (instance, state) => {
    const { sql } = state.storage;
    const tableLeft =
      sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          TABLE
        )
        .toArray().length > 0;
    return {
      runs: instance.tasks.peekList({
        definition: [AWAITED, DETACHED],
        order: "oldest",
        limit: 1000
      }),
      releasedRows: tableLeft
        ? Number(sql.exec(`SELECT count(*) AS n FROM ${TABLE}`).one().n)
        : null
    };
  });
}

const byId = (runs: TaskRecord[]) =>
  [...runs].sort((a, b) => a.runId.localeCompare(b.runId));

describe("the rows the release left in cf_agent_tool_runs, after the upgrade", () => {
  it("has each settled row as one settled run with what the row said", async () => {
    const name = `m3-rows-settled-${crypto.randomUUID()}`;
    await seed(name, settledRows);
    await restart(name);

    const { runs } = await held(name);
    // One run a row, none besides, each field for field.
    expect(byId(runs)).toEqual(byId(settledRuns));
  });

  it("has each open row as one run under its id, of its kind, for its child", async () => {
    const name = `m3-rows-open-${crypto.randomUUID()}`;
    await seed(name, openRows);
    await restart(name);

    const { runs } = await held(name);
    // How each goes on is the carry's own tests'; here: none is lost, none
    // is made twice, and each knows what its row knew.
    expect(
      byId(runs).map((run) => ({
        runId: run.runId,
        definition: run.definition,
        metadata: run.metadata,
        createdAt: run.createdAt
      }))
    ).toEqual([
      {
        runId: "awaited-running",
        definition: AWAITED,
        metadata: {
          agentType: "TestAgentToolStubChild",
          parentToolCallId: "call-awaited-running",
          displayOrder: 0,
          startedAt: T + 20
        },
        createdAt: T + 20
      },
      {
        runId: "detached-owed",
        definition: DETACHED,
        metadata: {
          agentType: "TestAgentToolStubChild",
          displayOrder: 0,
          startedAt: T + 22,
          detached: { onFinish: "onDetachedDone", maxBudgetAt: T + HOUR }
        },
        createdAt: T + 22
      },
      {
        runId: "detached-running",
        definition: DETACHED,
        metadata: {
          agentType: "TestAgentToolStubChild",
          displayOrder: 0,
          startedAt: T + 21,
          detached: { onFinish: "onDetachedDone", maxBudgetAt: T + HOUR }
        },
        createdAt: T + 21
      }
    ]);
  });

  it("keeps none of the release's table (M3)", async () => {
    const name = `m3-rows-table-${crypto.randomUUID()}`;
    await seed(name, [...settledRows, ...openRows]);
    await restart(name);

    const { runs, releasedRows: left } = await held(name);
    expect(runs.map((run) => run.runId).sort()).toEqual(
      [...settledRows, ...openRows].map((released) => released.run_id).sort()
    );
    // The same storage as an object born on this version.
    expect(left).toBeNull();
  });

  it("changes nothing at the second start", async () => {
    const name = `m3-rows-second-${crypto.randomUUID()}`;
    await seed(name, settledRows);
    await restart(name);
    const first = await held(name);

    await restart(name);
    // The same runs, each as the first start left it: none imported again
    // (a second import would give it a new record), none added.
    expect(await held(name)).toEqual(first);
    expect(byId(first.runs)).toEqual(byId(settledRuns));
  });
});

describe("an object the release never ran on", () => {
  it("has no agent-tool run and no released table", async () => {
    const name = `m3-rows-born-here-${crypto.randomUUID()}`;
    await getAgentByName(env.TestAgentToolReplayAgent, name);
    await restart(name);

    expect(await held(name)).toEqual({ runs: [], releasedRows: null });
  });

  it("is not migrated: only the release's key starts the migration", async () => {
    const name = `m3-rows-no-key-${crypto.randomUUID()}`;
    // The release's table and rows without the key the release leaves:
    // not a state the release makes, so nothing reads the table.
    await seed(name, settledRows, { releaseRanHere: false });
    await restart(name);

    expect(await held(name)).toEqual({
      runs: [],
      releasedRows: settledRows.length
    });
  });
});
