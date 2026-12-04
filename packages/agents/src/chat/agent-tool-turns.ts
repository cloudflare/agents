/**
 * An agent run as a tool, on the chat module's turn definition: the run is
 * the child's chat turn, one Task run under `agent-tool:<runId>`, kept
 * across every attempt of that turn (a reset replays it, a retry wakes it).
 * What a parent reads (`inspect`, `chunks`) and does (`cancel`) is read off
 * and done to that run. Nothing here keeps a table.
 *
 * @internal Sibling-package support for `@cloudflare/ai-chat` and
 * `@cloudflare/think`, not a public API.
 */

import type { UIMessage, UIMessageChunk } from "ai";
import type {
  AgentToolMilestone,
  AgentToolProgressSnapshot,
  AgentToolRunInspection,
  AgentToolStoredChunk
} from "../agent-tool-types";
import { AGENT_TOOL_PROGRESS_PART } from "../agent-tool-types";
import { StreamNotFoundError } from "../streams/errors";
import { REPLAY_PAGE_BYTES, utf8Length } from "../internal/platform-limits";
import type { TaskJson } from "../tasks/types";
import { cancelTurn, submitTurn, type ChatLane } from "./chat-functions";
import { AgentToolProgressEmitter } from "./agent-tools";
import {
  chatTurnStreamId,
  liveTurnsOf,
  type ChatDeps,
  type ChatTurnResult
} from "./chat-host";

/**
 * The tables `@cloudflare/ai-chat` 0.12.x kept its agent-tool child runs
 * in, which the upgrade carries forward and empties.
 */
export const RELEASED_AI_CHAT_AGENT_TOOL_TABLES = {
  runs: "cf_ai_chat_agent_tool_runs",
  milestones: "cf_ai_chat_agent_tool_milestones"
} as const;

/** The chat-turn run id of agent-tool run `runId`. */
export function agentToolTurnId(runId: string): string {
  return `agent-tool:${runId}`;
}

/** What an agent-tool turn keeps in its run's metadata. */
export type AgentToolTurnMeta = {
  runId: string;
  /** Started with `eventDelivery: "terminal"`. */
  terminalOnly?: true;
  /** The newest message when the turn was submitted: what follows is the run's. */
  startMessageId: string | null;
  /** The run's input message: its reply follows it, also when it was queued. */
  inputMessageId?: string;
};

/**
 * Delete the streams settled agent-tool turns kept, except run `except`'s:
 * at the next agent-tool turn's start, and when the chat is cleared.
 */
export async function reclaimAgentToolStreams(
  deps: ChatDeps,
  except?: string
): Promise<void> {
  await deps.streams.list({ limit: 1 });
  const prefix = chatTurnStreamId(agentToolTurnId(""));
  const keep =
    except === undefined ? null : chatTurnStreamId(agentToolTurnId(except));
  const kept = deps.streams
    .__DO_NOT_USE_WILL_BREAK__sync()
    .listRows()
    .filter(
      (row) =>
        row.state !== "streaming" &&
        row.stream_id.startsWith(prefix) &&
        row.stream_id !== keep
    );
  for (const row of kept) await deps.streams.delete(row.stream_id);
}

/**
 * Start agent-tool run `runId` as one turn on `lane`: `message` is the
 * run's input as a user message. A second start of the same id joins the
 * run that is there.
 */
export async function startAgentToolTurn(
  deps: ChatDeps,
  lane: ChatLane,
  runId: string,
  message: UIMessage,
  options: {
    terminalOnly?: boolean;
    startMessageId: string | null;
    /** The turn's request body (the run's input, for the host's hooks). */
    body?: Record<string, unknown>;
  }
): Promise<void> {
  // The streams earlier agent-tool turns kept are reclaimed now.
  await reclaimAgentToolStreams(deps, runId);
  const agentTool: AgentToolTurnMeta = {
    runId,
    ...(options.terminalOnly ? { terminalOnly: true as const } : {}),
    startMessageId: options.startMessageId,
    inputMessageId: message.id
  };
  await submitTurn(
    deps,
    lane,
    {
      trigger: "server",
      messages: [message],
      // No client's tools: the run has no tab.
      clientTools: [],
      ...(options.body && { body: options.body })
    },
    {
      requestId: agentToolTurnId(runId),
      retain: true,
      metadata: {
        agentTool: agentTool as unknown as TaskJson,
        // The turn's stream is kept, completed, once its reply is stored,
        // as the release kept an agent-tool child's: a parent tails, re-
        // attaches or replays it by position. Reclaimed when the child's
        // next agent-tool turn starts.
        chat: { keepStream: true }
      }
    }
  );
}

