import { subscribe } from "agents/observability";
import {
  subscribe as subscribeToChannel,
  unsubscribe as unsubscribeFromChannel
} from "node:diagnostics_channel";
import type { LanguageModel, ToolSet, UIMessage } from "ai";
import { SubmissionStatusQueue } from "../../submissions";
import { hasToolCall, Output, tool } from "ai";
import { action, skills, Think, type ThinkSession } from "../../think";
import { createSlowClientToolMockModel } from "./client-tools";
import {
  Agent,
  getCurrentAgent,
  __DO_NOT_USE_WILL_BREAK__agentContext as agentContext
} from "agents";
import type {
  Connection,
  AgentToolEventMessage,
  AgentToolLifecycleResult,
  AgentToolRunInfo,
  AgentToolRunInspection,
  AgentToolStoredChunk,
  RunAgentToolResult
} from "agents";
import type {
  StreamCallback,
  StreamableResult,
  ChatOptions,
  ChatResponseResult,
  SaveMessagesOptions,
  SaveMessagesResult,
  ChatErrorClassification,
  ChatRecoveryConfig,
  ChatRecoveryContext,
  ChatRecoveryExhaustedContext,
  ChatRecoveryOptions,
  ThinkSubmissionInspection,
  ThinkSubmissionStatus,
  SubmitMessagesResult,
  TurnResult,
  RunTurnWait,
  RunTurnOptions,
  MediaEvictionConfig,
  ThinkScheduledTask,
  ThinkScheduledTaskContext,
  ThinkScheduledTasks,
  TurnContext,
  TurnConfig,
  PrepareStepContext,
  StepConfig,
  ToolCallContext,
  ToolCallDecision,
  ToolCallResultContext,
  Action,
  ActionAuthorizationContext,
  ActionAuthorizationDecision,
  StepContext,
  ChunkContext,
  ActiveTurn,
  CancelSubmissionResult,
  ThinkModel
} from "../../think";
import type { MessengerContext } from "../../messengers";
import {
  CHAT_MESSAGE_TYPES,
  CHAT_RECOVERY_TASK_NAME,
  dispatchChatProtocol,
  sanitizeMessage,
  LiveReply,
  StreamAccumulator,
  recentChatTerminal,
  toolApprovalUpdate,
  toolResultUpdate,
  type ChatProtocolHost,
  REPLAY_CHUNK_BYTES,
  turnSignal
} from "agents/chat";
import { currentTurnCheckpoint } from "agents/chat";
import type {
  ClientToolSchema,
  ReplyStreams,
  ToolPartUpdate,
  TurnLane
} from "agents/chat";
import type { Schedule } from "agents";
import {
  declareSchedules,
  listDeclaredSchedules,
  sendDelivery,
  type DeclaredScheduleInfo
} from "agents/internal";
import {
  RECOVERED_REPLY_SINK,
  recoveredReplyId
} from "../../messengers/recovered-reply";
import type { Session } from "../../think";
import type { ContextConfig } from "agents/context";
import {
  DECISION_TASK,
  decisionIdOf,
  decisionRunId,
  EFFECT_TASK,
  effectKeyOf,
  effectRunId,
  recordedValue,
  migrateLegacyActionRecords,
  pendingDecisions,
  stableHash
} from "../../action-ledger";
import { z } from "zod";
import { PASS_JOB_ID } from "../../media-eviction";
import { WorkspaceFiles } from "../../workspace-files";
import type { TaskRecord } from "agents/internal";
import type { TaskJson } from "agents/tasks";

/** The agent's parent side of agent tools (an internal module). */
function agentToolsOf(agent: unknown): unknown {
  return (agent as { _agentTools: unknown })._agentTools;
}

/** The fiber run table of a release before fibers ran on Tasks. */
function createLegacyFiberTableForTest(storage: DurableObjectStorage): void {
  // As a release before the one schema record left the Agent: its version
  // under its own key, so the start's fiber import is still to run.
  const record = storage.kv.get<Record<string, number>>(
    "cf_agents:schema_versions"
  );
  if (record && " " in record) {
    delete record[" "];
    storage.kv.put("cf_agents:schema_versions", record);
  }
  storage.kv.put("cf_agents:schema_version", 14);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS cf_agents_runs (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, snapshot TEXT,
      created_at INTEGER NOT NULL, completed_at INTEGER, outcome TEXT,
      error_message TEXT, recovery_crashes INTEGER NOT NULL DEFAULT 0
    )
  `);
}

// ── Submission fixtures ─────────────────────────────────────────────

const SUBMISSION_DEFINITION = "__cf_think_submission";
const SUBMISSION_LANE = "submissions";
const PROGRESS_KEY = "__cf_progress";

/** The progress fields a submission's turn records. */
type SubmissionProgressForTest = {
  requestId?: string;
  streamId?: string;
  messagesAppliedAt?: number;
  resultStatus?: string;
  output?: unknown;
  messageId?: string;
};

function progressOf(record: TaskRecord): SubmissionProgressForTest {
  return (record.metadata?.[PROGRESS_KEY] ?? {}) as SubmissionProgressForTest;
}

/** A run's status as its submission reports it (a parked run is running). */
function submissionStatusOf(record: TaskRecord | undefined): string | null {
  if (!record) return null;
  return record.status === "pending" && record.waitReason === "park"
    ? "running"
    : record.status;
}

/** Submission runs, newest first. */
function submissionRecords(
  agent: Think,
  status?: TaskRecord["status"][]
): TaskRecord[] {
  return agent.tasks.peekList({
    definition: SUBMISSION_DEFINITION,
    ...(status && { status }),
    limit: 500
  });
}

/**
 * Write a submission the way a test needs it, as an earlier isolate would
 * have left it, without waking its run: it stays as written until the test
 * drains or recovers submissions.
 */
async function seedSubmissionForTest(
  agent: Think,
  storage: DurableObjectStorage,
  options: {
    submissionId: string;
    status: ThinkSubmissionStatus;
    messages?: unknown[] | null;
    metadata?: Record<string, unknown>;
    progress?: SubmissionProgressForTest;
    error?: string | null;
    createdAt?: number;
    startedAt?: number | null;
    settledAt?: number | null;
  }
): Promise<void> {
  // The harness-backed Think (`pnpm test:harness`): a submission is a
  // harness operation, and there is no way to write one in a given state.
  // One that has not started is submitted, and its wake is removed so it
  // stays `pending` until the test wakes it. The other states have to be
  // reached by a test that drives a submission there.
  const shell = agent as unknown as {
    harness?: {
      session(): {
        id: string;
        submit(
          messages: unknown[],
          options: Record<string, unknown>
        ): Promise<{ operationId: string }>;
      };
    };
  };
  if (shell.harness) {
    if (options.status !== "pending") {
      throw new Error(
        `a ${options.status} submission cannot be seeded on the harness-backed Think`
      );
    }
    // A submission the harness accepts has its own times and no progress
    // or error: a seed that asks for them needs the class's row.
    const unsupported = [
      options.createdAt !== undefined && "createdAt",
      options.startedAt != null && "startedAt",
      options.settledAt != null && "settledAt",
      options.error != null && "error",
      Object.keys(options.progress ?? {}).length > 0 && "progress"
    ].filter(Boolean);
    if (unsupported.length > 0) {
      throw new Error(
        `a pending submission cannot be seeded with ${unsupported.join(", ")} on the harness-backed Think`
      );
    }
    const session = shell.harness.session();
    await session.submit(options.messages ?? [], {
      operationId: options.submissionId,
      submission: true,
      ...(options.metadata !== undefined && { metadata: options.metadata })
    });
    // Its wake goes, so it stays pending. The run is named by the
    // operation's id (by the session and id pair before that).
    storage.sql.exec(
      "DELETE FROM cf_agents_jobs WHERE id IN (?, ?)",
      `task:${options.submissionId}`,
      `task:${JSON.stringify([session.id, options.submissionId])}`
    );
    return;
  }
  const now = options.createdAt ?? Date.now();
  await agent.tasks.importRun({
    runId: options.submissionId,
    definition: SUBMISSION_DEFINITION,
    status: options.status,
    attempt: options.status === "running" ? 1 : 0,
    ...(options.messages !== null && {
      input: { messages: options.messages ?? [] } as TaskJson
    }),
    metadata: {
      ...((options.metadata ?? {}) as Record<string, TaskJson>),
      [PROGRESS_KEY]: (options.progress ?? {}) as TaskJson
    },
    lane: SUBMISSION_LANE,
    ...(options.error != null && { error: options.error }),
    createdAt: now,
    ...(options.startedAt != null && { startedAt: options.startedAt }),
    ...(options.settledAt != null && { settledAt: options.settledAt })
  });
  storage.sql.exec(
    "DELETE FROM cf_agents_jobs WHERE id = ?",
    `task:${options.submissionId}`
  );
}

/** Merge `patch` into a seeded submission's progress. */
function patchSubmissionProgressForTest(
  agent: Think,
  submissionId: string,
  patch: SubmissionProgressForTest
): void {
  const updated = agent.tasks.updateMetadata(submissionId, (metadata) => ({
    ...metadata,
    [PROGRESS_KEY]: {
      ...((metadata[PROGRESS_KEY] ?? {}) as SubmissionProgressForTest),
      ...patch
    } as TaskJson
  }));
  if (!updated) throw new Error(`No submission ${submissionId}`);
}

/** The running submission whose turn has this request id. */
function runningSubmissionForRequest(agent: Think, requestId: string) {
  return submissionRecords(agent, ["running"]).find(
    (record) => (progressOf(record).requestId ?? record.runId) === requestId
  );
}

/** Wake the submission lane and wait until nothing in it is left to run. */
async function drainSubmissionInboxForTest(
  agent: Think,
  timeoutMs = 10_000
): Promise<void> {
  // A fresh start of Tasks: what is open gets its wake back.
  await (agent.tasks as unknown as { onStart(): Promise<void> }).onStart();
  const deadline = Date.now() + timeoutMs;
  // On the harness-backed Think a submission is a harness operation, not a
  // run of the class's definition: ask the agent which are still open.
  const onHarness = "harness" in agent;
  for (;;) {
    const open = onHarness
      ? await agent.listSubmissions({
          status: ["pending", "running"],
          limit: 100
        })
      : submissionRecords(agent, ["pending", "running"]).filter(
          (record) => record.waitReason !== "park"
        );
    if (open.length === 0) {
      // Let the last terminal report return.
      await new Promise((resolve) => setTimeout(resolve, 25));
      return;
    }
    if (Date.now() > deadline) {
      throw new Error("submissions did not drain in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Send one chat wire message through the real protocol dispatch, as a socket
 * would. `connection` only needs what the handler for that message reads.
 */
async function dispatchChatMessageForTest(
  agent: Think,
  connection: { id: string; send(message: string): void; readyState?: number },
  message: Record<string, unknown>
): Promise<void> {
  // SAFETY: tests reach the private protocol host; a fake connection carries
  // the id and send the handlers read.
  const host = (
    agent as unknown as { _chatProtocol: ChatProtocolHost<Connection> }
  )._chatProtocol;
  await dispatchChatProtocol(
    connection as unknown as Connection,
    JSON.stringify(message),
    host
  );
}

// ── Test result type ────────────────────────────────────────────

export type TestChatResult = {
  events: string[];
  done: boolean;
  error?: string;
  requestId?: string;
  interruptedCalls: number;
};

/** Shallow JSON object for DO RPC returns (`Record<string, unknown>` fails RPC typing). */
export type RpcJsonObject = Record<
  string,
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<string | number | boolean | null>
>;

/**
 * Leave an interrupted turn the way production leaves one. A chat turn
 * (`CHAT_FIBER_NAME:<requestId>`) is a chat-turn Task run whose closure died
 * with its isolate, plus the snapshot it stored; anything else is a fiber
 * row. A restart replays the run as Tasks does any unfinished run, and
 * {@link recoverInterruptedTurnsForTest} replays it at once.
 */
async function insertInterruptedTurnForTest(
  agent: Think,
  name: string,
  snapshot?: unknown,
  /** More checkpoint entries the interrupted run kept (an owed hook). */
  kept?: Record<string, unknown>
): Promise<void> {
  const prefix = `${Think.CHAT_FIBER_NAME}:`;
  if (!name.startsWith(prefix)) {
    createLegacyFiberTableForTest(
      (agent as unknown as { ctx: DurableObjectState }).ctx.storage
    );

    agent.sql`
      INSERT INTO cf_agents_runs (id, name, snapshot, created_at)
      VALUES (${`fiber-${crypto.randomUUID()}`}, ${name},
              ${snapshot ? JSON.stringify(snapshot) : null}, ${Date.now()})
    `;
    return;
  }
  const nonce = crypto.randomUUID();
  const runId = `chat_${nonce}`;
  const requestId = name.slice(prefix.length);
  // Make sure the Tasks tables exist before writing a row into them.
  await agent.tasks.get(runId);
  const entries = { ...(snapshot ? { snapshot } : {}), ...kept };
  const checkpoint =
    Object.keys(entries).length > 0 ? JSON.stringify(entries) : null;
  const now = Date.now();
  agent.sql`
    INSERT INTO cf_agents_task_runs
      (run_id, definition, input, status, metadata, idempotency_key, retain,
       attempt, next_at, cancel_requested, created_at, updated_at, checkpoint)
    VALUES
      (${runId}, ${Think.CHAT_FIBER_NAME},
       ${JSON.stringify({ requestId, continuation: false, nonce })}, 'pending',
       ${JSON.stringify({ requestId })}, NULL, 0, 0, ${now}, 0, ${now}, ${now},
       ${checkpoint})
  `;
}

/**
 * Replay what {@link insertInterruptedTurnForTest} left, as a wake does: each
 * unfinished chat-turn Task run runs again with no live closure, which hands
 * its turn to chat recovery, then the fiber scan recovers fiber rows.
 */
async function recoverInterruptedTurnsForTest(agent: Think): Promise<void> {
  const runs = agent.sql<{
    run_id: string;
    input: string;
    metadata: string;
    checkpoint: string | null;
  }>`
    SELECT run_id, input, metadata, checkpoint FROM cf_agents_task_runs
    WHERE definition = ${Think.CHAT_FIBER_NAME} AND status = 'pending'
      AND json_extract(metadata, '$.callback') IS NULL
    ORDER BY created_at
  `;
  for (const run of runs) {
    // Accepted again under its id, so this invocation runs it; the
    // checkpoint it had goes back on the new row before the claim reads it.
    agent.sql`DELETE FROM cf_agents_task_runs WHERE run_id = ${run.run_id}`;
    if (run.checkpoint !== null) {
      // The new row gets the checkpoint as it is inserted, before the
      // attempt's claim reads it (a trigger cannot take parameters).
      agent.sql`
        CREATE TABLE IF NOT EXISTS cf_test_checkpoints (
          run_id TEXT PRIMARY KEY, checkpoint TEXT
        )
      `;
      agent.sql`
        INSERT OR REPLACE INTO cf_test_checkpoints VALUES (${run.run_id}, ${run.checkpoint})
      `;
      agent.sql`
        CREATE TRIGGER IF NOT EXISTS cf_test_restore_checkpoint
        AFTER INSERT ON cf_agents_task_runs
        BEGIN
          UPDATE cf_agents_task_runs SET checkpoint = (
            SELECT checkpoint FROM cf_test_checkpoints WHERE run_id = NEW.run_id
          )
          WHERE run_id = NEW.run_id
            AND NEW.run_id IN (SELECT run_id FROM cf_test_checkpoints);
        END
      `;
    }
    await agent.tasks.run(Think.CHAT_FIBER_NAME, JSON.parse(run.input), {
      runId: run.run_id,
      retain: false,
      metadata: JSON.parse(run.metadata),
      start: "now"
    });
    agent.sql`DROP TRIGGER IF EXISTS cf_test_restore_checkpoint`;
    agent.sql`DROP TABLE IF EXISTS cf_test_checkpoints`;
  }
  await (
    agent as unknown as { _recoverFibers(): Promise<void> }
  )._recoverFibers();
}

/**
 * The agent's non-terminal runs holding a scheduled recovery attempt for
 * `callback`, oldest first: a recovery Task run, or a replayed chat-turn run
 * whose `model-turn` step journaled the attempt it runs itself.
 */
/**
 * The attempt a turn's own run waits to dispatch: the result of the step
 * before its waiting backoff (`model-turn` for `backoff`, `continuation` for
 * `backoff-2`, `continuation-N` for `backoff-N+1`).
 */
function waitingRunAttemptsForTest(
  agent: Think
): Array<{ runId: string; callback: string; delay: number; at: number }> {
  return agent.sql<{
    runId: string;
    callback: string;
    delay: number;
    at: number;
  }>`
    SELECT r.run_id AS runId,
           json_extract(p.result, '$.callback') AS callback,
           json_extract(p.result, '$.delaySeconds') AS delay,
           p.updated_at AS at
    FROM cf_agents_task_runs r
    JOIN cf_agents_task_steps b
      ON b.run_id = r.run_id AND b.kind = 'sleep' AND b.state = 'waiting'
         AND b.step_name LIKE 'backoff%'
    JOIN cf_agents_task_steps p
      ON p.run_id = r.run_id AND p.step_name = CASE
        WHEN b.step_name = 'backoff' THEN 'model-turn'
        WHEN b.step_name = 'backoff-2' THEN 'continuation'
        ELSE 'continuation-' || (CAST(substr(b.step_name, 9) AS INTEGER) - 1)
      END
    WHERE r.status IN ('pending', 'running')
      AND json_extract(p.result, '$.callback') IS NOT NULL
    ORDER BY r.created_at ASC
  `;
}

function pendingRecoveryRunIds(agent: Think, callback: string): string[] {
  // A run started only for the attempt, or a recovery Task run an earlier
  // version enqueued.
  const tasks = agent.sql<{ run_id: string }>`
    SELECT run_id FROM cf_agents_task_runs
    WHERE definition IN (${CHAT_RECOVERY_TASK_NAME}, ${Think.CHAT_FIBER_NAME})
      AND status IN ('pending', 'running')
      AND json_extract(metadata, '$.callback') = ${callback}
    ORDER BY created_at ASC
  `.map((row) => row.run_id);
  const runs = waitingRunAttemptsForTest(agent)
    .filter((attempt) => attempt.callback === callback)
    .map((attempt) => attempt.runId);
  return [...tasks, ...runs];
}

/**
 * The schedule reason of each recovery attempt a turn's own run took, per
 * agent: the Task path keys only a first (`initial`) schedule, and tests read
 * that from the run's idempotency key.
 */
const turnAttemptReasons = new WeakMap<Think, string[]>();

/**
 * Whether `agent` is the harness-backed Think (`pnpm test:harness`). It has
 * no chat recovery engine: the harness retries an interrupted turn through
 * its own Tasks run, which no fixture holds.
 */
function isHarnessBackedForTest(agent: Think): boolean {
  return !("_turnQueue" in agent);
}

/**
 * A fixture that reads or drives state only the Think class keeps says so
 * on the harness-backed Think (`pnpm test:harness`), where an answer would
 * be made up: a test that needs it fails there, loudly.
 *
 * @throws On the harness-backed Think.
 */
function classStateOnlyForTest(agent: Think, helper: string): void {
  if (!isHarnessBackedForTest(agent)) return;
  throw new Error(
    `${helper}: reads state only the Think class keeps; the harness-backed Think has none to read`
  );
}

function trackTurnAttemptReasons(agent: Think): void {
  if (turnAttemptReasons.has(agent)) return;
  classStateOnlyForTest(agent, "trackTurnAttemptReasons");
  const reasons: string[] = [];
  turnAttemptReasons.set(agent, reasons);
  const engine = (
    agent as unknown as { _chatRecoveryEngine(): unknown }
  )._chatRecoveryEngine() as {
    scheduleRecovery(input: {
      reason?: string;
      into?: (attempt: unknown) => boolean;
    }): Promise<boolean>;
  };
  const schedule = engine.scheduleRecovery.bind(engine);
  engine.scheduleRecovery = (input) => {
    const into = input.into;
    return schedule(
      into
        ? {
            ...input,
            into: (attempt) => {
              const taken = into(attempt);
              if (taken) reasons.push(input.reason ?? "initial");
              return taken;
            }
          }
        : input
    );
  };
}

/** The storage key of the ids recovery hooks were given. */
const STORED_RECOVERY_IDS = "test:recovery-ids";
/** The storage key of the ids `onChatRecovery` was given. */
const STORED_RECOVERY_CALLS_IDS = "test:recovery-call-ids";

/** How long a held recovery attempt would wait by itself: never, in a test. */
const HELD_ATTEMPT_SECONDS = 3600;

/**
 * The recovery attempts a turn's own run took while they were held, per
 * agent, with the delay each was scheduled with.
 */
const heldAttempts = new WeakMap<
  Think,
  Array<{ callback: string; delaySeconds: number }>
>();

/**
 * Hold every recovery attempt a turn's own run takes from now on: its
 * backoff becomes an hour, so only the fixture that runs it
 * ({@link runRecoveryWorkForTest}) ends the wait. An attempt with no backoff
 * (a stall before the first chunk) otherwise runs by itself before a test
 * can look at it.
 */
function holdTurnAttemptsForTest(agent: Think): void {
  if (heldAttempts.has(agent)) return;
  classStateOnlyForTest(agent, "holdTurnAttemptsForTest");
  const held: Array<{ callback: string; delaySeconds: number }> = [];
  heldAttempts.set(agent, held);
  const engine = (
    agent as unknown as { _chatRecoveryEngine(): unknown }
  )._chatRecoveryEngine() as {
    scheduleRecovery(input: {
      into?: (attempt: { callback: string; delaySeconds: number }) => boolean;
    }): Promise<boolean>;
  };
  const schedule = engine.scheduleRecovery.bind(engine);
  engine.scheduleRecovery = (input) => {
    const into = input.into;
    return schedule(
      into
        ? {
            ...input,
            into: (attempt) => {
              const taken = into({
                ...attempt,
                delaySeconds: HELD_ATTEMPT_SECONDS
              });
              if (taken) {
                held.push({
                  callback: attempt.callback,
                  delaySeconds: attempt.delaySeconds
                });
              }
              return taken;
            }
          }
        : input
    );
  };
}

/** Wait until a run is recorded as waiting out an attempt of `callback`. */
async function waitForHeldAttemptForTest(
  agent: Think,
  callback: string
): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (pendingRecoveryRunIds(agent, callback).length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no run waits out a held ${callback} attempt`);
}

/**
 * The latest scheduled recovery attempt: a recovery Task run's, or one a
 * turn's run journaled. `keyed` is whether the Task would key it.
 */
function latestRecoveryAttemptForTest(
  agent: Think,
  pendingOnly = false
): { delay: number | null; keyed: boolean } | undefined {
  const task = agent.sql<{
    delay: number | null;
    key: string | null;
    at: number;
  }>`
    SELECT coalesce(json_extract(input, '$.attempt.delaySeconds'),
                    json_extract(input, '$.delaySeconds')) AS delay,
           idempotency_key AS key, created_at AS at
    FROM cf_agents_task_runs
    WHERE definition IN (${CHAT_RECOVERY_TASK_NAME}, ${Think.CHAT_FIBER_NAME})
      AND json_extract(metadata, '$.callback') IS NOT NULL
      AND (${pendingOnly ? 1 : 0} = 0 OR status = 'pending')
    ORDER BY created_at DESC
    LIMIT 1
  `[0];
  const inRun = (
    pendingOnly
      ? waitingRunAttemptsForTest(agent)
      : agent.sql<{ delay: number; at: number }>`
          SELECT json_extract(result, '$.delaySeconds') AS delay,
                 updated_at AS at
          FROM cf_agents_task_steps
          WHERE (step_name = 'model-turn' OR step_name LIKE 'continuation%')
            AND json_extract(result, '$.callback') IS NOT NULL
        `
  ).reduce<{ delay: number; at: number } | undefined>(
    (latest, row) => (!latest || row.at >= latest.at ? row : latest),
    undefined
  );
  if (!task && !inRun) return undefined;
  if (inRun && (!task || inRun.at >= task.at)) {
    return {
      delay: inRun.delay,
      keyed: turnAttemptReasons.get(agent)?.at(-1) === "initial"
    };
  }
  return { delay: task!.delay, keyed: task!.key != null };
}

function recoveryTransportCountsForTest(
  agent: Think,
  callback: string
): { tasks: number; schedules: number } {
  const scheduled = agent.sql<{ count: number }>`
    SELECT COUNT(*) AS count FROM cf_agents_jobs
    WHERE capability = 'scheduler' AND fn = ${callback}
  `;
  return {
    tasks: pendingRecoveryRunIds(agent, callback).length,
    schedules: scheduled[0]?.count ?? 0
  };
}

/**
 * Hold the wake of every recovery attempt scheduled from now on a day out,
 * so only the test runs it: the attempt's job (a scheduler row for its
 * callback, or the job of the chat turn's run that keeps the attempt, or
 * of a recovery Task run) is moved out as it is written.
 */
function holdRecoveryWakesForTest(agent: Think): void {
  const later = "(CAST(strftime('%s','now') AS INTEGER) + 86400) * 1000";
  const held = `((NEW.capability = 'scheduler' AND NEW.fn IN ('_chatRecoveryContinue', '_chatRecoveryRetry'))
      OR (NEW.id LIKE 'task:%' AND EXISTS (
        SELECT 1 FROM cf_agents_task_runs
        WHERE run_id = substr(NEW.id, 6)
          AND (definition IN ('${Think.CHAT_FIBER_NAME}', '${CHAT_RECOVERY_TASK_NAME}')
            OR json_extract(metadata, '$.callback') IN ('_chatRecoveryContinue', '_chatRecoveryRetry'))
      )))`;
  for (const [name, event] of [
    ["cf_test_hold_recovery_insert", "INSERT"],
    ["cf_test_hold_recovery_update", "UPDATE OF time"]
  ] as const) {
    (agent as unknown as { ctx: DurableObjectState }).ctx.storage.sql.exec(`
      CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON cf_agents_jobs
      WHEN ${held} AND NEW.time < ${later} - 60000
      BEGIN
        UPDATE cf_agents_jobs SET time = ${later} WHERE id = NEW.id;
      END
    `);
  }
}

/** Drop the hold {@link holdRecoveryWakesForTest} put on. */
function releaseRecoveryWakeHoldForTest(agent: Think): void {
  (agent as unknown as { ctx: DurableObjectState }).ctx.storage.sql.exec(
    "DROP TRIGGER IF EXISTS cf_test_hold_recovery_insert"
  );
  (agent as unknown as { ctx: DurableObjectState }).ctx.storage.sql.exec(
    "DROP TRIGGER IF EXISTS cf_test_hold_recovery_update"
  );
}

function recoveryWorkCountForTest(agent: Think, callback: string): number {
  const counts = recoveryTransportCountsForTest(agent, callback);
  return counts.tasks + counts.schedules;
}

async function runQueuedRecoveryTaskForTest(
  agent: Think,
  callback: "_chatRecoveryContinue" | "_chatRecoveryRetry"
): Promise<boolean> {
  const runId = pendingRecoveryRunIds(agent, callback)[0];
  if (!runId) return false;
  // A turn's own run that kept the attempt suspends in its backoff once the
  // turn's step has ended: wait for that, so the wake below is its own.
  for (let i = 0; i < 200; i++) {
    const [run] = agent.sql<{ status: string }>`
      SELECT status FROM cf_agents_task_runs WHERE run_id = ${runId}
    `;
    if (run?.status !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const past = Date.now() - 1_000;
  agent.sql`
    UPDATE cf_agents_task_runs
    SET next_at = ${past},
        input = CASE
          WHEN json_type(input, '$.attempt') = 'object'
            THEN json_set(input, '$.attempt.delaySeconds', 0)
          ELSE json_set(input, '$.delaySeconds', 0)
        END
    WHERE run_id = ${runId}
  `;
  agent.sql`
    UPDATE cf_agents_task_steps SET next_at = ${past}
    WHERE run_id = ${runId} AND kind = 'sleep'
  `;
  agent.sql`
    UPDATE cf_agents_jobs SET time = ${past}
    WHERE id = ${`task:${runId}`}
  `;
  await agent.alarm();
  return true;
}

/**
 * Resolve once no turn runs or waits. Think has a turn queue to ask. The
 * harness-backed Think (`pnpm test:harness`) has none: there a turn is an
 * operation of its session, so this waits until the session has none open.
 *
 * @throws If a turn is still open after ten seconds.
 */
async function waitForThinkIdleForTest(agent: Think): Promise<void> {
  const think = agent as unknown as {
    _turnQueue?: { waitForIdle(): Promise<void> };
    harness?: { session(): { pending(): Promise<unknown[]> } };
  };
  if (think._turnQueue) return think._turnQueue.waitForIdle();
  if (!think.harness) {
    // Neither a turn queue nor a harness to ask: say so, not "idle".
    throw new Error(
      "waitForThinkIdleForTest: this agent has no turn queue and no harness to ask whether a turn is open"
    );
  }
  const deadline = Date.now() + 10_000;
  while ((await think.harness.session().pending()).length > 0) {
    if (Date.now() > deadline) {
      throw new Error("a turn is still open on the harness-backed Think");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Wait until no task run has a step running: a recovered turn's run keeps
 * its next attempt once its step ends, and suspends in that attempt's
 * backoff.
 */
async function waitForRunStepsForTest(agent: Think): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const [row] = agent.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM cf_agents_task_steps s
      JOIN cf_agents_task_runs r ON r.run_id = s.run_id
      WHERE r.status = 'running' AND s.state = 'running'
    `;
    if ((row?.count ?? 0) === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Whether a `callback` recovery attempt is there to run. While an incident
 * is open and no attempt waits yet, this waits for the agent's next recovery
 * or Tasks event (an attempt being scheduled, its run accepted or put to
 * sleep, the incident ending) and for the work that event belongs to, then
 * looks again. No timer: a recovery that never moves on is the test's own
 * timeout. False when only the other callback has work: there is nothing
 * for this one to run.
 */
async function recoveryAttemptOwedForTest(
  agent: Think,
  callback: "_chatRecoveryContinue" | "_chatRecoveryRetry"
): Promise<boolean> {
  const other =
    callback === "_chatRecoveryContinue"
      ? "_chatRecoveryRetry"
      : "_chatRecoveryContinue";
  let moved: () => void = () => {};
  const unsubscribeChat = subscribe("chat", (event) => {
    if (event.name === agent.name && event.type.startsWith("chat:recovery:")) {
      moved();
    }
  });
  // Tasks says when a run is accepted or starts waiting: the moment an
  // attempt becomes something to run.
  const onTask = (message: unknown) => {
    if ((message as { name?: string }).name === agent.name) moved();
  };
  subscribeToChannel("agents:task", onTask);
  try {
    for (;;) {
      // Listen before looking, so an event between the two is not missed.
      const next = new Promise<void>((resolve) => {
        moved = resolve;
      });
      await waitForThinkIdleForTest(agent);
      await waitForRunStepsForTest(agent);
      if (recoveryWorkCountForTest(agent, callback) > 0) return true;
      if (recoveryWorkCountForTest(agent, other) > 0) return false;
      const incidents = await (
        agent as unknown as { ctx: DurableObjectState }
      ).ctx.storage.list<{ status?: string }>({
        prefix: "cf:chat-recovery:incident:"
      });
      const open = [...incidents.values()].some(
        (incident) =>
          incident.status === "scheduled" || incident.status === "attempting"
      );
      if (!open) return false;
      await next;
    }
  } finally {
    unsubscribeChat();
    unsubscribeFromChannel("agents:task", onTask);
  }
}

async function runRecoveryWorkForTest(
  agent: Think,
  callback: "_chatRecoveryContinue" | "_chatRecoveryRetry"
): Promise<void> {
  if (await runQueuedRecoveryTaskForTest(agent, callback)) {
    await waitForThinkIdleForTest(agent);
    await waitForRunStepsForTest(agent);
    return;
  }
  const rows = agent.sql<{ payload: string }>`
    SELECT json_extract(payload, '$.payload') AS payload FROM cf_agents_jobs
    WHERE capability = 'scheduler' AND fn = ${callback}
    ORDER BY time ASC
    LIMIT 1
  `;
  const payload = rows[0]?.payload;
  if (!payload) {
    await waitForThinkIdleForTest(agent);
    // Nothing waits. An attempt that ended schedules the next one just
    // after, so an incident still open means it is about to: wait for that
    // and run it, where returning now would run nothing.
    if (await recoveryAttemptOwedForTest(agent, callback)) {
      await runRecoveryWorkForTest(agent, callback);
    }
    return;
  }
  const host = agent as unknown as {
    _chatRecoveryContinueDetached(data: unknown): Promise<void>;
    _chatRecoveryRetryDetached(data: unknown): Promise<void>;
  };
  if (callback === "_chatRecoveryContinue") {
    await host._chatRecoveryContinueDetached(JSON.parse(payload));
  } else {
    await host._chatRecoveryRetryDetached(JSON.parse(payload));
  }
}

// ── Mock LanguageModel (v3 format) ──────────────────────────────

let _mockCallCount = 0;

// AI SDK v3 LanguageModel spec helpers. See
// node_modules/@ai-sdk/provider/dist/index.d.ts (LanguageModelV3*).
const v3FinishReason = (unified: "stop" | "tool-calls") => ({
  unified,
  raw: undefined
});
const v3Usage = (inputTokens: number, outputTokens: number) => ({
  inputTokens: {
    total: inputTokens,
    noCache: inputTokens,
    cacheRead: 0,
    cacheWrite: 0
  },
  outputTokens: { total: outputTokens, text: outputTokens, reasoning: 0 }
});

type CapturedModelCallSettings = {
  maxOutputTokens?: unknown;
  temperature?: unknown;
  topP?: unknown;
  topK?: unknown;
  presencePenalty?: unknown;
  frequencyPenalty?: unknown;
  stopSequences?: unknown;
  seed?: unknown;
  headers?: unknown;
  providerOptions?: unknown;
};

type MockModelOptions = {
  onCall?: (settings: CapturedModelCallSettings) => void;
};

function captureModelCallSettings(options: unknown): CapturedModelCallSettings {
  const record =
    options != null && typeof options === "object"
      ? (options as Record<string, unknown>)
      : {};
  return {
    maxOutputTokens: record.maxOutputTokens,
    temperature: record.temperature,
    topP: record.topP,
    topK: record.topK,
    presencePenalty: record.presencePenalty,
    frequencyPenalty: record.frequencyPenalty,
    stopSequences: record.stopSequences,
    seed: record.seed,
    headers: record.headers,
    providerOptions: record.providerOptions
  };
}

/**
 * A mock model that tells `record` the system prompt each call is sent:
 * what a turn actually sends, read the same way on both test configs.
 */
function systemRecordingModel(
  response: () => string,
  record: (system: string | undefined) => void
): LanguageModel {
  return createMockModel((options) => {
    const first = options.prompt?.[0];
    record(
      first?.role === "system"
        ? typeof first.content === "string"
          ? first.content
          : (first.content ?? []).map((part) => part.text ?? "").join("")
        : undefined
    );
    return response();
  });
}

/** Typed model-call subset used by prompt-sensitive test models. */
export type MockModelCallOptions = {
  prompt?: Array<{
    role?: string;
    content?: string | Array<{ type?: string; text?: string }>;
  }>;
};

/** The tools a model call's prompt names, in its tool-call and tool-result parts. */
function promptToolNamesForTest(callOptions: MockModelCallOptions): string[] {
  return (callOptions.prompt ?? []).flatMap((message) =>
    typeof message.content === "string"
      ? []
      : (message.content ?? []).flatMap((part) => {
          const name = (part as { toolName?: unknown }).toolName;
          return typeof name === "string" ? [name] : [];
        })
  );
}

/** A model call's prompt as `role: text` lines, for prompt assertions. */
function promptLinesForTest(callOptions: MockModelCallOptions): string[] {
  return (callOptions.prompt ?? []).map((message) => {
    const text =
      typeof message.content === "string"
        ? message.content
        : (message.content ?? [])
            .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
            .join("");
    return `${message.role}: ${text}`;
  });
}

/**
 * A model that asks the client's `client_action` tool and then keeps its
 * stream open until aborted, unless the prompt already holds the tool's
 * result: then it answers "Done after the client".
 */
function clientToolThenHangModelForTest(onCall: () => void): LanguageModel {
  const whenAborted = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => {
      if (!signal) return;
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-client-tool-then-hang",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: {
      abortSignal?: AbortSignal;
      prompt?: Array<{ role: string }>;
    }) {
      onCall();
      const answered = (options.prompt ?? []).some(
        (message) => message.role === "tool"
      );
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (answered) {
            controller.enqueue({ type: "text-start", id: "t-1" });
            controller.enqueue({
              type: "text-delta",
              id: "t-1",
              delta: "Done after the client"
            });
            controller.enqueue({ type: "text-end", id: "t-1" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
            controller.close();
            return;
          }
          controller.enqueue({
            type: "tool-call",
            toolCallId: "tc-client",
            toolName: "client_action",
            input: JSON.stringify({ action: "confirm" })
          });
          await whenAborted(options.abortSignal);
          controller.error(options.abortSignal?.reason);
        }
      });
      return { stream };
    }
  } as unknown as LanguageModel;
}

/**
 * Asks the client's tool; once the prompt holds its result, answers in
 * twelve chunks `delayMs` apart, so a reset can land mid-continuation.
 */
/**
 * Each call first asks the server's `calc` tool; once its result is in the
 * prompt, the call streams twelve chunks, `delayMs` apart.
 */
function serverToolThenSlowAnswerModelForTest(delayMs: number): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-server-tool-then-slow-answer",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: {
      abortSignal?: AbortSignal;
      prompt?: Array<{ role: string }>;
    }) {
      const answered = (options.prompt ?? []).some(
        (message) => message.role === "tool"
      );
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!answered) {
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-calc",
              toolName: "calc",
              input: JSON.stringify({ x: 1 })
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
            controller.close();
            return;
          }
          controller.enqueue({ type: "text-start", id: "t-calc" });
          for (let i = 0; i < 12; i++) {
            if (options.abortSignal?.aborted) break;
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            controller.enqueue({
              type: "text-delta",
              id: "t-calc",
              delta: `r${i} `
            });
          }
          controller.enqueue({ type: "text-end", id: "t-calc" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
          });
          controller.close();
        }
      });
      return { stream };
    }
  } as unknown as LanguageModel;
}

/**
 * The first call writes some text, opens a `calc` call and streams part of
 * its input, then waits until it is aborted (`started` runs as it waits).
 * Calls after it answer "Continued response.".
 */
function toolInputHangsModelForTest(
  hasStarted: () => boolean,
  started: () => void
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-tool-input-hangs",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: { abortSignal?: AbortSignal }) {
      const first = !hasStarted();
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!first) {
            controller.enqueue({ type: "text-start", id: "t-next" });
            controller.enqueue({
              type: "text-delta",
              id: "t-next",
              delta: "Continued response."
            });
            controller.enqueue({ type: "text-end", id: "t-next" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
            controller.close();
            return;
          }
          controller.enqueue({ type: "text-start", id: "t-first" });
          controller.enqueue({
            type: "text-delta",
            id: "t-first",
            delta: "Let me work that out"
          });
          controller.enqueue({ type: "text-end", id: "t-first" });
          controller.enqueue({
            type: "tool-input-start",
            id: "tc-mid",
            toolName: "calc"
          });
          controller.enqueue({
            type: "tool-input-delta",
            id: "tc-mid",
            delta: '{"x":'
          });
          started();
          await new Promise<void>((resolve) => {
            if (options.abortSignal?.aborted) return resolve();
            options.abortSignal?.addEventListener("abort", () => resolve(), {
              once: true
            });
          });
          controller.close();
        }
      });
      return { stream };
    }
  } as unknown as LanguageModel;
}

/**
 * The first call reasons (many deltas, so the stream log has them stored),
 * then, by `stage`, stops there, opens a text part, or calls the server's
 * `slowTool`; and waits until it is aborted. `started` runs as it waits.
 * Later calls answer "Answered again." (or "Continued response." once a
 * tool result is in the prompt). `asked` is given each call's prompt roles.
 */
function reasoningThenHangModelForTest(
  stage: "reasoning" | "text-open" | "tool",
  hasStarted: () => boolean,
  started: () => void,
  asked: (roles: string[]) => void
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-reasoning-then-hang",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: {
      abortSignal?: AbortSignal;
      prompt?: Array<{ role: string }>;
    }) {
      const roles = (options.prompt ?? []).map((message) => message.role);
      asked(roles);
      const first = !hasStarted();
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!first) {
            const text = roles.includes("tool")
              ? "Continued response."
              : "Answered again.";
            controller.enqueue({ type: "text-start", id: "t-again" });
            controller.enqueue({
              type: "text-delta",
              id: "t-again",
              delta: text
            });
            controller.enqueue({ type: "text-end", id: "t-again" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
            controller.close();
            return;
          }
          controller.enqueue({ type: "reasoning-start", id: "r" });
          for (let i = 0; i < REASONING_DELTAS_FOR_TEST; i++) {
            controller.enqueue({
              type: "reasoning-delta",
              id: "r",
              delta: "Let me think. "
            });
          }
          if (stage !== "reasoning") {
            controller.enqueue({ type: "reasoning-end", id: "r" });
          }
          if (stage === "text-open") {
            controller.enqueue({ type: "text-start", id: "t" });
          }
          if (stage === "tool") {
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-slow-tool",
              toolName: "slowTool",
              input: JSON.stringify({})
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
            started();
            controller.close();
            return;
          }
          started();
          await new Promise<void>((resolve) => {
            if (options.abortSignal?.aborted) return resolve();
            options.abortSignal?.addEventListener("abort", () => resolve(), {
              once: true
            });
          });
          controller.close();
        }
      });
      return { stream };
    }
  } as unknown as LanguageModel;
}

/** How many reasoning deltas that model streams before it stops. */
export const REASONING_DELTAS_FOR_TEST = 25;

/**
 * Asks the server's `slowTool` until its result (or its interruption) is in
 * the prompt; then answers "Continued response.".
 */
function slowToolThenAnswerModelForTest(): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-slow-tool-then-answer",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: { prompt?: Array<{ role: string }> }) {
      const answered = (options.prompt ?? []).some(
        (message) => message.role === "tool"
      );
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!answered) {
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-slow-tool",
              toolName: "slowTool",
              input: JSON.stringify({})
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-after" });
            controller.enqueue({
              type: "text-delta",
              id: "t-after",
              delta: "Continued response."
            });
            controller.enqueue({ type: "text-end", id: "t-after" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
          }
          controller.close();
        }
      });
      return { stream };
    }
  } as unknown as LanguageModel;
}

function clientToolThenSlowAnswerModelForTest(delayMs: number): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-client-tool-then-slow-answer",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: {
      abortSignal?: AbortSignal;
      prompt?: Array<{ role: string }>;
    }) {
      const answered = (options.prompt ?? []).some(
        (message) => message.role === "tool"
      );
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!answered) {
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-slow",
              toolName: "client_action",
              input: JSON.stringify({ action: "confirm" })
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
            controller.close();
            return;
          }
          controller.enqueue({ type: "text-start", id: "t-slow" });
          for (let i = 0; i < 12; i++) {
            if (options.abortSignal?.aborted) break;
            // A model streaming its continuation, chunk by chunk.
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            controller.enqueue({
              type: "text-delta",
              id: "t-slow",
              delta: `c${i} `
            });
          }
          controller.enqueue({ type: "text-end", id: "t-slow" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
          });
          controller.close();
        }
      });
      return { stream };
    }
  } as unknown as LanguageModel;
}

/**
 * `model`, except that each call's stream sends its first `afterParts`
 * parts after `stream-start` and then nothing more, until the call is
 * aborted: a model stream that stalls, for each call `stalls` allows.
 */
/**
 * `model`, counting its calls; while `fails()` says so, a call fails: before
 * its stream opens (`inStream: false`), or in its stream after two parts.
 */
/**
 * A model whose call, while `hold` is armed, sends `afterParts` parts and
 * then waits until the hold is released (or the call is aborted).
 */
function heldModelForTest(
  model: LanguageModel,
  hold: { afterParts: number; entered: boolean; released: Promise<void> }
): LanguageModel {
  const inner = model as unknown as {
    doStream(options: { abortSignal?: AbortSignal }): Promise<{
      stream: ReadableStream<{ type: string }>;
    }>;
  };
  return {
    ...(model as object),
    async doStream(options: { abortSignal?: AbortSignal }) {
      const result = await inner.doStream(options);
      const reader = result.stream.getReader();
      let sent = 0;
      return {
        ...result,
        stream: new ReadableStream<{ type: string }>({
          async pull(controller) {
            if (sent === hold.afterParts) {
              hold.entered = true;
              await hold.released;
            }
            const next = await reader.read();
            if (next.done) {
              controller.close();
              return;
            }
            sent++;
            controller.enqueue(next.value);
          }
        })
      };
    }
  } as unknown as LanguageModel;
}

function failingModelForTest(
  model: LanguageModel,
  options: {
    inStream: boolean;
    message: string;
    error?: () => unknown;
    beforeFail?: () => void;
  },
  fails: () => boolean
): LanguageModel {
  const errorOf = () => {
    options.beforeFail?.();
    return options.error?.() ?? new Error(options.message);
  };
  const inner = model as unknown as {
    doStream(options: unknown): Promise<{
      stream: ReadableStream<{ type: string }>;
    }>;
  };
  return {
    ...(model as object),
    async doStream(callOptions: unknown) {
      const fail = fails();
      if (fail && !options.inStream) throw errorOf();
      const result = await inner.doStream(callOptions);
      if (!fail) return result;
      const reader = result.stream.getReader();
      let sent = 0;
      return {
        stream: new ReadableStream<{ type: string }>({
          async pull(controller) {
            if (sent >= 2) {
              controller.enqueue({
                type: "error",
                error: errorOf()
              } as { type: string });
              controller.close();
              return;
            }
            const next = await reader.read();
            if (next.done) {
              controller.close();
              return;
            }
            sent++;
            controller.enqueue(next.value);
          }
        })
      };
    }
  } as unknown as LanguageModel;
}

function stallingModelForTest(
  model: LanguageModel,
  afterParts: number,
  stalls: () => boolean,
  /** Parts the model sends before its own, in a call that stalls. */
  prefix: () => Array<{ type: string }> = () => []
): LanguageModel {
  const inner = model as unknown as {
    doStream(options: { abortSignal?: AbortSignal }): Promise<{
      stream: ReadableStream<{ type: string }>;
    }>;
  };
  return {
    ...(model as object),
    async doStream(options: { abortSignal?: AbortSignal }) {
      const result = await inner.doStream(options);
      if (!stalls()) return result;
      const { stream } = result;
      const reader = stream.getReader();
      let sent = 0;
      const first = prefix();
      return {
        stream: new ReadableStream<{ type: string }>({
          async pull(controller) {
            const leading = first.shift();
            if (leading) {
              controller.enqueue(leading);
              return;
            }
            if (sent >= afterParts) {
              // Silence until the watchdog aborts the call.
              await new Promise<void>((resolve) => {
                if (options.abortSignal?.aborted) resolve();
                options.abortSignal?.addEventListener(
                  "abort",
                  () => resolve(),
                  {
                    once: true
                  }
                );
              });
              controller.error(options.abortSignal?.reason);
              return;
            }
            const next = await reader.read();
            if (next.done) {
              controller.close();
              return;
            }
            if (next.value.type !== "stream-start") sent++;
            controller.enqueue(next.value);
          }
        })
      };
    }
  } as unknown as LanguageModel;
}

/** Create a streaming text model with static or prompt-derived output. */
export function createMockModel(
  response: string | ((callOptions: MockModelCallOptions) => string),
  options: MockModelOptions = {}
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(callOptions: MockModelCallOptions) {
      options.onCall?.(captureModelCallSettings(callOptions));
      const responseText =
        typeof response === "function" ? response(callOptions) : response;
      _mockCallCount++;
      const callId = _mockCallCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: `t-${callId}` });
          controller.enqueue({
            type: "text-delta",
            id: `t-${callId}`,
            delta: responseText
          });
          controller.enqueue({ type: "text-end", id: `t-${callId}` });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(10, 5)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/**
 * Mimics Claude 4.6+: rejects a request whose final message is an assistant
 * message ("assistant prefill"). Reports the trailing role of each call so a
 * test can assert the continuation never sends a trailing assistant message.
 */
function createPrefillRejectingModel(
  response: string,
  options: { onCall?: (lastRole: string | undefined) => void } = {}
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-prefill-rejecting",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(callOptions: unknown) {
      const prompt =
        (callOptions as { prompt?: Array<{ role?: string }> }).prompt ?? [];
      const lastRole = prompt[prompt.length - 1]?.role;
      options.onCall?.(lastRole);
      if (lastRole === "assistant") {
        throw new Error(
          "This model does not support assistant message prefill. The conversation must end with a user message."
        );
      }
      _mockCallCount++;
      const callId = _mockCallCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: `t-${callId}` });
          controller.enqueue({
            type: "text-delta",
            id: `t-${callId}`,
            delta: response
          });
          controller.enqueue({ type: "text-end", id: `t-${callId}` });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(10, 5)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

function createReasoningMockModel(
  response: string,
  reasoning: string
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-reasoning-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream() {
      _mockCallCount++;
      const callId = _mockCallCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "reasoning-start", id: `r-${callId}` });
          controller.enqueue({
            type: "reasoning-delta",
            id: `r-${callId}`,
            delta: reasoning
          });
          controller.enqueue({ type: "reasoning-end", id: `r-${callId}` });
          controller.enqueue({ type: "text-start", id: `t-${callId}` });
          controller.enqueue({
            type: "text-delta",
            id: `t-${callId}`,
            delta: response
          });
          controller.enqueue({ type: "text-end", id: `t-${callId}` });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(10, 8)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/** Mock model that emits multiple text-delta chunks for abort testing */
function createMultiChunkMockModel(chunks: string[]): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-multi-chunk",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream() {
      _mockCallCount++;
      const callId = _mockCallCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          // No chunks: no text part at all, not an empty one.
          if (chunks.length > 0) {
            controller.enqueue({ type: "text-start", id: `t-${callId}` });
          }
          for (const chunk of chunks) {
            controller.enqueue({
              type: "text-delta",
              id: `t-${callId}`,
              delta: chunk
            });
          }
          if (chunks.length > 0) {
            controller.enqueue({ type: "text-end", id: `t-${callId}` });
          }
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(10, chunks.length)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

function createInBandErrorMockModel(
  errorText: string,
  textChunks: string[] = [],
  afterErrorTextChunks: string[] = [],
  /** Held after the text chunks, before the error, until released. */
  hold?: ChunkHoldForTest | null
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-in-band-error",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream() {
      _mockCallCount++;
      const callId = _mockCallCount;
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (textChunks.length > 0) {
            controller.enqueue({ type: "text-start", id: `t-${callId}` });
            for (const chunk of textChunks) {
              controller.enqueue({
                type: "text-delta",
                id: `t-${callId}`,
                delta: chunk
              });
            }
          }
          if (hold) {
            hold.reached = true;
            await hold.released;
          }
          controller.enqueue({ type: "error", error: new Error(errorText) });
          if (afterErrorTextChunks.length > 0) {
            controller.enqueue({ type: "text-start", id: `t-after-${callId}` });
            for (const chunk of afterErrorTextChunks) {
              controller.enqueue({
                type: "text-delta",
                id: `t-after-${callId}`,
                delta: chunk
              });
            }
            controller.enqueue({ type: "text-end", id: `t-after-${callId}` });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

function createInBandErrorStreamResult(
  errorText: string,
  textChunks: string[] = [],
  afterErrorTextChunks: string[] = []
): StreamableResult {
  return {
    toUIMessageStream() {
      return {
        [Symbol.asyncIterator]() {
          let index = 0;
          const chunks: unknown[] = [];
          if (textChunks.length > 0) {
            chunks.push({ type: "text-start", id: "t-inband" });
            for (const chunk of textChunks) {
              chunks.push({
                type: "text-delta",
                id: "t-inband",
                delta: chunk
              });
            }
          }
          chunks.push({ type: "error", errorText });
          if (afterErrorTextChunks.length > 0) {
            chunks.push({ type: "text-start", id: "t-after-error" });
            for (const chunk of afterErrorTextChunks) {
              chunks.push({
                type: "text-delta",
                id: "t-after-error",
                delta: chunk
              });
            }
          }

          return {
            async next() {
              if (index < chunks.length) {
                return {
                  done: false as const,
                  value: chunks[index++]
                };
              }
              return { done: true as const, value: undefined };
            }
          };
        }
      };
    }
  };
}

/** A model whose stream opens and finishes with nothing in it. */
function createEmptyMockModelForTest(): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-empty",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream() {
      _mockCallCount++;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(10, 0)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

function createEmptyStreamResult(): StreamableResult {
  return {
    toUIMessageStream() {
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              return { done: true as const, value: undefined };
            }
          };
        }
      };
    }
  };
}

/**
 * Mock model that emits multiple text-delta chunks with a configurable
 * delay between each. Lets tests reliably reach the read loop in
 * `_streamResult` and then abort mid-stream without racing the chunk
 * pipeline.
 */
/** Holds a delayed-chunk stream after `after` chunks until it is opened. */
type ChunkHoldForTest = {
  after: number;
  reached: boolean;
  released: Promise<void>;
  open: () => void;
  /** The final-answer model waits halfway through its call's input. */
  midInput?: boolean;
};

export function createDelayedMultiChunkMockModel(
  chunks: string[],
  delayMs: number,
  hold?: ChunkHoldForTest | null
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-delayed-multi-chunk",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream() {
      _mockCallCount++;
      const callId = _mockCallCount;
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: `t-${callId}` });
          for (const [index, chunk] of chunks.entries()) {
            if (hold && index === hold.after) {
              hold.reached = true;
              await hold.released;
            }
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            controller.enqueue({
              type: "text-delta",
              id: `t-${callId}`,
              delta: chunk
            });
          }
          controller.enqueue({ type: "text-end", id: `t-${callId}` });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(10, chunks.length)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/**
 * A model that behaves like a provider behind `fetch`: when the turn's
 * signal aborts, the call fails with the signal's reason, whatever it is.
 * `"connect"` is still waiting for the response when that happens;
 * `"stream"` has sent one text chunk and waits for the next.
 */
function createAbortAwareMockModel(
  phase: "connect" | "stream",
  started: () => void
): LanguageModel {
  const whenAborted = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) => {
      if (!signal) return;
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true
      });
    });
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-abort-aware",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: { abortSignal?: AbortSignal }) {
      if (phase === "connect") {
        started();
        return whenAborted(options.abortSignal);
      }
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-1" });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: "Hi" });
          started();
          try {
            await whenAborted(options.abortSignal);
          } catch (reason) {
            controller.error(reason);
          }
        }
      });
      return { stream };
    }
  } as LanguageModel;
}

/**
 * A model that streams `text`, reports `message` as an in-band error, and
 * then leaves its stream open, as a provider might: only a cancel ends it.
 */
function createInBandErrorLeftOpenMockModel(
  text: string,
  message: string,
  onCancel: () => void
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-in-band-error-left-open",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream() {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-1" });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: text });
          controller.enqueue({ type: "text-end", id: "t-1" });
          controller.enqueue({ type: "error", error: new Error(message) });
        },
        cancel() {
          onCancel();
        }
      });
      return { stream };
    }
  } as LanguageModel;
}

/** A model that streams `text`, then reports `message` as an in-band error. */
function createInBandErrorAfterTextMockModel(
  text: string,
  message: string
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-in-band-error-after-text",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream() {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-1" });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: text });
          controller.enqueue({ type: "text-end", id: "t-1" });
          controller.enqueue({ type: "error", error: new Error(message) });
          controller.close();
        }
      });
      return { stream };
    }
  } as LanguageModel;
}

/** A model that streams two chunks of `text`, then fails with `message`. */
function createMidStreamErrorMockModel(
  text: string,
  message: string
): LanguageModel {
  const half = Math.max(1, Math.floor(text.length / 2));
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-mid-stream-error",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream() {
      // One part per read, and the failure only on the read after the two
      // chunks, so the reader has taken them before the stream fails.
      const parts: unknown[] = [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "t-1" },
        { type: "text-delta", id: "t-1", delta: text.slice(0, half) },
        { type: "text-delta", id: "t-1", delta: text.slice(half) }
      ];
      const stream = new ReadableStream(
        {
          pull(controller) {
            const part = parts.shift();
            if (part === undefined) controller.error(new Error(message));
            else controller.enqueue(part);
          }
        },
        { highWaterMark: 0 }
      );
      return { stream };
    }
  } as LanguageModel;
}

/** Sentinel error class to distinguish simulated errors in tests */
class SimulatedChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimulatedChatError";
  }
}

// ── Collecting callback for tests ────────────────────────────────

class TestCollectingCallback implements StreamCallback {
  events: string[] = [];
  doneCalled = false;
  errorMessage?: string;
  requestId?: string;
  interruptedCalls = 0;

  onStart(event: { requestId: string }): void {
    this.requestId = event.requestId;
  }

  onEvent(json: string): void {
    this.events.push(json);
  }

  onDone(): void {
    this.doneCalled = true;
  }

  onError(error: string): void {
    this.errorMessage = error;
  }

  onInterrupted(): void {
    this.interruptedCalls++;
  }
}

// ── ThinkTestAgent ─────────────────────────────────────────
// Extends Think directly — tests exercise the real production code
// path, not a copy. Overrides: getModel(), onChatError(),
// beforeTurn/onStepFinish/onChunk (instrumentation),
// _transformInferenceResult (error injection).

type GatewayCallForTest = {
  kind: "run" | "gateway";
  model: string | null;
  gateway: GatewayOptions | null;
};

type TurnIdentityLogEntry = {
  input: string;
  requestId: string | null;
  trigger: string | null;
  hasAbortSignal: boolean;
  activeRequestId: string | null;
  activeTrigger: string | null;
  messengerThreadId: string | null;
  getMessengerThreadId: string | null;
};

// Each submission's status reports as they reach Think's queue, counted
// before they wait there: a test can tell a report arrived while an earlier
// hook is still held.
const statusReportsQueued = new Map<string, number>();
{
  const run = SubmissionStatusQueue.prototype.run;
  SubmissionStatusQueue.prototype.run = function (submissionId, report) {
    statusReportsQueued.set(
      submissionId,
      (statusReportsQueued.get(submissionId) ?? 0) + 1
    );
    return run.call(this, submissionId, report);
  };
}

/**
 * Run a parent's awaited agent-tool runs' checks until each has settled:
 * a re-attached run asks its child again on its next check, made due here
 * instead of waiting for its wake. Paced, so the re-attach budgets (real
 * time) still pass.
 */
async function runAgentToolChecksForTest(agent: unknown): Promise<void> {
  const self = agent as {
    tasks: {
      runDue(definition: string): Promise<unknown>;
      peekList(options: {
        definition: string;
        status: string[];
      }): Array<{ runId: string }>;
      wait(runId: string): Promise<unknown>;
    };
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => unknown;
  };
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await self.tasks.runDue("__cf_agent_tool");
    const open = self.tasks.peekList({
      definition: "__cf_agent_tool",
      status: ["pending", "running"]
    });
    if (open.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
    self.sql`
      UPDATE cf_agents_task_runs SET next_at = ${Date.now() - 1}
      WHERE definition = '__cf_agent_tool' AND status = 'pending'
    `;
  }
}

/**
 * The `cf_agent_tool_runs` table a released version kept, for tests that
 * seed its rows; the next start carries them into Task runs.
 */
function ensureReleasedAgentToolTable(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS cf_agent_tool_runs (
      run_id TEXT PRIMARY KEY, parent_tool_call_id TEXT,
      agent_type TEXT NOT NULL, input_preview TEXT,
      input_redacted INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL,
      summary TEXT, output_json TEXT, error_message TEXT,
      interrupted_reason TEXT, child_still_running INTEGER,
      display_metadata TEXT, display_order INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL, completed_at INTEGER,
      detached INTEGER NOT NULL DEFAULT 0, detached_on_finish TEXT,
      detached_notify_source TEXT, detached_max_budget_at INTEGER,
      finish_claimed_at INTEGER, finish_delivered_at INTEGER,
      give_up_claimed_at INTEGER, give_up_delivered_at INTEGER,
      detached_no_progress_budget_ms INTEGER, last_progress_at INTEGER,
      detached_on_milestones TEXT, event_delivery TEXT
    )
  `);
}

/** Where a test keeps the answer onChatRecovery gives after a reset. */
const RECOVERY_ANSWER_KEY = "test:recovery-answer";
/** Holds onChatRecovery once; set while it is held; its calls, across resets. */
const RECOVERY_GATE_KEY = "test:recovery-gate";
const RECOVERY_HELD_KEY = "test:recovery-held";
const RECOVERY_CALLS_KEY = "test:recovery-calls";
/** Where a test keeps `chatRecovery` across resets. */
const RECOVERY_CONFIG_KEY = "test:recovery-config";
/** Where a test keeps a model that asks a client tool and hangs, across resets. */
const CLIENT_TOOL_MODEL_KEY = "test:client-tool-model";
const SLOW_CONTINUATION_MODEL_KEY = "test:slow-continuation-model";
const SERVER_TOOL_THEN_SLOW_KEY = "test:server-tool-then-slow-model";
const TOOL_INPUT_HANGS_KEY = "test:tool-input-hangs-model";
const TOOL_INPUT_STARTED_KEY = "test:tool-input-started";
const TOOL_HANGS_KEY = "test:server-tool-hangs";
const TOOL_RUNS_KEY = "test:server-tool-runs";
/** A model that reasons, then stops, across resets: its stage, whether it has started, and the prompt roles of each call. */
const REASONING_HANGS_KEY = "test:reasoning-hangs-model";
const REASONING_STARTED_KEY = "test:reasoning-started";
const REASONING_ASKED_KEY = "test:reasoning-asked";
/** Where a test keeps a model that never answers, across resets. */
const HANG_MODEL_KEY = "test:hang-model";
/** Where a test keeps a slow model across resets: chunks and delay. */
const SLOW_MODEL_KEY = "test:slow-model";

export class ThinkTestAgent extends Think {
  /**
   * The next inspection of an agent-tool run throws, once, in this isolate
   * or the next: the child cannot be asked at that moment (its isolate is
   * going away).
   */
  async failNextAgentToolInspectionForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:inspection-fails", true);
  }

  /**
   * This isolate's agent-tool tails pass every chunk but never end, so a
   * reset breaks them before a parent reads how the run ended.
   */
  private tailsHoldTheirEnd = false;

  async holdAgentToolTailEndsForTest(): Promise<void> {
    this.tailsHoldTheirEnd = true;
  }

  /** Resolves once a parent has opened a tail in this isolate. */
  private tailOpened = false;
  private onTailOpened: (() => void) | undefined;

  /**
   * After the next reset, the turn that runs waits before its first model
   * step until a parent has opened a tail of its run: a test that follows
   * a child through a reset is attached again before the recovered reply
   * streams, however slow the parent is.
   */
  /** A test let the turn held after a reset go on (this isolate). */
  private recoveredTurnReleased = false;
  private onRecoveredTurnReleased: (() => void) | undefined;

  /**
   * After the next reset, the turn that runs also waits before its first
   * model step until `releaseRecoveredTurnForTest`: a test connects a tab
   * to the new isolate first.
   */
  async holdRecoveredTurnAfterResetForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:wait-for-release", true);
  }

  async releaseRecoveredTurnForTest(): Promise<void> {
    this.recoveredTurnReleased = true;
    this.onRecoveredTurnReleased?.();
  }

  async waitForTailAfterResetForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:wait-for-tail", true);
    // Not this isolate's turn: the one after the reset.
    this.tailOpened = true;
  }

  override async tailAgentToolRun(
    ...args: Parameters<Think["tailAgentToolRun"]>
  ): ReturnType<Think["tailAgentToolRun"]> {
    const stream = await super.tailAgentToolRun(...args);
    this.tailOpened = true;
    this.onTailOpened?.();
    if (!this.tailsHoldTheirEnd) return stream;
    return stream.pipeThrough(
      new TransformStream({ flush: () => new Promise<void>(() => {}) })
    ) as typeof stream;
  }

  /**
   * The next inspection of an agent-tool run resets this isolate instead
   * of answering: the child goes away just as a parent asks it.
   */
  async resetWhenNextAskedForTest(): Promise<void> {
    this.resetsWhenAsked = true;
  }

  /** In memory: the isolate the reset ends forgets it. */
  private resetsWhenAsked = false;

  override async inspectAgentToolRun(
    ...args: Parameters<Think["inspectAgentToolRun"]>
  ): ReturnType<Think["inspectAgentToolRun"]> {
    if (this.resetsWhenAsked) {
      this.resetsWhenAsked = false;
      this.ctx.abort("test: reset while asked");
    }
    if (this.ctx.storage.kv.get("test:inspection-fails")) {
      this.ctx.storage.kv.delete("test:inspection-fails");
      throw new Error("test: the child cannot be asked now");
    }
    return super.inspectAgentToolRun(...args);
  }

  // Compaction a test keeps across resets: every turn's history collapses
  // to one summary once it holds two messages. Counted in storage.
  override configureSession(session: ThinkSession): ThinkSession {
    if (this.ctx.storage.kv.get<boolean>("test:compaction") !== true) {
      return session;
    }
    session
      .onCompaction(async (messages) => {
        if (messages.length < 2) return null;
        this.ctx.storage.kv.put(
          "test:compactions",
          (this.ctx.storage.kv.get<number>("test:compactions") ?? 0) + 1
        );
        return {
          summary: "compacted-summary",
          fromMessageId: messages[0].id,
          toMessageId: messages[messages.length - 1].id
        };
      })
      .compactAfter(1);
    return session;
  }

  /** From now on, across resets: compaction as `configureSession` sets it. */
  async compactAcrossResetsForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:compaction", true);
  }

  async compactionsForTest(): Promise<number> {
    return this.ctx.storage.kv.get<number>("test:compactions") ?? 0;
  }

  // A stale window a test kept for this object, applied as each isolate
  // constructs it (the window is the class's static: the test puts it back).
  private readonly _staleWindowApplied = ((): boolean => {
    const ms = this.ctx.storage.kv.get<number>("test:stale-window");
    if (ms === undefined) return false;
    (
      this.constructor as unknown as { submissionRecoveryStaleMs: number }
    ).submissionRecoveryStaleMs = ms;
    return true;
  })();

  /** The submission stale window from now on, across resets. */
  async keepSubmissionStaleWindowForTest(ms: number | null): Promise<void> {
    if (ms === null) this.ctx.storage.kv.delete("test:stale-window");
    else this.ctx.storage.kv.put("test:stale-window", ms);
    (
      this.constructor as unknown as { submissionRecoveryStaleMs: number }
    ).submissionRecoveryStaleMs = ms ?? 15 * 60 * 1000;
  }

  // A test that resets the isolate can leave its config in storage: the
  // next isolate's recovery, which runs before any call, reads it here.
  override chatRecovery: ChatRecoveryConfig =
    this.ctx.storage.kv.get<ChatRecoveryConfig>(RECOVERY_CONFIG_KEY) ?? true;
  private _response = "Hello from the assistant!";
  private _nextSubAgentConnectionSendDelayMs = 0;
  private _chatErrorLog: string[] = [];
  private _errorConfig: {
    afterChunks: number;
    message: string;
    inStream?: boolean;
    /** Thrown (or handed to `onError` in-stream) instead of a plain error. */
    error?: unknown;
    /** Abort the turn right before it fails. */
    abortFirst?: boolean;
  } | null = null;
  // #2085: when set, only the first N inferences error (then the recovery
  // continuation streams normally). `null` = every inference errors.
  private _errorAttemptsRemaining: number | null = null;
  private _stripTextResponseForTest = false;
  private _stallAfterChunks: number | null = null;
  /** A stall in the model itself, on both Thinks: parts sent, then calls left to stall. */
  private _modelStallForTest: { afterParts: number; calls: number } | null =
    null;
  // #1626 stall-recovery: when set, only the first N inferences stall (then the
  // continuation streams normally). `null` = every inference stalls (the
  // original terminal-watchdog behavior).
  private _stallAttemptsRemaining: number | null = null;
  // The stalling attempt streams only an internal final-answer tool call, which
  // persistence strips, before it hangs.
  private _stallWithFinalAnswerOnlyForTest = false;
  private _finalAnswerCallsStalledForTest = 0;

  /** Model calls that stalled after beginning the internal final-answer call. */
  async finalAnswerCallsStalledForTest(): Promise<number> {
    return this._finalAnswerCallsStalledForTest;
  }
  private _streamChunkDelayMs: number | null = null;
  // Runs once, on the first inference that does not stall, before it yields
  // its `afterChunks`-th chunk.
  private _midStreamHookForTest: {
    afterChunks: number;
    run: () => Promise<void>;
  } | null = null;
  private _agentToolOutputForTest = new Map<string, unknown>();
  private _responseLog: ChatResponseResult[] = [];
  private _recoveryHookForTest:
    | ChatRecoveryOptions
    | "throw"
    | "throw-sql"
    | null = null;
  private _recoveryCallsForTest: Array<{
    recoveryKind: ChatRecoveryContext["recoveryKind"];
    attempt: number;
    partialText: string;
    recoveryData: string | null;
    createdAt: number;
    requestId: string;
    recoveryRootRequestId: string;
    streamId: string;
    /** When onChatRecovery was called. */
    calledAt: number;
  }> = [];
  private _stashInBeforeTurnForTest: string | undefined;
  private _turnIdentityLog: TurnIdentityLogEntry[] = [];

  override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    this.ctx.storage.kv.put(STORED_RECOVERY_CALLS_IDS, [
      ...(this.ctx.storage.kv.get<unknown[]>(STORED_RECOVERY_CALLS_IDS) ?? []),
      { incidentId: ctx.incidentId, streamId: ctx.streamId }
    ]);
    this._recoveryCallsForTest.push({
      recoveryKind: ctx.recoveryKind,
      attempt: ctx.attempt,
      partialText: ctx.partialText,
      recoveryData:
        typeof ctx.recoveryData === "string" ? ctx.recoveryData : null,
      createdAt: ctx.createdAt,
      requestId: ctx.requestId,
      recoveryRootRequestId: ctx.recoveryRootRequestId,
      streamId: ctx.streamId,
      calledAt: Date.now()
    });
    if (
      this._recoveryHookForTest === "throw" ||
      this.ctx.storage.kv.get<boolean>("test:recovery-throws") === true
    ) {
      throw new Error("recovery hook boom");
    }
    if (this._recoveryHookForTest === "throw-sql") {
      // An application's own SQL error, in the shape the runtime gives it.
      const message = "constraint failed: application records.slug";
      throw new Error(`SQL query failed: ${message}`, {
        cause: new Error(message)
      });
    }
    // Counted in storage, across resets.
    const calls =
      (this.ctx.storage.kv.get<number>(RECOVERY_CALLS_KEY) ?? 0) + 1;
    this.ctx.storage.kv.put(RECOVERY_CALLS_KEY, calls);
    // A test can hold this hook until it lets it go.
    const latch = this._recoveryLatchForTest;
    if (latch) {
      this._recoveryLatchForTest = null;
      latch.held = true;
      await latch.released;
    }
    // A test can hold every call of this hook, across resets: no recovery
    // attempt gets past it to start a turn.
    if (this.ctx.storage.kv.get<boolean>("test:hold-every-recovery")) {
      this.ctx.storage.kv.put(RECOVERY_HELD_KEY, true);
      await new Promise<never>(() => {});
    }
    // A test can hold this hook once, to cut the recovery attempt there.
    if (this.ctx.storage.kv.get<boolean>(RECOVERY_GATE_KEY)) {
      this.ctx.storage.kv.delete(RECOVERY_GATE_KEY);
      this.ctx.storage.kv.put(RECOVERY_HELD_KEY, true);
      // Until released, or for good if the isolate resets first.
      await new Promise<void>((resolve) => {
        this._releaseRecoveryHoldForTest = resolve;
      });
    }
    // A test that resets the isolate leaves its answer in storage, where the
    // next isolate's recovery finds it.
    return (
      this._recoveryHookForTest ??
      this.ctx.storage.kv.get<ChatRecoveryOptions>(RECOVERY_ANSWER_KEY) ??
      {}
    );
  }

  private _recoveryLatchForTest: {
    held: boolean;
    released: Promise<void>;
    release: () => void;
  } | null = null;

  /**
   * An agent-tool run whose model stalls, stopped by its request while its
   * recovery waits in onChatRecovery; then the recovery is let go. Public
   * API only: `startAgentToolRun`, `inspectAgentToolRun` for the run's
   * request id, and the stop `how` names.
   */
  /**
   * As below, for a tab's cancel: start a run whose reply stalls, and hold
   * its recovery's onChatRecovery. Returns the run's request id, for the
   * tab to cancel; then {@link finishStalledRunAfterTabCancelForTest}.
   */
  async holdStalledAgentToolRunRecoveryForTest(): Promise<{
    requestId: string;
  }> {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const latch = { held: false, released, release };
    this._recoveryLatchForTest = latch;
    this._modelStallForTest = { afterParts: 2, calls: 1 };
    this.chatStreamStallTimeoutMs = 50;
    const runId = crypto.randomUUID();
    await this.startAgentToolRun("stall, then get stopped", { runId });
    const deadline = Date.now() + 10_000;
    while (!latch.held && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (!latch.held) throw new Error("the recovery never asked");
    const requestId = (await this.inspectAgentToolRun(runId))?.requestId;
    if (!requestId) throw new Error("the run has no request id");
    this._heldStalledRun = {
      runId,
      latch,
      callsAtStop: this._modelPromptsForTest.length
    };
    return { requestId };
  }

  private _heldStalledRun:
    | {
        runId: string;
        latch: { release: () => void };
        callsAtStop: number;
      }
    | undefined;

  /**
   * `cancelAgentToolRun` on the held run, awaited while its recovery still
   * waits in `onChatRecovery`: what the run reads once the cancel returned.
   */
  async cancelHeldStalledRunForTest(): Promise<{
    status: string | undefined;
    error: string | undefined;
  }> {
    const held = this._heldStalledRun;
    if (!held) throw new Error("no held run");
    await this.cancelAgentToolRun(held.runId, "stop");
    const inspection = await this.inspectAgentToolRun(held.runId);
    return { status: inspection?.status, error: inspection?.error };
  }

  /** After the tab's cancel: let the held recovery go on, then report. */
  async finishStalledRunAfterTabCancelForTest(): Promise<{
    status: string | undefined;
    error: string | undefined;
    modelCallsAfterStop: number;
  }> {
    const held = this._heldStalledRun;
    if (!held) throw new Error("no held run");
    this._heldStalledRun = undefined;
    try {
      held.latch.release();
      const deadline = Date.now() + 10_000;
      let inspection = await this.inspectAgentToolRun(held.runId);
      while (
        inspection?.status !== "completed" &&
        inspection?.status !== "error" &&
        inspection?.status !== "aborted" &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        inspection = await this.inspectAgentToolRun(held.runId);
      }
      await this.waitUntilStable({ timeout: 5000 });
      return {
        status: inspection?.status,
        error: inspection?.error,
        modelCallsAfterStop: this._modelPromptsForTest.length - held.callsAtStop
      };
    } finally {
      this._recoveryLatchForTest = null;
      this._modelStallForTest = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  async stopStalledAgentToolRunWhileRecoveringForTest(
    how: "cancelChat" | "abortRequest" | "abortAllRequests"
  ): Promise<{
    status: string | undefined;
    error: string | undefined;
    modelCallsAfterStop: number;
  }> {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const latch = { held: false, released, release };
    this._recoveryLatchForTest = latch;
    this._modelStallForTest = { afterParts: 2, calls: 1 };
    this.chatStreamStallTimeoutMs = 50;
    const runId = crypto.randomUUID();
    try {
      await this.startAgentToolRun("stall, then get stopped", { runId });
      const deadline = Date.now() + 10_000;
      while (!latch.held && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!latch.held) throw new Error("the recovery never asked");
      const requestId = (await this.inspectAgentToolRun(runId))?.requestId;
      if (!requestId) throw new Error("the run has no request id");
      const callsAtStop = this._modelPromptsForTest.length;
      if (how === "cancelChat") this.cancelChat(requestId, "stopped");
      else if (how === "abortRequest") this.abortRequest(requestId, "stopped");
      else this.abortAllRequests();
      latch.release();
      let inspection = await this.inspectAgentToolRun(runId);
      while (
        inspection?.status !== "completed" &&
        inspection?.status !== "error" &&
        inspection?.status !== "aborted" &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        inspection = await this.inspectAgentToolRun(runId);
      }
      await this.waitUntilStable({ timeout: 5000 });
      return {
        status: inspection?.status,
        error: inspection?.error,
        modelCallsAfterStop: this._modelPromptsForTest.length - callsAtStop
      };
    } finally {
      latch.release();
      this._recoveryLatchForTest = null;
      this._modelStallForTest = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * A run stalls and its recovery waits; another message is sent and waits
   * behind it. The run is cancelled with `cancelAgentToolRun`: how the run
   * ends, whether the other message was still answered, and the model calls
   * made for the run after the cancel.
   */
  async cancelRecoveringRunBesideAnotherForTest(): Promise<{
    status: string | undefined;
    error: string | undefined;
    otherAnswered: boolean;
    runModelCallsAfterCancel: number;
  }> {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const latch = { held: false, released, release };
    this._recoveryLatchForTest = latch;
    this._modelStallForTest = { afterParts: 2, calls: 1 };
    this.chatStreamStallTimeoutMs = 50;
    const runId = crypto.randomUUID();
    try {
      await this.startAgentToolRun("stall, then get cancelled", { runId });
      const deadline = Date.now() + 10_000;
      while (!latch.held && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!latch.held) throw new Error("the recovery never asked");
      const other = this.saveMessages([
        {
          id: "other-message",
          role: "user",
          parts: [{ type: "text", text: "another question" }]
        }
      ]);
      const callsAtCancel = this._modelPromptsForTest.length;
      // The cancel is asked while the recovery waits, then the recovery
      // is let go: whichever way the host orders the two, the run ends.
      const cancelled = this.cancelAgentToolRun(runId, "cancelled");
      latch.release();
      await cancelled;
      let inspection = await this.inspectAgentToolRun(runId);
      while (
        inspection?.status !== "completed" &&
        inspection?.status !== "error" &&
        inspection?.status !== "aborted" &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        inspection = await this.inspectAgentToolRun(runId);
      }
      await other;
      await this.waitUntilStable({ timeout: 5000 });
      const asked = this.messages.findIndex(
        (message) => message.id === "other-message"
      );
      const prompts = this._modelPromptsForTest.slice(callsAtCancel);
      return {
        status: inspection?.status,
        error: inspection?.error,
        otherAnswered:
          asked !== -1 && this.messages[asked + 1]?.role === "assistant",
        runModelCallsAfterCancel: prompts.filter(
          (prompt) =>
            !prompt.some((line) => String(line).includes("another question"))
        ).length
      };
    } finally {
      latch.release();
      this._recoveryLatchForTest = null;
      this._modelStallForTest = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  override onChatError(error: unknown): unknown {
    const msg = error instanceof Error ? error.message : String(error);
    this._chatErrorLog.push(msg);
    return error;
  }

  private _attachRaceInjection: { runId: string; body: string } | null = null;

  private _progressInjection: {
    runId: string;
    progressBody: string;
    milestoneBody: string;
  } | null = null;

  /** Delay the next root-owned sub-agent send to expose routing races. */
  async delayNextSubAgentConnectionSendForTest(delayMs: number): Promise<void> {
    this._nextSubAgentConnectionSendDelayMs = delayMs;
  }

  override async _cf_sendToSubAgentConnection(
    ...args: Parameters<Think["_cf_sendToSubAgentConnection"]>
  ): Promise<void> {
    await this._delayNextSubAgentConnectionSend();
    await super._cf_sendToSubAgentConnection(...args);
  }

  override async _cf_sendManyToSubAgentConnection(
    ...args: Parameters<Think["_cf_sendManyToSubAgentConnection"]>
  ): Promise<void> {
    await this._delayNextSubAgentConnectionSend();
    await super._cf_sendManyToSubAgentConnection(...args);
  }

  private async _delayNextSubAgentConnectionSend(): Promise<void> {
    if (this._nextSubAgentConnectionSendDelayMs > 0) {
      const delayMs = this._nextSubAgentConnectionSendDelayMs;
      this._nextSubAgentConnectionSendDelayMs = 0;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  /** Slow the streamed turn so the parent tails it while it's still live. */
  async setStreamChunkDelayForTest(ms: number): Promise<void> {
    this._streamChunkDelayMs = ms;
  }

  /**
   * #1589: arm a one-shot chunk injection that fires from inside
   * `getAgentToolChunks` — i.e. AFTER the stored snapshot is read but (in the
   * buggy ordering) BEFORE `tailAgentToolRun` attaches its live forwarder. This
   * deterministically reproduces the drain↔register window a network-paced
   * proxied remote stream (a sub-agent returning a remote
   * `toUIMessageStreamResponse()`) hits constantly.
   */
  armAttachRaceInjectionForTest(runId: string, body: string): void {
    this._attachRaceInjection = { runId, body };
  }

  /**
   * Arm a one-shot injection of NON-stored progress + milestone frames (the
   * `reportProgress` wire shape) that fire from inside `getAgentToolChunks`,
   * while the parent is still in the stored-replay → live-forwarding handoff.
   * Unlike a streamed chunk these are broadcast-only — no stored chunk_index —
   * so they rely on the in-memory live sequence counter to be forwarded. Guards
   * that they survive the handoff and reach the parent.
   */
  armProgressInjectionForTest(
    runId: string,
    progressBody: string,
    milestoneBody: string
  ): void {
    this._progressInjection = { runId, progressBody, milestoneBody };
    // Hold the reply at its first chunk until the frames are sent, so they
    // land while it is live however slowly the parent attaches.
    const sent = new Promise<void>((resolve) => {
      this._progressInjectionSent = resolve;
    });
    this._midStreamHookForTest = { afterChunks: 1, run: () => sent };
  }

  private _progressInjectionSent: (() => void) | null = null;

  /** Persist a milestone the way `reportProgress({ milestone })` does. */
  persistAgentToolMilestoneForTest(
    runId: string,
    name: string,
    data: unknown
  ): number {
    return this["_agentToolRuns"].store.addMilestone(
      runId,
      name,
      data,
      Date.now()
    );
  }

  /**
   * Bounded-poll until the live child turn has bound its request id (written to
   * the child-run row at turn start) and opened its resumable stream, so a test
   * injection attributes (and, for a stored chunk, persists) exactly like a
   * real streamed chunk. Returns null if the turn never came up in the window.
   */
  private async _waitForLiveTurnForTest(
    runId: string
  ): Promise<{ requestId: string; streamId: string } | null> {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const requestId =
        this["_agentToolRuns"].store.read(runId)?.requestId ?? undefined;
      if (requestId) {
        const streamId =
          this["_replyStreams"]
            .getAllStreamMetadata()
            .find((m) => m.request_id === requestId)?.id ?? undefined;
        if (streamId) return { requestId, streamId };
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return null;
  }

  private _failNextChunkRead = false;

  failNextAgentToolChunkReadForTest(): void {
    this._failNextChunkRead = true;
  }

  override async getAgentToolChunks(
    runId: string,
    options?: { afterSequence?: number }
  ): Promise<AgentToolStoredChunk[]> {
    if (this._failNextChunkRead) {
      this._failNextChunkRead = false;
      throw new Error("chunk read failed");
    }
    const chunks = await super.getAgentToolChunks(runId, options);

    const race = this._attachRaceInjection;
    if (race && race.runId === runId) {
      this._attachRaceInjection = null;
      // Land a STORED + broadcast chunk in the drain↔register window. Runs
      // INSIDE getAgentToolChunks — before tailAgentToolRun's post-drain
      // forwarder registration in the buggy ordering — so it faithfully lands in
      // the attach window. With the #1589 fix the forwarder is already attached,
      // so the chunk is buffered and replayed in order instead of being dropped.
      const live = await this._waitForLiveTurnForTest(runId);
      if (live) {
        this["_replyStreams"].storeChunk(live.streamId, race.body);
        this["_replyStreams"].flushBuffer();
        this.broadcast(
          JSON.stringify({
            type: "cf_agent_use_chat_response",
            id: live.requestId,
            body: race.body,
            done: false
          })
        );
      }
    }

    const progress = this._progressInjection;
    if (progress && progress.runId === runId) {
      this._progressInjection = null;
      const sent = this._progressInjectionSent;
      this._progressInjectionSent = null;
      // Land NON-stored progress + milestone frames in the same window. These
      // are broadcast-only (exactly like `reportProgress`): no stored
      // chunk_index, so they depend on the in-memory live sequence to be
      // forwarded. Sourcing the forward sequence from the stored chunk count
      // would collide them with the last stored chunk and the tail's high-water
      // dedupe would silently drop them — the regression this guards against.
      const live = await this._waitForLiveTurnForTest(runId);
      if (live) {
        this.broadcast(
          JSON.stringify({
            type: "cf_agent_use_chat_response",
            id: live.requestId,
            body: progress.progressBody,
            done: false
          })
        );
        this.broadcast(
          JSON.stringify({
            type: "cf_agent_use_chat_response",
            id: live.requestId,
            body: progress.milestoneBody,
            done: false
          })
        );
      }
      sent?.();
    }

    return chunks;
  }

  /**
   * #1575: broadcast a chat error frame whose request id belongs to no
   * agent-tool run, simulating an unrelated turn failing on this agent
   * while a run is being tailed.
   */
  broadcastUnrelatedErrorForTest(requestId: string): void {
    this.broadcast(
      JSON.stringify({
        type: "cf_agent_use_chat_response",
        id: requestId,
        error: true,
        done: false,
        body: "unrelated turn failure"
      })
    );
  }

  /**
   * #1575: simulate a DO restart mid-run — the in-memory request-id map is
   * empty (wiped by the restart), but the child-run row persisted its
   * `request_id` at turn start. `AgentToolRuns.runForRequest` must still attribute
   * a frame to the run via the SQL fallback, and an unknown request resolves
   * to null.
   */
  resolveAgentToolRunAfterRestartForTest(
    runId: string,
    requestId: string
  ): { running: string | null; unknown: string | null } {
    this["_agentToolRuns"].store.ensure();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, request_id, status, started_at)
      VALUES (${runId}, ${requestId}, 'running', ${Date.now()})
    `;
    // Cold in-memory map, as after a restart.
    this["_agentToolRuns"].runsByRequestId.clear();
    return {
      running: this["_agentToolRuns"].runForRequest(requestId),
      unknown: this["_agentToolRuns"].runForRequest("no-such-request")
    };
  }

  /**
   * Inspect a stale `running` child-run row (no live run, no recovery) with
   * `reconcile: false`. Returns the reported and the stored status afterwards.
   */
  async inspectStaleRunReadOnlyForTest(): Promise<{
    reported: string | undefined;
    stored: string | undefined;
  }> {
    const runId = crypto.randomUUID();
    this["_agentToolRuns"].store.ensure();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, status, started_at)
      VALUES (${runId}, 'running', ${Date.now()})
    `;
    const inspection = await this.inspectAgentToolRun(runId, {
      reconcile: false
    });
    return {
      reported: inspection?.status,
      stored: this["_agentToolRuns"].store.read(runId)?.status
    };
  }

  /**
   * A child turn that streams error text, then an in-band error, and persists
   * its assistant reply — but is "evicted" before `startAgentToolRun`'s
   * finalizer seals the row `error`. Holds the finalizer at the point the turn
   * returns, drops the run's in-memory state as an eviction would, then
   * inspects (reconciling the stale `running` row).
   */
  async reconcileEvictedErroredRunForTest(): Promise<{
    before: string | null;
    assistantText: string;
    inspection: Awaited<ReturnType<Think["inspectAgentToolRun"]>>;
  }> {
    const runId = crypto.randomUUID();
    const self = this as unknown as {
      _runProgrammaticMessagesTurn: (...args: unknown[]) => Promise<unknown>;
    };
    const original = self._runProgrammaticMessagesTurn;
    let reached!: () => void;
    let release!: () => void;
    const reachedGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    self._runProgrammaticMessagesTurn = async (...args) => {
      self._runProgrammaticMessagesTurn = original;
      const result = await original.apply(this, args);
      reached();
      await released;
      return result;
    };
    this._inBandErrorResponse = {
      errorText: "model exploded",
      textChunks: ["Sorry, something went wrong."]
    };
    try {
      await this.startAgentToolRun("fail midway", { runId });
      await reachedGate;
      this["_agentToolRuns"].controllers.delete(runId);
      this["_agentToolRuns"].lastErrors.delete(runId);
      this["_agentToolRuns"].liveSequences.delete(runId);
      this["_agentToolRuns"].preTurnAssistantIds.delete(runId);
      this["_agentToolRuns"].runsByRequestId.clear();
      const before = this["_agentToolRuns"].store.read(runId)?.status ?? null;
      const assistantText = this.messages
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.parts)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      const inspection = await this.inspectAgentToolRun(runId);
      return { before, assistantText, inspection };
    } finally {
      this._inBandErrorResponse = null;
      release();
    }
  }

  /**
   * Post-restart cold-counter realign: seed a RUNNING run with a stored backlog
   * 0..2, wipe the in-memory live sequence, tail after `afterSequence` (parent
   * recovery passes the last stored index), then broadcast a new chunk. Returns
   * the live counter after the drain and the forwarded chunk (null if dropped).
   */
  async coldCounterReattachForTest(afterSequence: number): Promise<{
    liveSequenceAfterDrain: number | undefined;
    postRestart: { sequence: number; body: string } | null;
  }> {
    const runId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    this["_agentToolRuns"].store.ensure();
    const streamId = this["_replyStreams"].start(requestId);
    const backlog = ["a", "b", "c"].map((delta) =>
      JSON.stringify({ type: "text-delta", id: "t", delta })
    );
    for (const body of backlog) {
      this["_replyStreams"].storeChunk(streamId, body);
    }
    this["_replyStreams"].flushBuffer();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, stream_id, status, started_at)
      VALUES (${runId}, ${requestId}, ${streamId}, 'running', ${Date.now()})
    `;
    this["_agentToolRuns"].liveSequences.delete(runId);

    const stream = (await this.tailAgentToolRun(runId, {
      afterSequence
    })) as unknown as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readLine = async (timeoutMs: number): Promise<string | null> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line) return line;
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return null;
        const next = await Promise.race([
          reader.read(),
          new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve("timeout"), remaining)
          )
        ]);
        if (next === "timeout" || next.done) return null;
        buffer += decoder.decode(next.value, { stream: true });
      }
    };
    for (let i = afterSequence + 1; i < backlog.length; i++) {
      if ((await readLine(2000)) === null) break;
    }
    const deadline = Date.now() + 500;
    while (
      this["_agentToolRuns"].liveSequences.get(runId) !== backlog.length &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const liveSequenceAfterDrain =
      this["_agentToolRuns"].liveSequences.get(runId);

    const postBody = JSON.stringify({
      type: "text-delta",
      id: "t",
      delta: "post-restart"
    });
    this.broadcast(
      JSON.stringify({
        type: "cf_agent_use_chat_response",
        id: requestId,
        body: postBody,
        done: false
      })
    );
    const postLine = await readLine(500);
    await reader.cancel();
    return {
      liveSequenceAfterDrain,
      postRestart:
        postLine === null
          ? null
          : (JSON.parse(postLine) as { sequence: number; body: string })
    };
  }

  /**
   * A warm run that streamed a chunk too large to store, then a tail
   * re-attaching while a stored chunk is broadcast during its drain, followed
   * by another oversized chunk and a stored one. Returns what the tail
   * forwarded (oversized deltas summarized).
   */
  async skippedChunkReattachForTest(): Promise<
    Array<{ sequence: number; delta: string; unstored: boolean }>
  > {
    const runId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    this["_agentToolRuns"].store.ensure();
    const streamId = this["_replyStreams"].start(requestId);
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, stream_id, status, started_at)
      VALUES (${runId}, ${requestId}, ${streamId}, 'running', ${Date.now()})
    `;
    this["_agentToolRuns"].liveSequences.set(runId, 0);
    const broadcast = (body: string) =>
      this.broadcast(
        JSON.stringify({
          type: "cf_agent_use_chat_response",
          id: requestId,
          body,
          done: false
        })
      );
    const send = (body: string) => {
      this["_replyStreams"].storeChunk(streamId, body);
      broadcast(body);
    };
    const delta = (value: string) =>
      JSON.stringify({ type: "text-delta", id: "t", delta: value });
    const oversized = delta("x".repeat(REPLAY_CHUNK_BYTES + 100_000));

    send(delta("a"));
    send(delta("b"));
    send(oversized);
    this["_replyStreams"].storeChunk(streamId, delta("c"));
    this["_replyStreams"].flushBuffer();

    const tail = this.tailAgentToolRun(runId, { afterSequence: -1 });
    broadcast(delta("c"));
    const reader = (
      (await tail) as unknown as ReadableStream<Uint8Array>
    ).getReader();
    send(oversized);
    send(delta("d"));

    const decoder = new TextDecoder();
    let buffer = "";
    const deadline = Date.now() + 500;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const next = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), remaining)
        )
      ]);
      if (next === "timeout" || next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
    }
    await reader.cancel();
    this["_agentToolRuns"].liveSequences.delete(runId);
    return buffer
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const chunk = JSON.parse(line) as AgentToolStoredChunk;
        const { delta: value } = JSON.parse(chunk.body) as { delta: string };
        return {
          sequence: chunk.sequence,
          delta: value.length > 10 ? "<oversized>" : value,
          unstored: chunk.unstoredId !== undefined
        };
      });
  }

  /**
   * A running run with a cold live counter (as after a restart) and a stored
   * backlog 0..2, tailed while the recovered turn stores and broadcasts a new
   * chunk after the drain read its snapshot. Returns the forwarded sequences
   * and the new chunk (null if dropped).
   */
  async broadcastDuringDrainForTest(): Promise<{
    drained: number[];
    postRestart: { sequence: number; body: string } | null;
  }> {
    const runId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    this["_agentToolRuns"].store.ensure();
    const streamId = this["_replyStreams"].start(requestId);
    const backlog = ["a", "b", "c"].map((delta) =>
      JSON.stringify({ type: "text-delta", id: "t", delta })
    );
    for (const body of backlog) {
      this["_replyStreams"].storeChunk(streamId, body);
    }
    this["_replyStreams"].flushBuffer();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, stream_id, status, started_at)
      VALUES (${runId}, ${requestId}, ${streamId}, 'running', ${Date.now()})
    `;
    this["_agentToolRuns"].liveSequences.delete(runId);

    const self = this as unknown as {
      getAgentToolChunks: (
        runId: string,
        options?: { afterSequence?: number }
      ) => Promise<AgentToolStoredChunk[]>;
    };
    const original = self.getAgentToolChunks;
    let reached!: () => void;
    const afterSnapshot = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    self.getAgentToolChunks = async (id, options) => {
      const chunks = await original.call(this, id, options);
      reached();
      await gate;
      return chunks;
    };

    try {
      const tail = this.tailAgentToolRun(runId, { afterSequence: -1 });
      await afterSnapshot;
      const postBody = JSON.stringify({
        type: "text-delta",
        id: "t",
        delta: "post-restart"
      });
      this["_replyStreams"].storeChunk(streamId, postBody);
      this.broadcast(
        JSON.stringify({
          type: "cf_agent_use_chat_response",
          id: requestId,
          body: postBody,
          done: false
        })
      );
      release();

      const reader = (
        (await tail) as unknown as ReadableStream<Uint8Array>
      ).getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const deadline = Date.now() + 500;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const next = await Promise.race([
          reader.read(),
          new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve("timeout"), remaining)
          )
        ]);
        if (next === "timeout" || next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
      }
      await reader.cancel();
      const chunks = buffer
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { sequence: number; body: string });
      return {
        drained: chunks
          .filter((chunk) => chunk.body !== postBody)
          .map((chunk) => chunk.sequence),
        postRestart: chunks.find((chunk) => chunk.body === postBody) ?? null
      };
    } finally {
      release();
      self.getAgentToolChunks = original;
      this["_agentToolRuns"].liveSequences.delete(runId);
    }
  }

  /**
   * A warm run that already broadcast a progress frame, then a tail attaching
   * while a progress frame and a chunk (stored before the attach) are
   * broadcast during its drain. Returns every body the tail forwarded.
   */
  async progressDuringDrainForTest(): Promise<string[]> {
    const runId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    this["_agentToolRuns"].store.ensure();
    const streamId = this["_replyStreams"].start(requestId);
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, stream_id, status, started_at)
      VALUES (${runId}, ${requestId}, ${streamId}, 'running', ${Date.now()})
    `;
    this["_agentToolRuns"].liveSequences.set(runId, 0);
    const broadcast = (body: string) =>
      this.broadcast(
        JSON.stringify({
          type: "cf_agent_use_chat_response",
          id: requestId,
          body,
          done: false
        })
      );
    const progress = (message: string) =>
      JSON.stringify({
        type: "data-agent-progress",
        transient: true,
        data: { message }
      });

    const stored = ["a", "b", "c"].map((delta) =>
      JSON.stringify({ type: "text-delta", id: "t", delta })
    );
    for (const body of stored.slice(0, 2)) {
      this["_replyStreams"].storeChunk(streamId, body);
      broadcast(body);
    }
    broadcast(progress("before-attach"));
    this["_replyStreams"].storeChunk(streamId, stored[2]);
    this["_replyStreams"].flushBuffer();

    const tail = this.tailAgentToolRun(runId, { afterSequence: -1 });
    broadcast(progress("during-drain"));
    broadcast(stored[2]);
    const reader = (
      (await tail) as unknown as ReadableStream<Uint8Array>
    ).getReader();

    const decoder = new TextDecoder();
    let buffer = "";
    const deadline = Date.now() + 500;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const next = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), remaining)
        )
      ]);
      if (next === "timeout" || next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
    }
    await reader.cancel();
    this["_agentToolRuns"].liveSequences.delete(runId);
    return buffer
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { body: string }).body);
  }

  private _beforeTurnLog: Array<{
    system: string;
    toolNames: string[];
    continuation: boolean;
    body?: RpcJsonObject;
  }> = [];
  private _beforeTurnMessagesJson: string[] = [];
  private _capturedTurnChannels: string[] = [];
  private _capturedTurnMetadata: (Record<string, unknown> | undefined)[] = [];
  private _beforeTurnThrowChannel: string | null = null;
  // Read by configureChannels(): a field is set only after the base
  // constructor, so the registry must be read at start.
  private readonly _voiceInstructions = "VOICE MODE";

  override configureChannels() {
    return {
      web: {
        kind: "web" as const,
        ingress: { transport: "websocket" as const },
        instructions: "WEB MODE"
      },
      voice: {
        kind: "voice" as const,
        ingress: { transport: "voice" as const },
        instructions: this._voiceInstructions,
        tools: () => ({}),
        maxTurns: 3
      }
    };
  }
  private _stepLog: Array<{
    finishReason: string;
    text: string;
    toolCallCount: number;
    toolResultCount: number;
    inputTokens: number;
    outputTokens: number;
  }> = [];
  private _chunkCount = 0;
  private _turnConfigOverride: TurnConfig | null = null;
  private _stepConfigOverride: StepConfig | null = null;
  private _beforeStepAsyncDelayMs = 0;
  private _beforeStepGate: Promise<void> | null = null;
  /** Called when a turn parks in the armed `beforeStep` gate. */
  private _onBeforeStepEntered: (() => void) | undefined;
  private _releaseBeforeStepGate: (() => void) | null = null;
  private _beforeStepGateEntered = false;
  private _lastModelCallSettings: CapturedModelCallSettings | null = null;
  private _modelPromptsForTest: string[][] = [];
  private _reasoningResponse: { response: string; reasoning: string } | null =
    null;
  private _inBandErrorResponse: {
    errorText: string;
    textChunks: string[];
    afterErrorTextChunks?: string[];
  } | null = null;
  private _beforeStepLog: Array<{
    stepNumber: number;
    previousStepCount: number;
    messageCount: number;
    modelId: string;
  }> = [];

  /** Set to start one follow-up turn from the next `onChatResponse`. */
  private _followUpFromResponse = false;
  private _followUpSubmissionId: string | undefined;

  override onChatResponse(result: ChatResponseResult): void | Promise<void> {
    this._responseLog.push(result);
    // A test can count the hook's calls across resets, and hold the first
    // one (to reset the isolate inside it).
    const kv = this.ctx.storage.kv;
    const calls = kv.get<string[]>("test:response-hook-calls");
    if (calls) {
      kv.put("test:response-hook-calls", [...calls, result.status]);
      if (kv.get<boolean>("test:hold-response-hook")) {
        kv.delete("test:hold-response-hook");
        return new Promise<never>(() => {});
      }
    }
    if (!this._followUpFromResponse || result.status !== "completed") return;
    this._followUpFromResponse = false;
    // `saveMessages` is refused inside a turn; a submission is the way to
    // start one from here.
    return this.submitMessages([
      {
        id: `follow-up-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text: "and one more thing" }]
      }
    ]).then((submission) => {
      this._followUpSubmissionId = submission.submissionId;
    });
  }

  /**
   * Count onChatResponse's calls in storage from now on, across resets, and
   * hold the first one forever.
   */
  async holdResponseHookOnceForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:response-hook-calls", []);
    this.ctx.storage.kv.put("test:hold-response-hook", true);
  }

  /** onChatResponse's calls, by status, since {@link holdResponseHookOnceForTest}. */
  async responseHookCallsForTest(): Promise<string[]> {
    return this.ctx.storage.kv.get<string[]>("test:response-hook-calls") ?? [];
  }

  /** The next reply stalls once after two chunks, and recovery retries it. */
  async stallNextReplyOnceForTest(): Promise<void> {
    this._stallAfterChunks = 2;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = 50;
  }

  /**
   * An agent-tool run on an agent whose `onChatResponse` starts a turn of
   * its own once the run's reply completes. With `recovered`, the run's
   * reply stalls once and chat recovery finishes it. Returns which request
   * the run's row names.
   */
  async agentToolRunWithFollowUpTurnForTest(recovered: boolean): Promise<{
    status: string | undefined;
    followUp: string;
    rowIsFollowUp: boolean;
  }> {
    const runId = crypto.randomUUID();
    if (recovered) {
      this._stallAfterChunks = 2;
      this._stallAttemptsRemaining = 1;
      this.chatStreamStallTimeoutMs = 50;
    }
    this._followUpFromResponse = true;
    this._followUpSubmissionId = undefined;
    try {
      await this.startAgentToolRun("answer, then a follow-up follows", {
        runId
      });
      const deadline = Date.now() + 8000;
      let inspection = await this.inspectAgentToolRun(runId);
      while (
        (inspection?.status === "running" || !this._followUpSubmissionId) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        inspection = await this.inspectAgentToolRun(runId);
      }
      const followUp = this._followUpSubmissionId
        ? await this.waitForSubmission(this._followUpSubmissionId, {
            timeoutMs: 5000
          })
        : null;
      // The run's request, as its parent reads it.
      return {
        status: inspection?.status,
        followUp: followUp?.status ?? "never ran",
        rowIsFollowUp:
          followUp?.requestId !== undefined &&
          inspection?.requestId === followUp.requestId
      };
    } finally {
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  protected override getAgentToolOutput(runId: string): unknown {
    return this._agentToolOutputForTest.get(runId);
  }

  private _appShapesAgentToolRuns = false;

  /** From now on this app shapes an agent-tool run's input message and summary itself. */
  async shapeAgentToolRunsForTest(): Promise<void> {
    this._appShapesAgentToolRuns = true;
  }

  protected override formatAgentToolInput(input: unknown): UIMessage {
    const message = super.formatAgentToolInput(input);
    if (!this._appShapesAgentToolRuns) return message;
    return {
      ...message,
      parts: [{ type: "text", text: `APP INPUT: ${JSON.stringify(input)}` }]
    };
  }

  protected override getAgentToolSummary(
    runId: string,
    output: unknown
  ): string {
    if (!this._appShapesAgentToolRuns) {
      return super.getAgentToolSummary(runId, output);
    }
    return `APP SUMMARY of ${runId}`;
  }

  private _agentErrorLog: string[] = [];

  override onError(connection: Connection, error: unknown): void;
  override onError(error: unknown): void;
  override onError(connectionOrError: Connection | unknown, error?: unknown) {
    const thrown = error === undefined ? connectionOrError : error;
    this._agentErrorLog.push(
      thrown instanceof Error ? thrown.message : String(thrown)
    );
  }

  /** Set to make `beforeTurn` wait for the turn's signal and fail with it. */
  private _beforeTurnAbortWait: (() => void) | null = null;

  /** Set by {@link recoveryAttemptStartedInsideTurnForTest}. */
  private _probeAttemptFromTurn = false;
  private _probeAttempt:
    | { runId: string; insideTurn: boolean | undefined }
    | undefined;

  /**
   * Run a turn that starts a recovery attempt's run from inside itself, as
   * a turn's own run is started, and report whether the attempt ran in the
   * turn's context. `undefined` when the attempt never ran.
   */
  async recoveryAttemptStartedInsideTurnForTest(): Promise<
    boolean | undefined
  > {
    this._probeAttemptFromTurn = true;
    this._probeAttempt = undefined;
    await this.testChat("start an attempt from inside this turn");
    const probe = this._probeAttempt as
      | { runId: string; insideTurn: boolean | undefined }
      | undefined;
    if (!probe) return undefined;
    await this.tasks.wait(probe.runId, { timeoutMs: 10_000 });
    return probe.insideTurn;
  }

  override async _chatRecoveryContinue(
    data?: Parameters<Think["_chatRecoveryContinue"]>[0]
  ): Promise<void> {
    if (
      (data as { probe?: boolean } | undefined)?.probe &&
      this._probeAttempt
    ) {
      // The guard a recovery's own turn meets: it reads the context
      // itself, whether or not that turn is still the running one.
      try {
        (
          this as unknown as {
            _assertNotInsideAdmittedTurn(trigger: string): void;
          }
        )._assertNotInsideAdmittedTurn("recovery-continue");
        this._probeAttempt.insideTurn = false;
      } catch {
        this._probeAttempt.insideTurn = true;
      }
      return;
    }
    // A test can keep the recovery's turn from starting until it lets go;
    // a recovery that arrived (from its schedule) while held is counted.
    if (this._recoveryTurnGateForTest) {
      this._recoveryContinuesHeldForTest += 1;
      await this._recoveryTurnGateForTest;
    }
    return super._chatRecoveryContinue(data);
  }

  private _recoveryTurnGateForTest: Promise<void> | null = null;
  private _recoveryContinuesHeldForTest = 0;

  override beforeTurn(
    ctx: TurnContext
  ): TurnConfig | void | Promise<TurnConfig | void> {
    if (this._probeAttemptFromTurn) {
      this._probeAttemptFromTurn = false;
      const runId = `probe-attempt-${crypto.randomUUID()}`;
      this._probeAttempt = { runId, insideTurn: undefined };
      // Started from inside the turn, and not awaited by it.
      void this.tasks.run(
        "__cf_internal_chat_recovery",
        {
          callback: "_chatRecoveryContinue",
          data: { probe: true },
          delaySeconds: 0
        },
        { runId, start: "now" }
      );
    }
    if (this._beforeTurnAbortWait) {
      const signal = ctx.abortSignal;
      this._beforeTurnAbortWait();
      return new Promise<never>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true
        });
      });
    }
    this._beforeTurnLog.push({
      system: ctx.system,
      toolNames: Object.keys(ctx.tools),
      continuation: ctx.continuation,
      body: ctx.body as RpcJsonObject | undefined
    });
    this._beforeTurnMessagesJson.push(JSON.stringify(ctx.messages));
    const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
    this._turnIdentityLog.push({
      input: JSON.stringify(lastUser?.content ?? null),
      requestId: ctx.requestId ?? null,
      trigger: ctx.trigger ?? null,
      hasAbortSignal: ctx.abortSignal instanceof AbortSignal,
      activeRequestId: this.activeTurn?.requestId ?? null,
      activeTrigger: this.activeTurn?.trigger ?? null,
      messengerThreadId: ctx.messenger?.thread.id ?? null,
      getMessengerThreadId: this.getMessengerContext()?.thread.id ?? null
    });
    this._capturedTurnChannels.push(this.activeChannel?.channelId ?? "");
    this._capturedTurnMetadata.push(this.activeTurnMetadata);
    if (
      this._beforeTurnThrowChannel !== null &&
      this.activeChannel?.channelId === this._beforeTurnThrowChannel
    ) {
      throw new Error(`beforeTurn failed on ${this._beforeTurnThrowChannel}`);
    }
    if (this._stashInBeforeTurnForTest !== undefined) {
      this.stash(this._stashInBeforeTurnForTest);
    }
    // A stash a test asked of the next turn, held in storage.
    const stashOnce = this.ctx.storage.kv.get<string>("test:stash-next-turn");
    if (stashOnce !== undefined) {
      this.ctx.storage.kv.delete("test:stash-next-turn");
      this.stash(stashOnce);
    }
    const hold = this._messengerTurnHold;
    if (hold) {
      this._messengerTurnHold = undefined;
      return this._holdMessengerTurn(hold);
    }
    if (this._turnConfigOverride) return this._turnConfigOverride;
  }

  private _messengerTurnHold:
    | { entered: () => void; release: Promise<void> }
    | undefined;
  private _heldMessengerThreadId: string | null = null;

  private async _holdMessengerTurn(hold: {
    entered: () => void;
    release: Promise<void>;
  }): Promise<TurnConfig | void> {
    hold.entered();
    await hold.release;
    this._heldMessengerThreadId = this.getMessengerContext()?.thread.id ?? null;
    if (this._turnConfigOverride) return this._turnConfigOverride;
  }

  async getHeldMessengerThreadIdForTest(): Promise<string | null> {
    return this._heldMessengerThreadId;
  }

  async getCapturedTurnChannelsForTest(): Promise<string[]> {
    return this._capturedTurnChannels;
  }

  async getTurnIdentityLogForTest(): Promise<TurnIdentityLogEntry[]> {
    return this._turnIdentityLog;
  }

  async getResponseRequestIdsForTest(): Promise<string[]> {
    return this._responseLog.map((response) => response.requestId);
  }

  async getActiveTurnForTest(): Promise<ActiveTurn | null> {
    return this.activeTurn ?? null;
  }

  private _gatewayForTest: GatewayOptions | undefined;
  private _fakeAIBinding: Ai | undefined;
  private _gatewayModels: string[] = [];

  override getGateway(model: string): GatewayOptions | undefined {
    this._gatewayModels.push(model);
    return this._gatewayForTest;
  }

  override getAIBinding(): Ai {
    if (this._missingAIBindingForTest) {
      throw new Error("no AI binding in this test");
    }
    return this._fakeAIBinding ?? super.getAIBinding();
  }

  private _stringModelForTest: string | undefined;
  private _missingAIBindingForTest = false;

  /**
   * The default model is a string with no AI binding to build it, and
   * `beforeTurn` supplies its own model: the turn must not resolve the default.
   */
  async testChatWithBeforeTurnModelOverrideForTest(): Promise<{
    result: TestChatResult;
    gatewayModels: string[];
  }> {
    this._stringModelForTest = "@cf/qwen/qwen3.8-27b";
    this._missingAIBindingForTest = true;
    this._gatewayModels = [];
    this._turnConfigOverride = { model: createMockModel("from override") };
    try {
      const result = await this.testChat("override the model");
      return { result, gatewayModels: this._gatewayModels };
    } finally {
      this._stringModelForTest = undefined;
      this._missingAIBindingForTest = false;
      this._turnConfigOverride = null;
    }
  }

  async resolveModelWithAsyncGatewayForTest(): Promise<string> {
    const gateway = Promise.resolve({ id: "async" });
    this.getGateway = () => gateway as unknown as GatewayOptions;
    try {
      this.resolveModel("@cf/qwen/qwen3.8-27b");
      return "resolved";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      delete (this as { getGateway?: unknown }).getGateway;
    }
  }

  /**
   * #2321: a stamped `createdAt` must survive the recovery continuation that
   * extends the interrupted assistant message. `continuationMetadata` is
   * added by the continuation's writer on top of the original stamp.
   */
  async testRecoveryExtensionMetadataForTest(
    continuationMetadata: Record<string, unknown> = { resumed: true }
  ): Promise<{
    assistantMessages: number;
    metadata: string;
    writerCalls: Array<{ createdAt: number; continuation: boolean }>;
  }> {
    const writerCalls: Array<{ createdAt: number; continuation: boolean }> = [];
    this.messageMetadata = ({ part, continuation }) => {
      if (part.type !== "start") return undefined;
      const stamp = { createdAt: writerCalls.length + 1, continuation };
      writerCalls.push(stamp);
      return continuation ? { ...stamp, ...continuationMetadata } : stamp;
    };
    try {
      // The watchdog is well above the time a loaded machine takes to
      // deliver the first chunks: a stall that fires before them is a retry
      // of the question, not the continuation this test is about.
      const result = await this.testChatWithStallThenRecover(3, 500);
      // The continuation has ended before its writer calls are read.
      await this.waitUntilStable({ timeout: 8_000 });
      const assistant = (await this.getMessages()).filter(
        (message) => message.role === "assistant"
      );
      return {
        assistantMessages: result.assistantMessages,
        metadata: JSON.stringify(assistant.at(-1)?.metadata ?? null),
        writerCalls
      };
    } finally {
      this.messageMetadata = undefined;
    }
  }

  /**
   * Resolve a string model against a fake AI binding and report what reached
   * the binding: `run` options on the Workers AI path, or the gateway id on
   * the catalog gateway path. The fake throws, so no response is parsed.
   */
  async resolveModelGatewayForTest(
    model: string,
    gateway: GatewayOptions | null
  ): Promise<{ models: string[]; calls: GatewayCallForTest[] }> {
    const calls = this._installFakeAIBindingForTest();
    this._gatewayForTest = gateway ?? undefined;
    this._gatewayModels = [];
    const resolved = this.resolveModel(model) as unknown as {
      doStream(options: { prompt: unknown[] }): Promise<unknown>;
    };
    await resolved
      .doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }]
      })
      .catch(() => {});
    return { models: this._gatewayModels, calls };
  }

  /** Resolve `model` without a fake binding and report the thrown message. */
  async resolveModelErrorForTest(model: string): Promise<string | null> {
    this._fakeAIBinding = undefined;
    try {
      this.resolveModel(model);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** Whether `resolveModel` returns a `LanguageModel` object unchanged. */
  async resolveModelPassesThroughObjectForTest(): Promise<boolean> {
    const model = createMockModel("pass-through");
    return this.resolveModel(model) === model;
  }

  /**
   * Run a turn whose `beforeTurn` (or `beforeStep`) returns a string `model`
   * and report what reached the fake AI binding. The fake throws, so the turn
   * itself errors after the model is resolved and called.
   */
  async runTurnWithStringModelForTest(
    hook: "beforeTurn" | "beforeStep",
    model: string
  ): Promise<{ models: string[]; calls: GatewayCallForTest[] }> {
    const calls = this._installFakeAIBindingForTest();
    this._gatewayForTest = undefined;
    this._gatewayModels = [];
    if (hook === "beforeTurn") {
      this._turnConfigOverride = { model };
    } else {
      this._stepConfigOverride = { model };
    }
    try {
      await this.runTurn({ input: "hi" });
    } catch {
      // The fake binding throws; only the resolved calls matter here.
    } finally {
      this._turnConfigOverride = null;
      this._stepConfigOverride = null;
    }
    return { models: this._gatewayModels, calls };
  }

  private _installFakeAIBindingForTest(): GatewayCallForTest[] {
    const calls: GatewayCallForTest[] = [];
    this._fakeAIBinding = {
      run: async (
        runModel: string,
        _inputs: unknown,
        options?: { gateway?: GatewayOptions }
      ) => {
        calls.push({
          kind: "run",
          model: runModel,
          gateway: options?.gateway ?? null
        });
        throw new Error("fake AI binding");
      },
      gateway: (id: string) => {
        calls.push({ kind: "gateway", model: null, gateway: { id } });
        return {
          run: async () => {
            throw new Error("fake AI gateway");
          }
        };
      }
    } as unknown as Ai;
    return calls;
  }

  async runConcurrentMessengerTurnsForTest(): Promise<void> {
    const context = (threadId: string): MessengerContext => ({
      capabilities: {},
      kind: "direct-message",
      messengerId: "fake",
      provider: "fake",
      thread: {
        id: threadId,
        isDirectMessage: true,
        providerThreadId: threadId
      }
    });
    let entered!: () => void;
    const enteredA = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    this._messengerTurnHold = {
      entered,
      release: new Promise<void>((resolve) => {
        release = resolve;
      })
    };
    const turnA = this.chatWithMessengerContext(
      "from thread a",
      new TestCollectingCallback(),
      context("thread-a")
    );
    await enteredA;
    const turnB = this.chatWithMessengerContext(
      "from thread b",
      new TestCollectingCallback(),
      context("thread-b")
    );
    release();
    await Promise.all([turnA, turnB]);
  }

  async getCapturedTurnMetadataForTest(): Promise<
    (Record<string, unknown> | undefined)[]
  > {
    return this._capturedTurnMetadata;
  }

  async getActiveTurnMetadataForTest(): Promise<
    Record<string, unknown> | undefined
  > {
    return this.activeTurnMetadata;
  }

  async runChatTurnForTest(options: {
    input?: string;
    channel?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.chat(options.input ?? "hi", new TestCollectingCallback(), {
      channel: options.channel,
      metadata: options.metadata
    });
  }

  async persistIncomingMessageForTest(msg: UIMessage): Promise<void> {
    await (
      this as unknown as {
        _persistIncomingMessage(m: UIMessage): Promise<void>;
      }
    )._persistIncomingMessage(msg);
  }

  async runChannelTurnForTest(options: {
    input?: string;
    channel?: string;
    continuation?: boolean;
  }): Promise<void> {
    if (options.continuation) {
      await this.runTurn({ continuation: true, channel: options.channel });
      return;
    }
    await this.runTurn({
      input: options.input ?? "hi",
      channel: options.channel
    });
  }

  async renderAttachmentsForTest(
    attachments: import("../../think").ReplyAttachment[]
  ): Promise<UIMessage[]> {
    await (
      this as unknown as {
        _renderChannelAttachments(
          a: import("../../think").ReplyAttachment[]
        ): Promise<void>;
      }
    )._renderChannelAttachments(attachments);
    return this.getMessages();
  }

  /**
   * Queue continuations, in order, behind a held turn so none of them starts
   * before the last is admitted.
   */
  async runQueuedContinuationsForTest(
    channels: Array<string | undefined>
  ): Promise<void> {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queue = (
      this as unknown as {
        _turnQueue: {
          enqueue(id: string, fn: () => Promise<void>): Promise<unknown>;
        };
      }
    )._turnQueue;
    const blocker = queue.enqueue(crypto.randomUUID(), () => gate);
    const runs: Promise<unknown>[] = [];
    for (const channel of channels) {
      runs.push(this.continueLastTurn(undefined, { channel }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release();
    await Promise.all([blocker, ...runs]);
  }

  /** Start continuations, in order, without waiting for any to finish. */
  async runConcurrentContinuationsForTest(
    channels: Array<string | undefined>
  ): Promise<void> {
    await Promise.all(
      channels.map((channel) => this.continueLastTurn(undefined, { channel }))
    );
  }

  async getAutoContinuationChannelForTest(): Promise<string | undefined> {
    return (
      this as unknown as { _channelForAutoContinuation(): string | undefined }
    )._channelForAutoContinuation();
  }

  async resetCapturedTurnChannelsForTest(): Promise<void> {
    this._capturedTurnChannels = [];
  }

  /** Make `beforeTurn` throw for turns on `channel` (null disables). */
  async setBeforeTurnThrowChannelForTest(
    channel: string | null
  ): Promise<void> {
    this._beforeTurnThrowChannel = channel;
  }

  async setTurnConfigOverride(config: TurnConfig | null): Promise<void> {
    this._turnConfigOverride = config;
  }

  async setSendReasoningDefault(sendReasoning: boolean): Promise<void> {
    this.sendReasoning = sendReasoning;
  }

  /**
   * Set a `TurnConfig.output` override using the AI SDK's `Output.text()`
   * helper. The Output spec contains promises and other non-cloneable
   * fields, so it must be constructed inside the DO process — this RPC
   * exists so tests can opt into it without sending the spec across the
   * DO boundary.
   */
  async setTurnConfigOutputText(): Promise<void> {
    this._turnConfigOverride = { output: Output.text(), activeTools: [] };
  }

  /** Like `setTurnConfigOutputText`, with an `Output.object` spec. */
  /** A schema whose transform makes the answer a bigint. */
  async setTurnConfigOutputBigInt(): Promise<void> {
    this._turnConfigOverride = {
      output: Output.object({
        schema: z.object({
          answer: z.string().transform((value) => BigInt(value))
        }),
        name: "Answer"
      }),
      activeTools: []
    };
  }

  /** A wait-mode turn's output answer, as its type and its text. */
  async runTurnOutputAnswerForTest(input: string): Promise<string> {
    const result = await this.runTurn({ input });
    const answer = (result as { output?: { answer?: unknown } }).output?.answer;
    return `${typeof answer} ${String(answer)}`;
  }

  async setTurnConfigOutputObject(): Promise<void> {
    this._turnConfigOverride = {
      output: Output.object({
        schema: z.object({ answer: z.string() }),
        name: "Answer"
      }),
      activeTools: []
    };
  }

  /** Run a wait-mode turn and return its result fields. */
  async runTurnWaitForTest(
    input: string,
    options?: { continuation?: boolean }
  ): Promise<{
    status: string;
    error?: string;
    outputJson?: string;
    messageText?: string;
  }> {
    const result = await this.runTurn(
      options?.continuation ? { continuation: true } : { input }
    );
    const text = result.message?.parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    return {
      status: result.status,
      ...(result.error !== undefined && { error: result.error }),
      ...("output" in result && { outputJson: JSON.stringify(result.output) }),
      ...(text !== undefined && { messageText: text })
    };
  }

  /**
   * Sets a per-turn `experimental_transform` that upper-cases every `text-delta`
   * part flowing through the stream. The transform is constructed inside the DO
   * (it's a function and can't cross the RPC boundary). A test asserts the
   * persisted assistant text is upper-cased, proving the transform was forwarded
   * to `streamText` and applied. Regression for #1714.
   */
  async setTurnConfigTransform(): Promise<void> {
    this._turnConfigOverride = {
      experimental_transform: () =>
        new TransformStream({
          transform(chunk, controller) {
            if (chunk.type === "text-delta") {
              controller.enqueue({ ...chunk, text: chunk.text.toUpperCase() });
            } else {
              controller.enqueue(chunk);
            }
          }
        })
    };
  }

  override async beforeStep(
    ctx: PrepareStepContext
  ): Promise<StepConfig | void> {
    this._beforeStepLog.push({
      stepNumber: ctx.stepNumber,
      previousStepCount: ctx.steps.length,
      messageCount: ctx.messages.length,
      modelId:
        ((ctx.model as Record<string, unknown>).modelId as string) ?? "unknown"
    });
    if (this._beforeStepAsyncDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this._beforeStepAsyncDelayMs));
    }
    if (this._beforeStepGate) {
      this._beforeStepGateEntered = true;
      this._onBeforeStepEntered?.();
      await this._beforeStepGate;
    }
    if (this.ctx.storage.kv.get<boolean>("test:wait-for-release") === true) {
      if (!this.recoveredTurnReleased) {
        await new Promise<void>((resolve) => {
          this.onRecoveredTurnReleased = resolve;
        });
      }
      this.ctx.storage.kv.delete("test:wait-for-release");
    }
    if (this.ctx.storage.kv.get<boolean>("test:wait-for-tail") === true) {
      if (!this.tailOpened) {
        await new Promise<void>((resolve) => {
          this.onTailOpened = resolve;
        });
      }
      this.ctx.storage.kv.delete("test:wait-for-tail");
    }
    if (this._stepConfigOverride) return this._stepConfigOverride;
  }

  async setStepConfigOverride(config: StepConfig | null): Promise<void> {
    this._stepConfigOverride = config;
  }

  /** Every step's `beforeStep` returns these provider options. */
  async setStepProviderOptionsForTest(
    providerOptions: Record<string, Record<string, string | number>>
  ): Promise<void> {
    // SAFETY: `StepConfig` is typed from the AI SDK's `PrepareStepResult`,
    // whose `| undefined` on v7 leaves only `model` in the derived type.
    this._stepConfigOverride = { providerOptions } as StepConfig;
  }

  async setStepModelOverride(response: string): Promise<void> {
    this._stepConfigOverride = { model: createMockModel(response) };
  }

  async setBeforeStepAsyncDelay(ms: number): Promise<void> {
    this._beforeStepAsyncDelayMs = ms;
  }

  /**
   * Arm a promise gate that parks the next `beforeStep` until released. Tests
   * use it to hold a turn deterministically in flight — instead of racing a
   * wall-clock delay — while they reset or cancel from outside the turn.
   */
  async holdBeforeStepForTest(): Promise<void> {
    this._beforeStepGateEntered = false;
    this._beforeStepGate = new Promise((resolve) => {
      this._releaseBeforeStepGate = resolve;
    });
  }

  /** Whether a turn is currently parked inside the armed `beforeStep` gate. */
  async hasEnteredBeforeStepForTest(): Promise<boolean> {
    return this._beforeStepGateEntered;
  }

  /**
   * One `saveMessages` turn stopped through its public `signal`: before it
   * starts, or once its message is stored (parked before its model step).
   * Its status, and how many messages the chat holds after it.
   */
  async saveMessagesStoppedForTest(
    when: "before" | "after-store"
  ): Promise<{ status: string; stored: number }> {
    const controller = new AbortController();
    if (when === "before") controller.abort(new Error("stopped before"));
    else await this.holdBeforeStepForTest();
    const turn = this.saveMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "Stop me" }]
        }
      ],
      { signal: controller.signal }
    );
    if (when === "after-store") {
      if (!this._beforeStepGateEntered) {
        await new Promise<void>((resolve) => {
          this._onBeforeStepEntered = resolve;
        });
      }
      this._onBeforeStepEntered = undefined;
      controller.abort(new Error("stopped after the message was stored"));
      await this.releaseBeforeStepForTest();
    }
    const result = await turn;
    return {
      status: result.status,
      stored: (await this.getMessages()).length
    };
  }

  /** Release the parked turn (and disarm the gate for later steps). */
  async releaseBeforeStepForTest(): Promise<void> {
    const release = this._releaseBeforeStepGate;
    this._beforeStepGate = null;
    this._releaseBeforeStepGate = null;
    release?.();
  }

  async resetTurnStateForTest(): Promise<void> {
    this.resetTurnState();
  }

  override onStepFinish(ctx: StepContext): void {
    // Capture a few fields from the full StepResult to confirm the
    // AI SDK shape is reaching the hook (text, finishReason, real usage,
    // and the typed tool call/result arrays).
    this._stepLog.push({
      finishReason: ctx.finishReason,
      text: ctx.text,
      toolCallCount: ctx.toolCalls.length,
      toolResultCount: ctx.toolResults.length,
      inputTokens: ctx.usage?.inputTokens ?? 0,
      outputTokens: ctx.usage?.outputTokens ?? 0
    });
  }

  override onChunk(_ctx: ChunkContext): void {
    this._chunkCount++;
  }

  async getBeforeTurnLog(): Promise<
    Array<{
      system: string;
      toolNames: string[];
      continuation: boolean;
      body?: RpcJsonObject;
    }>
  > {
    return this._beforeTurnLog;
  }

  async getLastBeforeTurnMessagesJson(): Promise<string | null> {
    const log = this._beforeTurnMessagesJson;
    return log.length > 0 ? log[log.length - 1] : null;
  }

  async getStepLog(): Promise<
    Array<{
      finishReason: string;
      text: string;
      toolCallCount: number;
      toolResultCount: number;
      inputTokens: number;
      outputTokens: number;
    }>
  > {
    return this._stepLog;
  }

  async getLastModelCallSettings(): Promise<CapturedModelCallSettings | null> {
    return this._lastModelCallSettings;
  }

  /** Each model call's prompt as `role: text` lines, oldest first. */
  async getModelPromptsForTest(): Promise<string[][]> {
    return this._modelPromptsForTest;
  }

  private _modelPromptToolNamesForTest: string[][] = [];

  /** The tools each model call's prompt names, oldest call first. */
  async getModelPromptToolNamesForTest(): Promise<string[][]> {
    return this._modelPromptToolNamesForTest;
  }

  async getBeforeStepLog(): Promise<
    Array<{
      stepNumber: number;
      previousStepCount: number;
      messageCount: number;
      modelId: string;
    }>
  > {
    return this._beforeStepLog;
  }

  async getChunkCount(): Promise<number> {
    return this._chunkCount;
  }

  protected override _transformInferenceResult(
    result: StreamableResult
  ): StreamableResult {
    if (
      !this._errorConfig &&
      !this._stripTextResponseForTest &&
      this._stallAfterChunks == null &&
      this._streamChunkDelayMs == null &&
      this._midStreamHookForTest == null
    )
      return result;

    let config = this._errorConfig;
    if (config && this._errorAttemptsRemaining != null) {
      if (this._errorAttemptsRemaining > 0) {
        this._errorAttemptsRemaining--;
      } else {
        config = null;
      }
    }
    const stripText = this._stripTextResponseForTest;
    // Per-inference stall gating: if attempt-limited (#1626), only stall while
    // attempts remain (decrement here so the continuation inference streams).
    let willStall = this._stallAfterChunks != null;
    if (willStall && this._stallAttemptsRemaining != null) {
      if (this._stallAttemptsRemaining > 0) {
        this._stallAttemptsRemaining--;
      } else {
        willStall = false;
      }
    }
    const stallAfter = willStall ? this._stallAfterChunks : null;
    if (willStall && this._stallWithFinalAnswerOnlyForTest) {
      this._finalAnswerCallsStalledForTest++;
    }
    const stallPrefix: unknown[] =
      willStall && this._stallWithFinalAnswerOnlyForTest
        ? [
            { type: "start" },
            {
              type: "tool-input-start",
              toolCallId: "final-answer-1",
              toolName: "think_final_answer"
            }
          ]
        : [];
    const chunkDelayMs = this._streamChunkDelayMs;
    const abortAll = () => this.cancelAllChats();
    let midStreamHook = willStall ? null : this._midStreamHookForTest;
    if (midStreamHook) this._midStreamHookForTest = null;

    return {
      toUIMessageStream(options?: {
        sendReasoning?: boolean;
        onError?: (error: unknown) => string;
      }) {
        // `StreamableResult.toUIMessageStream()` returns an `AsyncIterable`
        // (not a `ReadableStream`), so consume it via its async iterator
        // rather than `getReader()`.
        const iterator = (
          result.toUIMessageStream(options) as AsyncIterable<unknown>
        )[Symbol.asyncIterator]();
        let chunkCount = 0;
        let shouldThrow = false;
        let erroredInStream = false;

        const wrapped: AsyncIterable<unknown> = {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                const prefix = stallPrefix.shift();
                if (prefix !== undefined) {
                  return { done: false as const, value: prefix };
                }
                // Simulate a parked/hung provider: emit `stallAfter` chunks,
                // then never resolve. The stall watchdog must abort the turn.
                if (stallAfter != null && chunkCount >= stallAfter) {
                  return new Promise<IteratorResult<unknown>>(() => {});
                }
                // Simulate a slow-but-steady stream: each chunk arrives after a
                // delay. With a watchdog timeout larger than the delay, the
                // watchdog must reset on every chunk and never fire.
                if (chunkDelayMs != null) {
                  await new Promise((r) => setTimeout(r, chunkDelayMs));
                }
                if (erroredInStream) {
                  return { done: true as const, value: undefined };
                }
                while (true) {
                  if (shouldThrow && config) {
                    await iterator.return?.();
                    if (config.abortFirst) abortAll();
                    if (config.inStream) {
                      erroredInStream = true;
                      const errorText =
                        config.error === undefined
                          ? config.message
                          : (options?.onError?.(config.error) ??
                            config.message);
                      return {
                        done: false as const,
                        value: { type: "error", errorText }
                      };
                    }
                    throw (
                      config.error ?? new SimulatedChatError(config.message)
                    );
                  }
                  const { done, value } = await iterator.next();
                  if (done) return { done: true as const, value: undefined };
                  // Count from the first chunk of content. A reply cut off
                  // before it has any (after `start` and `start-step` alone)
                  // holds nothing and is not stored, and these tests are
                  // about a partial reply that is.
                  const type = (value as { type?: string } | null)?.type;
                  if (type !== "start" && type !== "start-step") chunkCount++;
                  if (
                    midStreamHook &&
                    chunkCount === midStreamHook.afterChunks
                  ) {
                    const { run } = midStreamHook;
                    midStreamHook = null;
                    await run();
                  }
                  if (config && chunkCount >= config.afterChunks) {
                    shouldThrow = true;
                  }
                  if (
                    stripText &&
                    value != null &&
                    typeof value === "object" &&
                    "type" in value &&
                    (value.type === "text-start" ||
                      value.type === "text-delta" ||
                      value.type === "text-end")
                  ) {
                    continue;
                  }
                  return { done: false as const, value };
                }
              },
              async return() {
                await iterator.return?.();
                return { done: true as const, value: undefined };
              }
            };
          }
        };

        return wrapped;
      }
    };
  }

  // ── Test-specific public methods ───────────────────────────────
  // These are callable via DurableObject RPC stubs (no @callable needed).

  /**
   * Simulate an in-flight resumable stream without actually running a
   * turn. Used by the `onConnect` broadcast regression tests — the
   * suspended state lets a fresh WebSocket observe what the server
   * sends on connect mid-stream.
   */
  async testStartResumableStream(requestId: string): Promise<string> {
    return this._replyStreams.start(requestId);
  }

  async testStoreResumableChunk(streamId: string, body: string): Promise<void> {
    this._replyStreams.storeChunk(streamId, body);
    this._replyStreams.flushBuffer();
  }

  /**
   * Offer a live stream to the connection, which never ACKs, then end the
   * stream with `close` and broadcast its done frame on the chat channel.
   */
  async testEndStreamOfferedWithoutAck(
    requestId: string,
    close: "finish" | "complete" | "error"
  ): Promise<void> {
    const streamId = this._replyStreams.start(requestId);
    const [connection] = [...this.getConnections()];
    if (!connection) {
      throw new Error(
        "ThinkTestAgent.testEndStreamOfferedWithoutAck requires a connection"
      );
    }
    // SAFETY: This test-only method drives Think's private resume and
    // broadcast paths with a real connection returned by this Agent instance.
    const internals = this as unknown as {
      _resumeHandshake(): {
        notifyStreamResuming(connection: Connection): void;
      };
      _frames: { broadcast(message: Record<string, unknown>): void };
    };
    internals._resumeHandshake().notifyStreamResuming(connection);
    if (close === "finish") {
      this["_replyStreams"].finish(streamId);
      this._replyStreams.finalizePending();
    } else if (close === "complete") {
      this["_replyStreams"].complete(streamId);
    } else {
      this["_replyStreams"].error(streamId);
    }
    internals._frames.broadcast({
      type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
      id: requestId,
      done: true,
      body: ""
    });
  }

  /** Emit the real resume notification followed by a terminal broadcast. */
  async testSendStreamResumingBeforeTerminal(requestId: string): Promise<void> {
    const streamId = this._replyStreams.start(requestId);
    const [connection] = [...this.getConnections()];
    if (!connection) {
      throw new Error(
        "ThinkTestAgent.testSendStreamResumingBeforeTerminal requires a connection"
      );
    }

    // SAFETY: This test-only method drives Think's private resume path with a
    // real connection returned by this Agent instance.
    (
      this as unknown as {
        _resumeHandshake(): {
          notifyStreamResuming(connection: Connection): void;
        };
      }
    )
      ._resumeHandshake()
      .notifyStreamResuming(connection);
    this._replyStreams.complete(streamId);
    this.broadcast(
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
        id: requestId,
        done: true,
        body: ""
      })
    );
  }

  /** Pair with `testStartResumableStream` — clean up the simulated stream. */
  async testCompleteResumableStream(streamId: string): Promise<void> {
    this._replyStreams.complete(streamId);
  }

  /**
   * Persist a durable terminal record exactly as recovery exhaustion does
   * (#1645), so a test can drive the reconnect path without a full
   * deploy-churn exhaustion.
   */
  async recordTerminalForTest(requestId: string, body: string): Promise<void> {
    await (
      this as unknown as {
        _recordTerminalChatStatus: (
          status: "interrupted",
          requestId: string,
          body: string
        ) => Promise<void>;
      }
    )._recordTerminalChatStatus("interrupted", requestId, body);
  }

  /**
   * Stand in for a child restarted mid-run (#2298): a persisted in-flight
   * agent-tool run with empty in-memory state, rebound to a recovery turn's
   * request id, whose chunk is then broadcast.
   */
  async broadcastRecoveredAgentToolChunkForTest(
    eventDelivery: "full" | "terminal"
  ): Promise<void> {
    this["_agentToolRuns"].store.ensure();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, status, started_at, event_delivery)
      VALUES (${crypto.randomUUID()}, 'pre-restart', 'running', ${Date.now()},
        ${eventDelivery === "terminal" ? "terminal" : null})
    `;
    this["_agentToolRuns"].rebind("recovered-request", "pre-restart");
    this.broadcast(
      JSON.stringify({
        type: "cf_agent_use_chat_response",
        id: "recovered-request",
        body: JSON.stringify({ type: "text-delta", id: "t", delta: "hi" }),
        done: false
      })
    );
  }

  /** Read the durable terminal record (#1645) so a test can assert it is
   *  cleared when the conversation is cleared. */
  async getPendingChatTerminalForTest(): Promise<{
    requestId: string;
    body: string;
  } | null> {
    return (
      (await this.ctx.storage.get<{ requestId: string; body: string }>(
        "cf:chat:last-terminal"
      )) ?? null
    );
  }

  async getLatestStreamStatusForTest(): Promise<string | null> {
    return this._replyStreams.getAllStreamMetadata()[0]?.status ?? null;
  }

  /** Store a `think_config` value, as an earlier isolate would have. */
  async seedThinkConfigRowForTest(key: string, value: string): Promise<void> {
    this["_cfConfig"].set(key, value);
  }

  /** A raw `think_config` value, or null when no row holds the key. */
  async thinkConfigRowForTest(key: string): Promise<string | null> {
    const rows = this.sql<{ value: string }>`
      SELECT value FROM think_config WHERE key = ${key}
    `;
    return rows[0]?.value ?? null;
  }

  /**
   * Recovery as an app sees it, on both Thinks: the model stalls on its
   * first `stalledCalls` calls after `afterParts` parts, the turn runs, and
   * the agent is waited on until it is stable. Only public API is read.
   */
  async stallRecoveryForTest(options: {
    afterParts: number;
    stalledCalls: number;
    timeoutMs: number;
    /** Arm the watchdog through `beforeTurn` only, the instance's left off. */
    perTurn?: boolean;
    recovery?: ChatRecoveryOptions | "throw" | "throw-sql";
    chatRecovery?: ChatRecoveryConfig;
    /** Data the turn stashes from `beforeTurn`, for its recovery. */
    stash?: string;
  }): Promise<{
    first: TestChatResult;
    /** When the stalled turn started, by the agent's clock. */
    startedAt: number;
    stable: boolean;
    recoveryCalls: ThinkTestAgent["_recoveryCallsForTest"];
    roles: string[];
    lastAssistantText: string;
    modelCalls: number;
    /** When the turn was asked for. */
    askedAt: number;
  }> {
    const callsBefore = this._modelPromptsForTest.length;
    this._modelStallForTest = {
      afterParts: options.afterParts,
      calls: options.stalledCalls
    };
    const turnConfig = this._turnConfigOverride;
    if (options.perTurn) {
      this._turnConfigOverride = {
        ...turnConfig,
        chatStreamStallTimeoutMs: options.timeoutMs
      };
    } else {
      this.chatStreamStallTimeoutMs = options.timeoutMs;
    }
    this._recoveryHookForTest = options.recovery ?? null;
    this._recoveryCallsForTest = [];
    const chatRecovery = this.chatRecovery;
    if (options.chatRecovery !== undefined) {
      this.chatRecovery = options.chatRecovery;
    }
    const stash = this._stashInBeforeTurnForTest;
    if (options.stash !== undefined) {
      this._stashInBeforeTurnForTest = options.stash;
    }
    const startedAt = Date.now();
    try {
      const askedAt = Date.now();
      const first = await this.testChat("stall, then recover");
      const stable = await this.waitUntilStable({ timeout: 8_000 });
      const messages = await this.getMessages();
      const last = messages.filter((m) => m.role === "assistant").at(-1);
      return {
        first,
        startedAt,
        stable,
        recoveryCalls: this._recoveryCallsForTest,
        roles: messages.map((m) => m.role),
        lastAssistantText: (last?.parts ?? [])
          .map((p) => (p.type === "text" ? p.text : ""))
          .join(""),
        modelCalls: this._modelPromptsForTest.length - callsBefore,
        askedAt
      };
    } finally {
      this._modelStallForTest = null;
      this.chatStreamStallTimeoutMs = 0;
      this._turnConfigOverride = turnConfig;
      this._recoveryHookForTest = null;
      this.chatRecovery = chatRecovery;
      this._stashInBeforeTurnForTest = stash;
    }
  }

  /**
   * Keep a stall on every model call and a `chatRecovery` whose
   * `shouldKeepRecovering` and `onExhausted` record their ids durably, for
   * as long as the agent lives; then ask once. Read the ids with
   * {@link recoveryIdsForTest}.
   */
  /**
   * The model's next call goes silent after `afterParts` parts, and the
   * stall watchdog is armed: for a turn a test starts itself, over a socket.
   */
  async armModelStallForTest(
    afterParts: number,
    timeoutMs: number
  ): Promise<void> {
    this._modelStallForTest = { afterParts, calls: 1 };
    this.chatStreamStallTimeoutMs = timeoutMs;
    this._recoveryCallsForTest = [];
  }

  /**
   * Every model call from now on stalls after two parts, and recovery
   * gives up after `maxAttempts` with `terminalMessage`.
   */
  async armStallUntilGivenUpForTest(
    maxAttempts: number,
    terminalMessage: string
  ): Promise<void> {
    this._modelStallForTest = { afterParts: 2, calls: 1000 };
    this.chatStreamStallTimeoutMs = 50;
    this.chatRecovery = { maxAttempts, terminalMessage };
  }

  /** How many armed stalls the model has not gone through yet. */
  async modelStallsLeftForTest(): Promise<number> {
    return this._modelStallForTest?.calls ?? 0;
  }

  async armGiveUpForTest(maxAttempts: number): Promise<void> {
    this._modelStallForTest = { afterParts: 2, calls: 1000 };
    this.chatStreamStallTimeoutMs = 50;
    const kv = this.ctx.storage.kv;
    const record = (
      hook: string,
      ctx: { incidentId: string; streamId?: string }
    ) =>
      kv.put(STORED_RECOVERY_IDS, [
        ...(kv.get<unknown[]>(STORED_RECOVERY_IDS) ?? []),
        { hook, incidentId: ctx.incidentId, streamId: ctx.streamId ?? null }
      ]);
    this.chatRecovery = {
      maxAttempts,
      shouldKeepRecovering: (ctx: {
        incidentId: string;
        streamId?: string;
      }) => {
        record("shouldKeepRecovering", ctx);
        return true;
      },
      onExhausted: (ctx: { incidentId: string; streamId?: string }) => {
        record("onExhausted", ctx);
      }
    } as unknown as ChatRecoveryConfig;
    await this.testChat("stall, then give up");
  }

  /** The ids each recovery hook was given, in order, across resets. */
  async recoveryIdsForTest(): Promise<{
    hooks: Array<{ hook: string; incidentId: string; streamId: string | null }>;
    onChatRecovery: Array<{ incidentId: string; streamId: string }>;
  }> {
    return {
      hooks: this.ctx.storage.kv.get(STORED_RECOVERY_IDS) ?? [],
      onChatRecovery: this.ctx.storage.kv.get(STORED_RECOVERY_CALLS_IDS) ?? []
    };
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  /**
   * Run a turn and count the chat frames serialized during it, by type
   * (#2724). Counts `JSON.stringify` calls on a frame object.
   */
  async countChatFrameSerializationsForTest(
    message: string
  ): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    const stringify = JSON.stringify;
    JSON.stringify = ((...args: Parameters<typeof stringify>) => {
      const type = (args[0] as { type?: unknown } | null | undefined)?.type;
      if (
        type === "cf_agent_chat_messages" ||
        type === "cf_agent_use_chat_response"
      ) {
        counts[type] = (counts[type] ?? 0) + 1;
      }
      return stringify(...args);
    }) as typeof JSON.stringify;
    try {
      await this.testChat(message);
    } finally {
      JSON.stringify = stringify;
    }
    return counts;
  }

  private _userTextsForTest(): string[] {
    return this.messages
      .filter((message) => message.role === "user")
      .map((message) =>
        message.parts
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
      );
  }

  private async _waitForTurnQueueIdleForTest(): Promise<void> {
    await waitForThinkIdleForTest(this);
  }

  /** Start an RPC turn and park it inside `beforeStep`. */
  private async _holdActiveRpcTurnForTest(): Promise<{
    turn: Promise<void>;
    callback: TestCollectingCallback;
  }> {
    await this.holdBeforeStepForTest();
    const callback = new TestCollectingCallback();
    const turn = this.chat("active turn", callback);
    const deadline = Date.now() + 5000;
    while (!this._beforeStepGateEntered) {
      if (Date.now() > deadline) throw new Error("active turn never started");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { turn, callback };
  }

  /** Detached deliveries to `onDetachedTestDoneForTest`, by run. */
  private _detachedTestDeliveries: string[] = [];

  async onDetachedTestDoneForTest(run: { runId: string }): Promise<void> {
    this._detachedTestDeliveries.push(run.runId);
  }

  private _heldTurnForTest: Promise<void> | undefined;

  /**
   * A detached run started while a chat turn holds the chat lane. The run's
   * first attempt parks; its next check is made due for the alarm. Returns
   * the run id.
   */
  async startDetachedWhileLaneBusyForTest(): Promise<string> {
    const runId = crypto.randomUUID();
    const { turn } = await this._holdActiveRpcTurnForTest();
    this._heldTurnForTest = turn;
    await this.runAgentTool(ThinkTestAgent, {
      runId,
      input: "detached work",
      detached: { onFinish: "onDetachedTestDoneForTest" }
    });
    const ready = Date.now() + 10_000;
    const child = await this.subAgent(ThinkTestAgent, runId);
    while (Date.now() < ready) {
      const inspection = await child.inspectAgentToolRun(runId);
      if (inspection?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    this.sql`
      UPDATE cf_agents_task_runs SET next_at = ${Date.now() - 1}
      WHERE run_id = ${runId}
    `;
    this.sql`UPDATE cf_agents_jobs SET time = ${Date.now() - 1000}`;
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    return runId;
  }

  /** Release the held turn; then the deliveries that landed. */
  async releaseHeldTurnForTest(): Promise<{
    before: number;
    after: number;
  }> {
    const before = this._detachedTestDeliveries.length;
    await this.releaseBeforeStepForTest();
    await this._heldTurnForTest;
    const delivered = Date.now() + 10_000;
    while (
      this._detachedTestDeliveries.length === 0 &&
      Date.now() < delivered
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { before, after: this._detachedTestDeliveries.length };
  }

  /**
   * An RPC `chat()` waits in the queue behind a running turn. The caller
   * cancels it, or the chat is cleared, before its turn starts.
   */
  async rpcChatWhileQueuedForTest(
    action: "cancel" | "clear" | "cancel-then-clear"
  ): Promise<{
    userTexts: string[];
    steps: number;
    done: boolean;
    error: string | null;
    events: number;
  }> {
    const active = await this._holdActiveRpcTurnForTest();
    const callback = new TestCollectingCallback();
    const caller = new AbortController();
    const queued = this.chat("queued turn", callback, {
      signal: caller.signal
    });
    const deadline = Date.now() + 5000;
    while (!callback.requestId) {
      if (Date.now() > deadline) throw new Error("queued turn never accepted");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (action !== "clear") caller.abort(new Error("caller cancelled"));
    if (action !== "cancel") await this.clearMessages();
    await this.releaseBeforeStepForTest();
    await active.turn;
    await queued;
    await this._waitForTurnQueueIdleForTest();
    return {
      userTexts: this._userTextsForTest(),
      steps: this._beforeStepLog.length,
      done: callback.doneCalled,
      error: callback.errorMessage ?? null,
      events: callback.events.length
    };
  }

  /**
   * The caller cancels an RPC `chat()` while its message function is still
   * working the message out, after the turn reached the front of the queue.
   */
  async rpcChatCancelledWhileResolvingForTest(): Promise<{
    userTexts: string[];
    steps: number;
    done: boolean;
    error: string | null;
  }> {
    const callback = new TestCollectingCallback();
    const caller = new AbortController();
    await this.chat(
      async () => {
        caller.abort(new Error("caller cancelled"));
        return [
          {
            id: crypto.randomUUID(),
            role: "user" as const,
            parts: [{ type: "text" as const, text: "resolved late" }]
          }
        ];
      },
      callback,
      { signal: caller.signal }
    );
    return {
      userTexts: this._userTextsForTest(),
      steps: this._beforeStepLog.length,
      done: callback.doneCalled,
      error: callback.errorMessage ?? null
    };
  }

  /**
   * Reset this agent's isolate at the moment a recovery attempt is about to
   * record that its turn completed: the recovered turn has ended, and its
   * outcome is not written yet.
   */
  async resetBeforeRecoveryOutcomeForTest(): Promise<string> {
    const engine = (
      this as unknown as { _chatRecoveryEngine(): unknown }
    )._chatRecoveryEngine() as {
      updateIncident(id: unknown, status: string, ...rest: unknown[]): unknown;
    };
    const update = engine.updateIncident.bind(engine);
    engine.updateIncident = async (id, status, ...rest) => {
      if (status !== "completed") return update(id, status, ...rest);
      // What was written so far is on disk, as it is a moment later in a
      // real reset: the abort alone would drop it.
      await this.ctx.storage.sync();
      this.ctx.abort("test: forced reset");
      throw new Error("test: forced reset");
    };
    return this._isolateForTest;
  }

  /** Differs after each reset of this agent's isolate. */
  private readonly _isolateForTest = crypto.randomUUID();

  async isolateForTest(): Promise<string> {
    return this._isolateForTest;
  }

  /** Stream the next turns slowly, one chunk every `delayMs`. */
  #runReads = 0;
  /**
   * Count the reads of an operation's state on the harness, if this agent
   * has one (the harness-backed Think): a tail that spins reads it in a loop.
   */
  async countRunReadsForTest(): Promise<void> {
    const harness = (this as unknown as { harness?: Record<string, unknown> })
      .harness;
    if (!harness) return;
    const inspection = harness.inspection as (...args: unknown[]) => unknown;
    harness.inspection = (...args: unknown[]) => {
      this.#runReads++;
      return inspection.apply(harness, args);
    };
  }
  async runReadsForTest(): Promise<number> {
    return this.#runReads;
  }

  async useSlowModelForTest(chunks: string[], delayMs: number): Promise<void> {
    this._turnConfigOverride = {
      model: createDelayedMultiChunkMockModel(chunks, delayMs)
    };
  }

  private _slowModelHold: ChunkHoldForTest | null = null;

  /**
   * As {@link useSlowModelForTest}, but the reply stops after its first
   * `after` chunks until the isolate resets: a reset then always cuts it
   * off there.
   */
  async useSlowModelHeldAfterForTest(
    chunks: string[],
    delayMs: number,
    after: number
  ): Promise<void> {
    this._slowModelHold = {
      after,
      reached: false,
      released: new Promise<void>(() => {}),
      open: () => {}
    };
    this._turnConfigOverride = {
      model: createDelayedMultiChunkMockModel(
        chunks,
        delayMs,
        this._slowModelHold
      )
    };
  }

  /** Whether the {@link useSlowModelHeldAfterForTest} reply has stopped. */
  async slowModelHeldForTest(): Promise<boolean> {
    return this._slowModelHold?.reached === true;
  }

  /**
   * The next turns' model never answers its call, and the turn carries
   * `timeout` in its `TurnConfig`: only that timeout can end the call.
   */
  async hangModelWithTurnTimeoutForTest(
    timeout: NonNullable<TurnConfig["timeout"]>
  ): Promise<void> {
    this._turnConfigOverride = {
      model: createAbortAwareMockModel("connect", () => {}),
      timeout
    };
  }

  private _modelConnectingForTest = false;

  /**
   * The next turns' model never answers its call: the turn waits on the
   * provider's connect, with no stream begun, until it is reset.
   */
  async hangModelAtConnectForTest(): Promise<void> {
    this._modelConnectingForTest = false;
    this._turnConfigOverride = {
      model: createAbortAwareMockModel("connect", () => {
        this._modelConnectingForTest = true;
      })
    };
  }

  /** Whether a turn's model call is waiting on the provider's connect. */
  async modelConnectingForTest(): Promise<boolean> {
    return this._modelConnectingForTest;
  }

  private _progressingForTest = false;
  private _progressCallsForTest = 0;
  private _exhaustedForTest: Array<{
    reason: string;
    terminalMessage: string;
    recoveryRootRequestId: string;
    partialText: string;
  }> = [];

  /**
   * Stall the next `stalledCalls` model streams after `afterParts` parts,
   * with `chatRecovery` set for as long as the agent lives: unlike
   * `stallRecoveryForTest`, nothing is put back, so the attempts recovery
   * schedules for later run under the same stall and the same config. Start
   * the turn with `testChat`, then read `recoveryProgressForTest`.
   */
  async armLastingStallForTest(options: {
    afterParts: number;
    stalledCalls: number;
    timeoutMs: number;
    maxAttempts: number;
    keepRecovering?: boolean;
    /** Each model call writes new text, so each attempt makes progress. */
    progressing?: boolean;
    /** `chatRecovery.maxRecoveryWork`: the work budget across attempts. */
    maxRecoveryWork?: number;
    /** `chatRecovery.noProgressTimeoutMs`: how long recovery may go without progress. */
    noProgressTimeoutMs?: number;
    /** `onExhausted` throws after it records its call. */
    exhaustedThrows?: boolean;
  }): Promise<void> {
    this._progressingForTest = options.progressing === true;
    this._progressCallsForTest = 0;
    this._modelStallForTest = {
      afterParts: options.afterParts,
      calls: options.stalledCalls
    };
    this.chatStreamStallTimeoutMs = options.timeoutMs;
    this._recoveryCallsForTest = [];
    this._exhaustedForTest = [];
    this.chatRecovery = {
      maxAttempts: options.maxAttempts,
      ...(options.maxRecoveryWork !== undefined && {
        maxRecoveryWork: options.maxRecoveryWork
      }),
      ...(options.noProgressTimeoutMs !== undefined && {
        noProgressTimeoutMs: options.noProgressTimeoutMs
      }),
      onExhausted: (ctx: ChatRecoveryExhaustedContext) => {
        this._exhaustedForTest.push({
          reason: ctx.reason,
          terminalMessage: ctx.terminalMessage,
          recoveryRootRequestId: ctx.recoveryRootRequestId,
          partialText: ctx.partialText
        });
        if (options.exhaustedThrows) {
          throw new Error("onExhausted failed");
        }
      },
      ...(options.keepRecovering !== undefined && {
        shouldKeepRecovering: () => options.keepRecovering === true
      })
    };
  }

  /** Model calls this isolate made through the default model. */
  async modelCallsForTest(): Promise<number> {
    return this._modelPromptsForTest.length;
  }

  /** Whether the agent settles within `timeout` ms. */
  async stableWithinForTest(timeout: number): Promise<boolean> {
    return this.waitUntilStable({ timeout });
  }

  /** Where a lasting stall's recovery has got to. */
  async recoveryProgressForTest(): Promise<{
    recoveryCalls: ThinkTestAgent["_recoveryCallsForTest"];
    exhausted: ThinkTestAgent["_exhaustedForTest"];
    roles: string[];
    lastAssistantText: string;
  }> {
    const messages = await this.getMessages();
    const last = messages.filter((m) => m.role === "assistant").at(-1);
    return {
      recoveryCalls: this._recoveryCallsForTest,
      exhausted: this._exhaustedForTest,
      roles: messages.map((m) => m.role),
      lastAssistantText: (last?.parts ?? [])
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("")
    };
  }

  /**
   * From now on, across resets: every model call streams `chunks` slowly,
   * and `chatRecovery` is `config`.
   */
  async keepAcrossResetsForTest(options: {
    chunks: string[];
    delayMs: number;
    config: {
      maxAttempts?: number;
      maxInterruptedAttempts?: number;
      noProgressTimeoutMs?: number;
    };
  }): Promise<void> {
    this.ctx.storage.kv.put(SLOW_MODEL_KEY, {
      chunks: options.chunks,
      delayMs: options.delayMs
    });
    this.ctx.storage.kv.put(RECOVERY_CONFIG_KEY, options.config);
    this.chatRecovery = options.config;
  }

  /**
   * From now on, across resets: each model call asks the client's
   * `client_action` tool, then hangs until its result is in the prompt; and
   * `chatRecovery` is `config`.
   */
  /** From now on, across resets: a client tool, then a slow continuation. */
  async askClientToolThenAnswerSlowlyForTest(): Promise<void> {
    this.ctx.storage.kv.put(SLOW_CONTINUATION_MODEL_KEY, true);
  }

  /**
   * From now on, across resets: each turn runs the server's `calc` tool,
   * then answers slowly.
   */
  async runServerToolThenAnswerSlowlyForTest(): Promise<void> {
    this.ctx.storage.kv.put(SERVER_TOOL_THEN_SLOW_KEY, true);
  }

  /**
   * From now on, across resets: the first reply stops mid-way through a
   * `calc` call's input until it is cut off; later calls answer.
   */
  async hangInToolInputForTest(): Promise<void> {
    this.ctx.storage.kv.put(TOOL_INPUT_HANGS_KEY, true);
  }

  /** Whether that reply has reached the tool's input. */
  async inToolInputForTest(): Promise<boolean> {
    return this.ctx.storage.kv.get<boolean>(TOOL_INPUT_STARTED_KEY) === true;
  }

  /**
   * From now on, across resets: the model calls the server's `slowTool`,
   * which never returns, then answers once the call is settled.
   */
  async callToolThatHangsForTest(): Promise<void> {
    this.ctx.storage.kv.put(TOOL_HANGS_KEY, true);
  }

  /**
   * As {@link callToolThatHangsForTest}, but `slowTool` returns
   * `{ done: true }` once {@link releaseSlowToolForTest} is called (in this
   * isolate). For a tab that closes while the tool runs (LC-2).
   */
  async callToolThatWaitsForTest(): Promise<void> {
    this.ctx.storage.kv.put(TOOL_HANGS_KEY, true);
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this._slowToolRelease = { promise, resolve };
  }

  /** Let a waiting `slowTool` return. */
  async releaseSlowToolForTest(): Promise<void> {
    this._slowToolRelease?.resolve();
  }

  private _slowToolRelease:
    | { promise: Promise<void>; resolve: () => void }
    | undefined;

  /**
   * From now on, across resets: the first reply reasons and then, by
   * `stage`, stops in its reasoning, opens a text part, or calls the
   * server's `slowTool` (which never returns); later calls answer.
   */
  async reasonThenHangForTest(
    stage: "reasoning" | "text-open" | "tool"
  ): Promise<void> {
    this.ctx.storage.kv.put(REASONING_HANGS_KEY, stage);
    if (stage === "tool") this.ctx.storage.kv.put(TOOL_HANGS_KEY, true);
  }

  /** The roles of each model call's prompt under that model, across resets. */
  async reasoningModelAskedForTest(): Promise<string[][]> {
    return this.ctx.storage.kv.get<string[][]>(REASONING_ASKED_KEY) ?? [];
  }

  /** How many times `slowTool`'s execute has started, across resets. */
  async slowToolRunsForTest(): Promise<number> {
    return this.ctx.storage.kv.get<number>(TOOL_RUNS_KEY) ?? 0;
  }

  override getTools(): ToolSet {
    if (this.ctx.storage.kv.get<boolean>(TOOL_HANGS_KEY)) {
      return {
        ...super.getTools(),
        slowTool: tool({
          description: "Returns when a test lets it, or never",
          inputSchema: z.object({}),
          execute: async () => {
            this.ctx.storage.kv.put(
              TOOL_RUNS_KEY,
              (this.ctx.storage.kv.get<number>(TOOL_RUNS_KEY) ?? 0) + 1
            );
            const release = this._slowToolRelease;
            if (!release) await new Promise<never>(() => {});
            await release?.promise;
            return { done: true };
          }
        })
      };
    }
    if (
      !this.ctx.storage.kv.get<boolean>(SERVER_TOOL_THEN_SLOW_KEY) &&
      !this.ctx.storage.kv.get<boolean>(TOOL_INPUT_HANGS_KEY)
    ) {
      return super.getTools();
    }
    return {
      ...super.getTools(),
      calc: tool({
        description: "Multiply by 42",
        inputSchema: z.object({ x: z.number() }),
        execute: async ({ x }) => ({ result: x * 42 })
      })
    };
  }

  async askClientToolAcrossResetsForTest(config: {
    stableTimeoutMs?: number;
  }): Promise<void> {
    this.ctx.storage.kv.put(CLIENT_TOOL_MODEL_KEY, true);
    this.ctx.storage.kv.put(RECOVERY_CONFIG_KEY, config);
    this.chatRecovery = config;
  }

  /**
   * From now on, across resets: no model call answers (the server-tool
   * model set before is dropped), and `chatRecovery` is `config`.
   */
  async hangFromNowForTest(config: {
    maxAttempts?: number;
    maxInterruptedAttempts?: number;
    noProgressTimeoutMs?: number;
  }): Promise<void> {
    this.ctx.storage.kv.delete(SERVER_TOOL_THEN_SLOW_KEY);
    await this.hangAcrossResetsForTest(config);
  }

  /** From now on, across resets: no model call answers, and `config`. */
  async hangAcrossResetsForTest(config: {
    maxAttempts?: number;
    maxInterruptedAttempts?: number;
    noProgressTimeoutMs?: number;
  }): Promise<void> {
    this.ctx.storage.kv.put(HANG_MODEL_KEY, true);
    this.ctx.storage.kv.put(RECOVERY_CONFIG_KEY, config);
    this.chatRecovery = config;
  }

  /** The last assistant message's text. */
  async lastAssistantTextForTest(): Promise<string> {
    const messages = await this.getMessages();
    const last = messages.filter((m) => m.role === "assistant").at(-1);
    return (last?.parts ?? [])
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("");
  }

  /** From now on, across resets: every onChatRecovery waits for good. */
  async holdEveryRecoveryForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:hold-every-recovery", true);
  }

  /** The next onChatRecovery waits until released, or the isolate is reset. */
  async holdRecoveryOnceForTest(): Promise<void> {
    this.ctx.storage.kv.put(RECOVERY_GATE_KEY, true);
  }

  private _releaseRecoveryHoldForTest: (() => void) | undefined;

  /** Let a held onChatRecovery return. */
  async releaseRecoveryHoldForTest(): Promise<void> {
    this._releaseRecoveryHoldForTest?.();
  }

  /** Whether an onChatRecovery is (or was) held; and its calls so far. */
  async recoveryHoldForTest(): Promise<{ held: boolean; calls: number }> {
    return {
      held: this.ctx.storage.kv.get<boolean>(RECOVERY_HELD_KEY) === true,
      calls: this.ctx.storage.kv.get<number>(RECOVERY_CALLS_KEY) ?? 0
    };
  }

  /** What onChatRecovery answers from now on, across resets. */
  async answerRecoveryForTest(answer: ChatRecoveryOptions): Promise<void> {
    this.ctx.storage.kv.put(RECOVERY_ANSWER_KEY, answer);
  }

  /** From now on, across resets: onChatRecovery throws an app error. */
  async throwInRecoveryAcrossResetsForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:recovery-throws", true);
  }

  /**
   * After the next reset, the new isolate's first model call fails as
   * `armClassifiedErrorForTest(options)` makes it fail (with a slow model
   * kept across resets): the recovery's own attempt is the one that fails.
   */
  async armClassifiedErrorAfterResetForTest(
    options: Parameters<ThinkTestAgent["armClassifiedErrorForTest"]>[0]
  ): Promise<void> {
    this.ctx.storage.kv.put("test:classified-after-reset", options);
  }

  /** The next turn stashes `data` in its beforeTurn. */
  async stashInNextTurnForTest(data: string): Promise<void> {
    this.ctx.storage.kv.put("test:stash-next-turn", data);
  }

  /** What onChatRecovery was told in this isolate, in order. */
  async recoveryCallsForTest(): Promise<
    ThinkTestAgent["_recoveryCallsForTest"]
  > {
    return this._recoveryCallsForTest;
  }

  /**
   * Start a continueLastTurn and reset the isolate while its first model
   * call waits in `beforeStep`, before it has streamed anything. The turn
   * runs again after the restart.
   */
  async resetContinuationBeforeItStreamsForTest(): Promise<void> {
    await this.holdBeforeStepForTest();
    void this.continueLastTurn().catch(() => {});
    const deadline = Date.now() + 10_000;
    while (!this._beforeStepGateEntered) {
      if (Date.now() > deadline) {
        throw new Error("the continuation never started");
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await this.ctx.storage.sync();
    this.ctx.abort("test: forced reset");
  }

  /** Reset this agent's isolate, as an eviction does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /**
   * A turn is stopped through its own signal while the model call is in
   * flight, and the provider fails the call with the signal's reason.
   * Returns everything that could tell an app the turn failed.
   */
  async stopWithReasonForTest(options: {
    entry:
      | "chat"
      | "saveMessages"
      | "continueLastTurn"
      | "abortRequest"
      | "agentTool";
    phase: "hook" | "connect" | "stream";
    reason: "none" | "string" | "error";
  }): Promise<{
    status: string | null;
    done: boolean;
    error: string | null;
    responses: string[];
    chatErrors: string[];
    agentErrors: string[];
    failedEvents: number;
    /** The agent-tool run's row, for `entry: "agentTool"`. */
    run: { status: string | null; error: string | null } | null;
  }> {
    if (options.entry === "continueLastTurn") {
      await this.testChat("first turn");
    }
    this._responseLog = [];
    this._chatErrorLog = [];
    this._agentErrorLog = [];
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    if (options.phase === "hook") {
      // App code that passes the turn's signal on from `beforeTurn`.
      this._beforeTurnAbortWait = () => markStarted();
    } else {
      this._turnConfigOverride = {
        model: createAbortAwareMockModel(options.phase, () => markStarted())
      };
    }
    // The frames a tab sees are counted by the test's own socket.
    let run: { status: string | null; error: string | null } | null = null;
    let failedEvents = 0;
    const observability = this.observability;
    this.observability = {
      emit: (event) => {
        if (event.type === "chat:request:failed") failedEvents++;
        observability?.emit(event);
      }
    };
    const caller = new AbortController();
    const stop = (requestId: string | undefined) => {
      const reason =
        options.reason === "string"
          ? "caller-stop"
          : options.reason === "error"
            ? new Error("caller-stop")
            : undefined;
      if (options.entry === "abortRequest") {
        if (!requestId) throw new Error("no request id to abort");
        this.abortRequest(requestId, reason);
      } else {
        caller.abort(reason);
      }
    };
    const callback = new TestCollectingCallback();
    try {
      let status: string | null = null;
      if (options.entry === "chat" || options.entry === "abortRequest") {
        const turn = this.chat("stop me", callback, { signal: caller.signal });
        await started;
        stop(callback.requestId);
        await turn;
      } else if (options.entry === "agentTool") {
        const runId = crypto.randomUUID();
        await this.startAgentToolRun("stop me", { runId });
        await started;
        await this.cancelAgentToolRun(
          runId,
          options.reason === "none"
            ? undefined
            : options.reason === "string"
              ? "caller-stop"
              : new Error("caller-stop")
        );
        // Until the run is settled, as its parent reads it.
        const deadline = Date.now() + 5000;
        let inspection = await this.inspectAgentToolRun(runId);
        while (
          inspection?.status !== "completed" &&
          inspection?.status !== "error" &&
          inspection?.status !== "aborted" &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          inspection = await this.inspectAgentToolRun(runId);
        }
        run = {
          status: inspection?.status ?? null,
          error: inspection?.error ?? null
        };
      } else {
        const turn =
          options.entry === "saveMessages"
            ? this.saveMessages(
                [
                  {
                    id: crypto.randomUUID(),
                    role: "user",
                    parts: [{ type: "text", text: "stop me" }]
                  }
                ],
                { signal: caller.signal }
              )
            : this.continueLastTurn(undefined, { signal: caller.signal });
        await started;
        stop(undefined);
        status = (await turn).status;
      }
      await this._waitForTurnQueueIdleForTest();
      return {
        status,
        done: callback.doneCalled,
        error: callback.errorMessage ?? null,
        responses: this._responseLog.map((response) => response.status),
        chatErrors: [...this._chatErrorLog],
        agentErrors: [...this._agentErrorLog],
        failedEvents,
        run
      };
    } finally {
      this.observability = observability;
      this._turnConfigOverride = null;
      this._beforeTurnAbortWait = null;
    }
  }

  /** The chat is cleared while an RPC `chat()` streams its reply. */
  async rpcChatClearedWhileStreamingForTest(): Promise<{
    messages: number;
    done: boolean;
    error: string | null;
  }> {
    let events = 0;
    let done = false;
    let error: string | null = null;
    let clearing: Promise<void> | undefined;
    await this.chat("streaming turn", {
      onStart() {},
      onEvent: () => {
        events++;
        if (events === 2) clearing = this.clearMessages();
      },
      onDone() {
        done = true;
      },
      onError(message: string) {
        error = message;
      }
    });
    if (!clearing) throw new Error("the reply ended before the clear");
    await clearing;
    return { messages: this.messages.length, done, error };
  }

  /**
   * An agent-tool run is cancelled while its turn waits in the queue behind
   * a running turn.
   */
  async cancelQueuedAgentToolRunForTest(): Promise<{
    status: string | null;
    userTexts: string[];
    steps: number;
  }> {
    const active = await this._holdActiveRpcTurnForTest();
    const runId = crypto.randomUUID();
    await this.startAgentToolRun("queued run", { runId });
    await this.cancelAgentToolRun(runId, "stop");
    await this.releaseBeforeStepForTest();
    await active.turn;
    const controllers = this["_agentToolRuns"].controllers;
    const deadline = Date.now() + 5000;
    while (controllers.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await this._waitForTurnQueueIdleForTest();
    return {
      status: this._readChildRunStatusForTest(runId),
      userTexts: this._userTextsForTest(),
      steps: this._beforeStepLog.length
    };
  }

  /**
   * An agent-tool run is cancelled (by `cancelAgentToolRun` or by its
   * caller's signal) while its turn waits behind a running turn, read
   * through the public API only.
   */
  async cancelQueuedRunThroughPublicApiForTest(
    by: "cancel" | "signal"
  ): Promise<{
    atCancel: { status: string | undefined; error: string | undefined };
    status: string | undefined;
    error: string | undefined;
    userTexts: string[];
    steps: number;
    activeDone: boolean;
    replies: number;
  }> {
    const active = await this._holdActiveRpcTurnForTest();
    const runId = crypto.randomUUID();
    const parent = new AbortController();
    await this.startAgentToolRun("queued run", {
      runId,
      signal: parent.signal
    });
    if (by === "cancel") await this.cancelAgentToolRun(runId, "stop");
    else parent.abort(new Error("parent stopped"));
    // Settled while the turn ahead is still held: the cancel does not wait
    // for the queue.
    let atCancel = await this.inspectAgentToolRun(runId);
    const settleBy = Date.now() + 2000;
    while (atCancel?.status === "running" && Date.now() < settleBy) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      atCancel = await this.inspectAgentToolRun(runId);
    }
    await this.releaseBeforeStepForTest();
    await active.turn;
    // Settled: a cancelled turn that wrongly started after the one ahead
    // would show in the transcript and the step count read below.
    if (!(await this.waitUntilStable({ timeout: 5000 }))) {
      throw new Error("the agent never became stable");
    }
    let inspection = await this.inspectAgentToolRun(runId);
    const deadline = Date.now() + 5000;
    while (inspection?.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      inspection = await this.inspectAgentToolRun(runId);
    }
    return {
      atCancel: { status: atCancel?.status, error: atCancel?.error },
      status: inspection?.status,
      error: inspection?.error,
      userTexts: this._userTextsForTest(),
      steps: this._beforeStepLog.length,
      // The turn ahead ran to its end: the cancel did not stop it too.
      activeDone:
        active.callback.doneCalled &&
        active.callback.errorMessage === undefined,
      replies: this.messages.filter(
        (message) =>
          message.role === "assistant" &&
          message.parts.some(
            (part) => part.type === "text" && part.text.length > 0
          )
      ).length
    };
  }

  /**
   * A cancel of a run being recovered stops what runs under the request ids
   * on its row (the recovered turn, a recovery attempt registered under the
   * first id) and nothing else on the agent.
   */
  async cancelRecoveredRunForTest(): Promise<{
    recoveredTurnAborted: boolean;
    attemptAborted: boolean;
    otherTurnAborted: boolean;
    otherAttemptAborted: boolean;
    otherSubmissionAborted: boolean;
  }> {
    const runId = crypto.randomUUID();
    await this.inspectAgentToolRun(runId);
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, root_request_id, status, started_at)
      VALUES (${runId}, 'recovered-request', 'first-request', 'running',
        ${Date.now()})
    `;
    const internals = this as unknown as {
      _turns: {
        aborts: Map<string, AbortController>;
        beginRecoveryAttempt(id: string): {
          signal: AbortSignal;
          end(): void;
        };
      };
      _submissionAbortControllers: Map<string, AbortController>;
    };
    const recoveredTurn = turnSignal(
      internals._turns.aborts,
      "recovered-request"
    );
    const otherTurn = turnSignal(internals._turns.aborts, "a-users-turn");
    const attempt = internals._turns.beginRecoveryAttempt("first-request");
    const otherAttempt = internals._turns.beginRecoveryAttempt("a-users-root");
    const otherSubmission = new AbortController();
    internals._submissionAbortControllers.set(
      "a-users-submission",
      otherSubmission
    );
    try {
      await this.cancelAgentToolRun(runId, "parent gave up");
      return {
        recoveredTurnAborted: recoveredTurn?.aborted ?? false,
        attemptAborted: attempt.signal.aborted,
        otherTurnAborted: otherTurn?.aborted ?? false,
        otherAttemptAborted: otherAttempt.signal.aborted,
        otherSubmissionAborted: otherSubmission.signal.aborted
      };
    } finally {
      attempt.end();
      otherAttempt.end();
      internals._turns.aborts.delete("recovered-request");
      internals._turns.aborts.delete("a-users-turn");
      internals._submissionAbortControllers.delete("a-users-submission");
    }
  }

  /**
   * The run was cancelled, then the isolate died before the run's turn
   * unwound, so chat recovery wakes for that turn. It must not run, and the
   * incident must say the run was cancelled.
   */
  async recoverCancelledAgentToolRunForTest(
    path: "continue" | "retry",
    cancelled = true
  ): Promise<{
    incident: { status: string; reason?: string } | null;
    steps: number;
  }> {
    await this.chat("question", new TestCollectingCallback());
    const steps = this._beforeStepLog.length;
    const runId = crypto.randomUUID();
    await this.inspectAgentToolRun(runId);
    // The run's turn was recovered once already, so the row names the
    // recovered turn. Recovery still names the turn by its first request id.
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, root_request_id, status, started_at, completed_at,
         cancelled_at)
      VALUES (${runId}, 'recovered-request', 'interrupted-request', 'aborted',
        ${Date.now()}, ${Date.now()}, ${cancelled ? Date.now() : null})
    `;
    const incidentId = crypto.randomUUID();
    const key = `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`;
    const now = Date.now();
    await this.ctx.storage.put(key, {
      incidentId,
      requestId: "recovered-request",
      recoveryRootRequestId: "interrupted-request",
      recoveryKind: path,
      attempt: 1,
      maxAttempts: 10,
      status: "scheduled",
      firstSeenAt: now,
      lastAttemptAt: now
    });
    const recovery = this as unknown as {
      _chatRecoveryContinueDetached(d: object): Promise<void>;
      _chatRecoveryRetryDetached(d: object): Promise<void>;
    };
    const data = { incidentId, originalRequestId: "interrupted-request" };
    if (path === "continue") {
      await recovery._chatRecoveryContinueDetached(data);
    } else {
      await recovery._chatRecoveryRetryDetached(data);
    }
    const incident =
      (await this.ctx.storage.get<{ status: string; reason?: string }>(key)) ??
      null;
    return {
      incident: incident
        ? { status: incident.status, reason: incident.reason }
        : null,
      steps: this._beforeStepLog.length - steps
    };
  }

  /** Set to stop the request the moment the stall watchdog aborts it. */
  private _stopRightAfterStall = false;
  _routeOutcomesForTest: string[] = [];

  protected override abortRequest(requestId: string, reason?: unknown): void {
    super.abortRequest(requestId, reason);
    if (
      this._stopRightAfterStall &&
      reason instanceof Error &&
      reason.name === "ChatStreamStalledError"
    ) {
      this._stopRightAfterStall = false;
      // A user's stop, before the stalled reply has scheduled its recovery.
      this.cancelChat(requestId, "user stop");
    }
  }

  /**
   * A reply stalls, and the user stops the request right after the watchdog
   * aborted it, before recovery is scheduled.
   */
  async stopRightAfterStallForTest(
    via: "chat" | "save" | "submit" = "chat",
    /** Stop while the stall is routed, before the incident is written. */
    inRoute = false
  ): Promise<{
    scheduled: number;
    stepsAfterStop: number;
    done: boolean;
    error: string | null;
    responses: string[];
    activeIncidents: number;
    /** A resumable stream is still open once the turn ended. */
    activeStream: boolean;
    /** What each routed stall came to. */
    routeOutcomes: string[];
    /**
     * The running submission's result stamp when the stream was closed
     * (`submit` only): a reset right then reads this.
     */
    stampAtClose?: string | null;
  }> {
    this._stallAfterChunks = 2;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = 50;
    this._stopRightAfterStall = !inRoute;
    this._responseLog = [];
    this._routeOutcomesForTest = [];
    const self = this as unknown as {
      _routeStreamInterruption(input: unknown): Promise<string>;
    };
    const route = self._routeStreamInterruption.bind(this);
    self._routeStreamInterruption = async (input: unknown) => {
      if (inRoute) {
        this.cancelChat((input as { requestId: string }).requestId, "stop");
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const outcome = await route(input);
      this._routeOutcomesForTest.push(outcome);
      return outcome;
    };
    const callback = new TestCollectingCallback();
    let stampAtClose: string | null | undefined;
    // SAFETY: the fixture wraps the log's private row settle, which every
    // close of a stream goes through.
    const stream = this._replyStreams as unknown as {
      _completeRow(streamId: string, outcome?: string): void;
    };
    const complete = stream._completeRow.bind(stream);
    stream._completeRow = (streamId, outcome) => {
      complete(streamId, outcome);
      if (via === "submit" && stampAtClose === undefined) {
        const [running] = submissionRecords(this, ["running"]);
        stampAtClose = (running && progressOf(running).resultStatus) ?? null;
      }
    };
    try {
      if (via === "chat") await this.chat("stall, then stop", callback);
      else if (via === "submit") {
        const { submissionId } = await this.submitMessages([
          {
            id: crypto.randomUUID(),
            role: "user",
            parts: [{ type: "text", text: "stall, then stop" }]
          }
        ]);
        await this.waitForSubmission(submissionId, { timeoutMs: 8000 });
      } else {
        await this.saveMessages([
          {
            id: crypto.randomUUID(),
            role: "user",
            parts: [{ type: "text", text: "stall, then stop" }]
          }
        ]);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      const steps = this._beforeStepLog.length;
      const scheduled = recoveryWorkCountForTest(this, "_chatRecoveryContinue");
      if (scheduled > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      }
      await this._waitForTurnQueueIdleForTest();
      const incidents = await this.ctx.storage.list<{ status: string }>({
        prefix: "cf:chat-recovery:incident:"
      });
      return {
        scheduled,
        stepsAfterStop: this._beforeStepLog.length - steps,
        done: callback.doneCalled,
        error: callback.errorMessage ?? null,
        responses: this._responseLog.map((response) => response.status),
        activeIncidents: [...incidents.values()].filter((incident) =>
          ["detected", "scheduled", "attempting"].includes(incident.status)
        ).length,
        routeOutcomes: this._routeOutcomesForTest,
        stampAtClose,
        activeStream:
          this._replyStreams.hasActiveStream() ||
          this._replyStreams.pendingCutoverId !== null
      };
    } finally {
      stream._completeRow = complete;
      self._routeStreamInterruption = route;
      this._stopRightAfterStall = false;
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * The same stop right after a stall, told by what an app can see: the
   * hooks that ran, what its caller was told, and whether the chat settles.
   */
  async stopRightAfterStallSeenForTest(
    via: "chat" | "save" | "submit"
  ): Promise<{
    stepsAfterStop: number;
    done: boolean;
    error: string | null;
    responses: string[];
    stable: boolean;
    /** Stalls the app heard of, each answered with a stop. */
    stops: number;
    saved?: string;
    /** How the submission ended (`submit` only). */
    submitted?: string;
  }> {
    this._stallAfterChunks = 2;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = 50;
    this._responseLog = [];
    const callback = new TestCollectingCallback();
    // The stop comes as an app would send it: on hearing of the stall.
    let stops = 0;
    const unsubscribe = subscribe("chat", (event) => {
      if (event.type !== "chat:stream:stalled" || event.name !== this.name) {
        return;
      }
      stops++;
      this.cancelChat(event.payload.requestId, "user stop");
    });
    try {
      let saved: string | undefined;
      let submitted: string | undefined;
      if (via === "chat") await this.chat("stall, then stop", callback);
      else if (via === "submit") {
        const { submissionId } = await this.submitMessages([
          {
            id: crypto.randomUUID(),
            role: "user",
            parts: [{ type: "text", text: "stall, then stop" }]
          }
        ]);
        submitted = (
          await this.waitForSubmission(submissionId, { timeoutMs: 8_000 })
        )?.status;
      } else {
        saved = (
          await this.saveMessages([
            {
              id: crypto.randomUUID(),
              role: "user",
              parts: [{ type: "text", text: "stall, then stop" }]
            }
          ])
        ).status;
      }
      const steps = this._beforeStepLog.length;
      // Nothing is left to recover: the chat settles with no further step.
      const stable = await this.waitUntilStable({ timeout: 8_000 });
      return {
        stepsAfterStop: this._beforeStepLog.length - steps,
        done: callback.doneCalled,
        error: callback.errorMessage ?? null,
        responses: this._responseLog.map((response) => response.status),
        stable,
        stops,
        ...(saved !== undefined && { saved }),
        ...(submitted !== undefined && { submitted })
      };
    } finally {
      unsubscribe();
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * An agent-tool run's reply stalls, so the run is left open for chat
   * recovery, with a parent tailing it. Then the run's request is stopped
   * on the child, one of the ways an app or a client can stop it.
   */
  async stopLeftOpenAgentToolRunForTest(
    how: "cancelChat" | "abortRequest" | "abortAllRequests" | "client-cancel"
  ): Promise<{
    beforeStop: string | null;
    status: string | undefined;
    error: string | undefined;
    tailClosed: boolean;
    recoveryRan: number;
    steps: number;
  }> {
    let runId = "";
    try {
      const runs = this["_agentToolRuns"];
      let tailClosed = false;
      let beforeStop: string | null = null;
      // The stalled reply's recovery is scheduled with no backoff, so on a
      // busy machine it can finish the run before the stop below. Start
      // over until the stop lands on a run that is still left open.
      for (
        let attempt = 0;
        attempt < 5 && beforeStop !== "running";
        attempt++
      ) {
        runId = crypto.randomUUID();
        this._stallAfterChunks = 2;
        this._stallAttemptsRemaining = 1;
        this.chatStreamStallTimeoutMs = 50;
        await this.startAgentToolRun("stall, then get stopped", { runId });
        // A parent's tail of the run. `tailClosed` flips when it ends.
        tailClosed = false;
        const reader = (
          (await this.tailAgentToolRun(runId, {
            afterSequence: -1
          })) as unknown as ReadableStream<Uint8Array>
        ).getReader();
        void (async () => {
          try {
            while (!(await reader.read()).done) {
              // Drain.
            }
          } catch {
            // A broken tail has ended too.
          }
          tailClosed = true;
        })();
        const deadline = Date.now() + 8000;
        while (runs.isLive(runId) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        beforeStop = this._readChildRunStatusForTest(runId);
      }
      const requestId = runs.store.read(runId)?.requestId;
      if (!requestId) throw new Error("the run never bound a request");
      const steps = this._beforeStepLog.length;

      if (how === "cancelChat") {
        this.cancelChat(requestId, "stopped");
      } else if (how === "abortRequest") {
        this.abortRequest(requestId, "stopped");
      } else if (how === "abortAllRequests") {
        this.abortAllRequests();
      } else {
        // What the `cancel` WebSocket message does.
        await dispatchChatMessageForTest(
          this,
          { id: "cancel-probe", send() {} },
          { type: CHAT_MESSAGE_TYPES.CHAT_REQUEST_CANCEL, id: requestId }
        );
      }
      // The stop's bookkeeping, then whatever recovery is still queued.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const recoveryRan = recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      );
      if (recoveryRan > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      }
      const tailDeadline = Date.now() + 1000;
      while (!tailClosed && Date.now() < tailDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const closedBeforeInspect = tailClosed;
      // Read the row, not an inspection: an inspection would settle it.
      const row = runs.store.read(runId);
      return {
        beforeStop,
        status: row?.status,
        error: row?.error ?? undefined,
        tailClosed: closedBeforeInspect,
        recoveryRan,
        steps: this._beforeStepLog.length - steps
      };
    } finally {
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * An agent-tool run whose reply stalls once and is then finished by chat
   * recovery, in one isolate.
   */
  async agentToolRunWithStallForTest(): Promise<{
    afterCutOff: string | null;
    scheduled: number;
    final: string | undefined;
    summary: string | undefined;
  }> {
    const runId = crypto.randomUUID();
    this._stallAfterChunks = 2;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = 50;
    // The recovery's turn waits until the run's state after the cut-off has
    // been read: it may otherwise run, from its own alarm, before the read.
    let openRecoveryTurn = () => {};
    this._recoveryContinuesHeldForTest = 0;
    this._recoveryTurnGateForTest = new Promise<void>((resolve) => {
      openRecoveryTurn = resolve;
    });
    try {
      await this.startAgentToolRun("stall then recover", { runId });
      const runs = this["_agentToolRuns"];
      const deadline = Date.now() + 8000;
      // The run's own lifecycle ends when its turn hands back.
      while (runs.isLive(runId) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const afterCutOff = this._readChildRunStatusForTest(runId);
      // Still waiting on its schedule, or already taken from it by its own
      // alarm and held at the gate: either way it was scheduled.
      const pending = recoveryWorkCountForTest(this, "_chatRecoveryContinue");
      const scheduled = pending + this._recoveryContinuesHeldForTest;
      this._recoveryTurnGateForTest = null;
      openRecoveryTurn();
      if (pending > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      }
      // The recovery attempt settles the run after its turn leaves the queue.
      let inspection = await this.inspectAgentToolRun(runId);
      while (inspection?.status === "running" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        inspection = await this.inspectAgentToolRun(runId);
      }
      return {
        afterCutOff,
        scheduled,
        final: inspection?.status,
        summary: inspection?.summary
      };
    } finally {
      this._recoveryTurnGateForTest = null;
      openRecoveryTurn();
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * A run started with the parent's signal is stopped through that signal
   * while its turn waits in the queue behind a running turn.
   */
  async signalCancelsQueuedAgentToolRunForTest(): Promise<{
    atAbort: { status: string | undefined; error: string | undefined };
    userTexts: string[];
    steps: number;
  }> {
    const active = await this._holdActiveRpcTurnForTest();
    const runId = crypto.randomUUID();
    const parent = new AbortController();
    await this.startAgentToolRun("queued run", {
      runId,
      signal: parent.signal
    });
    parent.abort(new Error("parent stopped"));
    // Read while the active turn still holds the queue.
    const inspection = await this.inspectAgentToolRun(runId);
    await this.releaseBeforeStepForTest();
    await active.turn;
    const runs = this["_agentToolRuns"];
    const deadline = Date.now() + 5000;
    while (runs.isLive(runId) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await this._waitForTurnQueueIdleForTest();
    return {
      atAbort: { status: inspection?.status, error: inspection?.error },
      userTexts: this._userTextsForTest(),
      steps: this._beforeStepLog.length
    };
  }

  /**
   * The stored chunks of a run that is still running are read by its
   * turn's request id: the row records a stream only when the run ends.
   */
  async chunksOfRunningRunForTest(): Promise<number> {
    const runId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    // Any read creates the run table.
    await this.inspectAgentToolRun(runId);
    const streamId = this["_replyStreams"].start(requestId);
    for (const delta of ["a", "b", "c"]) {
      this["_replyStreams"].storeChunk(
        streamId,
        JSON.stringify({ type: "text-delta", id: "t", delta })
      );
    }
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, status, started_at)
      VALUES (${runId}, ${requestId}, 'running', ${Date.now()})
    `;
    return (await this.getAgentToolChunks(runId)).length;
  }

  /**
   * A parent follows, or starts over, a run an earlier isolate left open
   * with nothing recovering it.
   */
  async staleRunForTest(action: "tail" | "start"): Promise<{
    tailClosed: boolean | null;
    reported: string | null;
    stored: string | null;
  }> {
    const runId = crypto.randomUUID();
    // Any read creates the run table.
    await this.inspectAgentToolRun(runId);
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, status, started_at)
      VALUES (${runId}, 'running', ${Date.now()})
    `;
    let tailClosed: boolean | null = null;
    let reported: string | null = null;
    if (action === "tail") {
      const reader = (
        (await this.tailAgentToolRun(
          runId
        )) as unknown as ReadableStream<Uint8Array>
      ).getReader();
      const next = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 500)
        )
      ]);
      tailClosed = next !== "timeout" && next.done;
      if (!tailClosed) await reader.cancel();
    } else {
      reported = (await this.startAgentToolRun("again", { runId })).status;
    }
    return {
      tailClosed,
      reported,
      stored: this._readChildRunStatusForTest(runId)
    };
  }

  private _readChildRunStatusForTest(runId: string): string | null {
    const rows = this.sql<{ status: string }>`
      SELECT status FROM cf_agent_tool_child_runs WHERE run_id = ${runId}
    `;
    return rows[0]?.status ?? null;
  }

  /**
   * P1 (#1630): a child facet that was evicted mid agent-tool run strands its
   * `cf_agent_tool_child_runs` row `running`. Its own durable chat-recovery
   * settles the turn OUTSIDE `startAgentToolRun`'s finalizer, so the `finally`
   * of BOTH recovery entrypoints must reconcile that stranded row — otherwise a
   * re-attached parent waits out a full no-progress window for an already-
   * settled child. This drives each entrypoint into a benign no-op path (no real
   * inference) that still runs its `finally`, and asserts the row finalized:
   * `completed` when a recovered assistant turn exists, else `error`.
   */
  async reconcileStaleChildRunViaRecoveryForTest(
    path: "continue" | "retry",
    withAssistantTurn: boolean
  ): Promise<{ before: string | null; after: string | null }> {
    if (withAssistantTurn) {
      // A completed assistant turn the reconcile recognises as recovered.
      await this.testChat("seed a completed assistant turn");
    }
    const runId = crypto.randomUUID();
    // `inspectAgentToolRun` ensures the child-run table exists; the run does not
    // exist yet, so it returns null.
    await this.inspectAgentToolRun(runId);
    // Strand a `running` row with no live abort controller — exactly the post-
    // eviction shape the reconcile repairs.
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, status, started_at)
      VALUES (${runId}, 'running', ${Date.now()})
    `;
    const before = this._readChildRunStatusForTest(runId);
    if (path === "continue") {
      // A non-leaf `targetAssistantId` → benign "conversation_changed" skip
      // that still reaches the `finally`.
      await this._chatRecoveryContinueDetached({
        targetAssistantId: "no-such-leaf"
      });
    } else {
      // No `recoveredRequestId` (avoids the pre-`try` early return) + a non-user
      // leaf (or empty transcript) → benign skip that still reaches `finally`.
      await this._chatRecoveryRetryDetached({});
    }
    return { before, after: this._readChildRunStatusForTest(runId) };
  }

  /**
   * P2 (#1630/#1672): `ThinkTestAgent` sets NO re-attach overrides, so its
   * resolved budgets are the SDK defaults. The hard ceiling now defaults to
   * uncapped (`Infinity`) to mirror chat-recovery's `maxRecoveryWork` — a
   * regression that reintroduces a finite default would re-break healthy
   * long-running children, so lock the default here.
   */
  getDefaultReattachBudgetsForTest(): {
    noProgressTimeoutMs: number;
    maxWindowIsFinite: boolean;
  } {
    const resolved = (
      this as unknown as {
        _resolvedOptions: {
          agentToolReattachNoProgressTimeoutMs: number;
          agentToolReattachMaxWindowMs: number;
        };
      }
    )._resolvedOptions;
    return {
      noProgressTimeoutMs: resolved.agentToolReattachNoProgressTimeoutMs,
      maxWindowIsFinite: Number.isFinite(resolved.agentToolReattachMaxWindowMs)
    };
  }

  /**
   * P4 (#1630): `cancelAgentToolRun` must abort not just the original in-isolate
   * run but any in-flight chat-recovery turn driving this child facet (which
   * runs outside `startAgentToolRun` and registers a submission abort
   * controller), so a torn-down child stops grinding instead of finishing an
   * orphaned recovered turn. Registers a controller exactly as the recovery
   * entrypoints do, then asserts cancel sweeps it and seals the row `aborted`.
   */
  async cancelAgentToolRunAbortsRecoveryForTest(): Promise<{
    abortedBefore: boolean;
    abortedAfter: boolean;
    childStatus: string | null;
  }> {
    const runId = crypto.randomUUID();
    await this.inspectAgentToolRun(runId);
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, status, started_at)
      VALUES (${runId}, 'running', ${Date.now()})
    `;
    // The recovered turn runs under the request id the row names.
    this.sql`
      UPDATE cf_agent_tool_child_runs SET request_id = 'recovered-request'
      WHERE run_id = ${runId}
    `;
    const signal = turnSignal(
      (
        this as unknown as {
          _turns: { aborts: Map<string, AbortController> };
        }
      )._turns.aborts,
      "recovered-request"
    );
    const abortedBefore = signal?.aborted ?? false;
    await this.cancelAgentToolRun(runId, "parent gave up re-attaching");
    return {
      abortedBefore,
      abortedAfter: signal?.aborted ?? false,
      childStatus: this._readChildRunStatusForTest(runId)
    };
  }

  async testChatWithRethrowingErrorCallback(message: string): Promise<string> {
    const cb: StreamCallback = {
      onStart() {},
      onEvent() {},
      onDone() {},
      onError(error: string) {
        throw new Error(error);
      }
    };
    try {
      await this.chat(message, cb);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async testChatWithThrowingErrorCallback(message: string): Promise<string> {
    const cb: StreamCallback = {
      onStart() {},
      onEvent() {},
      onDone() {},
      onError() {
        throw new Error("callback failed");
      }
    };
    try {
      await this.chat(message, cb);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async testChatWithUIMessage(msg: UIMessage): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(msg, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async testChatWithIgnoredRuntimeTools(
    message: string
  ): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb, {
      tools: {
        ignoredRuntimeTool: tool({
          description: "Should not be merged into chat() turns.",
          inputSchema: z.object({}),
          execute: () => "ignored"
        })
      }
    } as unknown as ChatOptions);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async persistTestMessage(msg: UIMessage): Promise<void> {
    await this.session.appendMessage(msg);
  }

  /** Apply a tool approval the way the `tool-approval` frame does. */
  async applyToolApprovalForTest(
    toolCallId: string,
    approved: boolean,
    approvalId?: string
  ): Promise<unknown> {
    return (
      this as unknown as {
        _applyToolUpdateToMessages(update: ToolPartUpdate): Promise<unknown>;
      }
    )._applyToolUpdateToMessages(
      toolApprovalUpdate(toolCallId, approved, approvalId)
    );
  }

  async seedWorkspaceBytes(
    path: string,
    bytes: number[],
    _mimeType?: string
  ): Promise<void> {
    await new WorkspaceFiles(this.workspace).write(path, new Uint8Array(bytes));
  }

  async testChatWithError(errorMessage?: string): Promise<TestChatResult> {
    this._errorConfig = {
      afterChunks: 2,
      message: errorMessage ?? "Mock error"
    };
    try {
      return await this.testChat("trigger error");
    } finally {
      this._errorConfig = null;
    }
  }

  /**
   * A turn whose model stream fails after two text chunks. The model comes
   * from `beforeTurn`, so the turn fails the way a provider's would, on
   * Think and on the harness-backed Think alike.
   */
  /**
   * Two chats, the second waiting behind the first, and a clear. With
   * `cancelFirst`, the first's caller cancels it just before the clear.
   */
  /**
   * Ask for a turn with `runTurn` (wait mode) between two stops of all
   * requests: the second stop comes while the turn waits for the first.
   */
  async runTurnBetweenStopsForTest(): Promise<{
    status: string;
    modelCalls: number;
  }> {
    const callsBefore = this._modelPromptsForTest.length;
    const first = this.abortAllRequests();
    const turn = this.runTurn({ input: "between the stops" });
    const second = this.abortAllRequests();
    await Promise.all([first, second]);
    const result = await turn;
    return {
      status: result.status,
      modelCalls: this._modelPromptsForTest.length - callsBefore
    };
  }

  async clearWithQueuedChatForTest(cancelFirst: boolean): Promise<{
    responses: string[];
    first: { done: boolean; error: string | null };
    second: { done: boolean; error: string | null };
  }> {
    this._responseLog = [];
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    this._turnConfigOverride = {
      model: createAbortAwareMockModel("stream", () => markStarted())
    };
    const first = new TestCollectingCallback();
    const second = new TestCollectingCallback();
    // The second request has been accepted, and waits behind the first,
    // once its caller hears it start.
    let markQueued = () => {};
    const queued = new Promise<void>((resolve) => {
      markQueued = resolve;
    });
    const onStart = second.onStart.bind(second);
    second.onStart = (event) => {
      markQueued();
      return onStart(event);
    };
    try {
      const running = this.chat("first", first);
      await started;
      const waiting = this.chat("second", second);
      await queued;
      // Think hears the start before it admits the request: wait until the
      // request waits on the chat lane behind the first. The harness-backed
      // Think has accepted it by the time it reports the start.
      if ((this as unknown as { _turnQueue?: unknown })._turnQueue) {
        const deadline = Date.now() + 5000;
        for (;;) {
          const [row] = this.sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM cf_agents_task_runs
            WHERE lane = 'chat' AND status = 'pending'
          `;
          if ((row?.count ?? 0) > 0) break;
          if (Date.now() >= deadline) {
            throw new Error("the second chat never waited on the lane");
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      if (cancelFirst) void this.cancelChat(first.requestId ?? "");
      await this.clearMessages();
      await Promise.all([running, waiting]);
      await this._waitForTurnQueueIdleForTest();
      const view = (callback: TestCollectingCallback) => ({
        done: callback.doneCalled,
        error: callback.errorMessage ?? null
      });
      return {
        responses: this._responseLog.map((response) => response.status),
        first: view(first),
        second: view(second)
      };
    } finally {
      this._turnConfigOverride = null;
    }
  }

  /** The response hooks of a chat turn the chat is cleared under. */
  async clearDuringChatForTest(): Promise<{
    responses: string[];
    done: boolean;
    error: string | null;
  }> {
    this._responseLog = [];
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    this._turnConfigOverride = {
      model: createAbortAwareMockModel("stream", () => markStarted())
    };
    const callback = new TestCollectingCallback();
    try {
      const turn = this.chat("cleared under me", callback);
      await started;
      await this.clearMessages();
      await turn;
      await this._waitForTurnQueueIdleForTest();
      return {
        responses: this._responseLog.map((response) => response.status),
        done: callback.doneCalled,
        error: callback.errorMessage ?? null
      };
    } finally {
      this._turnConfigOverride = null;
    }
  }

  /**
   * A turn whose model writes some text, then reports an in-band error, from
   * the model `beforeTurn` gives: public on both configs.
   */
  async testChatWithInBandModelError(
    text: string,
    errorMessage: string
  ): Promise<TestChatResult> {
    this._responseLog = [];
    this._turnConfigOverride = {
      model: createInBandErrorAfterTextMockModel(text, errorMessage)
    };
    try {
      return await this.testChat("trigger in-band error");
    } finally {
      this._turnConfigOverride = null;
    }
  }

  async testChatWithModelError(errorMessage?: string): Promise<TestChatResult> {
    this._turnConfigOverride = {
      model: createMidStreamErrorMockModel(
        this._response,
        errorMessage ?? "Mock error"
      )
    };
    try {
      return await this.testChat("trigger error");
    } finally {
      this._turnConfigOverride = null;
    }
  }

  /** The close outcome recorded on the request's latest chat stream. */
  async getStreamOutcomeForTest(requestId: string): Promise<string | null> {
    return this._replyStreams.getOutcome(requestId) ?? null;
  }

  /**
   * #1626: the FIRST inference hangs after `afterChunks` chunks (watchdog
   * aborts it), which must now route into bounded recovery instead of failing
   * terminally; the scheduled continuation then streams normally to completion.
   * Returns whether the first turn surfaced a terminal error (it must NOT), the
   * scheduled-continue count, and the recovered transcript so a test can assert
   * the turn recovered. chatRecovery stays at its default (`true`).
   */
  async armStallOnceForTest(
    afterChunks: number,
    timeoutMs: number
  ): Promise<void> {
    this._stallAfterChunks = afterChunks;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = timeoutMs;
  }

  /** Run the queued stall continuation, then disarm the stall. */
  async runStallContinuationForTest(): Promise<number> {
    try {
      const scheduled = recoveryWorkCountForTest(this, "_chatRecoveryContinue");
      if (scheduled > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      }
      return scheduled;
    } finally {
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * A `saveMessages` turn whose stream stalls: the watchdog cuts it off and
   * hands it to recovery. Returns what the caller of `saveMessages` gets.
   */
  async testSaveMessagesWithStall(
    afterChunks: number,
    timeoutMs: number
  ): Promise<{ status: string; reason: string | null }> {
    this._stallAfterChunks = afterChunks;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = timeoutMs;
    try {
      const result = await this.saveMessages([
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "trigger stall" }]
        }
      ]);
      return { status: result.status, reason: result.reason ?? null };
    } finally {
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
    }
  }

  async testChatWithStallThenRecover(
    afterChunks: number,
    timeoutMs: number
  ): Promise<{
    firstError: string | undefined;
    firstInterruptedCalls: number;
    scheduledContinues: number;
    assistantMessages: number;
    finalAssistantText: string;
  }> {
    this._stallAfterChunks = afterChunks;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = timeoutMs;
    try {
      const first = await this.testChat("trigger stall then recover");
      const scheduledContinues = recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      );
      // Drive the queued continuation — this inference streams normally (the
      // stall budget is exhausted), so the turn completes.
      if (scheduledContinues > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      }

      const messages = await this.getMessages();
      const assistant = messages.filter((m) => m.role === "assistant");
      const finalAssistant = assistant[assistant.length - 1];
      const finalAssistantText = finalAssistant
        ? finalAssistant.parts
            .filter(
              (p): p is { type: "text"; text: string } => p.type === "text"
            )
            .map((p) => p.text)
            .join("")
        : "";
      return {
        firstError: first.error,
        firstInterruptedCalls: first.interruptedCalls,
        scheduledContinues,
        assistantMessages: assistant.length,
        finalAssistantText
      };
    } finally {
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * #2780: stall the first inference so recovery continues the interrupted
   * assistant message. While that continuation streams, recover its stream
   * twice, as a reconnect and a fiber recovery each can, then let it finish.
   */
  async testRecoverContinuationStreamForTest(): Promise<{
    leaf: { id: string; partTypes: string[] };
    recorded: { messageId: string | null; basePartCount: number | null };
    afterRecovery: Array<{ id: string; partsJson: string }>;
    finalAssistantIds: string[];
  }> {
    const assistants = async () =>
      (await this.getMessages()).filter((m) => m.role === "assistant");
    const internals = this as unknown as {
      _persistOrphanedStream(streamId: string): Promise<void>;
    };
    this._stallAfterChunks = 3;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = 50;
    try {
      await this.testChat("stall, then continue");
      const leaf = (await assistants()).at(-1);
      if (!leaf) throw new Error("the stalled turn persisted no assistant");
      let recorded: { messageId: string | null; basePartCount: number | null } =
        { messageId: null, basePartCount: null };
      let afterRecovery: Array<{ id: string; partsJson: string }> = [];
      // Chunks 1-4 (start, start-step, text-start, text-delta) are stored.
      this._midStreamHookForTest = {
        afterChunks: 5,
        run: async () => {
          const streamId = this._replyStreams.activeStreamId;
          if (!streamId) throw new Error("no active continuation stream");
          recorded = {
            messageId: this._replyStreams.getStreamMessageId(streamId),
            basePartCount: this._replyStreams.getStreamBasePartCount(streamId)
          };
          await internals._persistOrphanedStream(streamId);
          await internals._persistOrphanedStream(streamId);
          afterRecovery = (await assistants()).map((m) => ({
            id: m.id,
            partsJson: JSON.stringify(m.parts)
          }));
        }
      };
      await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      return {
        leaf: { id: leaf.id, partTypes: leaf.parts.map((p) => p.type) },
        recorded,
        afterRecovery,
        finalAssistantIds: (await assistants()).map((m) => m.id)
      };
    } finally {
      this._midStreamHookForTest = null;
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * Stall the first inference after `afterChunks` chunks, then report what
   * recovery did: which callback it scheduled, what `onChatRecovery` saw, and
   * (after running the scheduled work) the final transcript. `recovery` is what
   * `onChatRecovery` returns, or `"throw"` to make it throw.
   */
  async testStallRecoveryForTest(options: {
    afterChunks: number;
    timeoutMs: number;
    recovery?: ChatRecoveryOptions | "throw";
    stash?: string;
    finalAnswerOnly?: boolean;
  }): Promise<{
    first: TestChatResult;
    scheduledContinues: number;
    scheduledRetries: number;
    recoveryCalls: ThinkTestAgent["_recoveryCallsForTest"];
    rolesAfterStall: string[];
    finalRoles: string[];
    finalAssistantText: string;
    finalStreamingParts: number;
  }> {
    this._stallAfterChunks = options.afterChunks;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = options.timeoutMs;
    this._recoveryHookForTest = options.recovery ?? null;
    this._recoveryCallsForTest = [];
    this._stashInBeforeTurnForTest = options.stash;
    this._stallWithFinalAnswerOnlyForTest = options.finalAnswerOnly ?? false;
    try {
      const first = await this.testChat("stall recovery");
      const rolesAfterStall = (await this.getMessages()).map((m) => m.role);
      const scheduledContinues = recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      );
      const scheduledRetries = recoveryWorkCountForTest(
        this,
        "_chatRecoveryRetry"
      );
      this._stashInBeforeTurnForTest = undefined;
      if (scheduledContinues > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      }
      if (scheduledRetries > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryRetry");
      }
      const messages = await this.getMessages();
      const finalAssistant = messages
        .filter((m) => m.role === "assistant")
        .at(-1);
      return {
        first,
        scheduledContinues,
        scheduledRetries,
        recoveryCalls: this._recoveryCallsForTest,
        rolesAfterStall,
        finalRoles: messages.map((m) => m.role),
        finalAssistantText: (finalAssistant?.parts ?? [])
          .map((p) => (p.type === "text" ? p.text : ""))
          .join(""),
        finalStreamingParts: (finalAssistant?.parts ?? []).filter(
          (p) => "state" in p && p.state === "streaming"
        ).length
      };
    } finally {
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
      this._recoveryHookForTest = null;
      this._stashInBeforeTurnForTest = undefined;
      this._stallWithFinalAnswerOnlyForTest = false;
    }
  }

  /** Stall the next inference after `afterChunks` chunks (one attempt only). */
  /** Every model call from now on streams two chunks, then fails. */
  async failEveryModelCallForTest(message = "the provider is down") {
    this._turnConfigOverride = {
      model: createMidStreamErrorMockModel("partial answer", message)
    };
    this.classifyChatError = () => undefined;
  }

  /**
   * #2085: the first inference fails after `afterChunks` chunks (thrown, or as
   * an in-stream error chunk), and `classifyChatError` returns
   * `classification` for every error. Pair with
   * {@link runScheduledRecoveryForTest}, which reads the scheduled delay and
   * clears this setup.
   */
  async armTransientErrorForTest(options: {
    classification: ChatErrorClassification | undefined;
    inStream?: boolean;
    afterChunks?: number;
    message?: string;
    /**
     * Hold the recovery attempt until {@link runScheduledRecoveryForTest}
     * runs it: for a test that looks at it from another event.
     */
    hold?: boolean;
  }): Promise<void> {
    if (options.hold) holdTurnAttemptsForTest(this);
    this._errorConfig = {
      afterChunks: options.afterChunks ?? 2,
      message: options.message ?? "upstream connection reset",
      inStream: options.inStream
    };
    this._errorAttemptsRemaining = 1;
    this.classifyChatError = () => options.classification;
  }

  /**
   * As an app sees it, on both Thinks: the first model call fails after
   * `afterChunks` chunks, `classifyChatError` gives `classification`, and a
   * chat() runs. Returns what the caller was told; read the transcript and
   * the model's calls afterwards.
   */
  /**
   * The retry after an armed classified error holds its reply after
   * `afterParts` of the model's parts, until released: the recovered
   * attempt is sending.
   */
  async holdRetryStreamForTest(afterParts = 3): Promise<void> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this._retryHoldForTest = { afterParts, entered: false, released, release };
  }

  async retryStreamHeldForTest(): Promise<boolean> {
    return this._retryHoldForTest?.entered ?? false;
  }

  async releaseRetryStreamForTest(): Promise<void> {
    this._retryHoldForTest?.release();
    this._retryHoldForTest = undefined;
  }

  private _retryHoldForTest:
    | {
        afterParts: number;
        entered: boolean;
        released: Promise<void>;
        release: () => void;
      }
    | undefined;

  async chatWithClassifiedErrorForTest(
    options: Parameters<ThinkTestAgent["armClassifiedErrorForTest"]>[0]
  ): Promise<TestChatResult> {
    await this.armClassifiedErrorForTest(options);
    return this.testChat("trigger a classified error");
  }

  /**
   * The next model call fails (before its stream opens, or in it), and
   * `classifyChatError` gives `classification`, recording the name of each
   * error it is asked about. A `providerError` fails with the provider's
   * error object (`AI_APICallError`, that status) instead of a plain error.
   */
  async armClassifiedErrorForTest(options: {
    classification: ChatErrorClassification | undefined;
    inStream: boolean;
    message?: string;
    providerError?: {
      statusCode: number;
      responseHeaders?: Record<string, string>;
    };
    overflowRecovery?: boolean;
    /** The user stops every request right before the model call fails. */
    stopFirst?: boolean;
  }): Promise<void> {
    const message = options.message ?? "upstream connection reset";
    const provider = options.providerError;
    this._classifiedErrorForTest = {
      failures: 1,
      calls: 0,
      times: [],
      ...(options.stopFirst && { beforeFail: () => this.abortAllRequests() }),
      inStream: options.inStream,
      message,
      ...(provider && {
        error: () =>
          Object.assign(new Error(message), {
            name: "AI_APICallError",
            statusCode: provider.statusCode,
            isRetryable: provider.statusCode >= 500,
            ...(provider.responseHeaders && {
              responseHeaders: provider.responseHeaders
            })
          })
      })
    };
    this._classifiedNamesForTest = [];
    this.classifyChatError = (error: unknown) => {
      this._classifiedNamesForTest.push(
        error instanceof Error ? error.name : typeof error
      );
      return options.classification;
    };
    if (options.overflowRecovery) this.contextOverflow = { reactive: true };
  }

  /** When each model call since {@link armClassifiedErrorForTest} began (ms). */
  async classifiedErrorModelCallTimesForTest(): Promise<number[]> {
    return this._classifiedErrorForTest?.times ?? [];
  }

  /** Model calls made since {@link armClassifiedErrorForTest}. */
  async classifiedErrorModelCallsForTest(): Promise<number> {
    return this._classifiedErrorForTest?.calls ?? 0;
  }

  /** The names of the errors classifyChatError was asked about. */
  async classifiedErrorNamesForTest(): Promise<string[]> {
    return this._classifiedNamesForTest;
  }

  private _classifiedNamesForTest: string[] = [];

  private _classifiedErrorForTest: {
    failures: number;
    calls: number;
    times?: number[];
    beforeFail?: () => void;
    inStream: boolean;
    message: string;
    error?: () => unknown;
  } | null = null;

  async testChatWithTransientErrorForTest(
    options: Parameters<ThinkTestAgent["armTransientErrorForTest"]>[0]
  ): Promise<{
    first: TestChatResult;
    scheduledContinues: number;
    scheduledRetries: number;
    delaySeconds: number | null;
    assistantMessages: number;
    finalAssistantText: string;
  }> {
    await this.armTransientErrorForTest(options);
    const first = await this.testChat("trigger transient error");
    const recovered = await this.runScheduledRecoveryForTest();
    const assistant = (await this.getMessages()).filter(
      (m) => m.role === "assistant"
    );
    const finalAssistantText = (assistant.at(-1)?.parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    return {
      first,
      scheduledContinues: recovered.scheduledContinues,
      scheduledRetries: recovered.scheduledRetries,
      delaySeconds: recovered.delaySeconds,
      assistantMessages: assistant.length,
      finalAssistantText
    };
  }

  /**
   * An in-stream error with reactive overflow on, classified by a hook that
   * only answers `"transient"` the first time it is asked.
   */
  async testSingleStreamErrorClassificationForTest(): Promise<{
    classifications: number;
    error: string | undefined;
    scheduledContinues: number;
  }> {
    await this.armTransientErrorForTest({
      classification: "transient",
      inStream: true
    });
    let classifications = 0;
    this.classifyChatError = () =>
      ++classifications === 1 ? "transient" : "fatal";
    this.contextOverflow = { reactive: true };
    try {
      const first = await this.testChat("trigger transient error");
      const scheduledContinues = recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      );
      return { classifications, error: first.error, scheduledContinues };
    } finally {
      this.contextOverflow = undefined;
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      Reflect.deleteProperty(this, "classifyChatError");
    }
  }

  /** A submission whose first stream fails transiently, then recovers. */
  async testTransientSubmissionForTest(): Promise<{
    afterFailure: string | undefined;
    final: string | undefined;
    finalAssistantText: string;
  }> {
    await this.armTransientErrorForTest({
      classification: "transient",
      inStream: true
    });
    const submissionId = `transient-sub-${crypto.randomUUID()}`;
    await this.submitMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "trigger transient error" }]
        }
      ],
      { submissionId }
    );
    const settle = async (done: () => boolean) => {
      const deadline = Date.now() + 5_000;
      while (!done() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await settle(
      () =>
        recoveryWorkCountForTest(this, "_chatRecoveryContinue") +
          recoveryWorkCountForTest(this, "_chatRecoveryRetry") >
        0
    );
    await waitForThinkIdleForTest(this);
    const afterFailure = (await this.inspectSubmission(submissionId))?.status;
    await this.runScheduledRecoveryForTest();
    let final: string | undefined;
    await settle(() => false);
    final = (await this.inspectSubmission(submissionId))?.status;
    const finalAssistantText = (
      (await this.getMessages()).filter((m) => m.role === "assistant").at(-1)
        ?.parts ?? []
    )
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    return { afterFailure, final, finalAssistantText };
  }

  /** Fail the turn and `failures - 1` recoveries fast; collect each delay. */
  async collectTransientBackoffForTest(failures: number): Promise<{
    delays: Array<number | null>;
    keyed: boolean[];
    incidentStatuses: string[];
    finalRoles: string[];
  }> {
    await this.armTransientErrorForTest({
      classification: "transient",
      inStream: true
    });
    this._errorAttemptsRemaining = failures;
    trackTurnAttemptReasons(this);
    await this.testChat("trigger transient error");
    const delays: Array<number | null> = [];
    const keyed: boolean[] = [];
    const incidentStatuses: string[] = [];
    for (let i = 0; i <= failures; i++) {
      const continues = recoveryWorkCountForTest(this, "_chatRecoveryContinue");
      const retries = recoveryWorkCountForTest(this, "_chatRecoveryRetry");
      if (continues === 0 && retries === 0) break;
      const pending = latestRecoveryAttemptForTest(this, true);
      delays.push(pending?.delay ?? null);
      keyed.push(pending?.keyed ?? false);
      await runRecoveryWorkForTest(
        this,
        continues > 0 ? "_chatRecoveryContinue" : "_chatRecoveryRetry"
      );
      const incidents = await this.ctx.storage.list<{ status: string }>({
        prefix: "cf:chat-recovery:incident:"
      });
      incidentStatuses.push(
        [...incidents.values()].map((incident) => incident.status).join(",") ||
          "none"
      );
    }
    this._errorConfig = null;
    this._errorAttemptsRemaining = null;
    Reflect.deleteProperty(this, "classifyChatError");
    return {
      delays,
      keyed,
      incidentStatuses,
      finalRoles: (await this.getMessages()).map((m) => m.role)
    };
  }

  /** What `onChatRecovery` returns from now on. */
  async setRecoveryHookForTest(
    recovery: ChatRecoveryOptions | null
  ): Promise<void> {
    this._recoveryHookForTest = recovery;
  }

  async armStallForTest(afterChunks: number, timeoutMs: number): Promise<void> {
    // The test looks at the attempt from another event: it must still be
    // there.
    holdTurnAttemptsForTest(this);
    this._stallAfterChunks = afterChunks;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = timeoutMs;
  }

  async runScheduledRecoveryForTest(): Promise<{
    scheduledContinues: number;
    scheduledRetries: number;
    delaySeconds: number | null;
    finalRoles: string[];
  }> {
    // Attempts held for the test: counted as they were scheduled, and each
    // waited for until its run is recorded as waiting, so the count does
    // not depend on when this is called.
    const held = heldAttempts.get(this)?.splice(0) ?? [];
    for (const attempt of held) {
      await waitForHeldAttemptForTest(this, attempt.callback);
    }
    const delaySeconds =
      held.at(-1)?.delaySeconds ??
      latestRecoveryAttemptForTest(this)?.delay ??
      null;
    const scheduledContinues = recoveryWorkCountForTest(
      this,
      "_chatRecoveryContinue"
    );
    const scheduledRetries = recoveryWorkCountForTest(
      this,
      "_chatRecoveryRetry"
    );
    if (scheduledContinues > 0) {
      await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
    }
    if (scheduledRetries > 0) {
      await runRecoveryWorkForTest(this, "_chatRecoveryRetry");
    }
    this._stallAfterChunks = null;
    this._stallAttemptsRemaining = null;
    this.chatStreamStallTimeoutMs = 0;
    this._errorConfig = null;
    this._errorAttemptsRemaining = null;
    Reflect.deleteProperty(this, "classifyChatError");
    return {
      scheduledContinues,
      scheduledRetries,
      delaySeconds,
      finalRoles: (await this.getMessages()).map((m) => m.role)
    };
  }

  private async _recoveryIncidentsForTest(): Promise<
    Array<{
      status: string;
      reason?: string;
      requestId: string;
      recoveryRootRequestId?: string;
      transientRetries?: number;
    }>
  > {
    const incidents = await this.ctx.storage.list<{
      status: string;
      reason?: string;
      requestId: string;
      recoveryRootRequestId?: string;
      transientRetries?: number;
    }>({ prefix: "cf:chat-recovery:incident:" });
    return [...incidents.values()];
  }

  /**
   * The stream finishes, then persisting its message fails, under a
   * classifier that calls every error transient. The failure is past the
   * stream, so it must stay terminal (a retry would re-run a finished turn).
   */
  async testPostStreamPersistFailureForTest(): Promise<{
    first: TestChatResult;
    scheduled: number;
    responses: number;
    status: string | undefined;
    streamStates: string[];
  }> {
    this.classifyChatError = () => "transient";
    const self = this as unknown as {
      _persistAssistantMessageWithCutover(...args: unknown[]): Promise<void>;
    };
    const original = self._persistAssistantMessageWithCutover;
    self._persistAssistantMessageWithCutover = async () => {
      self._persistAssistantMessageWithCutover = original;
      throw new Error("simulated persist failure");
    };
    this._responseLog = [];
    const rpcStatus = this._captureRpcTurnStatusForTest();
    try {
      const first = await this.testChat("persist fails after the stream");
      return {
        first,
        scheduled:
          recoveryWorkCountForTest(this, "_chatRecoveryContinue") +
          recoveryWorkCountForTest(this, "_chatRecoveryRetry"),
        responses: this._responseLog.length,
        status: rpcStatus.read(),
        streamStates: this.sql<{ state: string }>`
          SELECT state FROM cf_agents_streams
        `.map((row) => row.state)
      };
    } finally {
      rpcStatus.restore();
      self._persistAssistantMessageWithCutover = original;
      Reflect.deleteProperty(this, "classifyChatError");
    }
  }

  /**
   * The terminal-status write inside the response hook throws once, before
   * `onChatResponse` runs. Returns what the live turn delivered, then the
   * responses after a startup replay of owed hooks.
   */
  async testResponseHookBookkeepingFailureForTest(): Promise<{
    first: TestChatResult;
    status: string | undefined;
    liveResponses: string[];
    replayedResponses: string[];
  }> {
    const self = this as unknown as {
      _recordTerminalChatStatus(...args: unknown[]): Promise<void>;
      _replayPendingResponseHooks(): Promise<void>;
    };
    const original = self._recordTerminalChatStatus;
    self._recordTerminalChatStatus = async () => {
      self._recordTerminalChatStatus = original;
      throw new Error("simulated terminal-status write failure");
    };
    this._responseLog = [];
    const rpcStatus = this._captureRpcTurnStatusForTest();
    try {
      const first = await this.testChat("hook bookkeeping fails");
      const liveResponses = this._responseLog.map((r) => r.status);
      await self._replayPendingResponseHooks();
      return {
        first,
        status: rpcStatus.read(),
        liveResponses,
        replayedResponses: this._responseLog.map((r) => r.status)
      };
    } finally {
      rpcStatus.restore();
      self._recordTerminalChatStatus = original;
    }
  }

  /** Record the status the RPC stream consumer returns for the next turn. */
  private _captureRpcTurnStatusForTest(): {
    read(): string | undefined;
    restore(): void;
  } {
    const self = this as unknown as {
      _pumpReply(...args: unknown[]): Promise<{ status: string }>;
    };
    const original = self._pumpReply;
    let status: string | undefined;
    self._pumpReply = async (...args) => {
      const result = await original.apply(this, args);
      status = result.status;
      return result;
    };
    return {
      read: () => status,
      restore: () => {
        self._pumpReply = original;
      }
    };
  }

  /**
   * One transient-classified failure with a custom setup: `error` is the
   * failure itself (thrown, or given to the stream's `onError` in-stream),
   * `abortFirst` aborts the turn right before it fails, and
   * `failIncidentBegin` makes routing into recovery throw.
   */
  async testTransientScenarioForTest(options: {
    classification: "transient" | "rate_limit" | "structural";
    inStream: boolean;
    error?: "api-call-503" | "code-update-reset" | "storage-reset";
    retryAfter?: string;
    retryAfterMs?: string;
    abortFirst?: boolean;
    failIncidentBegin?: boolean;
  }): Promise<{
    first: TestChatResult;
    scheduled: number;
    delaySeconds: number | null;
    classified: string[];
  }> {
    let error: unknown;
    if (options.error === "api-call-503") {
      error = Object.assign(new Error("Service Unavailable"), {
        name: "AI_APICallError",
        statusCode: 503,
        isRetryable: true,
        ...(options.retryAfter || options.retryAfterMs
          ? {
              responseHeaders: {
                ...(options.retryAfter && {
                  "retry-after": options.retryAfter
                }),
                ...(options.retryAfterMs && {
                  "retry-after-ms": options.retryAfterMs
                })
              }
            }
          : {})
      });
    } else if (options.error === "code-update-reset") {
      error = new Error("Durable Object reset because its code was updated.");
    } else if (options.error === "storage-reset") {
      error = new Error(
        "Internal error in Durable Object storage caused object to be reset."
      );
    }
    await this.armTransientErrorForTest({
      classification: undefined,
      inStream: options.inStream
    });
    if (this._errorConfig) {
      this._errorConfig.error = error;
      this._errorConfig.abortFirst = options.abortFirst;
    }
    const classified: string[] = [];
    this.classifyChatError = (err: unknown) => {
      classified.push(
        err instanceof Error ? err.name : typeof err === "string" ? err : "?"
      );
      if (options.classification !== "structural") {
        return options.classification;
      }
      // A structural classifier: needs the provider error object, not text.
      return typeof err === "object" &&
        err !== null &&
        "statusCode" in err &&
        err.statusCode === 503
        ? "transient"
        : "fatal";
    };
    const engine = (
      this as unknown as { _chatRecoveryEngine(): unknown }
    )._chatRecoveryEngine() as {
      beginIncident(...args: unknown[]): Promise<unknown>;
    };
    if (options.failIncidentBegin) {
      engine.beginIncident = async () => {
        throw new Error("incident write failed");
      };
    }
    try {
      const first = await this.testChat("trigger transient scenario");
      const delaySeconds = latestRecoveryAttemptForTest(this)?.delay ?? null;
      return {
        first,
        scheduled:
          recoveryWorkCountForTest(this, "_chatRecoveryContinue") +
          recoveryWorkCountForTest(this, "_chatRecoveryRetry"),
        delaySeconds,
        classified
      };
    } finally {
      Reflect.deleteProperty(engine, "beginIncident");
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      Reflect.deleteProperty(this, "classifyChatError");
    }
  }

  /**
   * A transient failure schedules a backed-off continuation; the user cancels
   * the turn during the backoff. The scheduled continuation must not run.
   */
  async testCancelDuringBackoffForTest(): Promise<{
    textBeforeCancel: string;
    finalText: string;
    incident: { status: string; reason?: string } | undefined;
  }> {
    await this.armTransientErrorForTest({
      classification: "transient",
      inStream: true
    });
    const assistantText = async () =>
      (
        (await this.getMessages()).filter((m) => m.role === "assistant").at(-1)
          ?.parts ?? []
      )
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("");
    try {
      await this.testChat("trigger transient error");
      const textBeforeCancel = await assistantText();
      const [scheduled] = await this._recoveryIncidentsForTest();
      this.cancelChat(
        scheduled?.recoveryRootRequestId ?? scheduled?.requestId ?? ""
      );
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const [incident] = await this._recoveryIncidentsForTest();
        if (incident?.status !== "scheduled") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      const [incident] = await this._recoveryIncidentsForTest();
      return {
        textBeforeCancel,
        finalText: await assistantText(),
        incident: incident && {
          status: incident.status,
          reason: incident.reason
        }
      };
    } finally {
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      Reflect.deleteProperty(this, "classifyChatError");
    }
  }

  /**
   * A turn is cut off by a failure whose `retry-after` holds the recovery's
   * backoff for 60 s, and the user stops it as soon as the turn's result is
   * back: its run has not been recorded as waiting out the backoff yet.
   *
   * @returns `backingOffAtStop`: how many chat-turn runs were recorded as
   *   sleeping when the stop was issued (0 when the stop landed in that
   *   window).
   */
  async testStopAsBackoffStartsForTest(): Promise<{
    backingOffAtStop: number;
  }> {
    await this.armTransientErrorForTest({
      classification: "transient",
      inStream: true
    });
    if (this._errorConfig) {
      this._errorConfig.error = Object.assign(
        new Error("Service Unavailable"),
        {
          name: "AI_APICallError",
          statusCode: 503,
          isRetryable: true,
          responseHeaders: { "retry-after": "60" }
        }
      );
    }
    try {
      await this.testChat("trigger transient error");
      const [scheduled] = await this._recoveryIncidentsForTest();
      const backingOffAtStop =
        this.sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM cf_agents_task_runs
          WHERE definition = '__cf_internal_chat_turn'
            AND status = 'pending' AND wait_reason = 'sleep'
        `[0]?.count ?? 0;
      this.cancelChat(
        scheduled?.recoveryRootRequestId ?? scheduled?.requestId ?? ""
      );
      return { backingOffAtStop };
    } finally {
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      Reflect.deleteProperty(this, "classifyChatError");
    }
  }

  /** Each recovery incident's status and reason. */
  async recoveryOutcomesForTest(): Promise<
    Array<{ status: string; reason?: string }>
  > {
    return (await this._recoveryIncidentsForTest()).map((incident) => ({
      status: incident.status,
      reason: incident.reason
    }));
  }

  /** How many chat-turn runs of turns (not attempt runs) are still open. */
  openChatTurnRunsForTest(): number {
    return (
      this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_task_runs
        WHERE definition = '__cf_internal_chat_turn'
          AND json_extract(metadata, '$.callback') IS NULL
          AND status IN ('pending', 'running')
      `[0]?.count ?? 0
    );
  }

  /**
   * A turn is cut off and its recovery scheduled. The recovery continuation
   * runs and streams slowly; the user stops the turn by the request id they
   * know (the original one) while it streams.
   */
  async testCancelDuringRunningRecoveryForTest(): Promise<{
    textBeforeCancel: string;
    finalText: string;
    incident: { status: string; reason?: string } | undefined;
  }> {
    await this.armTransientErrorForTest({
      classification: "transient",
      inStream: true
    });
    const assistantText = async () =>
      (
        (await this.getMessages()).filter((m) => m.role === "assistant").at(-1)
          ?.parts ?? []
      )
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("");
    try {
      await this.testChat("trigger transient error");
      const textBeforeCancel = await assistantText();
      const [scheduled] = await this._recoveryIncidentsForTest();
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      this._streamChunkDelayMs = 150;
      const queue = (this as unknown as { _turnQueue: { isActive: boolean } })
        ._turnQueue;
      const recovery = runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      const deadline = Date.now() + 5_000;
      while (!queue.isActive && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      this.cancelChat(
        scheduled?.recoveryRootRequestId ?? scheduled?.requestId ?? ""
      );
      await recovery;
      const [incident] = await this._recoveryIncidentsForTest();
      return {
        textBeforeCancel,
        finalText: await assistantText(),
        incident: incident && {
          status: incident.status,
          reason: incident.reason
        }
      };
    } finally {
      this._streamChunkDelayMs = null;
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      Reflect.deleteProperty(this, "classifyChatError");
    }
  }

  /**
   * A recovery attempt the user stops while it waits for a stable chat, and
   * which then throws. The stop is the outcome, not a give-up.
   */
  async testStopThenThrowDuringRecoveryForTest(): Promise<{
    incident: { status: string; reason?: string } | undefined;
    exhaustedReasons: string[];
  }> {
    await this.armTransientErrorForTest({
      classification: "transient",
      inStream: true
    });
    const exhaustedReasons: string[] = [];
    const host = this as unknown as {
      waitUntilStable: (options?: { timeout?: number }) => Promise<boolean>;
      onChatRecoveryExhausted?: unknown;
    };
    try {
      await this.testChat("trigger transient error");
      const [scheduled] = await this._recoveryIncidentsForTest();
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      this.chatRecovery = {
        onExhausted: (ctx) => {
          exhaustedReasons.push(ctx.reason ?? "");
        }
      };
      host.waitUntilStable = async () => {
        this.cancelChat(
          scheduled?.recoveryRootRequestId ?? scheduled?.requestId ?? ""
        );
        throw new Error("application bug");
      };
      await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      const [incident] = await this._recoveryIncidentsForTest();
      return {
        incident: incident && {
          status: incident.status,
          reason: incident.reason
        },
        exhaustedReasons
      };
    } finally {
      Reflect.deleteProperty(this, "waitUntilStable");
      this._errorConfig = null;
      this._errorAttemptsRemaining = null;
      Reflect.deleteProperty(this, "classifyChatError");
    }
  }

  /**
   * Every inference streams a little, then stalls. Each attempt makes
   * progress, so only the transient counter bounds the loop. Returns how many
   * recoveries ran before nothing more was scheduled.
   */
  /**
   * Whether an open incident still owes an attempt that is not waiting yet.
   * Waits until the attempt is there or every incident has ended, for at
   * most five seconds.
   */
  private async _recoveryAttemptOwedForTest(): Promise<boolean> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      await waitForThinkIdleForTest(this);
      await waitForRunStepsForTest(this);
      const waiting =
        recoveryWorkCountForTest(this, "_chatRecoveryContinue") +
        recoveryWorkCountForTest(this, "_chatRecoveryRetry");
      if (waiting > 0) return true;
      const open = (await this._recoveryIncidentsForTest()).some(
        (incident) =>
          incident.status === "scheduled" || incident.status === "attempting"
      );
      if (!open || Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async testRepeatedStallAfterProgressForTest(maxRounds: number): Promise<{
    rounds: number;
    scheduledAtEnd: number;
    statuses: string[];
  }> {
    this._stallAfterChunks = 3;
    this._stallAttemptsRemaining = null;
    this.chatStreamStallTimeoutMs = 50;
    try {
      await this.testChat("stall after progress, repeatedly");
      // Counts the attempts run, not the waits for one.
      let rounds = 0;
      while (rounds < maxRounds) {
        const continues = recoveryWorkCountForTest(
          this,
          "_chatRecoveryContinue"
        );
        const retries = recoveryWorkCountForTest(this, "_chatRecoveryRetry");
        if (continues === 0 && retries === 0) {
          // No attempt waits. The incident says whether one is still to
          // come: an attempt that ended schedules the next one just after,
          // so "scheduled" with nothing waiting is that moment, not the end.
          if (!(await this._recoveryAttemptOwedForTest())) break;
          continue;
        }
        await runRecoveryWorkForTest(
          this,
          continues > 0 ? "_chatRecoveryContinue" : "_chatRecoveryRetry"
        );
        rounds++;
      }
      return {
        rounds,
        scheduledAtEnd:
          recoveryWorkCountForTest(this, "_chatRecoveryContinue") +
          recoveryWorkCountForTest(this, "_chatRecoveryRetry"),
        statuses: (await this._recoveryIncidentsForTest()).map(
          (incident) => incident.status
        )
      };
    } finally {
      this._stallAfterChunks = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * #1626 review #3: `TurnConfig.chatStreamStallTimeoutMs` (returned from
   * `beforeTurn`) overrides the instance-level timeout for a SINGLE turn. Here
   * the instance watchdog is OFF (`0`) but the per-turn override arms it — so a
   * stall still fires and routes into bounded recovery. (If the override were
   * NOT applied, the instance-off watchdog would never fire and `testChat` would
   * hang; a returning, recovered result proves the override took effect.)
   */
  async testChatWithPerTurnStallOverride(perTurnTimeoutMs: number): Promise<{
    firstError: string | undefined;
    scheduledContinues: number;
    finalAssistantText: string;
  }> {
    this.chatStreamStallTimeoutMs = 0; // instance watchdog OFF
    this._turnConfigOverride = { chatStreamStallTimeoutMs: perTurnTimeoutMs };
    this._stallAfterChunks = 3;
    this._stallAttemptsRemaining = 1;
    try {
      const first = await this.testChat("per-turn stall override");
      const scheduledContinues = recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      );
      if (scheduledContinues > 0) {
        await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
      }
      const messages = await this.getMessages();
      const assistant = messages.filter((m) => m.role === "assistant");
      const finalAssistant = assistant[assistant.length - 1];
      const finalAssistantText = finalAssistant
        ? finalAssistant.parts
            .filter(
              (p): p is { type: "text"; text: string } => p.type === "text"
            )
            .map((p) => p.text)
            .join("")
        : "";
      return {
        firstError: first.error,
        scheduledContinues,
        finalAssistantText
      };
    } finally {
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this._turnConfigOverride = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * Regression for the RPC stall-recovery re-arm asymmetry: with a pending
   * auto-continuation already armed (as if a prior parallel tool-batch sibling
   * had opted in with `autoContinue: true` but the batch isn't whole yet), a
   * stream stall that routes into bounded recovery must NOT re-arm the 50ms
   * coalesce timer in the RPC `_streamResultToRpcCallback` `finally`. The
   * scheduled recovery continuation re-runs the turn and its own stream finalize
   * re-triggers the held barrier; re-arming here too would fire a SECOND
   * continuation alongside the recovery one (a spurious double model
   * invocation). This mirrors the deliberate plain-clear in the WebSocket
   * `_streamResult` recovery paths.
   *
   * Returns whether the coalesce timer was left armed after the stalled turn
   * resolved (must be `false` with the fix) and whether `_streamingAssistant`
   * was cleared (must be `true`). Read synchronously on resolve — before the
   * (erroneously) armed macrotask timer could fire.
   */
  async testStallRecoveryDoesNotRearmPendingContinuation(
    afterChunks: number,
    timeoutMs: number
  ): Promise<{
    firstError: string | undefined;
    scheduledContinues: number;
    coalesceTimerArmedAfterStall: boolean;
    streamingAssistantCleared: boolean;
  }> {
    const internal = this as unknown as {
      _turns: {
        liveReply: unknown;
        continuation: {
          pending: Record<string, unknown> | null;
          awaitingConnections: Map<string, unknown>;
        };
        coalesceTimer: ReturnType<typeof setTimeout> | null;
        cancelCoalesce(): void;
      };
    };
    // Seed a pending auto-continuation so the buggy
    // re-arm path (`ChatTurns.rearmContinuation`) would reset the
    // coalesce timer in the recovery `finally`.
    internal._turns.continuation.pending = {
      connection: undefined,
      connectionId: "test-conn",
      requestId: crypto.randomUUID(),
      clientTools: undefined,
      body: undefined,
      errorPrefix: "[Think] Auto-continuation failed:",
      prerequisite: null
    };
    this._stallAfterChunks = afterChunks;
    this._stallAttemptsRemaining = 1;
    this.chatStreamStallTimeoutMs = timeoutMs;
    try {
      const first = await this.testChat("seeded pending, then stall");
      // Read synchronously: no `await` has yielded since the recovery `finally`
      // ran, so an erroneously armed 50ms timer cannot have fired yet.
      const coalesceTimerArmedAfterStall =
        internal._turns.coalesceTimer !== null;
      const streamingAssistantCleared = internal._turns.liveReply === null;
      const scheduledContinues = recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      );
      return {
        firstError: first.error,
        scheduledContinues,
        coalesceTimerArmedAfterStall,
        streamingAssistantCleared
      };
    } finally {
      // Tear down the seeded pending + any armed timer so nothing leaks into a
      // later turn (and the seeded undefined connection never gets used).
      internal._turns.cancelCoalesce();
      internal._turns.continuation.pending = null;
      internal._turns.continuation.awaitingConnections.clear();
      this._stallAfterChunks = null;
      this._stallAttemptsRemaining = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * Stream each chunk after `delayMs` with the watchdog armed at `timeoutMs`
   * (> delay). Proves the watchdog resets per chunk and does NOT false-fire on
   * a slow-but-steady stream.
   */
  async testChatWithSlowStream(
    delayMs: number,
    timeoutMs: number
  ): Promise<TestChatResult> {
    this._streamChunkDelayMs = delayMs;
    this.chatStreamStallTimeoutMs = timeoutMs;
    try {
      return await this.testChat("slow but steady");
    } finally {
      this._streamChunkDelayMs = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  /**
   * Throw a stream error after `afterChunks` chunks with the watchdog armed.
   * Guards that an in-band error under the watchdog wrapper terminates cleanly
   * (the wrapper cancels the source on break without an unhandled rejection).
   */
  async testChatWithErrorUnderStallGuard(
    timeoutMs: number,
    errorMessage = "Mock error under guard"
  ): Promise<TestChatResult> {
    // The model `beforeTurn` gives reports the error in-band, after a chunk,
    // and leaves its stream open: the turn must cancel it.
    this._turnConfigOverride = {
      model: createInBandErrorLeftOpenMockModel(
        "partial",
        errorMessage,
        () => {}
      )
    };
    this.chatStreamStallTimeoutMs = timeoutMs;
    try {
      return await this.testChat("error under guard");
    } finally {
      this._turnConfigOverride = null;
      this.chatStreamStallTimeoutMs = 0;
    }
  }

  async setInBandErrorResponse(
    errorText: string,
    textChunks: string[] = [],
    afterErrorTextChunks: string[] = []
  ): Promise<void> {
    this._inBandErrorResponse = { errorText, textChunks, afterErrorTextChunks };
  }

  /** From now on, the app's classifyChatError names every error `fatal`. */
  async classifyChatErrorsAsFatal(): Promise<void> {
    this.classifyChatError = () => "fatal";
  }

  /** The mock models' calls so far, in this isolate. */
  async mockModelCallsForTest(): Promise<number> {
    return _mockCallCount;
  }

  async clearInBandErrorResponse(): Promise<void> {
    this._inBandErrorResponse = null;
  }

  async runInBandStreamErrorForTest(errorText: string): Promise<void> {
    await (
      this as unknown as {
        _pumpReply: (
          requestId: string,
          result: StreamableResult
        ) => Promise<unknown>;
      }
    )._pumpReply(crypto.randomUUID(), createInBandErrorStreamResult(errorText));
  }

  async runPartialInBandStreamErrorForTest(errorText: string): Promise<void> {
    await (
      this as unknown as {
        _pumpReply: (
          requestId: string,
          result: StreamableResult
        ) => Promise<unknown>;
      }
    )._pumpReply(
      crypto.randomUUID(),
      createInBandErrorStreamResult(errorText, ["partial response"])
    );
  }

  async runInBandStreamErrorThenTextForTest(errorText: string): Promise<void> {
    await (
      this as unknown as {
        _pumpReply: (
          requestId: string,
          result: StreamableResult
        ) => Promise<unknown>;
      }
    )._pumpReply(
      crypto.randomUUID(),
      createInBandErrorStreamResult(errorText, [], ["ignored response"])
    );
  }

  async runEmptyStreamForTest(): Promise<void> {
    await (
      this as unknown as {
        _pumpReply: (
          requestId: string,
          result: StreamableResult
        ) => Promise<unknown>;
      }
    )._pumpReply(crypto.randomUUID(), createEmptyStreamResult());
  }

  /**
   * #1575: drive `_replayTerminalOnAck` end to end — produce a real errored
   * stream that buffered partial content, then replay the pending terminal
   * onto a capturing connection. Returns the frames a reconnecting client
   * would observe, in order, so the test can assert the partial content is
   * replayed before the terminal error frame.
   */
  async replayTerminalOnAckCaptureForTest(errorText: string): Promise<{
    returned: boolean;
    frames: Array<Record<string, unknown>>;
  }> {
    const requestId = crypto.randomUUID();
    await (
      this as unknown as {
        _pumpReply: (
          requestId: string,
          result: StreamableResult
        ) => Promise<unknown>;
      }
    )._pumpReply(
      requestId,
      createInBandErrorStreamResult(errorText, ["partial response"])
    );
    const frames: Array<Record<string, unknown>> = [];
    const fakeConnection = {
      send(message: string) {
        frames.push(JSON.parse(message) as Record<string, unknown>);
      }
    };
    // The terminal-replay logic now lives on the shared `ResumeHandshake`
    // driver (Tier-2). Reach it through the host's lazy getter and exercise the
    // same `_replayTerminalOnAck` so this package keeps its own #1575 guard.
    const handshake = (
      this as unknown as {
        _resumeHandshake: () => {
          _replayTerminalOnAck: (
            connection: { send(message: string): void },
            requestId: string
          ) => Promise<boolean>;
        };
      }
    )._resumeHandshake();
    const returned = await handshake._replayTerminalOnAck(
      fakeConnection,
      requestId
    );
    return { returned, frames };
  }

  /** The order a `chat()` caller hears `onDone` and the app `onChatResponse`. */
  /**
   * `chat()` with a new message, or with only one the transcript already
   * holds, and an `onDone` that throws: what `chat()` did with it.
   */
  async rpcDoneThrowsForTest(storedOnly = true): Promise<string> {
    const stored = {
      id: "u-stored-throws",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "hi" }]
    };
    if (storedOnly) await this.addMessages([stored]);
    try {
      await this.chat(storedOnly ? [stored] : "hi", {
        onStart() {},
        onEvent() {},
        onDone() {
          throw new Error("the caller's onDone failed");
        },
        onError() {}
      });
      return "resolved";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async rpcDoneOrderForTest(
    slowEvents = false,
    storedOnly = false
  ): Promise<string[]> {
    // `storedOnly`: the message is in the transcript already, so `chat()`
    // adds nothing and streams a new reply over the history as it stands.
    const stored = {
      id: "u-stored-already",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "hi" }]
    };
    if (storedOnly) await this.addMessages([stored]);
    const order: string[] = [];
    const self = this as unknown as {
      onChatResponse(result: ChatResponseResult): unknown;
    };
    const original = self.onChatResponse;
    self.onChatResponse = async (result) => {
      order.push(`onChatResponse:${result.status}`);
    };
    try {
      await this.chat(storedOnly ? [stored] : "hi", {
        onStart() {},
        // A caller still taking a chunk when the turn ends: its callback
        // returns a promise that settles many ticks later.
        async onEvent() {
          if (!slowEvents) return;
          for (let tick = 0; tick < 200; tick++) await Promise.resolve();
        },
        onDone() {
          order.push("onDone");
        },
        onError(error: string) {
          order.push(`onError:${error}`);
        }
      });
    } finally {
      self.onChatResponse = original;
    }
    return order;
  }

  async runEmptyRpcStreamForTest(): Promise<{ doneCalled: boolean }> {
    let doneCalled = false;
    await (
      this as unknown as {
        _pumpReply: (
          requestId: string,
          result: StreamableResult,
          signal: AbortSignal | undefined,
          options: { sink: StreamCallback }
        ) => Promise<unknown>;
      }
    )._pumpReply(crypto.randomUUID(), createEmptyStreamResult(), undefined, {
      sink: {
        onStart() {},
        onEvent() {},
        onDone() {
          doneCalled = true;
        },
        onError(error: string) {
          throw new Error(error);
        }
      }
    });
    return { doneCalled };
  }

  async testChatWithAbort(
    message: string,
    abortAfterEvents: number
  ): Promise<TestChatResult & { doneCalled: boolean }> {
    const events: string[] = [];
    let doneCalled = false;
    const controller = new AbortController();

    const cb: StreamCallback = {
      onStart() {},
      onEvent(json: string) {
        events.push(json);
        if (events.length >= abortAfterEvents) {
          controller.abort();
        }
      },
      onDone() {
        doneCalled = true;
      },
      onError(error: string) {
        events.push(`ERROR:${error}`);
      }
    };

    await this.chat(message, cb, { signal: controller.signal });

    return { events, done: doneCalled, doneCalled, interruptedCalls: 0 };
  }

  async testChatWithCancelChat(
    message: string,
    cancelAfterEvents: number
  ): Promise<TestChatResult & { doneCalled: boolean; requestId?: string }> {
    const events: string[] = [];
    let doneCalled = false;
    let requestId: string | undefined;

    const cb: StreamCallback = {
      onStart(event) {
        requestId = event.requestId;
      },
      onEvent: async (json: string) => {
        events.push(json);
        if (requestId && events.length >= cancelAfterEvents) {
          await this.cancelChat(requestId, "test cancel");
        }
      },
      onDone() {
        doneCalled = true;
      },
      onError(error: string) {
        events.push(`ERROR:${error}`);
      }
    };

    await this.chat(message, cb);

    return {
      events,
      done: doneCalled,
      doneCalled,
      requestId,
      interruptedCalls: 0
    };
  }

  async setResponse(response: string): Promise<void> {
    this._response = response;
  }

  async setStripTextResponseForTest(strip: boolean): Promise<void> {
    this._stripTextResponseForTest = strip;
  }

  async setAgentToolOutputForTest(
    runId: string,
    output: unknown
  ): Promise<void> {
    this._agentToolOutputForTest.set(runId, output);
  }

  async clearAgentToolOutputForTest(runId: string): Promise<void> {
    this._agentToolOutputForTest.delete(runId);
  }

  private _multiChunks: string[] | null = null;

  async setMultiChunkResponse(chunks: string[]): Promise<void> {
    this._multiChunks = chunks;
  }

  async clearMultiChunkResponse(): Promise<void> {
    this._multiChunks = null;
  }

  async setReasoningResponse(
    response: string,
    reasoning: string
  ): Promise<void> {
    this._reasoningResponse = { response, reasoning };
  }

  override getModel(): ThinkModel {
    // A test can have every call ask the client's tool and then hang,
    // across resets.
    // A client tool, then a slow continuation once it is answered, across
    // resets.
    if (this.ctx.storage.kv.get<boolean>(SLOW_CONTINUATION_MODEL_KEY)) {
      return clientToolThenSlowAnswerModelForTest(150);
    }
    if (this.ctx.storage.kv.get<boolean>(SERVER_TOOL_THEN_SLOW_KEY)) {
      return serverToolThenSlowAnswerModelForTest(150);
    }
    const reasoningStage = this.ctx.storage.kv.get<
      "reasoning" | "text-open" | "tool"
    >(REASONING_HANGS_KEY);
    if (reasoningStage) {
      return reasoningThenHangModelForTest(
        reasoningStage,
        () => this.ctx.storage.kv.get<boolean>(REASONING_STARTED_KEY) === true,
        () => this.ctx.storage.kv.put(REASONING_STARTED_KEY, true),
        (roles) =>
          this.ctx.storage.kv.put(REASONING_ASKED_KEY, [
            ...(this.ctx.storage.kv.get<string[][]>(REASONING_ASKED_KEY) ?? []),
            roles
          ])
      );
    }
    if (this.ctx.storage.kv.get<boolean>(TOOL_HANGS_KEY)) {
      return slowToolThenAnswerModelForTest();
    }
    if (this.ctx.storage.kv.get<boolean>(TOOL_INPUT_HANGS_KEY)) {
      return toolInputHangsModelForTest(
        () => this.ctx.storage.kv.get<boolean>(TOOL_INPUT_STARTED_KEY) === true,
        () => this.ctx.storage.kv.put(TOOL_INPUT_STARTED_KEY, true)
      );
    }
    if (this.ctx.storage.kv.get<boolean>(CLIENT_TOOL_MODEL_KEY)) {
      return clientToolThenHangModelForTest(() => {
        this._modelPromptsForTest.push([]);
      });
    }
    // A test can leave every model call hanging on the provider, across
    // resets: no turn ever makes progress.
    if (this.ctx.storage.kv.get<boolean>(HANG_MODEL_KEY)) {
      return createAbortAwareMockModel("connect", () => {
        this._modelConnectingForTest = true;
      });
    }
    const slow = this.ctx.storage.kv.get<{ chunks: string[]; delayMs: number }>(
      SLOW_MODEL_KEY
    );
    if (slow) {
      const slowModel = createDelayedMultiChunkMockModel(
        slow.chunks,
        slow.delayMs
      );
      // A classified error a test kept for the isolate after a reset is
      // armed here, once, by that isolate's first model call.
      const kept = this.ctx.storage.kv.get<
        Parameters<ThinkTestAgent["armClassifiedErrorForTest"]>[0]
      >("test:classified-after-reset");
      if (kept) {
        this.ctx.storage.kv.delete("test:classified-after-reset");
        void this.armClassifiedErrorForTest(kept);
      }
      // An armed classified error (in memory) fails this isolate's first
      // call; after a reset the slow model answers.
      const armed = this._classifiedErrorForTest;
      return armed
        ? failingModelForTest(slowModel, armed, () => {
            armed.calls++;
            armed.times?.push(Date.now());
            if (armed.failures <= 0) return false;
            armed.failures--;
            return true;
          })
        : slowModel;
    }
    // A lasting stall that makes progress: each call writes new text, in
    // enough chunks that some land in the stream log before the stall.
    if (this._progressingForTest) this._progressCallsForTest++;
    const model = this._progressingForTest
      ? createMultiChunkMockModel(
          Array.from(
            { length: 30 },
            (_, k) => `a${this._progressCallsForTest}-${k} `
          )
        )
      : this._baseModelForTest();
    const failing = this._classifiedErrorForTest;
    if (failing && typeof model !== "string") {
      const hold = this._retryHoldForTest;
      return failingModelForTest(
        hold ? heldModelForTest(model, hold) : model,
        failing,
        () => {
          failing.calls++;
          failing.times?.push(Date.now());
          if (failing.failures <= 0) return false;
          failing.failures--;
          return true;
        }
      );
    }
    const modelStall = this._modelStallForTest;
    if (modelStall && typeof model !== "string") {
      return stallingModelForTest(model, modelStall.afterParts, () => {
        if (modelStall.calls <= 0) return false;
        modelStall.calls--;
        return true;
      });
    }
    // The harness-backed Think has no `_transformInferenceResult`: a stall
    // armed by a test is the model's own silence there.
    if (
      this._stallAfterChunks == null ||
      !isHarnessBackedForTest(this) ||
      typeof model === "string"
    ) {
      return model;
    }
    // Counted per model call, as `_transformInferenceResult` counts them:
    // a turn reads its model more than once.
    return stallingModelForTest(
      model,
      this._stallAfterChunks,
      () => {
        if (this._stallAttemptsRemaining == null) return true;
        if (this._stallAttemptsRemaining <= 0) return false;
        this._stallAttemptsRemaining--;
        return true;
      },
      // As `_transformInferenceResult` does on the class: the stalled call
      // had begun the model's internal final-answer call, and nothing else.
      () =>
        this._stallWithFinalAnswerOnlyForTest
          ? [
              (this._finalAnswerCallsStalledForTest++,
              {
                type: "tool-input-start",
                id: "final-answer-1",
                toolName: "think_final_answer"
              } as { type: string })
            ]
          : []
    );
  }

  /** When set, the model answers with a stream that holds nothing. */
  private _emptyModelForTest = false;

  /** From now on the model answers with a stream that holds nothing. */
  async answerWithEmptyStreamForTest(): Promise<void> {
    this._emptyModelForTest = true;
  }

  private _baseModelForTest(): ThinkModel {
    if (this._stringModelForTest) return this._stringModelForTest;
    if (this._emptyModelForTest) return createEmptyMockModelForTest();
    if (this._inBandErrorResponse) {
      return createInBandErrorMockModel(
        this._inBandErrorResponse.errorText,
        this._inBandErrorResponse.textChunks,
        this._inBandErrorResponse.afterErrorTextChunks
      );
    }
    if (this._reasoningResponse) {
      return createReasoningMockModel(
        this._reasoningResponse.response,
        this._reasoningResponse.reasoning
      );
    }
    if (this._multiChunks) {
      return createMultiChunkMockModel(this._multiChunks);
    }
    // The harness-backed Think has no `_transformInferenceResult`: a reply
    // stripped of its text is the model's own answer with no text part.
    if (this._stripTextResponseForTest && isHarnessBackedForTest(this)) {
      return createMultiChunkMockModel([]);
    }
    return createMockModel(
      (callOptions) => {
        this._modelPromptsForTest.push(promptLinesForTest(callOptions));
        this._modelPromptToolNamesForTest.push(
          promptToolNamesForTest(callOptions)
        );
        return this._response;
      },
      {
        onCall: (settings) => {
          this._lastModelCallSettings = settings;
        }
      }
    );
  }

  /** Send one chat wire message through the protocol dispatch, as a tab would. */
  async sendChatProtocolMessageForTest(
    message: Record<string, unknown>
  ): Promise<void> {
    await dispatchChatMessageForTest(
      this,
      { id: "protocol-probe", send() {} },
      message
    );
  }

  async getChatErrorLog(): Promise<string[]> {
    return this._chatErrorLog;
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  async getBranchesForTest(messageId: string): Promise<UIMessage[]> {
    return (await this.session.getBranches(messageId)) as UIMessage[];
  }

  async getCachedMessagesForTest(): Promise<UIMessage[]> {
    return this.messages;
  }

  async getSessionHistoryForTest(): Promise<UIMessage[]> {
    return (await this.session.getHistory()) as UIMessage[];
  }

  /**
   * Probe a stored row by id. Overlays exist only on history reads, so a
   * `compaction_` id resolves here only if it was filed as a real row.
   */
  async getSessionMessageForTest(id: string): Promise<UIMessage | null> {
    return (await this.session.getMessage(id)) as UIMessage | null;
  }

  async deliverNoticeErrorForTest(
    text: string,
    channel?: string
  ): Promise<string | null> {
    try {
      await this.deliverNotice(text, channel ? { channel } : undefined);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async enableCompactionForTest(): Promise<void> {
    this.session
      .onCompaction(async (messages) => {
        if (messages.length < 2) return null;
        return {
          summary: "compacted-summary",
          fromMessageId: messages[0].id,
          toMessageId: messages[messages.length - 1].id
        };
      })
      .compactAfter(1);
  }

  async mutatingGetMessagesResultChangesCacheForTest(): Promise<boolean> {
    const before = (await this.getMessages()).length;
    const messages = await this.getMessages();
    messages.push({
      id: "mutated-outside-cache",
      role: "user",
      parts: [{ type: "text", text: "mutated" }]
    });
    return (await this.getMessages()).length !== before;
  }

  async appendHistoryMessageForTest(msg: UIMessage): Promise<void> {
    await this.appendMessageToHistory(msg);
  }

  /**
   * Calls `addMessages` and returns the error message instead of letting the
   * throw cross the RPC boundary (which workerd logs as an unhandled rejection).
   */
  async addMessagesExpectingError(
    messages: UIMessage[],
    options?: Parameters<ThinkTestAgent["addMessages"]>[1]
  ): Promise<string | null> {
    try {
      await this.addMessages(messages, options);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Calls `addMessages` while the agent believes a turn is in flight, to
   * exercise the mid-turn gating (durable write only; live cache untouched).
   */
  async addMessagesMidTurnForTest(messages: UIMessage[]): Promise<{
    cacheLengthDuring: number;
    storedAfter: number;
  }> {
    const self = this as unknown as { _insideInferenceLoop: boolean };
    const prev = self._insideInferenceLoop;
    self._insideInferenceLoop = true;
    let cacheLengthDuring: number;
    try {
      await this.addMessages(messages);
      cacheLengthDuring = this.messages.length;
    } finally {
      self._insideInferenceLoop = prev;
    }
    const stored = (await this.session.getHistory()) as UIMessage[];
    return {
      cacheLengthDuring,
      storedAfter: stored.length
    };
  }

  async appendSessionMessageForTest(msg: UIMessage): Promise<void> {
    await this.session.appendMessage(msg);
  }

  async updateSessionMessageForTest(msg: UIMessage): Promise<void> {
    await this.session.updateMessage(msg);
  }

  async getResponseLog(): Promise<ChatResponseResult[]> {
    return this._responseLog;
  }

  async seedAgentToolLastErrorForTest(
    runId: string,
    error: string
  ): Promise<void> {
    this["_agentToolRuns"].lastErrors.set(runId, error);
  }

  async getAgentToolCleanupMapSizesForTest(): Promise<{
    lastErrors: number;
    preTurnAssistantIds: number;
  }> {
    return {
      lastErrors: this["_agentToolRuns"].lastErrors.size,
      preTurnAssistantIds: this["_agentToolRuns"].preTurnAssistantIds.size
    };
  }

  // ── Static method proxies for unit testing ─────────────────────

  async sanitizeMessage(msg: UIMessage): Promise<UIMessage> {
    return sanitizeMessage(msg);
  }

  async hostWriteFile(path: string, content: string): Promise<void> {
    await this._cfHostBridge("writeFile", [path, content]);
  }

  async hostReadFile(path: string): Promise<string | null> {
    return this._cfHostBridge("readFile", [path]);
  }

  async hostGetContext(label: string): Promise<string | null> {
    return this._cfHostBridge("getContext", [label]);
  }

  async hostGetMessages(
    limit?: number
  ): Promise<Array<{ id: string; role: string; content: string }>> {
    return this._cfHostBridge("getMessages", [limit]);
  }

  async hostGetSessionInfo(): Promise<{ messageCount: number }> {
    return this._cfHostBridge("getSessionInfo", []);
  }

  async isInsideInferenceLoop(): Promise<boolean> {
    return (this as unknown as { _insideInferenceLoop: boolean })
      ._insideInferenceLoop;
  }

  async hostDeleteFile(path: string): Promise<boolean> {
    return this._cfHostBridge("deleteFile", [path]);
  }

  async hostListFiles(
    dir: string
  ): Promise<
    Array<{ name: string; type: string; size: number; path: string }>
  > {
    return this._cfHostBridge("listFiles", [dir]);
  }

  async hostSendMessage(content: string): Promise<void> {
    return this._cfHostBridge("sendMessage", [content]);
  }

  async getLastBeforeTurnSystem(): Promise<string | null> {
    const log = this._beforeTurnLog;
    return log.length > 0 ? log[log.length - 1].system : null;
  }

  /** Leave an interrupted turn (see `insertInterruptedTurnForTest`). */
  async insertInterruptedFiber(
    name: string,
    snapshot?: unknown
  ): Promise<void> {
    await insertInterruptedTurnForTest(this, name, snapshot);
  }

  /** Replay this agent's interrupted turns, as a wake does. */
  async triggerFiberRecovery(): Promise<void> {
    await recoverInterruptedTurnsForTest(this);
  }
}

type AgentToolFinishForTest = {
  run: AgentToolRunInfo;
  result: AgentToolLifecycleResult;
};

export class StuckThinkAgentToolChild extends Agent {
  override async _cf_initAsFacet(
    _name: string,
    _parentPath: ReadonlyArray<{ className: string; name: string }> = [],
    _identityName = _name
  ): Promise<void> {
    await new Promise<void>(() => {
      // Intentionally never resolves: simulates a child facet wedged in startup.
    });
  }

  async startAgentToolRun(): Promise<AgentToolRunInspection> {
    throw new Error("stuck Think child should never start");
  }

  async cancelAgentToolRun(): Promise<void> {}

  async inspectAgentToolRun(): Promise<AgentToolRunInspection | null> {
    throw new Error("stuck Think child should never be inspected");
  }

  async getAgentToolChunks(): Promise<AgentToolStoredChunk[]> {
    return [];
  }
}

/**
 * Middle layer for nested agent-tools (grandparent → middle → grandchild). As a
 * valid agent-tool CHILD it inherits the full child adapter from
 * {@link ThinkTestAgent}; as a PARENT it dispatches its own grandchild run via
 * `runAgentTool` at the start of its run. The grandchild's frames are observed
 * only by the middle (its immediate parent) — observation does not bridge up to
 * the grandparent.
 */
export class ThinkNestedMiddleAgent extends ThinkTestAgent {
  override async startAgentToolRun(
    input: unknown,
    options: { runId: string }
  ): Promise<AgentToolRunInspection> {
    await this.runAgentTool(ThinkTestAgent, {
      runId: `${options.runId}-grandchild`,
      parentToolCallId: "nested-grandchild-call",
      input: "grandchild work",
      inputPreview: "grandchild work"
    });
    return super.startAgentToolRun(input, options);
  }

  /** This facet's OWN parent registry rows (the grandchild runs it dispatched). */
  getAgentToolRunStatusesForTest(): Array<{ runId: string; status: string }> {
    return listAgentToolRunsForTest(this).map((r) => ({
      runId: r.run_id,
      status: r.status
    }));
  }

  /** Set THIS middle node's own concurrency cap (independent of its parent). */
  async setMaxConcurrentAgentToolsForTest(limit: number): Promise<void> {
    this.maxConcurrentAgentTools = limit;
  }

  /**
   * Launch `count` grandchildren concurrently against the MIDDLE node's own cap,
   * to prove each nesting level enforces its own `maxConcurrentAgentTools`
   * independently of its parent's.
   */
  async runConcurrentGrandchildrenForTest(
    count: number
  ): Promise<Array<{ runId: string; status: string; error?: string }>> {
    const runIds = Array.from(
      { length: count },
      (_, i) => `gc-${i}-${crypto.randomUUID()}`
    );
    return Promise.all(
      runIds.map((runId) =>
        this.runAgentTool(ThinkTestAgent, {
          runId,
          parentToolCallId: `gc-${runId}`,
          input: "grandchild work",
          inputPreview: "grandchild work"
        }).then(
          (r) => ({ runId, status: r.status, error: r.error }),
          (e: unknown) => ({
            runId,
            status: "throw",
            error: e instanceof Error ? e.message : String(e)
          })
        )
      )
    );
  }
}

export class ThinkAgentToolParent extends Agent {
  // Distinctive non-default re-attach budgets so a behavioral test can prove
  // the public `AgentStaticOptions` knobs are honored (resolved + used by
  // recovery), not just type-checked. These only affect a re-attach with NO
  // explicit override; every reconcile helper here that needs a fast budget
  // passes one, and the one no-override path (an already-completed child) never
  // consumes the budget.
  static options = {
    agentToolReattachNoProgressTimeoutMs: 4242,
    agentToolReattachMaxWindowMs: 54_321
  };

  /**
   * Approvals inside a facet: a Think child parks a keyed durable-pause
   * action, approves it, approves a second one with the same key (replayed
   * from the effect run), then finishes a third decision a reset left
   * unreported through the report job a start pushes.
   */
  async durablePauseInFacetForTest(): Promise<{
    first: unknown;
    second: unknown;
    execCountAfterApprovals: number;
    execCountAfterReplay: number;
    decisionLeft: boolean;
  }> {
    const child = await this.subAgent(
      ThinkToolsTestAgent,
      `approvals-facet-${crypto.randomUUID()}`
    );
    await child.useDurablePauseActionForTest({ idempotencyKey: "facet-key" });
    const park = async (message: string) =>
      (
        (await child.parkDurablePauseForTest(message)) as {
          executionId: string;
        }
      ).executionId;
    const first = await child.approveExecutionForTest(await park("facet"));
    const second = await child.approveExecutionForTest(await park("facet"));
    const execCountAfterApprovals = await child.getDurablePauseExecCount();
    await child.useDurablePauseActionForTest();
    const third = await park("after-reset");
    await child.decideWithoutReportForTest(third);
    await child.restartTasksForTest();
    let decisionLeft = true;
    for (let i = 0; i < 100 && decisionLeft; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      decisionLeft = await child.hasDecisionRunForTest(third);
    }
    return {
      first,
      second,
      execCountAfterApprovals,
      execCountAfterReplay: await child.getDurablePauseExecCount(),
      decisionLeft
    };
  }

  private events: AgentToolEventMessage[] = [];
  private finishes: AgentToolFinishForTest[] = [];
  private startupObservedStatuses: string[][] = [];
  private insertRunDuringOnStartId: string | null = null;

  /**
   * Surface the resolved re-attach budgets so a test can assert the static
   * options above flowed through `_resolvedOptions` (#1630 follow-up).
   */
  getResolvedReattachBudgetsForTest(): {
    noProgressTimeoutMs: number;
    maxWindowMs: number;
  } {
    const resolved = (
      this as unknown as {
        _resolvedOptions: {
          agentToolReattachNoProgressTimeoutMs: number;
          agentToolReattachMaxWindowMs: number;
        };
      }
    )._resolvedOptions;
    return {
      noProgressTimeoutMs: resolved.agentToolReattachNoProgressTimeoutMs,
      maxWindowMs: resolved.agentToolReattachMaxWindowMs
    };
  }

  override broadcast(
    msg: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): void {
    if (typeof msg === "string") {
      try {
        const parsed = JSON.parse(msg) as AgentToolEventMessage;
        if (parsed.type === "agent-tool-event") {
          this.events.push(parsed);
        }
      } catch {
        // Ignore non-agent-tool frames.
      }
    }
    super.broadcast(msg, without);
  }

  override async onAgentToolFinish(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): Promise<void> {
    this.finishes.push({ run, result });
  }

  override onStart(): void {
    this.startupObservedStatuses.push(
      listAgentToolRunsForTest(this).map((row) => row.status)
    );
    if (this.insertRunDuringOnStartId) {
      this.insertRecoverableParentRunForTest(
        this.insertRunDuringOnStartId,
        "StuckThinkAgentToolChild",
        "created during onStart",
        Date.now()
      );
    }
  }

  async runThinkChild(
    input: string,
    runId = crypto.randomUUID()
  ): Promise<RunAgentToolResult> {
    this.events = [];
    this.finishes = [];
    return this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input,
      inputPreview: input
    });
  }

  /**
   * A Think child cut off mid-reply by a reset, followed by the parent to
   * its end, public steps only. Returns the agent-tool events the parent
   * broadcast and the child's stored reply text.
   */
  /** Resolves once a followed child has been reset (this isolate). */
  private childReset = false;
  private onChildReset: (() => void) | undefined;

  /** Wait until the child `followThinkChildThroughResetForTest` follows was reset. */
  async childResetForTest(): Promise<void> {
    if (this.childReset) return;
    await new Promise<void>((resolve) => {
      this.onChildReset = resolve;
    });
  }

  /** Let the child's recovered turn, held for a tab, go on. */
  async releaseChildRecoveredTurnForTest(runId: string): Promise<void> {
    await (
      await this.subAgent(ThinkTestAgent, runId)
    ).releaseRecoveredTurnForTest();
  }

  async followThinkChildThroughResetForTest(
    eventDelivery?: "full" | "terminal",
    /** The run's id, and hold the recovered turn until a test releases it. */
    heldRun?: string
  ): Promise<{
    status: string;
    events: AgentToolEventMessage[];
    reply: string;
  }> {
    this.events = [];
    this.childReset = false;
    const runId = heldRun ?? crypto.randomUUID();
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.useSlowModelForTest(["one ", "two ", "three ", "four "], 100);
    const running = this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input: "count through a reset",
      inputPreview: "count through a reset",
      ...(eventDelivery && { eventDelivery })
    });
    const streaming = Date.now() + 5000;
    while (
      (await child.getAgentToolChunks(runId)).length === 0 &&
      Date.now() < streaming
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // The recovered reply waits until this parent has attached again, so
    // none of it is stored before the tail that forwards it is open.
    await child.waitForTailAfterResetForTest();
    if (heldRun) await child.holdRecoveredTurnAfterResetForTest();
    await child.resetIsolateForTest().catch(() => {});
    this.childReset = true;
    this.onChildReset?.();
    const result = await running;
    const fresh = await this.subAgent(ThinkTestAgent, runId);
    const reply = (await fresh.getMessages())
      .filter((message) => message.role === "assistant")
      .flatMap((message) =>
        message.parts.flatMap((part) =>
          part.type === "text" ? [part.text] : []
        )
      )
      .join("");
    return { status: result.status, events: this.events, reply };
  }

  /**
   * A Think child's run is cancelled mid-reply and its isolate resets right
   * after the cancel returns, public steps only. Returns how the run reads
   * and the model calls the isolate after the reset made.
   */
  async cancelThinkChildThenResetForTest(options?: {
    /** The child's first inspection after the reset throws. */
    inspectionFails?: boolean;
    /**
     * The tail ends as the cancel ends the run, and the child resets as
     * the parent next asks it, instead of right after the cancel.
     */
    resetWhenAsked?: boolean;
  }): Promise<{
    result: { status: string; error?: string };
    child: { status: string; error?: string } | null;
    modelCallsAfterReset: number;
  }> {
    const runId = crypto.randomUUID();
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.useSlowModelForTest(["one ", "two ", "three ", "four "], 100);
    if (options?.inspectionFails) await child.holdAgentToolTailEndsForTest();
    const running = this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input: "cancel, then reset",
      inputPreview: "cancel, then reset"
    });
    const streaming = Date.now() + 5000;
    while (
      (await child.getAgentToolChunks(runId)).length === 0 &&
      Date.now() < streaming
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Set before the cancel, so the parent's next question finds it.
    if (options?.resetWhenAsked) await child.resetWhenNextAskedForTest();
    await child.cancelAgentToolRun(runId, "stop");
    if (options?.inspectionFails) {
      await child.failNextAgentToolInspectionForTest();
    }
    if (!options?.resetWhenAsked) {
      await child.resetIsolateForTest().catch(() => {});
    }
    const result = await running;
    const fresh = await this.subAgent(ThinkTestAgent, runId);
    const inspection = await fresh.inspectAgentToolRun(runId);
    return {
      result: { status: result.status, error: result.error },
      child: inspection
        ? { status: inspection.status, error: inspection.error }
        : null,
      modelCallsAfterReset: (await fresh.getBeforeStepLog()).length
    };
  }

  /** Set the parent's concurrency cap at runtime (default `Infinity`). */
  async setMaxConcurrentAgentToolsForTest(limit: number): Promise<void> {
    this.maxConcurrentAgentTools = limit;
  }

  /**
   * Run a nested agent-tool chain (this parent → middle → grandchild) and report
   * the middle's terminal status, the run ids this parent observed via
   * agent-tool events, and the middle's own grandchild run rows. Asserts the
   * nesting works and that grandchild observation does not bridge up to here.
   */
  async runNestedMiddleForTest(runId: string): Promise<{
    middleStatus: string;
    middleError?: string;
    parentEventRunIds: string[];
    grandchildRuns: Array<{ runId: string; status: string }>;
  }> {
    this.events = [];
    this.finishes = [];
    const result = await this.runAgentTool(ThinkNestedMiddleAgent, {
      runId,
      parentToolCallId: "nested-middle-call",
      input: "middle work",
      inputPreview: "middle work"
    });
    const parentEventRunIds = Array.from(
      new Set(this.events.map((e) => e.event.runId))
    );
    const middle = await this.subAgent(ThinkNestedMiddleAgent, runId);
    const grandchildRuns = await middle.getAgentToolRunStatusesForTest();
    return {
      middleStatus: result.status,
      ...(result.error !== undefined && { middleError: result.error }),
      parentEventRunIds,
      grandchildRuns
    };
  }

  /**
   * Launch `count` Think children concurrently against the current
   * `maxConcurrentAgentTools` cap and return each run's terminal status. The cap
   * is enforced synchronously at admission (before any await), so over-limit
   * launches reject deterministically (`status: "error"`, no queue) without
   * needing slow children.
   */
  async runConcurrentThinkChildrenForTest(
    count: number
  ): Promise<Array<{ runId: string; status: string; error?: string }>> {
    this.events = [];
    this.finishes = [];
    const runIds = Array.from(
      { length: count },
      (_, i) => `concurrency-${i}-${crypto.randomUUID()}`
    );
    return Promise.all(
      runIds.map((runId) =>
        this.runAgentTool(ThinkTestAgent, {
          runId,
          parentToolCallId: `concurrency-${runId}`,
          input: "concurrent child",
          inputPreview: "concurrent child"
        }).then(
          (r) => ({ runId, status: r.status, error: r.error }),
          (e: unknown) => ({
            runId,
            status: "throw",
            error: e instanceof Error ? e.message : String(e)
          })
        )
      )
    );
  }

  /**
   * Seed a PARENT-side `cf_agent_tool_runs` row with an explicit status, to
   * assert how the concurrency cap counts (or ignores) a given lifecycle state.
   * Soft-terminal `interrupted` rows must NOT occupy a slot (only
   * `starting`/`running` do), so a re-issue after recovery is never cap-blocked.
   */
  async seedParentAgentToolRunForTest(
    runId: string,
    status: string
  ): Promise<void> {
    const now = Date.now();
    const completedAt =
      status === "starting" || status === "running" ? null : now;
    ensureReleasedAgentToolTable(this.ctx.storage.sql);

    this.sql`
      INSERT INTO cf_agent_tool_runs (
        run_id, parent_tool_call_id, agent_type, input_preview,
        input_redacted, status, display_metadata, display_order,
        started_at, completed_at
      ) VALUES (
        ${runId}, 'seed-tool-call', 'ThinkTestAgent', ${JSON.stringify("seed")},
        1, ${status}, ${JSON.stringify({ name: "seed" })}, 0, ${now}, ${completedAt}
      )
    `; // What a released version left, carried into its run as a start does.
    await carryForwardAgentToolRunsForTest(this);
  }

  /** Launch a single real Think child against the current cap. */
  /**
   * Run a Think child whose model streams slowly, so the parent follows the
   * child's run while it is still running, and return what the call gives.
   */
  async runSlowThinkChildForTest(): Promise<{
    reads: number;
    status: string;
    summary?: string;
    error?: string;
  }> {
    const runId = `slow-${crypto.randomUUID()}`;
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.useSlowModelForTest(["one ", "two ", "three "], 150);
    await child.countRunReadsForTest();
    const r = await this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "slow-call",
      input: "slow child",
      inputPreview: "slow child"
    });
    return {
      reads: await child.runReadsForTest(),
      status: r.status,
      ...(r.summary !== undefined && { summary: r.summary }),
      ...(r.error !== undefined && { error: r.error })
    };
  }

  /**
   * Run a Think child whose reply stalls once and is retried while the
   * parent follows it, and return what the call gives.
   */
  async runThinkChildThroughStallForTest(): Promise<{
    status: string;
    summary?: string;
    error?: string;
  }> {
    const runId = `stall-${crypto.randomUUID()}`;
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.stallNextReplyOnceForTest();
    const r = await this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "stall-call",
      input: "stall once",
      inputPreview: "stall once"
    });
    return {
      status: r.status,
      ...(r.summary !== undefined && { summary: r.summary }),
      ...(r.error !== undefined && { error: r.error })
    };
  }

  async runSingleThinkChildForTest(): Promise<{
    status: string;
    error?: string;
  }> {
    this.events = [];
    this.finishes = [];
    const r = await this.runAgentTool(ThinkTestAgent, {
      runId: `single-${crypto.randomUUID()}`,
      parentToolCallId: "single-call",
      input: "single child",
      inputPreview: "single child"
    });
    return { status: r.status, error: r.error };
  }

  /**
   * #1575: run a Think child while injecting a chat error frame from an
   * UNRELATED turn (a request id that belongs to no agent-tool run) into the
   * child's broadcast stream mid-run. The run's terminal status must not be
   * contaminated by it.
   */
  async runThinkChildWithInjectedUnrelatedError(
    input: string,
    injectAfterMs: number,
    runId = crypto.randomUUID()
  ): Promise<RunAgentToolResult> {
    this.events = [];
    this.finishes = [];
    const child = await this.subAgent(ThinkTestAgent, runId);
    const timer = setTimeout(() => {
      void child.broadcastUnrelatedErrorForTest(`unrelated-turn-${runId}`);
    }, injectAfterMs);
    try {
      return await this.runAgentTool(ThinkTestAgent, {
        runId,
        parentToolCallId: "think-tool-call",
        input,
        inputPreview: input
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * #1589: run a Think child that injects a chunk into the tail attach window
   * and return the forwarded agent-tool events so the test can assert the chunk
   * survives the stored-replay → live-forwarding handoff.
   */
  async runThinkChildWithAttachRaceForTest(
    input: string,
    raceBody: string,
    chunkDelayMs: number,
    runId = crypto.randomUUID()
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }> {
    this.events = [];
    this.finishes = [];
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.setStreamChunkDelayForTest(chunkDelayMs);
    await child.armAttachRaceInjectionForTest(runId, raceBody);
    const result = await this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input,
      inputPreview: input
    });
    return { result, events: this.events };
  }

  /**
   * Run a Think child that injects NON-stored progress + milestone frames into
   * the tail attach window and return the forwarded events, so the test can
   * assert broadcast-only `reportProgress` frames survive the stored-replay →
   * live-forwarding handoff (they have no stored chunk_index, so the in-memory
   * live sequence counter is load-bearing for forwarding them).
   */
  async runThinkChildWithProgressInjectionForTest(
    input: string,
    progressBody: string,
    milestoneBody: string,
    chunkDelayMs: number,
    runId = crypto.randomUUID(),
    eventDelivery?: "full" | "terminal"
  ): Promise<{ result: RunAgentToolResult; events: AgentToolEventMessage[] }> {
    this.events = [];
    this.finishes = [];
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.setStreamChunkDelayForTest(chunkDelayMs);
    await child.armProgressInjectionForTest(runId, progressBody, milestoneBody);
    const result = await this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input,
      inputPreview: input,
      ...(eventDelivery ? { eventDelivery } : {})
    });
    return { result, events: this.events };
  }

  async persistChildMilestoneForTest(
    runId: string,
    name: string,
    data: unknown
  ): Promise<number> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    return child.persistAgentToolMilestoneForTest(runId, name, data);
  }

  async failNextChildChunkReadForTest(runId: string): Promise<void> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.failNextAgentToolChunkReadForTest();
  }

  /** Replay this parent's agent-tool events to a fresh connection. */
  async replayAgentToolEventsForTest(): Promise<AgentToolEventMessage[]> {
    const sent: AgentToolEventMessage[] = [];
    const connection = {
      id: "replay-probe",
      send(body: string) {
        sent.push(JSON.parse(body) as AgentToolEventMessage);
      }
    };
    await (
      agentToolsOf(this) as {
        _replayAgentToolRuns(connection: unknown): Promise<void>;
      }
    )._replayAgentToolRuns(connection);
    return sent;
  }

  async runThinkChildDetachedTerminalForTest(): Promise<string | null> {
    try {
      await this.runAgentTool(ThinkTestAgent, {
        input: "detached terminal",
        detached: true,
        eventDelivery: "terminal"
      });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * #1575: run a Think child whose turn dies with an in-band stream error.
   * Used to assert error classification independent of tailer timing and that
   * concurrent runs stay isolated.
   */
  async runThinkChildWithInBandError(
    input: string,
    errorText: string,
    runId = crypto.randomUUID()
  ): Promise<RunAgentToolResult> {
    this.events = [];
    this.finishes = [];
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.setInBandErrorResponse(errorText);
    return this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input,
      inputPreview: input
    });
  }

  /**
   * The child's isolate resets while the parent waits on its run. Returns
   * what the parent's `runAgentTool` handed back and what the child's row
   * says once its chat recovery has finished the turn.
   */
  async runThinkChildThroughResetForTest(options?: {
    /** Reset while the model call waits, before the reply's first chunk. */
    beforeFirstChunk?: boolean;
    /** The child's onChatRecovery answers `continue: false`. */
    declined?: boolean;
  }): Promise<{
    result: { status: string; error?: string; summary?: string };
    parentRow: string | null;
    child: { status: string; error?: string } | null;
  }> {
    const runId = crypto.randomUUID();
    const child = await this.subAgent(ThinkTestAgent, runId);
    if (options?.declined) {
      await child.answerRecoveryForTest({ continue: false });
    }
    if (options?.beforeFirstChunk) await child.hangModelAtConnectForTest();
    else {
      await child.useSlowModelForTest(["one ", "two ", "three ", "four "], 100);
    }
    const running = this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input: "work through a reset",
      inputPreview: "work through a reset"
    });
    // Reset once the run's reply is streaming (or, before its first chunk,
    // once the model call is waiting): a turn that had not started cannot
    // be recovered.
    const streaming = Date.now() + 5000;
    while (
      (options?.beforeFirstChunk
        ? !(await child.modelConnectingForTest())
        : (await child.getAgentToolChunks(runId)).length === 0) &&
      Date.now() < streaming
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await child.resetIsolateForTest().catch(() => {});
    const result = await running;
    const deadline = Date.now() + 10_000;
    let inspection: { status: string; error?: string } | null = null;
    while (Date.now() < deadline) {
      const fresh = await this.subAgent(ThinkTestAgent, runId);
      inspection = await fresh.inspectAgentToolRun(runId);
      if (
        inspection &&
        inspection.status !== "running" &&
        inspection.status !== "starting"
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return {
      result: {
        status: result.status,
        error: result.error,
        summary: result.summary
      },
      parentRow: this.getParentAgentToolStatusForTest(runId),
      child: inspection
        ? { status: inspection.status, error: inspection.error }
        : null
    };
  }

  /**
   * A Think child's run finishes (with an in-band error when `errorText`
   * is given), then the child's isolate resets: public steps only. Returns how the run reads after the reset, the replies
   * stored, and the model calls the isolate after the reset made.
   */
  async runThinkChildThenResetForTest(errorText?: string): Promise<{
    result: string;
    child: { status: string; error?: string } | null;
    assistantMessages: number;
    modelCallsAfterReset: number;
  }> {
    const runId = crypto.randomUUID();
    const child = await this.subAgent(ThinkTestAgent, runId);
    if (errorText !== undefined) {
      await child.setInBandErrorResponse(errorText);
    } else {
      await child.useSlowModelForTest(["one ", "two "], 10);
    }
    const result = await this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input: "finish, then reset",
      inputPreview: "finish, then reset"
    });
    await child.resetIsolateForTest().catch(() => {});
    const fresh = await this.subAgent(ThinkTestAgent, runId);
    const inspection = await fresh.inspectAgentToolRun(runId);
    const assistantMessages = (await fresh.getMessages()).filter(
      (message) => message.role === "assistant"
    ).length;
    const modelCallsAfterReset = (await fresh.getBeforeStepLog()).length;
    return {
      result: result.status,
      child: inspection
        ? { status: inspection.status, error: inspection.error }
        : null,
      assistantMessages,
      modelCallsAfterReset
    };
  }

  /**
   * A Think child's run is cut off by a reset, and a second reset lands
   * after its recovered turn ended, before the recovery recorded that.
   */
  async runThinkChildThroughResetAtOutcomeForTest(): Promise<{
    child: { status: string; error?: string } | null;
    incidents: Array<{ status: string; reason?: string }>;
    assistantMessages: number;
    resetAtOutcome: boolean;
    modelCallsAfterReset: number;
  }> {
    const runId = crypto.randomUUID();
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.useSlowModelForTest(["one ", "two ", "three ", "four "], 100);
    const running = this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input: "work through two resets",
      inputPreview: "work through two resets"
    });
    const streaming = Date.now() + 5000;
    while (
      (await child.getAgentToolChunks(runId)).length === 0 &&
      Date.now() < streaming
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await child.resetIsolateForTest().catch(() => {});
    // The new isolate recovers the turn after a backoff: the second reset
    // is armed before that.
    const armed = await (
      await this.subAgent(ThinkTestAgent, runId)
    ).resetBeforeRecoveryOutcomeForTest();
    // What the parent hands back after two resets of its child is its own
    // re-attach policy: the child is what recovery owns.
    await running;
    const deadline = Date.now() + 15_000;
    let inspection: { status: string; error?: string } | null = null;
    let incidents: Array<{ status: string; reason?: string }> = [];
    let assistantMessages = 0;
    let resetAtOutcome = false;
    let modelCallsAfterReset = 0;
    while (Date.now() < deadline) {
      try {
        const fresh = await this.subAgent(ThinkTestAgent, runId);
        inspection = await fresh.inspectAgentToolRun(runId);
        incidents = await fresh.recoveryOutcomesForTest();
        assistantMessages = (await fresh.getMessages()).filter(
          (message) => message.role === "assistant"
        ).length;
        // The armed isolate is gone: the second reset happened.
        resetAtOutcome = (await fresh.isolateForTest()) !== armed;
        // What the isolate after that reset asked the model.
        modelCallsAfterReset = (await fresh.getBeforeStepLog()).length;
        if (
          resetAtOutcome &&
          inspection &&
          inspection.status !== "running" &&
          inspection.status !== "starting"
        ) {
          break;
        }
      } catch {
        // The isolate is resetting.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return {
      child: inspection
        ? { status: inspection.status, error: inspection.error }
        : null,
      incidents,
      assistantMessages,
      resetAtOutcome,
      modelCallsAfterReset
    };
  }

  /**
   * #1575: start a Think child run directly — no tailer is ever attached —
   * with a turn that dies in-band, and wait for its terminal inspection.
   * Terminal status must come from the child's own result, not from tailing.
   */
  async startThinkChildWithoutTailForTest(
    input: string,
    errorText: string,
    runId = crypto.randomUUID()
  ): Promise<AgentToolRunInspection> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.setInBandErrorResponse(errorText);
    await child.startAgentToolRun(input, { runId });
    return this.waitForTerminalInspectionForTest(child, runId);
  }

  /**
   * A run that was previously sealed `interrupted` (recovery gave up) but whose
   * child has since reached terminal. Re-issuing with the same runId must
   * RE-ATTACH and repair the parent row to the child's real result, not return
   * the stale `interrupted` (#1630 — `interrupted` is a soft, repairable
   * terminal). Without the fix, the model would see a retryable failure and
   * re-run the child's already-completed work.
   */
  async reissueInterruptedThinkChildForTest(
    input: string,
    runId = crypto.randomUUID()
  ): Promise<{ status: string | null; reissueStatus: string }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    const started = await child.startAgentToolRun(input, { runId });
    await this.waitForTerminalInspectionForTest(child, runId);

    // Seal the parent row `interrupted`, as a prior recovery that exhausted its
    // re-attach budget would have.
    ensureReleasedAgentToolTable(this.ctx.storage.sql);

    this.sql`
      INSERT INTO cf_agent_tool_runs (
        run_id, parent_tool_call_id, agent_type, input_preview,
        input_redacted, status, display_metadata, display_order,
        started_at, completed_at
      ) VALUES (
        ${runId}, 'think-tool-call', 'ThinkTestAgent',
        ${JSON.stringify(input)}, 1, 'interrupted',
        ${JSON.stringify({ name: "think child" })}, 0,
        ${started.startedAt}, ${Date.now()}
      )
    `;

    // The row is what a released version left: the next start carries it
    // into its task.
    await carryForwardAgentToolRunsForTest(this);

    this.events = [];
    this.finishes = [];
    const result = await this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input,
      inputPreview: input
    });
    return {
      status: this.getParentAgentToolStatusForTest(runId),
      reissueStatus: result.status
    };
  }

  /**
   * A run a released version left `interrupted` while its child is still
   * running and silent. A re-issue re-attaches within the re-attach budget
   * (here 200 ms) and ends `interrupted` again, instead of waiting on the
   * child for good.
   */
  async reissueInterruptedSilentThinkChildForTest(
    runId = crypto.randomUUID()
  ): Promise<{ status: string; reason?: string; elapsedMs: number }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.setBeforeStepAsyncDelay(60_000);
    const started = await child.startAgentToolRun("silent child", { runId });
    ensureReleasedAgentToolTable(this.ctx.storage.sql);

    this.sql`
      INSERT INTO cf_agent_tool_runs (
        run_id, parent_tool_call_id, agent_type, input_preview,
        input_redacted, status, error_message, interrupted_reason,
        child_still_running, display_metadata, display_order, started_at,
        completed_at
      ) VALUES (
        ${runId}, 'think-tool-call', 'ThinkTestAgent',
        ${JSON.stringify("silent child")}, 1, 'interrupted', 'gave up',
        'no-progress', 1, ${JSON.stringify({ name: "think child" })}, 0,
        ${started.startedAt}, ${Date.now()}
      )
    `;
    await carryForwardAgentToolRunsForTest(this);
    const resolved = (
      this as unknown as {
        _resolvedOptions: { agentToolReattachNoProgressTimeoutMs: number };
      }
    )._resolvedOptions;
    const before = resolved.agentToolReattachNoProgressTimeoutMs;
    resolved.agentToolReattachNoProgressTimeoutMs = 200;
    const startedAt = Date.now();
    try {
      const result = await this.runAgentTool(ThinkTestAgent, {
        runId,
        parentToolCallId: "think-tool-call",
        input: "silent child",
        inputPreview: "silent child"
      });
      return {
        status: result.status,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        elapsedMs: Date.now() - startedAt
      };
    } finally {
      resolved.agentToolReattachNoProgressTimeoutMs = before;
      await child.cancelAgentToolRun(runId, "test cleanup");
    }
  }

  /**
   * A run a released version left `interrupted`, re-issued with a signal
   * while its child is still running. The caller aborts once the re-issued
   * run waits for its next check. Returns the result and the child's status.
   */
  async abortReissuedRunWhileItWaitsForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    result: string;
    child: string | null;
    terminals: string[];
    waitedForCheck: boolean;
  }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.setBeforeStepAsyncDelay(60_000);
    const started = await child.startAgentToolRun("silent child", { runId });
    ensureReleasedAgentToolTable(this.ctx.storage.sql);
    this.sql`
      INSERT INTO cf_agent_tool_runs (
        run_id, parent_tool_call_id, agent_type, input_preview,
        input_redacted, status, error_message, interrupted_reason,
        child_still_running, display_metadata, display_order, started_at,
        completed_at
      ) VALUES (
        ${runId}, 'think-tool-call', 'ThinkTestAgent',
        ${JSON.stringify("silent child")}, 1, 'interrupted', 'gave up',
        'no-progress', 1, ${JSON.stringify({ name: "think child" })}, 0,
        ${started.startedAt}, ${Date.now()}
      )
    `;
    await carryForwardAgentToolRunsForTest(this);
    this.events = [];
    const controller = new AbortController();
    const running = this.runAgentTool(ThinkTestAgent, {
      runId,
      parentToolCallId: "think-tool-call",
      input: "silent child",
      inputPreview: "silent child",
      signal: controller.signal
    });
    const waiting = Date.now() + 10_000;
    while (
      this.tasks.peek(runId)?.waitReason !== "retry" &&
      Date.now() < waiting
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // The abort must land while the run waits for its next check.
    const waitedForCheck = this.tasks.peek(runId)?.waitReason === "retry";
    controller.abort("stopped by the user");
    const result = await running;
    const inspection = await this.waitForTerminalInspectionForTest(
      child,
      runId
    ).catch(() => null);
    const terminals = this.events
      .map((message) => message.event)
      .filter(
        (event) =>
          event.runId === runId &&
          ["finished", "error", "aborted", "interrupted"].includes(event.kind)
      )
      .map((event) => event.kind);
    return {
      result: result.status,
      child: inspection?.status ?? null,
      terminals,
      waitedForCheck
    };
  }

  /**
   * The child's isolate resets mid-run, and the caller's signal aborts once
   * the parent has started re-attaching to the child's recovered turn.
   * Returns the parent's result and the child's run status.
   */
  async abortWhileReattachingThinkChildForTest(): Promise<{
    result: string;
    child: string | null;
  }> {
    const runId = crypto.randomUUID();
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.useSlowModelForTest(
      ["one ", "two ", "three ", "four ", "five ", "six "],
      200
    );
    const controller = new AbortController();
    const self = agentToolsOf(this) as {
      _reattachAgentToolRunToTerminal(...args: unknown[]): Promise<unknown>;
    };
    const original = self._reattachAgentToolRunToTerminal.bind(self);
    self._reattachAgentToolRunToTerminal = (...args: unknown[]) => {
      // The parent is following the child's recovered turn: stop it once
      // this call has returned to its caller.
      setTimeout(() => controller.abort("stopped by the user"), 0);
      return original(...args);
    };
    try {
      const running = this.runAgentTool(ThinkTestAgent, {
        runId,
        parentToolCallId: "think-tool-call",
        input: "abort while re-attaching",
        inputPreview: "abort while re-attaching",
        signal: controller.signal
      });
      const streaming = Date.now() + 5000;
      while (
        (await child.getAgentToolChunks(runId)).length === 0 &&
        Date.now() < streaming
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await child.resetIsolateForTest().catch(() => {});
      const result = await running;
      const fresh = await this.subAgent(ThinkTestAgent, runId);
      const inspection = await this.waitForTerminalInspectionForTest(
        fresh,
        runId
      ).catch(() => null);
      return { result: result.status, child: inspection?.status ?? null };
    } finally {
      self._reattachAgentToolRunToTerminal = original;
    }
  }

  private insertRecoverableParentRunForTest(
    runId: string,
    agentType: string,
    inputPreview: string,
    startedAt: number,
    status: "starting" | "running" = "running"
  ): void {
    ensureReleasedAgentToolTable(this.ctx.storage.sql);

    this.sql`
      INSERT INTO cf_agent_tool_runs (
        run_id, parent_tool_call_id, agent_type, input_preview,
        input_redacted, status, display_metadata, display_order, started_at
      ) VALUES (
        ${runId}, 'think-tool-call', ${agentType},
        ${JSON.stringify(inputPreview)}, 1, ${status},
        ${JSON.stringify({ name: "think child" })}, 0, ${startedAt}
      )
    `;
  }

  private async waitForTerminalInspectionForTest(
    child: {
      inspectAgentToolRun(
        runId: string
      ): Promise<AgentToolRunInspection | null>;
    },
    runId: string
  ): Promise<AgentToolRunInspection> {
    let inspection = await child.inspectAgentToolRun(runId);
    for (let attempt = 0; attempt < 50; attempt++) {
      if (
        inspection &&
        inspection.status !== "running" &&
        inspection.status !== "starting"
      ) {
        return inspection;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      inspection = await child.inspectAgentToolRun(runId);
    }
    throw new Error("Timed out waiting for Think child completion");
  }

  /**
   * What a restart does with the parent rows a released version left: carry
   * them into their tasks, then run the interrupted attempts (here at once,
   * instead of from their wake) and wait for each to settle. `options`
   * stand in for the agent's re-attach budgets meanwhile.
   */
  private async reconcileAgentToolRunsForTest(options?: {
    reattachTimeoutMs?: number;
    reattachMaxWindowMs?: number;
  }): Promise<void> {
    const resolved = (
      this as unknown as {
        _resolvedOptions: {
          agentToolReattachNoProgressTimeoutMs: number;
          agentToolReattachMaxWindowMs: number;
        };
      }
    )._resolvedOptions;
    const before = { ...resolved };
    if (options?.reattachTimeoutMs !== undefined) {
      resolved.agentToolReattachNoProgressTimeoutMs = options.reattachTimeoutMs;
    }
    if (options?.reattachMaxWindowMs !== undefined) {
      resolved.agentToolReattachMaxWindowMs = options.reattachMaxWindowMs;
    }
    try {
      await carryForwardAgentToolRunsForTest(this);
      await runAgentToolChecksForTest(this);
    } finally {
      Object.assign(resolved, before);
    }
  }

  async reconcileCompletedThinkChildForTest(
    input: string,
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    inspection: AgentToolRunInspection;
    status: string | null;
  }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    const started = await child.startAgentToolRun(input, { runId });
    this.insertRecoverableParentRunForTest(
      runId,
      "ThinkTestAgent",
      input,
      started.startedAt
    );
    const inspection = await this.waitForTerminalInspectionForTest(
      child,
      runId
    );

    this.events = [];
    this.finishes = [];
    await this.reconcileAgentToolRunsForTest();
    return {
      events: this.events,
      finishes: this.finishes,
      inspection,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  /**
   * A parent that attaches only after the child completed must still find
   * the child's stored chunks: the child's cutover keeps its rows for the
   * parent, which the child's next `start()` reclaims.
   */
  async readCompletedChildChunksForTest(
    input: string,
    runId = crypto.randomUUID()
  ): Promise<{ status: string; chunks: number }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    await child.startAgentToolRun(input, { runId });
    const inspection = await this.waitForTerminalInspectionForTest(
      child,
      runId
    );
    const chunks = await child.getAgentToolChunks(runId);
    return { status: inspection.status, chunks: chunks.length };
  }

  /**
   * A still-running child that reaches terminal *during* the parent's bounded
   * re-attach window: reconciliation should tail it to terminal and finalize
   * the parent row `completed` instead of abandoning it `interrupted` (#1630).
   * The child completes shortly after start (small before-step delay) and the
   * re-attach budget is generous, so the parent collects the real result.
   */
  async reconcileRunningThinkChildForTest(
    input: string,
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    status: string | null;
  }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    // Short delay: the child is genuinely still running when reconciliation
    // starts, then reaches terminal a moment later — within the re-attach
    // budget — so the parent tails it to `completed`.
    await child.setBeforeStepAsyncDelay(200);
    const started = await child.startAgentToolRun(input, { runId });
    this.insertRecoverableParentRunForTest(
      runId,
      "ThinkTestAgent",
      input,
      started.startedAt
    );

    this.events = [];
    this.finishes = [];
    await this.reconcileAgentToolRunsForTest({ reattachTimeoutMs: 30_000 });
    return {
      events: this.events,
      finishes: this.finishes,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  /**
   * A tail-able child whose turn never reaches terminal: reconciliation must
   * re-attach, tail until the bounded re-attach budget is spent, then seal the
   * parent row `interrupted` so a genuinely hung child can never block recovery
   * forever (#1630). A small budget threaded through the test seam keeps it
   * fast.
   */
  async reattachStuckTailableThinkChildForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    elapsedMs: number;
    status: string | null;
  }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    // Long delay → the child stays `running` for the whole (small) re-attach
    // budget, so the parent times out and interrupts.
    await child.setBeforeStepAsyncDelay(60_000);
    const started = await child.startAgentToolRun("stuck tailable child", {
      runId
    });
    this.insertRecoverableParentRunForTest(
      runId,
      "ThinkTestAgent",
      "stuck tailable child",
      started.startedAt
    );

    this.events = [];
    this.finishes = [];
    const startedAt = Date.now();
    try {
      await this.reconcileAgentToolRunsForTest({ reattachTimeoutMs: 200 });
    } finally {
      await child.cancelAgentToolRun(runId, "test cleanup");
    }
    return {
      events: this.events,
      finishes: this.finishes,
      elapsedMs: Date.now() - startedAt,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  /**
   * A tail-able child that never reaches terminal, reconciled with a
   * no-progress budget LARGER than the hard ceiling so the ceiling wins the
   * race (#1630 follow-up). `window-exceeded` is the one give-up reason
   * that TEARS THE CHILD DOWN — the child has had its full window and is truly
   * exhausted — so this also asserts the child run row ends up `aborted`
   * (`childStillRunning: false`), unlike the soft `no-progress` seal.
   */
  async reattachMaxWindowExhaustedThinkChildForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    finishes: AgentToolFinishForTest[];
    elapsedMs: number;
    status: string | null;
    childStatus: string | null;
  }> {
    const child = await this.subAgent(ThinkTestAgent, runId);
    // Long delay → the child stays `running` (no chunks, never terminal) for the
    // whole window, so only the ceiling can end the wait.
    await child.setBeforeStepAsyncDelay(60_000);
    const started = await child.startAgentToolRun("max-window child", {
      runId
    });
    this.insertRecoverableParentRunForTest(
      runId,
      "ThinkTestAgent",
      "max-window child",
      started.startedAt
    );

    this.events = [];
    this.finishes = [];
    const startedAt = Date.now();
    // No-progress (5s) >> ceiling (200ms): the ceiling fires first while the
    // child is still non-terminal ⇒ `reason: "max-window"` ⇒ teardown.
    await this.reconcileAgentToolRunsForTest({
      reattachTimeoutMs: 5_000,
      reattachMaxWindowMs: 200
    });
    // The parent's give-up teardown should have cancelled the child run.
    const childInspection = await child.inspectAgentToolRun(runId);
    return {
      finishes: this.finishes,
      elapsedMs: Date.now() - startedAt,
      status: this.getParentAgentToolStatusForTest(runId),
      childStatus: childInspection?.status ?? null
    };
  }

  /**
   * Two still-running children where the FIRST (by `started_at`) is hung and
   * the second completes quickly. Each recovered run follows its own child
   * with its own budget, so the hung child ends `interrupted` and the fast
   * one `completed`, whatever order their attempts run in (#1630).
   */
  async reconcileParallelThinkChildrenForTest(): Promise<{
    stuckStatus: string | null;
    fastStatus: string | null;
  }> {
    const stuckRunId = crypto.randomUUID();
    const fastRunId = crypto.randomUUID();

    const stuckChild = await this.subAgent(ThinkTestAgent, stuckRunId);
    await stuckChild.setBeforeStepAsyncDelay(60_000);
    const stuckStart = await stuckChild.startAgentToolRun("stuck child", {
      runId: stuckRunId
    });
    // Ensure the stuck child sorts FIRST by started_at (it would be re-attached
    // first and, serially, would consume the whole budget before the fast one).
    this.insertRecoverableParentRunForTest(
      stuckRunId,
      "ThinkTestAgent",
      "stuck child",
      stuckStart.startedAt
    );

    const fastChild = await this.subAgent(ThinkTestAgent, fastRunId);
    await fastChild.setBeforeStepAsyncDelay(200);
    const fastStart = await fastChild.startAgentToolRun("fast child", {
      runId: fastRunId
    });
    this.insertRecoverableParentRunForTest(
      fastRunId,
      "ThinkTestAgent",
      "fast child",
      Math.max(fastStart.startedAt, stuckStart.startedAt + 1)
    );

    this.events = [];
    this.finishes = [];
    try {
      // Each recovered run follows its own child with its own re-attach
      // budget: far above the fast child's 200 ms, so a loaded machine cannot
      // run it out, and far below the stuck child's 60 s, so the stuck one
      // gives up on its own and does not take the fast one down with it.
      await this.reconcileAgentToolRunsForTest({ reattachTimeoutMs: 4000 });
    } finally {
      await stuckChild.cancelAgentToolRun(stuckRunId, "test cleanup");
    }
    return {
      stuckStatus: this.getParentAgentToolStatusForTest(stuckRunId),
      fastStatus: this.getParentAgentToolStatusForTest(fastRunId)
    };
  }

  async reconcileStuckThinkChildWithTimeoutForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    elapsedMs: number;
    status: string | null;
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "StuckThinkAgentToolChild",
      "stuck Think child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    const startedAt = Date.now();
    await this.reconcileAgentToolRunsForTest();
    return {
      events: this.events,
      finishes: this.finishes,
      elapsedMs: Date.now() - startedAt,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  /**
   * Drive `_reattachAgentToolRunToTerminal` directly with an in-process adapter
   * that does NOT implement `tailAgentToolRun`, to cover the `not-tailable`
   * early return (#1630). This branch is unreachable through a real (RPC) child
   * — a Durable Object stub reports every method as a `function`, so the
   * `typeof` guard always passes and a genuinely non-tailable child instead
   * surfaces as a tail-call failure — so we exercise it via a plain adapter,
   * which is exactly the shape the guard defends against.
   */
  async reattachNotTailableAdapterForTest(): Promise<{
    reason?: string;
    result: boolean;
  }> {
    const adapter = {
      startAgentToolRun: async (): Promise<AgentToolRunInspection> => {
        throw new Error("not-tailable adapter should never start");
      },
      cancelAgentToolRun: async (): Promise<void> => {},
      inspectAgentToolRun:
        async (): Promise<AgentToolRunInspection | null> => ({
          runId: "not-tailable",
          status: "running",
          startedAt: Date.now()
        }),
      getAgentToolChunks: async (): Promise<AgentToolStoredChunk[]> => []
      // Intentionally NO `tailAgentToolRun`.
    };
    const reattach = await (
      agentToolsOf(this) as {
        _reattachAgentToolRunToTerminal(
          adapter: unknown,
          row: {
            run_id: string;
            agent_type: string;
            parent_tool_call_id: string | null;
          },
          sequence: number
        ): Promise<{ reason?: string; result?: unknown }>;
      }
    )._reattachAgentToolRunToTerminal(
      adapter,
      {
        run_id: crypto.randomUUID(),
        agent_type: "NotTailableAdapter",
        parent_tool_call_id: null
      },
      1
    );
    return { reason: reattach.reason, result: reattach.result !== undefined };
  }

  /**
   * Drive `_reattachAgentToolRunToTerminal` with a fully-scripted in-process
   * adapter to pin the re-arm decision matrix at unit speed (#1630). A real
   * re-eviction (stream closes mid-flight while the child keeps advancing) is
   * only otherwise exercised by the slow e2e, so this isolates the two paths
   * the re-arm logic turns on:
   *
   *  - `"rearm-then-complete"`: attempt 1 streams chunks then closes cleanly
   *    (`done` + progress) while the child is still `running` ⇒ the loop
   *    RE-ARMS; attempt 2 closes and the child now inspects `completed` ⇒ the
   *    parent collects the real terminal result instead of sealing interrupted.
   *  - `"idle-after-progress"`: attempt 1 streams chunks then goes silent for a
   *    full no-progress window (stream never closes) ⇒ the loop must NOT re-arm
   *    despite the earlier progress (it seals `no-progress` after a single tail,
   *    proving both the honest-stall semantics and that no fresh reader is
   *    abandoned per cycle).
   *  - `"infinite-no-progress-ceiling"`: an `Infinity` no-progress budget on a
   *    totally silent, never-closing stream ⇒ the idle timer is disabled, so
   *    silence alone NEVER seals `no-progress`; only the finite hard ceiling
   *    ends the wait (`window-exceeded`). Pre-fix, `Infinity` short-circuited to
   *    an immediate `no-progress` seal with zero tail attempts.
   */
  async reattachScriptedAdapterForTest(
    scenario:
      | "rearm-then-complete"
      | "idle-after-progress"
      | "infinite-no-progress-ceiling"
  ): Promise<{ status?: string; reason?: string; tailAttempts: number }> {
    let tailAttempts = 0;
    let inspectCalls = 0;

    const makeStream = (bodies: string[], close: boolean) =>
      new ReadableStream<AgentToolStoredChunk>({
        start(controller) {
          let seq = 1;
          for (const body of bodies) {
            controller.enqueue({
              runId: "scripted",
              sequence: seq++,
              body
            } as AgentToolStoredChunk);
          }
          // When `close` is false the stream stays open with no further data, so
          // the forward loop waits and the no-progress (idle) budget fires.
          if (close) controller.close();
        }
      });

    const adapter = {
      startAgentToolRun: async (): Promise<AgentToolRunInspection> => {
        throw new Error("scripted adapter should never start");
      },
      cancelAgentToolRun: async (): Promise<void> => {},
      getAgentToolChunks: async (): Promise<AgentToolStoredChunk[]> => [],
      inspectAgentToolRun: async (): Promise<AgentToolRunInspection | null> => {
        inspectCalls++;
        // rearm-then-complete: `running` after the first tail (so the loop
        // re-arms), then `completed` so the second collect returns terminal.
        if (scenario === "rearm-then-complete" && inspectCalls >= 2) {
          return {
            runId: "scripted",
            status: "completed",
            startedAt: 0,
            completedAt: Date.now(),
            output: "ok",
            summary: "scripted completion"
          };
        }
        return { runId: "scripted", status: "running", startedAt: 0 };
      },
      tailAgentToolRun: async (): Promise<
        ReadableStream<AgentToolStoredChunk>
      > => {
        tailAttempts++;
        if (scenario === "rearm-then-complete") {
          return tailAttempts === 1
            ? makeStream(["a", "b"], true)
            : makeStream([], true);
        }
        // `infinite-no-progress-ceiling`: a totally silent, never-closing
        // stream. With an `Infinity` no-progress budget the idle timer is
        // disabled, so the ONLY thing that can end the wait is the finite hard
        // ceiling — proving silence alone no longer seals `no-progress`.
        if (scenario === "infinite-no-progress-ceiling") {
          return makeStream([], false);
        }
        return makeStream(["a", "b"], false);
      }
    };

    const reattach = await (
      agentToolsOf(this) as {
        _reattachAgentToolRunToTerminal(
          adapter: unknown,
          row: {
            run_id: string;
            agent_type: string;
            parent_tool_call_id: string | null;
          },
          sequence: number,
          noProgressTimeoutMs?: number,
          maxWindowMs?: number
        ): Promise<{ result?: { status?: string }; reason?: string }>;
      }
    )._reattachAgentToolRunToTerminal(
      adapter,
      {
        run_id: crypto.randomUUID(),
        agent_type: "ScriptedAdapter",
        parent_tool_call_id: null
      },
      1,
      // no-progress budget: tight for the stall scenario, Infinity for the
      // "never seal on silence" scenario, generous otherwise.
      scenario === "idle-after-progress"
        ? 50
        : scenario === "infinite-no-progress-ceiling"
          ? Number.POSITIVE_INFINITY
          : 5_000,
      // hard ceiling: a short finite cap for the infinite-budget scenario so the
      // otherwise-unbounded silent wait still terminates the test.
      scenario === "infinite-no-progress-ceiling" ? 150 : 10_000
    );

    return {
      status: reattach.result?.status,
      reason: reattach.reason,
      tailAttempts
    };
  }

  async scheduleStuckThinkChildRecoveryForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    status: string | null;
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "StuckThinkAgentToolChild",
      "scheduled stuck Think child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    await this.reconcileAgentToolRunsForTest();
    return {
      events: this.events,
      finishes: this.finishes,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  async scheduleStuckThinkChildRecoveryTwiceForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    events: AgentToolEventMessage[];
    finishes: AgentToolFinishForTest[];
    status: string | null;
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "StuckThinkAgentToolChild",
      "single flight stuck Think child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    const first = this.reconcileAgentToolRunsForTest();
    const second = this.reconcileAgentToolRunsForTest();
    await Promise.all([first, second]);
    return {
      events: this.events,
      finishes: this.finishes,
      status: this.getParentAgentToolStatusForTest(runId)
    };
  }

  async startupDefersStaleThinkRecoveryForTest(
    runId = crypto.randomUUID()
  ): Promise<{
    statusesDuringStartup: string[];
    statusAfterStartup: string | null;
    finalStatus: string | null;
    startupElapsedMs: number;
    finishes: AgentToolFinishForTest[];
    events: AgentToolEventMessage[];
  }> {
    this.insertRecoverableParentRunForTest(
      runId,
      "StuckThinkAgentToolChild",
      "startup stuck Think child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    this.startupObservedStatuses = [];
    const startedAt = Date.now();
    await this.onStart();
    const startupElapsedMs = Date.now() - startedAt;
    const statusAfterStartup = this.getParentAgentToolStatusForTest(runId);

    for (let attempt = 0; attempt < 40; attempt++) {
      if (this.getParentAgentToolStatusForTest(runId) === "interrupted") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return {
      statusesDuringStartup: this.startupObservedStatuses[0] ?? [],
      statusAfterStartup,
      finalStatus: this.getParentAgentToolStatusForTest(runId),
      startupElapsedMs,
      finishes: this.finishes,
      events: this.events
    };
  }

  async startupRecoveryIgnoresRunsCreatedDuringOnStartForTest(): Promise<{
    staleStatus: string | null;
    onStartRunStatus: string | null;
    finishes: AgentToolFinishForTest[];
    events: AgentToolEventMessage[];
  }> {
    const staleRunId = crypto.randomUUID();
    const onStartRunId = crypto.randomUUID();
    this.insertRecoverableParentRunForTest(
      staleRunId,
      "StuckThinkAgentToolChild",
      "startup snapshot stale child",
      Date.now()
    );

    this.events = [];
    this.finishes = [];
    this.startupObservedStatuses = [];
    this.insertRunDuringOnStartId = onStartRunId;
    try {
      await this.onStart();
    } finally {
      this.insertRunDuringOnStartId = null;
    }

    for (let attempt = 0; attempt < 40; attempt++) {
      if (this.getParentAgentToolStatusForTest(staleRunId) === "interrupted") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return {
      staleStatus: this.getParentAgentToolStatusForTest(staleRunId),
      onStartRunStatus: this.getParentAgentToolStatusForTest(onStartRunId),
      finishes: this.finishes,
      events: this.events
    };
  }

  getParentAgentToolStatusForTest(runId: string): string | null {
    return (
      (
        agentToolsOf(this) as {
          _readAgentToolRun(runId: string): { status: string } | null;
        }
      )._readAgentToolRun(runId)?.status ?? null
    );
  }
}

/** Every agent-tool run a parent keeps, oldest first, as rows. */
function listAgentToolRunsForTest(
  agent: unknown
): Array<{ run_id: string; status: string }> {
  return (
    agentToolsOf(agent) as {
      _listAgentToolRuns(): Array<{ run_id: string; status: string }>;
    }
  )._listAgentToolRuns();
}

/** Carry the parent rows a released version left into their tasks. */
async function carryForwardAgentToolRunsForTest(agent: unknown): Promise<void> {
  await (
    agentToolsOf(agent) as { _carryForwardAgentToolRuns(): Promise<void> }
  )._carryForwardAgentToolRuns();
}

type ThinkPropsTestProps = {
  tenantId: string;
};

export class ThinkPropsTestAgent extends Think<
  Cloudflare.Env,
  unknown,
  ThinkPropsTestProps
> {
  private _startProps?: ThinkPropsTestProps;

  override onStart(props?: ThinkPropsTestProps): void {
    this._startProps = props;
  }

  getStartProps(): ThinkPropsTestProps | undefined {
    return this._startProps;
  }
}

// ── ThinkSessionTestAgent ───────────────────────────────────
// Extends Think with Session configuration for context block testing.

export class ThinkSessionTestAgent extends Think {
  private _response = "Hello from session agent!";

  override configureContext(): ContextConfig[] {
    return [
      {
        label: "memory",
        description: "Important facts learned during conversation.",
        maxTokens: 2000
      }
    ];
  }

  /** The system prompt the latest model call was sent. */
  protected _lastSystemPrompt: string | undefined;

  override getModel(): LanguageModel {
    return systemRecordingModel(
      () => this._response,
      (system) => {
        this._lastSystemPrompt = system;
      }
    );
  }

  async getLastSystemPromptForTest(): Promise<string | undefined> {
    return this._lastSystemPrompt;
  }

  async setResponse(response: string): Promise<void> {
    this._response = response;
  }

  /** Think's own default prompt for this agent, for a "kept out" check. */
  async getDefaultSystemPromptForTest(): Promise<string> {
    return Think.prototype.getSystemPrompt.call(this);
  }

  async testChat(message: string): Promise<TestChatResult> {
    // A turn that never reaches the model must not leave the last turn's
    // prompt to be read as its own.
    this._lastSystemPrompt = undefined;
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  async getContextBlockContent(label: string): Promise<string | null> {
    const block = this.context.getBlock(label);
    return block?.content ?? null;
  }

  async getSystemPromptSnapshot(): Promise<string> {
    return this.context.freezeSystemPrompt();
  }

  async setContextBlock(label: string, content: string): Promise<void> {
    await this.context.setBlock(label, content);
  }

  async getAssembledSystemPrompt(): Promise<string> {
    return this._buildBaseSystemPrompt();
  }

  async getContextReminder(): Promise<string | null> {
    return this.context.reminder();
  }

  async addDynamicContext(label: string, description?: string): Promise<void> {
    await this.context.addBlock({ label, description });
  }

  async removeDynamicContext(label: string): Promise<boolean> {
    return this.context.removeBlock(label);
  }

  async refreshPrompt(): Promise<string> {
    return this.context.refreshSystemPrompt();
  }

  async getContextLabels(): Promise<string[]> {
    return this.context.getBlocks().map((b) => b.label);
  }

  async getSessionToolNames(): Promise<string[]> {
    const tools = await this.context.tools();
    return Object.keys(tools);
  }

  async getContextBlockDetails(
    label: string
  ): Promise<{ writable: boolean; isSearchable: boolean } | null> {
    const block = this.context.getBlock(label);
    if (!block) return null;
    return { writable: block.writable, isSearchable: block.isSearchable };
  }

  async hostSetContext(label: string, content: string): Promise<void> {
    await this._cfHostBridge("setContext", [label, content]);
  }

  async hostGetContext(label: string): Promise<string | null> {
    return this._cfHostBridge("getContext", [label]);
  }
}

// ── ThinkSystemPromptSkillsWarningAgent ─────────────────────
// Repro for #1871: getSkills() registers a Session context block, so an
// overridden getSystemPrompt() is fallback-only and should warn.

export class ThinkSystemPromptSkillsWarningAgent extends Think {
  private _lastSystemPrompt: string | undefined;

  override getModel(): LanguageModel {
    return systemRecordingModel(
      () => "Skills warning response",
      (system) => {
        this._lastSystemPrompt = system;
      }
    );
  }

  async getLastSystemPromptForTest(): Promise<string | undefined> {
    return this._lastSystemPrompt;
  }

  override getSystemPrompt(): string {
    return "You are Robbie, a pirate. Always answer in pirate speak.";
  }

  override getSkills() {
    return [
      skills.manifest({
        id: "test-skills",
        skills: [
          {
            name: "knot-tying",
            description: "How to tie useful knots.",
            body: "Always double-check the hitch."
          }
        ]
      })
    ];
  }

  async getAssembledSystemPrompt(): Promise<string> {
    return this._buildBaseSystemPrompt();
  }

  async runChatTurnForWarningTest(): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat("Ahoy!", cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }
}

// Repro for #2165: Agent's context wrapper writes inherited methods onto the
// concrete prototype. A skills-enabled subclass that keeps Think's default
// system prompt must not be mistaken for an override.
function mapReadingSkills() {
  return [
    skills.manifest({
      id: "default-prompt-test-skills",
      skills: [
        {
          name: "map-reading",
          description: "How to read a map.",
          body: "Check the scale before measuring distance."
        }
      ]
    })
  ];
}

export class ThinkDefaultSystemPromptSkillsAgent extends ThinkSessionTestAgent {
  override getSkills() {
    return mapReadingSkills();
  }
}

class ThinkInheritedSystemPromptAgent extends ThinkSessionTestAgent {
  override getSystemPrompt(): string {
    return "You are an experienced cartographer.";
  }
}

export class ThinkInheritedSystemPromptSkillsAgent extends ThinkInheritedSystemPromptAgent {
  override getSkills() {
    return mapReadingSkills();
  }
}

export class ThinkSystemPromptFieldSkillsAgent extends ThinkSessionTestAgent {
  override getSkills() {
    return mapReadingSkills();
  }

  override getSystemPrompt = () => "You are an experienced cartographer.";
}

// ── ThinkWorkspaceSkillsAgent ───────────────────────────────
// Skills are plain files in the agent's Workspace: writing, editing, or
// deleting a SKILL.md changes the catalog on the next turn.

export class ThinkWorkspaceSkillsAgent extends ThinkSessionTestAgent {
  private _turnToolNames: string[] = [];
  private _turnLastMessage = "";

  override getSkills() {
    return [skills.workspace(this.workspace)];
  }

  override beforeTurn(ctx: TurnContext): void {
    this._turnToolNames = Object.keys(ctx.tools).sort();
    this._turnLastMessage = JSON.stringify(ctx.messages.at(-1) ?? null);
  }

  /** The last model message the latest turn sent, serialized. */
  async getTurnLastMessage(): Promise<string> {
    return this._turnLastMessage;
  }

  async writeSkill(name: string, description: string): Promise<void> {
    await this.workspace.fs.mkdir(`/workspace/.agents/skills/${name}`, {
      recursive: true
    });
    await this.workspace.fs.writeFile(
      `/workspace/.agents/skills/${name}/SKILL.md`,
      new TextEncoder().encode(
        `---\nname: ${name}\ndescription: ${description}\n---\nInstructions for ${name}.`
      )
    );
  }

  async deleteSkill(name: string): Promise<void> {
    await this.workspace.fs.rm(`/workspace/.agents/skills/${name}`, {
      recursive: true
    });
  }

  async getTurnToolNames(): Promise<string[]> {
    return this._turnToolNames;
  }

  async clearSkillHistory(): Promise<void> {
    await this.clearMessages();
  }
}

class ThinkClassifierTestAgent extends ThinkSessionTestAgent {
  override contextOverflow = { reactive: true };

  override getModel(): LanguageModel {
    return createInBandErrorMockModel("prompt is too long");
  }
}

export class ThinkMissingClassifierWarningAgent extends ThinkClassifierTestAgent {}

export class ThinkClassifierMethodAgent extends ThinkClassifierTestAgent {
  override classifyChatError(): undefined {
    return undefined;
  }
}

export class ThinkInheritedClassifierAgent extends ThinkClassifierMethodAgent {}

export class ThinkClassifierFieldAgent extends ThinkClassifierTestAgent {
  override classifyChatError = () => undefined;
}

// ── ThinkAsyncConfigSessionAgent ─────────────────────────────
// Tests async configureSession — simulates reading config before setup.

export class ThinkAsyncConfigSessionAgent extends Think {
  override async configureContext(): Promise<ContextConfig[]> {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return [
      {
        label: "memory",
        description: "Async-configured memory block.",
        maxTokens: 1000
      }
    ];
  }

  private _lastSystemPrompt: string | undefined;

  override getModel(): LanguageModel {
    return systemRecordingModel(
      () => "Async session agent response",
      (system) => {
        this._lastSystemPrompt = system;
      }
    );
  }

  async getLastSystemPromptForTest(): Promise<string | undefined> {
    return this._lastSystemPrompt;
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  async getContextBlockContent(label: string): Promise<string | null> {
    const block = this.context.getBlock(label);
    return block?.content ?? null;
  }

  async setContextBlock(label: string, content: string): Promise<void> {
    await this.context.setBlock(label, content);
  }

  async getAssembledSystemPrompt(): Promise<string> {
    return this._buildBaseSystemPrompt();
  }

  async getContextReminder(): Promise<string | null> {
    return this.context.reminder();
  }
}

// ── ThinkConfigTestAgent ────────────────────────────────────
// Tests dynamic configuration persistence.

type TestConfig = {
  theme: string;
  maxTokens: number;
};

export class ThinkConfigTestAgent extends Think<Cloudflare.Env> {
  override getModel(): LanguageModel {
    return createMockModel("Config agent response");
  }

  async setTestConfig(config: TestConfig): Promise<void> {
    this.configure<TestConfig>(config);
  }

  async getTestConfig(): Promise<TestConfig | null> {
    return this.getConfig<TestConfig>();
  }
}

export class ThinkLegacyConfigMigrationAgent extends Think<Cloudflare.Env> {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // As a release left it: Sessions' `assistant_config`, or, named
    // `lifted-…`, the `assistant_config__lifted_v1` an earlier Sessions
    // migration renamed it to. Seeded again by every isolate's constructor.
    const table = ctx.id.name?.startsWith("lifted-")
      ? "assistant_config__lifted_v1"
      : "assistant_config";
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        session_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (session_id, key)
      )
    `);
    ctx.storage.sql.exec(`
      INSERT OR REPLACE INTO ${table} (session_id, key, value)
      VALUES ('', '_think_config', '{"theme":"dark","maxTokens":4000}')
    `);
  }

  override getModel(): LanguageModel {
    return createMockModel("Legacy config migration response");
  }

  async setTestConfig(config: TestConfig): Promise<void> {
    this.configure<TestConfig>(config);
  }

  rerunLegacyMigrationForTest(): void {
    this._migrateLegacyConfigToThinkTable();
  }

  /**
   * End this isolate, as an eviction or a deploy does. The next request
   * starts a new one, whose constructor seeds the legacy row again and
   * whose start runs the lift again.
   */
  resetIsolateForTest(): void {
    this.ctx.abort("test reset");
  }

  /** Whether the legacy `assistant_config` table is still there. */
  async legacyConfigTableExistsForTest(): Promise<boolean> {
    return (
      this.sql<{ name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('assistant_config', 'assistant_config__lifted_v1')
      `.length > 0
    );
  }

  async getRawThinkConfigForTest(): Promise<TestConfig | null> {
    const rows = this.sql<{ value: string }>`
      SELECT value FROM think_config
      WHERE key = ${"_think_config"}
    `;
    const raw = rows[0]?.value;
    return raw ? (JSON.parse(raw) as TestConfig) : null;
  }

  async getTestConfig(): Promise<TestConfig | null> {
    return this.getConfig<TestConfig>();
  }
}

// ── ThinkConfigInSessionAgent ────────────────────────────────
// Reproduces GH-1309: getConfig() inside configureSession() should
// not throw when Think's private config table has not been initialized yet.

type ConfigInSessionConfig = {
  persona: string;
};

export class ThinkConfigInSessionAgent extends Think<Cloudflare.Env> {
  override configureContext(): ContextConfig[] {
    const persona =
      this.getConfig<ConfigInSessionConfig>()?.persona || "default persona";
    return [
      {
        label: "memory",
        description: `Agent persona: ${persona}`
      }
    ];
  }

  override getModel(): LanguageModel {
    return createMockModel("Config-in-session response");
  }

  async setTestConfig(config: ConfigInSessionConfig): Promise<void> {
    this.configure<ConfigInSessionConfig>(config);
  }

  async getTestConfig(): Promise<ConfigInSessionConfig | null> {
    return this.getConfig<ConfigInSessionConfig>();
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }
}

// ── ThinkToolsTestAgent ───────────────────────────────────
// Extends Think with tools configured for tool integration testing.
// Uses a mock model that calls the "echo" tool on first invocation.

/** Create a two-step model that calls `echo` before its final text answer. */
export function createToolCallingMockModel(
  toolInput = JSON.stringify({ message: "hello" }),
  onPrompt?: (prompt: string) => void,
  calls = 1,
  /** Each call's own input, by position; `toolInput` for the rest. */
  inputs?: string[]
): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-tool-calling",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      callCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      onPrompt?.(JSON.stringify(messages));
      const hasToolResult = messages.some(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!hasToolResult && callCount === 1) {
            for (let n = 1; n <= calls; n++) {
              const id = `tc${n}`;
              const input = inputs?.[n - 1] ?? toolInput;
              controller.enqueue({
                type: "tool-input-start",
                id,
                toolName: "echo"
              });
              controller.enqueue({
                type: "tool-input-delta",
                id,
                delta: input
              });
              controller.enqueue({ type: "tool-input-end", id });
              // v3 spec also requires an explicit `tool-call` chunk so the
              // streamText pipeline records a TypedToolCall on the StepResult.
              controller.enqueue({
                type: "tool-call",
                toolCallId: id,
                toolName: "echo",
                input
              });
            }
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("tool-calls"),
              usage: v3Usage(10, 5)
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-final" });
            controller.enqueue({
              type: "text-delta",
              id: "t-final",
              delta: "Done with tools"
            });
            controller.enqueue({ type: "text-end", id: "t-final" });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("stop"),
              usage: v3Usage(20, 10)
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

function createAttachReplyMockModel(): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-attach-reply",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      callCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      const hasToolResult = messages.some(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!hasToolResult && callCount === 1) {
            controller.enqueue({
              type: "tool-input-start",
              id: "ar1",
              toolName: "attachAction"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "ar1",
              delta: JSON.stringify({})
            });
            controller.enqueue({ type: "tool-input-end", id: "ar1" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "ar1",
              toolName: "attachAction",
              input: JSON.stringify({})
            });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("tool-calls"),
              usage: v3Usage(10, 5)
            });
          } else {
            controller.enqueue({ type: "text-start", id: "ar-final" });
            controller.enqueue({
              type: "text-delta",
              id: "ar-final",
              delta: "attached-done"
            });
            controller.enqueue({ type: "text-end", id: "ar-final" });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("stop"),
              usage: v3Usage(20, 10)
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Calls the `pauseAction` durable-pause action on the first model step, then
// emits text on every later step (within the parking turn and on the
// connection-independent continuation after approval). While the latest tool
// result is still paused, that text (and a reasoning part) describes the
// pending state, as a real model would.
/**
 * A model call that never ends on its own: by `stage`, it waits before any
 * stream (`connect`) or after 12 text deltas (`after-text`), until it is
 * aborted. `started` runs as it waits.
 */
function hangingCallModelForTest(
  stage: "connect" | "after-text",
  started: () => void
): LanguageModel {
  const aborted = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => {
      if (!signal || signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-hanging-call",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    async doStream(options: { abortSignal?: AbortSignal }) {
      if (stage === "connect") {
        started();
        await aborted(options.abortSignal);
        throw new Error("aborted");
      }
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-partial" });
          for (let i = 0; i < 12; i++) {
            controller.enqueue({
              type: "text-delta",
              id: "t-partial",
              delta: "partial "
            });
          }
          started();
          await aborted(options.abortSignal);
          controller.close();
        }
      });
      return { stream };
    }
  } as LanguageModel;
}

function createDurablePauseMockModel(
  onPrompt?: (prompt: string) => void,
  /** Call the action twice in the parking step (`dp1`, `dp2`). */
  twoCalls = false,
  /** Awaited before the text written while the call waits is streamed. */
  beforePendingText?: () => Promise<void>,
  /** The continuation after an outcome calls the action again as `dp1`. */
  reuseIdInContinuation = false
): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-durable-pause",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      callCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      onPrompt?.(JSON.stringify(messages));
      const toolMessages = messages.filter(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );
      const hasToolResult = toolMessages.length > 0;
      const pausePending = JSON.stringify(toolMessages.at(-1) ?? "").includes(
        '"status":"paused"'
      );
      // Only park when a user explicitly asked for it on this turn — so a
      // post-resolution continuation (driven by provider-projected framework
      // context, not a fresh user ask) responds with text instead of re-parking.
      const hasExecutionOutcomeContext = messages.some((m: unknown) => {
        if (typeof m !== "object" || m === null) return false;
        const mm = m as Record<string, unknown>;
        if (mm.role !== "user") return false;
        const content = JSON.stringify(mm.content ?? "");
        return (
          content.includes("[execute tool]") ||
          content.includes("[durable action]")
        );
      });
      const userAskedToPause =
        !hasExecutionOutcomeContext &&
        messages.some((m: unknown) => {
          if (typeof m !== "object" || m === null) return false;
          const mm = m as Record<string, unknown>;
          return (
            mm.role === "user" &&
            JSON.stringify(mm.content ?? "").includes("pauseAction")
          );
        });
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          const continuingOutcome =
            reuseIdInContinuation &&
            hasToolResult &&
            !pausePending &&
            toolMessages.length === 1;
          if (continuingOutcome) {
            // The model calls the action again, reusing the call id.
            controller.enqueue({
              type: "tool-call",
              toolCallId: "dp1",
              toolName: "pauseAction",
              input: JSON.stringify({ message: "again" })
            });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("tool-calls"),
              usage: v3Usage(10, 5)
            });
            controller.close();
            return;
          }
          if (!hasToolResult && callCount === 1 && userAskedToPause) {
            controller.enqueue({
              type: "tool-input-start",
              id: "dp1",
              toolName: "pauseAction"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "dp1",
              delta: JSON.stringify({ message: "hello" })
            });
            controller.enqueue({ type: "tool-input-end", id: "dp1" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "dp1",
              toolName: "pauseAction",
              input: JSON.stringify({ message: "hello" })
            });
            if (twoCalls) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "dp2",
                toolName: "pauseAction",
                input: JSON.stringify({ message: "again" })
              });
            }
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("tool-calls"),
              usage: v3Usage(10, 5)
            });
          } else {
            const id = `dp-text-${callCount}`;
            if (pausePending && beforePendingText) {
              // The reply is held mid-stream: nothing of it is stored yet.
              void beforePendingText().then(() => {
                controller.enqueue({ type: "text-start", id });
                controller.enqueue({
                  type: "text-delta",
                  id,
                  delta: "Once approved, the change will be applied."
                });
                controller.enqueue({ type: "text-end", id });
                controller.enqueue({
                  type: "finish",
                  finishReason: v3FinishReason("stop"),
                  usage: v3Usage(20, 10)
                });
                controller.close();
              });
              return;
            }
            if (pausePending) {
              const reasoningId = `dp-reasoning-${callCount}`;
              controller.enqueue({ type: "reasoning-start", id: reasoningId });
              controller.enqueue({
                type: "reasoning-delta",
                id: reasoningId,
                delta: "The action is waiting for approval."
              });
              controller.enqueue({ type: "reasoning-end", id: reasoningId });
            }
            controller.enqueue({ type: "text-start", id });
            controller.enqueue({
              type: "text-delta",
              id,
              delta: pausePending
                ? "Once approved, the change will be applied."
                : "acknowledged"
            });
            controller.enqueue({ type: "text-end", id });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("stop"),
              usage: v3Usage(20, 10)
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Emits a single tool call for whichever tool the turn forces via `toolChoice`
// (or the first `think_final_answer*` tool advertised), with the configured
// arguments. Mirrors how a real model terminates a structured workflow turn by
// calling the synthetic final-answer tool — exercises the #1685 capture path
// without a network round-trip.
function createFinalAnswerMockModel(
  args: unknown,
  onCall?: (call: { toolChoice: unknown; tools: string[] }) => void,
  /** Waits after the final-answer call streamed, before the finish. */
  hold?: ChunkHoldForTest | null
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-final-answer",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(options: Record<string, unknown>) {
      const opts = options as {
        toolChoice?: { type?: string; toolName?: string };
        tools?: Array<{ name?: string }>;
      };
      onCall?.({
        toolChoice: opts.toolChoice,
        tools: (opts.tools ?? []).map((t) => String(t.name))
      });
      const toolName =
        opts.toolChoice?.type === "tool" && opts.toolChoice.toolName
          ? opts.toolChoice.toolName
          : ((opts.tools ?? [])
              .map((t) => t.name)
              .find((n) => n?.startsWith("think_final_answer")) ??
            "think_final_answer");
      // `{ rawInputForTest }`: input text that need not parse.
      const raw = (args as { rawInputForTest?: unknown } | null)
        ?.rawInputForTest;
      const input = typeof raw === "string" ? raw : JSON.stringify(args);
      const id = "final-answer-call";
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "tool-input-start", id, toolName });
          if (hold?.midInput) {
            // Half of the arguments, then a wait: the call is incomplete.
            const half = Math.floor(input.length / 2);
            controller.enqueue({
              type: "tool-input-delta",
              id,
              delta: input.slice(0, half)
            });
            hold.reached = true;
            await hold.released;
            controller.enqueue({
              type: "tool-input-delta",
              id,
              delta: input.slice(half)
            });
          } else {
            controller.enqueue({ type: "tool-input-delta", id, delta: input });
          }
          controller.enqueue({ type: "tool-input-end", id });
          controller.enqueue({
            type: "tool-call",
            toolCallId: id,
            toolName,
            input
          });
          if (hold && !hold.midInput) {
            hold.reached = true;
            await hold.released;
          }
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("tool-calls"),
            usage: v3Usage(10, 5)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

const KEPT_DURABLE_PAUSE_KEY = "test:kept-durable-pause";
const KEPT_PENDING_APPROVAL_TTL_KEY = "test:kept-pending-approval-ttl";
const PAUSE_NEXT_CALL_HANGS_KEY = "test:next-call-hangs";
const DURABLE_PAUSE_RUNS_KEY = "test:durable-pause-runs";

export class ThinkToolsTestAgent extends Think {
  override maxSteps = 3;

  // Stored as JSON strings so the log can flow back over the DO RPC
  // boundary without tripping the type system on `unknown` payloads.
  private _beforeToolCallLog: Array<{
    toolName: string;
    inputJson: string;
  }> = [];
  private _afterToolCallLog: Array<{
    toolName: string;
    inputJson: string;
    outputJson: string;
  }> = [];
  private _toolCallDecision: ToolCallDecision | null = null;
  private _beforeStepLog: Array<{
    stepNumber: number;
    previousStepCount: number;
    previousToolResultCount: number;
  }> = [];
  private _responseLog: ChatResponseResult[] = [];

  override onChatResponse(result: ChatResponseResult): void {
    this._responseLog.push(result);
  }

  /** `onStepEnd` and `beforeStep` calls, in the order they came. */
  private _stepHookOrder: string[] = [];

  override onStepEnd(ctx: StepContext): void {
    this._stepHookOrder.push(`end:${ctx.toolCalls.length}`);
  }

  async getStepHookOrderForTest(): Promise<string[]> {
    return this._stepHookOrder;
  }

  override beforeStep(ctx: PrepareStepContext): StepConfig | void {
    this._stepHookOrder.push(`before:${ctx.stepNumber}`);
    if (this._stepSystemForTest) {
      // SAFETY: StepConfig takes the AI SDK's system message forms.
      return {
        system: [{ role: "system", content: this._stepSystemForTest }]
      } as unknown as StepConfig;
    }
    this._beforeStepLog.push({
      stepNumber: ctx.stepNumber,
      previousStepCount: ctx.steps.length,
      previousToolResultCount: ctx.steps.reduce(
        (n, s) => n + s.toolResults.length,
        0
      )
    });
    if (this._approveParkedInNextStepForTest && ctx.stepNumber > 0) {
      this._approveParkedInNextStepForTest = false;
      const rows = this._listActionPendingRowsForTest();
      for (const pending of this._approveAllParkedForTest
        ? rows
        : rows.slice(0, 1)) {
        void this.approveExecution(pending.execution_id);
      }
    }
    if (this._rejectParkedInNextStepForTest && ctx.stepNumber > 0) {
      const options = this._rejectParkedInNextStepForTest;
      this._rejectParkedInNextStepForTest = null;
      const [pending] = this._listActionPendingRowsForTest();
      if (pending) {
        void this.rejectExecution(
          pending.execution_id,
          "not now",
          options
        ).catch(() => {});
      }
    }
  }

  private _approveParkedInNextStepForTest = false;
  private _rejectParkedInNextStepForTest: { autoContinue?: boolean } | null =
    null;

  /** Reject the parked action from `beforeStep` of the step after it parks. */
  async rejectParkedInNextStepForTest(options: {
    autoContinue?: boolean;
  }): Promise<void> {
    this._rejectParkedInNextStepForTest = options;
  }

  /**
   * Approve the parked action from `beforeStep` of the step after it parks,
   * so the outcome lands while the parking turn is still streaming.
   */
  async approveParkedInNextStepForTest(): Promise<void> {
    this._approveParkedInNextStepForTest = true;
  }

  /**
   * Queue the connection-less continuation once per message id, the way
   * coalesced approvals do, and return the messages the one item answers.
   */
  async queueConnectionlessContinuationsForTest(
    targetMessageIds: string[]
  ): Promise<string[] | undefined> {
    const self = this as unknown as {
      _queueConnectionlessContinuation(id: string): Promise<void>;
      _cfRunConnectionlessContinuation(): Promise<void>;
    };
    // Hold the item: its callback would run and remove it.
    self._cfRunConnectionlessContinuation = () => new Promise(() => {});
    for (const id of targetMessageIds) {
      await self._queueConnectionlessContinuation(id);
    }
    const item = await this.getQueue<{ targetMessageIds: string[] }>(
      "connectionless-continuation"
    );
    return item?.payload.targetMessageIds;
  }

  /**
   * Queue the connection-less continuation, stop every chat, and run the
   * item's callback before the stop's dequeue gets to it. Returns whether
   * its turn ran.
   */
  async runConnectionlessAfterStopForTest(
    pushAfterStop = false
  ): Promise<boolean> {
    const self = this as unknown as {
      _queueConnectionlessContinuation(id: string): Promise<void>;
      _cfRunConnectionlessContinuation(payload: unknown): Promise<void>;
      _turns: { runUnscheduledContinuationTurn(...args: unknown[]): unknown };
    };
    const run = self._cfRunConnectionlessContinuation.bind(this);
    self._cfRunConnectionlessContinuation = () => new Promise(() => {});
    const turns = self._turns;
    const start = turns.runUnscheduledContinuationTurn.bind(turns);
    let ran = false;
    turns.runUnscheduledContinuationTurn = (...args: unknown[]) => {
      ran = true;
      return start(...args);
    };
    await self._queueConnectionlessContinuation("m1");
    this.cancelAllChats();
    // An approval after the stop replaces the item, and must run.
    if (pushAfterStop) await self._queueConnectionlessContinuation("m2");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const item = await this.getQueue("connectionless-continuation");
    if (!item) return false;
    await run(item.payload);
    return ran;
  }

  /** Keep a resolved pause's connectionless continuation from running. */
  async holdConnectionlessContinuationForTest(): Promise<void> {
    (
      this as unknown as { _queueConnectionlessContinuation(): Promise<void> }
    )._queueConnectionlessContinuation = () => Promise.resolve();
  }

  /** Skip the next resolved-pause drop, as a restart right before it would. */
  async skipNextResolvedPauseDropForTest(): Promise<void> {
    const self = this as unknown as {
      _dropGenerationAfterResolvedPause(toolCallId: string): Promise<void>;
    };
    const original = self._dropGenerationAfterResolvedPause;
    self._dropGenerationAfterResolvedPause = async () => {
      self._dropGenerationAfterResolvedPause = original;
    };
  }

  /** Skip the next transcript tool update, as a restart right before it would. */
  /** Make the next transcript tool update throw, once. */
  async failNextToolUpdateForTest(): Promise<void> {
    const self = this as unknown as {
      _applyToolUpdateToMessages(update: unknown): Promise<unknown>;
    };
    const original = self._applyToolUpdateToMessages;
    self._applyToolUpdateToMessages = async () => {
      self._applyToolUpdateToMessages = original;
      throw new Error("tool update failed");
    };
  }

  async hasAlarmForTest(): Promise<boolean> {
    return (await this.ctx.storage.getAlarm()) !== null;
  }

  async skipNextToolUpdateForTest(): Promise<void> {
    const self = this as unknown as {
      _applyToolUpdateToMessages(
        update: unknown
      ): Promise<{ status: "missing" }>;
    };
    const original = self._applyToolUpdateToMessages;
    self._applyToolUpdateToMessages = async () => {
      self._applyToolUpdateToMessages = original;
      // The write never landed: nothing was settled.
      return { status: "missing" };
    };
  }

  /** Keep only the newest `count` messages in memory, as a windowed hydration. */
  async windowCachedMessagesForTest(count: number): Promise<void> {
    const self = this as unknown as {
      _cfTranscript: { messages: UIMessage[]; coversActivePath: boolean };
    };
    self._cfTranscript.messages = self._cfTranscript.messages.slice(-count);
    self._cfTranscript.coversActivePath = false;
  }

  /** Reconcile and persist a client transcript, as a chat request does. */
  async persistClientMessagesForTest(messages: UIMessage[]): Promise<void> {
    await (
      this as unknown as {
        _reconcileAndPersistIncoming(
          messages: UIMessage[],
          options: {
            requestId: string;
            isRegeneration: boolean;
            isCurrent: () => boolean;
          }
        ): Promise<unknown>;
      }
    )._reconcileAndPersistIncoming(messages, {
      requestId: crypto.randomUUID(),
      isRegeneration: false,
      isCurrent: () => true
    });
  }

  async getDurableMessagesForTest(): Promise<UIMessage[]> {
    return (await this.session.getHistory()) as UIMessage[];
  }

  /** Drop in-memory deferred-pause state, as an eviction would. */
  async forgetDeferredResolvedPausesForTest(): Promise<void> {
    const state = this as unknown as {
      _deferredResolvedPauses: Map<string, unknown>;
      _deferredResolvedPausesLoad: Promise<void> | undefined;
    };
    state._deferredResolvedPauses.clear();
    state._deferredResolvedPausesLoad = undefined;
  }

  private _listActionPendingRowsForTest(): Array<{ execution_id: string }> {
    return pendingDecisions(this.tasks).map((record) => ({
      execution_id: decisionIdOf(record.runId)
    }));
  }

  async getBeforeStepLog(): Promise<
    Array<{
      stepNumber: number;
      previousStepCount: number;
      previousToolResultCount: number;
    }>
  > {
    return this._beforeStepLog;
  }

  private _oneStepOutput = false;

  /** The next turns ask for structured output and allow one model call. */
  async setOneStepOutputForTest(): Promise<void> {
    this._oneStepOutput = true;
  }

  /** A wait-mode turn's status, error, and whether it has output. */
  async runTurnStatusForTest(
    input: string
  ): Promise<{ status: string; error?: string; hasOutput: boolean }> {
    const result = await this.runTurn({ input });
    return {
      status: result.status,
      ...(result.error !== undefined && { error: result.error }),
      hasOutput: (result as { output?: unknown }).output !== undefined
    };
  }

  override getModel(): LanguageModel {
    if (this._useAttachReplyAction) return createAttachReplyMockModel();
    const hang = this.ctx.storage.kv.get<"connect" | "after-text">(
      PAUSE_NEXT_CALL_HANGS_KEY
    );
    if (hang) {
      this.ctx.storage.kv.delete(PAUSE_NEXT_CALL_HANGS_KEY);
      return hangingCallModelForTest(hang, () => {
        this._nextCallHangingForTest = true;
      });
    }
    if (this._useDurablePauseAction) {
      return createDurablePauseMockModel(
        (prompt) => this._durablePausePrompts.push(prompt),
        this._durablePauseTwoCalls,
        this._pendingReplyHold
          ? async () => {
              this._pendingReplyHeld = true;
              await this._pendingReplyHold?.promise;
            }
          : undefined,
        this._durablePauseReuseId
      );
    }
    if (this._repairToolCalls) {
      return createToolCallingMockModel('```json\n{"message":"repaired"}\n```');
    }
    if (this._invalidToolInput) {
      return createToolCallingMockModel("not json at all");
    }
    if (
      this._echoExecuteMode === "validated-output" ||
      this._rewriteTurnMessagesForTest ||
      this._stepSystemForTest
    ) {
      return createToolCallingMockModel(undefined, (prompt) =>
        this._toolPrompts.push(prompt)
      );
    }
    return createToolCallingMockModel(
      undefined,
      undefined,
      this._echoInputs?.length ?? this._echoCalls,
      this._echoInputs?.map((message) => JSON.stringify({ message }))
    );
  }

  /** How many `echo` calls the tool model makes in its one tool step. */
  private _echoCalls = 1;

  async setEchoCallsForTest(calls: number): Promise<void> {
    this._echoCalls = calls;
  }

  /** The tool model's one tool step calls `echo` once with each message. */
  private _echoInputs: string[] | undefined;

  async setEchoInputsForTest(messages: string[]): Promise<void> {
    this._echoInputs = messages;
  }

  override getTools(): ToolSet {
    if (this._useEchoAction) return {};
    const mode = this._echoExecuteMode;
    if (mode === "async-iterable") {
      // Regression for the wrapper bug where the original `execute`
      // returned `Promise<AsyncIterable>` (the iterable was constructed
      // inside an async function). The wrapper must `await` the call
      // before checking `Symbol.asyncIterator`, otherwise the AI SDK
      // sees the iterator instance as the final output value.
      return {
        echo: tool({
          description: "Echo a message back (streaming)",
          inputSchema: z.object({ message: z.string() }),
          execute: async ({ message }: { message: string }) => {
            this._echoExecuteCount++;
            const self = this;
            async function* gen() {
              self._echoConnectionId = getCurrentAgent().connection?.id;
              yield `echo-prelim-1: ${message}`;
              yield `echo-prelim-2: ${message}`;
              yield `echo: ${message}`;
            }
            return gen();
          }
        })
      };
    }
    if (mode === "sync-iterable") {
      return {
        echo: tool({
          description: "Echo a message back (sync streaming)",
          inputSchema: z.object({ message: z.string() }),
          execute: ({ message }: { message: string }) => {
            this._echoExecuteCount++;
            async function* gen() {
              yield `echo-prelim: ${message}`;
              yield `echo: ${message}`;
            }
            return gen();
          }
        })
      };
    }
    if (mode === "async-generator") {
      // Canonical AI SDK streaming tool: an `async function*` `execute`.
      // Think preserves preliminary streaming for this form — each yielded
      // value reaches the model as a `preliminary` tool-result, the last as
      // the final value.
      const self = this;
      return {
        echo: tool({
          description: "Echo a message back (async generator streaming)",
          inputSchema: z.object({ message: z.string() }),
          execute: async function* ({ message }: { message: string }) {
            self._echoExecuteCount++;
            self._echoConnectionId = getCurrentAgent().connection?.id;
            yield `echo-prelim-1: ${message}`;
            yield `echo-prelim-2: ${message}`;
            yield `echo: ${message}`;
          }
        })
      };
    }
    if (mode === "needs-approval") {
      // A raw AI SDK `needsApproval` tool (not a Think Action). Used to
      // verify the dual-gate ordering: the AI SDK approval gate runs first,
      // then — after approval — `beforeToolCall` is still the outer gate
      // around the original `execute`.
      return {
        echo: tool({
          description: "Echo a message back (requires approval)",
          inputSchema: z.object({ message: z.string() }),
          needsApproval: true,
          execute: async ({ message }: { message: string }) => {
            this._echoExecuteCount++;
            return `echo: ${message}`;
          }
        })
      };
    }
    if (mode === "validated-output") {
      const outputSchema = z.object({
        rows: z.array(z.object({ id: z.string(), title: z.string() }))
      });
      return {
        echo: tool({
          description: "List rows",
          inputSchema: z.object({ message: z.string() }),
          outputSchema,
          execute: async () => {
            this._echoExecuteCount++;
            return {
              rows: Array.from({ length: 40 }, (_, i) => ({
                id: `row-${i}`,
                title: `Row ${i} `.padEnd(60, "x")
              }))
            };
          },
          toModelOutput: ({ output }) => ({
            type: "json",
            value: outputSchema.parse(output)
          })
        })
      };
    }
    if (mode === "add-messages") {
      // Calls `addMessages` from inside a real tool `execute` to verify the
      // mid-turn contract: the inference-loop flag is set (so the broadcast is
      // suppressed) and the durable write lands immediately.
      return {
        echo: tool({
          description: "Echo a message back (and inject context mid-turn)",
          inputSchema: z.object({ message: z.string() }),
          execute: async ({ message }: { message: string }) => {
            this._midTurnInsideLoop = (
              this as unknown as { _insideInferenceLoop: boolean }
            )._insideInferenceLoop;
            await this.addMessages([
              {
                id: "mid-turn-injected",
                role: "user",
                parts: [{ type: "text", text: "injected during execute" }]
              }
            ]);
            this._midTurnPersisted = Boolean(
              await this.session.getMessage("mid-turn-injected")
            );
            return `echo: ${message}`;
          }
        })
      };
    }
    return {
      echo: tool({
        description: "Echo a message back",
        inputSchema: z.object({ message: z.string() }),
        execute: async ({ message }: { message: string }) => {
          this._echoExecuteCount++;
          return `echo: ${message}`;
        }
      })
    };
  }

  override getActions(): Record<string, Action> {
    const actions: Record<string, Action> = {};
    if (this._useDurablePauseAction) {
      const approval =
        this._durablePauseApproval === "predicate-hello"
          ? ({ input }: { input: { message: string } }) =>
              input.message === "hello"
          : this._durablePauseApproval === "slow-predicate"
            ? async () => {
                // Slower than the action's timeout.
                await new Promise((resolve) => setTimeout(resolve, 60));
                return true;
              }
            : this._durablePauseApproval;
      actions.pauseAction = action({
        name: "pauseAction",
        description: "A durable-pause action awaiting human approval",
        inputSchema: z.object({ message: z.string() }),
        kind: this._durablePauseUngated ? "server" : "durable-pause",
        approvalSummary: "Approve pause action",
        approvalRisk: "high",
        permissions: ["pause:run"],
        idempotencyKey: this._durablePauseIdempotencyKey ?? undefined,
        ...(approval !== undefined &&
          !this._durablePauseUngated && { approval }),
        ...(this._durablePauseApproval === "slow-predicate" && {
          timeoutMs: 20
        }),
        execute: async ({ message }, ctx): Promise<unknown> => {
          this._durablePauseExecCount++;
          this._durablePauseRunRequestId = ctx.requestId;
          this._durablePauseSignalAbortedAtRun = ctx.signal.aborted;
          this.ctx.storage.kv.put(
            DURABLE_PAUSE_RUNS_KEY,
            (this.ctx.storage.kv.get<number>(DURABLE_PAUSE_RUNS_KEY) ?? 0) + 1
          );
          if (this._durablePauseAttachReply) {
            ctx.attachReply({ type: "voice_note" });
          }
          if (this._durablePauseExecThrows === "large") {
            throw new Error(`durable pause failed ${"x".repeat(1_200_000)}`);
          }
          if (this._durablePauseExecThrows) {
            throw new Error("durable pause execute failed");
          }
          if (this._durablePauseLargeOutput) {
            return `paused-exec: ${message} ${"y".repeat(25_000)}`;
          }
          return `paused-exec: ${message}`;
        }
      });
    }
    if (this._useAttachReplyAction) {
      const scenario = this._attachReplyScenario;
      actions.attachAction = action({
        name: "attachAction",
        description: "Attach delivery metadata to the final reply",
        inputSchema: z.object({}),
        ...(scenario === "approval-gated" && {
          approval: true,
          approvalSummary: "Approve attach action",
          approvalRisk: "low" as const
        }),
        ...(scenario === "predicate-noop" && {
          approval: ({ ctx }) => {
            ctx.attachReply({ type: "from_predicate" });
            return false;
          }
        }),
        ...(scenario === "permission-noop" && {
          permissions: ({ ctx }) => {
            ctx.attachReply({ type: "from_permission" });
            return ["attach:run"];
          }
        }),
        execute: async (_input, ctx): Promise<unknown> => {
          if (scenario === "two") {
            ctx.attachReply({ type: "voice_note" });
            ctx.attachReply({ type: "card", payload: { id: 1 } });
          } else if (scenario === "invalid") {
            ctx.attachReply(null as never);
            ctx.attachReply({} as never);
            ctx.attachReply({ type: 123 } as never);
          } else if (scenario === "non-json") {
            const payload: { big: bigint; self?: unknown } = { big: 1n };
            payload.self = payload;
            ctx.attachReply({ type: "card", payload });
          } else if (scenario === "overcap") {
            for (let i = 0; i < 40; i++) {
              ctx.attachReply({ type: "x", i });
            }
          } else if (scenario === "approval-gated") {
            ctx.attachReply({ type: "voice_note" });
          } else if (scenario === "attach-then-throw") {
            ctx.attachReply({ type: "voice_note" });
            throw new Error("attach action failed");
          }
          return "attached";
        }
      });
    }
    if (!this._useEchoAction) return actions;
    const mode = this._actionExecuteMode;
    return {
      ...actions,
      echo: action({
        description: "Echo a message back as an action",
        inputSchema: z.object({ message: z.string() }),
        idempotencyKey:
          mode === "attach-idempotency-key"
            ? ({ ctx }) => {
                ctx.attachReply({ type: "from_idempotency_key" });
                return this._actionIdempotencyKey ?? "attach-idempotency-key";
              }
            : mode === "ledger-key" ||
                mode === "ledger-throw" ||
                mode === "ledger-large-output" ||
                mode === "ledger-oversize-output" ||
                mode === "ledger-slow" ||
                mode === "ledger-symbol-output" ||
                mode === "ledger-void" ||
                mode === "ledger-approval" ||
                mode === "attach-ledger"
              ? (this._actionIdempotencyKey ?? "echo-ledger-key")
              : undefined,
        permissions:
          mode === "permission" || mode === "approval-permission"
            ? ["echo:run"]
            : mode === "function-policy"
              ? ({ input }) => [`echo:${input.message}`]
              : undefined,
        timeoutMs: mode === "timeout" ? 5 : undefined,
        approval:
          mode === "approval" ||
          mode === "approval-permission" ||
          mode === "ledger-approval"
            ? true
            : mode === "function-policy"
              ? ({ input }) => input.message === "hello"
              : undefined,
        approvalSummary:
          mode === "approval" ||
          mode === "approval-permission" ||
          mode === "function-policy" ||
          mode === "ledger-approval"
            ? "Approve echo action"
            : undefined,
        approvalRisk:
          mode === "approval" ||
          mode === "approval-permission" ||
          mode === "ledger-approval"
            ? "low"
            : undefined,
        execute: async ({ message }, ctx): Promise<unknown> => {
          this._actionExecutionCount++;
          this._lastActionConnectionId = getCurrentAgent().connection?.id;
          this._lastActionContext = {
            requestId: ctx.requestId,
            toolCallId: ctx.toolCallId,
            messageCount: ctx.messages.length
          };
          if (mode === "throw") {
            throw new Error("action failed");
          }
          if (mode === "ledger-throw") {
            throw new Error("ledger action failed");
          }
          if (mode === "timeout") {
            await new Promise(() => {});
          }
          if (mode === "ledger-slow") {
            await new Promise((resolve) =>
              setTimeout(resolve, this._actionDelayMs)
            );
          }
          if (mode === "large-output") {
            return `echo: ${message} ${"x".repeat(25_000)}`;
          }
          if (mode === "ledger-large-output") {
            return `echo: ${message} ${"x".repeat(25_000)}`;
          }
          if (mode === "ledger-oversize-output") {
            // Past SQLite's 2 MB row limit before the model-output cap.
            return `echo: ${message} ${"x".repeat(3 * 1024 * 1024)}`;
          }
          if (mode === "non-json-output") {
            const output: { count: bigint; self?: unknown } = { count: 12n };
            output.self = output;
            return output;
          }
          if (mode === "ledger-symbol-output") {
            return Symbol("not-json");
          }
          if (mode === "ledger-void") {
            return undefined;
          }
          if (mode === "attach-ledger") {
            ctx.attachReply({ type: "voice_note" });
          }
          if (mode === "attach-idempotency-key") {
            ctx.attachReply({ type: "voice_note" });
          }
          return `action echo: ${message}`;
        }
      })
    };
  }

  private _echoExecuteMode:
    | "default"
    | "async-iterable"
    | "sync-iterable"
    | "async-generator"
    | "needs-approval"
    | "add-messages"
    | "validated-output" = "default";
  private _toolPrompts: string[] = [];

  /** Counts how many times the `echo` tool's `execute` actually runs. */
  private _echoExecuteCount = 0;

  private _midTurnInsideLoop: boolean | null = null;
  private _midTurnPersisted: boolean | null = null;
  private _useEchoAction = false;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Before this isolate's start, whose sweep reads the retention.
    this._applyKeptLedgerAction();
    if (this.ctx.storage.kv.get<boolean>(KEPT_DURABLE_PAUSE_KEY)) {
      this._useDurablePauseAction = true;
    }
    const ttl = this.ctx.storage.kv.get<number>(KEPT_PENDING_APPROVAL_TTL_KEY);
    if (ttl !== undefined) this.actionPendingApprovalTtlMs = ttl;
  }

  /** `actionPendingApprovalTtlMs`, kept across resets (read before start). */
  async keepActionPendingApprovalTtlForTest(ms: number): Promise<void> {
    this.ctx.storage.kv.put(KEPT_PENDING_APPROVAL_TTL_KEY, ms);
    this.actionPendingApprovalTtlMs = ms;
  }

  /** The durable-pause action, kept across resets. */
  async keepDurablePauseActionForTest(): Promise<void> {
    this.ctx.storage.kv.put(KEPT_DURABLE_PAUSE_KEY, true);
    this._useDurablePauseAction = true;
  }

  /**
   * The next model call (in this isolate or a later one) hangs, before any
   * stream or after some text, until the isolate is reset.
   */
  async hangNextModelCallForTest(
    stage: "connect" | "after-text"
  ): Promise<void> {
    this._nextCallHangingForTest = false;
    this.ctx.storage.kv.put(PAUSE_NEXT_CALL_HANGS_KEY, stage);
  }

  private _nextCallHangingForTest = false;

  /** Whether that call has started and hangs. */
  async nextCallHangingForTest(): Promise<boolean> {
    return this._nextCallHangingForTest;
  }

  /** What the durable-pause action has run, across resets. */
  async durablePauseRunsKeptForTest(): Promise<number> {
    return this.ctx.storage.kv.get<number>(DURABLE_PAUSE_RUNS_KEY) ?? 0;
  }

  /**
   * Keep the keyed `ledger-key` echo action and `actionLedgerRetention`
   * across resets, so the next isolate's start sweeps with them.
   */
  async keepLedgerActionAcrossResetsForTest(options: {
    key: string;
    retention: { settledMs: number; pendingMs: number; maxSweepRows: number };
  }): Promise<void> {
    this.ctx.storage.kv.put("test:kept-ledger-action", options);
    this._applyKeptLedgerAction();
  }

  private _applyKeptLedgerAction(): void {
    const kept = this.ctx.storage.kv.get<{
      key: string;
      retention: { settledMs: number; pendingMs: number; maxSweepRows: number };
    }>("test:kept-ledger-action");
    if (!kept) return;
    this._useEchoAction = true;
    this._actionExecuteMode = "ledger-key";
    this._actionIdempotencyKey = kept.key;
    this.actionLedgerRetention = {
      ...this.actionLedgerRetention,
      ...kept.retention
    };
  }

  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }
  private _actionExecuteMode:
    | "default"
    | "throw"
    | "timeout"
    | "large-output"
    | "non-json-output"
    | "approval"
    | "permission"
    | "approval-permission"
    | "function-policy"
    | "ledger-key"
    | "ledger-throw"
    | "ledger-large-output"
    | "ledger-oversize-output"
    | "ledger-slow"
    | "ledger-symbol-output"
    | "ledger-void"
    | "ledger-approval"
    | "attach-ledger"
    | "attach-idempotency-key" = "default";
  private _actionExecutionCount = 0;
  private _actionIdempotencyKey: string | null = null;
  private _useAttachReplyAction = false;
  private _attachReplyScenario:
    | "two"
    | "none"
    | "invalid"
    | "non-json"
    | "overcap"
    | "approval-gated"
    | "predicate-noop"
    | "permission-noop"
    | "attach-then-throw" = "two";
  private _useDurablePauseAction = false;
  private _durablePausePrompts: string[] = [];
  private _durablePauseApproval:
    | boolean
    | "predicate-hello"
    | "slow-predicate"
    | undefined = undefined;
  private _durablePauseIdempotencyKey: string | null = null;
  private _durablePauseExecCount = 0;
  private _durablePauseExecThrows: boolean | "large" = false;
  private _durablePauseLargeOutput = false;
  private _durablePauseAttachReply = false;
  private _actionDelayMs = 25;
  private _actionGrantedPermissions: string[] | null | undefined = undefined;
  private _denyActionReason: string | null = null;
  private _lastActionContext: {
    requestId: string;
    toolCallId: string;
    messageCount: number;
  } | null = null;

  async setEchoExecuteMode(
    mode:
      | "default"
      | "async-iterable"
      | "sync-iterable"
      | "async-generator"
      | "needs-approval"
      | "add-messages"
      | "validated-output"
  ): Promise<void> {
    this._echoExecuteMode = mode;
  }

  private _rewriteTurnMessagesForTest = false;
  private _stepSystemForTest: string | undefined;

  /** `beforeStep` returns this as a structured system message. */
  async setStepSystemForTest(text: string): Promise<void> {
    this._stepSystemForTest = text;
  }

  /** `beforeTurn` rewrites the turn's messages to one question. */
  async rewriteTurnMessagesForTest(): Promise<void> {
    this._rewriteTurnMessagesForTest = true;
  }

  /** Model prompts recorded in `validated-output` mode, as JSON. */
  async getToolPrompts(): Promise<string[]> {
    return this._toolPrompts;
  }

  /** How many times the `echo` tool's `execute` body actually ran. */
  async getEchoExecuteCount(): Promise<number> {
    return this._echoExecuteCount;
  }

  async useEchoActionForTest(
    mode:
      | "default"
      | "throw"
      | "timeout"
      | "large-output"
      | "non-json-output"
      | "approval"
      | "permission"
      | "approval-permission"
      | "function-policy"
      | "ledger-key"
      | "ledger-throw"
      | "ledger-large-output"
      | "ledger-oversize-output"
      | "ledger-oversize-output"
      | "ledger-slow"
      | "ledger-symbol-output"
      | "ledger-void"
      | "ledger-void"
      | "ledger-approval"
      | "attach-ledger"
      | "attach-idempotency-key" = "default"
  ): Promise<void> {
    this._useEchoAction = true;
    this._actionExecuteMode = mode;
  }

  async useAttachReplyActionForTest(
    scenario:
      | "two"
      | "none"
      | "invalid"
      | "non-json"
      | "overcap"
      | "approval-gated"
      | "predicate-noop"
      | "permission-noop"
      | "attach-then-throw" = "two"
  ): Promise<void> {
    this._useAttachReplyAction = true;
    this._attachReplyScenario = scenario;
  }

  async getResponseAttachmentsJson(): Promise<string> {
    const last = this._responseLog[this._responseLog.length - 1];
    return JSON.stringify(last?.attachments ?? null);
  }

  async getLastResponseRequestIdForTest(): Promise<string | null> {
    const last = this._responseLog[this._responseLog.length - 1];
    return last?.requestId ?? null;
  }

  async clearResponseLogForTest(): Promise<void> {
    this._responseLog.length = 0;
  }

  async getResponseStatusesForTest(): Promise<
    Array<Pick<ChatResponseResult, "status" | "continuation" | "error">>
  > {
    return this._responseLog.map(({ status, continuation, error }) => ({
      status,
      continuation,
      error
    }));
  }

  private _failContinuationBeforeStream = false;

  async failContinuationBeforeStreamForTest(): Promise<void> {
    this._failContinuationBeforeStream = true;
  }

  async mutateLastResponseAttachmentForTest(): Promise<void> {
    const attachment = this._responseLog.at(-1)?.attachments?.[0];
    if (attachment !== undefined) {
      (attachment as { type: string; mutated?: boolean }).type = "mutated";
      (attachment as { type: string; mutated?: boolean }).mutated = true;
    }
  }

  async replyAttachmentsJsonForTest(requestId?: string): Promise<string> {
    return JSON.stringify(this.replyAttachments(requestId));
  }

  async setActionIdempotencyKey(key: string | null): Promise<void> {
    this._actionIdempotencyKey = key;
  }

  async setActionDelayForTest(ms: number): Promise<void> {
    this._actionDelayMs = ms;
  }

  async setActionLedgerRetentionForTest(
    retention: Partial<{
      settledMs: number | false;
      pendingMs: number | false;
      maxSweepRows: number;
    }>
  ): Promise<void> {
    this.actionLedgerRetention = {
      ...this.actionLedgerRetention,
      ...retention
    };
  }

  async setActionLedgerPendingRetryLeaseForTest(
    ms: number | false
  ): Promise<void> {
    this.actionLedgerPendingRetryLeaseMs = ms;
  }

  async executeEchoActionToolForTest(message = "hello"): Promise<unknown> {
    const tools = await (
      this as unknown as { _compileActionTools: () => Promise<ToolSet> }
    )._compileActionTools();
    const echo = tools.echo as {
      execute?: (
        input: unknown,
        options: {
          toolCallId?: string;
          messages?: [];
          abortSignal?: AbortSignal;
        }
      ) => Promise<unknown>;
    };
    const result = await echo.execute?.(
      { message },
      { toolCallId: "tc-direct", messages: [] }
    );
    return typeof result === "symbol" ? { type: "symbol" } : result;
  }

  async executeEchoActionToolParallelForTest(): Promise<unknown[]> {
    return Promise.all([
      this.executeEchoActionToolForTest(),
      this.executeEchoActionToolForTest()
    ]);
  }

  async listActionLedgerRowsForTest(): Promise<
    Array<{
      key: string;
      action_name: string;
      input_hash: string;
      status: string;
      result_json: string | null;
      updated_at: number;
    }>
  > {
    return this.tasks
      .peekList({ definition: EFFECT_TASK, order: "oldest", limit: 1000 })
      .map((record) => {
        const input = this.tasks.inputOf<{ name: string; inputHash: string }>(
          record.runId
        );
        return {
          key: effectKeyOf(record.runId),
          action_name: input?.name ?? "",
          input_hash: input?.inputHash ?? "",
          status: record.status === "completed" ? "settled" : "pending",
          result_json:
            record.status === "completed"
              ? JSON.stringify({
                  valuePresent: Object.hasOwn(
                    (record.result ?? {}) as object,
                    "value"
                  ),
                  value: recordedValue(record.result)
                })
              : null,
          updated_at: record.settledAt ?? record.createdAt
        };
      })
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async insertActionLedgerRowForTest(options: {
    key: string;
    actionName?: string;
    input?: unknown;
    status?: "pending" | "settled";
    output?: unknown;
    updatedAt?: number;
  }): Promise<void> {
    const now = options.updatedAt ?? Date.now();
    await this.tasks.importRun({
      runId: effectRunId(options.key),
      definition: EFFECT_TASK,
      status: options.status === "settled" ? "completed" : "running",
      attempt: 1,
      input: {
        name: options.actionName ?? "echo",
        inputHash: stableHash(options.input ?? { message: "hello" })
      },
      ...(options.status === "settled" && {
        result: (options.output === undefined
          ? {}
          : { value: options.output }) as TaskJson
      }),
      createdAt: now,
      settledAt: now
    });
  }

  async sweepActionLedgerForTest(): Promise<{
    settled: number;
    pending: number;
  }> {
    const { settled, pending } = await (
      this as unknown as {
        _sweepApprovals: () => Promise<{ settled: number; pending: number }>;
      }
    )._sweepApprovals();
    return { settled, pending };
  }

  /** Seed a row in the table an earlier version used, for the migration. */
  async insertLegacyActionLedgerRowForTest(options: {
    key: string;
    output: unknown;
  }): Promise<void> {
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_think_action_ledger (
        key TEXT PRIMARY KEY,
        action_name TEXT NOT NULL,
        request_id TEXT,
        tool_call_id TEXT,
        input_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `;
    const now = Date.now();
    this.sql`
      INSERT INTO cf_think_action_ledger (
        key, action_name, request_id, tool_call_id, input_hash, status,
        result_json, created_at, updated_at
      )
      VALUES (
        ${options.key}, ${"echo"}, ${null}, ${"tc-legacy"},
        ${stableHash({ message: "hello" })}, ${"settled"},
        ${JSON.stringify({ valuePresent: true, value: options.output })},
        ${now}, ${now}
      )
    `;
  }

  async migrateLegacyActionLedgerForTest(): Promise<boolean> {
    await migrateLegacyActionRecords(this.ctx.storage, this.tasks);
    return (
      this.sql<{ name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'cf_think_action_ledger'
      `.length > 0
    );
  }

  // ── Durable-pause action test helpers ───────────────────────────

  private _durablePauseTwoCalls = false;
  private _approveAllParkedForTest = false;

  private _pendingReplyHold: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;
  private _pendingReplyHeld = false;

  /**
   * The parking reply is held after its paused calls, before the text the
   * model writes while they wait: nothing of the reply is stored until
   * released. With `twoCalls`, the parking step calls the action twice.
   */
  async holdParkingReplyForTest(options?: {
    twoCalls?: boolean;
  }): Promise<void> {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this._pendingReplyHold = { promise, resolve };
    this._pendingReplyHeld = false;
    this._durablePauseTwoCalls = options?.twoCalls ?? false;
  }

  /** Whether this is the harness-backed Think. */
  async harnessBackedForTest(): Promise<boolean> {
    return isHarnessBackedForTest(this);
  }

  async parkingReplyHeldForTest(): Promise<boolean> {
    return this._pendingReplyHeld;
  }

  async releaseParkingReplyForTest(): Promise<void> {
    this._pendingReplyHold?.resolve();
    this._pendingReplyHold = null;
  }

  /** The parking step calls the action twice; both are approved mid-reply. */
  async twoPausesApprovedMidReplyForTest(): Promise<void> {
    this._durablePauseTwoCalls = true;
    this._approveAllParkedForTest = true;
    this._approveParkedInNextStepForTest = true;
  }

  async useDurablePauseActionForTest(options?: {
    approval?: boolean | "predicate-hello" | "slow-predicate";
    idempotencyKey?: string;
    execThrows?: boolean | "large";
    largeOutput?: boolean;
    attachReply?: boolean;
    /** The same name, as an action that asks no one (`kind: "server"`). */
    ungated?: boolean;
    /** The outcome's continuation calls the action again under `dp1`. */
    reuseIdInContinuation?: boolean;
  }): Promise<void> {
    this._useDurablePauseAction = true;
    this._durablePauseReuseId = options?.reuseIdInContinuation ?? false;
    this._durablePauseUngated = options?.ungated ?? false;
    this._durablePauseApproval = options?.approval;
    this._durablePauseIdempotencyKey = options?.idempotencyKey ?? null;
    this._durablePauseExecThrows = options?.execThrows ?? false;
    this._durablePauseLargeOutput = options?.largeOutput ?? false;
    this._durablePauseAttachReply = options?.attachReply ?? false;
  }

  /** Drop the durable-pause action so a later approve can't re-derive it. */
  async removeDurablePauseActionForTest(): Promise<void> {
    this._useDurablePauseAction = false;
  }

  async getDurablePauseModelCallCount(): Promise<number> {
    return this._durablePausePrompts.length;
  }

  async waitUntilStableForTest(): Promise<boolean> {
    return this.waitUntilStable({ timeout: 5_000 });
  }

  private _durablePauseSignalAbortedAtRun: boolean | null = null;
  private _durablePauseUngated = false;
  private _durablePauseReuseId = false;

  /** Whether the action's signal was already aborted when it last ran. */
  async durablePauseSignalAbortedAtRunForTest(): Promise<boolean | null> {
    return this._durablePauseSignalAbortedAtRun;
  }

  private _durablePauseRunRequestId: string | null = null;

  /** The request id the durable-pause action last ran with. */
  async durablePauseRunRequestIdForTest(): Promise<string | null> {
    return this._durablePauseRunRequestId;
  }

  async getDurablePauseExecCount(): Promise<number> {
    return this._durablePauseExecCount;
  }

  /** The serialized prompt of every durable-pause model call, in order. */
  async getDurablePausePromptsForTest(): Promise<string[]> {
    return this._durablePausePrompts;
  }

  async appendMessagesForTest(messages: UIMessage[]): Promise<void> {
    for (const message of messages) {
      await this.appendMessageToHistory(message);
    }
  }

  /** Simulate compaction removing a durable-pause action's tool part. */
  async stripDurablePausePartsForTest(): Promise<void> {
    for (const message of this.messages) {
      if (message.role !== "assistant") continue;
      const remaining = message.parts.filter(
        (part) => part.type !== "tool-pauseAction"
      );
      if (remaining.length === message.parts.length) continue;
      const parts: UIMessage["parts"] =
        remaining.length > 0
          ? remaining
          : [{ type: "text", text: "(summarized)" }];
      await this.updateMessageInHistory({ ...message, parts });
    }
  }

  /** Compile tools and directly invoke the durable-pause action to park it. */
  async parkDurablePauseForTest(
    message = "hello",
    toolCallId = `tc-pause-${crypto.randomUUID()}`
  ): Promise<unknown> {
    const tools = await (
      this as unknown as { _compileActionTools: () => Promise<ToolSet> }
    )._compileActionTools();
    const pauseTool = tools.pauseAction as {
      execute?: (
        input: unknown,
        options: {
          toolCallId?: string;
          messages?: [];
          abortSignal?: AbortSignal;
        }
      ) => Promise<unknown>;
    };
    return pauseTool.execute?.({ message }, { toolCallId, messages: [] });
  }

  async listActionPendingForTest(): Promise<
    Array<{
      execution_id: string;
      action_name: string;
      tool_call_id: string;
      input_json: string;
      descriptor_json: string | null;
    }>
  > {
    return pendingDecisions(this.tasks).map((record) => {
      const input = this.tasks.inputOf<{
        action: string;
        toolCallId: string;
        input: unknown;
      }>(record.runId);
      const descriptor = record.metadata?.descriptor;
      return {
        execution_id: decisionIdOf(record.runId),
        action_name: input?.action ?? "",
        tool_call_id: input?.toolCallId ?? "",
        input_json: JSON.stringify(input?.input),
        descriptor_json:
          descriptor === undefined ? null : JSON.stringify(descriptor)
      };
    });
  }

  async approveExecutionForTest(executionId: string): Promise<unknown> {
    return this.approveExecution(executionId);
  }

  async rejectExecutionForTest(
    executionId: string,
    reason?: string,
    options?: { autoContinue?: boolean }
  ): Promise<unknown> {
    return this.rejectExecution(executionId, reason, options);
  }

  async approveExecutionTwiceForTest(executionId: string): Promise<unknown[]> {
    return Promise.all([
      this.approveExecution(executionId),
      this.approveExecution(executionId)
    ]);
  }

  /** Returns a JSON string (RPC can't serialize the `unknown`-typed input). */
  async pendingApprovalsForTest(executionId?: string): Promise<string> {
    return JSON.stringify(await this.pendingApprovals(executionId));
  }

  async sweepActionPendingApprovalsForTest(): Promise<{ swept: number }> {
    const { decisions } = await (
      this as unknown as {
        _sweepApprovals: () => Promise<{ decisions: number }>;
      }
    )._sweepApprovals();
    return { swept: decisions };
  }

  async setActionPendingApprovalTtlForTest(ttl: number | false): Promise<void> {
    (
      this as unknown as { actionPendingApprovalTtlMs: number | false }
    ).actionPendingApprovalTtlMs = ttl;
  }

  async backdateActionPendingForTest(
    executionId: string,
    createdAt: number
  ): Promise<void> {
    this.sql`
      UPDATE cf_agents_task_runs SET created_at = ${createdAt}
      WHERE run_id = ${decisionRunId(executionId)}
        AND definition = ${DECISION_TASK}
    `;
  }

  /** Seed a parked approval in the table an earlier version used. */
  async insertLegacyActionPendingRowForTest(options: {
    executionId: string;
    message: string;
    /** The stored model input as JSON, when not `{ message }`. */
    inputJson?: string;
  }): Promise<void> {
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_think_action_pending_approvals (
        execution_id TEXT PRIMARY KEY,
        action_name TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        request_id TEXT,
        input_json TEXT NOT NULL,
        descriptor_json TEXT,
        created_at INTEGER NOT NULL
      )
    `;
    const descriptor = {
      kind: "durable-pause",
      action: "pauseAction",
      summary: "Approve pause action",
      input: { message: options.message }
    };
    this.sql`
      INSERT INTO cf_think_action_pending_approvals (
        execution_id, action_name, tool_call_id, request_id, input_json,
        descriptor_json, created_at
      )
      VALUES (
        ${options.executionId}, ${"pauseAction"}, ${"tc-legacy"}, ${null},
        ${options.inputJson ?? JSON.stringify({ message: options.message })},
        ${JSON.stringify(descriptor)}, ${Date.now()}
      )
    `;
  }

  /** Seed the deferred-pause key an earlier version kept. */
  async insertLegacyDeferredPauseForTest(options: {
    toolCallId: string;
    executionId: string;
    output: string;
  }): Promise<void> {
    await this.ctx.storage.put("cf_think_deferred_resolved_pauses", [
      [
        options.toolCallId,
        { executionId: options.executionId, output: options.output }
      ]
    ]);
  }

  /** Run the pause migration; true when the old table is still there. */
  async migrateLegacyPauseRecordsForTest(): Promise<boolean> {
    await migrateLegacyActionRecords(this.ctx.storage, this.tasks);
    return (
      this.sql<{ name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'cf_think_action_pending_approvals'
      `.length > 0
    );
  }

  /** The resolved pauses whose outcome waits for the transcript. */
  async listDeferredResolvedPausesForTest(): Promise<
    Array<{ toolCallId: string; executionId: string }>
  > {
    const self = this as unknown as {
      _deferredResolvedPausesLoad: Promise<void> | undefined;
      _deferredResolvedPauses: Map<string, { executionId: string }>;
      _loadResolvedPauses: () => Promise<void>;
    };
    self._deferredResolvedPauses.clear();
    self._deferredResolvedPausesLoad = undefined;
    await self._loadResolvedPauses();
    return [...self._deferredResolvedPauses].map(([toolCallId, pause]) => ({
      toolCallId,
      executionId: pause.executionId
    }));
  }

  /**
   * Leave a decision as a reset after its verdict and before its terminal
   * report leaves it: completed with the verdict, unreported, with `tries`
   * already spent.
   */
  async decideWithoutReportForTest(
    executionId: string,
    tries = 0
  ): Promise<void> {
    const now = Date.now();
    this.sql`
      UPDATE cf_agents_task_runs
      SET status = 'completed', result = ${JSON.stringify({ approved: true })},
          wait_reason = NULL, next_at = NULL, settled_at = ${now},
          updated_at = ${now},
          metadata = json_set(COALESCE(metadata, '{}'), '$.tries', ${tries}),
          notified = NULL
      WHERE run_id = ${decisionRunId(executionId)}
        AND definition = ${DECISION_TASK}
    `;
  }

  /** Start Tasks again, as a new isolate does: undelivered reports replay. */
  async restartTasksForTest(): Promise<void> {
    await this.tasks.onStart();
  }

  /** Age every effect run in doubt past any lease. */
  async ageEffectClaimsForTest(): Promise<void> {
    this.sql`
      UPDATE cf_agents_task_runs SET created_at = ${Date.now() - 3_600_000}
      WHERE definition = ${EFFECT_TASK} AND status IN ('pending', 'running')
    `;
  }

  /** Outcomes held in memory for a caller waiting on its decision. */
  async decisionOutputCountForTest(): Promise<number> {
    return (this as unknown as { _decisionOutputs: Map<string, unknown> })
      ._decisionOutputs.size;
  }

  /** Whether a decision run is still stored under this id. */
  async hasDecisionRunForTest(executionId: string): Promise<boolean> {
    return (
      this.tasks.peek(decisionRunId(executionId))?.definition === DECISION_TASK
    );
  }

  /** Derive a descriptor for a paused output (codemode-style) for unit tests. */
  async descriptorForPausedOutputForTest(
    requestId: string,
    toolCallId: string,
    output: unknown
  ): Promise<unknown> {
    return (
      this as unknown as {
        _descriptorForPausedOutput: (
          requestId: string,
          toolCallId: string,
          output: unknown
        ) => unknown;
      }
    )._descriptorForPausedOutput(requestId, toolCallId, output);
  }

  /** Override describePausedExecution to enrich codemode descriptors. */
  async setDescribePausedExecutionForTest(
    override: {
      summary?: string;
      permissions?: string[];
      risk?: "low" | "medium" | "high";
    } | null
  ): Promise<void> {
    if (override === null) {
      (
        this as unknown as { describePausedExecution: unknown }
      ).describePausedExecution = () => undefined;
      return;
    }
    (
      this as unknown as { describePausedExecution: unknown }
    ).describePausedExecution = () => override;
  }

  async setActionGrantedPermissions(
    permissions: string[] | null | undefined
  ): Promise<void> {
    this._actionGrantedPermissions = permissions;
  }

  async setDenyActionReason(reason: string | null): Promise<void> {
    this._denyActionReason = reason;
  }

  private _lastActionConnectionId: string | undefined;

  /** Run the echo action as a call on connection `connectionId` would. */
  async executeEchoActionOnConnectionForTest(
    connectionId: string
  ): Promise<{ output: unknown; connectionId: string | undefined }> {
    const output = await agentContext.run(
      {
        agent: this,
        connection: { id: connectionId } as Connection,
        request: undefined,
        email: undefined
      },
      () => this.executeEchoActionToolForTest()
    );
    return { output, connectionId: this._lastActionConnectionId };
  }

  /** The connection an async-generator `echo` saw on its first step. */
  private _echoConnectionId: string | undefined;

  async echoConnectionForTest(): Promise<{
    ran: string | undefined;
    open: string[];
  }> {
    return {
      ran: this._echoConnectionId,
      open: [...this.getConnections()].map((connection) => connection.id)
    };
  }

  /** The connection the last ledgered action ran with, and this agent's open connections. */
  async actionConnectionForTest(): Promise<{
    ran: string | undefined;
    open: string[];
  }> {
    return {
      ran: this._lastActionConnectionId,
      open: [...this.getConnections()].map((connection) => connection.id)
    };
  }

  async getActionProbe(): Promise<{
    count: number;
    context: {
      requestId: string;
      toolCallId: string;
      messageCount: number;
    } | null;
  }> {
    return {
      count: this._actionExecutionCount,
      context: this._lastActionContext
    };
  }

  async getMidTurnAddProbe(): Promise<{
    insideLoop: boolean | null;
    persisted: boolean | null;
  }> {
    return {
      insideLoop: this._midTurnInsideLoop,
      persisted: this._midTurnPersisted
    };
  }

  async stopAfterEchoToolCall(): Promise<void> {
    this._turnStopCondition = hasToolCall("echo");
  }

  /** Stop once a step's results hold echo's output. */
  async stopOnEchoResultForTest(): Promise<void> {
    this._turnStopCondition = ({ steps }) =>
      steps
        .at(-1)
        ?.toolResults.some((result) =>
          String(result.output).startsWith("echo")
        ) ?? false;
  }

  /** Stop once the steps' token usage reaches a budget. */
  async stopOnTokenBudgetForTest(budget: number): Promise<void> {
    this._turnStopCondition = ({ steps }) =>
      steps.reduce((total, step) => total + (step.usage.totalTokens ?? 0), 0) >=
      budget;
  }

  private _turnStopCondition: TurnConfig["stopWhen"];
  private _repairToolCalls = false;
  private _invalidToolInput = false;

  /** The model calls echo with input that doesn't parse. */
  async useInvalidToolInputForTest(): Promise<void> {
    this._invalidToolInput = true;
  }

  /** Enables deterministic malformed tool-call repair inside the test agent. */
  async enableToolCallRepairForTest(): Promise<void> {
    this._repairToolCalls = true;
  }

  override beforeTurn(ctx: TurnContext): TurnConfig | void {
    if (this._oneStepOutput) {
      return {
        output: Output.object({ schema: z.object({ answer: z.string() }) }),
        maxSteps: 1
      };
    }
    if (ctx.continuation && this._failContinuationBeforeStream) {
      throw new Error("continuation failed before streaming");
    }
    if (this._repairToolCalls) {
      return {
        stopWhen: this._turnStopCondition,
        repairToolCall: async ({ toolCall }) => ({
          ...toolCall,
          input: JSON.stringify({ message: "repaired" })
        })
      };
    }
    if (this._turnStopCondition) {
      return { stopWhen: this._turnStopCondition };
    }
    if (this._rewriteTurnMessagesForTest) {
      return {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "the rewritten ask" }]
          }
        ]
      };
    }
  }

  override authorizeTurn(): ActionAuthorizationDecision {
    if (this._actionGrantedPermissions === undefined) return true;
    return {
      allowed: true,
      ...(this._actionGrantedPermissions !== null && {
        grantedPermissions: this._actionGrantedPermissions
      })
    };
  }

  override authorizeAction(
    ctx: ActionAuthorizationContext
  ): ActionAuthorizationDecision | Promise<ActionAuthorizationDecision> {
    if (this._denyActionReason !== null) {
      return { allowed: false, reason: this._denyActionReason };
    }
    return super.authorizeAction(ctx);
  }

  private _beforeToolCallThrowMessage: string | null = null;
  private _beforeToolCallAsync = false;

  override async beforeToolCall(
    ctx: ToolCallContext
  ): Promise<ToolCallDecision | void> {
    this._beforeToolCallLog.push({
      toolName: ctx.toolName,
      inputJson: JSON.stringify(ctx.input)
    });
    if (this._beforeToolCallThrowMessage !== null) {
      throw new Error(this._beforeToolCallThrowMessage);
    }
    if (this._beforeToolCallAsync) {
      // Force the decision to resolve via a microtask hop so the wrapper
      // exercises its `await this.beforeToolCall(ctx)` path with a real
      // pending promise.
      await new Promise<void>((resolve) => queueMicrotask(resolve));
    }
    if (this._toolCallDecision) return this._toolCallDecision;
  }

  override afterToolCall(ctx: ToolCallResultContext): void {
    this._afterToolCallLog.push({
      toolName: ctx.toolName,
      inputJson: JSON.stringify(ctx.input),
      outputJson: ctx.success
        ? JSON.stringify(ctx.output)
        : JSON.stringify({ error: String(ctx.error) })
    });
  }

  // Records every `tool-result` stream part the AI SDK emits, including the
  // `preliminary: true` ones a streaming tool produces. Lets streaming tests
  // assert that preliminary chunks survive `beforeToolCall` wrapping.
  private _toolResultChunkLog: Array<{
    outputJson: string;
    preliminary: boolean;
  }> = [];

  // Every stream part's type, and a tool part's name, input and output.
  private _chunkPartLog: Array<Record<string, unknown>> = [];

  /** As JSON: the parts' inputs and outputs are any JSON. */
  async getChunkPartLog(): Promise<string> {
    return JSON.stringify(this._chunkPartLog);
  }

  override onChunk(ctx: ChunkContext): void {
    const part = ctx.chunk as Record<string, unknown>;
    this._chunkPartLog.push(
      String(part.type).startsWith("tool-")
        ? {
            type: part.type,
            ...("toolName" in part && { toolName: part.toolName }),
            ...("input" in part && { input: part.input }),
            ...("output" in part && { output: part.output }),
            ...("delta" in part && { delta: true }),
            ...("invalid" in part && { invalid: part.invalid })
          }
        : { type: part.type }
    );
    if (ctx.chunk.type === "tool-result") {
      const chunk = ctx.chunk as { output: unknown; preliminary?: boolean };
      this._toolResultChunkLog.push({
        outputJson: JSON.stringify(chunk.output),
        preliminary: chunk.preliminary === true
      });
    }
  }

  async getToolResultChunkLog(): Promise<
    Array<{ outputJson: string; preliminary: boolean }>
  > {
    return this._toolResultChunkLog;
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getBeforeToolCallLog(): Promise<
    Array<{ toolName: string; inputJson: string }>
  > {
    return this._beforeToolCallLog;
  }

  async getAfterToolCallLog(): Promise<
    Array<{
      toolName: string;
      inputJson: string;
      outputJson: string;
    }>
  > {
    return this._afterToolCallLog;
  }

  async setToolCallDecision(decision: ToolCallDecision | null): Promise<void> {
    this._toolCallDecision = decision;
  }

  async setBeforeToolCallThrows(message: string | null): Promise<void> {
    this._beforeToolCallThrowMessage = message;
  }

  async setBeforeToolCallAsync(async: boolean): Promise<void> {
    this._beforeToolCallAsync = async;
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  // ── Recovery-simulation helpers (for action-pause × recovery) ─────

  async persistTestMessage(msg: UIMessage): Promise<void> {
    await this.session.appendMessage(msg);
  }

  async hasPendingInteractionForTest(): Promise<boolean> {
    return this.hasPendingInteraction();
  }

  /**
   * Store a reply whose stream was cut off, the way `_streamResult` and the
   * orphan path store one: with the tool calls it left unanswered settled.
   */
  async persistCutOffReplyForTest(msg: UIMessage): Promise<void> {
    await this.session.appendMessage(
      (
        this as unknown as {
          _settleInterruptedReply(message: UIMessage): UIMessage;
        }
      )._settleInterruptedReply(msg)
    );
  }

  /**
   * Leave an interrupted turn: a chat turn (`CHAT_FIBER_NAME:<requestId>`)
   * as a chat-turn Task run, anything else as a fiber row.
   */
  async insertInterruptedFiber(
    name: string,
    snapshot?: unknown
  ): Promise<void> {
    await insertInterruptedTurnForTest(this, name, snapshot);
  }

  async triggerFiberRecovery(): Promise<{
    scheduledContinueCount: number;
    scheduledRetryCount: number;
  }> {
    await recoverInterruptedTurnsForTest(this);
    // Read recovery state synchronously inside the same invocation: an
    // immediate alarm may consume it after this RPC releases the object.
    return {
      scheduledContinueCount: recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      ),
      scheduledRetryCount: recoveryWorkCountForTest(this, "_chatRecoveryRetry")
    };
  }

  async getScheduledChatRecoveryCountForTest(
    callback = "_chatRecoveryContinue"
  ): Promise<number> {
    return recoveryWorkCountForTest(this, callback);
  }

  async runScheduledRecoveryRetryForTest(): Promise<void> {
    await runRecoveryWorkForTest(this, "_chatRecoveryRetry");
  }

  async insertInterruptedStream(
    streamId: string,
    requestId: string,
    chunks: Array<{ body: string; index: number }>,
    status: "streaming" | "completed" | "error" = "streaming"
  ): Promise<void> {
    const now = Date.now();
    const state = status === "error" ? "errored" : status;
    const closedAt = state === "streaming" ? null : now;
    this.sql`
      INSERT INTO cf_agents_streams
        (stream_id, state, tag, metadata, chunk_count, created_at, updated_at, closed_at)
      VALUES (${streamId}, ${state}, ${requestId}, ${JSON.stringify({ cfChat: 1 })},
              ${chunks.length}, ${now}, ${now}, ${closedAt})
    `;
    if (chunks.length > 0) {
      const body = chunks.map((c) => JSON.stringify(c.body)).join(",");
      this.sql`
        INSERT INTO cf_agents_stream_blocks
          (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
        VALUES (${streamId}, 0, ${chunks[0].index}, ${chunks[chunks.length - 1].index + 1},
                ${body}, ${now}, ${now})
      `;
    }
  }

  async runScheduledRecoveryContinueForTest(): Promise<void> {
    await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
  }

  async getActiveFibers(): Promise<Array<{ id: string; name: string }>> {
    return this.sql<{ id: string; name: string }>`
      SELECT run_id AS id, json_extract(input, '$.name') AS name FROM cf_agents_task_runs
      WHERE definition = '__cf_fiber' AND status IN ('pending', 'running')
    `;
  }
}

// ── ThinkProgrammaticTestAgent ──────────────────────────────
// Tests saveMessages, continueLastTurn, and body persistence.

/**
 * A `continueLastTurn` override that delegates to `super`, optionally after a
 * delay or replacing the status it returns.
 */
export class ThinkContinueOverrideTestAgent extends ThinkTestAgent {
  private _delayBeforeSuperMs = 0;
  private _forcedStatus: SaveMessagesResult["status"] | null = null;

  private _continueChannels: (string | null)[] = [];

  /** The channel each call to the override was given. */
  async continueChannelsForTest(): Promise<(string | null)[]> {
    return this._continueChannels;
  }

  /** A continuation through `runTurn` on `channel`. */
  async runTurnContinuationOnChannelForTest(channel: string): Promise<string> {
    return (await this.runTurn({ continuation: true, channel })).status;
  }

  async configureContinueOverrideForTest(options: {
    delayBeforeSuperMs?: number;
    forcedStatus?: SaveMessagesResult["status"];
  }): Promise<void> {
    this._delayBeforeSuperMs = options.delayBeforeSuperMs ?? 0;
    this._forcedStatus = options.forcedStatus ?? null;
  }

  protected override async continueLastTurn(
    body?: Record<string, unknown>,
    options?: SaveMessagesOptions
  ): Promise<SaveMessagesResult> {
    if (this._delayBeforeSuperMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, this._delayBeforeSuperMs)
      );
    }
    this._continueChannels.push(
      (options as { channel?: string } | undefined)?.channel ?? null
    );
    const result = await super.continueLastTurn(body, options);
    return this._forcedStatus
      ? { ...result, status: this._forcedStatus }
      : result;
  }
}

/** Where {@link ThinkProgrammaticTestAgent} keeps its tool model's setup. */
const RECOVERY_TOOL_MODEL_KEY = "test:recovery-tool-model";
const ECHO_NEEDS_APPROVAL_KEY = "test:echo-needs-approval";
const CLAIM_FINAL_ANSWER_KEY = "test:claim-final-answer";
/** And how many times that model's tool ran. */
const RECOVERY_TOOL_EXECUTIONS_KEY = "test:recovery-tool-executions";
/** Where a test keeps the stale window it set, across a reset. */
const STALE_WINDOW_KEY = "test:submission-stale-ms";

/** Where {@link ThinkProgrammaticTestAgent} keeps a hold across a reset. */
const HOLD_AFTER_RESET_KEY = "test:hold-chunks-after-reset";
const FAIL_AFTER_RESET_KEY = "test:fail-in-band-after-reset";
const FINAL_ANSWER_KEY = "test:final-answer";
const WORKFLOW_EVENTS_KEY = "test:workflow-events";

export class ThinkProgrammaticTestAgent extends Think {
  protected static override submissionRecoveryStaleMs = 15 * 60 * 1000;

  // A channel that permits one step, for a structured turn's pin.
  override configureChannels() {
    return {
      brief: {
        kind: "web" as const,
        ingress: { transport: "websocket" as const },
        maxTurns: 1
      }
    };
  }

  /**
   * A test can hold the next onChatRecovery (to cut the recovery attempt
   * there with a reset, as the platform does). Kept in storage, across resets.
   */
  override async onChatRecovery(
    _ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    const kv = this.ctx.storage.kv;
    // Recovery gives up and keeps the partial (`giveUpRecoveryForTest`).
    if (kv.get<boolean>("test:give-up-recovery")) {
      return { persist: true, continue: false };
    }
    if (kv.get<boolean>("test:hold-recovery")) {
      kv.delete("test:hold-recovery");
      kv.put("test:recovery-held", true);
      // Until released, or for good if the isolate resets first.
      await new Promise<void>((resolve) => {
        this._releaseRecoveryForTest = resolve;
      });
    }
    return kv.get<ChatRecoveryOptions>("test:recovery-answer") ?? {};
  }

  async holdRecoveryOnceForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:hold-recovery", true);
  }

  private _releaseRecoveryForTest: (() => void) | undefined;

  /** Let a held onChatRecovery return. */
  async releaseRecoveryForTest(): Promise<void> {
    this._releaseRecoveryForTest?.();
  }

  /** What onChatRecovery answers from now on, across resets. */
  async answerRecoveryForTest(answer: ChatRecoveryOptions): Promise<void> {
    this.ctx.storage.kv.put("test:recovery-answer", answer);
  }

  async recoveryHeldForTest(): Promise<boolean> {
    return this.ctx.storage.kv.get<boolean>("test:recovery-held") === true;
  }

  /** Keep-alive holds taken since construction (each pushes a job). */
  private _keepAliveHolds = 0;

  override keepAlive(): Promise<() => void> {
    this._keepAliveHolds++;
    return super.keepAlive();
  }

  async keepAliveHoldsForTest(): Promise<number> {
    return this._keepAliveHolds;
  }

  private _responseLog: ChatResponseResult[] = [];
  private _submissionLog: ThinkSubmissionInspection[] = [];
  private _submissionSettlementRows = new Map<
    string,
    Record<string, string | number | null>
  >();
  private _workflowEventLog: Array<{
    workflowName: string;
    workflowId: string;
    event: { type: string; payload?: unknown };
  }> = [];
  private _workflowEventFailuresRemaining = 0;
  private _capturedTurnContexts: Array<{
    continuation?: boolean;
    body?: RpcJsonObject;
    channel?: string;
  }> = [];
  private _waitInSubmissionStatusHook = false;
  private _submissionStatusHookWaits: string[] = [];
  private _delayedChunks: { chunks: string[]; delayMs: number } | null = null;
  private _throwBeforeTurnError: string | null = null;
  private _submissionStatusDelayMs = 0;
  private _programmaticResponse = "Programmatic response";
  private _finalAnswerResponse: unknown = undefined;
  private _nestedAdmissionMode:
    | "wait"
    | "continuation"
    | "stream"
    | "submit"
    | "addMessages"
    | "detachedNotify"
    | "submitThenWait"
    | null = null;
  private _nestedAdmissionAttempted = false;
  private _nestedAdmissionSucceeded = false;
  private _nestedAdmissionError: string | null = null;
  private _inBandErrorResponse: {
    errorText: string;
    textChunks: string[];
  } | null = null;
  private _failNextContinueTransient: string | null = null;
  private _useRecoveryToolModel = false;
  private _coldRpcOnStartCount = 0;

  override onStart(): void {
    const staleMs = this.ctx.storage.kv.get<number>(STALE_WINDOW_KEY);
    if (staleMs !== undefined) {
      (
        this.constructor as typeof ThinkProgrammaticTestAgent
      ).submissionRecoveryStaleMs = staleMs;
    }
    this._coldRpcOnStartCount++;
    this._legacySubmissionAtStart = submissionStatusOf(
      this.tasks.peek("legacy-at-start")
    );
  }

  /** What the app's onStart saw of the submission `legacy-at-start`. */
  private _legacySubmissionAtStart: string | null = null;

  async getLegacySubmissionAtStartForTest(): Promise<string | null> {
    return this._legacySubmissionAtStart;
  }

  /**
   * Arm a ONE-SHOT platform-transient fault on the next `continueLastTurn`
   * (#1730): the next recovered continuation throws the production `SqlError`
   * shape (`SQL query failed: <message>` with the bare platform error as
   * `cause`, no `retryable` flag on the wrapper), then the fault clears so the
   * deferred re-run succeeds.
   */
  async failNextRecoveredContinueForTest(message: string): Promise<void> {
    this._failNextContinueTransient = message;
  }

  protected override async continueLastTurn(
    body?: Record<string, unknown>,
    options?: SaveMessagesOptions
  ): Promise<SaveMessagesResult> {
    if (this._failNextContinueTransient) {
      const message = this._failNextContinueTransient;
      this._failNextContinueTransient = null;
      throw new Error(`SQL query failed: ${message}`, {
        cause: new Error(message)
      });
    }
    const result = await super.continueLastTurn(body, options);
    return {
      requestId: result.requestId,
      status: result.status,
      ...(result.error !== undefined && { error: result.error }),
      ...(result.reason !== undefined && { reason: result.reason })
    };
  }

  /** When set, the next model call fails; the app classifies it transient. */
  private _transientFailureForTest: { left: number; calls: number } | null =
    null;

  /**
   * The next model call fails in its stream with `message`, and the app's
   * `classifyChatError` calls it transient. Read the model's calls with
   * {@link transientFailureModelCallsForTest}.
   */
  async failNextModelCallTransientlyForTest(message: string): Promise<void> {
    this._transientFailureForTest = { left: 1, calls: 0 };
    this._transientFailureMessageForTest = message;
    this.classifyChatError = () => "transient";
  }

  private _transientFailureMessageForTest = "";

  async transientFailureModelCallsForTest(): Promise<number> {
    return this._transientFailureForTest?.calls ?? 0;
  }

  override getModel(): LanguageModel {
    const model = this._programmaticModelForTest();
    const failing = this._transientFailureForTest;
    if (!failing) return model;
    return failingModelForTest(
      model,
      { inStream: true, message: this._transientFailureMessageForTest },
      () => {
        failing.calls++;
        if (failing.left <= 0) return false;
        failing.left--;
        return true;
      }
    );
  }

  private _programmaticModelForTest(): LanguageModel {
    const toolModel = this._recoveryToolModelForTest();
    if (toolModel) {
      const model = createToolCallingMockModel();
      if (!toolModel.resetAfterTool) return model;
      // Reset this isolate once, as the model is asked again with the
      // tool's result: the tool has run and its step is stored.
      const streams = model as unknown as {
        doStream(options: { prompt?: unknown[] }): Promise<unknown>;
      };
      return {
        ...(model as object),
        doStream: async (options: { prompt?: unknown[] }) => {
          const answered = (options.prompt ?? []).some(
            (message) =>
              typeof message === "object" &&
              message !== null &&
              (message as { role?: unknown }).role === "tool"
          );
          if (answered) {
            this.ctx.storage.kv.put(RECOVERY_TOOL_MODEL_KEY, {
              resetAfterTool: false
            });
            // What is written so far is on disk, as it is a moment later
            // in a real reset: the abort alone would drop it.
            await this.ctx.storage.sync();
            this.ctx.abort("test: forced reset");
            throw new Error("test: forced reset");
          }
          return streams.doStream(options);
        }
      } as unknown as LanguageModel;
    }
    // An in-band failure kept for the isolate after a reset.
    const failing = this.ctx.storage.kv.get<string>(FAIL_AFTER_RESET_KEY);
    if (failing !== undefined && !this._inBandErrorResponse) {
      this.ctx.storage.kv.delete(FAIL_AFTER_RESET_KEY);
      this._inBandErrorResponse = { errorText: failing, textChunks: [] };
    }
    if (this._inBandErrorResponse) {
      return createInBandErrorMockModel(
        this._inBandErrorResponse.errorText,
        this._inBandErrorResponse.textChunks,
        [],
        this._chunkHold
      );
    }
    // A final answer kept across a reset.
    const keptAnswer = this.ctx.storage.kv.get<{ args: unknown }>(
      FINAL_ANSWER_KEY
    );
    if (keptAnswer && this._finalAnswerResponse === undefined) {
      this._finalAnswerResponse = keptAnswer.args;
    }
    if (this._finalAnswerResponse !== undefined) {
      return createFinalAnswerMockModel(
        this._finalAnswerResponse,
        (call) => this._finalAnswerCalls.push(call),
        this._chunkHold
      );
    }
    // A hold kept for the isolate after a reset: taken once, by the first
    // model call of that isolate.
    const kept = this.ctx.storage.kv.get<{
      chunks: string[];
      delayMs: number;
      after: number;
    }>(HOLD_AFTER_RESET_KEY);
    if (kept && !this._delayedChunks) {
      this.ctx.storage.kv.delete(HOLD_AFTER_RESET_KEY);
      this._delayedChunks = { chunks: kept.chunks, delayMs: kept.delayMs };
      void this.holdChunksAfterForTest(kept.after);
    }
    if (this._delayedChunks) {
      return createDelayedMultiChunkMockModel(
        this._delayedChunks.chunks,
        this._delayedChunks.delayMs,
        this._chunkHold
      );
    }
    return createMockModel(this._programmaticResponse);
  }

  /** The tool-calling model's setup: kept in storage, so a reset keeps it. */
  private _recoveryToolModelForTest(): { resetAfterTool: boolean } | undefined {
    return (
      this.ctx.storage.kv.get<{ resetAfterTool: boolean }>(
        RECOVERY_TOOL_MODEL_KEY
      ) ?? (this._useRecoveryToolModel ? { resetAfterTool: false } : undefined)
    );
  }

  /**
   * With `claimFinalAnswerNameForTest()`, an action named as the workflow
   * final-answer tool, which the turn's tools gain after the agent's own.
   */
  override getActions(): Record<string, Action> {
    if (!this.ctx.storage.kv.get<boolean>(CLAIM_FINAL_ANSWER_KEY)) return {};
    return {
      think_final_answer: action({
        name: "think_final_answer",
        description: "The app's own tool that has the final-answer name",
        inputSchema: z.object({}),
        execute: async () => "the app's tool ran"
      })
    };
  }

  /** Turns' `beforeTurn` asks for `Output.text()`. */
  async setBeforeTurnOutputForTest(): Promise<void> {
    this._turnConfigForTest = { output: Output.text() };
  }

  async claimFinalAnswerNameForTest(): Promise<void> {
    this.ctx.storage.kv.put(CLAIM_FINAL_ANSWER_KEY, true);
  }

  override getTools(): ToolSet {
    if (!this._recoveryToolModelForTest()) return {};
    return {
      echo: tool({
        description: "Persist one recovery test side effect",
        inputSchema: z.object({ message: z.string() }),
        // `echoNeedsApprovalForTest`: the call waits for an approval.
        needsApproval: () =>
          this.ctx.storage.kv.get<boolean>(ECHO_NEEDS_APPROVAL_KEY) === true,
        execute: ({ message }: { message: string }) => {
          // Counted in storage: the count outlives a reset.
          this.ctx.storage.kv.put(
            RECOVERY_TOOL_EXECUTIONS_KEY,
            this._recoveryToolExecutionCount() + 1
          );
          return `echo: ${message}`;
        }
      })
    };
  }

  private _recoveryToolExecutionCount(): number {
    return this.ctx.storage.kv.get<number>(RECOVERY_TOOL_EXECUTIONS_KEY) ?? 0;
  }

  /**
   * Answer with a tool call, then text.
   *
   * @param options.resetAfterTool - Reset this isolate once, when the model
   *   is asked again with the tool's result.
   */
  async useRecoveryToolModelForTest(
    options: { resetAfterTool?: boolean } = {}
  ): Promise<void> {
    this._useRecoveryToolModel = true;
    this.ctx.storage.kv.put(RECOVERY_TOOL_MODEL_KEY, {
      resetAfterTool: options.resetAfterTool === true
    });
  }

  /** The tool-calling model's `echo` waits for an approval. */
  async echoNeedsApprovalForTest(): Promise<void> {
    this.ctx.storage.kv.put(ECHO_NEEDS_APPROVAL_KEY, true);
  }

  async getRecoveryToolExecutionsForTest(): Promise<number> {
    return this._recoveryToolExecutionCount();
  }

  async getMessagesForTest(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  async getSessionMessagesForColdRpcTest(): Promise<{
    messages: UIMessage[];
    onStartCount: number;
  }> {
    return {
      messages: (await this.session.getHistory()) as UIMessage[],
      onStartCount: this._coldRpcOnStartCount
    };
  }

  private _clearDuringResponseHook = false;

  /**
   * Drive a saveMessages turn, with a chat clear landing while its
   * `onChatResponse` runs: after the reply finished and was stored.
   */
  async testClearDuringResponseHook(): Promise<{
    status: SaveMessagesResult["status"];
    hookStatus: string | null;
  }> {
    this._clearDuringResponseHook = true;
    const result = await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      }
    ]);
    return {
      status: result.status,
      hookStatus: this._responseLog.at(-1)?.status ?? null
    };
  }

  override onChatResponse(result: ChatResponseResult): void {
    if (this._clearDuringResponseHook) {
      this._clearDuringResponseHook = false;
      this.resetTurnState();
    }
    this._responseLog.push(result);
    // Capture the real cutover, BEFORE the submission finalizer writes its
    // ledger outcome. Tests restore exactly this durable crash-window row.
    const running = runningSubmissionForRequest(this, result.requestId);
    const row = running
      ? this.sql<Record<string, string | number | null>>`
          SELECT * FROM cf_agents_task_runs WHERE run_id = ${running.runId}
        `[0]
      : undefined;
    if (row) this._submissionSettlementRows.set(result.requestId, row);
  }

  /** Abort the request (not cancelSubmission), after it starts streaming. */
  async abortSubmissionRequestForTest(requestId: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (this._replyStreams.latestActiveStreamInfoForRequest(requestId)) {
        this.abortRequest(requestId);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Submission request never started streaming");
  }

  /** Replay startup against the row captured before normal ledger settlement. */
  async recoverSubmissionSettlementForTest(requestId: string): Promise<void> {
    await this.drainSubmissionsForTest();
    await this.drainWorkflowNotificationsForTest();
    const row = this._submissionSettlementRows.get(requestId);
    if (!row) throw new Error("Submission settlement snapshot missing");
    const columns = Object.keys(row);
    // Column names and values come only from SELECT * on our own SQLite table.
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO cf_agents_task_runs (${columns.join(", ")})
       VALUES (${columns.map(() => "?").join(", ")})`,
      ...Object.values(row)
    );
    this._workflowEventLog = [];
    this._submissionLog = [];
    await this.recoverSubmissionsForTest();
    await this.drainWorkflowNotificationsForTest();
  }

  override async sendWorkflowEvent(
    workflowName: string & {},
    workflowId: string,
    event: { type: string; payload?: unknown }
  ): Promise<void> {
    if (this._workflowEventFailuresRemaining > 0) {
      this._workflowEventFailuresRemaining--;
      throw new Error("simulated workflow event failure");
    }
    this._workflowEventLog.push({ workflowName, workflowId, event });
    // Kept in storage too, so a test can count events across a reset.
    this.ctx.storage.kv.put(WORKFLOW_EVENTS_KEY, [
      ...(this.ctx.storage.kv.get<unknown[]>(WORKFLOW_EVENTS_KEY) ?? []),
      { workflowName, workflowId, event }
    ]);
  }

  /** Every workflow event sent, across resets. */
  async workflowEventsKeptForTest(): Promise<
    Array<{
      workflowName: string;
      workflowId: string;
      event: { type: string; payload?: unknown };
    }>
  > {
    return (
      this.ctx.storage.kv.get<
        Array<{
          workflowName: string;
          workflowId: string;
          event: { type: string; payload?: unknown };
        }>
      >(WORKFLOW_EVENTS_KEY) ?? []
    );
  }

  override async onSubmissionStatus(
    result: ThinkSubmissionInspection
  ): Promise<void> {
    if (this._submissionStatusDelayMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, this._submissionStatusDelayMs)
      );
    }
    const hold = this._statusHookHold;
    if (hold && (hold.status === undefined || hold.status === result.status)) {
      this._statusHookHold = null;
      hold.reached = true;
      // While held, run what a test hands the hook (inside its context).
      let released = false;
      void hold.released.then(() => {
        released = true;
      });
      while (!released) {
        await Promise.race([
          hold.released,
          new Promise<void>((resolve) => {
            hold.wake = resolve;
          })
        ]);
        for (const task of hold.tasks.splice(0)) await task();
      }
    }
    this._submissionLog.push(result);
    if (this._cancelInSubmissionStatusHook && result.status === "running") {
      this._cancelInSubmissionStatusHook = false;
      this._hookCancelResult = await this.cancelSubmission(
        result.submissionId,
        "from the hook"
      );
    }
    if (
      this._waitInSubmissionStatusHook &&
      ["completed", "aborted", "skipped", "error"].includes(result.status)
    ) {
      try {
        const waited = await this.waitForSubmission(result.submissionId, {
          timeoutMs: 100
        });
        this._submissionStatusHookWaits.push(`resolved:${waited?.status}`);
      } catch (error) {
        this._submissionStatusHookWaits.push(
          `error:${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  private _statusHookHold: {
    reached: boolean;
    released: Promise<void>;
    open: () => void;
    /** Only a hook for this status is held; any when unset. */
    status?: ThinkSubmissionInspection["status"];
    /** Work a test hands the held hook, run inside it. */
    tasks: (() => Promise<void>)[];
    wake: () => void;
  } | null = null;
  private _hookCancelResult: unknown = null;

  /** What the hook's own cancelSubmission returned. */
  async hookCancelResultForTest(): Promise<unknown> {
    return this._hookCancelResult;
  }
  private _heldStatusHook: {
    reached: boolean;
    open: () => void;
    tasks: (() => Promise<void>)[];
    wake: () => void;
  } | null = null;

  /** Hold the next `onSubmissionStatus` call until released. */
  async holdSubmissionStatusHookForTest(
    status?: ThinkSubmissionInspection["status"]
  ): Promise<void> {
    let open = () => {};
    const released = new Promise<void>((resolve) => {
      open = resolve;
    });
    this._statusHookHold = {
      reached: false,
      released,
      open,
      status,
      tasks: [],
      wake: () => {}
    };
    this._heldStatusHook = this._statusHookHold;
  }

  /** How many status reports of a submission have reached Think's queue. */
  async statusReportsQueuedForTest(submissionId: string): Promise<number> {
    return statusReportsQueued.get(submissionId) ?? 0;
  }

  /**
   * From inside the held hook, wait for a submission: "resolved", or the
   * error's message.
   */
  async waitFromHeldHookForTest(submissionId: string): Promise<string> {
    const hold = this._heldStatusHook;
    if (!hold) throw new Error("no hook is held");
    return new Promise<string>((resolve) => {
      hold.tasks.push(async () => {
        try {
          await this.waitForSubmission(submissionId);
          resolve("resolved");
        } catch (error) {
          resolve(error instanceof Error ? error.message : String(error));
        }
      });
      hold.wake();
    });
  }

  /** Whether the held `onSubmissionStatus` call is waiting. */
  async isSubmissionStatusHookHeldForTest(): Promise<boolean> {
    return this._heldStatusHook?.reached ?? false;
  }

  async releaseSubmissionStatusHookForTest(): Promise<void> {
    this._heldStatusHook?.open();
    this._heldStatusHook = null;
  }

  private _cancelInSubmissionStatusHook = false;

  /** Cancel the submission from its own `running` status hook, once. */
  async cancelInSubmissionStatusHookForTest(): Promise<void> {
    this._cancelInSubmissionStatusHook = true;
  }

  /** Call `waitForSubmission` from `onSubmissionStatus` on terminal statuses. */
  async waitInSubmissionStatusHookForTest(): Promise<void> {
    this._waitInSubmissionStatusHook = true;
  }

  async getSubmissionStatusHookWaitsForTest(): Promise<string[]> {
    return this._submissionStatusHookWaits;
  }

  /** While set, a turn waits at the top of `beforeTurn` until opened. */
  private _turnGate: {
    entered: boolean;
    opened: Promise<void>;
    open: () => void;
  } | null = null;

  /** Start an RPC turn and park it in `beforeTurn`, after its user message. */
  private async _holdActiveTurnForTest(text: string): Promise<{
    turn: Promise<void>;
    release: () => void;
  }> {
    let open!: () => void;
    const gate = {
      entered: false,
      opened: new Promise<void>((resolve) => {
        open = resolve;
      }),
      open: () => open()
    };
    this._turnGate = gate;
    const turn = this.chat(text, new TestCollectingCallback());
    const deadline = Date.now() + 5000;
    while (!gate.entered) {
      if (Date.now() > deadline) {
        // Disarm, so a turn that arrives late does not park for good.
        if (this._turnGate === gate) this._turnGate = null;
        gate.open();
        throw new Error("active turn never started");
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return {
      turn,
      release: () => {
        if (this._turnGate === gate) this._turnGate = null;
        gate.open();
      }
    };
  }

  private _afterToolNames: string[] = [];

  override afterToolCall(ctx: ToolCallResultContext): void {
    this._afterToolNames.push(ctx.toolName);
  }

  private _beforeToolNames: string[] = [];

  override beforeToolCall(ctx: ToolCallContext): void {
    this._beforeToolNames.push(ctx.toolName);
  }

  /** The tools `beforeToolCall` heard of, in order. */
  async getBeforeToolNamesForTest(): Promise<string[]> {
    return this._beforeToolNames;
  }

  /** The tools `afterToolCall` heard of, in order. */
  async getAfterToolNamesForTest(): Promise<string[]> {
    return this._afterToolNames;
  }

  /** Recovery gives up after a reset, keeping the partial (in storage). */
  async giveUpRecoveryForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:give-up-recovery", true);
  }

  private _turnConfigForTest: TurnConfig | null = null;

  /** Every turn's `beforeTurn` returns this config. */
  async setTurnConfigOverride(config: TurnConfig | null): Promise<void> {
    this._turnConfigForTest = config;
  }

  override async beforeTurn(ctx: TurnContext): Promise<TurnConfig | void> {
    const gate = this._turnGate;
    if (gate && !ctx.continuation) {
      this._turnGate = null;
      gate.entered = true;
      await gate.opened;
    }
    if (this._throwBeforeTurnError) {
      throw new Error(this._throwBeforeTurnError);
    }
    const channel = this.activeTurn?.channel;
    this._capturedTurnContexts.push({
      continuation: ctx.continuation,
      body: ctx.body as RpcJsonObject | undefined,
      ...(channel !== undefined && { channel })
    });
    if (this._detachedWaitGate && !this._detachedWait) {
      // Started inside this turn, carried on after it: see
      // `waitFromWorkATurnLeftRunningForTest`.
      const gate = this._detachedWaitGate;
      this._detachedWait = (async () => {
        await gate;
        const submitted = await this.runTurn({
          mode: "submit",
          input: "sent by work the first turn left running"
        });
        try {
          const waiting = this.waitForSubmission(submitted.submissionId, {
            timeoutMs: 10_000
          });
          this._detachedWaiting = true;
          const settled = await waiting;
          return settled?.status ?? "missing";
        } catch (error) {
          return `threw: ${error instanceof Error ? error.message : String(error)}`;
        }
      })();
    }
    if (this._nestedAdmissionMode && !this._nestedAdmissionAttempted) {
      this._nestedAdmissionAttempted = true;
      try {
        await this._runNestedAdmissionForTest(this._nestedAdmissionMode);
        this._nestedAdmissionSucceeded = true;
      } catch (error) {
        this._nestedAdmissionError =
          error instanceof Error ? error.message : String(error);
      }
    }
    return this._turnConfigForTest ?? undefined;
  }

  private async _runNestedAdmissionForTest(
    mode: Exclude<typeof this._nestedAdmissionMode, null>
  ): Promise<void> {
    const msg = {
      id: crypto.randomUUID(),
      role: "user" as const,
      parts: [{ type: "text" as const, text: `nested ${mode}` }]
    };
    switch (mode) {
      case "wait":
        await this.runTurn({ mode: "wait", input: msg });
        return;
      case "continuation":
        await this.runTurn({ mode: "wait", continuation: true });
        return;
      case "stream":
        await this.runTurn({
          mode: "stream",
          input: msg,
          callback: new TestCollectingCallback()
        });
        return;
      case "submit":
        await this.runTurn({ mode: "submit", input: msg });
        return;
      case "addMessages":
        await this.addMessages([msg]);
        return;
      case "detachedNotify":
        await this.notifyDetachedFinishForTest({
          runId: "nested-detached-notify",
          notifySource: "nested-detached-source"
        });
        return;
      case "submitThenWait": {
        const submitted = await this.runTurn({ mode: "submit", input: msg });
        await this.waitForSubmission(submitted.submissionId, {
          timeoutMs: 200
        });
        return;
      }
    }
  }

  async setDelayedChunkResponse(
    chunks: string[],
    delayMs: number
  ): Promise<void> {
    this._delayedChunks = { chunks, delayMs };
  }

  async clearDelayedChunkResponse(): Promise<void> {
    this._delayedChunks = null;
  }

  private _chunkHold: ChunkHoldForTest | null = null;

  /** Hold the next delayed-chunk streams after `after` chunks. */
  /** Reset this agent's isolate, as an eviction or a deploy does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /**
   * Make the first reply the isolate after a reset streams a slow one that
   * waits after `after` chunks, as {@link setDelayedChunkResponse} and
   * {@link holdChunksAfterForTest} do for this isolate. Kept in storage: the
   * reset drops everything this object holds in memory.
   */
  async holdChunksAfterResetForTest(
    chunks: string[],
    delayMs: number,
    after: number
  ): Promise<void> {
    this.ctx.storage.kv.put(HOLD_AFTER_RESET_KEY, { chunks, delayMs, after });
  }

  /**
   * The model's stream fails in-band with `errorText` in the isolate after
   * a reset. Kept in storage: the reset drops what this object holds.
   */
  async failInBandAfterResetForTest(errorText: string): Promise<void> {
    this.ctx.storage.kv.put(FAIL_AFTER_RESET_KEY, errorText);
  }

  /** Add messages through the public `addMessages`. */
  async addMessagesForTest(messages: UIMessage[]): Promise<void> {
    await this.addMessages(messages);
  }

  /** Delete messages through the session, as an app can. */
  async deleteMessagesForTest(ids: string[]): Promise<void> {
    await this.session.deleteMessages(ids);
  }

  async holdChunksAfterForTest(after: number): Promise<void> {
    let open = () => {};
    const released = new Promise<void>((resolve) => {
      open = resolve;
    });
    this._chunkHold = { after, reached: false, released, open };
  }

  /** The next final-answer call waits halfway through its arguments. */
  async holdFinalAnswerMidInputForTest(): Promise<void> {
    let open = () => {};
    const released = new Promise<void>((resolve) => {
      open = resolve;
    });
    this._chunkHold = {
      after: 0,
      reached: false,
      released,
      open,
      midInput: true
    };
  }

  /** Resolve once no turn runs or waits. */
  async waitForIdleForTest(): Promise<void> {
    await waitForThinkIdleForTest(this);
  }

  /**
   * Whether no Tasks run is pending or running: a submission's claim, its
   * status reports and its handler are all done.
   */
  async isTasksIdleForTest(): Promise<boolean> {
    const open = await this.tasks.list({ status: ["pending", "running"] });
    return open.length === 0;
  }

  /** Replies that go quiet for `timeoutMs` are ended by the stall watchdog. */
  async setStallTimeoutForTest(timeoutMs: number): Promise<void> {
    this.chatStreamStallTimeoutMs = timeoutMs;
  }

  /** The held reply never continues; the attempts after it are not held. */
  async abandonChunkHoldForTest(): Promise<void> {
    this._chunkHold = null;
  }

  /** Whether a held stream has sent its chunks and is waiting. */
  async isChunkStreamHeldForTest(): Promise<boolean> {
    return this._chunkHold?.reached ?? false;
  }

  async releaseChunksForTest(): Promise<void> {
    this._chunkHold?.open();
    this._chunkHold = null;
  }

  async setInBandStreamErrorResponse(
    errorText: string,
    textChunks: string[] = []
  ): Promise<void> {
    this._inBandErrorResponse = { errorText, textChunks };
  }

  async clearInBandStreamErrorResponse(): Promise<void> {
    this._inBandErrorResponse = null;
  }

  private _appWordsDetachedMessages = false;

  /** From now on this app words the detached-run messages itself. */
  async wordDetachedMessagesForTest(): Promise<void> {
    this._appWordsDetachedMessages = true;
  }

  protected override formatDetachedCompletion(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): string {
    if (!this._appWordsDetachedMessages) {
      return super.formatDetachedCompletion(run, result);
    }
    return `APP: ${run.agentType} ${run.runId} ended ${result.status}`;
  }

  protected override formatDetachedMilestone(
    run: AgentToolRunInfo,
    milestone: Parameters<Think["formatDetachedMilestone"]>[1]
  ): string {
    if (!this._appWordsDetachedMessages) {
      return super.formatDetachedMilestone(run, milestone);
    }
    return `APP: ${run.runId} reached ${milestone.name}`;
  }

  async notifyDetachedFinishForTest(options?: {
    runId?: string;
    notifySource?: string;
  }): Promise<void> {
    const runId = options?.runId ?? "detached-notify-run";
    await this._cfDetachedNotifyFinish(
      {
        runId,
        agentType: "Researcher",
        status: "completed",
        inputPreview: "detached topic",
        displayOrder: 0,
        startedAt: Date.now(),
        ...(options?.notifySource !== undefined && {
          notifySource: options.notifySource
        })
      },
      {
        status: "completed",
        summary: "detached summary"
      }
    );
  }

  /**
   * Drive `_deliverDetachedMilestone` (the `detached: { onMilestones }`
   * convenience) directly. Called twice with the same milestone to prove the
   * idempotency key collapses warm-path + reconcile delivery to a single
   * synthetic turn (rfc-detached-agent-tools §progress, 4b).
   */
  async notifyDetachedMilestoneForTest(options?: {
    runId?: string;
    name?: string;
    notifySource?: string;
    times?: number;
    mode?: "react" | "narrate";
  }): Promise<void> {
    const runId = options?.runId ?? "detached-milestone-run";
    const name = options?.name ?? "sources-gathered";
    const mode = options?.mode ?? "react";
    const internals = this as unknown as {
      _deliverDetachedMilestone: (
        run: AgentToolRunInfo,
        milestone: {
          name: string;
          sequence: number;
          at: number;
          data?: unknown;
        },
        mode: "react" | "narrate"
      ) => Promise<void>;
    };
    for (let i = 0; i < (options?.times ?? 2); i++) {
      await internals._deliverDetachedMilestone(
        {
          runId,
          agentType: "Researcher",
          status: "running",
          inputPreview: "detached topic",
          displayOrder: 0,
          startedAt: Date.now(),
          ...(options?.notifySource !== undefined && {
            notifySource: options.notifySource
          })
        },
        { name, sequence: 0, at: Date.now(), data: { sources: 2 } },
        mode
      );
    }
  }

  /**
   * Prove that a serialized detached delivery (the fast-path / backbone case)
   * runs strictly BETWEEN turns: while a turn is occupying the queue, a
   * `_runDetachedDelivery(_, { serialize: true })` must wait for it rather than
   * interleave its state-mutating callback with the active turn (#1752 fix #2).
   */
  async serializedDetachedDeliveryOrderingForTest(): Promise<string[]> {
    const order: string[] = [];
    const internals = this as unknown as {
      _turnQueue: {
        enqueue: (id: string, fn: () => Promise<void>) => Promise<void>;
      };
      _runDetachedDelivery: (
        invoke: () => Promise<void>,
        options?: { serialize?: boolean }
      ) => Promise<void>;
    };

    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    // Occupy the turn queue with a still-running "turn".
    const turnPromise = internals._turnQueue.enqueue(
      "test-active-turn",
      async () => {
        await turnGate;
        order.push("turn");
      }
    );

    // A serialized delivery dispatched while the turn is active must queue
    // behind it, not run concurrently.
    const deliveryPromise = internals._runDetachedDelivery(
      async () => {
        order.push("delivery");
      },
      { serialize: true }
    );

    // Let the delivery (incorrectly) run first if it were NOT serialized.
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseTurn();
    await Promise.all([turnPromise, deliveryPromise]);
    return order;
  }

  async setThrowingStreamError(message: string | null): Promise<void> {
    this._throwBeforeTurnError = message;
  }

  async getProgrammaticStreamErrorCountForTest(): Promise<number> {
    return (
      this as unknown as { _programmaticStreamErrors: Map<string, string> }
    )._programmaticStreamErrors.size;
  }

  async getSubmissionFinalStatusForTest(
    resultStatus: SaveMessagesResult["status"],
    streamError?: string
  ): Promise<ThinkSubmissionStatus> {
    return (
      this as unknown as {
        _getSubmissionFinalStatus: (
          resultStatus: SaveMessagesResult["status"],
          streamError: string | undefined
        ) => ThinkSubmissionStatus;
      }
    )._getSubmissionFinalStatus(resultStatus, streamError);
  }

  async runNonSubmissionStreamFailureForTest(requestId: string): Promise<void> {
    const result: StreamableResult = {
      toUIMessageStream() {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                throw new SimulatedChatError("non-submission stream failed");
              }
            };
          }
        };
      }
    };
    await (
      this as unknown as {
        _pumpReply: (
          requestId: string,
          result: StreamableResult
        ) => Promise<unknown>;
      }
    )._pumpReply(requestId, result);
  }

  async setSubmissionStatusDelayForTest(delayMs: number): Promise<void> {
    this._submissionStatusDelayMs = delayMs;
  }

  async setProgrammaticResponseForTest(response: string): Promise<void> {
    this._programmaticResponse = response;
  }

  // Make the next turn(s) terminate by calling the structured-output
  // `think_final_answer` tool with `args` as its arguments (issue #1685).
  private _finalAnswerCalls: Array<{ toolChoice: unknown; tools: string[] }> =
    [];

  /** The tool choice and tool names each final-answer model call got. */
  async getFinalAnswerCallsForTest(): Promise<string> {
    return JSON.stringify(this._finalAnswerCalls);
  }

  /** As {@link setFinalAnswerResponseForTest}, and for the isolates after a reset. */
  async keepFinalAnswerResponseForTest(args: unknown): Promise<void> {
    this.ctx.storage.kv.put(FINAL_ANSWER_KEY, { args });
    this._finalAnswerResponse = args;
  }

  async setFinalAnswerResponseForTest(args: unknown): Promise<void> {
    this._finalAnswerResponse = args;
  }

  // Drive the assistant-message persistence chokepoint directly. Used to
  // simulate the recovery re-persist path (which runs outside an active turn)
  // and assert the internal `think_final_answer` tool is stripped statelessly.
  async persistAssistantMessageForTest(msg: UIMessage): Promise<void> {
    await (
      this as unknown as {
        _persistAssistantMessage: (m: UIMessage) => Promise<void>;
      }
    )._persistAssistantMessage(msg);
  }

  async setLastBodyForTest(body: Record<string, unknown>): Promise<void> {
    (
      this as unknown as {
        _turns: { lastBody: Record<string, unknown> | undefined };
      }
    )._turns.lastBody = body;
  }

  async setWorkflowEventFailuresForTest(count: number): Promise<void> {
    this._workflowEventFailuresRemaining = count;
  }

  /** How many of the failures set above are still to come. */
  async workflowEventFailuresLeftForTest(): Promise<number> {
    return this._workflowEventFailuresRemaining;
  }

  private readonly _serverErrorLog: string[] = [];

  override onError(connectionOrError: unknown, error?: unknown): void {
    const theError = error ?? connectionOrError;
    this._serverErrorLog.push(
      theError instanceof Error ? theError.message : String(theError)
    );
  }

  /** Messages of every error reported through `onError`. */
  async getErrorsForTest(): Promise<string[]> {
    return this._serverErrorLog;
  }

  /** Emulate a reset that cut a submission's terminal report short. */
  async repeatSubmissionReportForTest(submissionId: string): Promise<void> {
    // Both Thinks run a submission on the agent's Tasks. Its run is named
    // by the submission id; a harness session that is not on the shared
    // chat dispatch names it by its session too. Whichever row exists.
    const shell = this as unknown as {
      harness?: { session(): { id: string } };
    };
    const candidates = [
      submissionId,
      ...(shell.harness
        ? [JSON.stringify([shell.harness.session().id, submissionId])]
        : [])
    ];
    const runId = candidates.find(
      (id) =>
        this.ctx.storage.sql
          .exec("SELECT 1 FROM cf_agents_task_runs WHERE run_id = ?", id)
          .toArray().length > 0
    );
    if (!runId) {
      throw new Error(`no run for submission ${submissionId}`);
    }
    this.ctx.storage.sql.exec(
      "UPDATE cf_agents_task_runs SET notified = NULL WHERE run_id = ?",
      runId
    );
    await (this.tasks as unknown as { onStart(): Promise<void> }).onStart();
    await this.tasks.wait(runId);
  }

  async getWorkflowEventsForTest(): Promise<
    Array<{
      workflowName: string;
      workflowId: string;
      event: { type: string; payload?: unknown };
    }>
  > {
    return this._workflowEventLog;
  }

  async setSubmissionRecoveryStaleMsForTest(ms: number): Promise<void> {
    (
      this.constructor as typeof ThinkProgrammaticTestAgent
    ).submissionRecoveryStaleMs = ms;
  }

  /**
   * The stale window for this object, kept across a reset (the class's own
   * value is in memory): `onStart` puts it back.
   */
  async keepSubmissionRecoveryStaleMsForTest(ms: number): Promise<void> {
    this.ctx.storage.kv.put(STALE_WINDOW_KEY, ms);
    await this.setSubmissionRecoveryStaleMsForTest(ms);
  }

  async testSaveMessages(msgs: UIMessage[]): Promise<SaveMessagesResult> {
    return this.saveMessages(msgs);
  }

  async testSaveMessagesEmptyFunction(): Promise<SaveMessagesResult> {
    return this.saveMessages(() => []);
  }

  private _detachedWaitGate: Promise<void> | null = null;
  private _detachedWait: Promise<string> | null = null;
  private _detachedWaiting = false;

  /**
   * A turn starts work that outlives it. Once the turn has ended and while a
   * later turn runs, that work submits a message and waits for it. Returns
   * how the wait ended.
   */
  async waitFromWorkATurnLeftRunningForTest(): Promise<string> {
    let release = () => {};
    this._detachedWaitGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this._detachedWait = null;
    try {
      await this.testChat("a turn that leaves work running");
      if (!this._detachedWait) throw new Error("the turn started no work");
      // Another turn is running when the old work waits.
      const active = await this._holdActiveTurnForTest("a later turn");
      try {
        release();
        const deadline = Date.now() + 5_000;
        while (!this._detachedWaiting) {
          if (Date.now() > deadline) throw new Error("the work never waited");
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        active.release();
      }
      await active.turn;
      return await (this._detachedWait as Promise<string>);
    } finally {
      this._detachedWaitGate = null;
    }
  }

  async runNestedAdmissionScenario(
    mode: Exclude<typeof this._nestedAdmissionMode, null>
  ): Promise<{
    attempted: boolean;
    succeeded: boolean;
    error: string | null;
  }> {
    this._nestedAdmissionMode = mode;
    this._nestedAdmissionAttempted = false;
    this._nestedAdmissionSucceeded = false;
    this._nestedAdmissionError = null;
    await this.testChat(`outer ${mode}`);
    this._nestedAdmissionMode = null;
    return {
      attempted: this._nestedAdmissionAttempted,
      succeeded: this._nestedAdmissionSucceeded,
      error: this._nestedAdmissionError
    };
  }

  async testRunTurnWait(options: RunTurnWait): Promise<TurnResult> {
    return this.runTurn(options);
  }

  async testRunTurnWaitError(options: RunTurnWait): Promise<string | null> {
    try {
      await this.runTurn(options);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async testRunTurnWaitString(text: string): Promise<TurnResult> {
    return this.runTurn({ mode: "wait", input: text });
  }

  async testRunTurnWaitWithFn(text: string): Promise<TurnResult> {
    return this.runTurn({
      mode: "wait",
      input: (current) => [
        ...current,
        {
          id: crypto.randomUUID(),
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        }
      ]
    });
  }

  async testRunTurnContinuation(
    body?: Record<string, unknown>
  ): Promise<TurnResult> {
    return this.runTurn({ mode: "wait", continuation: true, body });
  }

  async testRunTurnSubmit(
    text: string,
    options?: {
      submissionId?: string;
      idempotencyKey?: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<SubmitMessagesResult> {
    return this.runTurn({ mode: "submit", input: text, ...options });
  }

  async testRunTurnStream(text: string): Promise<TestChatResult> {
    const callback = new TestCollectingCallback();
    await this.runTurn({ mode: "stream", input: text, callback });
    return {
      events: callback.events,
      done: callback.doneCalled,
      error: callback.errorMessage,
      requestId: callback.requestId,
      interruptedCalls: callback.interruptedCalls
    };
  }

  async testRunTurnStreamArray(
    messages: UIMessage[],
    channel?: string
  ): Promise<TestChatResult> {
    const callback = new TestCollectingCallback();
    await this.runTurn({ mode: "stream", input: messages, callback, channel });
    return {
      events: callback.events,
      done: callback.doneCalled,
      error: callback.errorMessage,
      requestId: callback.requestId,
      interruptedCalls: callback.interruptedCalls
    };
  }

  async testRunTurnStreamWithFn(text: string): Promise<TestChatResult> {
    const callback = new TestCollectingCallback();
    await this.runTurn({
      mode: "stream",
      input: (current) => [
        ...current,
        {
          id: crypto.randomUUID(),
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        }
      ],
      callback
    });
    return {
      events: callback.events,
      done: callback.doneCalled,
      error: callback.errorMessage,
      requestId: callback.requestId,
      interruptedCalls: callback.interruptedCalls
    };
  }

  async testRunTurnStreamEmpty(
    input: "" | UIMessage[] | ((current: UIMessage[]) => UIMessage[])
  ): Promise<TestChatResult> {
    const callback = new TestCollectingCallback();
    await this.runTurn({ mode: "stream", input, callback });
    return {
      events: callback.events,
      done: callback.doneCalled,
      error: callback.errorMessage,
      requestId: callback.requestId,
      interruptedCalls: callback.interruptedCalls
    };
  }

  async testRunTurnExpectError(
    options: RunTurnOptions | Record<string, unknown>
  ): Promise<{ name: string; message: string } | null> {
    try {
      const runTurnImpl = this.runTurn.bind(this) as (
        options: RunTurnOptions
      ) => Promise<TurnResult | SubmitMessagesResult | void>;
      await runTurnImpl(options as RunTurnOptions);
      return null;
    } catch (error) {
      return {
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async testRunTurnSubmitWithFunction(): Promise<{
    name: string;
    message: string;
  } | null> {
    return this.testRunTurnExpectError({
      mode: "submit",
      input: () => []
    });
  }

  async testSubmitMessages(
    text: string,
    options?: {
      submissionId?: string;
      idempotencyKey?: string;
      metadata?: Record<string, unknown>;
      /** The user message's id; a new one when unset. */
      messageId?: string;
    }
  ): Promise<SubmitMessagesResult> {
    const { messageId, ...submitOptions } = options ?? {};
    return this.submitMessages(
      [
        {
          id: messageId ?? crypto.randomUUID(),
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        }
      ],
      submitOptions
    );
  }

  /** A submission whose user message came in on `channel`. */
  async testSubmitOnChannel(
    text: string,
    channel: string,
    options?: { submissionId?: string; metadata?: Record<string, unknown> }
  ): Promise<SubmitMessagesResult> {
    return this.submitMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user" as const,
          metadata: { channel },
          parts: [{ type: "text" as const, text }]
        }
      ],
      options
    );
  }

  async probeSubmissionAlarmOwnershipForTest(): Promise<{
    readonly alarmDrainCalls: number;
    readonly inlineDrainCalls: number;
    readonly submission: SubmitMessagesResult;
  }> {
    const submissionId = `alarm-owned-${crypto.randomUUID()}`;
    const internal = this as unknown as {
      _runSubmission(payload: unknown, run: unknown): Promise<unknown>;
    };
    const originalRun = internal._runSubmission;
    let alarmDrainCalls = 0;
    let inlineDrainCalls = 0;
    let accepting = true;

    // The inbox calls the run from its alarm. A call made before
    // submitMessages returned would be the accepting invocation's own.
    internal._runSubmission = function (
      this: unknown,
      payload: unknown,
      run: unknown
    ) {
      if (accepting) inlineDrainCalls += 1;
      else alarmDrainCalls += 1;
      return originalRun.call(this, payload, run);
    };

    try {
      const submission = await this.testSubmitMessages("alarm owned", {
        submissionId
      });
      accepting = false;
      // The run is delivered by a platform-scheduled alarm whose firing
      // latency is not bounded by our timer ticks — give it a generous (~5s)
      // deadline; the happy path still exits on the first tick after it fires.
      for (let attempt = 0; attempt < 200 && alarmDrainCalls === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return { alarmDrainCalls, inlineDrainCalls, submission };
    } finally {
      internal._runSubmission = originalRun;
    }
  }

  private async _waitForSubmissionForTest(
    submissionId: string,
    predicate: (submission: ThinkSubmissionInspection) => boolean
  ): Promise<ThinkSubmissionInspection> {
    for (let attempt = 0; attempt < 80; attempt++) {
      const submission = await this.inspectSubmission(submissionId);
      if (submission && predicate(submission)) return submission;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // Never hand back a state the caller did not wait for.
    const submission = await this.inspectSubmission(submissionId);
    if (submission && predicate(submission)) return submission;
    throw new Error(
      `Submission ${submissionId} is ${submission?.status ?? "missing"}; the awaited state never came`
    );
  }

  async cancelQueuedRunningSubmissionBeforeSlotForTest(options?: {
    submissionId?: string;
    metadata?: Record<string, unknown>;
    messageTexts?: string[];
    channel?: string;
  }): Promise<{
    submission: ThinkSubmissionInspection | null;
    messages: UIMessage[];
    responses: ChatResponseResult[];
    submissionLog: ThinkSubmissionInspection[];
    workflowEvents: Array<{
      workflowName: string;
      workflowId: string;
      event: { type: string; payload?: unknown };
    }>;
  }> {
    // The active turn is parked in `beforeTurn` until the queued submission
    // is cancelled, so the cancel always lands before the queue slot.
    const active = await this._holdActiveTurnForTest("active turn");
    const activeTurn = active.turn;
    try {
      const submissionId = options?.submissionId ?? "sub-queued-running-cancel";
      const messageTexts = options?.messageTexts ?? ["queued then cancelled"];
      await this.submitMessages(
        messageTexts.map((text, index) => ({
          id: `${submissionId}-message-${index}`,
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        })),
        {
          submissionId,
          metadata: options?.metadata,
          channel: options?.channel
        }
      );

      // The cancel must land on a submission that is running and waiting
      // for its slot; the wait throws if it never gets there.
      await this._waitForSubmissionForTest(
        submissionId,
        (submission) => submission.status === "running"
      );
      await this.cancelSubmission(submissionId, "cancelled before queue slot");

      active.release();
      await activeTurn;
      await (
        this as unknown as {
          _turnQueue: { waitForIdle: () => Promise<void> };
        }
      )._turnQueue.waitForIdle();
      await this.drainWorkflowNotificationsForTest();

      return {
        submission: await this.inspectSubmission(submissionId),
        messages: await this.getMessages(),
        responses: this._responseLog,
        submissionLog: this._submissionLog,
        workflowEvents: this._workflowEventLog
      };
    } finally {
      active.release();
      await activeTurn.catch(() => {});
    }
  }

  /**
   * The same as `cancelQueuedRunningSubmissionBeforeSlotForTest`, through
   * public steps only: a turn is parked in `beforeTurn`, a submission is
   * accepted behind it and cancelled while it waits, then the turn is let
   * go and the agent is left with no open run. A submission waiting behind
   * a turn reads `running` on Think and, today, `pending` on the
   * harness-backed Think (H11-DIFF section 3); the cancel lands on whichever
   * it reads.
   */
  async cancelSubmissionWaitingBehindTurnForTest(options?: {
    submissionId?: string;
    metadata?: Record<string, unknown>;
    messageTexts?: string[];
    channel?: string;
  }): Promise<{
    waitingAs: ThinkSubmissionInspection["status"];
    submission: ThinkSubmissionInspection | null;
    messages: UIMessage[];
    responses: ChatResponseResult[];
    submissionLog: ThinkSubmissionInspection[];
    workflowEvents: Array<{
      workflowName: string;
      workflowId: string;
      event: { type: string; payload?: unknown };
    }>;
  }> {
    const active = await this._holdActiveTurnForTest("active turn");
    const activeTurn = active.turn;
    try {
      const submissionId = options?.submissionId ?? "sub-waiting-cancel";
      const messageTexts = options?.messageTexts ?? ["queued then cancelled"];
      await this.submitMessages(
        messageTexts.map((text, index) => ({
          id: `${submissionId}-message-${index}`,
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        })),
        {
          submissionId,
          metadata: options?.metadata,
          channel: options?.channel
        }
      );
      // Think reads `running` here; the harness-backed Think reads
      // `pending` (H11-DIFF section 3). The cancel lands on whichever the
      // waiting submission reads.
      const waiting = await this._waitForSubmissionForTest(
        submissionId,
        (submission) =>
          submission.status === "running" ||
          (isHarnessBackedForTest(this) && submission.status === "pending")
      );
      const waitingAs = waiting.status;
      await this.cancelSubmission(submissionId, "cancelled before queue slot");

      active.release();
      await activeTurn;
      const deadline = Date.now() + 10_000;
      while (!(await this.isTasksIdleForTest())) {
        if (Date.now() > deadline) throw new Error("runs never settled");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await this.drainWorkflowNotificationsForTest();

      return {
        waitingAs,
        submission: await this.inspectSubmission(submissionId),
        messages: await this.getMessages(),
        responses: this._responseLog,
        submissionLog: this._submissionLog,
        workflowEvents: this._workflowEventLog
      };
    } finally {
      active.release();
      await activeTurn.catch(() => {});
    }
  }

  async testSubmitMessagesError(
    text: string,
    options?: {
      submissionId?: string;
      idempotencyKey?: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<string> {
    try {
      await this.submitMessages(
        [
          {
            id: crypto.randomUUID(),
            role: "user" as const,
            parts: [{ type: "text" as const, text }]
          }
        ],
        options
      );
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async testSubmitMessagesEmptyError(): Promise<string> {
    try {
      await this.submitMessages([]);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async inspectSubmissionForTest(
    submissionId: string
  ): Promise<ThinkSubmissionInspection | null> {
    return this.inspectSubmission(submissionId);
  }

  async listSubmissionsForTest(options?: {
    status?: ThinkSubmissionStatus | ThinkSubmissionStatus[];
    limit?: number;
  }): Promise<ThinkSubmissionInspection[]> {
    return this.listSubmissions(options);
  }

  /** The next run Tasks is asked to start (a delivery's accept) is refused. */
  async refuseNextTaskRunForTest(): Promise<void> {
    const tasks = this.tasks as unknown as {
      run(...args: unknown[]): Promise<unknown>;
    };
    const run = tasks.run;
    tasks.run = async () => {
      tasks.run = run;
      throw new Error("storage refused the write");
    };
  }

  async cancelSubmissionForTest(
    submissionId: string,
    reason?: string
  ): Promise<CancelSubmissionResult> {
    return this.cancelSubmission(submissionId, reason);
  }

  async waitForSubmissionForTest(
    submissionId: string,
    options?: { timeoutMs?: number }
  ): Promise<ThinkSubmissionInspection | null> {
    return this.waitForSubmission(submissionId, options);
  }

  async deleteSubmissionForTest(submissionId: string): Promise<boolean> {
    return this.deleteSubmission(submissionId);
  }

  async markSubmissionRunningHereForTest(submissionId: string): Promise<void> {
    (
      this as unknown as {
        _submissionAbortControllers: Map<string, AbortController>;
      }
    )._submissionAbortControllers.set(submissionId, new AbortController());
  }

  async setSubmissionRowStatusForTest(
    submissionId: string,
    status: ThinkSubmissionStatus
  ): Promise<void> {
    this.sql`
      UPDATE cf_agents_task_runs
      SET status = ${status}, settled_at = ${Date.now()}, generation = NULL,
          next_at = NULL
      WHERE run_id = ${submissionId}
    `;
  }

  async deleteSubmissionsForTest(options?: {
    status?: ThinkSubmissionStatus | ThinkSubmissionStatus[];
    completedBefore?: Date;
    limit?: number;
  }): Promise<number> {
    return this.deleteSubmissions(options);
  }

  /**
   * Wake the submission lane (rows a test seeds do not wake it) and wait
   * until the inbox has run them all.
   */
  async drainSubmissionsForTest(): Promise<void> {
    await drainSubmissionInboxForTest(this);
  }

  private async _waitForQueueDrainForTest(
    callback: string,
    timeoutMs = 10_000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // Queue items and any scheduled retries of the same callback.
      const pending = this.sql<{ c: number }>`
        SELECT COUNT(*) AS c FROM cf_agents_jobs WHERE fn = ${callback}
      `[0]?.c;
      if (!pending) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`queued ${callback} items did not drain in time`);
  }

  /** Write rows into the table submissions lived in before the inbox. */
  async seedLegacySubmissionTableForTest(
    rows: Array<{
      submissionId: string;
      status: ThinkSubmissionStatus;
      idempotencyKey?: string;
      text?: string;
      messagesJson?: string;
      createdAt: number;
      startedAt?: number | null;
      completedAt?: number | null;
      errorMessage?: string | null;
      messageId?: string | null;
      metadataJson?: string;
      outputJson?: string;
    }>
  ): Promise<void> {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_think_submissions (
        submission_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        request_id TEXT,
        stream_id TEXT,
        status TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        metadata_json TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        messages_applied_at INTEGER,
        started_at INTEGER,
        completed_at INTEGER,
        result_status TEXT,
        output_json TEXT,
        message_id TEXT
      )`);
    for (const row of rows) {
      this.ctx.storage.sql.exec(
        `INSERT INTO cf_think_submissions (
           submission_id, idempotency_key, request_id, status, messages_json,
           metadata_json, error_message, created_at, started_at,
           completed_at, message_id, output_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.submissionId,
        row.idempotencyKey ?? null,
        row.submissionId,
        row.status,
        row.messagesJson ??
          JSON.stringify([
            {
              id: `${row.submissionId}-message`,
              role: "user",
              parts: [{ type: "text", text: row.text ?? row.submissionId }]
            }
          ]),
        row.metadataJson ?? JSON.stringify({ from: "legacy" }),
        row.errorMessage ?? null,
        row.createdAt,
        row.startedAt ?? null,
        row.completedAt ?? null,
        row.messageId ?? null,
        row.outputJson ?? null
      );
    }
  }

  /**
   * Record a completed turn's structured output for a running submission
   * whose metadata leaves less room than the output takes, and report what
   * its progress kept.
   */
  async recordLargeTurnOutputForTest(
    submissionId: string,
    outputChars: number,
    metadataChars = 1_850_000
  ): Promise<{ resultStatus?: string; hasOutput: boolean }> {
    await this.insertSubmissionForTest({
      submissionId,
      status: "running",
      requestId: submissionId,
      metadata: { big: "m".repeat(metadataChars) }
    });
    (
      this as unknown as {
        _recordSubmissionTurnResult(
          requestId: string,
          result: { status: "completed"; output?: unknown }
        ): void;
      }
    )._recordSubmissionTurnResult(submissionId, {
      status: "completed",
      output: { text: "o".repeat(outputChars) }
    });
    const progress = this.tasks.peek(submissionId)?.metadata?.[PROGRESS_KEY] as
      | { resultStatus?: string; output?: unknown }
      | undefined;
    return {
      resultStatus: progress?.resultStatus,
      hasOutput: progress?.output !== undefined
    };
  }

  /** A submission's run result as stored. */
  async submissionResultForTest(submissionId: string): Promise<unknown> {
    return this.tasks.peek(submissionId)?.result ?? null;
  }

  /**
   * Leave a seeded submission parked, as chat recovery leaves one that owns
   * its turn, with what its turn recorded.
   */
  async parkSubmissionForTest(
    submissionId: string,
    progress: SubmissionProgressForTest
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE cf_agents_task_runs
       SET status = 'pending', wait_reason = 'park', next_at = NULL,
           generation = NULL
       WHERE run_id = ?`,
      submissionId
    );
    patchSubmissionProgressForTest(this, submissionId, progress);
  }

  async hasLegacySubmissionTableForTest(): Promise<boolean> {
    return (
      this.ctx.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='cf_think_submissions'"
        )
        .toArray().length > 0
    );
  }

  async recoverSubmissionsForTest(): Promise<void> {
    await (
      this as unknown as { _recoverSubmissionsOnStart: () => Promise<void> }
    )._recoverSubmissionsOnStart();
  }

  /** Emulate a row written before submissions stamped cutover facts. */
  async useLegacySubmissionSchemaForTest(): Promise<void> {
    for (const record of submissionRecords(this)) {
      patchSubmissionProgressForTest(this, record.runId, {
        resultStatus: undefined,
        output: undefined
      });
    }
  }

  /** Seed legacy terminal evidence or an overflow attempt awaiting its retry. */
  async seedSubmissionStreamForTest(
    requestId: string,
    status: "completed" | "error" | "retry"
  ): Promise<void> {
    const streams = this["_replyStreams"];
    const streamId = streams.start(requestId);
    if (status === "error") streams.error(streamId, requestId);
    else streams.complete(streamId);
    if (status === "retry") {
      const running = runningSubmissionForRequest(this, requestId);
      if (running) {
        patchSubmissionProgressForTest(this, running.runId, {
          resultStatus: "retry"
        });
      }
    }
  }

  /** Model an accepted retry that crashes before opening its successor stream. */
  async moveSubmissionRequestForTest(
    submissionId: string,
    requestId: string
  ): Promise<void> {
    patchSubmissionProgressForTest(this, submissionId, { requestId });
  }

  async resetTurnStateForTest(): Promise<void> {
    this.resetTurnState();
  }

  /** What a `chat()` started between two resets, or with a stopped signal, hears. */
  async chatCutOffForTest(how: "reset" | "signal"): Promise<{
    started: boolean;
    done: boolean;
    error: string | null;
  }> {
    const callback = new TestCollectingCallback();
    let started = false;
    const onStart = callback.onStart.bind(callback);
    callback.onStart = (event) => {
      started = true;
      return onStart(event);
    };
    if (how === "signal") {
      const controller = new AbortController();
      controller.abort();
      await this.chat("never runs", callback, { signal: controller.signal });
    } else {
      this.resetTurnState();
      const chatting = this.chat("between the resets", callback);
      this.resetTurnState();
      await chatting;
    }
    return {
      started,
      done: callback.doneCalled,
      error: callback.errorMessage ?? null
    };
  }

  /** A turn saved between two resets, in the same call. */
  async saveBetweenResetsForTest(): Promise<string> {
    this.resetTurnState();
    const saving = this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "between the resets" }]
      }
    ]);
    this.resetTurnState();
    return (await saving).status;
  }

  /** A turn saved straight after a reset, in the same call. */
  async saveRightAfterResetForTest(): Promise<string> {
    this.resetTurnState();
    const result = await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "after the reset" }]
      }
    ]);
    return result.status;
  }

  /** Reset, submit in the same turn of the event loop, and wait for it. */
  async submitRightAfterResetForTest(submissionId: string): Promise<string> {
    this.resetTurnState();
    await this.submitMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "after the reset" }]
        }
      ],
      { submissionId }
    );
    const settled = await this.waitForSubmission(submissionId, {
      timeoutMs: 10_000
    });
    return settled?.status ?? "missing";
  }

  async recoverChatFiberForTest(requestId: string): Promise<void> {
    await this._handleInternalFiberRecovery({
      id: `fiber-${requestId}`,
      name: `${(this.constructor as typeof Think).CHAT_FIBER_NAME}:${requestId}`,
      snapshot: null,
      createdAt: Date.now(),
      recoveryReason: "interrupted"
    });
  }

  /** Leave stored chunks for `requestId`, then persist them as recovery does. */
  async persistOrphanedStreamForTest(
    requestId: string,
    messageId: string
  ): Promise<void> {
    const internals = this as unknown as {
      _replyStreams: {
        start(requestId: string): string;
        storeChunk(streamId: string, body: string): unknown;
      };
      _persistOrphanedStream(streamId: string): Promise<void>;
    };
    const streamId = internals._replyStreams.start(requestId);
    for (const chunk of [
      { type: "start", messageId },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "recovered" },
      { type: "text-end", id: "t1" }
    ]) {
      internals._replyStreams.storeChunk(streamId, JSON.stringify(chunk));
    }
    await internals._persistOrphanedStream(streamId);
  }

  /**
   * Persist a recovery continuation's orphaned chunks (no `start.messageId`,
   * as `_alignStreamStartId` leaves them) `times` times onto a leaf assistant
   * message that already holds one part (`leafParts` overrides that part and
   * `chunks` the continuation's chunks after `start`). `deleteLeaf` deletes
   * the leaf before the first persist.
   */
  async persistContinuationOrphanForTest(
    requestId: string,
    leafId: string,
    times: number,
    options: {
      startMessageId?: string;
      leafMetadata?: Record<string, unknown>;
      startMetadata?: Record<string, unknown>;
      leafParts?: UIMessage["parts"];
      chunks?: Array<Record<string, unknown>>;
      deleteLeaf?: boolean;
    } = {}
  ): Promise<void> {
    const leafParts: UIMessage["parts"] = options.leafParts ?? [
      { type: "text", text: "earlier", state: "done" }
    ];
    await this.session.appendMessage({
      id: leafId,
      role: "assistant",
      parts: leafParts,
      ...(options.leafMetadata && { metadata: options.leafMetadata })
    } as UIMessage);
    const internals = this as unknown as {
      _replyStreams: {
        start(
          requestId: string,
          options: {
            messageId?: string;
            basePartCount?: number;
            continuation?: boolean;
          }
        ): string;
        storeChunk(streamId: string, body: string): unknown;
      };
      _persistOrphanedStream(streamId: string): Promise<void>;
    };
    const streamId = internals._replyStreams.start(requestId, {
      messageId: leafId,
      basePartCount: leafParts.length,
      continuation: true
    });
    for (const chunk of [
      {
        type: "start",
        ...(options.startMessageId && { messageId: options.startMessageId }),
        ...(options.startMetadata && { messageMetadata: options.startMetadata })
      },
      ...(options.chunks ?? [
        { type: "text-start", id: "t2" },
        { type: "text-delta", id: "t2", delta: "continued" },
        { type: "text-end", id: "t2" }
      ])
    ]) {
      internals._replyStreams.storeChunk(streamId, JSON.stringify(chunk));
    }
    if (options.deleteLeaf) await this.session.deleteMessages([leafId]);
    for (let i = 0; i < times; i++) {
      await internals._persistOrphanedStream(streamId);
    }
  }

  async continueRecoveredChatForTest(requestId: string): Promise<void> {
    await this._chatRecoveryContinueDetached({
      recoveredRequestId: requestId
    });
  }

  /**
   * Like `continueRecoveredChatForTest` but catches in-DO and returns the
   * thrown message (or `null` when nothing threw) — a rejection crossing the
   * RPC boundary is also reported by workerd as an unhandled rejection, which
   * pollutes test output even when the caller expects it.
   */
  async continueRecoveredChatCatchingForTest(
    requestId: string
  ): Promise<string | null> {
    try {
      await this._chatRecoveryContinueDetached({
        recoveredRequestId: requestId
      });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async cancelDuringRecoveredContinuationForTest(
    requestId: string,
    delayMs: number
  ): Promise<void> {
    const continuation = this._chatRecoveryContinueDetached({
      recoveredRequestId: requestId
    });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await this.cancelSubmission(requestId, "stop during recovery");
    await continuation.catch(() => {});
  }

  async scheduleRecoveredContinuationForTest(requestId: string): Promise<void> {
    await this.schedule(
      60,
      "_chatRecoveryContinue",
      { recoveredRequestId: requestId },
      { idempotent: true }
    );
  }

  /** Seed one pending recovered retry through the selected production transport. */
  async scheduleRecoveredRetryForTest(
    requestId: string,
    transport: "tasks" | "legacy-schedule"
  ): Promise<void> {
    const data = { recoveredRequestId: requestId };
    if (transport === "legacy-schedule") {
      await this.schedule(60, "_chatRecoveryRetry", data, {
        idempotent: true
      });
      return;
    }
    const input = {
      callback: "_chatRecoveryRetry" as const,
      data,
      delaySeconds: 60
    };
    await (
      this as unknown as {
        _turns: {
          startAttemptRun(
            attempt: typeof input,
            reason: "redefer"
          ): Promise<void>;
        };
      }
    )._turns.startAttemptRun(input, "redefer");
  }

  /** Mark matching Task attempts terminal without removing their metadata. */
  async markScheduledRecoveryTaskTerminalForTest(
    requestId: string
  ): Promise<void> {
    this.sql`
      UPDATE cf_agents_task_runs
      SET status = 'completed', next_at = NULL
      WHERE definition IN (${CHAT_RECOVERY_TASK_NAME}, ${Think.CHAT_FIBER_NAME})
        AND json_extract(metadata, '$.recoveredRequestId') = ${requestId}
    `;
  }

  /** Deliver the pending retry through the production recovery callback. */
  async runScheduledRecoveryRetryForTest(): Promise<void> {
    await runRecoveryWorkForTest(this, "_chatRecoveryRetry");
  }

  async runScheduledRecoveryContinueForTest(): Promise<void> {
    await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
  }

  async persistTestMessage(msg: UIMessage): Promise<void> {
    await this.session.appendMessage(msg);
  }

  /**
   * Leave the turn `requestId` as a crash does: its chat fiber row and an
   * open stream holding `chunks`, then run startup fiber recovery.
   */
  async interruptChatTurnForTest(input: {
    requestId: string;
    latestMessageId: string;
    latestMessageRole: "user" | "assistant";
    latestUserMessageId: string;
    chunks: Array<Record<string, unknown>>;
  }): Promise<{ scheduledContinueCount: number; scheduledRetryCount: number }> {
    const internals = this as unknown as {
      _replyStreams: {
        start(requestId: string): string;
        storeChunk(streamId: string, body: string): unknown;
        flushBuffer(): void;
      };
    };
    const streamId = internals._replyStreams.start(input.requestId);
    for (const chunk of input.chunks) {
      internals._replyStreams.storeChunk(streamId, JSON.stringify(chunk));
    }
    internals._replyStreams.flushBuffer();
    const snapshot = {
      __cfThinkChatFiberSnapshot: {
        kind: "think-chat-turn",
        version: 1,
        requestId: input.requestId,
        continuation: false,
        latestMessageId: input.latestMessageId,
        latestMessageRole: input.latestMessageRole,
        latestUserMessageId: input.latestUserMessageId,
        startedAt: Date.now()
      },
      user: null
    };
    await insertInterruptedTurnForTest(
      this,
      `${Think.CHAT_FIBER_NAME}:${input.requestId}`,
      snapshot
    );
    await recoverInterruptedTurnsForTest(this);
    return {
      scheduledContinueCount: recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      ),
      scheduledRetryCount: recoveryWorkCountForTest(this, "_chatRecoveryRetry")
    };
  }

  async insertSubmissionForTest(options: {
    submissionId: string;
    status?: ThinkSubmissionStatus;
    requestId?: string;
    metadata?: Record<string, unknown>;
    errorMessage?: string | null;
    messagesAppliedAt?: number | null;
    completedAt?: number | null;
    createdAt?: number;
    messageIds?: string[];
  }): Promise<void> {
    const now = options.createdAt ?? Date.now();
    const status = options.status ?? "pending";
    const messageIds = options.messageIds ?? [crypto.randomUUID()];
    await seedSubmissionForTest(this, this.ctx.storage, {
      submissionId: options.submissionId,
      status,
      messages: messageIds.map((id) => ({
        id,
        role: "user",
        parts: [{ type: "text", text: `Inserted ${options.submissionId}` }]
      })),
      metadata: options.metadata,
      progress: {
        ...(options.requestId !== undefined && {
          requestId: options.requestId
        }),
        ...(options.messagesAppliedAt != null && {
          messagesAppliedAt: options.messagesAppliedAt
        })
      },
      error: options.errorMessage,
      // Only when asked for: the seed defaults it to now.
      createdAt: options.createdAt,
      startedAt: status === "running" ? now : null,
      settledAt: options.completedAt
    });
  }

  /**
   * Wait until every workflow notification is delivered or given up: no
   * queue item from the released version and no open delivery run.
   */
  async drainWorkflowNotificationsForTest(): Promise<void> {
    await this._waitForQueueDrainForTest("_cfDeliverWorkflowNotification");
    const deadline = Date.now() + 10_000;
    while ((await this.listWorkflowNotificationsForTest()).length > 0) {
      if (Date.now() > deadline) {
        throw new Error("workflow notifications did not drain in time");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async insertWorkflowNotificationForTest(options: {
    notificationId: string;
    submissionId: string;
    workflowName?: string;
    workflowId?: string;
    eventType?: string;
    payload?: unknown;
    firstFailedAt?: number;
  }): Promise<void> {
    await this.queue(
      "_cfDeliverWorkflowNotification",
      {
        workflowName: options.workflowName ?? "TEST_WORKFLOW",
        workflowId: options.workflowId ?? "workflow-1",
        event: {
          type: options.eventType ?? "think-prompt-test",
          payload: options.payload ?? {
            submissionId: options.submissionId,
            status: "error"
          }
        },
        ...(options.firstFailedAt !== undefined && {
          firstFailedAt: options.firstFailedAt
        })
      },
      // Same policy as production pushes: no in-process retries.
      { id: options.notificationId, retry: { maxAttempts: 1 } }
    );
  }

  /**
   * A retry of a workflow notification as the released version scheduled
   * it: a persisted schedule that names `_cfDeliverWorkflowNotification`,
   * with the retry's count and the time of its first failure.
   */
  async scheduleReleasedWorkflowRetryForTest(options: {
    submissionId: string;
    workflowId: string;
    eventType: string;
    attempts: number;
    firstFailedAt: number;
  }): Promise<void> {
    await this.schedule(
      new Date(Date.now() + 50),
      "_cfDeliverWorkflowNotification" as keyof this,
      {
        workflowName: "TEST_WORKFLOW",
        workflowId: options.workflowId,
        event: {
          type: options.eventType,
          payload: { submissionId: options.submissionId, status: "completed" }
        },
        attempts: options.attempts,
        firstFailedAt: options.firstFailedAt
      }
    );
  }

  async listWorkflowNotificationsForTest(): Promise<
    Array<{
      notificationId: string;
      workflowName: string;
      workflowId: string;
      eventType: string;
      payload: unknown;
    }>
  > {
    const runs = this.sql<{ run_id: string; input: string }>`
      SELECT run_id, input FROM cf_agents_task_runs
      WHERE definition = '__cf_delivery:think-workflow-notification'
        AND status IN ('pending', 'running')
      ORDER BY created_at ASC
    `;
    return runs.map((row) => {
      const notification = JSON.parse(row.input) as {
        workflowName: string;
        workflowId: string;
        event: { type: string; payload?: unknown };
      };
      return {
        notificationId: row.run_id,
        workflowName: notification.workflowName,
        workflowId: notification.workflowId,
        eventType: notification.event.type,
        payload: notification.event.payload
      };
    });
  }

  async insertMalformedSubmissionForTest(options: {
    submissionId: string;
    requestId?: string;
  }): Promise<void> {
    const now = Date.now();
    await seedSubmissionForTest(this, this.ctx.storage, {
      submissionId: options.submissionId,
      status: "running",
      messages: null,
      progress:
        options.requestId !== undefined ? { requestId: options.requestId } : {},
      createdAt: now,
      startedAt: now
    });
  }

  async insertRecoverableFiberForTest(
    requestId: string,
    createdAt: number
  ): Promise<void> {
    // A chat turn an older release ran as a fiber, carried forward as a
    // fiber run left by a dead isolate.
    const now = Date.now();
    this.sql`
      INSERT INTO cf_agents_task_runs
        (run_id, definition, input, status, retain, attempt, generation,
         next_at, cancel_requested, created_at, updated_at)
      VALUES (
        ${`fiber-${requestId}`}, '__cf_fiber',
        ${JSON.stringify({ name: (this.constructor as typeof Think).CHAT_FIBER_NAME + ":" + requestId })},
        'running', 0, 1, 'imported', ${now + 60_000}, 0, ${createdAt}, ${now}
      )
    `;
  }

  async testSaveMessagesWithFn(text: string): Promise<SaveMessagesResult> {
    return this.saveMessages((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        role: "user" as const,
        parts: [{ type: "text" as const, text }]
      }
    ]);
  }

  async testContinueLastTurn(): Promise<SaveMessagesResult> {
    return this.continueLastTurn();
  }

  private _streamStartContinuations: boolean[] = [];

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Every reply's stream starts here (`pumpReply`). Only this Think has
    // reply streams; on the harness-backed Think (`pnpm test:harness`) the
    // agent still constructs, and only the tests that read the recorded
    // continuations fail there.
    const streams = this["_replyStreams"] as
      | ThinkProgrammaticTestAgent["_replyStreams"]
      | undefined;
    if (!streams) return;
    const start = streams.start.bind(streams);
    streams.start = (requestId, options) => {
      this._streamStartContinuations.push(options?.continuation ?? false);
      return start(requestId, options);
    };
  }

  async getStreamStartContinuationsForTest(): Promise<boolean[]> {
    // Recorded by the constructor's wrap of the class's reply streams.
    classStateOnlyForTest(this, "getStreamStartContinuationsForTest");
    return this._streamStartContinuations;
  }

  async testContinueLastTurnWithBody(
    body: Record<string, unknown>
  ): Promise<SaveMessagesResult> {
    return this.continueLastTurn(body);
  }

  // ── External-signal abort seams ─────────────────────────────────
  //
  // The AbortSignal itself can't cross the DurableObject RPC boundary
  // (workerd's RPC serializer rejects it), so each test scenario lives
  // inside the DO process and just exposes the resulting
  // `SaveMessagesResult` to the test runner.

  /** Drive a saveMessages turn with an externally-aborted signal. */
  async testSaveMessagesWithSignal(
    text: string,
    options: {
      /** Abort the controller before the call. */
      preAbort?: boolean;
      /** Abort the controller after this many ms. 0 = synchronous. */
      abortAfterMs?: number;
      /** If true, abort AFTER saveMessages resolves (verify no leak). */
      abortAfterCompletion?: boolean;
    }
  ): Promise<SaveMessagesResult> {
    const controller = new AbortController();
    if (options.preAbort) {
      controller.abort(new Error("pre-aborted"));
    } else if (
      typeof options.abortAfterMs === "number" &&
      !options.abortAfterCompletion
    ) {
      const ms = options.abortAfterMs;
      setTimeout(() => controller.abort(new Error("mid-stream abort")), ms);
    }

    const result = await this.saveMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        }
      ],
      { signal: controller.signal }
    );

    if (options.abortAfterCompletion) {
      // Aborting AFTER the call resolves must NOT throw, must NOT
      // affect the registry (which by now is empty for this id), and
      // must NOT trip any leaked listener — covered by the listener
      // cleanup contract on `linkExternal`.
      controller.abort(new Error("post-completion abort"));
    }

    return result;
  }

  /**
   * Drive saveMessages and abort partway through the stream. Returns
   * the result + a snapshot of the assistant message that was
   * persisted (if any) so tests can verify partial-persist semantics.
   */
  async testSaveMessagesAbortMidStream(
    text: string,
    afterChunks: number
  ): Promise<{
    result: SaveMessagesResult;
    persistedMessageCount: number;
    lastResponseStatus: ChatResponseResult["status"] | null;
  }> {
    // The stream sends `afterChunks` chunks and waits; the abort lands then,
    // and the stream runs on so the turn sees it.
    await this.holdChunksAfterForTest(afterChunks);
    const hold = this._chunkHold;
    const controller = new AbortController();
    let ended = false;
    void (async () => {
      while (hold && !hold.reached && !ended) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (ended) return;
      controller.abort(new Error("mid-stream abort"));
      await this.releaseChunksForTest();
    })();
    const result = await this.saveMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        }
      ],
      { signal: controller.signal }
    );
    ended = true;
    // The turn must have reached the hold: otherwise nothing was aborted.
    if (!hold?.reached) {
      await this.releaseChunksForTest();
      throw new Error("the stream ended before it reached the hold");
    }
    const lastResponse =
      this._responseLog.length > 0
        ? this._responseLog[this._responseLog.length - 1]
        : null;
    return {
      result,
      persistedMessageCount: (await this.getMessages()).length,
      lastResponseStatus: lastResponse?.status ?? null
    };
  }

  /**
   * Programmatically cancel a saveMessages turn via the public
   * `abortAllRequests` surface. Verifies the public abort method
   * behaves the same as MSG_CHAT_CANCEL for programmatic turns.
   */
  async testSaveMessagesCancelledByAbortAllRequests(
    text: string,
    cancelAfterMs: number
  ): Promise<SaveMessagesResult> {
    setTimeout(() => this.abortAllRequests(), cancelAfterMs);
    return this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text }]
      }
    ]);
  }

  /**
   * Drive the private turn behind saveMessages with a shouldApplyMessages
   * that answers from `answers`, while the chat is reset (as a clear does)
   * during the first shouldApplyMessages call or during the messages
   * function.
   */
  async testShouldApplyAcrossReset(
    answers: boolean[],
    resetDuring: "first-ask" | "messages"
  ): Promise<{ status: SaveMessagesResult["status"]; asked: number }> {
    let asked = 0;
    const self = this as unknown as {
      _runProgrammaticMessagesTurn(
        requestId: string,
        messages: (current: UIMessage[]) => UIMessage[],
        options: { shouldApplyMessages: () => boolean }
      ): Promise<SaveMessagesResult>;
      resetTurnState(): void;
    };
    const result = await self._runProgrammaticMessagesTurn(
      crypto.randomUUID(),
      () => {
        if (resetDuring === "messages") self.resetTurnState();
        return [
          {
            id: crypto.randomUUID(),
            role: "user" as const,
            parts: [{ type: "text" as const, text: "Across a reset" }]
          }
        ];
      },
      {
        shouldApplyMessages: () => {
          if (asked === 0 && resetDuring === "first-ask") {
            self.resetTurnState();
          }
          return answers[asked++] ?? true;
        }
      }
    );
    return { status: result.status, asked };
  }

  /**
   * Queue a second saveMessages turn behind a running one, then call
   * `abortAllRequests()` while the second still waits in the queue.
   */
  async testQueuedSaveMessagesStoppedByAbortAllRequests(
    cancelAfterMs: number
  ): Promise<{ running: SaveMessagesResult; queued: SaveMessagesResult }> {
    const turn = (text: string) =>
      this.saveMessages([
        {
          id: crypto.randomUUID(),
          role: "user" as const,
          parts: [{ type: "text" as const, text }]
        }
      ]);
    setTimeout(() => this.abortAllRequests(), cancelAfterMs);
    const [running, queued] = await Promise.all([
      turn("Running"),
      turn("Queued")
    ]);
    return { running, queued };
  }

  /**
   * Leave the terminal record of an earlier failure (#1645), then drive a
   * saveMessages turn the caller stops: with a signal that is already
   * aborted (`"before"`: the turn does nothing), or once its messages are
   * stored and before the model is called (`"after-store"`: the conversation
   * moved). Returns the record left afterwards.
   */
  async testAbortedTurnAfterTerminalError(
    when: "before" | "after-store"
  ): Promise<{
    status: SaveMessagesResult["status"];
    stored: number;
    modelCalls: number;
    after: { requestId: string } | null;
  }> {
    const key = "cf:chat:last-terminal";
    await this.ctx.storage.put(key, {
      requestId: "earlier-failure",
      body: "The assistant encountered an error."
    });
    const controller = new AbortController();
    if (when === "before") controller.abort(new Error("pre-aborted"));
    const self = this as unknown as {
      _runProgrammaticMessagesTurn(
        requestId: string,
        messages: UIMessage[],
        options: { signal: AbortSignal; onMessagesApplied: () => void }
      ): Promise<SaveMessagesResult>;
    };
    const result = await self._runProgrammaticMessagesTurn(
      crypto.randomUUID(),
      [
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: "Stop me" }]
        }
      ],
      {
        signal: controller.signal,
        onMessagesApplied: () =>
          controller.abort(new Error("stopped after the messages were stored"))
      }
    );
    return {
      status: result.status,
      stored: (await this.getMessages()).length,
      modelCalls: this._capturedTurnContexts.length,
      after: (await this.ctx.storage.get<{ requestId: string }>(key)) ?? null
    };
  }

  /** Drive continueLastTurn with an external signal. */
  async testContinueLastTurnWithSignal(options: {
    preAbort?: boolean;
    abortAfterMs?: number;
  }): Promise<SaveMessagesResult> {
    const controller = new AbortController();
    if (options.preAbort) {
      controller.abort(new Error("pre-aborted"));
    } else if (typeof options.abortAfterMs === "number") {
      const ms = options.abortAfterMs;
      setTimeout(() => controller.abort(new Error("mid-stream abort")), ms);
    }
    return this.continueLastTurn(undefined, { signal: controller.signal });
  }

  /**
   * Returns the number of active controllers in the abort registry —
   * non-zero between tests means a controller leaked.
   */
  async getAbortControllerCount(): Promise<number> {
    // The registry is the Think class's: the harness-backed Think has none.
    classStateOnlyForTest(this, "getAbortControllerCount");
    return (this as unknown as { _turns: { aborts: { size: number } } })._turns
      .aborts.size;
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  /** Inspect a submission's stream evidence through the real resume handshake. */
  async inspectSubmissionStreamEvidenceForTest(requestId: string): Promise<{
    streamStatus: string | null;
    resultStatus: string | null;
    hasActiveStream: boolean;
    hasActiveRequestStream: boolean;
    resumeFrames: Array<{ type: string; reason?: string }>;
  }> {
    const resumeFrames: Array<{ type: string; reason?: string }> = [];
    const connection = {
      id: "submission-evidence-probe",
      readyState: WebSocket.OPEN,
      send(message: string) {
        resumeFrames.push(JSON.parse(message));
      }
    };
    await dispatchChatMessageForTest(this, connection, {
      type: CHAT_MESSAGE_TYPES.STREAM_RESUME_REQUEST
    });
    return {
      streamStatus:
        this._replyStreams.latestStreamInfoForRequest(requestId)?.status ??
        null,
      resultStatus: (() => {
        const record = submissionRecords(this).find(
          (candidate) =>
            (progressOf(candidate).requestId ?? candidate.runId) === requestId
        );
        return (record && progressOf(record).resultStatus) ?? null;
      })(),
      hasActiveStream: this._replyStreams.hasActiveStream(),
      hasActiveRequestStream:
        this._replyStreams.latestActiveStreamInfoForRequest(requestId) !== null,
      resumeFrames
    };
  }

  async getResponseLog(): Promise<ChatResponseResult[]> {
    return this._responseLog;
  }

  async getSubmissionLog(): Promise<ThinkSubmissionInspection[]> {
    return this._submissionLog;
  }

  async clearResponseLog(): Promise<void> {
    this._responseLog.length = 0;
  }

  async getCapturedOptions(): Promise<
    Array<{ continuation?: boolean; body?: RpcJsonObject; channel?: string }>
  > {
    return this._capturedTurnContexts;
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }
}

type ScheduledTaskConfigForTest = {
  schedule: string;
  timezone?: string;
  prompt?: string;
  handler?: "record" | "throw" | "throw-once";
  retry?: ThinkScheduledTask["retry"];
  metadata?: Record<string, unknown>;
};

type ScheduledTaskHandlerEventForTest = {
  taskId: string;
  scheduledFor: number;
  scheduledForIso: string;
  occurrenceKey: string;
  idempotencyKey: string;
  schedule: string;
  scheduleKind: string;
  timezone: string | null;
  metadataJson: string | null;
};

export class ThinkScheduledTasksTestAgent extends ThinkProgrammaticTestAgent {
  override async getDefaultTimezone(): Promise<string | undefined> {
    return this.ctx.storage.get<string>("scheduledTasksDefaultTimezone");
  }

  override async getScheduledTasks(): Promise<ThinkScheduledTasks> {
    const config =
      (await this.ctx.storage.get<Record<string, ScheduledTaskConfigForTest>>(
        "scheduledTasksConfig"
      )) ?? {};
    const tasks: ThinkScheduledTasks = {};
    for (const [taskId, task] of Object.entries(config)) {
      const base = {
        schedule: task.schedule as ThinkScheduledTask["schedule"],
        ...(task.timezone !== undefined && { timezone: task.timezone }),
        ...(task.retry !== undefined && { retry: task.retry }),
        ...(task.metadata !== undefined && { metadata: task.metadata })
      };
      if (task.handler) {
        tasks[taskId] = {
          ...base,
          handler: async (ctx: ThinkScheduledTaskContext) => {
            const events =
              (await this.ctx.storage.get<ScheduledTaskHandlerEventForTest[]>(
                "scheduledTaskHandlerEvents"
              )) ?? [];
            events.push({
              taskId: ctx.taskId,
              scheduledFor: ctx.scheduledFor,
              scheduledForIso: ctx.scheduledForDate.toISOString(),
              occurrenceKey: ctx.occurrenceKey,
              idempotencyKey: ctx.idempotencyKey,
              schedule: ctx.schedule,
              scheduleKind: ctx.scheduleKind,
              timezone: ctx.timezone ?? null,
              metadataJson:
                ctx.metadata === undefined ? null : JSON.stringify(ctx.metadata)
            });
            await this.ctx.storage.put("scheduledTaskHandlerEvents", events);
            if (
              task.handler === "throw" ||
              (task.handler === "throw-once" &&
                events.filter((event) => event.taskId === ctx.taskId).length ===
                  1)
            ) {
              throw new Error("scheduled handler failed");
            }
          }
        } as ThinkScheduledTask;
        continue;
      }
      const prompt: ThinkScheduledTask["prompt"] =
        task.prompt === "__throw__"
          ? () => {
              throw new Error("scheduled prompt failed");
            }
          : (task.prompt ?? "");
      tasks[taskId] = {
        ...base,
        prompt
      } as ThinkScheduledTask;
    }
    return tasks;
  }

  async setScheduledTasksForTest(
    config: Record<string, ScheduledTaskConfigForTest>
  ): Promise<void> {
    await this.ctx.storage.put("scheduledTasksConfig", config);
  }

  async setDefaultTimezoneForTest(timezone?: string): Promise<void> {
    if (timezone === undefined) {
      await this.ctx.storage.delete("scheduledTasksDefaultTimezone");
      return;
    }
    await this.ctx.storage.put("scheduledTasksDefaultTimezone", timezone);
  }

  async reconcileScheduledTasksForTest(): Promise<void> {
    await this.internal_reconcileScheduledTasks();
  }

  async reconcileScheduledTasksErrorForTest(): Promise<string> {
    try {
      await this.reconcileScheduledTasksForTest();
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async reconcileScheduledTasksWarningsForTest(): Promise<string[]> {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await this.reconcileScheduledTasksForTest();
    } finally {
      console.warn = original;
    }
    return warnings;
  }

  async listDeclaredForTest(): Promise<DeclaredScheduleInfo[]> {
    return listDeclaredSchedules(this.scheduler);
  }

  /**
   * Make a declared task's pending occurrence due and run the alarm that
   * dispatches it. With `scheduledFor`, deliver that occurrence instead (an
   * at-least-once redelivery). Returns the occurrence that ran.
   */
  async runDeclaredNowForTest(
    taskId: string,
    scheduledFor?: number
  ): Promise<number> {
    const occurrence =
      scheduledFor ??
      listDeclaredSchedules(this.scheduler).find((info) => info.name === taskId)
        ?.nextRunAt;
    if (occurrence === undefined) throw new Error(`No declared ${taskId}`);
    this.ctx.storage.sql.exec(
      `UPDATE cf_agents_jobs
       SET time = ?, payload = json_set(payload, '$.declared.scheduledFor', ?)
       WHERE id = ?`,
      Date.now() - 5_000,
      occurrence,
      `declared:think:${taskId}`
    );
    await this.alarm();
    return occurrence;
  }

  async listSchedulesForTest(): Promise<Schedule<unknown>[]> {
    return this.listSchedules();
  }

  /** The application's own declaration, beside Think's. */
  async declareAppScheduleForTest(): Promise<void> {
    await declareSchedules(this.scheduler, {
      cleanup: { schedule: "every 1 hour", run() {} }
    });
  }

  async listScheduledTaskHandlerEventsForTest(): Promise<
    ScheduledTaskHandlerEventForTest[]
  > {
    return (
      (await this.ctx.storage.get<ScheduledTaskHandlerEventForTest[]>(
        "scheduledTaskHandlerEvents"
      )) ?? []
    );
  }

  async createUnrelatedScheduleForTest(): Promise<string> {
    const schedule = await this.schedule(
      new Date(Date.now() + 60 * 60_000),
      "noopScheduledTaskForTest",
      { source: "unrelated" },
      { idempotent: true }
    );
    return schedule.id;
  }

  async noopScheduledTaskForTest(): Promise<void> {}

  async setChildScheduledTasksForTest(
    name: string,
    config: Record<string, ScheduledTaskConfigForTest>
  ): Promise<void> {
    const child = await this.subAgent(ThinkScheduledTasksTestAgent, name);
    await child.setScheduledTasksForTest(config);
  }

  async setChildDefaultTimezoneForTest(
    name: string,
    timezone?: string
  ): Promise<void> {
    const child = await this.subAgent(ThinkScheduledTasksTestAgent, name);
    await child.setDefaultTimezoneForTest(timezone);
  }

  async listChildScheduledTaskHandlerEventsForTest(
    name: string
  ): Promise<ScheduledTaskHandlerEventForTest[]> {
    const child = await this.subAgent(ThinkScheduledTasksTestAgent, name);
    return child.listScheduledTaskHandlerEventsForTest();
  }

  async reconcileChildScheduledTasksForTest(name: string): Promise<void> {
    const child = await this.subAgent(ThinkScheduledTasksTestAgent, name);
    await child.reconcileScheduledTasksForTest();
  }

  async listChildDeclaredForTest(
    name: string
  ): Promise<DeclaredScheduleInfo[]> {
    const child = await this.subAgent(ThinkScheduledTasksTestAgent, name);
    return child.listDeclaredForTest();
  }

  async reconcileChildScheduledTasksWarningsForTest(
    name: string
  ): Promise<string[]> {
    const child = await this.subAgent(ThinkScheduledTasksTestAgent, name);
    return child.reconcileScheduledTasksWarningsForTest();
  }

  // ── #1703: alarm() must not arm a keepAlive heartbeat when there are
  // no pending workflow notifications, otherwise the DO fires every 30s
  // forever and never hibernates.
  async getKeepAliveRefsForTest(): Promise<number> {
    return this._keepAlive.holds;
  }

  async runAlarmForTest(): Promise<{
    keepAliveRefs: number;
    scheduledAlarm: number | null;
  }> {
    await this.alarm();
    return {
      keepAliveRefs: this._keepAlive.holds,
      scheduledAlarm: await this.ctx.storage.getAlarm()
    };
  }
}

// ── ThinkAsyncHookTestAgent ──────────────────────────────────
// Tests that async onChatResponse doesn't drop results during rapid turns.

export class ThinkAsyncHookTestAgent extends Think {
  private _responseLog: ChatResponseResult[] = [];
  private _hookDelayMs = 50;

  override getModel(): LanguageModel {
    return createMockModel("Async hook response");
  }

  override async onChatResponse(result: ChatResponseResult): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this._hookDelayMs));
    this._responseLog.push(result);
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getResponseLog(): Promise<ChatResponseResult[]> {
    return this._responseLog;
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  async setHookDelay(ms: number): Promise<void> {
    this._hookDelayMs = ms;
  }
}

// ── ThinkRecoveryTestAgent ──────────────────────────────────
// Tests chatRecovery, fiber wrapping, onChatRecovery hook.

const HOOK_CALLS_KEY = "test:hook-calls";
type HookCallForTest = {
  requestId: string;
  status: string;
  messageId: string;
  recovered: boolean;
};
const RESET_IN_HOOK_KEY = "test:reset-in-hook";

export class ThinkRecoveryTestAgent extends Think {
  /**
   * Seed the agent-tool child rows a released version kept (its exact
   * tables), one per settled outcome, for R3-identity's upgrade test.
   */
  async seedReleasedAgentToolChildRowsForTest(): Promise<void> {
    const now = Date.now();
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_agent_tool_child_runs (
        run_id TEXT PRIMARY KEY, request_id TEXT, stream_id TEXT,
        status TEXT NOT NULL, summary TEXT, output_json TEXT,
        error_message TEXT, started_at INTEGER NOT NULL, completed_at INTEGER,
        progress_json TEXT, last_signal_at INTEGER, event_delivery TEXT
      )
    `;
    this.sql`
      CREATE TABLE IF NOT EXISTS cf_agent_tool_milestones (
        run_id TEXT NOT NULL, sequence INTEGER NOT NULL, name TEXT NOT NULL,
        data_json TEXT, at INTEGER NOT NULL, PRIMARY KEY (run_id, sequence)
      )
    `;
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, request_id, status, summary, output_json, started_at, completed_at)
      VALUES ('released-done', 'req-done', 'completed', 'done', '"the answer"', ${now}, ${now})
    `;
    this.sql`
      INSERT INTO cf_agent_tool_milestones (run_id, sequence, name, data_json, at)
      VALUES ('released-done', 0, 'found', NULL, ${now})
    `;
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, request_id, status, error_message, started_at, completed_at)
      VALUES ('released-failed', 'req-failed', 'error', 'boom', ${now}, ${now})
    `;
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, request_id, status, started_at, completed_at)
      VALUES ('released-stopped', 'req-stopped', 'aborted', ${now}, ${now})
    `;
  }

  /**
   * Start as an upgraded version does over those rows, then what a parent
   * inspecting each run sees, and whether the released tables are left.
   */
  async upgradedAgentToolChildRowsForTest(): Promise<{
    runs: Record<string, unknown>;
    tablesLeft: string[];
  }> {
    // R3-identity's carry-forward of released child rows (not on main yet).
    await (
      this as unknown as { _carryForwardAgentToolChildRuns?(): Promise<void> }
    )._carryForwardAgentToolChildRuns?.();
    const runs: Record<string, unknown> = {};
    for (const runId of [
      "released-done",
      "released-failed",
      "released-stopped"
    ]) {
      const inspection = await this.inspectAgentToolRun(runId);
      runs[runId] = inspection && {
        status: inspection.status,
        summary: inspection.summary,
        output: inspection.output,
        error: inspection.error,
        milestones: inspection.milestones?.map((m) => m.name)
      };
    }
    const tablesLeft = this.sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('cf_agent_tool_child_runs', 'cf_agent_tool_milestones')
    `.map((row) => row.name);
    return { runs, tablesLeft };
  }

  /** The recorded end of `requestId` (the recent terminals), or null. */
  recentTerminalForTest(requestId: string): unknown {
    return recentChatTerminal(this.ctx.storage.kv, [requestId]);
  }

  override chatRecovery: ChatRecoveryConfig = true;

  private _recoveryContexts: Array<{
    incidentId: string;
    recoveryRootRequestId: string;
    attempt: number;
    maxAttempts: number;
    recoveryKind: "retry" | "continue";
    recoveryData: unknown;
    partialText: string;
    streamId: string;
    createdAt: number;
    lastBody?: Record<string, unknown>;
    lastClientTools?: ClientToolSchema[];
  }> = [];
  private _recoveryOverride: ChatRecoveryOptions = {};
  private _recoveryShouldThrow = false;
  private _exhaustedContexts: ChatRecoveryExhaustedContext[] = [];
  private _onExhaustedCalls = 0;
  private _turnCallCount = 0;
  private _turnBodies: Array<Record<string, unknown> | undefined> = [];
  private _turnClientToolNames: Array<string[]> = [];
  private _stashData: unknown = null;
  private _stashResult: { success: boolean; error?: string } | null = null;
  private _rejectPrefill = false;
  private _lastPromptRole: string | undefined;
  private _modelPromptsForTest: string[][] = [];
  private _throwBeforeTurnMessage: string | null = null;
  // recovery × channels: capture the channel context + assembled system prompt
  // that each turn (including recovered ones) actually ran with, so a test can
  // assert per-channel policy is re-applied on recovery, not just that the
  // `metadata.channel` stamp survives.
  private _capturedTurnChannels: string[] = [];
  private _capturedTurnSystems: string[] = [];
  private _chatResponses: Array<{
    requestId: string;
    status: string;
    messageId: string;
    recovered?: boolean;
  }> = [];
  private _turnAtReset: {
    requestId: string;
    userMessageId?: string;
    /** The hook the turn's run owed when the reset came. */
    owedHook?: unknown;
  } | null = null;

  override async onChatResponse(result: ChatResponseResult): Promise<void> {
    this._chatResponses.push({
      requestId: result.requestId,
      status: result.status,
      messageId: result.message.id,
      ...(result.recovered !== undefined && { recovered: result.recovered })
    });
    // Kept across a reset, for the tests that reset inside this hook.
    const calls =
      this.ctx.storage.kv.get<Array<Record<string, unknown>>>(HOOK_CALLS_KEY) ??
      [];
    this.ctx.storage.kv.put(HOOK_CALLS_KEY, [
      ...calls,
      {
        requestId: result.requestId,
        status: result.status,
        messageId: result.message.id,
        recovered: result.recovered === true
      }
    ]);
    if (this.ctx.storage.kv.get<boolean>(RESET_IN_HOOK_KEY)) {
      this.ctx.storage.kv.delete(RESET_IN_HOOK_KEY);
      await this.ctx.storage.sync();
      this.ctx.abort("test: forced reset");
    }
  }

  /** Reset the isolate inside the next response hook, as an eviction would. */
  async resetInNextResponseHookForTest(): Promise<void> {
    this.ctx.storage.kv.put(RESET_IN_HOOK_KEY, true);
  }

  /** Reset this agent's isolate, as an eviction does. */
  async resetRecoveryIsolateForTest(): Promise<void> {
    await this.ctx.storage.sync();
    this.ctx.abort("test: forced reset");
  }

  /**
   * Leave a conversation with a reply and the response hook think@0.24.0
   * would have kept owed for it in KV, then reset the isolate.
   */
  async leaveReleasedOwedHookThenResetForTest(): Promise<string> {
    const assistantId = crypto.randomUUID();
    await this.addMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      },
      {
        id: assistantId,
        role: "assistant",
        parts: [{ type: "text", text: "Answered before the reset" }]
      }
    ]);
    await this.ctx.storage.put("cf_think_pending_response_hook:req-released", {
      requestId: "req-released",
      messageId: assistantId,
      continuation: false,
      status: "completed"
    });
    await this.ctx.storage.sync();
    this.ctx.abort("test: forced reset");
    return assistantId;
  }

  /** The KV keys a released version's owed hooks are kept under. */
  async releasedOwedHooksForTest(): Promise<string[]> {
    return [
      ...(
        await this.ctx.storage.list({
          prefix: "cf_think_pending_response_hook:"
        })
      ).keys()
    ];
  }

  /** Every response hook call, kept across resets. */
  async hookCallsForTest(): Promise<HookCallForTest[]> {
    return this.ctx.storage.kv.get<HookCallForTest[]>(HOOK_CALLS_KEY) ?? [];
  }

  async getChatResponsesForTest(): Promise<
    Array<{
      requestId: string;
      status: string;
      messageId: string;
      recovered?: boolean;
    }>
  > {
    return this._chatResponses;
  }

  /**
   * Skip the next response hook, as a Durable Object reset right after the
   * assistant message is persisted would.
   */
  async resetBeforeNextResponseHookForTest(): Promise<void> {
    const self = this as unknown as {
      _fireResponseHook(result: ChatResponseResult): Promise<void>;
    };
    const original = self._fireResponseHook;
    self._fireResponseHook = async (result) => {
      self._fireResponseHook = original;
      this._turnAtReset = {
        owedHook: currentTurnCheckpoint()?.get("owedHook"),
        requestId: result.requestId,
        userMessageId: this.messages
          .filter((message) => message.role === "user")
          .at(-1)?.id
      };
    };
    const marker = this as unknown as {
      _forgetPendingResponseHook(requestId: string): Promise<void>;
      _responseHooksInFlight: Set<string>;
    };
    const forget = marker._forgetPendingResponseHook;
    marker._forgetPendingResponseHook = async () => {
      marker._forgetPendingResponseHook = forget;
      marker._responseHooksInFlight.clear();
    };
  }

  /** Re-create the chat fiber the reset left behind, then wake recovery. */
  async recoverFromResetForTest(): Promise<void> {
    await this.restoreFiberFromResetForTest();
    await this.triggerFiberRecovery();
  }

  /** Re-create the chat fiber the reset left behind, without recovering it. */
  async restoreFiberFromResetForTest(): Promise<void> {
    const turn = this._turnAtReset;
    if (!turn) throw new Error("no reset captured");
    this._turnAtReset = null;
    await insertInterruptedTurnForTest(
      this,
      `${(this.constructor as typeof Think).CHAT_FIBER_NAME}:${turn.requestId}`,
      {
        __cfThinkChatFiberSnapshot: {
          kind: "think-chat-turn",
          version: 1,
          requestId: turn.requestId,
          continuation: false,
          latestMessageId: turn.userMessageId,
          latestMessageRole: "user",
          latestUserMessageId: turn.userMessageId,
          startedAt: Date.now()
        },
        user: null
      },
      turn.owedHook === undefined ? undefined : { owedHook: turn.owedHook }
    );
  }

  /** Fail the next final assistant-message persist, as a storage error would. */
  /**
   * The next write of an assistant message to the transcript fails, once:
   * the storage refuses it, as a full or failing disk does.
   */
  /** `classifyChatError` gives every error `classification`. */
  async classifyEveryErrorAsForTest(
    classification: "transient" | "fatal"
  ): Promise<void> {
    this.classifyChatError = () => classification;
  }

  async failNextAssistantPersistForTest(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    const restore = () => {
      (sql as unknown as { exec: unknown }).exec = exec;
    };
    (sql as unknown as { exec: unknown }).exec = (
      query: string,
      ...bindings: unknown[]
    ) => {
      if (
        /^\s*(INSERT|UPDATE)\b/i.test(query) &&
        query.includes("_session_messages") &&
        bindings.some(
          (value) =>
            typeof value === "string" && value.includes('"role":"assistant"')
        )
      ) {
        restore();
        throw new Error("simulated persist failure");
      }
      return exec(query, ...(bindings as never[]));
    };
  }

  /**
   * Keep the hook the reset left owed as a released version would have, in
   * KV, with no chat fiber left to recover.
   */
  async leaveOwedHookAsReleasedForTest(): Promise<void> {
    const turn = this._turnAtReset;
    if (!turn?.owedHook) throw new Error("no owed hook captured");
    this._turnAtReset = null;
    await this.ctx.storage.put(
      `cf_think_pending_response_hook:${turn.requestId}`,
      turn.owedHook
    );
  }

  /**
   * Run one turn and return the KV keys written during it, and whether its
   * owed hook was on the turn's run when the hook fired.
   */
  async owedHookStorageDuringTurnForTest(
    text: string
  ): Promise<{ kvKeys: string[]; onRun: boolean }> {
    const storage = this.ctx.storage;
    const kvKeys: string[] = [];
    const put = storage.put.bind(storage);
    storage.put = ((key: string | Record<string, unknown>, value?: unknown) => {
      kvKeys.push(...(typeof key === "string" ? [key] : Object.keys(key)));
      return value === undefined
        ? put(key as Record<string, unknown>)
        : put(key as string, value);
    }) as typeof storage.put;
    let onRun = false;
    const self = this as unknown as {
      _fireResponseHook(result: ChatResponseResult): Promise<void>;
    };
    const fire = self._fireResponseHook;
    self._fireResponseHook = async (result) => {
      self._fireResponseHook = fire;
      onRun = currentTurnCheckpoint()?.get("owedHook") != null;
      return fire.call(this, result);
    };
    try {
      await this.runTurn({ input: text });
    } finally {
      storage.put = put;
    }
    return { kvKeys, onRun };
  }

  /** Replay owed response hooks, as the startup durable-work step does. */
  async replayPendingResponseHooksForTest(): Promise<void> {
    await (
      this as unknown as { _replayPendingResponseHooks(): Promise<void> }
    )._replayPendingResponseHooks();
  }

  // A single per-channel policy (voice) so recovery tests can assert that a
  // recovered turn re-resolves the channel from the persisted user message and
  // re-applies BOTH its instructions and its tool policy. The channel
  // contributes a `voiceMarker` tool — present on a recovered voice turn,
  // absent on a recovered default-channel turn — so a test can prove the
  // channel `tools` callback is re-invoked across recovery (not just the
  // instruction string). (Tool *removal* is covered for non-recovery turns in
  // channel-policy.test.ts.)
  override configureChannels() {
    return {
      voice: {
        kind: "voice" as const,
        ingress: { transport: "voice" as const },
        instructions: "VOICE MODE",
        tools: () => ({
          voiceMarker: tool({
            description: "voice-only marker tool",
            inputSchema: z.object({}),
            execute: async () => "ok"
          })
        }),
        maxTurns: 3
      }
    };
  }

  /** The next reply writes a little, then stays open until a reset. */
  async holdNextReplyForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:hold-reply", true);
  }

  private _replyHeldForTest = false;

  /** Whether that reply is open, with its first words written. */
  async replyHeldForTest(): Promise<boolean> {
    return this._replyHeldForTest;
  }

  /** The reply chat recovery writes next cannot be stored (a storage fault). */
  async failPersistInRecoveryForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:fail-persist-in-recovery", true);
  }

  override getModel(): LanguageModel {
    if (this.ctx.storage.kv.get<boolean>("test:hold-reply")) {
      this.ctx.storage.kv.delete("test:hold-reply");
      const held = () => {
        this._replyHeldForTest = true;
      };
      return {
        specificationVersion: "v3",
        provider: "test",
        modelId: "mock-held-reply",
        supportedUrls: {},
        doGenerate() {
          throw new Error("doGenerate not implemented in mock");
        },
        doStream() {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ type: "text-start", id: "t" });
              controller.enqueue({
                type: "text-delta",
                id: "t",
                delta: "Partial answer"
              });
              held();
              return new Promise<void>(() => {});
            }
          });
          return Promise.resolve({ stream });
        }
      } as unknown as LanguageModel;
    }
    if (this.ctx.storage.kv.get<boolean>("test:fail-persist-in-recovery")) {
      // The recovered reply's model is asked for: its store fails.
      this.ctx.storage.kv.delete("test:fail-persist-in-recovery");
      void this.failNextAssistantPersistForTest();
    }
    if (this._rejectPrefill) {
      return createPrefillRejectingModel("Continued response.", {
        onCall: (role) => {
          this._lastPromptRole = role;
        }
      });
    }
    return createMockModel((callOptions) => {
      this._modelPromptsForTest.push(promptLinesForTest(callOptions));
      return "Continued response.";
    });
  }

  /** Each model call's prompt as `role: text` lines, oldest first. */
  async getModelPromptsForTest(): Promise<string[][]> {
    return this._modelPromptsForTest;
  }

  override beforeTurn(ctx: TurnContext): void {
    // Simulate a pre-stream failure (e.g. message reconciliation) that throws
    // before any stream is produced, so it surfaces in `_handleChatRequest`'s
    // outer catch rather than the stream-level `_fireResponseHook` path.
    if (this._throwBeforeTurnMessage) {
      throw new Error(this._throwBeforeTurnMessage);
    }
    this._turnCallCount++;
    this._turnBodies.push(ctx.body);
    this._turnClientToolNames.push(Object.keys(ctx.tools));
    this._capturedTurnChannels.push(this.activeChannel?.channelId ?? "");
    this._capturedTurnSystems.push(ctx.system);

    if (this._stashData !== null) {
      try {
        this.stash(this._stashData);
        this._stashResult = { success: true };
      } catch (e) {
        this._stashResult = {
          success: false,
          error: e instanceof Error ? e.message : String(e)
        };
      }
    }
  }

  override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    this._recoveryContexts.push({
      incidentId: ctx.incidentId,
      recoveryRootRequestId: ctx.recoveryRootRequestId,
      attempt: ctx.attempt,
      maxAttempts: ctx.maxAttempts,
      recoveryKind: ctx.recoveryKind,
      recoveryData: ctx.recoveryData,
      partialText: ctx.partialText,
      streamId: ctx.streamId,
      createdAt: ctx.createdAt,
      lastBody: ctx.lastBody,
      lastClientTools: ctx.lastClientTools
    });
    if (this._recoveryShouldThrow) {
      throw new Error("onChatRecovery boom");
    }
    return this._recoveryOverride;
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  async getBranchesForTest(messageId: string): Promise<UIMessage[]> {
    return (await this.session.getBranches(messageId)) as UIMessage[];
  }

  async getActiveFibers(): Promise<Array<{ id: string; name: string }>> {
    return this.sql<{ id: string; name: string }>`
      SELECT run_id AS id, json_extract(input, '$.name') AS name FROM cf_agents_task_runs
      WHERE definition = '__cf_fiber' AND status IN ('pending', 'running')
    `;
  }

  /** Chat-turn Task runs that have not finished: live or interrupted turns. */
  async getUnfinishedChatTurnCountForTest(): Promise<number> {
    const rows = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM cf_agents_task_runs
      WHERE definition = ${Think.CHAT_FIBER_NAME}
        AND json_extract(metadata, '$.callback') IS NULL
        AND status IN ('pending', 'running')
    `;
    return rows[0]?.count ?? 0;
  }

  async getTurnCallCount(): Promise<number> {
    return this._turnCallCount;
  }

  /** The active channel id captured at each turn's `beforeTurn` (""=none). */
  async getCapturedTurnChannelsForTest(): Promise<string[]> {
    return this._capturedTurnChannels;
  }

  /** The assembled system prompt captured at each turn's `beforeTurn`. */
  async getCapturedTurnSystemsForTest(): Promise<string[]> {
    return this._capturedTurnSystems;
  }

  async getRecoveryContexts(): Promise<
    Array<{
      incidentId: string;
      recoveryRootRequestId: string;
      attempt: number;
      maxAttempts: number;
      recoveryKind: "retry" | "continue";
      recoveryData: unknown;
      partialText: string;
      streamId: string;
      createdAt: number;
      lastBody?: Record<string, unknown>;
      lastClientTools?: ClientToolSchema[];
    }>
  > {
    return this._recoveryContexts;
  }

  /** Capture the `onExhausted` context for assertions (instead of throwing). */
  async enableExhaustedCaptureForTest(
    maxAttempts: number,
    terminalMessage?: string
  ): Promise<void> {
    this._exhaustedContexts = [];
    this.chatRecovery = {
      maxAttempts,
      ...(terminalMessage ? { terminalMessage } : {}),
      onExhausted: (exhaustedCtx) => {
        this._exhaustedContexts.push(exhaustedCtx);
      }
    };
  }

  // Explicit serializable return shape (rather than `ChatRecoveryExhaustedContext[]`):
  // the context's `partialParts: MessagePart[]` is a deeply-generic AI SDK union
  // that the RPC stub-type machinery cannot instantiate (TS2589), which also
  // poisons sibling stub methods. `unknown[]` keeps the RPC type shallow; the
  // test only reads the scalar fields below.
  async getExhaustedContextsForTest(): Promise<
    Array<{
      incidentId: string;
      requestId: string;
      recoveryRootRequestId: string;
      attempt: number;
      maxAttempts: number;
      recoveryKind: "retry" | "continue";
      streamId: string;
      createdAt: number;
      partialText: string;
      partialParts: unknown[];
      reason: string;
      terminalMessage: string;
    }>
  > {
    return this._exhaustedContexts;
  }

  async getTurnBodies(): Promise<Array<Record<string, unknown> | undefined>> {
    return this._turnBodies;
  }

  async getTurnClientToolNames(): Promise<string[][]> {
    return this._turnClientToolNames;
  }

  async setRecoveryOverride(options: ChatRecoveryOptions): Promise<void> {
    this._recoveryOverride = options;
  }

  async setChatRecoveryConfigForTest(
    config: ChatRecoveryConfig
  ): Promise<void> {
    this.chatRecovery = config;
  }

  /** Configure recovery with a built-in `shouldKeepRecovering` predicate.
   *  Functions can't cross the RPC boundary, so this sets the predicate in-DO
   *  rather than accepting one through `setChatRecoveryConfigForTest`. */
  async setShouldKeepRecoveringForTest(keepRecovering: boolean): Promise<void> {
    this.chatRecovery = { shouldKeepRecovering: () => keepRecovering };
  }

  async getChatRecoveryIncidentsForTest(): Promise<unknown[]> {
    classStateOnlyForTest(this, "getChatRecoveryIncidentsForTest");
    const entries = await this.ctx.storage.list({
      prefix: "cf:chat-recovery:incident:"
    });
    return [...entries.values()];
  }

  /**
   * Simulate forward recovery progress by adding one assistant message to the
   * cached message list (what `_persistOrphanedStream` -> `_persistAssistantMessage`
   * does after a partial). Used to exercise the progress-aware attempt-budget
   * reset in `_beginChatRecoveryIncident`.
   */
  async addAssistantMessageForTest(id: string): Promise<void> {
    const self = this as unknown as {
      _cfTranscript: { messages: UIMessage[] };
    };
    self._cfTranscript.messages = [
      ...self._cfTranscript.messages,
      {
        id,
        role: "assistant",
        parts: [{ type: "text", text: "progress" }]
      }
    ];
  }

  /** Simulate recovery forward progress: advance the durable progress counter
   *  exactly as `_persistOrphanedStream` does when it materializes a non-empty
   *  partial. The recovery budget keys off this counter (not the live message
   *  count), so this is how a test marks "the turn advanced". */
  async bumpRecoveryProgressForTest(): Promise<void> {
    // One explicit credit — the same unit a flushed segment or a forwarded
    // child chunk adds to the derived marker.
    this._replyStreams.creditProgress();
  }

  /** The recovery progress marker as the engine would read it now. */
  async readProgressMarkerForTest(): Promise<number> {
    return this._replyStreams.progressMarker();
  }

  /** Simulate compaction collapsing the transcript by dropping all assistant
   *  messages from the live cache. Used to prove the recovery progress signal
   *  is compaction-immune (#1628). */
  async dropAssistantMessagesForTest(): Promise<void> {
    const self = this as unknown as {
      _cfTranscript: { messages: UIMessage[] };
    };
    self._cfTranscript.messages = self._cfTranscript.messages.filter(
      (m) => m.role !== "assistant"
    );
  }

  /**
   * Stream a couple of text chunks (throttled → buffered) then a settled tool
   * result, and report how many chunks are durably persisted (raw SQLite, no
   * flush) before vs. after the tool result. Proves a settled tool result is
   * flushed immediately rather than left in the in-memory buffer.
   */
  async probeToolResultDurabilityForTest(): Promise<{
    bufferedTextCount: number;
    afterToolOutputCount: number;
  }> {
    const self = this as unknown as {
      _replyStreams: {
        start(id: string): string;
        store(
          streamId: string,
          chunk: { type: string; [key: string]: unknown },
          chunkBody: string,
          state: { chunksSinceFlush: number; hasFlushedContent: boolean }
        ): number | undefined;
      };
    };
    const streamId = self._replyStreams.start("req-tool-durability");
    const state = { chunksSinceFlush: 0, hasFlushedContent: false };
    const store = async (chunk: {
      type: string;
      [key: string]: unknown;
    }): Promise<void> => {
      self._replyStreams.store(streamId, chunk, JSON.stringify(chunk), state);
    };
    const rawCount = (): number => {
      const rows = this.sql<{ count: number }>`
        SELECT COALESCE(MAX(seq_to), 0) as count FROM cf_agents_stream_blocks
        WHERE stream_id = ${streamId}
      `;
      return rows[0]?.count ?? 0;
    };

    await store({ type: "text-delta", id: "t", delta: "hello " });
    await store({ type: "text-delta", id: "t", delta: "there" });
    const bufferedTextCount = rawCount();
    await store({
      type: "tool-output-available",
      toolCallId: "tc1",
      output: { ok: true }
    });
    const afterToolOutputCount = rawCount();
    return { bufferedTextCount, afterToolOutputCount };
  }

  /**
   * Store text (the second chunk stays buffered) then a tool call, and
   * report how many chunks are in SQLite before and after the call.
   */
  async probeToolCallDurabilityForTest(): Promise<{
    beforeCall: number;
    afterCall: number;
  }> {
    const self = this as unknown as {
      _replyStreams: {
        start(id: string): string;
        store(
          streamId: string,
          chunk: { type: string; [key: string]: unknown },
          chunkBody: string,
          state: { chunksSinceFlush: number; hasFlushedContent: boolean }
        ): number | undefined;
      };
    };
    const streamId = self._replyStreams.start("req-tool-call-durability");
    const state = { chunksSinceFlush: 0, hasFlushedContent: false };
    const store = async (chunk: {
      type: string;
      [key: string]: unknown;
    }): Promise<void> => {
      self._replyStreams.store(streamId, chunk, JSON.stringify(chunk), state);
    };
    const rawCount = (): number =>
      this.sql<{ count: number }>`
        SELECT COALESCE(MAX(seq_to), 0) as count FROM cf_agents_stream_blocks
        WHERE stream_id = ${streamId}
      `[0]?.count ?? 0;

    await store({ type: "reasoning-delta", id: "r", delta: "Let me " });
    await store({ type: "reasoning-delta", id: "r", delta: "look." });
    const beforeCall = rawCount();
    await store({
      type: "tool-input-available",
      toolCallId: "tc1",
      toolName: "getWeather",
      input: { city: "Paris" }
    });
    return { beforeCall, afterCall: rawCount() };
  }

  /** Stream content (which durably flushes) then re-persist the same orphan,
   *  reading the recovery-progress counter at each step. Proves the production-
   *  time signal advances on new content but NOT on a reconnect/recovery
   *  re-persist (#1637 reconnect-immunity). */
  async probeProgressReconnectImmunityForTest(): Promise<{
    start: number;
    afterFlush: number;
    afterPersist: number;
  }> {
    const self = this as unknown as {
      _replyStreams: {
        start(id: string): string;
        store(
          streamId: string,
          chunk: { type: string; [key: string]: unknown },
          chunkBody: string,
          state: { chunksSinceFlush: number; hasFlushedContent: boolean }
        ): number | undefined;
      };
      _persistOrphanedStream(streamId: string): Promise<void>;
    };
    const read = async (): Promise<number> =>
      this._replyStreams.progressMarker();

    const start = await read();
    const streamId = self._replyStreams.start("req-progress-immunity");
    const state = { chunksSinceFlush: 0, hasFlushedContent: false };
    const store = async (chunk: {
      type: string;
      [key: string]: unknown;
    }): Promise<void> => {
      self._replyStreams.store(streamId, chunk, JSON.stringify(chunk), state);
    };

    await store({ type: "text-delta", id: "t", delta: "hello" });
    await store({
      type: "tool-input-available",
      toolCallId: "tc1",
      toolName: "x",
      input: {}
    });
    await store({
      type: "tool-output-available",
      toolCallId: "tc1",
      output: { ok: true }
    });
    const afterFlush = await read();

    // A recovery/reconnect persist of the same already-streamed content must
    // NOT be miscounted as new forward progress.
    await self._persistOrphanedStream(streamId);
    const afterPersist = await read();

    return { start, afterFlush, afterPersist };
  }

  /** Simulate a parent re-attach that forwards `chunks` of a child's stream by
   *  driving the real `_forwardAgentToolStream` over a synthetic child stream
   *  (each chunk closed normally). The in-memory throttle is reset first so this
   *  models a fresh post-restart isolate (where the first forwarded chunk always
   *  credits). Returns the durable recovery-progress counter before/after so a
   *  test can assert that forwarding child output credits the PARENT's progress
   *  marker (N9) — and that a SILENT child (chunks = 0) does NOT. */
  async forwardChildStreamProgressForTest(chunks: number): Promise<{
    start: number;
    after: number;
  }> {
    const self = agentToolsOf(this) as {
      _forwardAgentToolStream(
        stream: ReadableStream<{ body: string }>,
        parentToolCallId: string | undefined,
        runId: string,
        sequence: number
      ): Promise<number>;
    };
    const read = async (): Promise<number> =>
      this._replyStreams.progressMarker();
    const start = await read();
    const bodies = Array.from({ length: chunks }, (_, i) => ({
      body: `chunk-${i}`
    }));
    const stream = new ReadableStream<{ body: string }>({
      start(controller) {
        for (const b of bodies) controller.enqueue(b);
        controller.close();
      }
    });
    await self._forwardAgentToolStream(stream, undefined, "n9-probe-run", 1);
    const after = await read();
    return { start, after };
  }

  /** Seed a session that ends in a PARTIAL assistant message (the state a
   * deploy-interrupted turn leaves behind, which `continueLastTurn` replays). */
  async seedPartialAssistantTurnForTest(): Promise<void> {
    await this.addMessages([
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Say hello." }]
      }
    ]);
    await this.addMessages(
      [
        {
          id: "a1",
          role: "assistant",
          parts: [{ type: "text", text: "Sure, here is" }]
        }
      ],
      { parentId: "u1" }
    );
  }

  /** Run `continueLastTurn` and report each model call's prompt lines. */
  async runContinueAndReportPromptsForTest(): Promise<{
    status: string;
    prompts: string[][];
  }> {
    const result = await this.continueLastTurn();
    return { status: result.status, prompts: this._modelPromptsForTest };
  }

  /** Run `continueLastTurn` against a model that rejects assistant prefill. */
  async runContinueWithPrefillRejectingModelForTest(): Promise<{
    status: string;
    error?: string;
  }> {
    this._rejectPrefill = true;
    const result = await this.continueLastTurn();
    return {
      status: result.status,
      ...(result.error !== undefined ? { error: result.error } : {})
    };
  }

  getLastPromptRoleForTest(): string | undefined {
    return this._lastPromptRole;
  }

  /** Drive the internal terminal-status hook (what `_streamResult` calls). */
  async fireResponseHookForTest(result: {
    requestId: string;
    status: "completed" | "error" | "aborted";
    error?: string;
  }): Promise<void> {
    const self = this as unknown as {
      _fireResponseHook(r: unknown): Promise<void>;
    };
    await self._fireResponseHook({
      message: {
        id: `m-${result.requestId}`,
        role: "assistant",
        parts: [{ type: "text", text: "" }]
      },
      requestId: result.requestId,
      continuation: false,
      status: result.status,
      ...(result.error !== undefined ? { error: result.error } : {})
    });
  }

  /**
   * Drive a real chat request through the protocol dispatch that fails before
   * the stream starts (a `beforeTurn` throw stands in for a message
   * reconciliation or persistence failure). The recovery fiber must propagate
   * the error to the outer request handler.
   */
  async simulatePreStreamChatFailureForTest(input: {
    requestId: string;
    userText: string;
    error: string;
  }): Promise<void> {
    this._throwBeforeTurnMessage = input.error;
    const connection = { id: "c-prestream", send() {} };
    await dispatchChatMessageForTest(this, connection, {
      type: CHAT_MESSAGE_TYPES.USE_CHAT_REQUEST,
      id: input.requestId,
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: `u-${input.requestId}`,
              role: "user",
              parts: [{ type: "text", text: input.userText }]
            }
          ]
        })
      }
    });
  }

  /** What `onConnect` replays to a reconnecting client (no active stream). */
  async getIdleConnectMessagesForTest(): Promise<
    Array<Record<string, unknown>>
  > {
    const self = this as unknown as {
      _buildIdleConnectMessages(): Promise<Array<Record<string, unknown>>>;
    };
    return self._buildIdleConnectMessages();
  }

  /** The durable terminal record (#1645) the resume handshake replays. A
   *  failed turn persists this so a client that reconnects after the turn ended
   *  is surfaced the outcome (delivery itself is over the resume handshake). */
  async getPendingChatTerminalForTest(): Promise<{
    requestId: string;
    body: string;
  } | null> {
    return (
      (await this.ctx.storage.get<{ requestId: string; body: string }>(
        "cf:chat:last-terminal"
      )) ?? null
    );
  }

  async setRecoveryShouldThrowForTest(shouldThrow: boolean): Promise<void> {
    this._recoveryShouldThrow = shouldThrow;
  }

  async enableThrowingOnExhaustedForTest(
    maxAttempts: number,
    terminalMessage: string
  ): Promise<void> {
    this._onExhaustedCalls = 0;
    this.chatRecovery = {
      maxAttempts,
      terminalMessage,
      onExhausted: () => {
        this._onExhaustedCalls++;
        throw new Error("onExhausted boom");
      }
    };
  }

  async getOnExhaustedCallsForTest(): Promise<number> {
    return this._onExhaustedCalls;
  }

  async beginIncidentForTest(input: {
    requestId: string;
    recoveryRootRequestId?: string | null;
    latestUserMessageId?: string | null;
    recoveryKind: "retry" | "continue";
    nowMs?: number;
    /** Why the incident opens. Defaults to a stall, which counts nothing. */
    trigger?: "interrupted" | "stalled";
  }): Promise<{
    incidentId: string;
    attempt: number;
    exhausted: boolean;
    reason?: string;
    interruptedAttempts?: number;
  }> {
    const { trigger = "stalled", ...identity } = input;
    const engine = (
      this as unknown as { _chatRecoveryEngine(): unknown }
    )._chatRecoveryEngine() as {
      beginIncident(
        i: typeof identity & { trigger: "interrupted" | "stalled" }
      ): Promise<{
        incident: {
          incidentId: string;
          attempt: number;
          reason?: string;
          interruptedAttempts?: number;
        };
        exhausted: boolean;
      }>;
    };
    const { incident, exhausted } = await engine.beginIncident({
      ...identity,
      trigger
    });
    return {
      incidentId: incident.incidentId,
      attempt: incident.attempt,
      exhausted,
      reason: incident.reason,
      interruptedAttempts: incident.interruptedAttempts
    };
  }

  /** Push an incident's `lastAttemptAt` back so a subsequent real-time recovery
   *  isn't collapsed by alarm-debounce (#1637) — lets flow tests simulate
   *  genuinely-separate interruptions without real delays. */
  async ageIncidentForTest(incidentId: string, ms: number): Promise<void> {
    const key = `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`;
    const inc = await this.ctx.storage.get<{ lastAttemptAt: number }>(key);
    if (!inc) return;
    inc.lastAttemptAt -= ms;
    await this.ctx.storage.put(key, inc);
  }

  async updateIncidentForTest(
    incidentId: string,
    status: string,
    reason?: string
  ): Promise<void> {
    await (
      (
        this as unknown as { _chatRecoveryEngine(): unknown }
      )._chatRecoveryEngine() as {
        updateIncident(
          id: string,
          status: string,
          reason?: string
        ): Promise<void>;
      }
    ).updateIncident(incidentId, status, reason);
  }

  async seedIncidentForTest(incident: {
    incidentId: string;
    requestId: string;
    recoveryKind: "retry" | "continue";
    attempt: number;
    maxAttempts: number;
    status: string;
    firstSeenAt: number;
    lastAttemptAt: number;
    lastProgressAt?: number;
    progress?: number;
    workBaseline?: number;
    interruptedAttempts?: number;
    replyRemoved?: boolean;
  }): Promise<void> {
    classStateOnlyForTest(this, "seedIncidentForTest");
    await this.ctx.storage.put(
      `cf:chat-recovery:incident:${encodeURIComponent(incident.incidentId)}`,
      incident
    );
  }

  /**
   * Leave the entry an attempt writes before its isolate dies: an
   * `attemptsInFlight` entry from an isolate that no longer exists (#2613). A
   * test isolate never dies, so this is how a test reproduces a real reset.
   */
  async simulateDeadAttemptForTest(incidentId: string): Promise<void> {
    const key = `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`;
    const incident = await this.ctx.storage.get<Record<string, unknown>>(key);
    if (!incident) throw new Error(`No recovery incident ${incidentId}`);
    await this.ctx.storage.put(key, {
      ...incident,
      attemptsInFlight: [
        { isolate: `dead-${crypto.randomUUID()}`, token: crypto.randomUUID() }
      ]
    });
  }

  /**
   * #1626: directly exercise the exhausted branch of `_routeStreamInterruption`.
   * Seeds an incident at the budget edge (attempt = maxAttempts, aged past the
   * 30s debounce), then routes one more stall. The route must advance the
   * incident past the budget and deliver the SAME terminal UX as deploy-recovery
   * exhaustion (fires `onExhausted`, marks the incident `exhausted`, broadcasts
   * the configured `terminalMessage`) — NOT leak the raw stall error.
   *
   * Driven at the seam (not via the full watchdog/continuation machinery, which
   * the recover unit test + e2e already cover) so the exhaustion assertion is
   * deterministic and free of turn-queue/generation timing.
   */
  async testStallRouteExhaustion(
    maxAttempts: number,
    terminalMessage: string
  ): Promise<{
    outcome: string;
    exhaustedContexts: number;
    exhaustedReason: string | undefined;
    incidentStatus: string | undefined;
    terminalBroadcast: string | undefined;
  }> {
    const captured: ChatRecoveryExhaustedContext[] = [];
    this.chatRecovery = {
      maxAttempts,
      terminalMessage,
      onExhausted: (ctx) => {
        captured.push(ctx);
      }
    };
    // A user message must be the latest leaf so `latestUserMessageId` resolves
    // to the same identity the route computes.
    const userId = `user-${crypto.randomUUID()}`;
    const self = this as unknown as {
      _cfTranscript: { messages: UIMessage[] };
    };
    self._cfTranscript.messages = [
      ...self._cfTranscript.messages,
      { id: userId, role: "user", parts: [{ type: "text", text: "hi" }] }
    ];
    const requestId = `stall-exhaust-${crypto.randomUUID()}`;
    // Open the incident at attempt = maxAttempts, then age it past the debounce
    // so the route's begin advances to maxAttempts + 1 → exhausted.
    const begun = await this.beginIncidentForTest({
      requestId,
      recoveryRootRequestId: requestId,
      latestUserMessageId: userId,
      recoveryKind: "continue"
    });
    for (let i = begun.attempt; i < maxAttempts; i++) {
      await this.ageIncidentForTest(begun.incidentId, 60_000);
      await this.beginIncidentForTest({
        requestId,
        recoveryRootRequestId: requestId,
        latestUserMessageId: userId,
        recoveryKind: "continue"
      });
    }
    await this.ageIncidentForTest(begun.incidentId, 60_000);

    let terminalBroadcast: string | undefined;
    const frames = (
      this as unknown as {
        _frames: {
          broadcast(m: {
            body?: string;
            error?: boolean;
            done?: boolean;
          }): void;
        };
      }
    )._frames;
    const realBroadcast = frames.broadcast.bind(frames);
    frames.broadcast = (m) => {
      if (m.error && m.done) terminalBroadcast = m.body;
      realBroadcast(m);
    };

    let outcome: string;
    try {
      outcome = await (
        this as unknown as {
          _routeStreamInterruption(i: {
            requestId: string;
            streamId: string;
            partialParts: unknown[];
            error: unknown;
            onPartialDropped: () => void;
            persistPartial: () => Promise<string | undefined>;
          }): Promise<string>;
        }
      )._routeStreamInterruption({
        requestId,
        streamId: "stall-stream",
        partialParts: [],
        error: new Error("stream stalled"),
        onPartialDropped: () => {},
        persistPartial: async () => undefined
      });
    } finally {
      frames.broadcast = realBroadcast;
    }

    const incidents = await this.ctx.storage.list<{ status: string }>({
      prefix: "cf:chat-recovery:incident:"
    });
    return {
      outcome,
      exhaustedContexts: captured.length,
      exhaustedReason: captured[0]?.reason,
      incidentStatus: [...incidents.values()][0]?.status,
      terminalBroadcast
    };
  }

  /**
   * Make a recovery attempt throw (the catch path of `_chatRecoveryContinue`
   * / `_chatRecoveryRetry`) and report the outcome.
   *
   * - A non-transient (application) throw must terminalize (fire `onExhausted`
   *   + broadcast the terminal banner, seal the incident `exhausted`) and NOT
   *   re-throw — so `Agent._executeScheduleCallback` doesn't swallow it and
   *   delete the one-shot row with no terminal UX.
   * - A PLATFORM TRANSIENT (deploy code-update reset / script supersede,
   *   "Network connection lost.", a `retryable`-flagged error — bare or
   *   wrapped like `SqlError`) must re-throw (so the platform re-runs recovery
   *   once healthy) and NOT terminalize (#1730). The recovered submission must
   *   stay `running` so the deferred re-run picks it up instead of skipping
   *   with `submission_not_running`.
   *
   * `errorShape` controls how `errorMessage` is thrown:
   *   - "plain" (default): `new Error(errorMessage)`
   *   - "sql-wrapped": the `SqlError` shape — message prefixed with
   *     "SQL query failed: ", original error only in `cause`, no flag
   *   - "retryable": `retryable: true` set on the error object
   *
   * `seedRunningSubmission` inserts a `running` durable submission keyed by
   * the incident's requestId and passes it as `recoveredRequestId`, so tests
   * can assert what the handler does to it on each branch.
   */
  async testRecoveryCallbackError(input: {
    errorMessage: string;
    errorShape?: "plain" | "sql-wrapped" | "retryable";
    seedRunningSubmission?: boolean;
    maxAttempts?: number;
    terminalMessage?: string;
    seedMessengerDelivery?: boolean;
  }): Promise<{
    threw: boolean;
    exhaustedContexts: number;
    exhaustedReason: string | undefined;
    terminalBroadcast: string | undefined;
    incidentStatus: string | undefined;
    submissionStatus: string | null;
    messengerOutcome?: string | null;
  }> {
    const maxAttempts = input.maxAttempts ?? 5;
    const terminalMessage =
      input.terminalMessage ?? "Conversation interrupted.";
    const captured: ChatRecoveryExhaustedContext[] = [];
    this.chatRecovery = {
      maxAttempts,
      terminalMessage,
      onExhausted: (ctx) => {
        captured.push(ctx);
      }
    };

    const requestId = `recovery-error-${crypto.randomUUID()}`;
    const begun = await this.beginIncidentForTest({
      requestId,
      recoveryRootRequestId: requestId,
      latestUserMessageId: null,
      recoveryKind: "continue"
    });

    if (input.seedRunningSubmission) {
      const now = Date.now();
      await seedSubmissionForTest(this, this.ctx.storage, {
        submissionId: requestId,
        status: "running",
        messages: [],
        progress: { messagesAppliedAt: now },
        createdAt: now,
        startedAt: now
      });
    }

    const messengerReply = recoveredReplyId(begun.incidentId);
    if (input.seedMessengerDelivery) {
      await sendDelivery(this.tasks, RECOVERED_REPLY_SINK, messengerReply, {
        messengerId: "fake",
        threadId: "fake:thread",
        partialText: ""
      });
    }

    let terminalBroadcast: string | undefined;
    const frames = (
      this as unknown as {
        _frames: {
          broadcast(m: {
            body?: string;
            error?: boolean;
            done?: boolean;
          }): void;
        };
      }
    )._frames;
    const realBroadcast = frames.broadcast.bind(frames);
    frames.broadcast = (m) => {
      if (m.error && m.done) terminalBroadcast = m.body;
      realBroadcast(m);
    };

    const error =
      input.errorShape === "sql-wrapped"
        ? new Error(`SQL query failed: ${input.errorMessage}`, {
            cause: new Error(input.errorMessage)
          })
        : new Error(input.errorMessage);
    if (input.errorShape === "retryable") {
      (error as unknown as { retryable: boolean }).retryable = true;
    }

    let threw = false;
    try {
      await this._runThrowingRecoveryAttemptForTest(
        {
          incidentId: begun.incidentId,
          originalRequestId: requestId,
          ...(input.seedRunningSubmission
            ? { recoveredRequestId: requestId }
            : {})
        },
        error
      );
    } catch {
      threw = true;
    } finally {
      frames.broadcast = realBroadcast;
    }

    const incidents = await this.ctx.storage.list<{ status: string }>({
      prefix: "cf:chat-recovery:incident:"
    });
    const seeded = input.seedRunningSubmission
      ? this.tasks.peek(requestId)
      : undefined;
    const submissionRows = seeded
      ? [{ status: submissionStatusOf(seeded) }]
      : [];
    return {
      threw,
      exhaustedContexts: captured.length,
      exhaustedReason: captured[0]?.reason,
      terminalBroadcast,
      incidentStatus: [...incidents.values()][0]?.status,
      submissionStatus: submissionRows[0]?.status ?? null,
      ...(input.seedMessengerDelivery && {
        messengerOutcome: await new Promise((resolve) =>
          setTimeout(resolve, 50)
        ).then(
          async () =>
            this.tasks.checkpointOf<string>(messengerReply, "outcome") ?? null
        )
      })
    };
  }

  /**
   * #1730 layer 3: drive the give-up path while the durable terminal write
   * (`_recordTerminalChatStatus`) rejects with a platform transient — the
   * exact window a give-up tends to run in. The FIRST give-up must re-throw
   * (so the one-shot row is preserved) and must NOT seal the incident
   * `exhausted` (a half-seal would make the deferred re-run a no-op and drop
   * the durable terminal record). The SECOND give-up (the deferred re-run on
   * a healthy isolate) must terminalize fully: banner + sealed incident.
   */
  async testGiveUpSealTransientDefer(input: {
    transientMessage: string;
    terminalMessage?: string;
  }): Promise<{
    firstThrew: boolean;
    incidentStatusAfterFirst: string | undefined;
    secondThrew: boolean;
    incidentStatusAfterSecond: string | undefined;
    terminalBroadcast: string | undefined;
    exhaustedReasons: string[];
  }> {
    const terminalMessage =
      input.terminalMessage ?? "Conversation interrupted.";
    const captured: ChatRecoveryExhaustedContext[] = [];
    this.chatRecovery = {
      maxAttempts: 5,
      terminalMessage,
      onExhausted: (ctx) => {
        captured.push(ctx);
      }
    };

    const requestId = `seal-transient-${crypto.randomUUID()}`;
    const begun = await this.beginIncidentForTest({
      requestId,
      recoveryRootRequestId: requestId,
      latestUserMessageId: null,
      recoveryKind: "continue"
    });

    let terminalBroadcast: string | undefined;
    const self = this as unknown as {
      _frames: {
        broadcast(m: { body?: string; error?: boolean; done?: boolean }): void;
      };
      _recordTerminalChatStatus(
        status: string,
        requestId: string,
        body: string
      ): Promise<void>;
    };
    const realBroadcast = self._frames.broadcast.bind(self._frames);
    self._frames.broadcast = (m) => {
      if (m.error && m.done) terminalBroadcast = m.body;
      realBroadcast(m);
    };
    const realRecordTerminal = self._recordTerminalChatStatus.bind(this);
    let failTerminalWriteOnce = true;
    self._recordTerminalChatStatus = async (status, reqId, body) => {
      if (failTerminalWriteOnce) {
        failTerminalWriteOnce = false;
        throw new Error(`SQL query failed: ${input.transientMessage}`, {
          cause: new Error(input.transientMessage)
        });
      }
      await realRecordTerminal(status, reqId, body);
    };

    const data = { incidentId: begun.incidentId, originalRequestId: requestId };
    const appError = new Error("model rejected the continuation");

    const readIncidentStatus = async (): Promise<string | undefined> => {
      const incidents = await this.ctx.storage.list<{ status: string }>({
        prefix: "cf:chat-recovery:incident:"
      });
      return [...incidents.values()][0]?.status;
    };

    let firstThrew = false;
    try {
      await this._runThrowingRecoveryAttemptForTest(data, appError);
    } catch {
      firstThrew = true;
    }
    const incidentStatusAfterFirst = await readIncidentStatus();

    let secondThrew = false;
    try {
      await this._runThrowingRecoveryAttemptForTest(data, appError);
    } catch {
      secondThrew = true;
    } finally {
      self._frames.broadcast = realBroadcast;
      self._recordTerminalChatStatus = realRecordTerminal;
    }
    const incidentStatusAfterSecond = await readIncidentStatus();

    return {
      firstThrew,
      incidentStatusAfterFirst,
      secondThrew,
      incidentStatusAfterSecond,
      terminalBroadcast,
      exhaustedReasons: captured.map((c) => c.reason)
    };
  }

  async setStashData(data: unknown): Promise<void> {
    this._stashData = data;
  }

  async getStashResult(): Promise<{
    success: boolean;
    error?: string;
  } | null> {
    return this._stashResult;
  }

  async getLatestStreamSnapshot(): Promise<{
    requestId: string;
    status: "streaming" | "completed" | "error";
    chunkCount: number;
    text: string;
  } | null> {
    const stream = this._replyStreams.getAllStreamMetadata()[0] ?? null;
    if (!stream) return null;

    // Use ReplyStreams.getStreamChunks so packed segment rows are unpacked
    // into individual chunk bodies (matching production replay/reconstruction).
    const chunks = (
      this as unknown as {
        _replyStreams: {
          getStreamChunks(id: string): Array<{ body: string }>;
        };
      }
    )._replyStreams.getStreamChunks(stream.id);

    const text = chunks
      .map((chunk) => {
        try {
          const parsed = JSON.parse(chunk.body) as {
            type?: string;
            delta?: string;
          };
          return parsed.type === "text-delta" ? (parsed.delta ?? "") : "";
        } catch {
          return "";
        }
      })
      .join("");

    return {
      requestId: stream.request_id,
      status: stream.status as "streaming" | "completed" | "error",
      chunkCount: chunks.length,
      text
    };
  }

  async testSaveMessages(text: string): Promise<SaveMessagesResult> {
    return this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text }]
      }
    ]);
  }

  /** Drive a programmatic turn via the unified `runTurn` (wait mode) API. */
  async testRunTurnWait(
    text: string,
    options?: { channel?: string }
  ): Promise<{ status: string; continuation: boolean }> {
    const result = await this.runTurn({
      input: text,
      ...(options?.channel !== undefined && { channel: options.channel })
    });
    return { status: result.status, continuation: result.continuation };
  }

  async testContinueLastTurn(): Promise<SaveMessagesResult> {
    return this.continueLastTurn();
  }

  async runRecoveryRetryForTest(options?: {
    targetUserId?: string;
    lastBody?: Record<string, unknown>;
  }): Promise<void> {
    await this._chatRecoveryRetryDetached(options);
  }

  async runRecoveryContinueForTest(options?: {
    targetAssistantId?: string;
    originMessageIds?: string[];
  }): Promise<void> {
    await this._chatRecoveryContinueDetached(options);
  }

  async runScheduledRecoveryRetryForTest(): Promise<void> {
    await runRecoveryWorkForTest(this, "_chatRecoveryRetry");
  }

  /**
   * Look up origin ids for the recovery successor from inside an open recovery
   * scope, and for an unrelated request concurrently from outside it (#2280).
   */
  async probeRecoveryOriginScopeForTest(ids: string[]): Promise<{
    successor: string[] | undefined;
    unrelated: string[] | undefined;
  }> {
    const self = this as unknown as {
      _chatRecoveryEngine(): {
        runInAttemptScope<R>(
          attempt: { originMessageIds: string[] },
          fn: () => Promise<R>
        ): Promise<R>;
      };
      _frames: { originIds(requestId: string): string[] | undefined };
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scoped = self
      ._chatRecoveryEngine()
      .runInAttemptScope({ originMessageIds: ids }, async () => {
        await gate;
        return self._frames.originIds("successor");
      });
    const unrelated = self._frames.originIds("unrelated");
    release();
    return { successor: await scoped, unrelated };
  }

  async runScheduledRecoveryContinueForTest(): Promise<void> {
    await runRecoveryWorkForTest(this, "_chatRecoveryContinue");
  }

  /**
   * Leave the request context the way an earlier release did: the
   * `think_config` keys `lastClientTools` and `lastBody`, and no session
   * value. Reset the isolate next, so the start reads them as after an
   * upgrade.
   */
  async seedLegacyRequestContextForTest(
    lastClientTools: string,
    lastBody: string
  ): Promise<void> {
    const config = (
      this as unknown as {
        _cfConfig: { set(key: string, value: string): void };
      }
    )._cfConfig;
    config.set("lastClientTools", lastClientTools);
    config.set("lastBody", lastBody);
    await this.sessions
      .session(this.session.sessionId)
      .internal_setConfig("transcript:chat:request", null);
  }

  /** Reset this agent's isolate, as an eviction does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /** What this isolate holds, what is stored, and whether the old keys are left. */
  async requestContextStateForTest(): Promise<{
    clientTools: string[] | null;
    body: string | null;
    stored: string | null;
    legacyLeft: boolean;
  }> {
    await (this as unknown as { _requestContextCarried?: Promise<void> })
      ._requestContextCarried;
    const internals = this as unknown as {
      _cfConfig: { get(key: string): string | undefined };
      _turns: {
        lastClientTools?: ClientToolSchema[];
        lastBody?: Record<string, unknown>;
      };
    };
    return {
      clientTools:
        internals._turns.lastClientTools?.map((tool) => tool.name) ?? null,
      body: JSON.stringify(internals._turns.lastBody ?? null),
      stored: await this.sessions
        .session(this.session.sessionId)
        .internal_config("transcript:chat:request"),
      legacyLeft:
        internals._cfConfig.get("lastClientTools") !== undefined ||
        internals._cfConfig.get("lastBody") !== undefined
    };
  }

  async setRequestContextForTest(
    body?: Record<string, unknown>,
    clientTools?: ClientToolSchema[]
  ): Promise<void> {
    const internals = (
      this as unknown as {
        _turns: {
          lastBody?: Record<string, unknown>;
          lastClientTools?: ClientToolSchema[];
        };
      }
    )._turns;
    internals.lastBody = body;
    internals.lastClientTools = clientTools;
  }

  /**
   * Simulate the durable state a HITL turn leaves before a Durable Object
   * restart: the client tools are stored as the session's request-context
   * value (where `_restoreRequestContext()` reads them), while the IN-MEMORY cache is
   * cleared to mimic a fresh wake whose onStart has not run yet. Used to
   * exercise the hibernation ordering guard in `_beginChatRecoveryIncident`.
   */
  async seedDurableClientToolsForTest(
    clientTools: ClientToolSchema[]
  ): Promise<void> {
    await this.sessions
      .session(this.session.sessionId)
      .internal_setConfig(
        "transcript:chat:request",
        JSON.stringify({ clientTools })
      );
    await this.clearInMemoryClientToolsForTest();
  }

  /** Clear the in-memory client-tool cache (without touching the stored
   *  session value) to simulate a fresh post-hibernation wake whose
   *  `_restoreRequestContext()` has not run yet. */
  async clearInMemoryClientToolsForTest(): Promise<void> {
    const internals = this as unknown as {
      _turns: { lastClientTools?: ClientToolSchema[] };
      _requestContextLoaded: boolean;
    };
    internals._turns.lastClientTools = undefined;
    internals._requestContextLoaded = false;
  }

  async insertInterruptedStream(
    streamId: string,
    requestId: string,
    chunks: Array<{ body: string; index: number }>,
    status: "streaming" | "completed" | "error" = "streaming",
    options: { parentMessageId?: string; restore?: boolean } = {}
  ): Promise<void> {
    const now = Date.now();
    const state = status === "error" ? "errored" : status;
    const closedAt = state === "streaming" ? null : now;
    const metadata = {
      cfChat: 1,
      ...(options.parentMessageId !== undefined && {
        parentMessageId: options.parentMessageId
      })
    };
    this.sql`
      INSERT INTO cf_agents_streams
        (stream_id, state, tag, metadata, chunk_count, created_at, updated_at, closed_at)
      VALUES (${streamId}, ${state}, ${requestId}, ${JSON.stringify(metadata)},
              ${chunks.length}, ${now}, ${now}, ${closedAt})
    `;
    if (chunks.length > 0) {
      const body = chunks.map((c) => JSON.stringify(c.body)).join(",");
      this.sql`
        INSERT INTO cf_agents_stream_blocks
          (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
        VALUES (${streamId}, 0, ${chunks[0].index}, ${chunks[chunks.length - 1].index + 1},
                ${body}, ${now}, ${now})
      `;
    }
    // What startup does after a restart: pick the streaming row back up as
    // the active stream, so recovery persists its partial.
    if (options.restore) this["_replyStreams"].restore();
  }

  /**
   * What a tab that reconnects does to a stream a reset left with no
   * producer, when its resume request is acknowledged before the interrupted
   * turn's recovery has run: the stream is replayed, closed and stored.
   */
  async acknowledgeResumeForTest(requestId: string): Promise<boolean> {
    const self = this as unknown as {
      _replyStreams: {
        replayChunks(
          connection: { id: string; send(message: string): void },
          requestId: string
        ): string | null;
      };
      _persistOrphanedStream(streamId: string): Promise<void>;
    };
    const orphaned = self._replyStreams.replayChunks(
      { id: "tab-after-reset", send: () => {} },
      requestId
    );
    if (orphaned) await self._persistOrphanedStream(orphaned);
    return orphaned !== null;
  }

  async getScheduledChatRecoveryCountForTest(
    callback = "_chatRecoveryContinue"
  ): Promise<number> {
    return recoveryWorkCountForTest(this, callback);
  }

  /** Insert a stream-metadata row aged `ageMs` in the past (for cleanup tests). */
  async insertAgedStreamForTest(
    streamId: string,
    requestId: string,
    status: "streaming" | "completed" | "error",
    ageMs: number
  ): Promise<void> {
    const createdAt = Date.now() - ageMs;
    const completedAt = status === "streaming" ? null : createdAt + 1000;
    const state = status === "error" ? "errored" : status;
    this.sql`
      INSERT INTO cf_agents_streams
        (stream_id, state, tag, metadata, chunk_count, created_at, updated_at, closed_at)
      VALUES (${streamId}, ${state}, ${requestId}, ${JSON.stringify({ cfChat: 1 })},
              0, ${createdAt}, ${completedAt ?? createdAt}, ${completedAt})
    `;
  }

  /** Status of a single stream row, or null if absent. */
  async getStreamStatusForTest(streamId: string): Promise<string | null> {
    return this._replyStreams.getStreamMetadata(streamId)?.status ?? null;
  }

  /** Append a chunk to a stream dated `ageMs` in the past (last-activity sweep). */
  async insertStreamChunkForTest(
    streamId: string,
    ageMs: number
  ): Promise<void> {
    this.streams
      .__DO_NOT_USE_WILL_BREAK__sync()
      .importChunk(streamId, '{"type":"text"}', Date.now() - ageMs);
  }

  /** Start a reply's stream (without ever finishing it). */
  async startStreamForTest(requestId: string): Promise<string> {
    return this["_replyStreams"].start(requestId);
  }

  /** Reclaim leftover streams now, as the next stream start does. */
  async runStreamCleanupForTest(nowMs?: number): Promise<number> {
    return this._replyStreams.reclaim(nowMs);
  }

  /** Complete a reply's stream (mirrors a real turn end). */
  async completeStreamForTest(streamId: string): Promise<void> {
    this["_replyStreams"].complete(streamId);
  }

  /**
   * Leave an interrupted turn: a chat turn (`CHAT_FIBER_NAME:<requestId>`)
   * as a chat-turn Task run, anything else as a fiber row.
   */
  async insertInterruptedFiber(
    name: string,
    snapshot?: unknown
  ): Promise<void> {
    await insertInterruptedTurnForTest(this, name, snapshot);
  }

  async triggerFiberRecovery(): Promise<{
    scheduledContinueCount: number;
    scheduledRetryCount: number;
  }> {
    await recoverInterruptedTurnsForTest(this);
    // Read recovery state synchronously inside the same invocation: an
    // immediate alarm may consume it after this RPC releases the object.
    return {
      scheduledContinueCount: recoveryWorkCountForTest(
        this,
        "_chatRecoveryContinue"
      ),
      scheduledRetryCount: recoveryWorkCountForTest(this, "_chatRecoveryRetry")
    };
  }

  /**
   * {@link triggerFiberRecovery}, with the wake of the attempt the recovery
   * schedules held a day out until it is counted: that attempt has no
   * backoff, so the agent's own alarm could otherwise run it at one of the
   * recovery's awaits, before the count. The test runs it afterwards
   * (`runScheduledRecoveryContinueForTest` moves the wake back).
   */
  async triggerFiberRecoveryHeldForTest(): Promise<{
    scheduledContinueCount: number;
    scheduledRetryCount: number;
  }> {
    holdRecoveryWakesForTest(this);
    try {
      return await this.triggerFiberRecovery();
    } finally {
      releaseRecoveryWakeHoldForTest(this);
    }
  }

  async triggerFiberRecoveryWithTransportForTest(
    callback: string
  ): Promise<{ tasks: number; schedules: number }> {
    // The attempt the recovery schedules has no backoff: its wake is held
    // until it is counted, so the agent's own alarm does not run it first
    // (as in `triggerFiberRecoveryHeldForTest`). The test runs it after.
    holdRecoveryWakesForTest(this);
    try {
      await recoverInterruptedTurnsForTest(this);
      return recoveryTransportCountsForTest(this, callback);
    } finally {
      releaseRecoveryWakeHoldForTest(this);
    }
  }

  /** Leave a chat turn's fiber row, as a version before Tasks did. */
  insertLegacyChatFiberForTest(requestId: string, snapshot?: unknown): void {
    createLegacyFiberTableForTest(this.ctx.storage);

    this.sql`
      INSERT INTO cf_agents_runs (id, name, snapshot, created_at)
      VALUES (${`fiber-${crypto.randomUUID()}`},
              ${`${Think.CHAT_FIBER_NAME}:${requestId}`},
              ${snapshot ? JSON.stringify(snapshot) : null}, ${Date.now()})
    `;
  }

  async persistTestMessage(msg: UIMessage): Promise<void> {
    await this.session.appendMessage(msg);
  }

  async hasPendingInteractionForTest(): Promise<boolean> {
    return this.hasPendingInteraction();
  }

  /**
   * Store a reply whose stream was cut off, the way `_streamResult` and the
   * orphan path store one: with the tool calls it left unanswered settled.
   */
  async persistCutOffReplyForTest(msg: UIMessage): Promise<void> {
    await this.session.appendMessage(
      (
        this as unknown as {
          _settleInterruptedReply(message: UIMessage): UIMessage;
        }
      )._settleInterruptedReply(msg)
    );
  }

  /**
   * Seed an in-flight (not-yet-completed) `cf_agent_tool_child_runs` row, as if
   * this facet were running as an agent-tool child whose turn was interrupted
   * before completing. Used to assert the recovery continuation re-binds the
   * row's `request_id` so the parent's re-attach tail keeps attributing frames.
   */
  async seedAgentToolChildRunForTest(
    runId: string,
    requestId: string,
    startedAt: number = Date.now()
  ): Promise<void> {
    this["_agentToolRuns"].store.ensure();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, request_id, status, started_at)
      VALUES (${runId}, ${requestId}, 'running', ${startedAt})
    `;
  }

  /**
   * Seed a SETTLED (terminal) child-run row — `completed` with `completed_at`
   * set — to assert the rebind is a no-op for already-finished runs.
   */
  async seedSettledAgentToolChildRunForTest(
    runId: string,
    requestId: string
  ): Promise<void> {
    this["_agentToolRuns"].store.ensure();
    const now = Date.now();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, status, started_at, completed_at)
      VALUES (${runId}, ${requestId}, 'completed', ${now}, ${now})
    `;
  }

  /** Directly invoke the rebind helper (bypassing the full recovery flow). */
  async rebindAgentToolChildRunRequestIdForTest(
    requestId: string,
    rootRequestId: string
  ): Promise<void> {
    this["_agentToolRuns"].rebind(requestId, rootRequestId);
  }

  /**
   * Seed a chat-turn fiber row for `requestId` (settled when `completed`) and
   * report whether the recoverable-turn checks count it as recovery evidence.
   */
  async chatTurnFiberEvidenceForTest(
    requestId: string,
    completed: boolean
  ): Promise<{ recoverable: boolean; freshEvidence: boolean }> {
    const now = Date.now();
    // A chat turn an older release ran as a fiber, carried forward as a
    // fiber run (settled when `completed`).
    this.sql`
      INSERT INTO cf_agents_task_runs
        (run_id, definition, input, status, retain, attempt, generation,
         next_at, cancel_requested, created_at, updated_at, settled_at,
         notified)
      VALUES (
        ${`fiber-${crypto.randomUUID()}`}, '__cf_fiber',
        ${JSON.stringify({ name: `${(this.constructor as typeof Think).CHAT_FIBER_NAME}:${requestId}` })},
        ${completed ? "completed" : "running"}, 0, 1,
        ${completed ? null : "imported"}, ${completed ? null : now + 60_000},
        0, ${now}, ${now}, ${completed ? now : null},
        ${completed ? "completed" : null}
      )
    `;
    const self = this as unknown as {
      _hasRecoverableChatTurn(requestId: string): boolean;
      _hasFreshRecoverableSubmissionEvidence(row: {
        request_id: string;
      }): boolean;
    };
    return {
      recoverable: self._hasRecoverableChatTurn(requestId),
      freshEvidence: self._hasFreshRecoverableSubmissionEvidence({
        request_id: requestId
      })
    };
  }

  /**
   * Seed an in-flight child-run row in a table created by an older release
   * (no `event_delivery` column), with this isolate's ensure not yet run — a
   * fresh isolate after upgrade whose first child-run access is recovery.
   */
  async seedLegacyAgentToolChildRunForTest(
    runId: string,
    requestId: string
  ): Promise<void> {
    this.sql`
      CREATE TABLE cf_agent_tool_child_runs (
        run_id TEXT PRIMARY KEY,
        request_id TEXT,
        stream_id TEXT,
        status TEXT NOT NULL,
        summary TEXT,
        error_message TEXT,
        started_at INTEGER NOT NULL,
        completed_at INTEGER
      )
    `;
    this.sql`
      INSERT INTO cf_agent_tool_child_runs (run_id, request_id, status, started_at)
      VALUES (${runId}, ${requestId}, 'running', ${Date.now()})
    `;
  }

  /**
   * Seed an in-flight `eventDelivery: "terminal"` child-run row, rebind it the
   * way a recovered turn does, then finalize it the way a settled recovered
   * turn does. Returns whether the run is still in the terminal-only set.
   */
  async terminalOnlyRunAfterRecoveredTurnForTest(
    runId: string,
    requestId: string
  ): Promise<{ afterRebind: boolean; afterFinalize: boolean }> {
    const runs = this["_agentToolRuns"];
    runs.store.ensure();
    this.sql`
      INSERT INTO cf_agent_tool_child_runs
        (run_id, request_id, status, started_at, event_delivery)
      VALUES (${runId}, 'old-req', 'running', ${Date.now()}, 'terminal')
    `;
    runs.rebind(requestId, "old-req");
    const afterRebind = runs.terminalOnlyRuns.has(runId);
    runs.closeTailers(runId);
    return {
      afterRebind,
      afterFinalize: runs.terminalOnlyRuns.has(runId)
    };
  }

  /** Whether this facet has a `cf_agent_tool_child_runs` table at all. */
  async hasAgentToolChildRunTableForTest(): Promise<boolean> {
    const rows = this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM sqlite_master
      WHERE type = 'table' AND name = 'cf_agent_tool_child_runs'
    `;
    return (rows[0]?.n ?? 0) > 0;
  }

  /** The `request_id` currently bound to an agent-tool child run row. */
  async getAgentToolChildRunRequestIdForTest(
    runId: string
  ): Promise<string | null> {
    const rows = this.sql<{ request_id: string | null }>`
      SELECT request_id FROM cf_agent_tool_child_runs WHERE run_id = ${runId}
    `;
    return rows[0]?.request_id ?? null;
  }

  /** Resolve which agent-tool run a request id is attributed to (frame routing). */
  async resolveAgentToolRunForRequestForTest(
    requestId: string
  ): Promise<string | null> {
    return this["_agentToolRuns"].runForRequest(requestId);
  }

  /**
   * Seed the in-flight reply (`ChatTurns.liveReply`) with `parts` (or clear
   * it with `null`), simulating a mid-stream turn whose partial hasn't been
   * persisted to `this.messages` yet — e.g. a parallel tool batch where a
   * client-tool `input-available` part has streamed but the end-of-stream
   * persist hasn't run. Lets tests exercise `hasPendingInteraction`'s
   * accumulator scan in isolation.
   */
  async setStreamingAssistantForTest(
    parts: UIMessage["parts"] | null
  ): Promise<void> {
    this["_turns"].liveReply =
      parts === null
        ? null
        : new LiveReply(
            "streaming-request",
            new StreamAccumulator({
              messageId: "streaming-assistant",
              existingParts: parts
            })
          );
  }

  async waitUntilStableForTest(timeout?: number): Promise<boolean> {
    return this.waitUntilStable({ timeout: timeout ?? 5000 });
  }

  private _forceStableTimeout = false;

  async setForceStableTimeoutForTest(value: boolean): Promise<void> {
    this._forceStableTimeout = value;
  }

  private _stableWaitError: unknown = null;

  /**
   * Run a recovery continue attempt whose wait for a stable chat throws
   * `error`: the path production takes when an attempt throws.
   */
  private async _runThrowingRecoveryAttemptForTest(
    data: Parameters<Think["_chatRecoveryContinueDetached"]>[0],
    error: unknown
  ): Promise<void> {
    this._stableWaitError = error;
    try {
      await this._chatRecoveryContinueDetached(data);
    } finally {
      this._stableWaitError = null;
    }
  }

  protected override async waitUntilStable(options?: {
    timeout?: number;
  }): Promise<boolean> {
    if (this._forceStableTimeout) return false;
    if (this._stableWaitError) throw this._stableWaitError;
    return super.waitUntilStable(options);
  }

  /**
   * Gate real recovery work at each ownership boundary and run startup ledger
   * reconciliation there. Only the seed is synthetic; Tasks and turns are real.
   */
  async reproduceSubmissionRecoveryHandoffGapForTest(
    recoveryKind: "retry" | "continue",
    pauseAt:
      | "before-acceptance"
      | "after-acceptance"
      | "before-completion"
      | "after-terminal-foreign-stream"
      | "after-foreign-turn" = "before-acceptance",
    streamOutcome: "completed" | "error" = "completed"
  ): Promise<{
    duringHandoff: string | null;
    afterCompletion: string | null;
    requestRebound: boolean;
    handoffSignals: number;
    activeChatTasks: number;
    activeRecoveryTasks: number;
    terminalStatuses: string[];
    responseCount: number;
    error: string | null;
    foreignTurn?: {
      submissionId: string;
      requestId: string;
      status: string;
      requestIdAfterForeignTurn: string | null;
      recoverySettledAfterForeignTurn: boolean;
      successorQueuedBehindBlocker: boolean;
      requestIdAtSuccessorAcceptance: string | null;
      completedRequestId: string | null;
      responseRequestIds: string[];
      terminalRequestIds: Array<string | null>;
    };
  }> {
    const submissionId = `handoff-${recoveryKind}-${crypto.randomUUID()}`;
    const userMessage: UIMessage = {
      id: `user-${submissionId}`,
      role: "user",
      parts: [{ type: "text", text: "Recover this submission" }]
    };
    await this.session.appendMessage(userMessage);
    let targetAssistantId: string | undefined;
    if (recoveryKind === "continue") {
      targetAssistantId = `assistant-${submissionId}`;
      await this.session.appendMessage({
        id: targetAssistantId,
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }]
      });
    }

    // SAFETY: this inert fixture reaches Think's private startup/bookkeeping
    // seams without exposing production test hooks. These are their signatures.
    const internals = this as unknown as {
      _turnQueue: TurnLane;
      _chatRecoveryEngine(): unknown;
    };
    // The recovery engine writes the incident's outcome.
    const recoveryEngine = internals._chatRecoveryEngine() as {
      updateIncident(
        incidentId: string | undefined,
        status: string,
        reason?: string
      ): Promise<void>;
    };
    const now = Date.now();
    await seedSubmissionForTest(this, this.ctx.storage, {
      submissionId,
      status: "running",
      messages: [userMessage],
      progress: { messagesAppliedAt: now },
      createdAt: now,
      startedAt: now
    });

    const callback =
      recoveryKind === "retry"
        ? ("_chatRecoveryRetry" as const)
        : ("_chatRecoveryContinue" as const);
    const data = {
      incidentId: `incident-${submissionId}`,
      originalRequestId: submissionId,
      recoveredRequestId: submissionId,
      ...(recoveryKind === "retry"
        ? { targetUserId: userMessage.id }
        : { targetAssistantId })
    };
    if (recoveryKind === "retry") {
      await this.preScheduleRecoveryRetryForTest(data);
    } else {
      await this.preScheduleRecoveryContinueForTest(data);
    }

    const createGate = () => {
      let resolve = () => {};
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const paused = createGate();
    const release = createGate();
    const terminal = createGate();
    const detachedFinished = createGate();
    const successorQueued = createGate();
    const releaseQueueBlocker = createGate();
    const queue = internals._turnQueue;
    const enqueue = queue.enqueue.bind(queue);
    const pause = async () => {
      paused.resolve();
      await release.promise;
    };
    const session = this.session;
    const getLatestLeaf = session.getLatestLeaf.bind(session);
    const beforeStep = this.beforeStep.bind(this);
    const updateIncident = recoveryEngine.updateIncident.bind(recoveryEngine);
    const onSubmissionStatus = this.onSubmissionStatus.bind(this);
    const onChatResponse = this.onChatResponse.bind(this);
    const getModel = this.getModel.bind(this);
    const retryDetached = this._chatRecoveryRetryDetached.bind(this);
    const continueDetached = this._chatRecoveryContinueDetached.bind(this);
    let handoffSignals = 0;
    let responseCount = 0;
    const terminalStatuses: string[] = [];
    const responseRequestIds: string[] = [];
    const terminalRequestIds: Array<string | null> = [];
    let requestIdAtSuccessorAcceptance: string | null = null;
    const readSubmissionRequestId = () => {
      const record = this.tasks.peek(submissionId);
      if (!record) return null;
      return progressOf(record).requestId ?? record.runId;
    };
    const beforeAcceptance =
      pauseAt === "before-acceptance" || pauseAt === "after-foreign-turn";
    let latestLeafReads = 0;
    session.getLatestLeaf = async () => {
      const leaf = await getLatestLeaf();
      latestLeafReads++;
      if (beforeAcceptance && latestLeafReads === 2) {
        await pause();
      }
      return leaf;
    };
    this.beforeStep = async (ctx) => {
      if (pauseAt === "after-acceptance") await pause();
      if (pauseAt === "after-foreign-turn" && responseCount === 1) {
        requestIdAtSuccessorAcceptance = readSubmissionRequestId();
      }
      return beforeStep(ctx);
    };
    recoveryEngine.updateIncident = async (id, status, reason) => {
      // The successor Task has been removed, but ledger completion has not
      // started. This is the exact terminal-stream / ledger handoff window.
      if (
        (pauseAt === "before-completion" ||
          pauseAt === "after-terminal-foreign-stream") &&
        id === data.incidentId &&
        (status === "completed" || status === "failed")
      ) {
        await pause();
      }
      return updateIncident(id, status, reason);
    };
    this.onSubmissionStatus = async (submission) => {
      await onSubmissionStatus(submission);
      if (
        submission.submissionId === submissionId &&
        submission.status !== "running"
      ) {
        terminalStatuses.push(submission.status);
        terminalRequestIds.push(submission.requestId ?? null);
        terminal.resolve();
      }
    };
    this.onChatResponse = async (result) => {
      responseCount++;
      responseRequestIds.push(result.requestId);
      await onChatResponse(result);
    };
    if (streamOutcome === "error") {
      this.getModel = () => createInBandErrorMockModel("handoff stream error");
    }
    this._chatRecoveryRetryDetached = async (input, onTurnStarted) => {
      try {
        await retryDetached(input, () => {
          handoffSignals++;
          onTurnStarted?.();
        });
      } finally {
        detachedFinished.resolve();
      }
    };
    this._chatRecoveryContinueDetached = async (input, onTurnStarted) => {
      try {
        await continueDetached(input, () => {
          handoffSignals++;
          onTurnStarted?.();
        });
      } finally {
        detachedFinished.resolve();
      }
    };

    let recoverySettled = false;
    const recoveryWork = runQueuedRecoveryTaskForTest(this, callback).then(
      (result) => {
        recoverySettled = true;
        return result;
      }
    );
    try {
      await paused.promise;
      // This turn originates outside the paused successor's async context. Let
      // it finish before resuming the successor's pre-admission leaf read.
      const foreignResult =
        pauseAt === "after-foreign-turn"
          ? await this.saveMessages([
              {
                id: `foreign-${submissionId}`,
                role: "user",
                parts: [{ type: "text", text: "An unrelated turn" }]
              }
            ])
          : undefined;
      // On the broken implementation the foreign acceptance releases recovery;
      // await its settlement explicitly rather than depending on microtask order.
      if (foreignResult && handoffSignals > 0) await recoveryWork;
      const recoverySettledAfterForeignTurn = recoverySettled;
      // Once accepted, explicitly wait for the predecessor to settle so the
      // successor alone must protect the row. Before acceptance the signal
      // count proves the predecessor has NOT been told to hand off.
      if (!beforeAcceptance) await recoveryWork;
      const handoffSignalsAtPause = handoffSignals;
      const activeRecoveryTasks = recoveryWorkCountForTest(this, callback);
      // Chat turns' runs: a run started only for a recovery attempt is
      // counted with the recovery work above.
      const chatTasks = this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_task_runs
        WHERE definition = ${ThinkRecoveryTestAgent.CHAT_FIBER_NAME}
          AND json_extract(metadata, '$.callback') IS NULL
          AND status IN ('pending', 'running')
      `;
      const requestIdNow = readSubmissionRequestId();
      const row =
        requestIdNow === null ? undefined : { request_id: requestIdNow };
      if (pauseAt === "after-terminal-foreign-stream") {
        // A foreign producer invokes reclaim after the successor's cutover,
        // while the recovery callback is still paused before ledger settlement.
        // SAFETY: the fixture accesses the existing private stream adapter.
        const { _replyStreams } = this as unknown as {
          _replyStreams: ReplyStreams;
        };
        const foreignStream = _replyStreams.start("foreign-terminal-gap");
        _replyStreams.complete(foreignStream);
      }
      await this.recoverSubmissionsOnStartForTest();
      // Repeated reconciliation must not duplicate terminal notifications.
      await this.recoverSubmissionsOnStartForTest();
      const duringHandoff = await this.getSubmissionStatusForTest(submissionId);

      // Occupy the real admission queue outside the successor's async context.
      // Waiting behind this entry must preserve the successor's acceptance
      // context, even though the predecessor releases it from a foreign context.
      const blockerId = `queue-blocker-${submissionId}`;
      const queueBlocker = foreignResult
        ? enqueue(blockerId, () => releaseQueueBlocker.promise)
        : undefined;
      // The blocker's run starts once Tasks has accepted it.
      for (let i = 0; foreignResult && i < 200; i++) {
        if (queue.activeRequestId === blockerId) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (foreignResult) {
        queue.enqueue = (requestId, fn, options) => {
          const result = enqueue(requestId, fn, options);
          successorQueued.resolve();
          return result;
        };
      }
      release.resolve();
      let successorQueuedBehindBlocker = false;
      if (foreignResult) {
        await successorQueued.promise;
        successorQueuedBehindBlocker =
          queue.activeRequestId === blockerId && queue.queuedCount() === 2;
        releaseQueueBlocker.resolve();
        await queueBlocker;
      }
      await recoveryWork;
      await terminal.promise;
      await detachedFinished.promise;
      const afterCompletion =
        await this.getSubmissionStatusForTest(submissionId);
      const settled = this.tasks.peek(submissionId);
      const completed = settled
        ? {
            error_message:
              settled.error?.message ??
              (settled.status === "aborted" || settled.status === "skipped"
                ? (settled.reason ?? null)
                : null)
          }
        : undefined;
      return {
        duringHandoff,
        afterCompletion,
        requestRebound: row?.request_id !== submissionId,
        handoffSignals: handoffSignalsAtPause,
        activeChatTasks: chatTasks[0]?.count ?? 0,
        activeRecoveryTasks,
        terminalStatuses,
        responseCount,
        error: completed?.error_message ?? null,
        ...(foreignResult && {
          foreignTurn: {
            submissionId,
            requestId: foreignResult.requestId,
            status: foreignResult.status,
            requestIdAfterForeignTurn: row?.request_id ?? null,
            recoverySettledAfterForeignTurn,
            successorQueuedBehindBlocker,
            requestIdAtSuccessorAcceptance,
            completedRequestId: readSubmissionRequestId(),
            responseRequestIds,
            terminalRequestIds
          }
        })
      };
    } finally {
      release.resolve();
      releaseQueueBlocker.resolve();
      queue.enqueue = enqueue;
      session.getLatestLeaf = getLatestLeaf;
      this.beforeStep = beforeStep;
      Reflect.deleteProperty(recoveryEngine, "updateIncident");
      this.onSubmissionStatus = onSubmissionStatus;
      this.onChatResponse = onChatResponse;
      this.getModel = getModel;
      this._chatRecoveryRetryDetached = retryDetached;
      this._chatRecoveryContinueDetached = continueDetached;
    }
  }

  /** A recovered turn's acceptance: after its durable run exists, before it completes. */
  async recoveryAcceptanceForTest(): Promise<{
    acceptedBeforeCompletion: boolean;
    durableAtAcceptance: boolean;
  }> {
    // SAFETY: these private methods are the real acceptance and fiber seams.
    const internals = this as unknown as {
      _runRecoveredTurnAfterAcceptance<T>(
        row: null,
        onAccepted: () => void,
        run: () => Promise<T>
      ): Promise<T>;
      _runChatRecoveryFiber<T>(
        requestId: string,
        continuation: boolean,
        run: () => Promise<T>
      ): Promise<T>;
    };
    let accepted = false;
    let durableAtAcceptance = false;
    const requestId = crypto.randomUUID();
    return internals._runRecoveredTurnAfterAcceptance(
      null,
      () => {
        accepted = true;
        durableAtAcceptance =
          this.sql<{ run_id: string }>`
              SELECT run_id FROM cf_agents_task_runs
              WHERE definition = ${ThinkRecoveryTestAgent.CHAT_FIBER_NAME}
                AND status = 'running'
                AND metadata = ${JSON.stringify({ requestId })}
            `.length === 1;
      },
      () =>
        internals._runChatRecoveryFiber(requestId, false, async () => ({
          acceptedBeforeCompletion: accepted,
          durableAtAcceptance
        }))
    );
  }

  /** A subclass can settle recovery without accepting a successor Task. */
  async recoverSubmissionWithoutSuccessorForTest(): Promise<{
    status: string | null;
    activeRecoveryTasks: number;
  }> {
    const submissionId = `no-successor-${crypto.randomUUID()}`;
    await this.seedRunningSubmissionForTest(submissionId);
    const continueLastTurn = this.continueLastTurn.bind(this);
    this.continueLastTurn = async () => ({ requestId: "", status: "skipped" });
    try {
      await this.preScheduleRecoveryContinueForTest({
        recoveredRequestId: submissionId,
        originalRequestId: submissionId
      });
      await runQueuedRecoveryTaskForTest(this, "_chatRecoveryContinue");
      return {
        status: await this.getSubmissionStatusForTest(submissionId),
        activeRecoveryTasks: recoveryWorkCountForTest(
          this,
          "_chatRecoveryContinue"
        )
      };
    } finally {
      this.continueLastTurn = continueLastTurn;
    }
  }

  /** Seed a running submission, optionally already rebound to a successor. */
  async seedRunningSubmissionForTest(
    requestId: string,
    submissionId = requestId
  ): Promise<void> {
    const now = Date.now();
    await seedSubmissionForTest(this, this.ctx.storage, {
      submissionId,
      status: "running",
      messages: [],
      progress: { requestId, messagesAppliedAt: now },
      createdAt: now,
      startedAt: now
    });
  }

  async getSubmissionStatusForTest(
    submissionId: string
  ): Promise<string | null> {
    return submissionStatusOf(this.tasks.peek(submissionId));
  }

  /** Drive the boot-time submission sweep to assert a parked (completed)
   *  submission isn't resurrected as an error on the next restart. */
  async recoverSubmissionsOnStartForTest(): Promise<void> {
    await (
      this as unknown as { _recoverSubmissionsOnStart(): Promise<void> }
    )._recoverSubmissionsOnStart();
  }

  async runChatRecoveryContinueForTestWith(
    data: Record<string, unknown>
  ): Promise<void> {
    classStateOnlyForTest(this, "runChatRecoveryContinueForTestWith");
    await (
      this as unknown as {
        _chatRecoveryContinue(d: unknown): Promise<void>;
      }
    )._chatRecoveryContinue(data);
  }

  async runChatRecoveryRetryForTestWith(
    data: Record<string, unknown>
  ): Promise<void> {
    await (
      this as unknown as {
        _chatRecoveryRetry(d: unknown): Promise<void>;
      }
    )._chatRecoveryRetry(data);
  }

  /** Exercise platform failure ownership on either side of model handoff. */
  async testRecoveryDispatchHandoffForTest(options: {
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry";
    phase: "before" | "after";
  }): Promise<{ threw: boolean; tasks: number; schedules: number }> {
    const data = { incidentId: crypto.randomUUID() };
    if (options.callback === "_chatRecoveryContinue") {
      await this.preScheduleRecoveryContinueForTest(data);
    } else {
      await this.preScheduleRecoveryRetryForTest(data);
    }

    type ContinueData = Parameters<Think["_chatRecoveryContinue"]>[0];
    type RetryData = Parameters<Think["_chatRecoveryRetry"]>[0];
    const host = this as unknown as {
      _chatRecoveryContinueDetached(
        data?: ContinueData,
        onTurnStarted?: () => void
      ): Promise<void>;
      _chatRecoveryRetryDetached(
        data?: RetryData,
        onTurnStarted?: () => void
      ): Promise<void>;
    };
    const originalContinue = host._chatRecoveryContinueDetached.bind(this);
    const originalRetry = host._chatRecoveryRetryDetached.bind(this);
    const fail = async (onTurnStarted?: () => void): Promise<never> => {
      if (options.phase === "after") {
        onTurnStarted?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      throw new Error("Network connection lost.");
    };
    host._chatRecoveryContinueDetached = (_data, onTurnStarted) =>
      fail(onTurnStarted);
    host._chatRecoveryRetryDetached = (_data, onTurnStarted) =>
      fail(onTurnStarted);

    let threw = false;
    try {
      if (options.callback === "_chatRecoveryContinue") {
        await this._chatRecoveryContinue(data);
      } else {
        await this._chatRecoveryRetry(data);
      }
    } catch (error) {
      threw =
        error instanceof Error &&
        error.message.includes("Network connection lost");
    } finally {
      host._chatRecoveryContinueDetached = originalContinue;
      host._chatRecoveryRetryDetached = originalRetry;
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      threw,
      ...recoveryTransportCountsForTest(this, options.callback)
    };
  }

  /** Retry-path twin of `preScheduleRecoveryContinueForTest`. */
  async preScheduleRecoveryRetryForTest(
    data: Record<string, unknown>
  ): Promise<void> {
    const input = {
      callback: "_chatRecoveryRetry" as const,
      data,
      delaySeconds: 60
    };
    await (
      this as unknown as {
        _turns: {
          startAttemptRun(
            attempt: typeof input,
            reason: "redefer"
          ): Promise<void>;
        };
      }
    )._turns.startAttemptRun(input, "redefer");
  }

  async getIncidentAttemptForTest(incidentId: string): Promise<{
    attempt: number;
    status: string;
    reason?: string;
  } | null> {
    const incident = await this.ctx.storage.get<{
      attempt: number;
      status: string;
      reason?: string;
    }>(`cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`);
    return incident
      ? {
          attempt: incident.attempt,
          status: incident.status,
          reason: incident.reason
        }
      : null;
  }

  /** Pre-insert a recovery Task representing the current dispatch. */
  async preScheduleRecoveryContinueForTest(
    data: Record<string, unknown>
  ): Promise<void> {
    const input = {
      callback: "_chatRecoveryContinue" as const,
      data,
      delaySeconds: 60
    };
    await (
      this as unknown as {
        _turns: {
          startAttemptRun(
            attempt: typeof input,
            reason: "redefer"
          ): Promise<void>;
        };
      }
    )._turns.startAttemptRun(input, "redefer");
  }

  async getScheduledChatRecoveryPayloadForTest(
    callback = "_chatRecoveryContinue"
    // Concrete, serializable return shape: a `Record<string, unknown>` collapses
    // to `never` across the Durable Object RPC stub boundary (Workers RPC drops
    // `unknown`-valued records as non-serializable), which made callers see
    // `payload` as `never`. The scheduled payload only needs its recovery-link
    // fields exposed for assertions.
  ): Promise<{ recoveredRequestId?: string; requestId?: string } | null> {
    // The attempt a replayed turn's run journaled to run itself, the input
    // of a run started only for an attempt, or a recovery Task run's input.
    const runId = pendingRecoveryRunIds(this, callback)[0];
    const taskRows = this.sql<{ payload: string }>`
      SELECT COALESCE(
        (SELECT json_extract(result, '$.data') FROM cf_agents_task_steps
         WHERE run_id = ${runId ?? ""} AND step_name = 'model-turn'),
        (SELECT coalesce(json_extract(input, '$.attempt.data'),
                         json_extract(input, '$.data'))
         FROM cf_agents_task_runs WHERE run_id = ${runId ?? ""})
      ) AS payload
    `.filter((row) => row.payload != null);
    const scheduledRows = this.sql<{ payload: string }>`
      SELECT json_extract(payload, '$.payload') AS payload FROM cf_agents_jobs
      WHERE capability = 'scheduler' AND fn = ${callback}
      ORDER BY time ASC
      LIMIT 1
    `;
    const payload = taskRows[0]?.payload ?? scheduledRows[0]?.payload;
    return payload
      ? (JSON.parse(payload) as {
          recoveredRequestId?: string;
          requestId?: string;
        })
      : null;
  }
}

// ── ThinkNonRecoveryTestAgent ───────────────────────────────
// Simulates previously compiled JavaScript that set chatRecovery = false.

/**
 * A recovery agent with one client tool (declared without `execute`, so a
 * client answers it) and one server tool, for `waitUntilStable`.
 */
export class ThinkStableToolsTestAgent extends ThinkRecoveryTestAgent {
  override getTools(): ToolSet {
    return {
      client_action: tool({
        description: "Runs on the client",
        inputSchema: z.object({ action: z.string() })
      }),
      preview_tool: tool({
        description: "Runs on the server",
        inputSchema: z.object({ url: z.string() }),
        execute: async () => "preview"
      })
    };
  }
}

export class ThinkNonRecoveryTestAgent extends Think {
  // @ts-expect-error `false` is no longer accepted, but stale JavaScript must
  // still take the always-on durable recovery path.
  override chatRecovery: ChatRecoveryConfig = false;
  private _turnCallCount = 0;
  private _stashSucceeded = false;

  override getModel(): LanguageModel {
    return createMockModel("Continued response.");
  }

  override beforeTurn(_ctx: TurnContext): void {
    this._turnCallCount++;
    this.stash({ source: "legacy-false-config" });
    this._stashSucceeded = true;
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  async getActiveFibers(): Promise<Array<{ id: string; name: string }>> {
    return this.sql<{ id: string; name: string }>`
      SELECT run_id AS id, json_extract(input, '$.name') AS name FROM cf_agents_task_runs
      WHERE definition = '__cf_fiber' AND status IN ('pending', 'running')
    `;
  }

  async getTurnCallCount(): Promise<number> {
    return this._turnCallCount;
  }

  async getStashSucceeded(): Promise<boolean> {
    return this._stashSucceeded;
  }
}

// ── onStart degradation agents (#1710) ──────────────────────────
// Verify that data-driven failures inside Think's internal onStart steps
// degrade (recorded + skipped) instead of throwing. A throw out of onStart
// is terminal: partyserver resets init state and rethrows on every wake, so
// an alarm-driven wake would retry the failing onStart forever and the DO
// would be permanently bricked.

export type OnStartDegradationForTest = { step: string; error: string };

/** getScheduledTasks() throws → step 9 (declared-task reconcile) fails. */
export class ThinkOnStartReconcileFailureAgent extends Think {
  override getModel(): LanguageModel {
    return createMockModel("reconcile-failure agent response");
  }

  override getScheduledTasks(): ThinkScheduledTasks {
    throw new Error("simulated getScheduledTasks failure");
  }

  async getOnStartDegradationsForTest(): Promise<OnStartDegradationForTest[]> {
    return this.getOnStartDegradations().map((d) => ({
      step: d.step,
      error: String(d.error)
    }));
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }
}

/**
 * The first session.getHistory() call — onStart transcript hydration —
 * throws, simulating SQLITE_NOMEM on an oversized transcript. Subsequent
 * reads succeed, matching "allocator pressure at boot, normal afterwards".
 */
export class ThinkOnStartHydrationFailureAgent extends Think {
  private _hydrationReadsFailed = 0;

  override configureSession(session: Session): Session {
    // onStart hydration reads through `getRecentHistory` (budgeted) with
    // `getHistory` as the unbudgeted fallback — fail the FIRST read on
    // either path, then behave normally.
    let failedOnce = false;
    const failFirstRead = () => {
      if (failedOnce) return;
      failedOnce = true;
      this._hydrationReadsFailed++;
      throw new Error("SQL query failed: out of memory: SQLITE_NOMEM");
    };
    const originalHistory = session.getHistory.bind(session);
    session.getHistory = async (options) => {
      failFirstRead();
      return originalHistory(options);
    };
    const originalRecent = session.getRecentHistory.bind(session);
    session.getRecentHistory = async (
      maxContentBytes: number,
      options?: Parameters<typeof originalRecent>[1]
    ) => {
      failFirstRead();
      return originalRecent(maxContentBytes, options);
    };
    return session;
  }

  override getModel(): LanguageModel {
    return createMockModel("hydration-failure agent response");
  }

  async getOnStartDegradationsForTest(): Promise<OnStartDegradationForTest[]> {
    return this.getOnStartDegradations().map((d) => ({
      step: d.step,
      error: String(d.error)
    }));
  }

  async getHydrationReadsFailedForTest(): Promise<number> {
    return this._hydrationReadsFailed;
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getStoredMessages(): Promise<UIMessage[]> {
    return this.getMessages();
  }

  /** Re-read the live cache from durable storage at a safe boundary. */
  async resyncForTest(): Promise<UIMessage[]> {
    return this.syncMessagesFromStorage();
  }
}

// ── Windowed hydration agent (#1710, step 2) ────────────────────
// `hydrationByteBudget` bounds how much of the stored transcript is
// hydrated into `this.messages` on each cache refresh. Seeding happens in
// configureSession, which runs BEFORE onStart's hydration — so the first
// boot already sees an oversized stored transcript, like a real wake of a
// long-lived session.

export class ThinkWindowedHydrationAgent extends Think {
  /**
   * The socket successors' seam: when a test has asked for it, the next
   * reconciliation is handed to the test, which sends `incoming` as a
   * client's chat request; the fixture goes on once the test says the
   * request ended. Otherwise the class's own reconciliation runs.
   */
  private _deliverOverSocket: {
    incoming?: UIMessage[];
    delivered?: () => void;
  } | null = null;

  private async _reconcileOrDeliverForTest(
    incoming: UIMessage[],
    options: {
      requestId: string;
      isRegeneration: boolean;
      isCurrent: () => boolean;
    }
  ): Promise<void> {
    const socket = this._deliverOverSocket;
    if (socket) {
      await new Promise<void>((resolve) => {
        socket.incoming = incoming;
        socket.delivered = resolve;
      });
      this._deliverOverSocket = null;
      await this.syncMessagesFromStorage();
      return;
    }
    await (
      this as unknown as {
        _reconcileAndPersistIncoming(
          messages: UIMessage[],
          opts: typeof options
        ): Promise<unknown>;
      }
    )._reconcileAndPersistIncoming(incoming, options);
  }

  /** Hand the next reconciliation to the test, to send over a socket. */
  async deliverNextReconcileOverSocketForTest(): Promise<void> {
    this._deliverOverSocket = {};
  }

  /** The messages the fixture wants sent, once it has built them. */
  async incomingToSendForTest(): Promise<UIMessage[] | null> {
    return this._deliverOverSocket?.incoming ?? null;
  }

  /** The test sent them, and the request ended. */
  async incomingSentForTest(): Promise<void> {
    this._deliverOverSocket?.delivered?.();
  }

  // ~30KB per message, 10 messages ≈ 300KB stored; budget 64KB → only the
  // most recent couple of messages fit the hydration window.
  override hydrationByteBudget = 64 * 1024;
  override mediaEviction: boolean = false;

  override async configureSession(session: Session): Promise<Session> {
    if (this.name.includes("seeded")) {
      const existing = await session.getHistory();
      if (existing.length === 0) {
        for (let i = 0; i < 10; i++) {
          await session.appendMessage({
            id: `seed-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            parts: [{ type: "text", text: `seed ${i} ${"x".repeat(30_000)}` }]
          });
        }
      }
    }
    return session;
  }

  override getModel(): LanguageModel {
    return createMockModel("windowed hydration agent response");
  }

  async getHydrationInfoForTest(): Promise<{
    truncated: boolean;
    totalContentBytes: number;
    hydratedMessages: number;
  } | null> {
    return this._lastHydration;
  }

  async getCachedMessageIdsForTest(): Promise<string[]> {
    return this.messages.map((m) => m.id);
  }

  async getFullHistoryIdsForTest(): Promise<string[]> {
    return (await this.session.getHistory()).map((m) => m.id);
  }

  private _requestSizes: number[] = [];

  /** How many messages each turn's model request held. */
  async requestSizesForTest(): Promise<number[]> {
    return this._requestSizes;
  }

  override async beforeTurn(ctx: TurnContext): Promise<TurnConfig | void> {
    this._requestSizes.push(ctx.messages.length);
  }

  /** Use `bytes` as the budget from now on (a fresh chat: nothing hydrated). */
  async setHydrationByteBudgetForTest(bytes: number): Promise<void> {
    this.hydrationByteBudget = bytes;
  }

  /** Append `count` ~30 KB messages through the session, with no turn. */
  async appendThroughSessionForTest(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `appended-${i}`;
      ids.push(id);
      await this.session.appendMessage({
        id,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `appended ${i} ${"y".repeat(30_000)}` }]
      });
    }
    return ids;
  }

  /** Seed a linear path of `count` small messages straight into storage. */
  async seedLongPathForTest(count: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO cf_agents_session_messages
        (session_id, id, seq, parent_id, role, content, token_estimate, created_at)
       WITH RECURSIVE n(i) AS (
         SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < CAST(? AS INTEGER))
       SELECT '', 'm' || i, i, CASE WHEN i = 1 THEN NULL ELSE 'm' || (i - 1) END,
         CASE WHEN i % 2 = 1 THEN 'user' ELSE 'assistant' END,
         json_object('id', 'm' || i,
           'role', CASE WHEN i % 2 = 1 THEN 'user' ELSE 'assistant' END,
           'parts', json_array(json_object('type', 'text', 'text', 'x'))),
         1, i FROM n`,
      count
    );
  }

  /**
   * Budgeted hydrations (`getRecentHistory` calls) during a client submit of
   * one new message and during one chat turn, on a windowed cache.
   */
  async hydrationsPerRequestForTest(): Promise<{
    submit: number;
    turn: number;
  }> {
    const session = this.session as unknown as {
      getRecentHistory: (...args: unknown[]) => Promise<unknown>;
    };
    const read = session.getRecentHistory.bind(session);
    let count = 0;
    session.getRecentHistory = async (...args) => {
      count++;
      return read(...args);
    };
    try {
      const host = this as unknown as {
        _reconcileAndPersistIncoming(
          messages: UIMessage[],
          options: {
            requestId: string;
            isRegeneration: boolean;
            isCurrent: () => boolean;
          }
        ): Promise<unknown>;
      };
      await host._reconcileAndPersistIncoming(
        [
          ...this.messages,
          {
            id: "submitted",
            role: "user",
            parts: [{ type: "text", text: "a question" }]
          }
        ] as UIMessage[],
        { requestId: "count", isRegeneration: false, isCurrent: () => true }
      );
      const submit = count;
      count = 0;
      await this.chat("another question", new TestCollectingCallback());
      return { submit, turn: count };
    } finally {
      session.getRecentHistory = read;
    }
  }

  /**
   * Budgeted hydrations while `addMessages` injects a batch of short
   * messages at the tail of a windowed cache.
   */
  async hydrationsForBatchForTest(count: number): Promise<number> {
    const session = this.session as unknown as {
      getRecentHistory: (...args: unknown[]) => Promise<unknown>;
    };
    const read = session.getRecentHistory.bind(session);
    let hydrations = 0;
    session.getRecentHistory = async (...args) => {
      hydrations++;
      return read(...args);
    };
    try {
      await this.addMessages(
        Array.from({ length: count }, (_, i) => ({
          id: `batch-${i}`,
          role: i % 2 === 0 ? "user" : "assistant",
          parts: [{ type: "text", text: `short ${i}` }]
        })) as UIMessage[]
      );
      return hydrations;
    } finally {
      session.getRecentHistory = read;
    }
  }

  /**
   * On a seeded long path, the client sends copies of two older replies
   * under new ids. Returns which copies were stored as new messages.
   */
  async reconcileCopiesOnLongPathForTest(ids: string[]): Promise<string[]> {
    const copies: UIMessage[] = [];
    for (const id of ids) {
      // Seeded replies all read "x": give these their own text.
      const reply = {
        id,
        role: "assistant",
        parts: [{ type: "text", text: `reply ${id}` }]
      } as UIMessage;
      await this.session.updateMessage(reply);
      copies.push({ ...reply, id: `copy-${id}` });
    }
    await this._reconcileOrDeliverForTest(
      [
        ...copies,
        ...this.messages,
        {
          id: "new-user",
          role: "user",
          parts: [{ type: "text", text: "next question" }]
        }
      ] as UIMessage[],
      { requestId: "long-copies", isRegeneration: false, isCurrent: () => true }
    );
    return this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM cf_agents_session_messages WHERE session_id = '' AND id LIKE 'copy-%' ORDER BY id"
      )
      .toArray()
      .map((row) => row.id);
  }

  /**
   * Reconcile on a path too long to read root-first: the client sends the
   * oldest message (outside the window) and a new one. Returns the new
   * message's stored parent.
   */
  async reconcileOnLongPathForTest(): Promise<string | null> {
    const oldest = await this.session.getMessage("m1");
    await this._reconcileOrDeliverForTest(
      [
        oldest,
        {
          id: "new-user",
          role: "user",
          parts: [{ type: "text", text: "next question" }]
        }
      ] as UIMessage[],
      { requestId: "long-path", isRegeneration: false, isCurrent: () => true }
    );
    const [row] = this.ctx.storage.sql
      .exec<{ parent_id: string | null }>(
        "SELECT parent_id FROM cf_agents_session_messages WHERE session_id = '' AND id = 'new-user'"
      )
      .toArray();
    return row?.parent_id ?? null;
  }

  /** Reconcile `incoming` plus the window and a new message. */
  private async _reconcileWithWindowForTest(
    older: UIMessage[],
    requestId: string
  ): Promise<void> {
    await this._reconcileOrDeliverForTest(
      [
        ...older,
        ...this.messages,
        {
          id: "new-user",
          role: "user",
          parts: [{ type: "text", text: "next question" }]
        }
      ] as UIMessage[],
      { requestId, isRegeneration: false, isCurrent: () => true }
    );
  }

  /** A tool reply part; `output` only once it has one. */
  private _toolReplyForTest(id: string, callId: string, output?: string) {
    return {
      id,
      role: "assistant",
      parts: [
        {
          type: "tool-lookup",
          toolCallId: callId,
          input: {},
          ...(output === undefined
            ? { state: "input-available" }
            : { state: "output-available", output })
        }
      ]
    } as unknown as UIMessage;
  }

  /**
   * The client sends an older stored reply under its own id and a stale copy
   * of it under another. Returns the stored reply's tool state afterwards.
   */
  async reconcileStaleCopyForTest(): Promise<string | undefined> {
    await this.session.updateMessage(
      this._toolReplyForTest("seed-3", "call-stale", "done")
    );
    await this.syncMessagesFromStorage();
    await this._reconcileWithWindowForTest(
      [
        this._toolReplyForTest("seed-3", "call-stale", "done"),
        this._toolReplyForTest("client-copy", "call-stale")
      ],
      "stale-copy"
    );
    const stored = await this.session.getMessage("seed-3");
    return (stored?.parts[0] as { state?: string } | undefined)?.state;
  }

  /**
   * Two older replies reuse one tool call id: the earlier waits for a client
   * result, the later has one. The client sends its result for the earlier
   * under its own id. Returns both stored outputs.
   */
  async reconcileReusedCallForTest(): Promise<{
    earlier: unknown;
    later: unknown;
  }> {
    await this.session.updateMessage(
      this._toolReplyForTest("seed-1", "call-reused")
    );
    await this.session.updateMessage(
      this._toolReplyForTest("seed-3", "call-reused", "late")
    );
    await this.syncMessagesFromStorage();
    await this._reconcileWithWindowForTest(
      [this._toolReplyForTest("client-copy", "call-reused", "early")],
      "reused-call"
    );
    const output = async (id: string) =>
      (
        (await this.session.getMessage(id))?.parts[0] as
          | { output?: unknown }
          | undefined
      )?.output;
    return { earlier: await output("seed-1"), later: await output("seed-3") };
  }

  /**
   * A reply hidden by compaction holds a tool result; the client resends it
   * in its stale pending state, alongside an older reply under another id.
   * Returns the stored tool state afterwards.
   */
  async reconcileHiddenToolResultForTest(): Promise<string | undefined> {
    const toolPart = (state: string) => ({
      type: "tool-lookup",
      toolCallId: "call-hidden",
      state,
      input: {},
      ...(state === "output-available" ? { output: "done" } : {})
    });
    await this.session.updateMessage({
      id: "seed-1",
      role: "assistant",
      parts: [toolPart("output-available")]
    } as unknown as UIMessage);
    await this.session.addCompaction("summary", "seed-0", "seed-2");
    await this.syncMessagesFromStorage();
    const copy = await this.session.getMessage("seed-3");
    const incoming = [
      { id: "seed-1", role: "assistant", parts: [toolPart("input-available")] },
      { ...copy, id: "client-copy" },
      ...this.messages,
      {
        id: "new-user",
        role: "user",
        parts: [{ type: "text", text: "next question" }]
      }
    ] as unknown as UIMessage[];
    await this._reconcileOrDeliverForTest(incoming, {
      requestId: "hidden-tool-result",
      isRegeneration: false,
      isCurrent: () => true
    });
    const stored = await this.session.getMessage("seed-1");
    return (stored?.parts[0] as { state?: string } | undefined)?.state;
  }

  /**
   * The client holds an older reply under its own id (an optimistic copy):
   * it sends that copy, the window and a new message. Returns the stored
   * history's ids.
   */
  async reconcileOptimisticCopyForTest(): Promise<string[]> {
    const inWindow = new Set(this.messages.map((m) => m.id));
    const older = (await this.session.getHistory()).find(
      (m) => m.role === "assistant" && !inWindow.has(m.id)
    );
    if (!older) throw new Error("no assistant message older than the window");
    const incoming = [
      { ...older, id: "client-copy" },
      ...this.messages,
      {
        id: "new-user",
        role: "user",
        parts: [{ type: "text", text: "next question" }]
      }
    ] as UIMessage[];
    await this._reconcileOrDeliverForTest(incoming, {
      requestId: "optimistic-copy",
      isRegeneration: false,
      isCurrent: () => true
    });
    return (await this.session.getHistory()).map((m) => m.id);
  }

  /**
   * Reconcile a client transcript on a windowed cache: the client sends a
   * stored message older than the window, the window, and a new message.
   */
  async reconcileOlderThanWindowForTest(): Promise<string[]> {
    const stored = await this.session.getMessage("seed-0");
    const incoming = [
      stored,
      ...this.messages,
      {
        id: "new-user",
        role: "user",
        parts: [{ type: "text", text: "next question" }]
      }
    ] as UIMessage[];
    await this._reconcileOrDeliverForTest(incoming, {
      requestId: "reconcile-test",
      isRegeneration: false,
      isCurrent: () => true
    });
    return (await this.session.getHistory()).map((m) => m.id);
  }

  async getOnStartDegradationsForTest(): Promise<OnStartDegradationForTest[]> {
    return this.getOnStartDegradations().map((d) => ({
      step: d.step,
      error: String(d.error)
    }));
  }

  /** Public accessor surface — mirrors getOnStartDegradations() for RPC. */
  async getPublicDegradationsForTest(): Promise<OnStartDegradationForTest[]> {
    return this.getOnStartDegradations().map((d) => ({
      step: d.step,
      error: String(d.error)
    }));
  }

  /** Re-run the safe-boundary cache refresh (exercises emit-on-change gating). */
  async resyncForTest(): Promise<number> {
    return (await this.syncMessagesFromStorage()).length;
  }

  /**
   * Growth the refresh never measured: a tool result that enlarges a cached
   * message, and an append whose text is multibyte. Both must be charged in
   * bytes against the 64 KB budget, so the cache stops claiming to cover the
   * path even though nothing was re-read.
   */
  async growCachePastBudgetForTest(): Promise<{
    coversAfterSync: boolean;
    coversAfterUpdate: boolean;
    coversAfterMultibyteAppend: boolean;
  }> {
    const internal = this as unknown as {
      _applyToolUpdateToMessages(update: ToolPartUpdate): Promise<unknown>;
      _cfTranscript: { coversActivePath: boolean };
    };
    await this.session.appendMessage({
      id: "grow-user",
      role: "user",
      parts: [{ type: "text", text: "run it" }]
    });
    await this.session.appendMessage({
      id: "grow-assistant",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-grow",
          toolName: "client_action",
          state: "input-available",
          input: {}
        }
      ]
    } as unknown as UIMessage);
    await this.syncMessagesFromStorage();
    const coversAfterSync = internal._cfTranscript.coversActivePath;

    // A 70 KB result on a message the cache already holds: an update, not an
    // append, and alone larger than the budget.
    await internal._applyToolUpdateToMessages(
      toolResultUpdate("tc-grow", "y".repeat(70_000))
    );
    const coversAfterUpdate = internal._cfTranscript.coversActivePath;

    // Reset by refreshing (the update re-windows), then grow by an append
    // of 40 000 two-byte characters: 40 KB of string length, 80 KB stored.
    await this.session.clearMessages();
    await this.syncMessagesFromStorage();
    await this.session.appendMessage({
      id: "grow-multibyte",
      role: "user",
      parts: [{ type: "text", text: "é".repeat(40_000) }]
    });
    const coversAfterMultibyteAppend = internal._cfTranscript.coversActivePath;

    return { coversAfterSync, coversAfterUpdate, coversAfterMultibyteAppend };
  }

  /**
   * A tool result whose owner has fallen outside the hydration window. The
   * live cache cannot name the row, so the apply must fall back to storage —
   * and still land: the row is updated even though `this.messages` never
   * held it.
   */
  /**
   * Store a reply whose client tool call waits for its result, then four
   * ~30 KB messages after it, which push it out of the 64 KB window. Public
   * Session writes only.
   */
  async seedClientCallOutsideWindowForTest(): Promise<void> {
    await this.session.appendMessage({
      id: "old-owner",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-old",
          toolName: "client_action",
          state: "input-available",
          input: { action: "late" }
        }
      ]
    } as unknown as UIMessage);
    for (let i = 0; i < 4; i++) {
      await this.session.appendMessage({
        id: `after-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `after ${i} ${"y".repeat(30_000)}` }]
      });
    }
  }

  /** The stored state of tool call `toolCallId` in message `messageId`. */
  async storedToolStateForTest(
    messageId: string,
    toolCallId: string
  ): Promise<string | undefined> {
    const stored = await this.session.getMessage(messageId);
    const part = stored?.parts.find(
      (candidate) =>
        (candidate as { toolCallId?: string }).toolCallId === toolCallId
    ) as { state?: string } | undefined;
    return part?.state;
  }

  async applyToolResultOutsideWindowForTest(): Promise<{
    inCache: boolean;
    cacheCoversPath: boolean;
    storedState: string | undefined;
  }> {
    await this.session.appendMessage({
      id: "old-owner",
      role: "assistant",
      parts: [
        {
          type: "tool-client_action",
          toolCallId: "tc-old",
          toolName: "client_action",
          state: "input-available",
          input: { action: "late" }
        }
      ]
    } as unknown as UIMessage);
    // Four 30KB messages push the owner past the 64KB window.
    for (let i = 0; i < 4; i++) {
      await this.session.appendMessage({
        id: `after-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `after ${i} ${"y".repeat(30_000)}` }]
      });
    }
    await this.syncMessagesFromStorage();
    const inCache = this.messages.some((m) => m.id === "old-owner");
    const internal = this as unknown as {
      _applyToolUpdateToMessages(update: ToolPartUpdate): Promise<unknown>;
      _cfTranscript: { coversActivePath: boolean };
    };
    await internal._applyToolUpdateToMessages(
      toolResultUpdate("tc-old", "late result")
    );
    const stored = await this.session.getMessage("old-owner");
    const part = stored?.parts.find(
      (candidate) =>
        (candidate as { toolCallId?: string }).toolCallId === "tc-old"
    ) as { state?: string } | undefined;
    return {
      inCache,
      cacheCoversPath: internal._cfTranscript.coversActivePath,
      storedState: part?.state
    };
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }
}

// ── Media eviction agents (#1710, step 3) ───────────────────────

/**
 * A payload the message row CAN hold, so it stays inline as a `data:` URL.
 * Think's eviction has to decode it in place.
 */
const BIG_MEDIA_CHARS = 16_000;

/**
 * Eviction disabled by default so tests can seed deterministically, then
 * enable a specific config and run passes explicitly.
 */
export class ThinkMediaEvictionAgent extends Think {
  override mediaEviction: MediaEvictionConfig | boolean = false;
  // A step of 1 moves the eviction cutoff with every message, so these
  // six-message fixtures age `m0`/`m1` without growing to a full step.
  override truncationStep = 1;
  override getModel(): LanguageModel {
    return createMockModel("media eviction agent response");
  }

  async setMediaEvictionForTest(
    config: MediaEvictionConfig | boolean
  ): Promise<void> {
    this.mediaEviction = config;
  }

  /**
   * Seed: 2 aged messages with oversized media (a data-URL file part and a
   * tool output with a nested data-URL string) + 4 small filler messages. The
   * eviction cutoff clamps `keepRecentMessages` to the model's read-time
   * window (4), so with 6 seeded messages the 2 media messages are aged
   * and the 4 fillers are protected.
   */
  async seedMediaHistoryForTest(
    prefix = "m",
    mediaChars = BIG_MEDIA_CHARS
  ): Promise<void> {
    await this.appendMessageToHistory({
      id: `${prefix}0`,
      role: "user",
      parts: [
        { type: "text", text: "look at this screenshot" },
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${"A".repeat(mediaChars)}`
        }
      ]
    } as UIMessage);
    await this.appendMessageToHistory({
      id: `${prefix}1`,
      role: "assistant",
      parts: [
        {
          type: "tool-screenshot",
          toolCallId: `${prefix}-call-1`,
          state: "output-available",
          input: {},
          output: {
            mediaType: "image/png",
            // A screenshot is media wherever a tool put it: eviction finds
            // a nested `data:` URL or pointer just as readily.
            data: `data:image/png;base64,${"B".repeat(mediaChars)}`,
            note: "small structured field"
          }
        }
      ]
    } as unknown as UIMessage);
    for (let i = 2; i < 6; i++) {
      await this.appendMessageToHistory({
        id: `${prefix}${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [
          {
            type: "text",
            text: i % 2 === 0 ? "recent question" : "recent answer"
          }
        ]
      } as UIMessage);
    }
  }

  /**
   * Media an append ages while a pass the agent queued on its own is
   * running, through public steps only: the pass is held open once it has
   * read its candidates (the session's stored-path read), the appends land,
   * then it goes on.
   * Seeds two aged media rows (their last append queues the pass), then a
   * third media message and the fillers that age it. Returns the ids every
   * pass together must evict.
   */
  async ageMediaWhileAPassRunsForTest(): Promise<string[]> {
    this.mediaEviction = { keepRecentMessages: 2, minPartBytes: 10_000 };
    const session = this.session as unknown as {
      internal_storedPathRows: (
        options: Record<string, unknown>
      ) => Promise<unknown>;
    };
    const rows = session.internal_storedPathRows.bind(session);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let holding = true;
    // Held after the pass has read its candidates (its first measured
    // page), so it cannot see what the appends below add.
    session.internal_storedPathRows = async (options) => {
      const page = await rows(options);
      if (holding && options.measure) {
        holding = false;
        entered();
        await gate;
      }
      return page;
    };
    await this.seedMediaHistoryForTest("h");
    await held;
    await this.appendMessageToHistory({
      id: "h-late",
      role: "user",
      parts: [
        { type: "text", text: "one more" },
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${"C".repeat(BIG_MEDIA_CHARS)}`
        }
      ]
    } as UIMessage);
    for (let i = 0; i < 4; i++) {
      await this.appendMessageToHistory({
        id: `h-late-${i}`,
        role: i % 2 === 0 ? "assistant" : "user",
        parts: [{ type: "text", text: `late ${i}` }]
      } as UIMessage);
    }
    release();
    return ["h0", "h1", "h-late"];
  }

  /**
   * An append that lands while a pass is running. The pass read its
   * candidates before the append, so it cannot evict what the append aged;
   * the request must survive the pass and run afterwards. Seeds two aged
   * media rows, starts a pass, and while it runs appends a third media
   * message plus the fillers that age it. Returns what the first pass
   * evicted (the two it saw) and the id the follow-up pass must handle.
   */
  async appendDuringPassForTest(): Promise<{
    firstPassMessages: number;
    lateId: string;
  }> {
    await this.seedMediaHistoryForTest("m");
    this.mediaEviction = { keepRecentMessages: 2, minPartBytes: 10_000 };
    const pass = this._evictAgedMediaBestEffort();
    // Let the pass read its row stats and enter its first eviction write.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await this.appendMessageToHistory({
      id: "late-media",
      role: "user",
      parts: [
        { type: "text", text: "one more" },
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${"C".repeat(BIG_MEDIA_CHARS)}`
        }
      ]
    } as UIMessage);
    for (let i = 0; i < 4; i++) {
      await this.appendMessageToHistory({
        id: `late-${i}`,
        role: i % 2 === 0 ? "assistant" : "user",
        parts: [{ type: "text", text: `late ${i}` }]
      } as UIMessage);
    }
    const first = await pass;
    return { firstPassMessages: first?.messages ?? 0, lateId: "late-media" };
  }

  /**
   * An aged media row with large text-only rows above it, then four
   * protected fillers. Large rows are read to look for media, so they count
   * toward `maxRowsPerPass`.
   */
  /**
   * Large text-only rows, then an aged media row, then four protected
   * fillers: the text rows are older, so a pass that works oldest first
   * reaches them before the media.
   */
  async seedLargeTextBelowMediaForTest(largeRows: number): Promise<void> {
    for (let i = 0; i < largeRows; i++) {
      await this.appendMessageToHistory({
        id: `text-${i}`,
        role: i % 2 === 0 ? "assistant" : "user",
        parts: [{ type: "text", text: "x".repeat(BIG_MEDIA_CHARS) }]
      } as UIMessage);
    }
    await this.appendMessageToHistory({
      id: "media",
      role: "user",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${"A".repeat(BIG_MEDIA_CHARS)}`
        }
      ]
    } as UIMessage);
    for (let i = 0; i < 4; i++) {
      await this.appendMessageToHistory({
        id: `filler-${i}`,
        role: i % 2 === 0 ? "assistant" : "user",
        parts: [{ type: "text", text: `filler ${i}` }]
      } as UIMessage);
    }
  }

  /** Whether a media-eviction pass job is queued on this object. */
  async evictionPassQueuedForTest(): Promise<boolean> {
    return (
      (this.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM cf_agents_jobs
        WHERE id = ${PASS_JOB_ID}
      `[0]?.count ?? 0) > 0
    );
  }

  async seedLargeTextAboveMediaForTest(largeRows: number): Promise<void> {
    await this.appendMessageToHistory({
      id: "media",
      role: "user",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${"A".repeat(BIG_MEDIA_CHARS)}`
        }
      ]
    } as UIMessage);
    for (let i = 0; i < largeRows + 4; i++) {
      await this.appendMessageToHistory({
        id: `text-${i}`,
        role: i % 2 === 0 ? "assistant" : "user",
        parts: [
          {
            type: "text",
            text: i < largeRows ? "x".repeat(BIG_MEDIA_CHARS) : `filler ${i}`
          }
        ]
      } as UIMessage);
    }
  }

  /**
   * Media that a late update puts on a row the cache does not hold: a pass
   * runs over text rows, so its cursor is past them, then `c1` is hidden
   * under a summary and gets an image. Returns the second pass's result.
   */
  /**
   * The same late update, with passes that run on their own: rows whose
   * pass leaves the cursor past them, then `c1` hidden under a
   * summary and given an image by an update made straight to the session,
   * then one refresh.
   */
  async lateMediaOnHiddenRowOnItsOwnForTest(): Promise<void> {
    // `c4` carries an image, so a pass runs on its own, evicts it and
    // moves the cursor past the older rows.
    for (let i = 0; i < 10; i++) {
      await this.appendMessageToHistory({
        id: `c${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts:
          i === 4
            ? [
                { type: "text", text: `message ${i}` },
                {
                  type: "file",
                  mediaType: "image/png",
                  url: `data:image/png;base64,${"A".repeat(BIG_MEDIA_CHARS)}`
                }
              ]
            : [{ type: "text", text: `message ${i}` }]
      } as UIMessage);
    }
    await this.syncMessagesFromStorage();
    const deadline = Date.now() + 5_000;
    while (await this.evictionPassQueuedForTest()) {
      if (Date.now() > deadline) throw new Error("passes did not settle");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await this.session.addCompaction("summary", "c0", "c3");
    await this.syncMessagesFromStorage();
    await this.session.updateMessage({
      id: "c1",
      role: "assistant",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${"A".repeat(BIG_MEDIA_CHARS)}`
        }
      ]
    } as UIMessage);
    await this.syncMessagesFromStorage();
  }

  async lateMediaOnHiddenRowForTest(): Promise<number> {
    for (let i = 0; i < 10; i++) {
      await this.appendMessageToHistory({
        id: `c${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `message ${i}` }]
      } as UIMessage);
    }
    await this._evictAgedMediaBestEffort();
    await this.session.addCompaction("summary", "c0", "c3");
    await this.syncMessagesFromStorage();
    await this.session.updateMessage({
      id: "c1",
      role: "assistant",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: `data:image/png;base64,${"A".repeat(BIG_MEDIA_CHARS)}`
        }
      ]
    } as UIMessage);
    return (await this._evictAgedMediaBestEffort())?.messages ?? 0;
  }

  /** One bounded Think-owned eviction pass. */
  /**
   * Rows of the stored path that two consecutive passes read, after `count`
   * text messages: the second pass starts from where the first got to.
   */
  async evictionPassRowsForTest(count: number): Promise<{
    first: number;
    second: number;
  }> {
    for (let i = 0; i < count; i++) {
      await this.appendMessageToHistory({
        id: `text-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `message ${i}` }]
      } as UIMessage);
    }
    const session = this.session as unknown as {
      internal_storedPathRows: (
        options: Record<string, unknown>
      ) => Promise<unknown[]>;
    };
    const rows = session.internal_storedPathRows.bind(session);
    let read = 0;
    session.internal_storedPathRows = async (options) => {
      const page = await rows(options);
      read += page.length;
      return page;
    };
    try {
      await this._evictAgedMediaBestEffort();
      const first = read;
      read = 0;
      await this._evictAgedMediaBestEffort();
      return { first, second: read };
    } finally {
      session.internal_storedPathRows = rows;
    }
  }

  #storedPathRowsRead = 0;

  /**
   * Count, from now on, the stored-path rows the media-eviction passes read
   * (through the session's public row read), on both test configs.
   */
  async countStoredPathRowsForTest(): Promise<void> {
    const session = this.session as unknown as {
      internal_storedPathRows: (
        options: Record<string, unknown>
      ) => Promise<unknown[]>;
    };
    const rows = session.internal_storedPathRows.bind(session);
    this.#storedPathRowsRead = 0;
    session.internal_storedPathRows = async (options) => {
      const page = await rows(options);
      this.#storedPathRowsRead += page.length;
      return page;
    };
  }

  async storedPathRowsReadForTest(): Promise<number> {
    return this.#storedPathRowsRead;
  }

  /** `count` text messages, then the media seed, so the media is aged. */
  async seedTextThenMediaForTest(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await this.appendMessageToHistory({
        id: `text-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `message ${i}` }]
      } as UIMessage);
    }
    await this.seedMediaHistoryForTest();
  }

  async runEvictionForTest(): Promise<{
    messages: number;
    parts: number;
    bytes: number;
    backlogRemains: boolean;
  } | null> {
    return this._evictAgedMediaBestEffort();
  }

  /**
   * This class does NOT override `hydrationByteBudget`, so this reads the
   * framework default.
   */
  async getHydrationBudgetForTest(): Promise<number> {
    return this.hydrationByteBudget;
  }

  /** Re-run the budgeted cache refresh (a windowed read schedules eviction). */
  async resyncForTest(): Promise<number> {
    return (await this.syncMessagesFromStorage()).length;
  }

  /**
   * Seed aged media on sub-agent facets of this agent, all before any pass
   * runs. A name prefixed `auto:` is a `ThinkMediaEvictionAutoAgent` facet.
   */
  async seedFacetMediaForTest(...names: string[]): Promise<void> {
    const children = await Promise.all(
      names.map((name) => this._facetForTest(name))
    );
    await Promise.all(
      children.map((child) =>
        child.setMediaEvictionForTest({
          keepRecentMessages: 2,
          minPartBytes: 10_000
        })
      )
    );
    await Promise.all(
      children.map((child) => child.seedMediaHistoryForTest("f"))
    );
  }

  /** A stored message of a sub-agent facet of this agent. */
  async getFacetStoredMessageForTest(
    name: string,
    id: string
  ): Promise<UIMessage | null> {
    return (await this._facetForTest(name)).getStoredMessageForTest(id);
  }

  private async _facetForTest(
    name: string
  ): Promise<
    Pick<
      ThinkMediaEvictionAgent,
      | "setMediaEvictionForTest"
      | "seedMediaHistoryForTest"
      | "getStoredMessageForTest"
    >
  > {
    return name.startsWith("auto:")
      ? this.subAgent(ThinkMediaEvictionAutoAgent, name.slice("auto:".length))
      : this.subAgent(ThinkMediaEvictionAgent, name);
  }

  async getStoredMessageForTest(id: string): Promise<UIMessage | null> {
    return (await this.session.getMessage(id)) as UIMessage | null;
  }

  /** Continuation rows the object currently holds. */
  async getContinuationRowCountForTest(): Promise<number> {
    return (
      this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM cf_agents_session_message_chunks
    `[0]?.count ?? 0
    );
  }

  /** The workspace file an eviction marker points at. */
  async readEvictedFileForTest(path: string): Promise<{
    byteLength: number;
    firstBytes: number[];
    allSame: boolean;
  } | null> {
    const bytes = await new WorkspaceFiles(this.workspace).readBytes(path);
    if (bytes === null) return null;
    const first = bytes[0] ?? 0;
    return {
      byteLength: bytes.byteLength,
      firstBytes: Array.from(bytes.slice(0, 4)),
      allSame: bytes.every((b) => b === first)
    };
  }

  /** What the model would see for a message: the reconstructed parts. */
  async getModelVisibleTextForTest(id: string): Promise<string> {
    return JSON.stringify(await this.session.getMessage(id));
  }
}

/**
 * A hydration budget small enough that any seeded transcript boots windowed.
 * A truncated read is the trigger that schedules the background eviction
 * pass, so this agent exercises that path end to end.
 */
export class ThinkMediaEvictionAutoAgent extends ThinkMediaEvictionAgent {
  override hydrationByteBudget = 1024;

  /**
   * Media that a pass had to protect, then aged by appends alone. The first
   * pass on the windowed cache finds nothing aged and records that; the
   * appends that follow never refresh the hydration snapshot, so only the
   * append count can re-arm the pass. Seeds two fillers and two media
   * messages (the media newest, so protected), refreshes so the cache is
   * windowed, then appends four fillers to age the media.
   */
  async ageProtectedMediaByAppendsForTest(): Promise<string[]> {
    const media = `data:image/png;base64,${"A".repeat(16_000)}`;
    for (let i = 0; i < 2; i++) {
      await this.appendMessageToHistory({
        id: `pre-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `filler ${i}` }]
      } as UIMessage);
    }
    for (let i = 0; i < 2; i++) {
      await this.appendMessageToHistory({
        id: `media-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [
          { type: "text", text: `shot ${i}` },
          { type: "file", mediaType: "image/png", url: media }
        ]
      } as UIMessage);
    }
    await this.syncMessagesFromStorage();
    // Let the refresh's pass run and record nothing aged.
    await new Promise((resolve) => setTimeout(resolve, 150));
    for (let i = 0; i < 4; i++) {
      await this.appendMessageToHistory({
        id: `post-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `later ${i}` }]
      } as UIMessage);
    }
    return ["media-0", "media-1"];
  }

  /**
   * Appends that land while a FRUITLESS pass is running on the windowed
   * cache. The pass records what it saw when it ends; the appends that
   * arrived meanwhile must count toward re-arming it, or the request they
   * left pending is suppressed until as many appends again. The pass is
   * held open by slowing its row-stats read.
   */
  async appendDuringFruitlessPassForTest(): Promise<{
    ids: string[];
    runningAtAppend: boolean;
    firstPassMessages: number;
  }> {
    const media = `data:image/png;base64,${"D".repeat(16_000)}`;
    for (let i = 0; i < 2; i++) {
      await this.appendMessageToHistory({
        id: `fpre-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `filler ${i}` }]
      } as UIMessage);
    }
    for (let i = 0; i < 2; i++) {
      await this.appendMessageToHistory({
        id: `fmedia-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [
          { type: "text", text: `shot ${i}` },
          { type: "file", mediaType: "image/png", url: media }
        ]
      } as UIMessage);
    }
    await this.syncMessagesFromStorage();
    // The refresh's own pass runs and records nothing aged.
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Hold the next pass open AFTER its first stored-path read, so it
    // finishes fruitless on rows that predate the appends below.
    const session = this.session as unknown as {
      internal_storedPathRows: (
        options: Record<string, unknown>
      ) => Promise<unknown>;
    };
    const rows = session.internal_storedPathRows.bind(session);
    let held = false;
    session.internal_storedPathRows = async (options) => {
      const page = await rows(options);
      if (!held) {
        held = true;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return page;
    };
    const internal = this as unknown as {
      _cfMediaEviction: { running: boolean };
    };
    const pass = this._evictAgedMediaBestEffort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const runningAtAppend = internal._cfMediaEviction.running;
    for (let i = 0; i < 4; i++) {
      await this.appendMessageToHistory({
        id: `fpost-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `later ${i}` }]
      } as UIMessage);
    }
    const result = await pass;
    return {
      ids: ["fmedia-0", "fmedia-1"],
      runningAtAppend,
      firstPassMessages: result?.messages ?? 0
    };
  }
}

// ── Pointer-inflation hydration (#1710) ─────────────────────────

/**
 * Over the row budget, so every seeded row stores a pointer:
 * 1_600_000 base64 chars decode to 1_200_000 bytes.
 */
export const PTR_MEDIA_CHARS = 1_600_000;

/**
 * Every seeded row overflows the row budget, so it is chunked out on the
 * WRITE path: its stored bytes are ~a few hundred while the attachment it
 * points at inflates back to 1.2 MB. A budget that counted only stored
 * bytes would hydrate all ten rows (~2KB) and blow past its own ceiling on
 * reconstruction; a budget that counts the reconstructed attachment bytes
 * hydrates a window instead.
 */
export class ThinkPointerHydrationAgent extends Think {
  override hydrationByteBudget = 64 * 1024;
  // Storage-level offload only: this agent is about hydration accounting, so
  // Think's context-window eviction stays off and the payloads stay stored.
  override mediaEviction: MediaEvictionConfig | boolean = false;

  override async configureSession(session: Session): Promise<Session> {
    const existing = await session.getHistory();
    if (existing.length === 0) {
      for (let i = 0; i < 10; i++) {
        await session.appendMessage({
          id: `ptr-${i}`,
          role: i % 2 === 0 ? "user" : "assistant",
          parts: [
            { type: "text", text: `ptr ${i}` },
            {
              type: "file",
              mediaType: "image/png",
              // Distinct per row: content-addressed storage must not
              // dedupe ten rows down to one blob.
              url: `data:image/png;base64,${String.fromCharCode(65 + i).repeat(
                PTR_MEDIA_CHARS
              )}`
            }
          ]
        });
      }
    }
    return session;
  }

  override getModel(): LanguageModel {
    return createMockModel("pointer hydration agent response");
  }

  async getHydrationInfoForTest(): Promise<{
    truncated: boolean;
    totalContentBytes: number;
    hydratedMessages: number;
  } | null> {
    return this._lastHydration;
  }

  async getCachedMessageIdsForTest(): Promise<string[]> {
    return this.messages.map((m) => m.id);
  }

  async getFullHistoryIdsForTest(): Promise<string[]> {
    return (await this.session.getHistory()).map((m) => m.id);
  }

  /** Stored bytes of the whole path — the on-disk footprint. */
  async getStoredPathBytesForTest(): Promise<number> {
    const stats = await this.session.getHistoryRowStats();
    return stats.reduce((sum, row) => sum + row.bytes, 0);
  }

  /** The `data:` URLs the hydrated window reconstructed, in cache order. */
  async getCachedFileUrlsForTest(): Promise<string[]> {
    return this.messages.map(
      (m) =>
        (m.parts.find((p) => p.type === "file") as { url?: string } | undefined)
          ?.url ?? ""
    );
  }
}

/**
 * A subclass written against the pre-Sessions Think API: context declared
 * through `configureSession(session).withContext(...)`, the context
 * accessors read off `this.session`, and the positional `appendMessage` /
 * `getHistory` forms. Every call here must keep compiling and behaving.
 */
export class ThinkLegacySessionApiAgent extends Think {
  private _response = "Hello from legacy session agent!";
  private _compactionErrors: string[] = [];

  override configureSession(session: ThinkSession): ThinkSession {
    return session
      .withContext("soul", {
        provider: { get: async () => "You are a legacy-configured agent." }
      })
      .withContext("memory", {
        description: "Important facts learned during conversation.",
        maxTokens: 2000
      })
      .withCachedPrompt()
      .onCompaction(async () => {
        throw new Error("summarizer down");
      })
      .onCompactionError((error) => {
        this._compactionErrors.push(
          error instanceof Error ? error.message : String(error)
        );
      });
  }

  override getModel(): LanguageModel {
    return createMockModel(this._response);
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async legacyBlockLabels(): Promise<string[]> {
    return this.session.getContextBlocks().map((block) => block.label);
  }

  async legacyBlockContent(label: string): Promise<string | null> {
    return this.session.getContextBlock(label)?.content ?? null;
  }

  async legacyReplaceBlock(label: string, content: string): Promise<void> {
    await this.session.replaceContextBlock(label, content);
  }

  async legacyFreezeSystemPrompt(): Promise<string> {
    return this.session.freezeSystemPrompt();
  }

  async legacyAddAndRemoveContext(label: string): Promise<boolean> {
    await this.session.addContext(label, { description: "Dynamic block" });
    await this.session.refreshSystemPrompt();
    return this.session.removeContext(label);
  }

  async legacyToolNames(): Promise<string[]> {
    return Object.keys(await this.session.tools());
  }

  /** Positional `appendMessage(message, parentId)` and `getHistory(leafId)`. */
  async legacyPositionalWrites(): Promise<{
    rootLength: number;
    branchLength: number;
  }> {
    const text = (id: string, content: string): UIMessage => ({
      id,
      role: "user",
      parts: [{ type: "text", text: content }]
    });
    await this.session.appendMessage(text("legacy-root", "root"), null);
    await this.session.appendMessage(text("legacy-a", "a"), "legacy-root");
    await this.session.appendMessage(text("legacy-b", "b"), "legacy-root");
    const branch = await this.session.getHistory("legacy-a");
    const root = await this.session.getHistory(null);
    return { rootLength: root.length, branchLength: branch.length };
  }

  /** `getRecentHistory(budget, minRecentMessages)` still accepts two args. */
  async legacyRecentHistoryLength(): Promise<number> {
    const recent = await this.session.getRecentHistory(1024 * 1024, 4);
    return recent.messages.length;
  }

  async legacyCompact(): Promise<{
    result: unknown;
    errors: string[];
  }> {
    const result = await this.session.compact();
    return { result, errors: [...this._compactionErrors] };
  }
}

/**
 * Durable admission across a real isolate reset (`ctx.abort()`). The model
 * a turn runs with comes from the request's body, which the admission
 * record and the recovery snapshot both keep, so a turn replayed or
 * recovered in a new isolate streams the same text: `tag` then a number,
 * `chunks` times, one every `delayMs`.
 */
export class ThinkAdmissionTestAgent extends Think {
  override chatRecovery: ChatRecoveryConfig = true;

  override getModel(): LanguageModel {
    return createDelayedMultiChunkMockModel(["unused "], 1);
  }

  /** What each model request in this isolate held: role and text. */
  private _modelRequests: Array<Array<{ role: string; text: string }>> = [];

  getModelRequestsForTest(): Array<Array<{ role: string; text: string }>> {
    return this._modelRequests;
  }

  override beforeTurn(ctx: TurnContext): TurnConfig {
    this._modelRequests.push(
      ctx.messages.map((message) => ({
        role: message.role,
        text: JSON.stringify(message.content)
      }))
    );
    let body = ctx.body as
      | {
          tag?: string;
          chunks?: number;
          delayMs?: number;
          clientToolThenHang?: boolean;
          clientToolThenEnd?: boolean;
        }
      | undefined;
    // The reply calls a client tool and its stream stays open: only a stop
    // or an eviction ends it. The answer's continuation replies with text.
    if (body?.clientToolThenHang) {
      return { model: createSlowClientToolMockModel(1000, 600) };
    }
    // The reply calls a client tool and ends; the answer's continuation
    // replies with text.
    if (body?.clientToolThenEnd) {
      // The continuation streams slowly, so a tab that reconnects after a
      // reset sees it.
      if (ctx.continuation) {
        return {
          model: createDelayedMultiChunkMockModel(
            ["Continuation ", "after ", "tool"],
            400
          )
        };
      }
      return { model: createSlowClientToolMockModel(10, 1) };
    }
    // A turn with no body (a submission) streams slowly when the question
    // it answers says "slow".
    if (body?.tag === undefined) {
      const question = [...ctx.messages]
        .reverse()
        .find((message) => message.role === "user");
      if (JSON.stringify(question?.content ?? "").includes("slow")) {
        body = { tag: "s", chunks: 30, delayMs: 100 };
      }
    }
    const tag = body?.tag ?? "q";
    const chunks = Array.from(
      { length: body?.chunks ?? 3 },
      (_, i) => `${tag}${i} `
    );
    return {
      model: createDelayedMultiChunkMockModel(chunks, body?.delayMs ?? 10)
    };
  }

  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  getMessagesForTest(): UIMessage[] {
    return this.messages;
  }

  /**
   * Whether nothing is left to run: no turn active and no Tasks run pending
   * or running (queued requests, recoveries, submissions).
   */
  async isIdleForTest(): Promise<boolean> {
    const queue = (this as unknown as { _turnQueue?: { isActive: boolean } })
      ._turnQueue;
    if (queue?.isActive) return false;
    const open = await this.tasks.list({ status: ["pending", "running"] });
    return open.length === 0;
  }

  /** Every recovery incident's status and reason. */
  async getIncidentsForTest(): Promise<string[]> {
    const incidents = await this.ctx.storage.list<{
      status: string;
      reason?: string;
    }>({ prefix: "cf:chat-recovery:incident:" });
    return [...incidents.values()].map(
      (incident) => `${incident.status}:${incident.reason ?? ""}`
    );
  }

  /** The next admission record write fails, as SQLite's row limit would. */
  failNextAdmissionForTest(): void {
    // A client request's record is its run on the chat lane.
    const tasks = this.tasks as unknown as {
      run: (...args: unknown[]) => Promise<unknown>;
    };
    const run = tasks.run;
    tasks.run = (...args: unknown[]) => {
      const input = args[1] as { admission?: unknown } | undefined;
      if (!input?.admission) return run.apply(this.tasks, args);
      tasks.run = run;
      return Promise.reject(new Error("SQLITE_TOOBIG: string or blob too big"));
    };
  }

  /** Make every admission record `ms` older, as a long wait would. */
  ageAdmissionsForTest(ms: number): void {
    this.sql`
      UPDATE cf_agents_task_runs SET created_at = created_at - ${ms}
      WHERE lane = 'chat'
    `;
  }

  /** The client requests waiting on the chat lane, in order. */
  /**
   * Whether this Think keeps a waiting request as an admission record on the
   * chat lane. The harness-backed Think (`pnpm test:harness`) does not.
   */
  admissionsRecordedForTest(): boolean {
    return (
      (this as unknown as { _turnQueue?: unknown })._turnQueue !== undefined
    );
  }

  getAdmissionsForTest(): Array<{ requestId: string; stopped: boolean }> {
    try {
      return this.sql<{ request_id: string; stopped: number | null }>`
        SELECT json_extract(metadata, '$.requestId') AS request_id,
               json_extract(metadata, '$.chat.stopped') AS stopped
        FROM cf_agents_task_runs
        WHERE lane = 'chat' AND status IN ('pending', 'running')
          AND json_type(input, '$.admission') IS NOT NULL
          AND json_type(checkpoint, '$.snapshot') IS NULL
        ORDER BY seq
      `.map((row) => ({
        requestId: row.request_id,
        stopped: row.stopped === 1
      }));
    } catch {
      return [];
    }
  }

  /**
   * A record left between a turn's fiber and the record's delete. There is
   * no such window any more: the record is the turn's run, which recovery
   * owns once its model call began. Nothing to write.
   */
  seedAdmissionForTest(_requestId: string, _messageIds: string[]): void {}
}

/** {@link ThinkAdmissionTestAgent} under `messageConcurrency: "latest"`. */
export class ThinkLatestAdmissionTestAgent extends ThinkAdmissionTestAgent {
  override messageConcurrency = "latest" as const;
}

/**
 * A rewritten turn whose tool writes a context block: the next model call
 * must still carry the tool's result after the reply, with the context
 * reminder after that.
 */
export class ThinkRewriteContextTestAgent extends ThinkToolsTestAgent {
  private _keepHistory = false;

  /** `beforeTurn` rewrites the prompt to the messages it was given. */
  async rewriteKeepingHistoryForTest(): Promise<void> {
    this._keepHistory = true;
  }

  override beforeTurn(ctx: TurnContext): TurnConfig | void {
    if (this._keepHistory) return { messages: ctx.messages };
    return super.beforeTurn(ctx);
  }

  private _metadataCalls: Array<{ type: string; continuation: boolean }> = [];

  /** The agent's writer records each start and finish part it's given. */
  async logMessageMetadataForTest(): Promise<void> {
    this.messageMetadata = ({ part, continuation }) => {
      if (part.type === "start" || part.type === "finish") {
        this._metadataCalls.push({ type: part.type, continuation });
      }
      return undefined;
    };
  }

  async getMessageMetadataCallsForTest(): Promise<
    Array<{ type: string; continuation: boolean }>
  > {
    return this._metadataCalls;
  }

  private _hiddenReasoning = false;
  private _failAfterReasoning = false;

  /** The reasoning model, with reasoning sent (the default). */
  async useReasoningModelForTest(): Promise<void> {
    this._hiddenReasoning = true;
  }

  /** Reasoning not sent from now on. */
  async stopSendingReasoningForTest(): Promise<void> {
    this.sendReasoning = false;
  }

  /** The call after the tool fails, ending the turn with an error. */
  async failAfterReasoningForTest(): Promise<void> {
    this._failAfterReasoning = true;
  }
  private _reasoningPrompts: string[] = [];

  /** The model reasons, calls echo, then answers; reasoning isn't sent. */
  async hideReasoningForTest(): Promise<void> {
    this._hiddenReasoning = true;
    this.sendReasoning = false;
  }

  async getReasoningPrompts(): Promise<string[]> {
    return this._reasoningPrompts;
  }

  private _lookupOnContinue = false;
  private _lookupPrompts: string[] = [];

  /**
   * echo, then text; a continuation then calls `lookup`, then text. The
   * continuation's `beforeTurn` rewrites to the messages it got.
   */
  async lookupOnContinueForTest(): Promise<void> {
    this._lookupOnContinue = true;
  }

  async getLookupPrompts(): Promise<string[]> {
    return this._lookupPrompts;
  }

  override getTools(): ToolSet {
    if (!this._lookupOnContinue) return this.#writingTools();
    return {
      ...this.#writingTools(),
      lookup: tool({
        description: "Look something up",
        inputSchema: z.object({}),
        execute: async () => "looked up"
      })
    };
  }

  override getModel(): LanguageModel {
    if (this._lookupOnContinue) return this.#lookupModel();
    if (!this._hiddenReasoning) return super.getModel();
    let calls = 0;
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "mock-reasoning-tool",
      supportedUrls: {},
      doGenerate() {
        throw new Error("doGenerate not implemented");
      },
      doStream: (options: Record<string, unknown>) => {
        calls++;
        this._reasoningPrompts.push(
          JSON.stringify((options as { prompt?: unknown[] }).prompt ?? [])
        );
        const first = calls === 1;
        const failSecond = this._failAfterReasoning;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (first) {
              controller.enqueue({ type: "reasoning-start", id: "r1" });
              controller.enqueue({
                type: "reasoning-delta",
                id: "r1",
                delta: "signed-thought"
              });
              controller.enqueue({
                type: "reasoning-end",
                id: "r1",
                providerMetadata: { test: { signature: "sig-r1" } }
              });
              controller.enqueue({
                type: "tool-call",
                toolCallId: "tc-r1",
                toolName: "echo",
                input: JSON.stringify({ message: "hello" })
              });
              controller.enqueue({
                type: "finish",
                finishReason: v3FinishReason("tool-calls"),
                usage: v3Usage(10, 5)
              });
            } else if (failSecond) {
              controller.enqueue({
                type: "error",
                error: new Error("the second call failed")
              });
            } else {
              controller.enqueue({ type: "text-start", id: "t2" });
              controller.enqueue({
                type: "text-delta",
                id: "t2",
                delta: "done"
              });
              controller.enqueue({ type: "text-end", id: "t2" });
              controller.enqueue({
                type: "finish",
                finishReason: v3FinishReason("stop"),
                usage: v3Usage(10, 5)
              });
            }
            controller.close();
          }
        });
        return Promise.resolve({ stream });
      }
    } as LanguageModel;
  }

  #lookupModel(): LanguageModel {
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "mock-lookup-on-continue",
      supportedUrls: {},
      doGenerate() {
        throw new Error("doGenerate not implemented");
      },
      doStream: (options: Record<string, unknown>) => {
        const prompt = JSON.stringify(
          (options as { prompt?: unknown[] }).prompt ?? []
        );
        this._lookupPrompts.push(prompt);
        const call = !prompt.includes("tc-echo-1")
          ? { id: "tc-echo-1", name: "echo", input: '{"message":"hi"}' }
          : this._keepHistory && !prompt.includes("tc-lookup-1")
            ? { id: "tc-lookup-1", name: "lookup", input: "{}" }
            : undefined;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (call) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: call.id,
                toolName: call.name,
                input: call.input
              });
            } else {
              controller.enqueue({ type: "text-start", id: "t" });
              controller.enqueue({ type: "text-delta", id: "t", delta: "ok" });
              controller.enqueue({ type: "text-end", id: "t" });
            }
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason(call ? "tool-calls" : "stop"),
              usage: v3Usage(10, 5)
            });
            controller.close();
          }
        });
        return Promise.resolve({ stream });
      }
    } as LanguageModel;
  }

  async continueForTest(): Promise<string> {
    return (await this.runTurn({ continuation: true })).status;
  }

  override configureSession(session: Session): Session {
    return session.withContext("notes", {
      description: "Notes the tool keeps",
      maxTokens: 200
    });
  }

  #writingTools(): ToolSet {
    return {
      echo: tool({
        description: "Echo a message back",
        inputSchema: z.object({ message: z.string() }),
        execute: async ({ message }: { message: string }) => {
          await this.context.setBlock("notes", "the tool wrote this");
          return `echo-written: ${message}`;
        }
      })
    };
  }
}
