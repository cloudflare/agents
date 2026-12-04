import {
  createLegacyFiberTables,
  OPEN_FIBER_RUNS_SQL,
  storeAgentAsReleased
} from "./legacy-fibers";
import { importLegacyFibers } from "../../fiber-runs";
import {
  alarmIsDue,
  seedReleaseStorage,
  storageShape,
  type ReleaseDump,
  type StorageShape
} from "../helpers/release-storage";
import releasedSubAgentStorage from "../helpers/release-dumps/plain-subagent.json";
import { Agent, callable, getCurrentAgent } from "../../index.ts";
import type {
  Connection,
  WSMessage,
  FiberInspection,
  FiberRecoveryContext,
  FiberRecoveryResult,
  StreamingResponse
} from "../../index.ts";
import { RpcTarget } from "cloudflare:workers";
import { MessageType } from "../../types.ts";
import { agentPathKey } from "../../dynamic-agents/identity.ts";
import { declareSchedules } from "../../schedules/scheduler.ts";
import { armFacetWake } from "../../lifecycle/durable-object-lifecycle.ts";
import { Tasks } from "../../tasks/tasks.ts";
import { Streams } from "../../streams/streams.ts";
import { EventLogSubAgent } from "./event-log-sub-agent.ts";
import type { TaskStep } from "../../tasks/types.ts";
import type { AgentPathStep } from "../../sub-routing.ts";
import { registerDeliverySink, sendDelivery } from "../../internal/delivery.ts";

const STALE_FRAME_PROBE = "stale-frame-probe";

// ── SubAgent: Counter ───────────────────────────────────────────────
// A SubAgent with its own SQLite counter table.

/** Hand-overs into a CounterSubAgent that fail before they reach it. */
let failingAdopts = 0;
/** Held open while a failing hand-over is in flight, until released. */
let failingAdoptGate:
  | {
      entered: boolean;
      thrown: boolean;
      release: () => void;
      released: Promise<void>;
    }
  | undefined;

/** Writes of a facet's identity keys, by the facet's name. */
const identityWrites = new Map<string, number>();
const IDENTITY_KEYS = new Set([
  "cf_agents_is_facet",
  "cf_agents_facet_name",
  "cf_agents_parent_path"
]);

// PROBE (not for merge): every write an object issues, in order.
const PROBE: string[] = [];
function probeWrites(ctx: DurableObjectState, who: string): void {
  const storage = ctx.storage;
  const sql = storage.sql;
  const exec = sql.exec.bind(sql);
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const text = query.replace(/\s+/g, " ").trim();
    let cursor: ReturnType<typeof exec>;
    try {
      cursor = exec(query, ...bindings);
    } catch (error) {
      PROBE.push(
        `${who} FAILED ${text.slice(0, 110)} :: ${String((error as Error).message).slice(0, 70)}`
      );
      throw error;
    }
    if (
      !/^(SELECT|PRAGMA|WITH)/i.test(text) ||
      /INSERT|UPDATE|DELETE/.test(text.slice(0, 12))
    ) {
      const at = PROBE.length;
      PROBE.push(`${who} SQL ${text.slice(0, 110)}`);
      // The rows it wrote, once the statement has run.
      queueMicrotask(() => {
        PROBE[at] += ` [rows written ${cursor.rowsWritten}]`;
      });
    }
    return cursor;
  }) as typeof sql.exec;
  const kv = storage.kv;
  const put = kv.put.bind(kv);
  kv.put = ((key: string, value: unknown) => {
    PROBE.push(`${who} KV put ${key}`);
    return put(key, value as never);
  }) as typeof kv.put;
  const del = kv.delete.bind(kv);
  kv.delete = ((key: string) => {
    const had = kv.get(key) !== undefined;
    PROBE.push(`${who} KV delete ${key}${had ? "" : " (not there)"}`);
    return del(key);
  }) as typeof kv.delete;
  const setAlarm = storage.setAlarm.bind(storage);
  storage.setAlarm = ((...args: Parameters<typeof setAlarm>) => {
    PROBE.push(`${who} ALARM set`);
    return setAlarm(...args);
  }) as typeof storage.setAlarm;
  const deleteAlarm = storage.deleteAlarm.bind(storage);
  storage.deleteAlarm = ((...args: Parameters<typeof deleteAlarm>) => {
    PROBE.push(`${who} ALARM delete`);
    return deleteAlarm(...args);
  }) as typeof storage.deleteAlarm;
  const asyncPut = storage.put.bind(storage) as (
    ...args: unknown[]
  ) => Promise<void>;
  (storage as unknown as { put: typeof asyncPut }).put = (...args) => {
    PROBE.push(
      `${who} KV put (async) ${typeof args[0] === "string" ? args[0] : Object.keys(args[0] as object).join(",")}`
    );
    return asyncPut(...args);
  };
}

export class CounterSubAgent extends Agent {
  /** The facet wipes its own storage, as an app's reset might. */
  async wipeStorageForTest(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  async storedFacetNameForTest(): Promise<string | undefined> {
    return this.ctx.storage.get<string>("cf_agents_facet_name");
  }

  /** How often this facet's name was written to its storage. */
  identityWritesForTest(): number {
    return identityWrites.get(this.name) ?? 0;
  }

  override async _cf_routeLifecycle(
    target: Parameters<Agent["_cf_routeLifecycle"]>[0],
    envelope: Parameters<Agent["_cf_routeLifecycle"]>[1]
  ): Promise<unknown> {
    if (
      failingAdopts > 0 &&
      (envelope.payload as { type?: string }).type === "adopt"
    ) {
      failingAdopts -= 1;
      const gate = failingAdoptGate;
      if (gate) {
        gate.entered = true;
        await gate.released;
        gate.thrown = true;
      }
      throw Object.assign(new Error("simulated hand-over failure"), {
        retryable: true
      });
    }
    return super._cf_routeLifecycle(target, envelope);
  }

  async storedRootJurisdictionForTest(): Promise<string | undefined> {
    return this.ctx.storage.get<string>("cf_agents_root_jurisdiction");
  }

  async treeScheduleRows(): Promise<TreeScheduleRow[]> {
    return treeScheduleRows(this, false);
  }

  async treeBackdateSchedule(id: string): Promise<void> {
    await treeBackdateSchedule(this, id);
  }

  private _heldKeepAliveDisposers: Array<() => void> = [];
  private _constructorName = this.name;
  /** What `remember` saw, and the checkpoint rows while it ran. */
  readonly rememberSeen: Array<{ local: unknown; rows: number }> = [];

  override readonly taskDefinitions = {
    /** Never ends, so a reset leaves it running. */
    hang: async () => new Promise<never>(() => {}),
    /** Writes a checkpoint entry, then records `local` and the rows. */
    remember: async (_input: undefined, step: TaskStep) => {
      step.checkpoint.set("note", "kept");
      this.rememberSeen.push({
        local: step.local,
        rows: this.checkpointRowCount()
      });
      return step.checkpoint.get<string>("note") ?? null;
    }
  };

  checkpointRowCount(): number {
    return this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM cf_agents_task_runs WHERE checkpoint IS NOT NULL
    `[0].n;
  }

  /** A second, named Tasks beside the Agent's own. */
  readonly imports = new Tasks({
    name: "imports",
    definitions: {
      echo: async (input: { x: string }) => `imports:${input.x}`
    }
  });

  /** Attempts the `flaky` delivery sink saw; it fails the first. */
  readonly deliveryAttempts: number[] = [];

  /** A default Streams and a named one beside it. */
  readonly streams = new Streams();
  readonly audit = new Streams({ name: "audit" });

  constructor(...args: ConstructorParameters<typeof Agent>) {
    probeWrites(args[0], "CHILD");
    super(...args);
    this.lifecycle.use(this.imports).use(this.streams).use(this.audit);
    const put = this.ctx.storage.put.bind(this.ctx.storage) as (
      ...args: unknown[]
    ) => Promise<void>;
    (this.ctx.storage as unknown as { put: typeof put }).put = (...args) => {
      if (typeof args[0] === "string" && IDENTITY_KEYS.has(args[0])) {
        const name = String(args[0] === "cf_agents_facet_name" ? args[1] : "");
        if (name) identityWrites.set(name, (identityWrites.get(name) ?? 0) + 1);
      }
      return put(...args);
    };

    registerDeliverySink<{ n: number }>(this.tasks, "flaky", {
      deliver: () => {
        this.deliveryAttempts.push(this.deliveryAttempts.length + 1);
        if (this.deliveryAttempts.length === 1) throw new Error("sink down");
      }
    });
  }

  /** The same stream id in both Streams; what each reads back. */
  async writeNamedStreamsForTest(): Promise<unknown[][]> {
    const results: unknown[][] = [];
    for (const [streams, text] of [
      [this.streams, "default"],
      [this.audit, "audit"]
    ] as const) {
      const writer = await streams.open("same", { tag: "t" });
      writer.append(text);
      writer.close();
    }
    for (const streams of [this.streams, this.audit]) {
      const chunks: unknown[] = [];
      for await (const chunk of streams.read("same")) chunks.push(chunk.chunk);
      results.push(chunks);
    }
    return results;
  }

  /**
   * Send a delivery whose sink fails once: the retry waits for the alarm,
   * which a facet only gets through its root.
   */
  async deliverThroughFlakySinkForTest(): Promise<{
    status: string | undefined;
    attempts: number[];
  }> {
    await sendDelivery(this.tasks, "flaky", "d1", { n: 1 });
    const record = await this.tasks.wait("d1", { timeoutMs: 10_000 });
    return { status: record?.status, attempts: this.deliveryAttempts };
  }

  /**
   * The same run id and lane in the Agent's Tasks and in the named one,
   * both queued from the alarm (a facet's comes through its root).
   */
  async runNamedTasksForTest(): Promise<Array<unknown>> {
    await this.tasks.run("remember", undefined, {
      runId: "same",
      lane: "facet-lane",
      start: "alarm"
    });
    await this.imports.run(
      "echo",
      { x: "1" },
      { runId: "same", lane: "facet-lane", start: "alarm" }
    );
    const records = [
      await this.tasks.wait("same", { timeoutMs: 5_000 }),
      await this.imports.wait("same", { timeoutMs: 5_000 })
    ];
    return records.map((record) =>
      record?.status === "completed" ? record.result : record?.status
    );
  }

  /**
   * Queue two `remember` runs in one lane from the alarm (which a facet
   * only gets through its root) and wait for both.
   */
  async runLaneForTest(): Promise<Array<string | undefined>> {
    const first = await this.tasks.run("remember", undefined, {
      lane: "facet-lane",
      start: "alarm"
    });
    const second = await this.tasks.run("remember", undefined, {
      lane: "facet-lane",
      start: "alarm"
    });
    const records = [
      await this.tasks.wait(first.runId, { timeoutMs: 5_000 }),
      await this.tasks.wait(second.runId, { timeoutMs: 5_000 })
    ];
    return records.map((record) => record?.status);
  }

  /** Start a run that never ends, so a reset leaves it open. */
  /** Start a run that never ends from the alarm, as a submission is. */
  async startLongAlarmRunForTest(): Promise<void> {
    await this.tasks.run("hang", undefined, { runId: "long", start: "alarm" });
  }

  async runStatusForTest(runId: string): Promise<string | undefined> {
    return (await this.tasks.get(runId))?.status;
  }

  async startHangingRunForTest(): Promise<void> {
    await this.tasks.run("hang", undefined, { runId: "hanging" });
  }

  /** Start as a call through a kept stub would, then report the run. */
  async hangingRunAfterStartForTest(): Promise<string | undefined> {
    await this.__unsafe_ensureInitialized();
    return (await this.tasks.get("hanging"))?.status;
  }

  facetIdName(): string | undefined {
    return this.ctx.id.name;
  }

  /**
   * Run an attached framework run with a terminal report in this facet and
   * return this facet's jobs as the report saw them.
   */
  async jobsDuringTerminalReportForTest(): Promise<string[]> {
    let seen: string[] = [];
    const name = "__cf_test_facet_report" as unknown as "remember";
    this.tasks.register(name, async () => "done", {
      attached: true,
      onStatus: (record) => {
        if (record.status !== "completed") return;
        seen = this.ctx.storage.sql
          .exec<{ id: string }>("SELECT id FROM cf_agents_jobs")
          .toArray()
          .map((row) => row.id);
      }
    });
    await this.tasks.run(name, undefined as never, { start: "now" });
    return seen;
  }

  /** Run `remember` in this facet with a `local`, and report what it saw. */
  async runRememberForTest(): Promise<{
    status: string | undefined;
    seen: Array<{ local: unknown; rows: number }>;
    rowsAfter: number;
  }> {
    const receipt = await this.tasks.run("remember", undefined, {
      start: "now",
      local: { from: "caller" }
    });
    return {
      status: (await this.tasks.get(receipt.runId))?.status,
      seen: this.rememberSeen,
      rowsAfter: this.checkpointRowCount()
    };
  }

  onStart() {
    this.sql`
      CREATE TABLE IF NOT EXISTS counter (
        id TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0
      )
    `;
    this.sql`
      CREATE TABLE IF NOT EXISTS schedule_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        value TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        current_agent_name TEXT,
        parent_class TEXT,
        schedule_id TEXT NOT NULL,
        callback TEXT NOT NULL
      )
    `;
    this.sql`
      CREATE TABLE IF NOT EXISTS fiber_recovery_log (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        snapshot TEXT,
        created_at INTEGER NOT NULL
      )
    `;
  }

  private _releaseHeldFiber?: () => void;

  protected override async _handleInternalFiberRecovery(
    ctx: FiberRecoveryContext
  ): Promise<boolean> {
    if (ctx.name !== "__test_internal_chat") return false;

    await this.schedule(
      0,
      "scheduledCallback",
      { value: `recovered:${ctx.id}` },
      { idempotent: true }
    );
    return true;
  }

  override async onFiberRecovered(
    ctx: FiberRecoveryContext
  ): Promise<void | FiberRecoveryResult> {
    this.sql`
      INSERT OR REPLACE INTO fiber_recovery_log
        (id, name, snapshot, created_at)
      VALUES
        (${ctx.id}, ${ctx.name}, ${JSON.stringify(ctx.snapshot)}, ${ctx.createdAt})
    `;
    if (ctx.name === "recovery-throws") {
      throw new Error("recovery hook failed");
    }
    if (ctx.name === "managed-recovery-complete") {
      return { status: "completed", snapshot: { recovered: true } };
    }
  }

  increment(id: string): number {
    const rows = this.sql<{ value: number }>`
      SELECT value FROM counter WHERE id = ${id}
    `;
    const current = rows.length > 0 ? rows[0].value : 0;
    const next = current + 1;

    if (rows.length > 0) {
      this.sql`UPDATE counter SET value = ${next} WHERE id = ${id}`;
    } else {
      this.sql`INSERT INTO counter (id, value) VALUES (${id}, ${next})`;
    }
    return next;
  }

  get(id: string): number {
    const rows = this.sql<{ value: number }>`
      SELECT value FROM counter WHERE id = ${id}
    `;
    return rows.length > 0 ? rows[0].value : 0;
  }

  onMessage(connection: Connection, message: WSMessage) {
    if (message === STALE_FRAME_PROBE) this.increment(STALE_FRAME_PROBE);
    // Inbound order probe: echo each frame as it is handled.
    if (typeof message === "string" && message.startsWith("order:")) {
      connection.send(`seen:${message}`);
    }
  }

  ping(): string {
    return "pong";
  }

  scheduledCallback(
    payload: { value: string },
    schedule: { id: string; callback: string }
  ): void {
    const { agent } = getCurrentAgent();
    this.sql`
      INSERT INTO schedule_log
        (value, agent_name, current_agent_name, parent_class, schedule_id, callback)
      VALUES
        (${payload.value}, ${this.name}, ${agent?.name ?? null}, ${this.parentPath.at(-1)?.className ?? ""}, ${schedule.id}, ${schedule.callback})
    `;
  }

  /** Queue callback: logs like scheduledCallback so the same reader works. */
  queuedCallback(
    payload: { value: string },
    item: { id: string; callback: string }
  ): void {
    this.scheduledCallback(payload, item);
  }

  async queueCallback(value: string): Promise<string> {
    return this.queue("queuedCallback", { value });
  }

  /** Declare one schedule every 5 minutes that logs `value` when it runs. */
  async declareLoggingSchedule(value: string): Promise<string[]> {
    await declareSchedules(this.scheduler, {
      tick: {
        schedule: "every 5 minutes",
        run: () => {
          this.scheduledCallback(
            { value },
            { id: "declared:tick", callback: "tick" }
          );
        }
      }
    });
    return this.sql<{ id: string }>`
      SELECT id FROM cf_agents_jobs WHERE capability = 'scheduler'
    `.map((row) => row.id);
  }

  /** Ids of the items in this sub-agent's own queue. */
  queueRowIds(): string[] {
    return this.sql<{ id: string }>`
      SELECT id FROM cf_agents_jobs WHERE capability = 'queue' ORDER BY time
    `.map((row) => row.id);
  }

  /** This sub-agent's own schedule rows, with their due times. */
  scheduleTimes(): Array<{ id: string; time: number }> {
    return this.sql<{ id: string; time: number }>`
      SELECT id, time FROM cf_agents_jobs WHERE capability = 'scheduler'
      ORDER BY time
    `;
  }

  async scheduleDelayedCallback(
    delaySeconds: number,
    value: string,
    options?: { idempotent?: boolean }
  ): Promise<string> {
    const schedule = await this.schedule(
      delaySeconds,
      "scheduledCallback",
      { value },
      options
    );
    return schedule.id;
  }

  async scheduleIntervalCallback(
    intervalSeconds: number,
    value: string
  ): Promise<string> {
    const schedule = await this.scheduleEvery(
      intervalSeconds,
      "scheduledCallback",
      { value }
    );
    return schedule.id;
  }

  async scheduleCronCallback(cronExpr: string, value: string): Promise<string> {
    const schedule = await this.schedule(cronExpr, "scheduledCallback", {
      value
    });
    return schedule.id;
  }

  async cancelOwnSchedule(id: string): Promise<boolean> {
    return this.cancelSchedule(id);
  }

  /** Schedule a callback that throws on its first attempt. */
  async scheduleFlakyCallback(value: string): Promise<string> {
    const schedule = await this.schedule(
      60,
      "flakyCancelledCallback",
      { value },
      { retry: { maxAttempts: 2, baseDelayMs: 300, maxDelayMs: 300 } }
    );
    return schedule.id;
  }

  /**
   * Queue an item whose first attempt pushes the same item again (same id,
   * same payload) and then fails, so the push always lands before the
   * retry's wait, however short the jittered wait.
   */
  async queueRequeuingCallback(id: string, value: string): Promise<string> {
    return this.queue(
      "requeuingQueuedCallback",
      { value },
      { id, retry: { maxAttempts: 2, baseDelayMs: 300, maxDelayMs: 300 } }
    );
  }

  async requeuingQueuedCallback(
    payload: { value: string },
    item: { id: string; callback: string }
  ) {
    const [{ count }] = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM schedule_log WHERE schedule_id = ${item.id}
    `;
    this.sql`
      INSERT INTO schedule_log
        (value, agent_name, current_agent_name, parent_class, schedule_id, callback)
      VALUES
        (${payload.value}, ${this.name}, null, ${this.parentPath.at(-1)?.className ?? ""}, ${item.id}, ${item.callback})
    `;
    if (count === 0) {
      await this.queueRequeuingCallback(item.id, payload.value);
      throw new Error("first attempt fails");
    }
  }