/** The agent-tool metadata of run `requestId`, if it is an agent-tool turn. */
export function agentToolTurnOf(
  deps: ChatDeps,
  requestId: string
): AgentToolTurnMeta | undefined {
  const metadata = deps.tasks.peek(requestId)?.metadata as
    | { agentTool?: AgentToolTurnMeta }
    | undefined;
  return metadata?.agentTool;
}

/**
 * Record progress or a milestone on the agent-tool turn `requestId` (the
 * tool's `ChatModelCall.requestId`): one field of the run's metadata each,
 * one statement, kept after the run settles. Progress replaces the last;
 * each milestone is its own field, by its sequence. `false` when the turn is not one.
 */
export function recordAgentToolProgress(
  deps: ChatDeps,
  requestId: string,
  report:
    | { kind: "progress"; snapshot: AgentToolProgressSnapshot }
    | { kind: "milestone"; milestone: AgentToolMilestone }
): boolean {
  if (!agentToolTurnOf(deps, requestId)) return false;
  return deps.tasks.patchMetadata(
    requestId,
    "agentTool",
    report.kind === "progress"
      ? { progress: report.snapshot as unknown as TaskJson }
      : {
          [`milestone:${report.milestone.sequence}`]:
            report.milestone as unknown as TaskJson
        }
  );
}

/**
 * What a parent sees of run `runId`, or `null` when the child has no such
 * run. `collect` reads the output and summary of the reply a completed turn
 * stored.
 */
export function inspectAgentToolTurn(
  deps: ChatDeps,
  runId: string,
  collect: (messageId: string | undefined) => {
    output: unknown;
    summary: string | null;
  }
): AgentToolRunInspection | null {
  const id = agentToolTurnId(runId);
  const record = deps.tasks.peek(id);
  if (!record) return null;
  const own = ((record.metadata as { agentTool?: Record<string, unknown> })
    ?.agentTool ?? {}) as Record<string, unknown>;
  // A carried run too large for metadata keeps its fields in its input.
  const fields = own.carriedInInput
    ? {
        ...(deps.tasks.inputOf<{ agentToolCarried?: Record<string, unknown> }>(
          id
        )?.agentToolCarried ?? {}),
        ...own
      }
    : own;
  const progress = fields.progress as AgentToolProgressSnapshot | undefined;
  const milestones = Object.entries(fields)
    .filter(([key]) => key.startsWith("milestone:"))
    .map(([, milestone]) => milestone as AgentToolMilestone)
    .sort((left, right) => left.at - right.at);
  const base = {
    runId,
    requestId: id,
    streamId: chatTurnStreamId(id),
    startedAt: record.createdAt,
    ...(progress ? { progress } : {}),
    ...(milestones.length ? { milestones } : {})
  };
  // A cancel is the run's end as soon as it is asked, with its reason; its
  // turn leaves the lane when it comes up.
  const cancelled = fields.cancelled as string | undefined;
  if (record.status === "pending" || record.status === "running") {
    return cancelled === undefined
      ? { ...base, status: "running" }
      : { ...base, status: "aborted", error: cancelled };
  }
  if (record.status === "aborted" || record.status === "skipped") {
    // The error is the reason the caller gave, or the reason the run was
    // ended for (a cleared chat). A stop with no reason (a tab's cancel)
    // leaves only the status as its reason, and reports no error, as the
    // release did.
    // So does a run a host stopped with no reason before it started: the
    // host records that it was withdrawn, which is its own word, not a
    // caller's. For a run that had started, the word is a caller's reason.
    const error =
      cancelled ??
      (record.reason === record.status ||
      (record.reason === "withdrawn" && record.attempt === 0)
        ? undefined
        : record.reason);
    return { ...base, status: "aborted", ...(error ? { error } : {}) };
  }
  const result = record.result as ChatTurnResult | undefined;
  // A run carried forward from a released version keeps its result here.
  const kept = fields.result as
    | { output?: unknown; summary?: string }
    | undefined;
  if (record.status === "completed" && kept) {
    return {
      ...base,
      status: "completed",
      ...(kept.output !== undefined && { output: kept.output }),
      ...(kept.summary !== undefined && { summary: kept.summary })
    };
  }
  if (record.status === "error" || result?.status === "error") {
    return {
      ...base,
      status: "error",
      error: result?.error ?? record.error?.message ?? "Agent tool run failed"
    };
  }
  if (result?.status === "aborted" || result?.status === "skipped") {
    return { ...base, status: "aborted" };
  }
  const { output, summary } = collect(result?.messageId);
  return {
    ...base,
    status: "completed",
    output,
    ...(summary !== null ? { summary } : {})
  };
}

