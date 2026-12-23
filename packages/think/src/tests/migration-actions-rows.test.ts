import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import {
  DECISION_TASK,
  EFFECT_TASK,
  decisionRunId,
  effectRunId,
  releasedStableHash
} from "../action-ledger";
import releasedRows from "../../../agents/src/tests/helpers/release-dumps/action-and-agent-tool-rows.json";

/**
 * What the upgrade makes of each row think@0.24.0 left for actions (unit
 * M5 of the migration): `cf_think_action_ledger` and
 * `cf_think_action_pending_approvals`, with the keys beside them. Every test writes 0.24.0's tables from its own DDL and rows (a
 * dump the release wrote, plus rows in each state it could leave), starts
 * this version over them, and reads the runs.
 *
 * - Each row is here as one run under its id, with what the row said.
 * - A second start changes nothing.
 * - An object the release never ran on has no such run, table or key.
 */

type Stub = ReturnType<typeof env.ThinkToolsTestAgent.get>;

const stubOf = (name: string): Stub =>
  env.ThinkToolsTestAgent.get(env.ThinkToolsTestAgent.idFromName(name));

const LEDGER = "cf_think_action_ledger";
const APPROVALS = "cf_think_action_pending_approvals";
const RESOLVED_PAUSES = "cf_think_deferred_resolved_pauses";
/** What tells this version the release ran here. */
const RELEASE_KEY = "cf_agents:schema_version";
const RELEASED_KEYS = [
  `${LEDGER}:last_swept_at`,
  `${APPROVALS}:last_swept_at`,
  RESOLVED_PAUSES
];

type Row = Record<string, string | number | null>;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Run = {
  runId: string;
  definition: string;
  status: string;
  [field: string]: unknown;
};

/** The ledger row and the parked approval the release wrote. */
const dumpedLedger = releasedRows.tables[LEDGER].rows[0] as Row;
const dumpedApproval = releasedRows.tables[APPROVALS].rows[0] as Row;

const T = 1_796_263_000_000;

const ledgerRow = (given: Row): Row => ({
  ...dumpedLedger,
  action_name: "keyed",
  request_id: null,
  tool_call_id: null,
  input_hash: releasedStableHash({ n: 1 }),
  status: "settled",
  result_json: null,
  ...given
});

/** One row per state 0.24.0's ledger could hold. */
const ledgerRows: Row[] = [
  dumpedLedger,
  ledgerRow({
    key: "settled-object",
    result_json: JSON.stringify({ valuePresent: true, value: { a: [1, "b"] } }),
    created_at: T,
    updated_at: T + 1
  }),
  ledgerRow({
    // An action that returned null.
    key: "settled-null",
    result_json: JSON.stringify({ valuePresent: true, value: null }),
    created_at: T + 2,
    updated_at: T + 3
  }),
  ledgerRow({
    // An action that returned nothing.
    key: "settled-void",
    result_json: JSON.stringify({ valuePresent: false }),
    created_at: T + 4,
    updated_at: T + 5
  }),
  ledgerRow({
    // Claimed, its action still running when 0.24.0 stopped.
    key: "claimed",
    status: "pending",
    created_at: T + 6,
    updated_at: T + 7
  })
];

const effect = (
  released: Row,
  result: Json | undefined,
  status = "completed"
): Run => ({
  runId: effectRunId(released.key as string),
  definition: EFFECT_TASK,
  status,
  attempt: 1,
  input: {
    name: released.action_name,
    inputHash: released.input_hash,
    // The hash is in 0.24.0's form.
    released: true
  },
  ...(result !== undefined && { result }),
  // The claim's age: what a reclaim measures.
  createdAt: released.updated_at,
  settledAt: released.updated_at
});

/** The run each settled ledger row is, field for field. */
const settledEffects: Run[] = [
  effect(dumpedLedger, {
    value: (JSON.parse(dumpedLedger.result_json as string) as { value: Json })
      .value
  }),
  effect(ledgerRows[1], { value: { a: [1, "b"] } }),
  effect(ledgerRows[2], { value: null }),
  effect(ledgerRows[3], {})
];

const descriptorOf = (requestId: string | null, input: Json) => ({
  ...(requestId !== null && { requestId }),
  toolCallId: "tc",
  action: "pauseAction",
  summary: "Approve pause action",
  input,
  permissions: [],
  kind: "durable-pause"
});

const approvalRow = (given: Row): Row => ({
  ...dumpedApproval,
  action_name: "pauseAction",
  tool_call_id: "tc",
  request_id: null,
  ...given
});

