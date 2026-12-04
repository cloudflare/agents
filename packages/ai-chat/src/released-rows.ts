/**
 * Rows an `@cloudflare/ai-chat` release before the chat module left: each is
 * turned into the chat module's own and dropped. Nothing here runs a turn;
 * a turn that release left cut off becomes a turn on the chat's lane.
 */
import type { UIMessage } from "ai";
import {
  FIBER_TASK,
  removeEmptyReleaseTable,
  removeReleaseTable,
  setSessionConfig
} from "agents/internal";
import type { TaskJson, Tasks } from "agents/tasks";
import type { Session } from "agents/sessions";
import {
  CHAT_LAST_TERMINAL_KEY,
  CHAT_RECOVERY_INCIDENT_KEY_PREFIX,
  CHAT_RECOVERY_TASK_NAME,
  CHAT_REQUEST_CONTEXT_KEY,
  RELEASED_AI_CHAT_AGENT_TOOL_TABLES,
  ReplyStreams,
  agentToolTurnId,
  carryForwardAgentToolRuns,
  clientResolvableToolNames,
  createChatRecoveryTaskDefinition,
  createChatTurnTaskDefinition,
  planInterruptedTurn,
  reconcileOrphanPartial,
  recordRecentChatTerminal,
  releasedAgentToolRunOfRequest,
  requestContextFromLegacy,
  resolveChatRecoveryConfig,
  settleInterruptedReply,
  storableRequestContext,
  submitTurn,
  unwrapChatFiberSnapshot,
  type ChatDeps,
  type ChatFrames,
  type ChatLane,
  type ChatRecoveryConfig,
  type ChatRecoveryContext,
  type ChatRecoveryOptions,
  type ChatRecoveryTaskHooks,
  type ChatRecoveryTaskInput,
  type ChatTerminalRecord,
  type ClientToolSchema,
  type MessagePart,
  type OrphanPersistStore
} from "agents/chat";
import { nanoid } from "nanoid";

/** What a released version scheduled a retry with. */
export type ChatRecoveryRetryData = {
  targetUserId?: string;
  originalRequestId?: string;
  originMessageIds?: string[];
  incidentId?: string;
  lastBody?: Record<string, unknown> | null;
  lastClientTools?: ClientToolSchema[] | null;
};

/** What a released version scheduled a continue with. */
export type ChatRecoveryContinueData = {
  targetAssistantId?: string;
  originalRequestId?: string;
  originMessageIds?: string[];
  incidentId?: string;
  lastBody?: Record<string, unknown> | null;
  lastClientTools?: ClientToolSchema[] | null;
};