/**
 * How many of turn `id`'s first chunks a recovery declined to keep: kept on
 * the run once it settled, on its checkpoint while it runs.
 */
function discardedOf(deps: ChatDeps, id: string): number {
  return (
    ((
      deps.tasks.peek(id)?.metadata?.agentTool as
        | { discarded?: unknown }
        | undefined
    )?.discarded as number | undefined) ??
    deps.tasks.checkpointOf<number>(id, "chat:discarded") ??
    0
  );
}

/**
 * Run `runId`'s chunks after `afterSequence`. While the run is live they
 * are its stream's, numbered by their place in it. Once it settled the
 * cutover dropped the stream: the stored reply's chunks, numbered from 0.
 */
export async function agentToolTurnChunks(
  deps: ChatDeps,
  runId: string,
  options?: { afterSequence?: number }
): Promise<AgentToolStoredChunk[]> {
  const id = agentToolTurnId(runId);
  const streamId = chatTurnStreamId(id);
  // Its stream is kept once the reply is stored (until the child's next
  // agent-tool turn starts): none, nothing to read.
  if ((await deps.streams.status(streamId)) === null) return [];
  // What this isolate buffered is written first.
  deps.streams.__DO_NOT_USE_WILL_BREAK__sync().flush(streamId);
  // What a recovery declined to keep is not replayed (the positions stay).
  const from = Math.max(
    (options?.afterSequence ?? -1) + 1,
    discardedOf(deps, id)
  );
  const chunks: AgentToolStoredChunk[] = [];
  let bytes = 0;
  const stop = new AbortController();
  try {
    for await (const batch of deps.streams.readBatches(streamId, {
      from,
      signal: stop.signal,
      onUpToDate: () => stop.abort()
    })) {
      for (const item of batch) {
        // Progress is transient: it reached whoever followed the run while
        // it ran (the run's stream holds it, so a parent's tail sees it),
        // and it is not part of what a later reader is replayed.
        if (
          (item.chunk as { type?: unknown }).type === AGENT_TOOL_PROGRESS_PART
        ) {
          continue;
        }
        const body = JSON.stringify(item.chunk);
        // One reply holds at most REPLAY_PAGE_BYTES of bodies (at least one
        // chunk): the reader asks again after the last it got.
        const size = utf8Length(body);
        if (chunks.length > 0 && bytes + size > REPLAY_PAGE_BYTES) {
          stop.abort();
          break;
        }
        bytes += size;
        chunks.push({ sequence: item.seq, body });
      }
      if (stop.signal.aborted) break;
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  }
  return chunks;
}

/**
 * Follow run `runId`'s live stream from after `afterSequence`: newline-
 * delimited `{ sequence, body }` lines, each chunk as the stream is woken
 * with it, until the run's turn settles. `null` when the turn has no stream
 * open (not started yet, or settled): the parent reads chunks then.
 */
export async function tailAgentToolTurn(
  deps: ChatDeps,
  runId: string,
  options: { afterSequence?: number; signal?: AbortSignal } = {}
): Promise<ReadableStream<Uint8Array> | null> {
  const streamId = chatTurnStreamId(agentToolTurnId(runId));
  if ((await deps.streams.status(streamId))?.state !== "streaming") {
    return null;
  }
  const stop = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, stop.signal])
    : stop.signal;
  const encoder = new TextEncoder();
  const line = (sequence: number, chunk: unknown) =>
    `${JSON.stringify({ sequence, body: JSON.stringify(chunk) })}\n`;
  let reader: AsyncGenerator<{ seq: number; chunk: unknown }[]> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // What a recovery declined to keep is left out here too, for a
      // parent whose place is before it.
      reader ??= deps.streams.readBatches(streamId, {
        from: Math.max(
          (options.afterSequence ?? -1) + 1,
          discardedOf(deps, agentToolTurnId(runId))
        ),
        signal
      }) as AsyncGenerator<{ seq: number; chunk: unknown }[]>;
      try {
        const next = await reader.next();
        if (next.done) {
          controller.close();
          return;
        }
        const batch = next.value;
        controller.enqueue(
          encoder.encode(
            batch.map((item) => line(item.seq, item.chunk)).join("")
          )
        );
      } catch (error) {
        // A stop of the read ends the tail; a stream deleted as the turn
        // settled ends it as a settled stream does.
        if (signal.aborted || error instanceof StreamNotFoundError) {
          controller.close();
        } else controller.error(error);
      }
    },
    cancel() {
      stop.abort();
    }
  });
}