  /** Logs every attempt; the first one for a schedule throws. */
  flakyScheduledCallback(
    payload: { value: string },
    schedule: { id: string; callback: string }
  ) {
    const [{ count }] = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM schedule_log WHERE schedule_id = ${schedule.id}
    `;
    this.sql`
      INSERT INTO schedule_log
        (value, agent_name, current_agent_name, parent_class, schedule_id, callback)
      VALUES
        (${payload.value}, ${this.name}, null, ${this.parentPath.at(-1)?.className ?? ""}, ${schedule.id}, ${schedule.callback})
    `;
    if (count === 0) throw new Error("first attempt fails");
  }

  /**
   * Fails its first attempt after cancelling its own schedule, so the
   * cancel lands before the retry's wait however short the jittered wait.
   */
  async flakyCancelledCallback(
    payload: { value: string },
    schedule: { id: string; callback: string }
  ) {
    const [{ count }] = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM schedule_log WHERE schedule_id = ${schedule.id}
    `;
    this.sql`
      INSERT INTO schedule_log
        (value, agent_name, current_agent_name, parent_class, schedule_id, callback)
      VALUES
        (${payload.value}, ${this.name}, null, ${this.parentPath.at(-1)?.className ?? ""}, ${schedule.id}, ${schedule.callback})
    `;
    if (count === 0) {
      await this.cancelSchedule(schedule.id);
      throw new Error("first attempt fails");
    }
  }

  async selfDestruct(): Promise<void> {
    await this.destroy();
  }

  async scheduleSelfCancellingCallback(
    delaySeconds: number,
    value: string
  ): Promise<string> {
    const schedule = await this.schedule(
      delaySeconds,
      "selfCancellingCallback",
      { value }
    );
    return schedule.id;
  }

  /**
   * A scheduled callback that cancels its own (one-shot) row from
   * inside the running callback. Tests that re-entrant
   * cancelSchedule from within a dispatched callback does not
   * deadlock with the alarm RPC frame.
   */
  async selfCancellingCallback(
    payload: { value: string },
    schedule: { id: string; callback: string }
  ): Promise<void> {
    // Cancel ourselves before recording the log entry. The row is
    // already in the middle of being dispatched, so the cancel is a
    // no-op for the in-flight dispatch but proves the round-trip
    // didn't deadlock.
    await this.cancelSchedule(schedule.id);
    this.sql`
      INSERT INTO schedule_log
        (value, agent_name, current_agent_name, parent_class, schedule_id, callback)
      VALUES
        (${payload.value}, ${this.name}, null, ${this.parentPath.at(-1)?.className ?? ""}, ${schedule.id}, ${schedule.callback})
    `;
  }

  async getOwnSchedule(id: string) {
    return this.getScheduleById(id);
  }

  async getOwnSchedulesByType(
    type: "scheduled" | "delayed" | "cron" | "interval"
  ) {
    return this.listSchedules({ type });
  }

  async getOwnScheduleKeysByType(
    type: "scheduled" | "delayed" | "cron" | "interval"
  ): Promise<string[][]> {
    return (await this.listSchedules({ type })).map((schedule) =>
      Object.keys(schedule).sort()
    );
  }