/** One row per shape a parked approval of 0.24.0 could have. */
const approvalRows: Row[] = [
  dumpedApproval,
  approvalRow({
    // Parked outside a request.
    execution_id: "actpause_no_request",
    input_json: JSON.stringify({ message: "m" }),
    descriptor_json: JSON.stringify(descriptorOf(null, { message: "m" })),
    created_at: T + 10
  }),
  approvalRow({
    // Parked by a version before 0.24.0 kept the descriptor.
    execution_id: "actpause_no_descriptor",
    request_id: "req-old",
    input_json: JSON.stringify({ message: "old" }),
    descriptor_json: null,
    created_at: T + 11
  }),
  approvalRow({
    // An action whose input is JSON null.
    execution_id: "actpause_null_input",
    input_json: "null",
    descriptor_json: JSON.stringify(descriptorOf(null, null)),
    created_at: T + 12
  })
];

const decision = (released: Row): Run => ({
  runId: decisionRunId(released.execution_id as string),
  definition: DECISION_TASK,
  // Waiting for its verdict.
  status: "pending",
  waitReason: "park",
  input: {
    kind: "action",
    action: released.action_name,
    toolCallId: released.tool_call_id,
    requestId: released.request_id,
    input: JSON.parse(released.input_json as string)
  },
  ...(released.descriptor_json !== null && {
    metadata: { descriptor: JSON.parse(released.descriptor_json as string) }
  })
});

/** 0.24.0's outcomes of decided pauses, kept for the next inference. */
const resolvedPauses: Array<[string, { executionId: string; output: Json }]> = [
  ["tc-resolved", { executionId: "actpause_resolved", output: { ok: true } }]
];