/**
 * Released run `runId`, still open in its version's table (its turn is
 * still to be carried), or `null`.
 */
export function releasedAgentToolRunWaiting(
  sql: SqlStorage,
  table: string,
  runId: string
): { startedAt: number } | null {
  const exists =
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        table
      )
      .toArray().length > 0;
  if (!exists) return null;
  const row = sql
    .exec(
      `SELECT started_at FROM ${table} WHERE run_id = ? AND status IN ('running', 'starting') LIMIT 1`,
      runId
    )
    .toArray()[0] as { started_at: number } | undefined;
  return row ? { startedAt: row.started_at } : null;
}

/**
 * The open agent-tool run a released version kept for its turn
 * `requestId`, if any: the upgrade step that carries that turn starts its
 * run under {@link agentToolTurnId} of it, so the run carries on.
 */
export function releasedAgentToolRunOfRequest(
  sql: SqlStorage,
  table: string,
  requestId: string
): { runId: string; terminalOnly: boolean } | null {
  const exists =
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        table
      )
      .toArray().length > 0;
  if (!exists) return null;
  const row = sql
    .exec(
      `SELECT run_id, event_delivery FROM ${table} WHERE request_id = ? AND status IN ('running', 'starting') LIMIT 1`,
      requestId
    )
    .toArray()[0] as
    | { run_id: string; event_delivery: string | null }
    | undefined;
  return row
    ? { runId: row.run_id, terminalOnly: row.event_delivery === "terminal" }
    : null;
}

/** The most released runs one page of the carry reads. */
const CARRY_PAGE_ROWS = 200;
/** The most run ids one delete of carried rows names. */
const CARRY_DELETE_IDS = 50;
/** About how much stored output one page of the carry reads. */
const CARRY_PAGE_BYTES = 4 * 1024 * 1024;

/**
 * Carry the agent-tool runs a released version kept in its own tables onto
 * the chat turn runs this version reads, once, then remove the tables.
 * Every settled run is carried: this version keeps every agent-tool run,
 * so an agent made here that ran as many holds as many. A run that was
 * still running is carried as an error: nothing of this version owns its
 * turn.
 */
