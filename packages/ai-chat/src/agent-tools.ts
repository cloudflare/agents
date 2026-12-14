/**
 * AIChatAgent run as an agent tool (the child's side: its run is a chat
 * turn), and the delivery of a detached run's news into the parent's chat.
 * The app's hooks stay on the class; this is what calls them.
 */
import type { TextUIPart, UIMessage } from "ai";
import {
  __DO_NOT_USE_WILL_BREAK__agentContext as agentContext,
  type Agent,
  type AgentToolEventDelivery,
  type AgentToolLifecycleResult,
  type AgentToolMilestone,
  type AgentToolRunInfo,
  type AgentToolRunInspection,
  type AgentToolStoredChunk
} from "agents";
import type { TaskJson } from "agents/tasks";
import {
  AgentToolTails,
  CHAT_CLEARED,
  RELEASED_AI_CHAT_AGENT_TOOL_TABLES,
  abortReasonText,
  agentToolProgressEmitter,
  agentToolRunMessages,
  agentToolTurnChunks,
  agentToolTurnId,
  agentToolTurnOf,
  cancelAgentToolTurn,
  inspectAgentToolTurn,
  progressCreditOf,
  releasedAgentToolRunWaiting,
  startAgentToolTurn,
  submitTurn,
  type ChatDeps,
  type ChatLane,
  type ChatTurnInput,
  type ChatTurnResult
} from "agents/chat";

/** The least time between two progress credits from agent-tool children. */
const AGENT_TOOL_PROGRESS_CREDIT_MS = 5_000;

/** The text of the newest assistant message, if it has any. */
export function latestAssistantText(
  messages: readonly UIMessage[]
): string | undefined {
  const message = [...messages]
    .reverse()
    .find((candidate) => candidate.role === "assistant");
  if (!message) return undefined;

  const text = message.parts
    .filter((part): part is TextUIPart => part.type === "text")
    .map((part) => part.text)
    .join("");
  return text.length > 0 ? text : undefined;
}

/** What both halves need of the agent. */
type AgentToolsHost = {
  deps(): ChatDeps;
  lane(): ChatLane;
  messages(): UIMessage[];
  /** The chat's turns that wait or run in its lane. */
  openTurns(): readonly { runId: string; status: string }[];
  /** A stop's work goes on after the call that asked for it returns. */
  holdForStop(settled: Promise<void>): void;
};

/** This agent's runs as an agent tool of a parent. */
export class AgentToolChild {
  /** `reportProgress` for the agent-tool run whose turn runs now. */
  readonly progress = agentToolProgressEmitter(
    () => this.host.deps(),
    () => this.runningTurn()
  );

  /** Tails of agent-tool turns asked for before the turn's stream opened. */
  readonly tails = new AgentToolTails();

  /**
   * The input of each agent-tool run started in this isolate, as it was
   * passed (its output hook gets it so), until its turn ends.
   */
  readonly #inputs = new Map<string, unknown>();

  /** When the running turn was last credited for its agent-tool child. */
  #lastProgressCreditAt = 0;

  constructor(
    private readonly host: AgentToolsHost & {
      sql: SqlStorage;
      /** The agent's own `inspectAgentToolRun` and `getAgentToolChunks`. */
      inspectRun(runId: string): Promise<AgentToolRunInspection | null>;
      chunksOf(
        runId: string,
        options?: { afterSequence?: number }
      ): Promise<AgentToolStoredChunk[]>;
      /** The carry-forward of the released run tables, finished. */
      carried(): Promise<void>;
      formatInput(input: unknown, request: { runId: string }): UIMessage;
      output(
        request: { runId: string; input: unknown },
        messagesAfterStart: readonly UIMessage[]
      ): unknown;
      summary(
        request: { runId: string; input: unknown },
        output: unknown,
        messagesAfterStart: readonly UIMessage[]
      ): string;
    }
  ) {}

  /** The chat turn running now, if any. */
  runningTurn(): string | null {
    return (
      this.host.openTurns().find((run) => run.status === "running")?.runId ??
      null
    );
  }