  trySyncGetSchedule(id: string): string {
    try {
      return this.getSchedule(id)?.id ?? "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  trySyncGetSchedules(): string {
    try {
      return this.getSchedules()
        .map((s) => s.id)
        .join(",");
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  getScheduleLog(): Array<{
    value: string;
    agentName: string;
    currentAgentName: string | null;
    parentClass: string;
    scheduleId: string;
    callback: string;
  }> {
    return this.sql<{
      value: string;
      agent_name: string;
      current_agent_name: string | null;
      parent_class: string;
      schedule_id: string;
      callback: string;
    }>`
      SELECT value, agent_name, current_agent_name, parent_class, schedule_id, callback
      FROM schedule_log
      ORDER BY id
    `.map((row) => ({
      value: row.value,
      agentName: row.agent_name,
      currentAgentName: row.current_agent_name,
      parentClass: row.parent_class,
      scheduleId: row.schedule_id,
      callback: row.callback
    }));
  }

  getName(): string {
    return this.name;
  }

  getConstructorName(): string {
    return this._constructorName;
  }

  /** Return the facet's own `parentPath` (root-first ancestor chain). */
  getParentPath(): Array<{ className: string; name: string }> {
    return this.parentPath.map((step) => ({ ...step }));
  }

  /** Return the facet's own `selfPath` (ancestors + self). */
  getSelfPath(): Array<{ className: string; name: string }> {
    return this.selfPath.map((step) => ({ ...step }));
  }

  /**
   * Call `parentAgent()` on this facet and round-trip a method call
   * on the returned parent stub. Used by the integration test to
   * verify that the framework helper correctly resolves the parent.
   */
  async callParentName(): Promise<string> {
    const parent = await this.parentAgent(TestSubAgentParent);
    return await parent.getOwnName();
  }

  async callCustomBoundParentName(): Promise<string> {
    const parent = await this.parentAgent(CustomBoundSubAgentParent);
    return await parent.getOwnName();
  }

  /**
   * Call `parentAgent()` and return the error message if the agent
   * isn't a facet. Exercises the guard on the helper.
   */
  async tryParentAgent(): Promise<string> {
    try {
      await this.parentAgent(TestSubAgentParent);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * Call `parentAgent()` with a class that does NOT match the
   * recorded parent. Exercises the class-mismatch guard.
   */
  async tryParentAgentWithWrongClass(): Promise<string> {
    try {
      // The actual parent is TestSubAgentParent, but we pass a
      // sibling class — the runtime check should reject.
      await this.parentAgent(CallbackSubAgent);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  async trySchedule(): Promise<string> {
    try {
      await this.schedule(1, "ping" as keyof this);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Whether this sub-agent held its root's channel, and let go of it. */
  async rootChannelReleasedForTest(): Promise<{
    held: boolean;
    released: boolean;
  }> {
    // SAFETY: the test reads the Agent's own sub-agent capability.
    const own = (
      this as unknown as {
        _dynamicAgents: { holdsRootChannel(): boolean };
      }
    )._dynamicAgents;
    const held = own.holdsRootChannel();
    for (let waited = 0; waited < 10_000; waited += 100) {
      if (!own.holdsRootChannel()) {
        return { held, released: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { held, released: false };
  }

  async tryKeepAlive(): Promise<string> {
    try {
      const dispose = await this.keepAlive();
      dispose();
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * Mirror `AIChatAgent._reply`'s use of `keepAliveWhile` around a
   * brief async operation. Regression guard: before the fix,
   * keepAlive() threw on facets and every streaming chat turn
   * crashed inside a `Chat` facet.
   */
  async tryKeepAliveWhile(): Promise<string> {
    try {
      const result = await this.keepAliveWhile(async () => {
        await new Promise((r) => setTimeout(r, 1));
        return "ok";
      });
      return result;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  async tryKeepAliveWhileError(): Promise<string> {
    try {
      await this.keepAliveWhile(async () => {
        throw new Error("keepalive failure");
      });
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  async acquireHeldKeepAlive(): Promise<void> {
    this._heldKeepAliveDisposers.push(await this.keepAlive());
  }

  releaseHeldKeepAlives(): void {
    const disposers = this._heldKeepAliveDisposers.splice(0);
    for (const dispose of disposers) {
      dispose();
    }
  }

  async holdFiber(value: string): Promise<string> {
    const id = await new Promise<string>((resolve) => {
      void this.runFiber("held", async (ctx) => {
        resolve(ctx.id);
        this.sql`
          INSERT INTO schedule_log
            (value, agent_name, current_agent_name, parent_class, schedule_id, callback)
          VALUES
            (${value}, ${this.name}, null, ${this.parentPath.at(-1)?.className ?? ""}, ${ctx.id}, ${"holdFiber"})
        `;
        await new Promise<void>((r) => {
          this._releaseHeldFiber = r;
        });
      }).catch(console.error);
    });
    return id;
  }

  async runFiberWithFailingCleanup(
    value: string,
    failBody = false
  ): Promise<string> {
    this.sql`
      CREATE TRIGGER fail_run_fiber_cleanup
      BEFORE DELETE ON cf_agents_task_runs
      WHEN json_extract(OLD.input, '$.name') = 'cleanup-failure'
      BEGIN
        SELECT RAISE(FAIL, 'simulated fiber cleanup failure');
      END
    `;
    try {
      return await this.runFiber("cleanup-failure", async () => {
        if (failBody) throw new Error(value);
        return value;
      });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      this.sql`DROP TRIGGER fail_run_fiber_cleanup`;
    }
  }

  async holdManagedFiber(value: string, key: string): Promise<string> {
    const result = await this.startFiber(
      "managed-held",
      async (ctx) => {
        ctx.stash({ value });
        this.sql`
          INSERT INTO schedule_log
            (value, agent_name, current_agent_name, parent_class, schedule_id, callback)
          VALUES
            (${value}, ${this.name}, null, ${this.parentPath.at(-1)?.className ?? ""}, ${ctx.id}, ${"holdManagedFiber"})
        `;
        await new Promise<void>((resolve, reject) => {
          this._releaseHeldFiber = resolve;
          ctx.signal.addEventListener(
            "abort",
            () => reject(new Error("managed sub-agent cancelled")),
            { once: true }
          );
        });
      },
      { idempotencyKey: key }
    );
    return result.fiberId;
  }

  /**
   * Start two fibers together. The first one's wake write is the one the
   * root rejects; the second is held until released.
   */
  async startTwoFibersFirstWakeFails(): Promise<string> {
    const first = this.runFiber("first", async () => {}).then(
      () => "ran",
      (error: unknown) =>
        error instanceof Error ? error.message : String(error)
    );
    let bodyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    void this.runFiber("second-held", async () => {
      // The body runs only after its wake is set up.
      bodyStarted();
      await new Promise<void>((resolve) => {
        this._releaseHeldFiber = resolve;
      });
    }).catch((error: unknown) => {
      // A start that fails before the body must fail the test, not hang it.
      console.error(error);
      bodyStarted();
    });
    const result = await first;
    await started;
    return result;
  }

  async releaseHeldFiber(): Promise<void> {
    const release = this._releaseHeldFiber;
    this._releaseHeldFiber = undefined;
    release?.();
  }

  async insertInterruptedFiber(
    id: string,
    name: string,
    snapshot?: unknown
  ): Promise<void> {
    createLegacyFiberTables(this.ctx.storage.sql);
    this.sql`
      INSERT INTO cf_agents_runs (id, name, snapshot, created_at)
      VALUES (${id}, ${name}, ${snapshot ? JSON.stringify(snapshot) : null}, ${Date.now()})
    `;
    // Carried into an interrupted fiber run, as a restarted facet does; its
    // Task wake then reaches the root.
    await importLegacyFibers(
      this.tasks,
      this.ctx.storage,
      true,
      async () => {}
    );
  }

  /**
   * Arm this facet's own fiber wake the way a fresh instance does on start
   * when it finds fibers an earlier isolate left behind.
   */
  async armOwnFiberWake(): Promise<void> {
    await importLegacyFibers(
      this.tasks,
      this.ctx.storage,
      true,
      this.lifecycle
    );
  }

  async insertInterruptedManagedFiber(
    id: string,
    name: string,
    snapshot?: unknown
  ): Promise<void> {
    const now = Date.now();
    createLegacyFiberTables(this.ctx.storage.sql);
    this.sql`
      INSERT INTO cf_agents_fibers
        (fiber_id, idempotency_key, name, status, snapshot, metadata_json,
         error_message, created_at, started_at, completed_at)
      VALUES
        (${id}, ${`key:${id}`}, ${name}, 'running',
         ${snapshot ? JSON.stringify(snapshot) : null},
         NULL, NULL, ${now}, ${now}, NULL)
    `;
    await this.insertInterruptedFiber(id, name, snapshot);
  }

  getRecoveredFibers(): Array<{
    id: string;
    name: string;
    snapshot: { value?: string } | null;
    createdAt: number;
  }> {
    return this.sql<{
      id: string;
      name: string;
      snapshot: string | null;
      created_at: number;
    }>`
      SELECT id, name, snapshot, created_at
      FROM fiber_recovery_log
      ORDER BY created_at
    `.map((row) => ({
      id: row.id,
      name: row.name,
      snapshot: row.snapshot
        ? (JSON.parse(row.snapshot) as { value?: string })
        : null,
      createdAt: row.created_at
    }));
  }

  /**
   * Replaces this sub-agent's storage with what an agents@0.34 Agent that
   * was a sub-agent left (a dump the release wrote), fibers running and
   * settled in it. The three keys that say which sub-agent this is stay
   * this object's own. Returns what the storage is made of then.
   */
  async seedReleasedStorageForTest(): Promise<StorageShape> {
    await seedReleaseStorage(this.ctx, releasedSubAgentStorage as ReleaseDump, {
      keepKey: (key) =>
        key === "cf_agents_facet_name" ||
        key === "cf_agents_is_facet" ||
        key === "cf_agents_parent_path"
    });
    // Written before the isolate ends, as a deploy finds it.
    await this.ctx.storage.sync();
    return storageShape(this.ctx);
  }

  /**
   * Task runs as agents@0.34 left them, in its own table and words: one
   * completed, one failed, one cancelled, and one waiting for a time far
   * off. After {@link seedReleasedStorageForTest}, before the isolate ends.
   */
  async seedReleasedTaskRunsForTest(): Promise<void> {
    const now = Date.now();
    const insert = (
      runId: string,
      state: string,
      nextAt: number | null,
      waitReason: string | null
    ) =>
      this.ctx.storage.sql.exec(
        `INSERT INTO cf_agents_task_runs
           (run_id, definition, input, state, retain, attempt, next_at,
            wait_reason, cancel_requested, created_at, updated_at, settled_at)
         VALUES (?, 'released-definition', '{"n":1}', ?, 1, 1, ?, ?, 0, ?, ?, ?)`,
        runId,
        state,
        nextAt,
        waitReason,
        now,
        now,
        nextAt === null ? now : null
      );
    insert("done", "completed", null, null);
    insert("bad", "failed", null, null);
    insert("stopped", "cancelled", null, null);
    insert("later", "waiting", now + 86_400_000, "sleep");
    await this.ctx.storage.sync();
  }

  /**
   * The default instance's runs tables (its own, and the two names an
   * unfinished upgrade could leave), its columns and each seeded run's
   * status.
   */
  async taskRunsForTest(): Promise<{
    columns: string[];
    runs: Record<string, string>;
    tables: string[];
  }> {
    const sql = this.ctx.storage.sql;
    const columns = sql
      .exec<{
        name: string;
      }>("SELECT name FROM pragma_table_info('cf_agents_task_runs')")
      .toArray()
      .map((column) => column.name);
    const word = columns.includes("status") ? "status" : "state";
    return {
      columns,
      runs: Object.fromEntries(
        sql
          .exec<{
            run_id: string;
            word: string;
          }>(
            `SELECT run_id, ${word} AS word FROM cf_agents_task_runs
             WHERE definition = 'released-definition'`
          )
          .toArray()
          .map((row) => [row.run_id, row.word])
      ),
      tables: sql
        .exec<{
          name: string;
        }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cf_agents_task_runs', 'cf_agents_task_runs_2', 'cf_agents_task_runs_next') ORDER BY name"
        )
        .toArray()
        .map((row) => row.name)
    };
  }

  async probeKeepOnlyCompleted(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM cf_agents_runs");
    this.ctx.storage.sql.exec(
      "DELETE FROM cf_agents_fibers WHERE idempotency_key != 'k-completed'"
    );
    // PROBE: the host jobs a 0.34 sub-agent could be left holding after
    // it ran a fiber (its keep-alive and housekeeping), both due.
    for (const [id, fn] of [
      ["cf:housekeeping", "housekeeping"],
      ["cf:keep-alive", "keepAlive"]
    ]) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO cf_agents_jobs
           (id, capability, fn, time, payload, retry_options, singleflight,
            hung_timeout_seconds, exclusive, recovery_loop, running,
            execution_started_at, created_at)
         VALUES (?, 'host', ?, ?, NULL, NULL, 0, NULL, 0, 0, 0, NULL, ?)`,
        id,
        fn,
        Date.now() - 1000,
        Math.floor(Date.now() / 1000)
      );
    }
    await this.ctx.storage.sync();
  }

  async probeKeyed(key: string): Promise<string> {
    PROBE.push("--- the sub-agent's startFiber(same key)");
    const result = await this.startFiber("probe", async () => {}, {
      idempotencyKey: key,
      waitForCompletion: true
    });
    PROBE.push("--- answered");
    return result.fiberId;
  }

  /** Ends the isolate as a deploy does: the next call starts this version. */
  async endIsolateForTest(): Promise<void> {
    this.ctx.abort("test: the upgrade");
  }

  /** What this sub-agent's storage is made of. */
  async storageShapeForTest(): Promise<StorageShape> {
    return storageShape(this.ctx);
  }

  /** Whether work is waiting or under way here. */
  async workIsWaitingForTest(): Promise<boolean> {
    if (await alarmIsDue(this.ctx)) return true;
    const open = await this.listFibers({ status: ["pending", "running"] });
    return open.length > 0;
  }

  legacyFiberTables(): Record<string, number> {
    const tables: Record<string, number> = {};
    for (const { name } of this.sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('cf_agents_runs', 'cf_agents_fibers')
    `) {
      tables[name] = Number(
        this.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${name}`).one().n
      );
    }
    return tables;
  }

  getRunningFiberCount(): number {
    return Number(this.ctx.storage.sql.exec(OPEN_FIBER_RUNS_SQL).one().count);
  }

  getLocalJobIds(): string[] {
    return this.lifecycle.jobs.list().map((job) => job.id);
  }

  /** Persist a host job row the way a failed pre-#2299 facet push left it. */
  insertStaleHostJob(id: string, fn: string): void {
    this.sql`
      INSERT INTO cf_agents_jobs (id, capability, fn, time)
      VALUES (${id}, 'host', ${fn}, ${Date.now()})
    `;
  }

  async inspectManagedFiber(fiberId: string): Promise<FiberInspection | null> {
    return this.inspectFiber(fiberId);
  }

  async tryCancelSchedule(): Promise<string> {
    try {
      await this.cancelSchedule("nonexistent");
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * Install an in-memory observability recorder that persists events
   * to the facet's own SQLite. Used by tests to assert which DO
   * emits which observability events.
   */
  installObservabilityRecorder(): void {
    this.sql`
      CREATE TABLE IF NOT EXISTS obs_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        agent TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        payload TEXT NOT NULL
      )
    `;
    this.observability = {
      emit: (event) => {
        this.sql`
          INSERT INTO obs_log (type, agent, agent_name, payload)
          VALUES (
            ${event.type},
            ${event.agent ?? ""},
            ${event.name ?? ""},
            ${JSON.stringify(event.payload)}
          )
        `;
      }
    };
  }

  getObservabilityLog(): Array<{
    type: string;
    agent: string;
    agentName: string;
    payload: { callback?: string; id?: string };
  }> {
    this.sql`
      CREATE TABLE IF NOT EXISTS obs_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        agent TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        payload TEXT NOT NULL
      )
    `;
    return this.sql<{
      type: string;
      agent: string;
      agent_name: string;
      payload: string;
    }>`
      SELECT type, agent, agent_name, payload FROM obs_log ORDER BY id
    `.map((row) => ({
      type: row.type,
      agent: row.agent,
      agentName: row.agent_name,
      payload: JSON.parse(row.payload) as { callback?: string; id?: string }
    }));
  }
}

// ── SubAgent: Inner (for nesting tests) ─────────────────────────────
// A SubAgent that itself spawns a child SubAgent.

export class InnerSubAgent extends Agent {
  /**
   * Replaces this sub-agent's storage with what an agents@0.34 Agent that
   * was a sub-agent left (a dump the release wrote), fibers running and
   * settled in it. The three keys that say which sub-agent this is stay
   * this object's own. Returns what the storage is made of then.
   */
  async seedReleasedStorageForTest(): Promise<StorageShape> {
    await seedReleaseStorage(this.ctx, releasedSubAgentStorage as ReleaseDump, {
      keepKey: (key) =>
        key === "cf_agents_facet_name" ||
        key === "cf_agents_is_facet" ||
        key === "cf_agents_parent_path"
    });
    // Written before the isolate ends, as a deploy finds it.
    await this.ctx.storage.sync();
    return storageShape(this.ctx);
  }

  /** Ends the isolate as a deploy does: the next call starts this version. */
  async endIsolateForTest(): Promise<void> {
    this.ctx.abort("test: the upgrade");
  }

  /** What this sub-agent's storage is made of. */
  async storageShapeForTest(): Promise<StorageShape> {
    return storageShape(this.ctx);
  }

  /** Whether work is waiting or under way here. */
  async workIsWaitingForTest(): Promise<boolean> {
    if (await alarmIsDue(this.ctx)) return true;
    const open = await this.listFibers({ status: ["pending", "running"] });
    return open.length > 0;
  }

  async treeScheduleRows(): Promise<TreeScheduleRow[]> {
    return treeScheduleRows(this, false);
  }

  async treeBackdateSchedule(id: string): Promise<void> {
    await treeBackdateSchedule(this, id);
  }

  onStart() {
    this.sql`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `;
    this.sql`
      CREATE TABLE IF NOT EXISTS fiber_recovery_log (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        snapshot TEXT,
        created_at INTEGER NOT NULL
      )
    `;
  }

  override async onFiberRecovered(ctx: FiberRecoveryContext): Promise<void> {
    this.sql`
      INSERT OR REPLACE INTO fiber_recovery_log
        (id, name, snapshot, created_at)
      VALUES
        (${ctx.id}, ${ctx.name}, ${JSON.stringify(ctx.snapshot)}, ${ctx.createdAt})
    `;
  }

  set(key: string, value: string): void {
    this.sql`
      INSERT OR REPLACE INTO kv (key, value) VALUES (${key}, ${value})
    `;
  }

  scheduledSet(payload: { key: string; value: string }): void {
    this.set(payload.key, payload.value);
  }

  async scheduleSet(
    delaySeconds: number,
    key: string,
    value: string
  ): Promise<string> {
    const schedule = await this.schedule(delaySeconds, "scheduledSet", {
      key,
      value
    });
    return schedule.id;
  }

  async insertInterruptedFiber(
    id: string,
    name: string,
    snapshot?: unknown
  ): Promise<void> {
    createLegacyFiberTables(this.ctx.storage.sql);
    this.sql`
      INSERT INTO cf_agents_runs (id, name, snapshot, created_at)
      VALUES (${id}, ${name}, ${snapshot ? JSON.stringify(snapshot) : null}, ${Date.now()})
    `;
    // Carried into an interrupted fiber run, as a restarted facet does; its
    // Task wake then reaches the root.
    await importLegacyFibers(
      this.tasks,
      this.ctx.storage,
      true,
      async () => {}
    );
  }

  /**
   * Arm this facet's own fiber wake the way a fresh instance does on start
   * when it finds fibers an earlier isolate left behind.
   */
  async armOwnFiberWake(): Promise<void> {
    await importLegacyFibers(
      this.tasks,
      this.ctx.storage,
      true,
      this.lifecycle
    );
  }

  getRecoveredFibers(): Array<{
    id: string;
    name: string;
    snapshot: { value?: string } | null;
  }> {
    return this.sql<{
      id: string;
      name: string;
      snapshot: string | null;
    }>`
      SELECT id, name, snapshot
      FROM fiber_recovery_log
      ORDER BY created_at
    `.map((row) => ({
      id: row.id,
      name: row.name,
      snapshot: row.snapshot
        ? (JSON.parse(row.snapshot) as { value?: string })
        : null
    }));
  }

  getVal(key: string): string | null {
    const rows = this.sql<{ value: string }>`
      SELECT value FROM kv WHERE key = ${key}
    `;
    return rows.length > 0 ? rows[0].value : null;
  }

  /** Return the facet's own `parentPath`. Used for nested-parentPath tests. */
  getParentPath(): Array<{ className: string; name: string }> {
    return this.parentPath.map((step) => ({ ...step }));
  }

  getSelfPath(): Array<{ className: string; name: string }> {
    return this.selfPath.map((step) => ({ ...step }));
  }

  async innerPing(): Promise<string> {
    return `inner:${this.name}`;
  }

  override async onRequest(request: Request): Promise<Response> {
    return Response.json(await describeFacetFetch(this.name, request));
  }

  /**
   * Regression: a doubly-nested facet's direct parent is the last
   * entry of `parentPath`, not the first.
   *
   * Before the fix, `parentAgent(cls)` destructured `parentPath[0]`
   * (the root ancestor) — so calling `parentAgent(TestSubAgentParent)`
   * from an `InnerSubAgent` would accidentally succeed against the
   * root, even though the real parent class is `OuterSubAgent`.
   *
   * With the fix, this must throw with the class-mismatch error and
   * name `OuterSubAgent` (the real direct parent, read from
   * `parentPath.at(-1)`) — not `TestSubAgentParent`.
   */
  async tryParentAgentWithRoot(): Promise<string> {
    try {
      await this.parentAgent(TestSubAgentParent);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  // parentAgent() fixture methods: Inner -> Outer.
  async callFacetParentPing(): Promise<string> {
    const parent = await this.parentAgent(OuterSubAgent);
    return await parent.outerPing();
  }

  async fetchFacetParent(path: string): Promise<FacetFetchDescription> {
    const parent = await this.parentAgent(OuterSubAgent);
    const response = await parent.fetch(`https://example.com${path}`, {
      body: "hello from inner",
      headers: { "x-parent-agent-test": "yes" },
      method: "POST"
    });
    return (await response.json()) as FacetFetchDescription;
  }

  async fetchFacetParentWithRequest(
    path: string
  ): Promise<FacetFetchDescription> {
    const parent = await this.parentAgent(OuterSubAgent);
    const request = new Request(`https://example.com${path}`, {
      body: "hello from request",
      headers: { "x-parent-agent-test": "request" },
      method: "POST"
    });
    const response = await parent.fetch(request);
    return (await response.json()) as FacetFetchDescription;
  }

  async callDeepFacetParentPing(leafName: string): Promise<string> {
    const leaf = await this.subAgent(LeafSubAgent, leafName);
    return leaf.callFacetParentPing();
  }

  async fetchDeepFacetParent(
    leafName: string,
    path: string
  ): Promise<FacetFetchDescription> {
    const leaf = await this.subAgent(LeafSubAgent, leafName);
    return leaf.fetchFacetParent(path);
  }

  async tryFetchDeepFacetParentWebSocket(leafName: string): Promise<string> {
    const leaf = await this.subAgent(LeafSubAgent, leafName);
    return leaf.tryFetchFacetParentWebSocket();
  }
}

export class OuterSubAgent extends Agent {
  /** The same four, for a sub-agent of this sub-agent. */
  async innerSeedReleasedStorage(name: string): Promise<StorageShape> {
    return (
      await this.subAgent(InnerSubAgent, name)
    ).seedReleasedStorageForTest();
  }

  async innerEndIsolate(name: string): Promise<void> {
    await (await this.subAgent(InnerSubAgent, name)).endIsolateForTest();
  }

  async innerStorageShape(name: string): Promise<StorageShape> {
    return (await this.subAgent(InnerSubAgent, name)).storageShapeForTest();
  }

  async innerWorkIsWaiting(name: string): Promise<boolean> {
    return (await this.subAgent(InnerSubAgent, name)).workIsWaitingForTest();
  }

  async treeScheduleRows(): Promise<TreeScheduleRow[]> {
    return treeScheduleRows(this, false);
  }

  async treeBackdateSchedule(id: string): Promise<void> {
    await treeBackdateSchedule(this, id);
  }

  async outerPing(): Promise<string> {
    return `outer:${this.name}`;
  }

  override async onRequest(request: Request): Promise<Response> {
    return Response.json(await describeFacetFetch(this.name, request));
  }

  async spawnInnerWithOwnNamespaceHelperHidden(
    innerName: string
  ): Promise<string> {
    const exports = (
      this.ctx as unknown as {
        exports?: Record<string, { idFromName?: unknown } | undefined>;
      }
    ).exports;
    const ownExport = exports?.OuterSubAgent;
    const originalIdFromName = ownExport?.idFromName;

    try {
      if (ownExport) {
        ownExport.idFromName = undefined;
      }
      await this.subAgent(InnerSubAgent, innerName);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    } finally {
      if (ownExport) {
        ownExport.idFromName = originalIdFromName;
      }
    }
  }

  async getInnerValue(innerName: string, key: string): Promise<string | null> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.getVal(key);
  }

  async setInnerValue(
    innerName: string,
    key: string,
    value: string
  ): Promise<void> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    await inner.set(key, value);
  }

  async getInnerParentPath(
    innerName: string
  ): Promise<Array<{ className: string; name: string }>> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.getParentPath();
  }

  async innerTryParentAgentWithRoot(innerName: string): Promise<string> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.tryParentAgentWithRoot();
  }

  // parentAgent() fixture methods: delegate from Outer into Inner/Leaf.
  async innerCallFacetParentPing(innerName: string): Promise<string> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.callFacetParentPing();
  }

  async innerFetchFacetParent(
    innerName: string,
    path: string
  ): Promise<FacetFetchDescription> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.fetchFacetParent(path);
  }

  async innerFetchFacetParentWithRequest(
    innerName: string,
    path: string
  ): Promise<FacetFetchDescription> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.fetchFacetParentWithRequest(path);
  }

  async innerCallDeepFacetParent(
    innerName: string,
    leafName: string
  ): Promise<string> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.callDeepFacetParentPing(leafName);
  }

  async innerFetchDeepFacetParent(
    innerName: string,
    leafName: string,
    path: string
  ): Promise<FacetFetchDescription> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.fetchDeepFacetParent(leafName, path);
  }

  async innerTryFetchDeepFacetParentWebSocket(
    innerName: string,
    leafName: string
  ): Promise<string> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.tryFetchDeepFacetParentWebSocket(leafName);
  }

  async scheduleInnerSet(
    innerName: string,
    delaySeconds: number,
    key: string,
    value: string
  ): Promise<string> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.scheduleSet(delaySeconds, key, value);
  }

  async insertInnerInterruptedFiber(
    innerName: string,
    id: string,
    name: string,
    snapshot?: { value?: string }
  ): Promise<Array<{ className: string; name: string }>> {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    await inner.insertInterruptedFiber(id, name, snapshot);
    await inner.armOwnFiberWake();
    return inner.getSelfPath();
  }

  async getInnerRecoveredFibers(innerName: string): Promise<
    Array<{
      id: string;
      name: string;
      snapshot: { value?: string } | null;
    }>
  > {
    const inner = await this.subAgent(InnerSubAgent, innerName);
    return inner.getRecoveredFibers();
  }

  /** Have the outer facet self-destruct. Used for destroy() coverage. */
  async selfDestruct(): Promise<void> {
    await this.destroy();
  }

  /** Spawn the inner without scheduling anything. */
  async spawnInner(innerName: string): Promise<void> {
    await this.subAgent(InnerSubAgent, innerName);
  }

  async deleteInner(innerName: string): Promise<void> {
    await this.deleteSubAgent(InnerSubAgent, innerName);
  }

  hasInner(innerName: string): boolean {
    return this.hasSubAgent(InnerSubAgent, innerName);
  }

  ping(): string {
    return "outer-pong";
  }
}

type FacetFetchDescription = {
  agentName: string;
  body: string;
  header: string | null;
  method: string;
  path: string;
  search: string;
};

async function describeFacetFetch(
  agentName: string,
  request: Request
): Promise<FacetFetchDescription> {
  const url = new URL(request.url);
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? ""
      : await request.text();
  return {
    agentName,
    body,
    header: request.headers.get("x-parent-agent-test"),
    method: request.method,
    path: url.pathname,
    search: url.search
  };
}

export class LeafSubAgent extends Agent {
  async callFacetParentPing(): Promise<string> {
    const parent = await this.parentAgent(InnerSubAgent);
    return parent.innerPing();
  }

  async fetchFacetParent(path: string): Promise<FacetFetchDescription> {
    const parent = await this.parentAgent(InnerSubAgent);
    const response = await parent.fetch(`https://example.com${path}`, {
      body: "hello from leaf",
      headers: { "x-parent-agent-test": "yes" },
      method: "POST"
    });
    return (await response.json()) as FacetFetchDescription;
  }

  async tryFetchFacetParentWebSocket(): Promise<string> {
    try {
      const parent = await this.parentAgent(InnerSubAgent);
      await parent.fetch("https://example.com/ws-from-leaf", {
        headers: { Upgrade: "websocket" }
      });
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
}

// ── SubAgent: Callback streaming ─────────────────────────────────
// A SubAgent that accepts an RpcTarget callback and calls it
// multiple times to simulate streaming.

export class CallbackSubAgent extends Agent {
  onStart() {
    this.sql`
      CREATE TABLE IF NOT EXISTS log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message TEXT NOT NULL
      )
    `;
  }

  /** Simulate streaming: sends chunks to the callback, stores the result. */
  async streamToCallback(
    chunks: string[],
    callback: { onChunk(text: string): void; onDone(full: string): void }
  ): Promise<void> {
    let accumulated = "";
    for (const chunk of chunks) {
      accumulated += chunk;
      await callback.onChunk(accumulated);
    }
    // Store the final result in this sub-agent's isolated storage
    this.sql`INSERT INTO log (message) VALUES (${accumulated})`;
    await callback.onDone(accumulated);
  }

  /** Get all logged messages. */
  getLog(): string[] {
    return this.sql<{ message: string }>`
      SELECT message FROM log ORDER BY id
    `.map((r) => r.message);
  }
}

// Not exported from worker.ts → not in ctx.exports.
// Used to test the missing-export error guard.
class UnexportedSubAgent extends Agent {
  ping(): string {
    return "unreachable";
  }
}

// ── SubAgent: Broadcast/state regression cases ─────────────────────
// Exercises broadcast paths on facets. Startup protocol broadcasts are
// suppressed during bootstrap to avoid parent-owned WebSocket handles,
// but normal facet broadcasts after bootstrap must still reach the
// facet's own WebSocket clients.

type BroadcastState = { count: number; lastMsg: string };

export class BroadcastSubAgent extends Agent<Cloudflare.Env, BroadcastState> {
  initialState: BroadcastState = { count: 0, lastMsg: "" };

  /** Ids of the connections this facet was told closed, in order. */
  readonly closedIds: string[] = [];

  /**
   * A socket that connects with `?hello=1` is broadcast to as soon as its
   * connect is taken in: from `onConnect`.
   */
  onConnect(_connection: Connection, ctx: { request: Request }): void {
    if (new URL(ctx.request.url).searchParams.get("hello") === "1") {
      this.broadcast(JSON.stringify({ type: "connect-broadcast" }));
    }
  }

  /**
   * A socket that connects with `?early=1` is broadcast to before this
   * sub-agent has taken its connect in: while its tags are read.
   */
  getConnectionTags(
    _connection: Connection,
    ctx: { request: Request }
  ): string[] {
    if (new URL(ctx.request.url).searchParams.get("early") === "1") {
      this.broadcast(JSON.stringify({ type: "early-broadcast" }));
    }
    return [];
  }

  onClose(connection: Connection): void {
    this.closedIds.push(connection.id);
  }

  closedConnectionIds(): string[] {
    return this.closedIds;
  }

  /** Calls `this.broadcast(...)` directly from a facet RPC. */
  tryBroadcast(msg: string): string {
    try {
      this.broadcast(msg);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Relays a child broadcast from a fresh RPC context with no frame bridge. */
  async relayBroadcastFromFreshContext(message: string): Promise<void> {
    await this._cf_broadcastToSubAgent(this.selfPath, message);
  }

  /**
   * Calls `this.setState(...)` from a facet RPC. `setState` drives
   * `_broadcastProtocol()` internally, so this exercises facet state
   * sync after bootstrap.
   */
  trySetState(count: number, msg: string): string {
    try {
      this.setState({ count, lastMsg: msg });
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  getCount(): number {
    return this.state.count;
  }

  getLastMsg(): string {
    return this.state.lastMsg;
  }

  /**
   * Returns the ids of the connections this facet sees via
   * `this.getConnections()`. A facet must only ever see its own (virtual)
   * sub-agent connections — never the ROOT DO's direct connections. Touching
   * the root's hibernatable WebSockets from a facet's I/O context throws
   * "Cannot perform I/O on behalf of a different Durable Object (Native)" in
   * production. See issue #1677.
   */
  connectionIds(): string[] {
    return [...this.getConnections()].map((connection) => connection.id);
  }

  /** Count of connections visible to this facet (see `connectionIds`). */
  connectionCount(): number {
    return [...this.getConnections()].length;
  }

  /** Resolve a connection by id through the facet's `getConnection()`. */
  hasConnection(id: string): boolean {
    return this.getConnection(id) !== undefined;
  }

  /**
   * A dummy onStart observation: the base Agent's wrapped `onStart`
   * calls `broadcastMcpServers()` before the user's `onStart` runs.
   * If the `_isFacet` flag isn't set in time, that call would throw
   * when the facet's first init fires. Reaching this method at all
   * proves init completed cleanly.
   */
  initializedOk(): boolean {
    return true;
  }
}

export class CustomBoundSubAgentParent extends Agent {
  async getOwnName(): Promise<string> {
    return this.name;
  }

  async subAgentCallParentName(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.callCustomBoundParentName();
  }
}

// ── Parent Agent that manages sub-agents ────────────────────────────

class DelayedForwardingSubAgentBridge extends RpcTarget {
  constructor(
    private readonly connectionId: string,
    private readonly delayedMessage: string | undefined,
    private readonly sendToConnection: (
      connectionId: string,
      message: string | ArrayBuffer | ArrayBufferView
    ) => Promise<void>
  ) {
    super();
  }

  async send(message: string | ArrayBuffer | ArrayBufferView): Promise<void> {
    if (message === this.delayedMessage) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await this.sendToConnection(this.connectionId, message);
  }
}

/** A sub-agent that fails to empty itself when it is deleted. */
export class UnemptiableSubAgent extends CounterSubAgent {
  override async _cf_emptyFacetStorage(): Promise<void> {
    throw new Error("cannot empty");
  }
}

export class TestSubAgentParent extends Agent {
  /**
   * Hold the `nth` facet init call from now on for `ms`, as a slow facet
   * start does to one forwarded frame (F11).
   */
  delayFacetInitForTest(nth: number, ms: number): void {
    const host = this as unknown as {
      _runFacetInitInvocation<T>(body: () => Promise<T>): Promise<T>;
    };
    const original = host._runFacetInitInvocation.bind(this);
    let calls = 0;
    host._runFacetInitInvocation = async <T>(
      body: () => Promise<T>
    ): Promise<T> => {
      calls++;
      if (calls === nth) {
        await new Promise((resolve) => setTimeout(resolve, ms));
      }
      return original(body);
    };
  }

  private _subAgentClosesHandled = 0;

  /** Sub-agent socket closes the root has finished handling. */
  subAgentClosesHandledForTest(): number {
    return this._subAgentClosesHandled;
  }

  constructor(...args: ConstructorParameters<typeof Agent>) {
    probeWrites(args[0], "PARENT");
    super(...args);
    // PROBE: every internal method of the root that something calls.
    {
      const seen = new Set<string>();
      for (
        let proto: object | null = Object.getPrototypeOf(this);
        proto && proto !== Object.prototype;
        proto = Object.getPrototypeOf(proto)
      ) {
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (!name.startsWith("_cf_") || seen.has(name)) continue;
          seen.add(name);
          const self = this as unknown as Record<string, unknown>;
          const original = self[name];
          if (typeof original !== "function") continue;
          self[name] = (...given: unknown[]) => {
            PROBE.push(`PARENT CALLED ${name}`);
            return (original as (...a: unknown[]) => unknown).apply(
              this,
              given
            );
          };
        }
      }
    }
    // SAFETY: the fixture counts the root's handling of sub-agent closes.
    const host = this as unknown as {
      _cf_forwardSubAgentWebSocketClose(...args: unknown[]): Promise<boolean>;
    };
    const forward = host._cf_forwardSubAgentWebSocketClose.bind(this);
    host._cf_forwardSubAgentWebSocketClose = async (...args: unknown[]) => {
      try {
        return await forward(...args);
      } finally {
        this._subAgentClosesHandled += 1;
      }
    };
  }

  private _fiberWakeRouteFailuresRemaining = 0;
  private _rootResolutionFailuresRemaining = 0;
  private _subAgentBroadcastFailuresRemaining = 0;

  override async _cf_routeLifecycle(
    target: Parameters<Agent["_cf_routeLifecycle"]>[0],
    envelope: Parameters<Agent["_cf_routeLifecycle"]>[1]
  ): Promise<unknown> {
    if (
      this._fiberWakeRouteFailuresRemaining > 0 &&
      envelope.capability === "cf:facet-wake" &&
      (envelope.payload as { type?: string }).type === "arm"
    ) {
      this._fiberWakeRouteFailuresRemaining -= 1;
      throw new Error("simulated fiber wake route failure");
    }
    return super._cf_routeLifecycle(target, envelope);
  }

  async subAgentStartTwoFibersFirstWakeFails(
    subAgentName: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    this._fiberWakeRouteFailuresRemaining = 1;
    return child.startTwoFibersFirstWakeFails();
  }

  failNextRootResolution(): void {
    this._rootResolutionFailuresRemaining += 1;
  }

  /** The next root-side send or state write from a facet, held. */
  private _connectionOperationHold:
    | {
        kind: "send" | "setState";
        marker: string;
        held: boolean;
        release: () => void;
        released: Promise<void>;
      }
    | undefined;
  /** The facet socket states the root has applied, in order. */
  private _appliedConnectionStates: unknown[] = [];

  /**
   * Hold the next facet `kind` operation that carries `marker` at the root
   * until released. Other operations (a connect's own state write) pass.
   */
  holdNextConnectionOperationForTest(
    kind: "send" | "setState",
    marker: string
  ): void {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this._connectionOperationHold = {
      kind,
      marker,
      held: false,
      release,
      released
    };
  }

  isConnectionOperationHeldForTest(): boolean {
    return this._connectionOperationHold?.held ?? false;
  }

  releaseConnectionOperationForTest(): void {
    this._connectionOperationHold?.release();
    this._connectionOperationHold = undefined;
  }

  appliedConnectionStatesForTest(): unknown[] {
    return this._appliedConnectionStates;
  }

  private async _waitForConnectionOperationHold(
    kind: "send" | "setState",
    payload: unknown
  ): Promise<void> {
    const hold = this._connectionOperationHold;
    if (!hold || hold.kind !== kind || hold.held) return;
    const text =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    if (!text?.includes(hold.marker)) return;
    hold.held = true;
    await hold.released;
  }

  override async _cf_setSubAgentConnectionState(
    ...args: Parameters<Agent["_cf_setSubAgentConnectionState"]>
  ): Promise<unknown> {
    await this._waitForConnectionOperationHold("setState", args[1]);
    const forwarded = await super._cf_setSubAgentConnectionState(...args);
    // The socket's state after the write, in the order the root applied
    // them; nothing when no socket took it.
    if (forwarded !== null) this._appliedConnectionStates.push(forwarded);
    return forwarded;
  }

  /** Forwards one frame through a deliberately slow live bridge. */
  async forwardLiveThenDetachedMessages(
    childName: string,
    liveMessage: string,
    detachedMessage: string
  ): Promise<void> {
    const [meta] = await this._cf_subAgentConnectionMetas([
      ...this.selfPath,
      { className: SlowReplySubAgent.name, name: childName }
    ]);
    if (!meta) {
      throw new Error(
        "TestSubAgentParent.forwardLiveThenDetachedMessages requires a child WebSocket"
      );
    }

    const sendToConnection = (
      connectionId: string,
      message: string | ArrayBuffer | ArrayBufferView
    ) => this._cf_sendToSubAgentConnection(connectionId, message);
    const operationBridge = new DelayedForwardingSubAgentBridge(
      meta.id,
      liveMessage,
      sendToConnection
    );
    const replyBridge = new DelayedForwardingSubAgentBridge(
      meta.id,
      undefined,
      sendToConnection
    );
    const child = await this.subAgent(SlowReplySubAgent, childName);
    // SAFETY: SubAgentStub omits Agent's internal forwarding method, while this
    // fixture supplies the same message, metadata, and RpcTarget bridge shape.
    await (
      child as unknown as {
        _cf_handleSubAgentWebSocketMessage(
          message: string,
          bridge: DelayedForwardingSubAgentBridge,
          connectionMeta: typeof meta,
          reply: DelayedForwardingSubAgentBridge
        ): Promise<void>;
      }
    )._cf_handleSubAgentWebSocketMessage(
      JSON.stringify({
        args: [liveMessage, detachedMessage],
        id: crypto.randomUUID(),
        method: "sendLiveThenDetachedMessages",
        type: MessageType.RPC
      }),
      operationBridge,
      meta,
      replyBridge
    );
  }

  failNextSubAgentBroadcast(): void {
    this._subAgentBroadcastFailuresRemaining += 1;
  }

  private _subAgentBroadcastCalls = 0;
  private _subAgentConnectionSendCalls = 0;
  private _startsInThisInstance = 0;

  onStart(): void {
    this._startsInThisInstance += 1;
  }

  /** Read without an RPC so the probe itself cannot start the agent. */
  get startsInThisInstance(): number {
    return this._startsInThisInstance;
  }

  subAgentBroadcastCallCount(): number {
    return this._subAgentBroadcastCalls;
  }

  /** Root calls a sub-agent has made to send on one of its connections. */
  subAgentConnectionSendCallCount(): number {
    return this._subAgentConnectionSendCalls;
  }

  override async _cf_sendToSubAgentConnection(
    connectionId: string,
    message: string | ArrayBuffer | ArrayBufferView,
    ownerPath?: ReadonlyArray<AgentPathStep>
  ): Promise<void> {
    this._subAgentConnectionSendCalls += 1;
    await this._waitForConnectionOperationHold("send", message);
    await super._cf_sendToSubAgentConnection(connectionId, message, ownerPath);
  }

  override async _cf_sendManyToSubAgentConnection(
    connectionId: string,
    messages: ReadonlyArray<string | ArrayBuffer | ArrayBufferView>,
    ownerPath?: ReadonlyArray<AgentPathStep>
  ): Promise<void> {
    this._subAgentConnectionSendCalls += 1;
    await this._waitForConnectionOperationHold("send", messages);
    await super._cf_sendManyToSubAgentConnection(
      connectionId,
      messages,
      ownerPath
    );
  }

  async broadcastFromSubAgentDetached(
    childName: string,
    messages: string[]
  ): Promise<void> {
    const child = await this.subAgent(SlowReplySubAgent, childName);
    await child.broadcastDetached(messages);
  }

  abortSlowReplySubAgent(childName: string): void {
    this.abortSubAgent(SlowReplySubAgent, childName);
  }

  override async _cf_broadcastToSubAgent(
    ownerPath: ReadonlyArray<{ className: string; name: string }>,
    message: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): Promise<void> {
    this._subAgentBroadcastCalls += 1;
    if (this._subAgentBroadcastFailuresRemaining > 0) {
      this._subAgentBroadcastFailuresRemaining -= 1;
      throw new Error("TestSubAgentParent broadcast forwarding failed");
    }
    await super._cf_broadcastToSubAgent(ownerPath, message, without);
  }

  override async __unsafe_ensureInitialized(
    props?: Record<string, unknown>
  ): Promise<void> {
    if (this._rootResolutionFailuresRemaining > 0) {
      this._rootResolutionFailuresRemaining -= 1;
      throw new Error("TestSubAgentParent root resolution failed");
    }
    await super.__unsafe_ensureInitialized(props);
  }

  async delayedEchoFromParent(value: string): Promise<string> {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return `parent:${value}`;
  }

  async onMessage(
    connection: { send(message: string): void },
    message: string | ArrayBuffer
  ): Promise<void> {
    const text =
      typeof message === "string" ? message : new TextDecoder().decode(message);
    if (text !== "spawn-sub-agent") return;

    try {
      const result = await this.subAgentPing(`ws-${crypto.randomUUID()}`);
      connection.send(
        JSON.stringify({
          type: "sub-agent-result",
          ok: true,
          result
        })
      );
    } catch (error) {
      connection.send(
        JSON.stringify({
          type: "sub-agent-result",
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        })
      );
    }
  }

  /** Called by child facets via `parentAgent()` to verify the lookup works. */
  async getOwnName(): Promise<string> {
    return this.name;
  }

  /**
   * Exercises `parentAgent()` from a non-facet — a top-level agent
   * has no parent, so the helper must throw a clear error.
   */
  async tryParentAgent(): Promise<string> {
    try {
      await this.parentAgent(TestSubAgentParent);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  async subAgentCallParentName(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.callParentName();
  }

  async subAgentTryParentAgentWithWrongClass(
    subAgentName: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.tryParentAgentWithWrongClass();
  }

  async subAgentPing(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.ping();
  }

  async seedLegacyCounterSubAgentRegistry(subAgentName: string): Promise<void> {
    this.hasSubAgent("CounterSubAgent", subAgentName);
    this.sql`
      INSERT OR IGNORE INTO cf_agents_sub_agents (class, name, created_at)
      VALUES (${"CounterSubAgent"}, ${subAgentName}, ${Date.now()})
    `;
  }

  async subAgentJobsDuringTerminalReport(
    subAgentName: string
  ): Promise<string[]> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.jobsDuringTerminalReportForTest();
  }

  async subAgentWriteNamedStreams(subAgentName: string): Promise<unknown[][]> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.writeNamedStreamsForTest();
  }

  async subAgentRunNamedTasks(subAgentName: string): Promise<Array<unknown>> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.runNamedTasksForTest();
  }

  async subAgentRunLane(
    subAgentName: string
  ): Promise<Array<string | undefined>> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.runLaneForTest();
  }

  /**
   * Leave a Task run open in the facet, reset the facet, and start it again
   * through a stub kept from before, with no init call from this parent.
   */
  /**
   * Start a never-ending alarm run in a facet and, after its dispatch
   * budget passed, report the root's alarm: it must stay within 5 s, so a
   * reset of the tree is noticed in seconds (#2847).
   */
  async subAgentRootAlarmDuringLongRun(
    subAgentName: string
  ): Promise<{ status?: string; alarmIn: number | null }> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.startLongAlarmRunForTest();
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    const alarm = await this.ctx.storage.getAlarm();
    return {
      status: await child.runStatusForTest("long"),
      alarmIn: alarm === null ? null : alarm - Date.now()
    };
  }

  async subAgentHangingRunAfterKeptStubRestart(
    subAgentName: string
  ): Promise<string | undefined> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.startHangingRunForTest();
    const idName = await child.facetIdName();
    this.abortSubAgent(CounterSubAgent, subAgentName);
    const exports = this.ctx.exports as unknown as Record<
      string,
      DurableObjectClass & Pick<DurableObjectNamespace, "idFromName">
    >;
    const stub = this.ctx.facets.get(
      `CounterSubAgent\0${subAgentName}`,
      () => ({
        class: exports.CounterSubAgent,
        id: exports.TestSubAgentParent.idFromName(idName ?? subAgentName)
      })
    ) as unknown as {
      hangingRunAfterStartForTest(): Promise<string | undefined>;
    };
    return stub.hangingRunAfterStartForTest();
  }

  async subAgentDeliverThroughFlakySink(
    subAgentName: string
  ): Promise<{ status: string | undefined; attempts: number[] }> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.deliverThroughFlakySinkForTest();
  }

  async subAgentRunRememberTask(subAgentName: string): Promise<{
    status: string | undefined;
    seen: Array<{ local: unknown; rows: number }>;
    rowsAfter: number;
  }> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.runRememberForTest();
  }

  async subAgentIncrement(
    subAgentName: string,
    counterId: string
  ): Promise<number> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.increment(counterId);
  }

  /** The child wipes its storage; what a later subAgent() call leaves stored. */
  async subAgentNameAfterWipe(
    subAgentName: string
  ): Promise<string | undefined> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.wipeStorageForTest();
    const again = await this.subAgent(CounterSubAgent, subAgentName);
    return again.storedFacetNameForTest();
  }