export async function carryForwardAgentToolRuns(
  deps: ChatDeps,
  sql: SqlStorage,
  tables: { runs: string; milestones: string },
  definition: string,
  /**
   * Whether the released turn of request `requestId` still waits to be
   * carried: its run stays in the table until that step keys it under the
   * run's id (and calls this again).
   */
  pendingTurn: (requestId: string) => boolean = () => false,
  /** Remove a release's table once its rows are carried. Default: empty it. */
  remove: (table: string) => void = (table) => {
    if (sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length > 0) {
      sql.exec(`DELETE FROM ${table}`);
    }
  }
): Promise<void> {
  const exists = (name: string) =>
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        name
      )
      .toArray().length > 0;
  if (!exists(tables.runs)) return;
  if (sql.exec(`SELECT 1 FROM ${tables.runs} LIMIT 1`).toArray().length === 0) {
    return;
  }
  // Tasks' own reads below need it started (its tables migrated): this
  // runs from a constructor.
  await deps.tasks.get(agentToolTurnId(""));
  type ReleasedRun = {
    run_id: string;
    request_id: string | null;
    status: string;
    output_json: string | null;
    summary: string | null;
    error_message: string | null;
    started_at: number;
    completed_at: number | null;
    progress_json: string | null;
    last_signal_at: number | null;
    event_delivery: string | null;
  };
  const parse = (json: string | null): unknown => {
    if (json === null) return undefined;
    try {
      return JSON.parse(json);
    } catch {
      return undefined;
    }
  };
  // A delete is issued only when it has a row to remove: a statement that
  // writes nothing is not sent (in a sub-agent it is not harmless).
  const deleteRows = (
    table: string,
    where: string,
    ...bindings: string[]
  ): void => {
    if (
      sql
        .exec(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`, ...bindings)
        .toArray().length > 0
    ) {
      sql.exec(`DELETE FROM ${table} WHERE ${where}`, ...bindings);
    }
  };
  // The rows are read a page at a time, by run id: a sub-agent reused for
  // very many runs is not loaded whole. A page is at most
  // CARRY_PAGE_ROWS runs and about CARRY_PAGE_BYTES of what they stored
  // (one run at least).
  // `after` is the last run id carried, or null before the first page (an
  // empty id is an id like any other).
  const hasMilestones = exists(tables.milestones);
  const pageAfter = (after: string | null): ReleasedRun[] => {
    const sizes = sql
      .exec(
        `SELECT run_id, COALESCE(LENGTH(output_json), 0) + COALESCE(LENGTH(summary), 0) + COALESCE(LENGTH(progress_json), 0)${
          hasMilestones
            ? ` + COALESCE((SELECT SUM(COALESCE(LENGTH(data_json), 0)) FROM ${tables.milestones} m WHERE m.run_id = r.run_id), 0)`
            : ""
        } AS size
         FROM ${tables.runs} r ${after === null ? "" : "WHERE run_id > ?"} ORDER BY run_id LIMIT ${CARRY_PAGE_ROWS}`,
        // The first page has no lower bound; a later one seeks past the
        // last id carried.
        ...(after === null ? [] : [after])
      )
      .toArray() as { run_id: string; size: number }[];
    if (sizes.length === 0) return [];
    let last = sizes[0].run_id;
    let bytes = sizes[0].size;
    for (const next of sizes.slice(1)) {
      if (bytes + next.size > CARRY_PAGE_BYTES) break;
      bytes += next.size;
      last = next.run_id;
    }
    return sql
      .exec(
        `SELECT run_id, request_id, status, output_json, summary, error_message, started_at, completed_at, progress_json, last_signal_at, event_delivery
         FROM ${tables.runs} WHERE run_id >= ? AND run_id <= ? ORDER BY run_id`,
        sizes[0].run_id,
        last
      )
      .toArray() as ReleasedRun[];
  };
  const milestonesIn = (
    first: string,
    last: string
  ): Map<string, AgentToolMilestone[]> => {
    const milestones = new Map<string, AgentToolMilestone[]>();
    if (!hasMilestones) return milestones;
    for (const row of sql
      .exec(
        `SELECT run_id, sequence, name, data_json, at FROM ${tables.milestones}
         WHERE run_id >= ? AND run_id <= ? ORDER BY sequence`,
        first,
        last
      )
      .toArray() as {
      run_id: string;
      sequence: number;
      name: string;
      data_json: string | null;
      at: number;
    }[]) {
      const list = milestones.get(row.run_id) ?? [];
      list.push({
        name: row.name,
        sequence: row.sequence,
        at: row.at,
        ...(row.data_json !== null && { data: parse(row.data_json) })
      } as AgentToolMilestone);
      milestones.set(row.run_id, list);
    }
    return milestones;
  };
  const interrupted: string[] = [];
  // Runs whose released turn is still to be carried: kept for that step.
  let waiting = 0;
  let after: string | null = null;
  for (;;) {
    const page = pageAfter(after);
    if (page.length === 0) break;
    const last = page[page.length - 1].run_id;
    const milestones = milestonesIn(page[0].run_id, last);
    const waitingHere = new Set<string>();
    for (const row of page) {
      const fields: Record<string, unknown> = {
        runId: row.run_id,
        startMessageId: null,
        ...(row.event_delivery === "terminal" && { terminalOnly: true }),
        ...(row.progress_json !== null && {
          progress: {
            ...(parse(row.progress_json) as object),
            at: row.last_signal_at ?? row.started_at
          }
        })
      };
      for (const milestone of milestones.get(row.run_id) ?? []) {
        fields[`milestone:${milestone.sequence}`] = milestone;
      }
      const status =
        row.status === "completed"
          ? "completed"
          : row.status === "aborted"
            ? "aborted"
            : "error";
      const open = row.status === "running" || row.status === "starting";
      // Its turn carried on under the run's id by the upgrade step: that run
      // is the run's now. What the row kept goes onto it.
      if (open && deps.tasks.peek(agentToolTurnId(row.run_id))) {
        const { runId: _runId, startMessageId: _start, ...kept } = fields;
        if (Object.keys(kept).length > 0) {
          deps.tasks.patchMetadata(
            agentToolTurnId(row.run_id),
            "agentTool",
            kept as Record<string, TaskJson>
          );
        }
        continue;
      }
      if (open && row.request_id !== null && pendingTurn(row.request_id)) {
        waiting++;
        waitingHere.add(row.run_id);
        continue;
      }
      if (status === "error" && row.request_id !== null && open) {
        interrupted.push(row.request_id);
      }
      if (status === "completed") {
        const output = parse(row.output_json);
        fields.result = {
          ...(output !== undefined && { output }),
          ...(row.summary !== null && { summary: row.summary })
        };
      }
      const record = (agentTool: Record<string, unknown>) => ({
        runId: agentToolTurnId(row.run_id),
        definition,
        status: status as "completed" | "aborted" | "error",
        attempt: 1,
        retain: true,
        metadata: { agentTool: agentTool as TaskJson },
        ...(status === "error" && {
          error:
            row.error_message ??
            (row.status === "running" || row.status === "starting"
              ? "Agent tool run was interrupted by an upgrade."
              : "Agent tool run failed")
        }),
        ...(status === "aborted" &&
          row.error_message !== null && { error: row.error_message }),
        ...(status === "completed" && {
          result: {
            requestId: agentToolTurnId(row.run_id),
            status: "completed"
          }
        }),
        createdAt: row.started_at,
        settledAt: row.completed_at ?? Date.now()
      });
      try {
        await deps.tasks.importRun(record(fields));
      } catch {
        // Too large for a run's metadata (a big output, many milestones): it
        // is kept whole in the run's input, which holds far more and which a
        // carried run never reads again.
        await deps.tasks.importRun({
          ...record({
            runId: row.run_id,
            startMessageId: null,
            carriedInInput: true
          }),
          input: { agentToolCarried: fields as TaskJson }
        });
      }
    }
    // The page's rows are runs now: they go from the release's tables, so
    // a start cut short carries on from here and holds no row twice. By
    // id, a few at a time: a statement binds a limited number of values,
    // and the rows that wait may be many.
    const carried = page
      .map((row) => row.run_id)
      .filter((runId) => !waitingHere.has(runId));
    for (let at = 0; at < carried.length; at += CARRY_DELETE_IDS) {
      const ids = carried.slice(at, at + CARRY_DELETE_IDS);
      const these = `run_id IN (${ids.map(() => "?").join(", ")})`;
      if (exists(tables.milestones)) {
        deleteRows(tables.milestones, these, ...ids);
      }
      deleteRows(tables.runs, these, ...ids);
    }
    after = last;
  }
  // A turn of a run carried as an error is not the run's any more: if the
  // upgrade carried it on as a chat turn, it stops, so it calls no model.
  for (const requestId of interrupted) {
    const status = deps.tasks.peek(requestId)?.status;
    if (status === "pending" || status === "running") {
      await cancelTurn(
        deps,
        requestId,
        "Agent tool run was interrupted by an upgrade."
      );
    }
  }
  // Everything else is carried: only the waiting rows stay, for the step
  // that carries their turns.
  if (waiting > 0) return;
  // Every row is a run here: the release's tables go (milestones first:
  // they name runs).
  if (exists(tables.milestones)) remove(tables.milestones);
  remove(tables.runs);
}

/**
 * Note that the turn `id`, if it is an agent-tool run's and not yet over,
 * was stopped for `reason`: the run reports that reason. Marked at once,
 * before the lane acts on the stop, so a parent reads it first.
 */
export function noteAgentToolStop(
  deps: ChatDeps,
  id: string,
  reason: string
): void {
  const record = deps.tasks.peek(id);
  if (
    record?.metadata?.agentTool !== undefined &&
    (record.status === "pending" || record.status === "running")
  ) {
    deps.tasks.patchMetadata(id, "agentTool", { cancelled: reason });
  }
}

/** Cancel run `runId`: it ends `aborted` with `reason`, from any state. */
export function cancelAgentToolTurn(
  deps: ChatDeps,
  runId: string,
  reason: string
): Promise<boolean> {
  const id = agentToolTurnId(runId);
  noteAgentToolStop(deps, id, reason);
  return cancelTurn(deps, id, reason);
}

/**
 * `reportProgress` for the agent-tool run whose turn runs now (`running`
 * names it): frames coalesced as the release did, kept on the run's
 * metadata and put on its live reply, so a parent following it and the
 * agent's tabs see them as they come.
 */
export function agentToolProgressEmitter(
  deps: () => ChatDeps,
  running: () => string | null
): AgentToolProgressEmitter {
  return new AgentToolProgressEmitter({
    resolveActiveRun: () => {
      const requestId = running();
      if (!requestId) return null;
      const meta = agentToolTurnOf(deps(), requestId);
      return meta ? { runId: meta.runId, requestId } : null;
    },
    broadcast: (_requestId, body) => {
      liveTurnsOf(deps().streams)
        .get(deps().session ?? "")
        ?.inject(JSON.parse(body) as UIMessageChunk);
    },
    persistSnapshot: (runId, snapshot, at) => {
      recordAgentToolProgress(deps(), agentToolTurnId(runId), {
        kind: "progress",
        snapshot: { ...snapshot, at }
      });
    },
    persistMilestone: (runId, name, data, at) => {
      const id = agentToolTurnId(runId);
      const fields = (
        deps().tasks.peek(id)?.metadata as
          | { agentTool?: Record<string, unknown> }
          | undefined
      )?.agentTool;
      const sequence = Object.keys(fields ?? {}).filter((key) =>
        key.startsWith("milestone:")
      ).length;
      recordAgentToolProgress(deps(), id, {
        kind: "milestone",
        milestone: {
          name,
          sequence,
          at,
          ...(data !== undefined && { data })
        } as AgentToolMilestone
      });
      return sequence;
    }
  });
}

/**
 * The messages run `runId`'s output is made from: from its input message
 * on (a turn that ended while it was queued is not the run's), else what
 * came after the newest message when it was submitted.
 */
export function agentToolRunMessages<TMessage extends { id: string }>(
  messages: readonly TMessage[],
  meta: { startMessageId: string | null; inputMessageId?: string } | undefined
): TMessage[] {
  const inputAt = meta?.inputMessageId
    ? messages.findIndex((m) => m.id === meta.inputMessageId)
    : -1;
  const start = meta?.startMessageId
    ? messages.findIndex((m) => m.id === meta.startMessageId)
    : -1;
  return inputAt >= 0 ? messages.slice(inputAt) : messages.slice(start + 1);
}

/**
 * Tails of agent-tool turns that were asked for before the turn opened its
 * stream: the turn's first frame to the agent's tabs wakes them.
 */
export class AgentToolTails {
  /** Tails waiting for a turn's stream to open, by the turn's id. */
  readonly #waits = new Map<string, Set<() => void>>();

  /** Whether each streaming agent-tool turn's run is terminal-only. */
  readonly #terminalOnly = new Map<string, boolean>();

  /** Whether any tail waits (the agent's frames are then watched). */
  get waiting(): boolean {
    return this.#waits.size > 0;
  }

  /**
   * A frame the agent is about to send its tabs. An agent-tool turn's frame
   * wakes the tails waiting for that turn's stream, and a chunk of a
   * terminal-only run is not for the agent's tabs (`"suppress"`).
   */
  frame(deps: ChatDeps, msg: string): "suppress" | "send" {
    let frame: { type?: unknown; id?: unknown; done?: unknown };
    try {
      frame = JSON.parse(msg) as typeof frame;
    } catch {
      return "send";
    }
    if (
      frame.type !== "cf_agent_use_chat_response" ||
      typeof frame.id !== "string"
    ) {
      return "send";
    }
    const waiting = this.#waits.get(frame.id);
    if (waiting) {
      this.#waits.delete(frame.id);
      for (const wake of waiting) wake();
    }
    // The end is for the tabs; the turn is forgotten with it.
    if (frame.done === true) {
      this.#terminalOnly.delete(frame.id);
      return "send";
    }
    // One read of the run for all its chunks, not one per chunk.
    let terminalOnly = this.#terminalOnly.get(frame.id);
    if (terminalOnly === undefined) {
      terminalOnly = agentToolTurnOf(deps, frame.id)?.terminalOnly === true;
      this.#terminalOnly.set(frame.id, terminalOnly);
    }
    return terminalOnly ? "suppress" : "send";
  }

  /**
   * Run `runId`'s tail. Returned at once, so the parent's deadlines apply
   * from here: a turn that has not opened its stream is waited for in the
   * first read.
   */
  async tail(
    deps: ChatDeps,
    runId: string,
    options?: { afterSequence?: number; signal?: AbortSignal },
    /** How the run's stored chunks are read (the host's own method). */
    chunks: (options: {
      afterSequence?: number;
    }) => Promise<AgentToolStoredChunk[]> = (page) =>
      agentToolTurnChunks(deps, runId, page)
  ): Promise<ReadableStream<Uint8Array>> {
    const tail = await tailAgentToolTurn(deps, runId, options);
    if (tail) return tail;
    let inner: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        inner ??= (
          await this.#onceOpen(deps, runId, options, chunks)
        ).getReader();
        const next = await inner.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: async (reason) => {
        await inner?.cancel(reason);
      }
    });
  }

  /**
   * Run `runId`'s tail once its turn has opened its stream (its first frame
   * wakes the wait), or the chunks it has when it ended or was stopped.
   */
  async #onceOpen(
    deps: ChatDeps,
    runId: string,
    options: { afterSequence?: number; signal?: AbortSignal } | undefined,
    chunks: (options: {
      afterSequence?: number;
    }) => Promise<AgentToolStoredChunk[]>
  ): Promise<ReadableStream<Uint8Array>> {
    const id = agentToolTurnId(runId);
    const open = () => {
      const status = deps.tasks.peek(id)?.status;
      return status === "pending" || status === "running";
    };
    if (open() && !options?.signal?.aborted) {
      let wake!: () => void;
      const started = new Promise<void>((resolve) => (wake = resolve));
      const waits = this.#waits.get(id) ?? new Set();
      waits.add(wake);
      this.#waits.set(id, waits);
      const stopped = new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), {
          once: true
        })
      );
      try {
        await Promise.race([
          started,
          deps.tasks.wait(id).then(() => {}),
          stopped
        ]);
      } finally {
        waits.delete(wake);
        if (waits.size === 0 && this.#waits.get(id) === waits) {
          this.#waits.delete(id);
        }
      }
      if (!options?.signal?.aborted) {
        const tail = await tailAgentToolTurn(deps, runId, options);
        if (tail) return tail;
      }
    }
    // Not streaming: the chunks there are, page by page, then the end.
    const encoder = new TextEncoder();
    let after = options?.afterSequence;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const page = await chunks({
          ...(after !== undefined && { afterSequence: after })
        });
        if (page.length === 0) {
          controller.close();
          return;
        }
        after = page[page.length - 1].sequence;
        controller.enqueue(
          encoder.encode(
            page.map((chunk) => `${JSON.stringify(chunk)}\n`).join("")
          )
        );
      }
    });
  }
}