  /**
   * An agent-tool child this agent's turn waits on streamed: that counts as
   * the turn's progress, so its no-progress window does not run out while
   * the child works. At most one credit per 5 s, as released.
   */
  creditProgress(): void {
    const now = Date.now();
    if (now - this.#lastProgressCreditAt < AGENT_TOOL_PROGRESS_CREDIT_MS)
      return;
    const requestId = this.runningTurn();
    if (!requestId) return;
    this.#lastProgressCreditAt = now;
    const deps = this.host.deps();
    deps.tasks.patchMetadata(requestId, "chat", {
      progressCredit: progressCreditOf(deps, requestId) + 1
    });
  }

  /** A turn ended: what its agent-tool run keeps of it. */
  turnEnded(result: ChatTurnResult): void {
    const deps = this.host.deps();
    const toolRun = agentToolTurnOf(deps, result.requestId);
    if (!toolRun) return;
    this.progress.forget(toolRun.runId);
    // A completed run's output and summary, made once from its reply
    // and kept on the run, as the release stored them.
    if (result.status === "completed") {
      deps.tasks.patchMetadata(result.requestId, "agentTool", {
        result: this.#result(toolRun.runId, toolRun) as TaskJson
      });
    }
    // What a recovery declined to keep, kept with the run so a
    // replay after it settled skips it too.
    const discarded = deps.tasks.checkpointOf<number>(
      result.requestId,
      "chat:discarded"
    );
    if (discarded) {
      deps.tasks.patchMetadata(result.requestId, "agentTool", {
        discarded
      });
    }
    this.#inputs.delete(toolRun.runId);
  }

  async start(
    input: unknown,
    options: {
      runId: string;
      signal?: AbortSignal;
      eventDelivery?: AgentToolEventDelivery;
    }
  ): Promise<AgentToolRunInspection> {
    await this.host.carried();
    const { runId } = options;
    if (options.signal?.aborted) {
      return {
        runId,
        status: "aborted",
        startedAt: Date.now(),
        error: abortReasonText(options.signal.reason) ?? "cancelled"
      };
    }
    // The run is a server turn on the chat's lane under its own id. It
    // carries the run's input as its body and no client's tools.
    this.#inputs.set(runId, input);
    await startAgentToolTurn(
      this.host.deps(),
      this.host.lane(),
      runId,
      this.host.formatInput(input, { runId }),
      {
        terminalOnly: options.eventDelivery === "terminal",
        startMessageId: this.host.messages().at(-1)?.id ?? null,
        body: { agentToolInput: input as never }
      }
    );
    // Marked cancelled in the abort itself; the stop follows.
    options.signal?.addEventListener(
      "abort",
      () =>
        void this.host.holdForStop(
          cancelAgentToolTurn(
            this.host.deps(),
            runId,
            abortReasonText(options.signal?.reason) ?? "cancelled"
          ).then(() => {})
        ),
      { once: true }
    );
    return (
      (await this.host.inspectRun(runId)) ?? {
        runId,
        status: "running",
        startedAt: Date.now()
      }
    );
  }

  async cancel(runId: string, reason?: unknown): Promise<void> {
    await this.host.carried();
    await this.host.holdForStop(
      cancelAgentToolTurn(
        this.host.deps(),
        runId,
        abortReasonText(reason) ?? "cancelled"
      ).then(() => {})
    );
  }

  async inspect(runId: string): Promise<AgentToolRunInspection | null> {
    await this.host.carried();
    const deps = this.host.deps();
    // A released run whose turn is still to be carried: it runs.
    const waiting = releasedAgentToolRunWaiting(
      this.host.sql,
      RELEASED_AI_CHAT_AGENT_TOOL_TABLES.runs,
      runId
    );
    if (waiting && !deps.tasks.peek(agentToolTurnId(runId))) {
      return { runId, status: "running", startedAt: waiting.startedAt };
    }
    const inspection = inspectAgentToolTurn(deps, runId, () =>
      this.#result(runId, agentToolTurnOf(deps, agentToolTurnId(runId)))
    );
    // A clear ends the run as the release recorded it: skipped, an error.
    return inspection?.status === "aborted" && inspection.error === CHAT_CLEARED
      ? {
          ...inspection,
          status: "error",
          error: "Agent tool run was skipped because the chat was cleared."
        }
      : inspection;
  }

  async chunks(
    runId: string,
    options?: { afterSequence?: number }
  ): Promise<AgentToolStoredChunk[]> {
    await this.host.carried();
    return agentToolTurnChunks(this.host.deps(), runId, options);
  }

  async tail(
    runId: string,
    options?: { afterSequence?: number; signal?: AbortSignal }
  ): Promise<ReadableStream<AgentToolStoredChunk>> {
    await this.host.carried();
    // The stream carries newline-delimited JSON; the RPC boundary types it
    // as the chunks it encodes.
    return (await this.tails.tail(this.host.deps(), runId, options, (page) =>
      this.host.chunksOf(runId, page)
    )) as unknown as ReadableStream<AgentToolStoredChunk>;
  }

  /**
   * Run `runId`'s output and summary, as the app's hooks make them from
   * the run's messages.
   */
  #result(
    runId: string,
    meta: { startMessageId: string | null; inputMessageId?: string } | undefined
  ): { output: unknown; summary: string | null } {
    const input = this.#inputs.has(runId)
      ? this.#inputs.get(runId)
      : (
          this.host.deps().tasks.inputOf<ChatTurnInput>(agentToolTurnId(runId))
            ?.body as { agentToolInput?: unknown } | undefined
        )?.agentToolInput;
    const messagesAfterStart = agentToolRunMessages(this.host.messages(), meta);
    let output = this.host.output({ runId, input }, messagesAfterStart);
    // An output JSON cannot hold is kept as its string.
    try {
      JSON.stringify(output);
    } catch {
      output = String(output);
    }
    return {
      output,
      summary:
        this.host.summary({ runId, input }, output, messagesAfterStart) ?? null
    };
  }
}