/** What the carry needs of the agent that holds the rows. */
type ReleasedRowsHost = {
  storage: DurableObjectStorage;
  tasks: Tasks;
  session: Session;
  /** The name the agent registers the chat module's turn definition under. */
  definition: string;
  /** The name a release ran its chat turns under (fiber and Task). */
  fiberName: string;
  deps(): ChatDeps;
  lane(): ChatLane;
  frames: ChatFrames;
  messages(): UIMessage[];
  persistMessages(messages: UIMessage[]): Promise<void>;
  requestContext(): {
    clientTools?: ClientToolSchema[];
    body?: Record<string, unknown>;
  };
  repairInterruptedToolPart(
    part: UIMessage["parts"][number]
  ): UIMessage["parts"][number];
  onChatRecovery(
    context: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions | void>;
  recoveryConfig(): ChatRecoveryConfig;
  setRecovering(active: false): Promise<void>;
  isFacet(): boolean;
};

export class ReleasedRows {
  /**
   * The reply streams a release left (its stream tables, a stream cut off
   * mid-reply): read only to carry that release's turn onto the chat's lane.
   * Every turn since writes the chat module's stream.
   */
  readonly streams: ReplyStreams;

  /** The released agent-tool run tables carried forward (reads await it). */
  private agentToolRunsCarried: Promise<void> | undefined;

  constructor(private readonly host: ReleasedRowsHost) {
    this.streams = new ReplyStreams({
      streamStarted: () => {},
      streamEnded: () => {},
      originMessageIds: () => undefined,
      transaction: (fn) => host.storage.transactionSync(fn)
    });
  }

  /**
   * The two Task definitions a release ran its turns and recoveries under.
   * Only a run that release left runs here: it is carried onto the chat's
   * lane. No release queued requests on them, and none of their runs park
   * or back off.
   */
  definitions(fiber: {
    keepAliveWhile<T>(fn: () => Promise<T>): Promise<T>;
    withStash: Parameters<typeof createChatTurnTaskDefinition>[0]["withStash"];
  }) {
    // SAFETY: the release's recovery engine was the sole producer of each
    // callback's payload and Tasks kept it verbatim, so the callback name
    // selects the matching input type.
    const attempts: ChatRecoveryTaskHooks = {
      _chatRecoveryContinue: (data) =>
        this.carryRecovery("continue", data as ChatRecoveryContinueData),
      _chatRecoveryRetry: (data) =>
        this.carryRecovery("retry", data as ChatRecoveryRetryData)
    };
    return {
      turn: createChatTurnTaskDefinition({
        storage: this.host.storage,
        snapshotKey: "__cfAIChatFiberSnapshot",
        keepAliveWhile: fiber.keepAliveWhile,
        withStash: fiber.withStash,
        recover: (turn) => this.recoverTurn(turn),
        replay: async () => {},
        parkUntil: () => {},
        laneHeldForRecovery: () => false,
        backingOff: () => {},
        holdParksUntil: () => {},
        attempts
      }),
      recovery: createChatRecoveryTaskDefinition(attempts)
    };
  }

  /**
   * The upgrade from a released version: each step turns rows that version
   * kept into the chat module's own, and drops them. Runs in the
   * constructor, before the Tasks capability starts runs, so a run it
   * creates is there when the lane is drained. Each step is cheap when it
   * has nothing to do (one read that finds no table or no row).
   */
  upgrade(releaseRan: boolean): void {
    // ai-chat 0.12.x: the last turn that ended in an error → the recent
    // terminals, which a tab that loads afterwards is told from.
    this.carryLastTerminal();
    // ai-chat 0.12.x: a turn left cut off (fiber row, incident, recovery
    // runs, stream rows) → a chat-turn run under its request id
    // (turn-task's step goes here).
    // ai-chat 0.12.x: the agent-tool run tables → chat-turn runs
    // `agent-tool:<runId>`, then the tables are dropped.
    // Only where that release ran since this version last carried: its
    // tables are not read at any other start.
    if (releaseRan) {
      this.agentToolRunsCarried = this.carryForwardAgentToolChildRuns();
    }
  }

  /**
   * The carry-forward of the released run tables, finished. A carry that
   * failed is logged, not thrown at every read: the runs it carried read
   * as they are.
   */
  async agentToolCarry(): Promise<void> {
    try {
      await this.agentToolRunsCarried;
    } catch (error) {
      console.error(
        "[AIChatAgent] agent-tool runs carry-forward failed",
        error
      );
    }
  }

  /** The agent-tool runs a released version kept, onto this version's runs. */
  async carryForwardAgentToolChildRuns(): Promise<void> {
    await carryForwardAgentToolRuns(
      this.host.deps(),
      this.host.storage.sql,
      RELEASED_AI_CHAT_AGENT_TOOL_TABLES,
      this.host.definition,
      (requestId) => this.turnWaits(requestId),
      // The runs' rows are still there, carried; the milestones' table
      // may hold none.
      (table) =>
        releasedRowsIn(this.host.storage.sql, table) === 0
          ? removeEmptyReleaseTable(this.host.storage, table)
          : removeReleaseTable(this.host.storage, table)
    );
  }

  private carryLastTerminal(): void {
    const kv = this.host.storage.kv;
    const last = kv.get<ChatTerminalRecord>(CHAT_LAST_TERMINAL_KEY);
    if (last === undefined) return;
    recordRecentChatTerminal(kv, {
      id: last.requestId,
      body: last.body,
      done: true,
      error: true,
      ...(last.messageIds && { messageIds: last.messageIds })
    });
    kv.delete(CHAT_LAST_TERMINAL_KEY);
  }

  /** Whether a released turn of `requestId` is still to be carried. */
  private turnWaits(requestId: string): boolean {
    const fiber = this.host.fiberName;
    for (const record of this.host.tasks.peekList({
      definition: [fiber, CHAT_RECOVERY_TASK_NAME, FIBER_TASK],
      status: ["pending", "running"]
    })) {
      if (
        (record.metadata as { requestId?: unknown } | undefined)?.requestId ===
        requestId
      ) {
        return true;
      }
      const input = this.host.tasks.inputOf<{
        name?: unknown;
        data?: { originalRequestId?: unknown };
      }>(record.runId);
      // A released turn scheduled for recovery, or its fiber row carried
      // onto Tasks.
      if (
        input?.data?.originalRequestId === requestId ||
        input?.name === `${fiber}:${requestId}`
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * A released turn that is not carried on (the app declined it, or the
   * conversation moved on): its request ends, and an agent-tool run it
   * belonged to ends as an error, so its parent stops waiting.
   */
  private async endUncarriedTurn(
    requestId: string,
    key: { requestId: string; metadata?: Record<string, TaskJson> }
  ): Promise<void> {
    this.host.frames.endUnstarted(null, requestId, "aborted");
    if (!key.metadata) return;
    await this.host.tasks.importRun({
      runId: key.requestId,
      definition: this.host.definition,
      status: "error",
      attempt: 1,
      retain: true,
      metadata: key.metadata,
      error: "Agent tool run was not recovered after the upgrade.",
      createdAt: Date.now()
    });
    await this.carryForwardAgentToolChildRuns();
  }

  /**
   * The run id and metadata a released turn of `requestId` is carried
   * under: its open agent-tool run's, so that run carries on, or its own.
   */
  private carriedTurnKey(requestId: string): {
    requestId: string;
    metadata?: Record<string, TaskJson>;
  } {
    const run = releasedAgentToolRunOfRequest(
      this.host.storage.sql,
      RELEASED_AI_CHAT_AGENT_TOOL_TABLES.runs,
      requestId
    );
    if (!run) return { requestId };
    return {
      requestId: agentToolTurnId(run.runId),
      metadata: {
        agentTool: {
          runId: run.runId,
          startMessageId: null,
          ...(run.terminalOnly && { terminalOnly: true })
        },
        // Its reply's stream is kept for its parent, as every agent-tool
        // turn's is.
        chat: { keepStream: true }
      }
    };
  }

  /**
   * Rebuild the reply an orphaned stream holds and store it
   * (`ReplyStreams.persistOrphan`). Each write goes through
   * `persistMessages`, which broadcasts it.
   * @internal
   */
  async persistOrphanedStream(streamId: string): Promise<void> {
    await this.streams.persistOrphan(streamId, {
      store: this.orphanStore(),
      settle: (message) => this.settleInterruptedReply(message),
      // A stream from before #1691 recorded no id: it continued the last
      // assistant message, and holds only its own parts.
      legacyMessageId: () => this.findLastAssistantMessage()?.id,
      mergeLegacy: reconcileOrphanPartial
    });
  }

  /**
   * Settle the tool calls a cut-off reply left unanswered (the shared
   * `settleInterruptedReply`): a call no client is known to own becomes an
   * errored result through {@link repairInterruptedToolPart}.
   */
  settleInterruptedReply(message: UIMessage): UIMessage {
    return settleInterruptedReply(message, {
      repairPart: (part) => this.host.repairInterruptedToolPart(part),
      clientToolNames: clientResolvableToolNames(
        this.host.requestContext().clientTools
      )
    });
  }

  /**
   * The orphan-persist store adapter. Orphan-persist steps **(c)/(d)** route
   * through the shared `OrphanPersistStore` seam, backed by ai-chat's
   * `this.host.messages()`
   * array + the existing `persistMessages` whole-array write path, so
   * reconcile/sanitize/row-size/broadcast all stay intact. Each mutating call
   * is exactly one `persistMessages` invocation; `parentId` is unused (a flat
   * array has no tree to attach to).
   * @internal
   */
  private orphanStore(): OrphanPersistStore {
    return {
      getMessage: (id) => this.host.messages().find((m) => m.id === id) ?? null,
      appendMessage: async (message) => {
        await this.host.persistMessages([...this.host.messages(), message]);
      },
      updateMessage: async (message) => {
        await this.host.persistMessages(
          this.host.messages().map((m) => (m.id === message.id ? message : m))
        );
      }
    };
  }

  /**
   * A turn a release before the chat module left cut off (its Tasks run or
   * its fiber row, replayed here): carried onto the chat's lane as a turn of
   * its own, under its request id. The app's `onChatRecovery` is asked
   * first, as the release asked it. Replaying it again finds the turn
   * carried and does nothing.
   */
  async recoverTurn(turn: {
    requestId: string;
    persisted: unknown;
    createdAt: number;
    ended?: { incidentId: string; delivery: number };
    attempt?: (attempt: ChatRecoveryTaskInput) => boolean;
  }): Promise<void> {
    const { requestId } = turn;
    const key = this.carriedTurnKey(requestId);
    if (await this.host.tasks.get(key.requestId)) return;
    const { snapshot, user } = unwrapChatFiberSnapshot<"ai-chat-turn">(
      "__cfAIChatFiberSnapshot",
      turn.persisted,
      "ai-chat-turn"
    );
    const body = snapshot?.lastBody ?? this.host.requestContext().body;
    const clientTools =
      snapshot?.lastClientTools ?? this.host.requestContext().clientTools;

    // What the cut-off reply streamed is stored as the reply, as the
    // release stored an orphaned stream.
    const before = await this.host.session.getLatestLeaf();
    // A continuation extends a reply that was already stored: only the
    // parts after these are this turn's.
    const earlierParts =
      before?.role === "assistant"
        ? (this.host.messages().find((message) => message.id === before.id)
            ?.parts.length ?? 0)
        : 0;
    const { streamId, streamStillActive } = this.resolveStream(requestId);
    if (streamId && streamStillActive) {
      await this.persistOrphanedStream(streamId);
      this.streams.complete(streamId);
    }
    const leaf = await this.host.session.getLatestLeaf();

    const continues = leaf?.role === "assistant";
    const reply = continues
      ? this.host.messages().find((message) => message.id === leaf.id)
      : undefined;
    // What this turn streamed: the whole reply, or what it added to the
    // reply it continued.
    const streamed = (reply?.parts ?? []).slice(
      leaf?.id === before?.id ? earlierParts : 0
    );
    // What the release recorded about this turn's recovery is not carried:
    // the turn starts on the lane with the budget of a new one.
    await this.forgetIncidents(requestId);
    let decision: ChatRecoveryOptions | void;
    try {
      decision = await this.host.onChatRecovery({
        incidentId: requestId,
        recoveryRootRequestId: snapshot?.recoveryRootRequestId ?? requestId,
        attempt: 1,
        maxAttempts: resolveChatRecoveryConfig(this.host.recoveryConfig())
          .maxAttempts,
        recoveryKind: continues ? "continue" : "retry",
        streamId,
        requestId,
        partialText: streamed
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(""),
        partialParts: streamed as MessagePart[],
        recoveryData: user,
        messages: [...this.host.messages()],
        ...(body !== undefined && { lastBody: body }),
        ...(clientTools !== undefined && { lastClientTools: clientTools }),
        createdAt: turn.createdAt
      });
    } catch (error) {
      // The app's hook failed: the turn is not continued, and what was
      // streamed stays stored.
      console.error("[AIChatAgent] onChatRecovery threw", error);
      await this.endUncarriedTurn(requestId, key);
      return;
    }
    // "Do not keep it" drops what this turn streamed, unless that holds a
    // tool's result: the tool ran, so its result stays.
    const droppable =
      decision?.persist === false &&
      leaf !== null &&
      leaf.id !== before?.id &&
      !streamed.some(
        (part) =>
          part.type.startsWith("tool-") &&
          ((part as { state?: string }).state === "output-available" ||
            (part as { state?: string }).state === "output-error")
      );
    // Continue without what was streamed: the question is answered again.
    if (droppable) await this.host.session.deleteMessages([leaf.id]);
    // What to do with it, as the release decided: answer its question
    // again while that is still the latest message, continue the latest
    // reply, or nothing when the conversation moved on.
    const plan = planInterruptedTurn(
      { snapshot: snapshot ?? null },
      decision ?? {},
      droppable ? before : leaf
    );
    if (plan.action === "skip") {
      await this.endUncarriedTurn(requestId, key);
      return;
    }

    const context = {
      ...(body !== undefined && { body }),
      ...(clientTools !== undefined &&
        clientTools.length > 0 && { clientTools })
    };
    await submitTurn(
      this.host.deps(),
      this.host.lane(),
      plan.action === "continue"
        ? { trigger: "server", mode: "continue", ...context }
        : {
            trigger:
              plan.regeneratedLeafId === undefined
                ? "submit-message"
                : "regenerate-message",
            questionId: plan.questionId,
            ...context
          },
      {
        requestId: key.requestId,
        // A carried turn takes its place in the lane: it is not a new
        // message that could skip the ones waiting.
        arrival: "queue",
        // An agent-tool run's turn: its run, kept for its parent.
        ...(key.metadata && { retain: true }),
        metadata: {
          ...key.metadata,
          // The user messages the request came from, so its end names them.
          ...(snapshot?.originMessageIds &&
            snapshot.originMessageIds.length > 0 && {
              chat: {
                ...(key.metadata?.chat as Record<string, TaskJson> | undefined),
                messageIds: snapshot.originMessageIds
              }
            })
        }
      }
    );
    if (key.metadata) await this.carryForwardAgentToolChildRuns();
  }

  /**
   * A recovery an earlier version had scheduled (its Task run, replayed
   * here): the reply it was to continue, or the question it was to answer
   * again, becomes a turn on the chat's lane under the original request id.
   * The version that scheduled it had asked `onChatRecovery` already.
   */
  async carryRecovery(
    kind: "continue" | "retry",
    data: ChatRecoveryContinueData & ChatRecoveryRetryData
  ): Promise<void> {
    // An old payload may not name its request: the turn still runs.
    const requestId = data.originalRequestId ?? nanoid();
    await this.forgetIncidents(requestId);
    const key = this.carriedTurnKey(requestId);
    if (await this.host.tasks.get(key.requestId)) return;
    const leaf = await this.host.session.getLatestLeaf();
    // Only while the message it was scheduled for is still the latest: a
    // conversation that moved on has nothing of this turn's to finish.
    const target =
      kind === "continue" ? data.targetAssistantId : data.targetUserId;
    if (!leaf || (target !== undefined && leaf.id !== target)) {
      await this.endUncarriedTurn(requestId, key);
      return;
    }
    const body = data.lastBody ?? this.host.requestContext().body;
    const clientTools =
      data.lastClientTools ?? this.host.requestContext().clientTools;
    const context = {
      ...(body !== undefined && body !== null && { body }),
      ...(clientTools !== undefined &&
        clientTools !== null &&
        clientTools.length > 0 && { clientTools })
    };
    await submitTurn(
      this.host.deps(),
      this.host.lane(),
      kind === "continue"
        ? { trigger: "server", mode: "continue", ...context }
        : { trigger: "submit-message", questionId: leaf.id, ...context },
      {
        requestId: key.requestId,
        arrival: "queue",
        ...(key.metadata && { retain: true }),
        metadata: {
          ...key.metadata,
          ...(data.originMessageIds &&
            data.originMessageIds.length > 0 && {
              chat: {
                ...(key.metadata?.chat as Record<string, TaskJson> | undefined),
                messageIds: data.originMessageIds
              }
            })
        }
      }
    );
    if (key.metadata) await this.carryForwardAgentToolChildRuns();
  }

  /**
   * Drop what an earlier version kept about the recovery of `requestId`:
   * its incident records and the chat's recovering status.
   */
  private async forgetIncidents(requestId: string): Promise<void> {
    const incidents = await this.host.storage.list<{
      requestId?: string;
      recoveryRootRequestId?: string;
    }>({ prefix: CHAT_RECOVERY_INCIDENT_KEY_PREFIX });
    const keys = [...incidents]
      .filter(
        ([, incident]) =>
          incident.requestId === requestId ||
          incident.recoveryRootRequestId === requestId
      )
      .map(([key]) => key);
    if (keys.length > 0) await this.host.storage.delete(keys);
    // The earlier version may have said the chat is recovering: the turn
    // is an ordinary one from here, and says so itself if it is cut off.
    await this.host.setRecovering(false);
  }

  private resolveStream(requestId: string): {
    streamId: string;
    streamStillActive: boolean;
  } {
    let streamId = "";
    if (requestId) {
      streamId = this.streams.latestStreamInfoForRequest(requestId)?.id ?? "";
    }
    if (!streamId && this.streams.hasActiveStream()) {
      streamId = this.streams.activeStreamId ?? "";
    }
    const streamStillActive = Boolean(
      streamId &&
      this.streams.hasActiveStream() &&
      this.streams.activeStreamId === streamId
    );
    return { streamId, streamStillActive };
  }

  private findLastAssistantMessage(): UIMessage | undefined {
    for (let i = this.host.messages().length - 1; i >= 0; i--) {
      if (this.host.messages()[i].role === "assistant") {
        return this.host.messages()[i];
      }
    }

    return undefined;
  }
}

/** The table ai-chat 0.12 kept the last request's tools and body in. */
const RELEASED_REQUEST_CONTEXT = "cf_ai_chat_request_context";

/**
 * @internal The step of the upgrade from ai-chat 0.12 that moves the last
 * request's client tools and body from that release's own table into the
 * chat's session value, and removes the table. A value this version has
 * already stored is left as it is.
 */
export function migrateReleasedRequestContext(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
  let rows: Array<{ key: string; value: string }>;
  try {
    rows = storage.sql
      .exec<{
        key: string;
        value: string;
      }>(`SELECT key, value FROM ${RELEASED_REQUEST_CONTEXT}`)
      .toArray();
  } catch {
    return; // No table: that release kept nothing here.
  }
  if (rows.length > 0) {
    const value = (key: string) => rows.find((row) => row.key === key)?.value;
    const legacy = requestContextFromLegacy(
      value("lastClientTools"),
      value("lastBody")
    );
    const stored = storableRequestContext(legacy);
    // Too large for one value here (said in the log): the rows stay where
    // they are, with their table, and nothing is lost.
    if (legacy !== null && stored === null) return;
    // The chat's session is the default one of the default instance.
    if (stored !== null) {
      setSessionConfig(storage.sql, "", CHAT_REQUEST_CONTEXT_KEY, stored);
    }
    removeReleaseTable(storage, RELEASED_REQUEST_CONTEXT);
    return;
  }
  // Nothing to move: a root drops the empty table, a sub-agent writes
  // nothing.
  removeEmptyReleaseTable(storage, RELEASED_REQUEST_CONTEXT);
}

/**
 * @internal The step of the upgrade from ai-chat 0.12 that removes that
 * release's agent-tool run tables once they hold no row. Their runs are
 * carried by {@link ReleasedRows.carryForwardAgentToolChildRuns}, which
 * waits for Tasks and for a turn that is itself still to be carried, so it
 * cannot run here: it empties the tables, and this step removes them at
 * the first start that finds them empty (this one, for an object that ran
 * no agent tool).
 */
export function removeEmptiedAgentToolTables(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
  // Milestones first: they name runs.
  for (const table of [
    RELEASED_AI_CHAT_AGENT_TOOL_TABLES.milestones,
    RELEASED_AI_CHAT_AGENT_TOOL_TABLES.runs
  ]) {
    if (releasedRowsIn(storage.sql, table) === 0) {
      removeEmptyReleaseTable(storage, table);
    }
  }
}

/** How many rows a release's table holds; undefined when it is not there. */
function releasedRowsIn(sql: SqlStorage, table: string): number | undefined {
  try {
    return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one()
      .n;
  } catch {
    return undefined;
  }
}

/**
 * @internal Whether a table of ai-chat 0.12 still holds a row after this
 * start's migration: a carry that is not finished (an agent-tool run whose
 * turn is still to be carried, a request context too large to store). The
 * release's key then stays, and the next start migrates again.
 */
export function releasedChatRowsLeft(sql: SqlStorage): boolean {
  return [
    RELEASED_REQUEST_CONTEXT,
    RELEASED_AI_CHAT_AGENT_TOOL_TABLES.runs,
    RELEASED_AI_CHAT_AGENT_TOOL_TABLES.milestones
  ].some((table) => (releasedRowsIn(sql, table) ?? 0) > 0);
}