/** 0.24.0's action storage, from its own DDL, with these rows and keys. */
async function seed(
  name: string,
  rows: { ledger?: Row[]; approvals?: Row[]; resolved?: boolean },
  options: { releaseRanHere: boolean } = { releaseRanHere: true }
): Promise<void> {
  await runInDurableObject(stubOf(name), async (_instance, state) => {
    const { sql, kv } = state.storage;
    const ofTables = releasedRows.master.filter(
      (entry) => entry.tbl === LEDGER || entry.tbl === APPROVALS
    );
    for (const entry of ofTables) {
      if (entry.type === "table") sql.exec(entry.sql);
    }
    for (const entry of ofTables) {
      if (entry.type === "index") sql.exec(entry.sql);
    }
    const insert = (table: string, released: Row) => {
      const columns = Object.keys(released);
      sql.exec(
        `INSERT INTO ${table} (${columns.join(", ")})
         VALUES (${columns.map(() => "?").join(", ")})`,
        ...columns.map((column) => released[column])
      );
    };
    for (const released of rows.ledger ?? []) insert(LEDGER, released);
    for (const released of rows.approvals ?? []) insert(APPROVALS, released);
    for (const key of RELEASED_KEYS.slice(0, 2)) {
      kv.put(key, releasedRows.kv[key as keyof typeof releasedRows.kv]);
    }
    if (rows.resolved) kv.put(RESOLVED_PAUSES, resolvedPauses);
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
  await getAgentByName(env.ThinkToolsTestAgent, name);
}

type Held = {
  /** Every action run the object holds. */
  runs: Run[];
  /** 0.24.0's tables still there, with their row counts. */
  releasedTables: Record<string, number>;
  /** 0.24.0's keys still there. */
  releasedKeys: string[];
};

async function held(name: string): Promise<Held> {
  return runInDurableObject(stubOf(name), (instance, state) => {
    const { sql, kv } = state.storage;
    const releasedTables: Record<string, number> = {};
    for (const table of [LEDGER, APPROVALS]) {
      const there =
        sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            table
          )
          .toArray().length > 0;
      if (there) {
        releasedTables[table] = Number(
          sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n
        );
      }
    }
    return {
      // Each run's record, with the input it was accepted with.
      runs: instance.tasks
        .peekList({
          definition: [EFFECT_TASK, DECISION_TASK],
          order: "oldest",
          limit: 1000
        })
        .map((record) => ({
          ...record,
          input: instance.tasks.inputOf(record.runId)
        }))
        .sort((a, b) => a.runId.localeCompare(b.runId)) as unknown as Run[],
      releasedTables,
      releasedKeys: RELEASED_KEYS.filter((key) => kv.get(key) !== undefined)
    };
  });
}

const byId = (runs: Run[]) =>
  [...runs].sort((a, b) => a.runId.localeCompare(b.runId));

describe("the rows think@0.24.0 left for actions, after the upgrade", () => {
  it("has each settled ledger row as one recorded effect with its key, action, input hash, value and age", async () => {
    const name = `m5-rows-ledger-${crypto.randomUUID()}`;
    await seed(name, { ledger: ledgerRows.slice(0, 4) });
    await restart(name);

    const { runs } = await held(name);
    // One run a row, none besides, each field for field.
    expect(runs).toEqual(byId(settledEffects));
  });

  it("replays a recorded action, and does not run a claimed one again", async () => {
    const name = `m5-rows-replay-${crypto.randomUUID()}`;
    await seed(name, { ledger: ledgerRows });
    await restart(name);

    const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
    // The same key and input as on 0.24.0: recorded, so not run.
    expect(await agent.runKeyedEffectForTest("settled-object", { n: 1 })).toBe(
      "replayed"
    );
    // Claimed on 0.24.0 and never settled: in doubt, so not run either.
    expect(await agent.runKeyedEffectForTest("claimed", { n: 1 })).toBe(
      "in-doubt"
    );
    const claimed = (await held(name)).runs.find(
      (run) => run.runId === effectRunId("claimed")
    );
    expect(claimed).toMatchObject({
      definition: EFFECT_TASK,
      input: effect(ledgerRows[4], undefined).input,
      createdAt: T + 7
    });
    expect(claimed).not.toHaveProperty("result");
  });

  it("has each parked approval as one decision waiting under its id, with its action, tool call, request, input and descriptor", async () => {
    const name = `m5-rows-approvals-${crypto.randomUUID()}`;
    const before = Date.now();
    await seed(name, { approvals: approvalRows });
    await restart(name);

    const { runs } = await held(name);
    expect(runs).toEqual(
      byId(approvalRows.map(decision)).map((expected) =>
        expect.objectContaining(expected)
      )
    );
    // Its time to live counts from the upgrade, not from when it parked.
    for (const run of runs) {
      expect(run.createdAt as number).toBeGreaterThanOrEqual(before);
    }

    // What an approver is shown: the descriptor 0.24.0 kept, under the id.
    const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
    const listed = JSON.parse(await agent.pendingApprovalsForTest()) as Array<{
      executionId: string;
      source: string;
      descriptor: unknown;
    }>;
    expect(
      listed.sort((a, b) => a.executionId.localeCompare(b.executionId))
    ).toEqual(
      approvalRows
        .filter((released) => released.descriptor_json !== null)
        .map((released) => ({
          executionId: released.execution_id,
          source: "action",
          descriptor: JSON.parse(released.descriptor_json as string)
        }))
        .sort((a, b) =>
          (a.executionId as string).localeCompare(b.executionId as string)
        )
    );
  });

  it("keeps none of 0.24.0's tables or keys", async () => {
    const name = `m5-rows-gone-${crypto.randomUUID()}`;
    await seed(name, {
      ledger: ledgerRows,
      approvals: approvalRows,
      resolved: true
    });
    await restart(name);

    const { runs, releasedTables, releasedKeys } = await held(name);
    // Every row is a run: none lost, none twice. The outcome 0.24.0 held
    // for the next inference is written to the transcript at this start
    // and its run removed (the resolved-pause upgrade tests read it).
    expect(runs.map((run) => run.runId)).toEqual(
      [
        ...ledgerRows.map((released) => effectRunId(released.key as string)),
        ...approvalRows.map((released) =>
          decisionRunId(released.execution_id as string)
        )
      ].sort()
    );
    // The same storage as an object born on this version.
    expect({ releasedTables, releasedKeys }).toEqual({
      releasedTables: {},
      releasedKeys: []
    });
  });

  it("changes nothing at the second start", async () => {
    const name = `m5-rows-second-${crypto.randomUUID()}`;
    await seed(name, {
      ledger: ledgerRows.slice(0, 4),
      approvals: approvalRows,
      resolved: true
    });
    await restart(name);
    const first = await held(name);

    await restart(name);
    // The same runs, each as the first start left it: a second import
    // would give a decision a new time.
    expect(await held(name)).toEqual(first);
    expect(first.runs).toHaveLength(4 + approvalRows.length);
  });
});

describe("an object think@0.24.0 never ran on", () => {
  it("has no action run and none of 0.24.0's tables or keys", async () => {
    const name = `m5-rows-born-here-${crypto.randomUUID()}`;
    await getAgentByName(env.ThinkToolsTestAgent, name);
    await restart(name);

    expect(await held(name)).toEqual({
      runs: [],
      releasedTables: {},
      releasedKeys: []
    });
  });

  it("is not migrated: only the release's key starts the migration", async () => {
    const name = `m5-rows-no-key-${crypto.randomUUID()}`;
    // 0.24.0's tables and keys without the key the release leaves: not a
    // state the release makes, so nothing reads them.
    await seed(
      name,
      { ledger: ledgerRows, approvals: approvalRows, resolved: true },
      { releaseRanHere: false }
    );
    await restart(name);

    expect(await held(name)).toEqual({
      runs: [],
      releasedTables: {
        [LEDGER]: ledgerRows.length,
        [APPROVALS]: approvalRows.length
      },
      releasedKeys: RELEASED_KEYS
    });
  });
});