/** What a finished background run is announced with, by default. */
export function detachedCompletionText(
  run: AgentToolRunInfo,
  result: AgentToolLifecycleResult
): string {
  const label = `Background task "${run.agentType}" (run ${run.runId})`;
  switch (result.status) {
    case "completed":
      return result.summary
        ? `${label} finished:\n\n${result.summary}`
        : `${label} finished successfully.`;
    case "error":
      return `${label} failed${result.error ? `: ${result.error}` : "."}`;
    case "aborted":
      return `${label} was cancelled.`;
    case "interrupted":
      return result.reason === "budget-exceeded"
        ? `${label} ran out of time before completing and was stopped.`
        : `${label} was interrupted before completing${result.error ? `: ${result.error}` : "."}`;
    default:
      return `${label} ended (${result.status}).`;
  }
}

/** What a background run's milestone is announced with, by default. */
export function detachedMilestoneText(
  run: AgentToolRunInfo,
  milestone: AgentToolMilestone
): string {
  const label = `Background task "${run.agentType}" (run ${run.runId})`;
  const detail =
    milestone.data !== undefined
      ? `\n\n${JSON.stringify(milestone.data, null, 2)}`
      : "";
  return `${label} reached milestone "${milestone.name}".${detail}`;
}

/** The news of this agent's detached runs, put into its chat. */
export class DetachedNews {
  /**
   * True while a delivery runs between turns (set by {@link deliver}): a
   * `react` notification then waits for its reply.
   */
  #betweenTurns = false;

  /**
   * Notification ids (`detached-finish:*` / `detached-ms:*`) being injected
   * now, so the warm tail and the backbone delivering the same milestone in
   * one isolate inject it once, before the stored message exists.
   */
  readonly #inFlight = new Set<string>();

  constructor(
    private readonly host: AgentToolsHost & {
      agent: Agent<Cloudflare.Env>;
      keepAliveWhile<T>(fn: () => Promise<T>): Promise<T>;
      wait(runId: string): Promise<unknown>;
      persistMessages(messages: UIMessage[]): Promise<void>;
      /** Start a server turn on the chat's lane and wait for its end. */
      serverTurn(input: ChatTurnInput): Promise<unknown>;
    }
  ) {}

  /**
   * Run a detached delivery. One that may change chat state (`serialize`)
   * runs between turns: once the turns on the chat's lane have ended. It
   * holds no place on the lane, so a `react` reply it starts is a turn of
   * its own that it may wait for. An explicit cancel (`serialize` unset)
   * may be called from inside the turn that triggers it, so it runs inline
   * in the caller's (or a fresh) agent context.
   */
  async deliver(
    invoke: () => Promise<void>,
    options?: { serialize?: boolean }
  ): Promise<void> {
    const agent = this.host.agent;
    const inContext = () =>
      agentContext.run(
        {
          agent,
          connection: undefined,
          request: undefined,
          email: undefined
        },
        invoke
      );
    if (!options?.serialize) {
      if (agentContext.getStore()?.agent === agent) {
        await invoke();
        return;
      }
      await inContext();
      return;
    }
    await this.host.keepAliveWhile(async () => {
      for (;;) {
        const [open] = this.host.openTurns();
        if (!open) break;
        await this.host.wait(open.runId).catch(() => {});
      }
      this.#betweenTurns = true;
      try {
        await inContext();
      } finally {
        this.#betweenTurns = false;
      }
    });
  }

  /**
   * Store a message for a detached run's notification, once per `id` (a
   * delivery from the warm tail and one from the backbone make one
   * message). With `react` the model then takes a turn over it.
   */
  async inject(
    id: string,
    role: "user" | "assistant",
    text: string,
    metadata: Record<string, unknown>,
    options: { react: boolean }
  ): Promise<void> {
    // The stored messages cover a delivery repeated after a reset; the
    // in-flight set covers two deliveries of one milestone in one isolate
    // (a milestone has no ledger claim, unlike a finish).
    if (
      this.#inFlight.has(id) ||
      this.host.messages().some((message) => message.id === id)
    ) {
      return;
    }
    this.#inFlight.add(id);
    try {
      await this.host.persistMessages([
        ...this.host.messages(),
        { id, role, parts: [{ type: "text", text }], metadata } as UIMessage
      ]);
      if (!options.react) return;
      if (this.#betweenTurns) {
        // Between turns (a finish delivery): the reaction is waited for, so
        // the ledger marks the delivery done only after it.
        await this.host.serverTurn({ trigger: "server" });
      } else if (this.host.openTurns().length > 0) {
        // Turns wait or run (perhaps the one this is called from): the
        // reaction is a server turn on the chat's lane, durable once
        // submitted, and runs when its place comes. Waiting for it here
        // could wait on the caller's own turn.
        await submitTurn(this.host.deps(), this.host.lane(), {
          trigger: "server"
        });
      } else {
        await this.host.serverTurn({ trigger: "server" });
      }
    } finally {
      this.#inFlight.delete(id);
    }
  }
}