  async subAgentIdentityWrites(subAgentName: string): Promise<number> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.identityWritesForTest();
  }

  async subAgentGet(subAgentName: string, counterId: string): Promise<number> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.get(counterId);
  }

  // ── this.dynamicAgents facade (the new public capability surface) ──

  async dynamicAgentsIncrement(
    subAgentName: string,
    counterId: string
  ): Promise<number> {
    const child = await this.dynamicAgents.get(CounterSubAgent, subAgentName);
    return child.increment(counterId);
  }

  dynamicAgentsHas(subAgentName: string): { facade: boolean; legacy: boolean } {
    return {
      facade: this.dynamicAgents.has(CounterSubAgent, subAgentName),
      legacy: this.hasSubAgent(CounterSubAgent, subAgentName)
    };
  }

  dynamicAgentsListNames(): { facade: string[]; legacy: string[] } {
    return {
      facade: this.dynamicAgents.list(CounterSubAgent).map((e) => e.name),
      legacy: this.listSubAgents(CounterSubAgent).map((e) => e.name)
    };
  }

  dynamicAgentsAbort(subAgentName: string): void {
    this.dynamicAgents.abort(
      CounterSubAgent,
      subAgentName,
      new Error("test abort")
    );
  }

  async dynamicAgentsDelete(subAgentName: string): Promise<void> {
    await this.dynamicAgents.delete(CounterSubAgent, subAgentName);
  }

  async subAgentAbort(subAgentName: string): Promise<void> {
    this.abortSubAgent(CounterSubAgent, subAgentName, new Error("test abort"));
  }

  async subAgentDelete(subAgentName: string): Promise<void> {
    await this.deleteSubAgent(CounterSubAgent, subAgentName);
  }

  /**
   * Deletes the child, recreates it under the same name, then forwards a
   * frame from the socket the delete closed, as a late event would. Returns
   * how many of those frames the replacement received.
   */
  async subAgentForwardStaleFrameToReplacement(
    subAgentName: string
  ): Promise<number> {
    const sockets = (
      this as unknown as {
        _webSockets: { getConnections(): Iterable<Connection> };
      }
    )._webSockets.getConnections();
    const connection = [...sockets].find((candidate) => {
      const outerUrl = this._unsafe_getConnectionFlag(
        candidate,
        "_cf_subAgentOuterUrl"
      );
      return (
        typeof outerUrl === "string" &&
        outerUrl.includes(`/sub/counter-sub-agent/${subAgentName}`)
      );
    });
    if (!connection) throw new Error("no socket for the sub-agent");

    await this.deleteSubAgent(CounterSubAgent, subAgentName);
    const replacement = await this.subAgent(CounterSubAgent, subAgentName);
    await (
      this as unknown as {
        _cf_forwardSubAgentWebSocketMessage(
          connection: Connection,
          message: WSMessage
        ): Promise<boolean>;
      }
    )._cf_forwardSubAgentWebSocketMessage(connection, STALE_FRAME_PROBE);
    return replacement.get(STALE_FRAME_PROBE);
  }

  async subAgentScheduleTimes(
    subAgentName: string
  ): Promise<Array<{ id: string; time: number }>> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.scheduleTimes();
  }

  /**
   * Initialise a sub-agent as a root in jurisdiction `jurisdiction` would,
   * and read back what it stored. Local runs have no jurisdictions.
   */
  async childRootJurisdictionForTest(
    subAgentName: string,
    jurisdiction: string
  ): Promise<string | undefined> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    const path = await child.getSelfPath();
    const identity =
      this.ctx.storage.sql
        .exec<{ identity_name: string | null }>(
          "SELECT identity_name FROM cf_agents_sub_agents WHERE name = ?",
          subAgentName
        )
        .toArray()[0]?.identity_name ?? subAgentName;
    await (
      child as unknown as {
        _cf_initAsFacet(
          name: string,
          parentPath: unknown,
          identityName: string,
          rootChannel: undefined,
          rootJurisdiction: string
        ): Promise<void>;
      }
    )._cf_initAsFacet(
      subAgentName,
      path.slice(0, -1),
      identity,
      undefined,
      jurisdiction
    );
    return child.storedRootJurisdictionForTest();
  }

  failNextAdoptsForTest(count: number): void {
    failingAdopts = count;
  }

  /** Fail the next hand-over, held open until `releaseFailingAdoptForTest`. */
  holdNextFailingAdoptForTest(): void {
    failingAdopts = 1;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    failingAdoptGate = { entered: false, thrown: false, release, released };
  }

  failingAdoptEnteredForTest(): boolean {
    return failingAdoptGate?.entered ?? false;
  }

  releaseFailingAdoptForTest(): void {
    failingAdoptGate?.release();
  }

  /** The held hand-over has failed back to this root. */
  failingAdoptThrownForTest(): boolean {
    const thrown = failingAdoptGate?.thrown ?? false;
    if (thrown) failingAdoptGate = undefined;
    return thrown;
  }

  dropRootJobForTest(id: string): void {
    this.sql`DELETE FROM cf_agents_jobs WHERE id = ${id}`;
  }

  /** Make the root's queue rows due, keeping their order. */
  async makeRootQueueDueForTest(): Promise<void> {
    this.sql`UPDATE cf_agents_jobs SET time = time - 120000
      WHERE capability = 'queue'`;
    await this.lifecycle.rearmAlarm();
  }

  rootJobPayload(id: string): unknown {
    const [row] = this.sql<{ payload: string | null }>`
      SELECT payload FROM cf_agents_jobs WHERE id = ${id}
    `;
    return row?.payload ? JSON.parse(row.payload) : undefined;
  }

  rootQueueTimes(): Array<{ id: string; time: number }> {
    return this.sql<{ id: string; time: number }>`
      SELECT id, time FROM cf_agents_jobs WHERE capability = 'queue'
    `;
  }

  /** Run the Scheduler's start again, as a root's next start does. */
  async restartSchedulerForTest(): Promise<void> {
    await (
      this as unknown as { scheduler: { onStart(): Promise<void> } }
    ).scheduler.onStart();
  }

  async subAgentScheduleDelayed(
    subAgentName: string,
    delaySeconds: number,
    value: string,
    options?: { idempotent?: boolean }
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.scheduleDelayedCallback(delaySeconds, value, options);
  }

  async subAgentQueue(subAgentName: string, value: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.queueCallback(value);
  }

  /**
   * Queue from a facet, park the item in the far future so the alarm cannot
   * run it, then delete the facet. Returns the root queue rows after each
   * step so a test can assert the deletion cleaned the routed item up.
   */
  async subAgentQueueRowIds(subAgentName: string): Promise<string[]> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.queueRowIds();
  }

  async subAgentDeclareLoggingSchedule(
    subAgentName: string,
    value: string
  ): Promise<string[]> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.declareLoggingSchedule(value);
  }

  /**
   * Leave a delayed schedule for a sub-agent in this root, due now, as the
   * previous release kept it.
   */
  async insertLegacyRootSchedule(
    subAgentName: string,
    id: string,
    value: string,
    delayMs = 0,
    callback = "scheduledCallback"
  ): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    const selfPath = await child.getSelfPath();
    this.sql`
      INSERT INTO cf_agents_jobs (id, capability, fn, time, payload)
      VALUES (${id}, 'scheduler', ${callback}, ${Date.now() + delayMs},
        ${JSON.stringify({
          payload: { value },
          type: "delayed",
          delayInSeconds: 1,
          owner_path: JSON.stringify(selfPath),
          owner_path_key: agentPathKey(selfPath)
        })})
    `;
    await this.lifecycle.rearmAlarm();
  }

  /**
   * Leave a queue item for a sub-agent in this root, due now, as the
   * previous release kept it.
   */
  async insertLegacyRootQueueItem(
    subAgentName: string,
    id: string,
    value: string,
    delayMs = 0
  ): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    const selfPath = await child.getSelfPath();
    this.sql`
      INSERT INTO cf_agents_jobs (id, capability, fn, time, payload)
      VALUES (${id}, 'queue', 'queuedCallback', ${Date.now() + delayMs},
        ${JSON.stringify({
          payload: { value },
          owner_path: JSON.stringify(selfPath),
          owner_path_key: agentPathKey(selfPath),
          push_id: "old"
        })})
    `;
    await this.lifecycle.rearmAlarm();
  }

  /** A job of another owner whose payload happens to name a sub-agent path. */
  async insertOtherOwnerJobNamingSubAgent(subAgentName: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    const selfPath = await child.getSelfPath();
    this.sql`
      INSERT INTO cf_agents_jobs (id, capability, fn, time, payload)
      VALUES ('other-owner-job', 'other-owner', 'run', ${Date.now() + 60_000},
        ${JSON.stringify({ owner_path_key: agentPathKey(selfPath) })})
    `;
  }

  otherOwnerJobCount(): number {
    return (
      this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_jobs
        WHERE capability = 'other-owner'
      `[0]?.count ?? 0
    );
  }

  async rootQueueRows(): Promise<
    Array<{ id: string; callback: string; ownerPath: string | null }>
  > {
    return this.sql<{
      id: string;
      callback: string;
      owner_path: string | null;
    }>`
      SELECT id,
             fn AS callback,
             json_extract(payload, '$.owner_path') AS owner_path
      FROM cf_agents_jobs
      WHERE capability = 'queue'
      ORDER BY time
    `.map((row) => ({
      id: row.id,
      callback: row.callback,
      ownerPath: row.owner_path
    }));
  }

  async subAgentScheduleInterval(
    subAgentName: string,
    intervalSeconds: number,
    value: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.scheduleIntervalCallback(intervalSeconds, value);
  }

  async subAgentScheduleCron(
    subAgentName: string,
    cronExpr: string,
    value: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.scheduleCronCallback(cronExpr, value);
  }

  async subAgentScheduleSelfCancellingCallback(
    subAgentName: string,
    delaySeconds: number,
    value: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.scheduleSelfCancellingCallback(delaySeconds, value);
  }

  async subAgentSelfDestruct(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    try {
      await child.selfDestruct();
      return "";
    } catch (e) {
      // The selfDestruct RPC frame is killed when ctx.facets.delete
      // aborts the facet's isolate, so the await may surface an
      // abort error. Either is acceptable — what matters is that the
      // teardown actually happened, asserted by the caller.
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * Queue a flaky item from the facet; once its first attempt failed and
   * the facet waits to retry, push the same id with the same payload.
   * Returns how many callback calls the facet logged once the queue drains.
   */
  async subAgentQueueReplacedDuringRetry(
    subAgentName: string
  ): Promise<number> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.queueRequeuingCallback("flaky-item", "same");
    const waitFor = async (done: () => Promise<boolean>) => {
      const deadline = Date.now() + 5_000;
      while (!(await done()) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    // Wait for the replacement's run, then for longer than the old item's
    // retry delay (300 ms), so a retry that wrongly survived has run too.
    await waitFor(
      async () => (await this.subAgentScheduleLog(subAgentName)).length >= 2
    );
    await waitFor(async () => (await child.queueRowIds()).length === 0);
    await new Promise((resolve) => setTimeout(resolve, 700));
    return (await this.subAgentScheduleLog(subAgentName)).length;
  }

  async subAgentScheduleFlaky(
    subAgentName: string,
    value: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.scheduleFlakyCallback(value);
  }

  /**
   * Let the platform alarm run the backdated schedule; once the facet's
   * first attempt has failed and it waits to retry, cancel the schedule from
   * the facet. Returns how many attempts the facet logged. A manual
   * `alarm()` here would race the platform alarm that any re-arm sets for
   * the overdue row, and both could run the first attempt.
   */
  /**
   * Make the schedule due and let the sub-agent run it; its first attempt
   * cancels it and fails. Returns how many attempts ran once a retry would
   * have had time to.
   */
  async runAlarmCancellingDuringRetry(
    subAgentName: string,
    _id: string
  ): Promise<number> {
    await this.lifecycle.rearmAlarm();
    const deadline = Date.now() + 5_000;
    while (
      (await this.subAgentScheduleLog(subAgentName)).length === 0 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // The retry would start within 300 ms; watch ten times that.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return (await this.subAgentScheduleLog(subAgentName)).length;
  }

  async subAgentCancelSchedule(
    subAgentName: string,
    id: string
  ): Promise<boolean> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.cancelOwnSchedule(id);
  }

  /** Try to cancel a schedule from a *different* sub-agent (sibling). */
  async subAgentCancelSiblingSchedule(
    subAgentName: string,
    siblingScheduleId: string
  ): Promise<boolean> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.cancelOwnSchedule(siblingScheduleId);
  }

  /**
   * Cancel by id from the top-level parent. With the owner-key
   * isolation, this should NEVER match a facet-owned row.
   */
  async parentCancelByIdNoFacet(id: string): Promise<boolean> {
    return this.cancelSchedule(id);
  }

  async parentGetScheduleById(
    id: string
  ): Promise<{ id: string; callback: string } | null> {
    const schedule = await this.getScheduleById(id);
    return schedule ? { id: schedule.id, callback: schedule.callback } : null;
  }

  async parentListSchedules(): Promise<string[]> {
    return (await this.listSchedules()).map((s) => s.id);
  }

  async subAgentScheduleLog(subAgentName: string): Promise<
    Array<{
      value: string;
      agentName: string;
      currentAgentName: string | null;
      parentClass: string;
      scheduleId: string;
      callback: string;
    }>
  > {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getScheduleLog();
  }

  async subAgentGetSchedule(
    subAgentName: string,
    id: string
  ): Promise<{ id: string; callback: string } | null> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    const schedule = await child.getOwnSchedule(id);
    return schedule ? { id: schedule.id, callback: schedule.callback } : null;
  }

  async subAgentGetSchedulesByType(
    subAgentName: string,
    type: "scheduled" | "delayed" | "cron" | "interval"
  ): Promise<string[]> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return (await child.getOwnSchedulesByType(type)).map(
      (schedule) => schedule.id
    );
  }

  async subAgentGetScheduleKeysByType(
    subAgentName: string,
    type: "scheduled" | "delayed" | "cron" | "interval"
  ): Promise<string[][]> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getOwnScheduleKeysByType(type);
  }

  async subAgentTrySyncGetSchedule(
    subAgentName: string,
    id: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.trySyncGetSchedule(id);
  }

  async subAgentTrySyncGetSchedules(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.trySyncGetSchedules();
  }

  async backdateSchedule(id: string): Promise<void> {
    await treeBackdateSchedule(this, id);
  }

  /** Drive a routed Task wake for a facet that is not in the registry. */
  async driveStaleRoutedTaskWake(runId: string): Promise<string> {
    const path = [
      { className: "TestSubAgentParent", name: this.name },
      { className: "CounterSubAgent", name: "gone-task-child" }
    ];
    const key = path
      .map((p) => `${p.className}:${encodeURIComponent(p.name)}`)
      .join("/");
    const job = {
      id: `task:${key}:${runId}`,
      fn: "wake",
      time: Date.now(),
      payload: { runId, owner_path: JSON.stringify(path), owner_path_key: key }
    } as unknown as Parameters<Tasks["onJob"]>[0]["job"];
    const outcome = await this.tasks.onJob({ job, attempt: 1 });
    return outcome === undefined ? "undefined" : JSON.stringify(outcome);
  }

  async forgetCounterSubAgentRegistry(subAgentName: string): Promise<void> {
    this.sql`
      DELETE FROM cf_agents_sub_agents
      WHERE class = ${"CounterSubAgent"} AND name = ${subAgentName}
    `;
  }

  /** Schedule rows across this root and its sub-agents. */
  async rootScheduleRows(): Promise<TreeScheduleRow[]> {
    return treeScheduleRows(this, true);
  }

  async subAgentRegistryRows(): Promise<
    Array<{ class: string; name: string }>
  > {
    return this.sql<{ class: string; name: string }>`
      SELECT class, name FROM cf_agents_sub_agents
      ORDER BY class, name
    `.map((row) => ({ class: row.class, name: row.name }));
  }

  /**
   * Install observability recorders on this top-level agent and on
   * a named CounterSubAgent facet. Used to verify that
   * `schedule:create` / `schedule:cancel` events fire on the facet
   * (not on the alarm-owning root).
   */
  async installRecordersOn(subAgentName: string): Promise<void> {
    this.installObservabilityRecorder();
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    child.installObservabilityRecorder();
  }

  installObservabilityRecorder(): void {
    this.sql`
      CREATE TABLE IF NOT EXISTS obs_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        agent TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        payload TEXT NOT NULL
      )
    `;
    this.observability = {
      emit: (event) => {
        this.sql`
          INSERT INTO obs_log (type, agent, agent_name, payload)
          VALUES (
            ${event.type},
            ${event.agent ?? ""},
            ${event.name ?? ""},
            ${JSON.stringify(event.payload)}
          )
        `;
      }
    };
  }

  getObservabilityLog(): Array<{
    type: string;
    agent: string;
    agentName: string;
    payload: { callback?: string; id?: string };
  }> {
    this.sql`
      CREATE TABLE IF NOT EXISTS obs_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        agent TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        payload TEXT NOT NULL
      )
    `;
    return this.sql<{
      type: string;
      agent: string;
      agent_name: string;
      payload: string;
    }>`
      SELECT type, agent, agent_name, payload FROM obs_log ORDER BY id
    `.map((row) => ({
      type: row.type,
      agent: row.agent,
      agentName: row.agent_name,
      payload: JSON.parse(row.payload) as { callback?: string; id?: string }
    }));
  }

  async subAgentObservabilityLog(subAgentName: string): Promise<
    Array<{
      type: string;
      agent: string;
      agentName: string;
      payload: { callback?: string; id?: string };
    }>
  > {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getObservabilityLog();
  }

  async subAgentIncrementMultiple(
    subAgentNames: string[],
    counterId: string
  ): Promise<number[]> {
    const results = await Promise.all(
      subAgentNames.map(async (n) => {
        const child = await this.subAgent(CounterSubAgent, n);
        return child.increment(counterId);
      })
    );
    return results;
  }

  // ── Name tests ────────────────────────────────────────────────

  async subAgentGetName(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getName();
  }

  async subAgentGetConstructorName(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getConstructorName();
  }

  // ── Error tests ───────────────────────────────────────────────

  async subAgentMissingExport(): Promise<{ error: string }> {
    try {
      await this.subAgent(UnexportedSubAgent, "should-fail");
      return { error: "" };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  async subAgentSameNameDifferentClass(
    name: string
  ): Promise<{ counterPing: string; callbackLog: string[] }> {
    const counter = await this.subAgent(CounterSubAgent, name);
    const callback = await this.subAgent(CallbackSubAgent, name);
    const counterPing = await counter.ping();
    const callbackLog = await callback.getLog();
    return { counterPing, callbackLog };
  }

  // ── Parent storage isolation tests ────────────────────────────

  async writeParentStorage(key: string, value: string): Promise<void> {
    this.sql`
      CREATE TABLE IF NOT EXISTS parent_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `;
    this.sql`
      INSERT OR REPLACE INTO parent_kv (key, value)
      VALUES (${key}, ${value})
    `;
  }

  async readParentStorage(key: string): Promise<string | null> {
    this.sql`
      CREATE TABLE IF NOT EXISTS parent_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `;
    const rows = this.sql<{ value: string }>`
      SELECT value FROM parent_kv WHERE key = ${key}
    `;
    return rows.length > 0 ? rows[0].value : null;
  }

  // ── Nested sub-agent tests ──────────────────────────────────────

  async nestedSetValue(
    outerName: string,
    innerName: string,
    key: string,
    value: string
  ): Promise<void> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    await outer.setInnerValue(innerName, key, value);
  }

  async nestedGetValue(
    outerName: string,
    innerName: string,
    key: string
  ): Promise<string | null> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.getInnerValue(innerName, key);
  }

  async nestedScheduleSet(
    outerName: string,
    innerName: string,
    delaySeconds: number,
    key: string,
    value: string
  ): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.scheduleInnerSet(innerName, delaySeconds, key, value);
  }

  /**
   * Start emptying an outer sub-agent, as a delete does just before it,
   * then ask it to make a new sub-agent. Returns that request's error.
   */
  async newSubAgentWhileEmptyingForTest(outerName: string): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    await (
      outer as unknown as {
        _cf_emptyFacetStorage(rootClassName: string): Promise<void>;
      }
    )._cf_emptyFacetStorage(this.constructor.name);
    try {
      await outer.setInnerValue("made-while-emptying", "key", "value");
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** Make an UnemptiableSubAgent, delete it, and report what remains. */
  async deleteUnemptiableForTest(
    childName: string
  ): Promise<{ deleted: boolean; listed: boolean }> {
    await (
      await this.subAgent(UnemptiableSubAgent, childName)
    ).increment("count");
    let deleted = true;
    try {
      await this.deleteSubAgent(UnemptiableSubAgent, childName);
    } catch {
      deleted = false;
    }
    return {
      deleted,
      listed: this.hasSubAgent(UnemptiableSubAgent, childName)
    };
  }

  async nestedDeleteOuter(outerName: string): Promise<void> {
    await this.deleteSubAgent(OuterSubAgent, outerName);
  }

  async nestedPing(outerName: string): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.ping();
  }

  /**
   * Drive the doubly-nested destroy() path: have the OUTER facet
   * self-destruct from the inside. Validates that schedules owned
   * by the inner descendant are cleaned up too.
   */
  async outerSelfDestruct(outerName: string): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    try {
      await outer.selfDestruct();
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  async ensureNested(outerName: string, innerName: string): Promise<void> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    await outer.spawnInner(innerName);
  }

  async nestedDeleteInner(outerName: string, innerName: string): Promise<void> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    await outer.deleteInner(innerName);
  }

  async nestedHasInner(outerName: string, innerName: string): Promise<boolean> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.hasInner(innerName);
  }

  async nestedSpawnWithFacetParentNamespaceHidden(
    outerName: string,
    innerName: string
  ): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.spawnInnerWithOwnNamespaceHelperHidden(innerName);
  }

  async insertNestedInterruptedFiber(
    outerName: string,
    innerName: string,
    id: string,
    name: string,
    snapshot?: { value?: string }
  ): Promise<void> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    const innerSelfPath = await outer.insertInnerInterruptedFiber(
      innerName,
      id,
      name,
      snapshot
    );
    await this.armFacetFiberWake(innerSelfPath);
  }

  async nestedRecoveredFibers(
    outerName: string,
    innerName: string
  ): Promise<
    Array<{
      id: string;
      name: string;
      snapshot: { value?: string } | null;
    }>
  > {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.getInnerRecoveredFibers(innerName);
  }

  // ── Scheduling guard tests ─────────────────────────────────────────

  async subAgentTrySchedule(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.trySchedule();
  }

  /** `keepAlive()` in `count` new sub-agents, one after the other, here. */
  async keepAliveInNewSubAgentsForTest(count: number): Promise<string[]> {
    const errors: string[] = [];
    for (let i = 0; i < count; i++) {
      errors.push(await this.subAgentTryKeepAlive(`ka-many-${i}`));
    }
    return errors;
  }

  /**
   * Start a sub-agent, let it call its root, then wait in it until it has
   * let go of the channel its root handed it.
   */
  async subAgentLetsGoOfRootChannelForTest(
    subAgentName: string
  ): Promise<{ held: boolean; released: boolean; after: string }> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.tryKeepAlive();
    const { held, released } = await child.rootChannelReleasedForTest();
    // Its next call to the root, made with no channel, still arrives.
    return { held, released, after: await child.tryKeepAlive() };
  }

  async subAgentTryKeepAlive(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.tryKeepAlive();
  }

  async subAgentTryKeepAliveWhile(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.tryKeepAliveWhile();
  }

  async subAgentTryKeepAliveWhileError(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.tryKeepAliveWhileError();
  }

  async subAgentAcquireHeldKeepAlive(subAgentName: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.acquireHeldKeepAlive();
  }

  async subAgentReleaseHeldKeepAlives(subAgentName: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    child.releaseHeldKeepAlives();
  }

  async subAgentArmOwnFiberWake(subAgentName: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.armOwnFiberWake();
  }

  getRootKeepAliveRefCount(): number {
    return this._keepAlive.holds;
  }

  async subAgentHoldFiber(
    subAgentName: string,
    value: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.holdFiber(value);
  }

  async subAgentHoldManagedFiber(
    subAgentName: string,
    value: string,
    key: string
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.holdManagedFiber(value, key);
  }

  async subAgentReleaseHeldFiber(subAgentName: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.releaseHeldFiber();
  }

  async subAgentManagedFiber(
    subAgentName: string,
    fiberId: string
  ): Promise<FiberInspection | null> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.inspectManagedFiber(fiberId);
  }

  async subAgentRunFiberWithFailingCleanup(
    subAgentName: string,
    value: string,
    failBody = false
  ): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.runFiberWithFailingCleanup(value, failBody);
  }

  /** A sub-agent's sub-agent: `outer` is this agent's, `inner` is its. */
  async nestedSeedReleasedStorage(
    outer: string,
    inner: string
  ): Promise<StorageShape> {
    return (await this.subAgent(OuterSubAgent, outer)).innerSeedReleasedStorage(
      inner
    );
  }

  async nestedEndIsolate(outer: string, inner: string): Promise<void> {
    await (await this.subAgent(OuterSubAgent, outer)).innerEndIsolate(inner);
  }

  async nestedStorageShape(
    outer: string,
    inner: string
  ): Promise<StorageShape> {
    return (await this.subAgent(OuterSubAgent, outer)).innerStorageShape(inner);
  }

  async nestedWorkIsWaiting(outer: string, inner: string): Promise<boolean> {
    if (await this.treeWorkIsWaiting()) return true;
    return (await this.subAgent(OuterSubAgent, outer)).innerWorkIsWaiting(
      inner
    );
  }

  async subAgentSeedReleasedStorage(name: string): Promise<StorageShape> {
    const child = await this.subAgent(CounterSubAgent, name);
    return child.seedReleasedStorageForTest();
  }

  async subAgentSeedReleasedTaskRuns(name: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, name);
    await child.seedReleasedTaskRunsForTest();
  }

  async subAgentTaskRuns(name: string): Promise<{
    columns: string[];
    runs: Record<string, string>;
    tables: string[];
  }> {
    const child = await this.subAgent(CounterSubAgent, name);
    return child.taskRunsForTest();
  }

  /** PROBE: one completed keyed fiber left in the child; then it ends. */
  async probeSeed(name: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, name);
    await child.seedReleasedStorageForTest();
    await child.probeKeepOnlyCompleted();
    PROBE.length = 0;
    await child.endIsolateForTest();
  }

  async probeFirstCall(name: string): Promise<string[]> {
    PROBE.push("--- the parent's call into the sub-agent");
    const child = await this.subAgent(CounterSubAgent, name);
    await child.probeKeyed("k-completed");
    await new Promise((resolve) => setTimeout(resolve, 50));
    return [...PROBE];
  }

  async subAgentEndIsolate(name: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, name);
    await child.endIsolateForTest();
  }

  async subAgentStorageShape(name: string): Promise<StorageShape> {
    const child = await this.subAgent(CounterSubAgent, name);
    return child.storageShapeForTest();
  }

  /**
   * Whether work is waiting here for a sub-agent: a sub-agent's wakes are
   * this root's (its alarm, and the facet wakes it holds that are due), so
   * the root says
   * what the sub-agent's own storage cannot: a plain fiber left for its
   * wake, for one.
   */
  async treeWorkIsWaiting(): Promise<boolean> {
    return (await alarmIsDue(this.ctx)) || this.dueFiberWakeCount() > 0;
  }

  async subAgentWorkIsWaiting(name: string): Promise<boolean> {
    if (await this.treeWorkIsWaiting()) return true;
    const child = await this.subAgent(CounterSubAgent, name);
    return child.workIsWaitingForTest();
  }

  /** Row counts of a sub-agent's old fiber tables that still exist. */
  async subAgentLegacyFiberTables(
    subAgentName: string
  ): Promise<Record<string, number>> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.legacyFiberTables();
  }

  async subAgentRunningFiberCount(subAgentName: string): Promise<number> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getRunningFiberCount();
  }

  async subAgentRecoveredFibers(subAgentName: string): Promise<
    Array<{
      id: string;
      name: string;
      snapshot: { value?: string } | null;
      createdAt: number;
    }>
  > {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getRecoveredFibers();
  }

  async insertSubAgentInterruptedFiber(
    subAgentName: string,
    id: string,
    name: string,
    snapshot?: { value?: string }
  ): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.insertInterruptedFiber(id, name, snapshot);
    await child.armOwnFiberWake();
  }

  async insertSubAgentInterruptedManagedFiber(
    subAgentName: string,
    id: string,
    name: string,
    snapshot?: { value?: string }
  ): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.insertInterruptedManagedFiber(id, name, snapshot);
    await child.armOwnFiberWake();
  }

  async armSubAgentFiberWakeOnly(subAgentName: string): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await this.armFacetFiberWake(await child.getSelfPath());
  }

  /**
   * Hold a facet wake for a path on this root, due now, as a root does for a
   * facet that reported a due job.
   */
  async armFacetFiberWake(
    selfPath: Array<{ className: string; name: string }>
  ): Promise<void> {
    await armFacetWake(
      this.lifecycle,
      { key: agentPathKey(selfPath) ?? "", data: JSON.stringify(selfPath) },
      Date.now()
    );
  }

  dueFiberWakeCount(): number {
    return (
      this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_jobs
        WHERE (capability LIKE 'cf:facet-wake%'
          OR (capability = 'tasks' AND payload LIKE '%owner_path_key%'))
          AND time <= ${Date.now()}
      `[0]?.count ?? 0
    );
  }

  /** Path keys of the facet wakes this root holds. */
  fiberWakeOwners(): string[] {
    return this.sql<{ payload: string }>`
      SELECT payload FROM cf_agents_jobs
      WHERE capability LIKE 'cf:facet-wake%'
        OR (capability = 'tasks' AND payload LIKE '%owner_path_key%')
      ORDER BY id
    `
      .map((row) => {
        const payload = JSON.parse(row.payload) as {
          key?: string;
          owner_path_key?: string;
        };
        return payload.key ?? payload.owner_path_key ?? "";
      })
      .filter((key, index, keys) => keys.indexOf(key) === index);
  }

  async insertSubAgentInterruptedFiberWithLegacyIndex(
    subAgentName: string,
    id: string,
    name: string,
    snapshot?: { value?: string }
  ): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.insertInterruptedFiber(id, name, snapshot);
    this.insertLegacyFacetRunIndexRow(await child.getSelfPath(), id);
  }

  /** Run the startup fiber recovery again, which carries old rows forward. */
  async restartFibers(): Promise<void> {
    await (
      this as unknown as { _recoverFibers(): Promise<void> }
    )._recoverFibers();
  }

  legacyFacetRunIndexExists(): boolean {
    return (
      this.sql`
        SELECT 1 FROM sqlite_master
        WHERE type = 'table' AND name = 'cf_agents_facet_runs'
      `.length > 0
    );
  }

  /** Insert the root-side facet fiber index an earlier release kept. */
  insertLegacyFacetRunIndexRow(
    selfPath: Array<{ className: string; name: string }>,
    runId: string
  ): void {
    storeAgentAsReleased(this.ctx.storage);
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_agents_facet_runs (
        owner_path TEXT NOT NULL,
        owner_path_key TEXT NOT NULL,
        run_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner_path_key, run_id)
      )
    `;
    const key = agentPathKey(selfPath) ?? "";
    this.sql`
      INSERT INTO cf_agents_facet_runs (owner_path, owner_path_key, run_id, created_at)
      VALUES (${JSON.stringify(selfPath)}, ${key}, ${runId}, ${Date.now()})
    `;
  }

  async subAgentTryCancelSchedule(subAgentName: string): Promise<string> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.tryCancelSchedule();
  }

  async subAgentInsertStaleHostJob(
    subAgentName: string,
    id: string,
    fn: string
  ): Promise<void> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    await child.insertStaleHostJob(id, fn);
  }

  async subAgentLocalJobIdsAfterRestart(
    subAgentName: string
  ): Promise<string[]> {
    this.abortSubAgent(CounterSubAgent, subAgentName);
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getLocalJobIds();
  }

  async subAgentTryScheduleAfterAbort(subAgentName: string): Promise<string> {
    // Create the sub-agent and let it be marked as a facet
    await this.subAgent(CounterSubAgent, subAgentName);

    // Abort the sub-agent (simulates hibernation — kills the instance)
    this.abortSubAgent(CounterSubAgent, subAgentName);

    // Re-access: the child restarts fresh. The _isFacet flag must
    // be restored from storage, not from the in-memory default.
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.trySchedule();
  }

  // ── Callback streaming tests ──────────────────────────────────────

  /**
   * Pass an RpcTarget callback to a sub-agent. The sub-agent calls
   * onChunk/onDone on the callback. The parent collects the chunks
   * and returns them.
   */

  async subAgentStreamViaCallback(
    subAgentName: string,
    chunks: string[]
  ): Promise<{ received: string[]; done: string }> {
    const child = await this.subAgent(CallbackSubAgent, subAgentName);

    const received: string[] = [];
    let doneText = "";

    class ChunkCollector extends RpcTarget {
      onChunk(text: string) {
        received.push(text);
      }
      onDone(full: string) {
        doneText = full;
      }
    }

    const collector = new ChunkCollector();
    await child.streamToCallback(chunks, collector);
    return { received, done: doneText };
  }

  /** Verify the sub-agent persisted the streamed data in its own storage. */

  async subAgentGetStreamLog(subAgentName: string): Promise<string[]> {
    const child = await this.subAgent(CallbackSubAgent, subAgentName);
    return child.getLog();
  }

  // ── Broadcast / setState regression tests ────────────────────────

  async eventLogFacetPublish(child: string, data: string): Promise<number> {
    return (await this.subAgent(EventLogSubAgent, child)).publish(data);
  }

  async eventLogFacetRelayOlderRootState(
    child: string,
    connectionId: string
  ): Promise<boolean> {
    return (await this.subAgent(EventLogSubAgent, child)).relayOlderRootState(
      connectionId
    );
  }

  async eventLogFacetSetStateThenRelayOlder(
    child: string,
    connectionId: string,
    next: unknown,
    older: unknown
  ): Promise<unknown> {
    return (
      await this.subAgent(EventLogSubAgent, child)
    ).setStateThenRelayOlder(connectionId, next, older);
  }

  async eventLogFacetHead(
    child: string
  ): Promise<{ epoch: string; seq: number }> {
    return (await this.subAgent(EventLogSubAgent, child)).head();
  }

  async eventLogFacetRows(
    child: string
  ): Promise<{ seq_from: number; seq_to: number }[]> {
    return (await this.subAgent(EventLogSubAgent, child)).rows();
  }

  /** End this object (and its facets) as a crash would. */
  crashForTest(): void {
    this.ctx.abort("test crash");
  }

  /** The event logs each root socket is recorded as following, by id. */
  rootEventLogFlags(): Record<string, unknown> {
    const flags: Record<string, unknown> = {};
    // SAFETY: a test reads the root's own sockets, child-routed ones
    // included, which `getConnections()` leaves out.
    const webSockets = (
      this as unknown as {
        _webSockets: { getConnections(): Iterable<Connection> };
      }
    )._webSockets;
    for (const connection of webSockets.getConnections()) {
      flags[connection.id] =
        this._unsafe_getConnectionFlag(connection, "_cf_logs") ?? null;
    }
    return flags;
  }

  async eventLogFacetRehydrate(child: string): Promise<void> {
    await (await this.subAgent(EventLogSubAgent, child)).rehydrateConnections();
  }

  /** Whether the root's own SQLite has a stream block table (it must not). */
  rootHasStreamBlocks(): boolean {
    return (
      this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM sqlite_master WHERE name = 'cf_agents_stream_blocks'`
        )
        .toArray().length > 0
    );
  }

  async subAgentTryBroadcast(
    subAgentName: string,
    msg: string
  ): Promise<string> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    return child.tryBroadcast(msg);
  }

  async subAgentClosedConnectionIds(subAgentName: string): Promise<string[]> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    return child.closedConnectionIds();
  }

  async subAgentRelayBroadcastFromFreshContext(
    subAgentName: string,
    message: string
  ): Promise<void> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    await child.relayBroadcastFromFreshContext(message);
  }

  async subAgentTrySetState(
    subAgentName: string,
    count: number,
    msg: string
  ): Promise<{ error: string; persistedCount: number; persistedMsg: string }> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    const error = await child.trySetState(count, msg);
    const persistedCount = await child.getCount();
    const persistedMsg = await child.getLastMsg();
    return { error, persistedCount, persistedMsg };
  }

  async subAgentInitOk(subAgentName: string): Promise<boolean> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    return child.initializedOk();
  }

  /** Count of connections the ROOT itself sees (its own direct connections). */
  connectionCount(): number {
    return [...this.getConnections()].length;
  }

  /** Connection ids visible to a freshly-resolved facet child (issue #1677). */
  async subAgentConnectionIds(subAgentName: string): Promise<string[]> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    return child.connectionIds();
  }

  /** Connection count visible to a freshly-resolved facet child (#1677). */
  async subAgentConnectionCount(subAgentName: string): Promise<number> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    return child.connectionCount();
  }

  /** Whether a facet child resolves the ROOT's connection id (#1677). */
  async subAgentHasConnection(
    subAgentName: string,
    connectionId: string
  ): Promise<boolean> {
    const child = await this.subAgent(BroadcastSubAgent, subAgentName);
    return child.hasConnection(connectionId);
  }

  /** A connection id the ROOT currently sees, or null. */
  firstConnectionId(): string | null {
    const [connection] = [...this.getConnections()];
    return connection ? connection.id : null;
  }

  // ── parentPath / registry exposure for Phase-1 tests ──────────────

  async subAgentParentPath(
    subAgentName: string
  ): Promise<Array<{ className: string; name: string }>> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getParentPath();
  }

  async subAgentSelfPath(
    subAgentName: string
  ): Promise<Array<{ className: string; name: string }>> {
    const child = await this.subAgent(CounterSubAgent, subAgentName);
    return child.getSelfPath();
  }

  async subAgentNestedParentPath(
    outerName: string,
    innerName: string
  ): Promise<Array<{ className: string; name: string }>> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.getInnerParentPath(innerName);
  }

  async subAgentNestedTryParentAgentWithRoot(
    outerName: string,
    innerName: string
  ): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.innerTryParentAgentWithRoot(innerName);
  }

  // parentAgent() regression fixtures exposed from the root test parent.
  async subAgentNestedCallFacetParent(
    outerName: string,
    innerName: string
  ): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.innerCallFacetParentPing(innerName);
  }

  async subAgentNestedFetchFacetParent(
    outerName: string,
    innerName: string,
    path: string
  ): Promise<FacetFetchDescription> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.innerFetchFacetParent(innerName, path);
  }

  async subAgentNestedFetchFacetParentWithRequest(
    outerName: string,
    innerName: string,
    path: string
  ): Promise<FacetFetchDescription> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.innerFetchFacetParentWithRequest(innerName, path);
  }

  async subAgentDeepCallFacetParent(
    outerName: string,
    innerName: string,
    leafName: string
  ): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.innerCallDeepFacetParent(innerName, leafName);
  }

  async subAgentDeepFetchFacetParent(
    outerName: string,
    innerName: string,
    leafName: string,
    path: string
  ): Promise<FacetFetchDescription> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.innerFetchDeepFacetParent(innerName, leafName, path);
  }

  async subAgentDeepTryFetchFacetParentWebSocket(
    outerName: string,
    innerName: string,
    leafName: string
  ): Promise<string> {
    const outer = await this.subAgent(OuterSubAgent, outerName);
    return outer.innerTryFetchDeepFacetParentWebSocket(innerName, leafName);
  }

  has(className: string, name: string): boolean {
    return this.hasSubAgent(className, name);
  }

  list(
    className?: string
  ): Array<{ className: string; name: string; createdAt: number }> {
    return this.listSubAgents(className);
  }

  async subAgentWithNullChar(): Promise<string> {
    try {
      await this.subAgent(CounterSubAgent, "bad\0name");
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * Call deleteSubAgent for a child that was never spawned. This
   * exercises the idempotent-delete contract — the registry row is
   * missing and the facet store has nothing to remove, so the call
   * should succeed silently.
   */
  async deleteUnknownSubAgent(
    name: string
  ): Promise<{ error: string; has: boolean }> {
    try {
      await this.deleteSubAgent(CounterSubAgent, name);
      return { error: "", has: this.hasSubAgent(CounterSubAgent, name) };
    } catch (e) {
      return {
        error: e instanceof Error ? e.message : String(e),
        has: this.hasSubAgent(CounterSubAgent, name)
      };
    }
  }

  /**
   * Call deleteSubAgent twice for the same child. The second call
   * must not throw.
   */
  async doubleDeleteSubAgent(name: string): Promise<{ error: string }> {
    await this.subAgent(CounterSubAgent, name);
    await this.deleteSubAgent(CounterSubAgent, name);
    try {
      await this.deleteSubAgent(CounterSubAgent, name);
      return { error: "" };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * hasSubAgent / listSubAgents accept both a class constructor and
   * a CamelCase class name string. Exercise both forms.
   */
  async introspectByBothForms(name: string): Promise<{
    hasByCls: boolean;
    hasByStr: boolean;
    listByCls: number;
    listByStr: number;
  }> {
    await this.subAgent(CounterSubAgent, name);
    return {
      hasByCls: this.hasSubAgent(CounterSubAgent, name),
      hasByStr: this.hasSubAgent("CounterSubAgent", name),
      listByCls: this.listSubAgents(CounterSubAgent).length,
      listByStr: this.listSubAgents("CounterSubAgent").length
    };
  }
}

// ── Reserved class name tests ──────────────────────────────────────
// Any class whose kebab-cased name equals `"sub"` collides with the
// reserved URL separator. That's every class that kebab-cases to
// "sub": `Sub`, `SUB` (all-uppercase branch in camelCaseToKebabCase),
// `Sub_` (trailing-dash stripped), etc. Spawn-time guard must catch
// all of them, not just the titlecase spelling.

// eslint-disable-next-line @typescript-eslint/naming-convention
export class Sub extends Agent {
  ping(): string {
    return "reserved";
  }
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export class SUB extends Agent {
  ping(): string {
    return "reserved-upper";
  }
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export class Sub_ extends Agent {
  ping(): string {
    return "reserved-trailing-underscore";
  }
}

export class ReservedClassParent extends Agent {
  /** Return the error string rather than throwing so tests can assert on it. */
  async trySpawnReserved(): Promise<string> {
    try {
      await this.subAgent(Sub, "x");
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  async trySpawnReservedUpper(): Promise<string> {
    try {
      await this.subAgent(SUB, "x");
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  async trySpawnReservedTrailing(): Promise<string> {
    try {
      await this.subAgent(Sub_, "x");
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
}

// ── Parent with onBeforeSubAgent hook variants ───────────────────────
// Exercised by the routing tests to pin the three return shapes
// (void, Request, Response) the hook supports.

export class HookingSubAgentParent extends Agent {
  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS hook_counts (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS hook_mode (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    )`;
    this.sql`INSERT OR IGNORE INTO hook_mode (id, value) VALUES (1, 'allow')`;
    // Records the URL observed at `onBeforeSubAgent` — used to verify
    // that custom routing (`routeSubAgentRequest`) preserves query
    // params when `fromPath` is supplied.
    this.sql`CREATE TABLE IF NOT EXISTS last_url (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL
    )`;
  }

  private bump(key: string): void {
    this.sql`
      INSERT INTO hook_counts (key, value) VALUES (${key}, 1)
      ON CONFLICT(key) DO UPDATE SET value = value + 1
    `;
  }

  @callable()
  async setHookMode(
    mode:
      | "allow"
      | "deny-404"
      | "deny-401"
      | "deny-503"
      | "mutate"
      | "strict-registry"
  ): Promise<void> {
    this.sql`UPDATE hook_mode SET value = ${mode} WHERE id = 1`;
  }

  private currentMode(): string {
    const rows = this.sql<{ value: string }>`
      SELECT value FROM hook_mode WHERE id = 1
    `;
    return rows[0]?.value ?? "allow";
  }

  async hookCount(key: string): Promise<number> {
    const rows = this.sql<{ value: number }>`
      SELECT value FROM hook_counts WHERE key = ${key}
    `;
    return rows[0]?.value ?? 0;
  }

  override async onBeforeSubAgent(
    req: Request,
    child: { className: string; name: string }
  ): Promise<Request | Response | void> {
    this.bump("called");
    this.bump(`class:${child.className}`);
    // Record the URL so tests can assert on query-param preservation.
    this.sql`
      INSERT INTO last_url (id, url) VALUES (1, ${req.url})
      ON CONFLICT(id) DO UPDATE SET url = excluded.url
    `;

    const mode = this.currentMode();

    if (mode === "deny-404") {
      return new Response("not found", { status: 404 });
    }

    if (mode === "deny-401") {
      return new Response("unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer" }
      });
    }

    if (mode === "deny-503") {
      return new Response("unavailable", { status: 503 });
    }

    if (mode === "mutate") {
      // Inject a header and pass through.
      const headers = new Headers(req.headers);
      headers.set("x-hook-annotated", "yes");
      return new Request(req, { headers });
    }

    if (mode === "strict-registry") {
      // Only allow if the child is already registered. Exercises
      // `hasSubAgent` as a strict gate.
      if (!this.hasSubAgent(child.className, child.name)) {
        return new Response("child not pre-registered", { status: 404 });
      }
    }

    // allow: fall through, framework lazy-creates.
  }

  // Expose RPC so tests can pre-register children for strict-mode.
  async prespawn(name: string): Promise<void> {
    await this.subAgent(CounterSubAgent, name);
  }

  /** The URL observed at the most recent `onBeforeSubAgent` fire. */
  async lastObservedUrl(): Promise<string | null> {
    const rows = this.sql<{ url: string }>`
      SELECT url FROM last_url WHERE id = 1
    `;
    return rows[0]?.url ?? null;
  }
}

// ── Facet that rejects every child request ──────────────────────────
// Pins how a gate at a nested hop rejects a WebSocket the root already
// accepted.

export class DenyingSubAgent extends Agent {
  override async onBeforeSubAgent(): Promise<Response> {
    return new Response("forbidden", { status: 403 });
  }
}

// ── Root export-name fixtures ───────────────────────────────────────
//
// These root agents deliberately have class identifiers that differ
// from their export names. Sub-agent bootstrap still needs the root
// namespace to construct named facet ids, so these fixtures exercise
// the descriptive error path.

/** Class identifier `_UnboundParent`, exported as `TestUnboundParentAgent`. */
class _UnboundParent extends Agent {
  async tryToSpawn(name: string): Promise<string> {
    try {
      await this.subAgent(CounterSubAgent, name);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
}
export { _UnboundParent as TestUnboundParentAgent };

// Regression fixture for issues #1991 and #2055. The onMessage wrapper is
// intentional: frame-bound RPC replies must retain their originating bridge
// through middleware, while later connection operations route through the root.
export class SlowReplySubAgent extends Agent {
  onStart(): void {
    const handleMessage = this.onMessage.bind(this);
    this.onMessage = async (connection, message) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (message === "close-connection-during-live-frame") {
        connection.close(4001, "live-frame-close");
        return;
      }
      await handleMessage(connection, message);
    };
  }

  @callable()
  async slowEcho(value: string): Promise<string> {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return `slow:${value}`;
  }

  @callable()
  fastEcho(value: string): string {
    return `fast:${value}`;
  }

  @callable()
  async parentEcho(value: string): Promise<string> {
    const parent = await this.parentAgent(TestSubAgentParent);
    return await parent.delayedEchoFromParent(value);
  }

  /** Schedules a direct connection message after the current frame completes. */
  @callable()
  sendConnectionMessageAfterDelay(message: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendConnectionMessageAfterDelay requires an active connection"
      );
    }

    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        connection.send(message);
      })
    );
    return "scheduled";
  }

  /** Sends a direct connection message during the current frame. */
  @callable()
  sendConnectionMessageNow(message: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendConnectionMessageNow requires an active connection"
      );
    }

    connection.send(message);
    return "sent";
  }

  /** Sends several direct connection messages during the current frame. */
  @callable()
  sendConnectionMessagesNow(messages: string[]): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendConnectionMessagesNow requires an active connection"
      );
    }

    for (const message of messages) connection.send(message);
    return "sent";
  }

  /** Sends once in the live frame and once after that frame completes. */
  @callable()
  sendLiveThenDetachedMessages(
    liveMessage: string,
    detachedMessage: string
  ): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendLiveThenDetachedMessages requires an active connection"
      );
    }

    connection.send(liveMessage);
    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        connection.send(detachedMessage);
      })
    );
    return "scheduled";
  }

  /** Sends a detached buffer to exercise live bridge failure reporting. */
  @callable()
  sendDetachedConnectionMessageNow(): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendDetachedConnectionMessageNow requires an active connection"
      );
    }

    const message = new ArrayBuffer(1);
    structuredClone(message, { transfer: [message] });
    connection.send(message);
    return "sent";
  }

  /** Broadcasts during the current frame. */
  @callable()
  broadcastMessageNow(message: string): string {
    this.broadcast(message);
    return "broadcast";
  }

  /** Broadcasts and then sends directly, both during the current frame. */
  @callable()
  broadcastThenSendNow(broadcast: string, direct: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.broadcastThenSendNow requires an active connection"
      );
    }

    this.broadcast(broadcast);
    connection.send(direct);
    return "sent";
  }

  /**
   * A send whose root call is still in flight, then a broadcast and a send:
   * the broadcast and the second send both queue behind the first (#2055).
   */
  @callable()
  sendBroadcastSendNow(
    first: string,
    broadcast: string,
    direct: string
  ): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendBroadcastSendNow requires an active connection"
      );
    }

    connection.send(first);
    this.broadcast(broadcast);
    connection.send(direct);
    return "sent";
  }

  /** How many broadcasts {@link sendThenBroadcastToAll} has made. */
  broadcastsMade = 0;

  /**
   * A socket that connects with `?mark=1` is told how many of those
   * broadcasts had been made when this sub-agent took it in.
   */
  onConnect(connection: Connection, ctx: { request: Request }): void {
    if (new URL(ctx.request.url).searchParams.get("mark") === "1") {
      connection.send(`taken-in-at:${this.broadcastsMade}`);
    }
  }

  /**
   * A send to the caller, then `count` broadcasts to every socket: they
   * queue behind the send, one round trip through the root each.
   */
  @callable()
  sendThenBroadcastToAll(count: number, tag: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendThenBroadcastToAll requires an active connection"
      );
    }
    connection.send(`${tag}-first`);
    for (let i = 0; i < count; i++) {
      this.broadcastsMade = i + 1;
      this.broadcast(`${tag}-${i}`);
    }
    return "sent";
  }

  /**
   * A send, then `count` broadcasts that leave the caller out, then a send
   * to the caller: that send is not a broadcast's recipient's.
   */
  @callable()
  sendBroadcastsToOthersSendNow(
    count: number,
    tag: string,
    direct: string
  ): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendBroadcastsToOthersSendNow requires an active connection"
      );
    }
    connection.send(`${tag}-first`);
    for (let i = 0; i < count; i++) {
      this.broadcast(`${tag}-${i}`, [connection.id]);
    }
    connection.send(direct);
    return "sent";
  }

  /**
   * Two sends (the second waits in an open batch), a broadcast, then a
   * send that must not join the batch ahead of the broadcast (#2055).
   */
  @callable()
  sendTwiceBroadcastSendNow(
    first: string,
    second: string,
    broadcast: string,
    direct: string
  ): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendTwiceBroadcastSendNow requires an active connection"
      );
    }

    connection.send(first);
    connection.send(second);
    this.broadcast(broadcast);
    connection.send(direct);
    return "sent";
  }

  /** Broadcasts after the current frame completes, optionally skipping the caller. */
  @callable()
  broadcastMessagesAfterDelay(messages: string[], withoutSelf = false): string {
    const { connection } = getCurrentAgent();
    const without = withoutSelf && connection ? [connection.id] : undefined;
    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        for (const message of messages) this.broadcast(message, without);
      })
    );
    return "scheduled";
  }

  /** Broadcasts from a parent RPC, outside any client frame. */
  broadcastDetached(messages: string[]): void {
    for (const message of messages) this.broadcast(message);
  }

  /** Schedules consecutive messages after the current frame completes. */
  @callable()
  sendConnectionMessagesAfterDelay(messages: string[]): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendConnectionMessagesAfterDelay requires an active connection"
      );
    }

    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        for (const message of messages) connection.send(message);
      })
    );
    return "scheduled";
  }

  /** Schedules a connection state update after the current frame completes. */
  @callable()
  setConnectionMarkerAfterDelay(marker: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.setConnectionMarkerAfterDelay requires an active connection"
      );
    }

    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        connection.setState({ delayedMarker: marker });
      })
    );
    return "scheduled";
  }

  /** Updates connection state during the current frame. */
  @callable()
  setConnectionMarkerNow(marker: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.setConnectionMarkerNow requires an active connection"
      );
    }

    connection.setState({ delayedMarker: marker });
    return "set";
  }

  /** Schedules consecutive state updates after the current frame completes. */
  @callable()
  setConnectionMarkersAfterDelay(markers: string[]): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.setConnectionMarkersAfterDelay requires an active connection"
      );
    }

    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        for (const marker of markers) {
          connection.setState({ delayedMarker: marker });
        }
      })
    );
    return "scheduled";
  }

  /** Returns the marker persisted in the current connection state. */
  @callable()
  getConnectionMarker(): string | null {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.getConnectionMarker requires an active connection"
      );
    }

    const state = connection.state;
    if (
      typeof state !== "object" ||
      state === null ||
      !("delayedMarker" in state)
    ) {
      return null;
    }
    return typeof state.delayedMarker === "string" ? state.delayedMarker : null;
  }

  /** Schedules a message followed by close after the current frame completes. */
  @callable()
  sendThenCloseConnectionAfterDelay(
    message: string,
    code: number,
    reason: string
  ): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.sendThenCloseConnectionAfterDelay requires an active connection"
      );
    }

    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        connection.send(message);
        connection.close(code, reason);
      })
    );
    return "scheduled";
  }

  /** Closes the connection during the current frame. */
  @callable()
  closeConnectionNow(code: number, reason: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.closeConnectionNow requires an active connection"
      );
    }
    connection.close(code, reason);
    return "closing";
  }

  /** Schedules a connection close after the current frame completes. */
  @callable()
  closeConnectionAfterDelay(code: number, reason: string): string {
    const { connection } = getCurrentAgent();
    if (!connection) {
      throw new Error(
        "SlowReplySubAgent.closeConnectionAfterDelay requires an active connection"
      );
    }

    this.ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        connection.close(code, reason);
      })
    );
    return "scheduled";
  }

  /** A chunk over the frame limit, then more: nothing after the error. */
  @callable({ streaming: true })
  hugeStream(stream: StreamingResponse): void {
    stream.send("small");
    stream.send("x".repeat(33 * 1024 * 1024));
    stream.send("chunk after");
    stream.end("done");
  }

  @callable({ streaming: true })
  async slowStreamingEcho(
    stream: StreamingResponse,
    value: string
  ): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 150));
    stream.send(`slow-stream:${value}:chunk`);
    stream.end(`slow-stream:${value}:done`);
  }
}

/** Class identifier `_a`, exported as `TestMinifiedNameParentAgent`. */
class _a extends Agent {
  async tryToSpawn(name: string): Promise<string> {
    try {
      await this.subAgent(CounterSubAgent, name);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
}
export { _a as TestMinifiedNameParentAgent };

// ── Request-body forwarding probes (issue #2015) ─────────────────────
//
// `_cf_forwardToFacet` and `routeSubAgentRequest` used to materialise
// the whole forwarded body via `await req.arrayBuffer()` before
// dispatching. These fixtures let a test observe *when* the child sees
// the request relative to the client finishing its upload, which is
// what distinguishes streaming from buffering.
//
// The same handler backs a facet child (`BodyProbeSubAgent`) and a
// root Agent (`BodyProbeRootAgent`). The root is the control: it
// proves the *test harness* can stream a request body, so a hang on
// the facet path can be attributed to the forwarder rather than to
// the Vitest plugin.

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Probe endpoints:
 *   - `/probe/ignore`      — reply immediately, never touch the body.
 *   - `/probe/first-chunk` — read exactly one chunk, then reply.
 *   - `/probe/drain`       — read to completion, reply with size + digest.
 */
async function handleBodyProbe(
  agentName: string,
  request: Request
): Promise<Response> {
  const { pathname } = new URL(request.url);

  // Matched by suffix, not equality: a facet child sees the tail after
  // `/sub/{class}/{name}` (the forwarder rewrites the pathname), while a
  // root Agent sees the full `/agents/{class}/{name}/...` path. The same
  // handler has to serve both.
  if (pathname.endsWith("/probe/ignore")) {
    return Response.json({ agentName, probe: "ignore" });
  }

  if (pathname.endsWith("/probe/first-chunk")) {
    if (!request.body) {
      return Response.json({ agentName, chunk: null, probe: "first-chunk" });
    }
    const reader = request.body.getReader();
    try {
      const { done, value } = await reader.read();
      return Response.json({
        agentName,
        chunk: value ? new TextDecoder().decode(value) : null,
        done,
        probe: "first-chunk"
      });
    } finally {
      // Let go without draining — the point of this probe is that the
      // child can act on a prefix of a body the client hasn't finished
      // sending.
      reader.cancel().catch(() => {});
    }
  }

  if (pathname.endsWith("/probe/drain")) {
    const body = await request.arrayBuffer();
    return Response.json({
      agentName,
      bytes: body.byteLength,
      contentLength: request.headers.get("content-length"),
      probe: "drain",
      sha256: toHex(await crypto.subtle.digest("SHA-256", body))
    });
  }

  return Response.json(
    { agentName, path: pathname, probe: "unknown" },
    {
      status: 404
    }
  );
}

/** Facet-only child. Reached via `/sub/body-probe-sub-agent/{name}`. */
export class BodyProbeSubAgent extends Agent {
  override async onRequest(request: Request): Promise<Response> {
    return handleBodyProbe(this.name, request);
  }
}

/**
 * Root Agent running the identical handler — the canonical (non-facet)
 * control path from the issue's measurement table.
 */
export class BodyProbeRootAgent extends Agent {
  override async onRequest(request: Request): Promise<Response> {
    return handleBodyProbe(this.name, request);
  }
}

/** A schedule row anywhere in a sub-agent tree, with the path that holds it. */
type TreeScheduleRow = {
  id: string;
  callback: string;
  ownerPath: string | null;
  ownerPathKey: string | null;
  type: string;
  running: number;
};

/** Sub-agent classes the tree helpers walk into. */
function treeClasses(): Record<
  string,
  typeof CounterSubAgent | typeof InnerSubAgent | typeof OuterSubAgent
> {
  return { CounterSubAgent, InnerSubAgent, OuterSubAgent };
}

function registeredSubAgents(
  agent: Agent
): Array<{ class: string; name: string }> {
  try {
    return agent.sql<{ class: string; name: string }>`
      SELECT class, name FROM cf_agents_sub_agents ORDER BY class, name`;
  } catch {
    return [];
  }
}

/**
 * Every schedule row in `agent` and the sub-agents below it. Each sub-agent
 * keeps its own schedules, so a test reads the tree, not only the root.
 */
async function treeScheduleRows(
  agent: Agent,
  isRoot: boolean
): Promise<TreeScheduleRow[]> {
  const ownerPath = isRoot ? null : JSON.stringify(agent.selfPath);
  const ownerPathKey = isRoot ? null : (agentPathKey(agent.selfPath) ?? null);
  const rows: TreeScheduleRow[] = agent.sql<{
    id: string;
    callback: string;
    type: string;
    running: number;
  }>`
    SELECT id, fn AS callback, json_extract(payload, '$.type') AS type,
           COALESCE(running, 0) AS running
    FROM cf_agents_jobs WHERE capability = 'scheduler'
  `.map((row) => ({ ...row, ownerPath, ownerPathKey }));
  for (const child of registeredSubAgents(agent)) {
    const cls = treeClasses()[child.class];
    if (!cls) continue;
    const stub = (await agent.subAgent(
      cls as typeof CounterSubAgent,
      child.name
    )) as unknown as {
      treeScheduleRows(): Promise<TreeScheduleRow[]>;
    };
    rows.push(...(await stub.treeScheduleRows()));
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

/** Make schedule `id` due, wherever in the tree it lives. */
async function treeBackdateSchedule(agent: Agent, id: string): Promise<void> {
  const past = Date.now() - 1_000;
  const changed = agent.sql<{ id: string }>`
    UPDATE cf_agents_jobs SET time = ${past} WHERE id = ${id} RETURNING id`;
  if (changed.length > 0) await agent.lifecycle.rearmAlarm();
  for (const child of registeredSubAgents(agent)) {
    const cls = treeClasses()[child.class];
    if (!cls) continue;
    const stub = (await agent.subAgent(
      cls as typeof CounterSubAgent,
      child.name
    )) as unknown as {
      treeBackdateSchedule(id: string): Promise<void>;
    };
    await stub.treeBackdateSchedule(id);
  }
}
