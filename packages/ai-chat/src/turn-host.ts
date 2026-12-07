/**
 * AIChatAgent as the chat module's host: how a turn asks the app for its
 * reply (`onChatMessage`) and how its end reaches the app (`onChatResponse`,
 * the caller of `saveMessages` or `continueLastTurn`).
 */
import type { UIMessage } from "ai";
import {
  runInAISDKOperation,
  type AISDKOperationTrace,
  whileConnected
} from "agents/internal";
import {
  __DO_NOT_USE_WILL_BREAK__agentContext as agentContext,
  isPlatformTransientError,
  type Agent,
  type Connection
} from "agents";
import type { ObservabilityEvent } from "agents/observability";
import type { Session } from "agents/sessions";
import type { TaskJson, Tasks } from "agents/tasks";
import {
  classifyProviderError,
  isDurableObjectResetError,
  isReplayChunk,
  submitTurn,
  type ChatDeps,
  type ChatFrames,
  type ChatHost,
  type ChatLane,
  type ChatRecoveryConfig,
  type ChatRecoveryContext,
  type ChatRecoveryOptions,
  type ChatResponseResult,
  type ChatTurnInput,
  type ChatTurnResult,
  type ClientToolSchema,
  type SaveMessagesResult,
  withContinueCheckpoint,
  withoutContinueCheckpoint
} from "agents/chat";
import { nanoid } from "nanoid";

/**
 * Whether a response-reader error is a platform transient that bounded chat
 * recovery can retry. A deploy or storage reset is excluded: the isolate is
 * going away, and the restart's own recovery owns the turn.
 */
function isRecoverableStreamReadError(error: unknown): boolean {
  return isPlatformTransientError(error) && !isDurableObjectResetError(error);
}

/** A provider error that says to try again: a rate limit or a transient failure. */
function isTransientProviderError(error: unknown): boolean {
  const meaning = classifyProviderError(error);
  return meaning === "rate_limit" || meaning === "transient";
}

/** What the host needs of the agent: its capabilities and the app's hooks. */
type TurnHostAgent = {
  self: Agent<Cloudflare.Env>;
  tasks: Tasks;
  session: Session;
  frames: ChatFrames;
  /** The agent's `messages`, read and replaced. */
  messages: UIMessage[];
  readonly hydrationByteBudget: number;
  readonly maxPersistedMessages: number | undefined;
  readonly chatRecovery: ChatRecoveryConfig;
  readonly chatStreamStallTimeoutMs: number;
  /** The app's `waitForMcpConnections` setting. */
  readonly mcpWait: boolean | { timeout: number };
  waitForMcpConnections(options?: { timeout: number }): Promise<void>;
  deps(): ChatDeps;
  lane(): ChatLane;
  /** One of the agent's grouping spans around `run`. */
  span<T>(
    name: string,
    phase: string,
    attributes: Record<string, string | number | boolean>,
    run: () => T
  ): T;
  /**
   * The `invoke_agent` span of one call of `onChatMessage`, opened: the
   * caller ends it.
   */
  operation(turn: {
    requestId: string;
    trigger: string;
    continuation: boolean;
  }): AISDKOperationTrace;
  getConnections(): Iterable<Connection>;
  emit(
    type: ObservabilityEvent["type"],
    payload?: Record<string, unknown>
  ): void;
  keepAliveWhile<T>(fn: () => Promise<T>): Promise<T>;
  sanitize(message: UIMessage): UIMessage;
  agentToolTurnEnded(result: ChatTurnResult): void;
  onChatMessage(
    onFinish: () => Promise<void>,
    options: {
      requestId: string;
      abortSignal?: AbortSignal;
      clientTools?: ClientToolSchema[];
      body?: Record<string, unknown>;
      continuation?: boolean;
    }
  ): Promise<Response | undefined>;
  onChatResponse(result: ChatResponseResult): void | Promise<void>;
  onChatRecovery(
    context: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions | void>;
  onError(error: unknown): unknown;
  repairInterruptedToolPart(
    part: UIMessage["parts"][number]
  ): UIMessage["parts"][number];
};

export class TurnHost {
  constructor(private readonly agent: TurnHostAgent) {}

  /** Whether each running call continues a reply, for `onChatResponse`. */
  readonly #callContinues = new Map<string, boolean>();

  /** What `onError` threw in place of a turn's error, for its waiting caller. */
  readonly #onErrorReplaced = new Map<string, unknown>();

  /** Turns whose `onChatMessage` answered with a reply, until they end. */
  readonly #answered = new Set<string>();

  /**
   * Calls of `onChatMessage` running now whose `messages` end in the
   * continue prompt: only then does a read of the stored list look for it.
   */
  continuePromptShown = 0;

  /** Requests that waited behind another, so every tab was shown them queued. */
  readonly shownQueued = new Set<string>();

  /** Deliveries of `onChatResponse` not finished yet: the chat is not stable. */
  readonly responseDeliveries = new Set<Promise<void>>();

  /** True while `onChatResponse` runs: a turn the hook starts is delivered after it. */
  insideResponseHook = false;

  /** `onChatResponse` results waiting for their turn to leave the lane. */
  readonly chatResponses: ChatResponseResult[] = [];

  async #deliverChatResponses(): Promise<void> {
    if (this.insideResponseHook) return;
    this.insideResponseHook = true;
    try {
      await this.agent.keepAliveWhile(async () => {
        for (;;) {
          const next = this.chatResponses.shift();
          if (!next) return;
          try {
            await this.agent.onChatResponse(next);
          } catch (error) {
            console.error("[AIChatAgent] onChatResponse failed:", error);
          }
        }
      });
    } finally {
      this.insideResponseHook = false;
    }
  }

  /** Callers waiting for the end of a turn they started, by request id. */
  readonly #turnWaiters = new Map<string, (result: ChatTurnResult) => void>();

  /**
   * Start a server turn on the chat's lane and wait for its end: the turns
   * behind `saveMessages` and `continueLastTurn`.
   */
  async serverTurn(
    input: ChatTurnInput,
    options: {
      signal?: AbortSignal;
      storeContext?: boolean;
      requestId?: string;
      metadata?: Record<string, TaskJson>;
    } = {}
  ): Promise<SaveMessagesResult> {
    const requestId = options.requestId ?? nanoid();
    if (options.signal?.aborted) {
      return { requestId, status: "aborted", reason: "stopped" };
    }
    const ended = new Promise<ChatTurnResult>((resolve) =>
      this.#turnWaiters.set(requestId, resolve)
    );
    await submitTurn(this.agent.deps(), this.agent.lane(), input, {
      requestId,
      ...(options.signal && { signal: options.signal }),
      ...(options.storeContext && { storeContext: true }),
      ...(options.metadata && { metadata: options.metadata })
    });
    // A turn the lane ends without running it (a clear, a skip) never
    // reaches `onResponse`: its run's end answers instead.
    const settled = this.agent.tasks.wait(requestId).then((record) =>
      record && record.status !== "completed"
        ? ({
            requestId,
            status: record.status === "aborted" ? "aborted" : "skipped"
          } as ChatTurnResult)
        : ended
    );
    const result = await Promise.race([ended, settled]);
    this.#turnWaiters.delete(requestId);
    // The caller gets its answer once the turn's run has ended too: the
    // end is reported from inside the run, a few steps before it closes.
    await this.agent.tasks.wait(requestId);
    // `onError` replaced what `onChatMessage` threw: the caller gets that.
    if (this.#onErrorReplaced.has(requestId)) {
      const replaced = this.#onErrorReplaced.get(requestId);
      this.#onErrorReplaced.delete(requestId);
      throw replaced;
    }
    // Skipped before anything ran: no request is named.
    const ranNothing =
      result.status === "skipped" &&
      (result.reason === "nothing-to-continue" ||
        result.reason === "awaiting-client");
    return {
      requestId: ranNothing ? "" : requestId,
      status: result.status,
      ...(result.error !== undefined && { error: result.error }),
      ...(result.reason !== undefined && {
        reason: result.reason as SaveMessagesResult["reason"]
      }),
      // Every stop of a server turn is a stop; an interruption is recovered.
      ...(result.status === "aborted" && { reason: "stopped" as const })
    };
  }

  /** How the chat module asks this agent for a reply and tells it the end. */
  /**
   * What `onChatMessage` last threw (an Error, or any value), as opposed to
   * what its reply's stream failed with: the chat module classifies it right
   * after the throw.
   */
  #thrownByApp: { error: unknown } | undefined;

  /** The `invoke_agent` span open for each request's current call. */
  readonly #operations = new Map<
    string,
    { trace: AISDKOperationTrace; stopped: () => void }
  >();

  host(): ChatHost {
    const agent = this.agent;
    return {
      respond: async (call) => {
        // What an earlier call threw is not this call's.
        this.#thrownByApp = undefined;
        // Apps read the transcript the call is for from `this.agent.messages`.
        // Apps read the transcript the call is for from `this.agent.messages`.
        this.agent.messages = [...call.transcript] as UIMessage[];
        // The other tabs learn what the turn stored or removed before it
        // asks the model (its question, a repaired reply): the whole list,
        // so each drops what is gone. The tab that sent it has it already.
        // Sent for every call: the transcript may be the messages held in
        // memory, which the turn's own writes have already changed.
        {
          const origin = (
            this.agent.tasks.peek(call.requestId)?.metadata as
              | { chat?: { origin?: string } }
              | undefined
          )?.chat?.origin;
          // A tab shown its request as queued is told when it joins, too.
          const shown = this.shownQueued.delete(call.requestId);
          this.agent.frames.broadcastMessages(
            this.agent.messages,
            origin && !shown ? [origin] : []
          );
        }
        this.#callContinues.set(call.requestId, call.mode === "continue");
        const turnAttributes = {
          "cloudflare.agents.turn.request_id": call.requestId,
          ...(call.trigger !== undefined && {
            "cloudflare.agents.turn.trigger": call.trigger
          }),
          "cloudflare.agents.turn.admission": "queue"
        };
        if (
          call.trigger === "submit-message" ||
          call.trigger === "regenerate-message"
        ) {
          this.agent.emit("message:request");
          // A tab's request waits for the MCP connections (restoring after
          // a wake, say), so `onChatMessage` sees every tool.
          const wait = this.agent.mcpWait;
          if (wait) {
            const timeout = typeof wait === "object" ? wait.timeout : undefined;
            await this.agent.span(
              "prepare_chat_context",
              "turn",
              turnAttributes,
              () =>
                this.agent.waitForMcpConnections(
                  timeout != null ? { timeout } : undefined
                )
            );
          }
        }
        // `getCurrentAgent()` in `onChatMessage` and its tools names the tab
        // that sent the request (or answered the call), when it is here.
        const originId = (
          this.agent.tasks.peek(call.requestId)?.metadata as
            | { chat?: { origin?: string } }
            | undefined
        )?.chat?.origin;
        let originConnection: Connection | undefined;
        if (originId !== undefined) {
          for (const connection of this.agent.getConnections()) {
            if (connection.id === originId) originConnection = connection;
          }
        }
        // `this.stash(data)` in the app's turn goes to the turn's run (the
        // chat module runs `respond` inside the turn's stash).
        const ask = () =>
          this.agent.onChatMessage(async () => {}, {
            requestId: call.requestId,
            abortSignal: call.signal,
            // No client tools reach `onChatMessage` as none, as before.
            ...(call.clientTools.length > 0 && {
              clientTools: [...call.clientTools]
            }),
            // A request with no custom fields has no body, as before.
            ...(call.body !== undefined &&
              Object.keys(call.body).length > 0 && {
                body: { ...call.body }
              }),
            continuation: call.mode === "continue"
          });
        // A continuation's request must not end in the assistant's partial
        // reply (a model may start it again from the top): for the length
        // of the call the app's messages end in the chat module's continue
        // prompt. It is never stored and never sent to a tab.
        const transcript = this.agent.messages;
        const asked =
          call.mode === "continue"
            ? withContinueCheckpoint(transcript)
            : transcript;
        if (asked !== transcript) {
          this.agent.messages = [...asked];
          this.continuePromptShown++;
        }
        // The call's `invoke_agent` span: from here until the reply's
        // stream has ended, or the stop or the error that ends it. A
        // wrapped AI SDK call the app makes inside joins it.
        const trace = this.agent.operation({
          requestId: call.requestId,
          trigger: call.trigger ?? "server",
          continuation: call.mode === "continue"
        });
        const stopped = () =>
          trace.fail(
            new DOMException("The operation was aborted.", "AbortError")
          );
        if (trace.traced) {
          // A stop ends the span at the stop itself, cancelled: a span
          // still open when the request that carried the stop is over
          // reaches an exporter with its name alone. Ending it again
          // later does nothing.
          if (call.signal.aborted) stopped();
          else call.signal.addEventListener("abort", stopped, { once: true });
          // The span ends when the chat module says the call is over
          // (`callEnded`): its reply read to the end, or why it was not.
          // A call asked again for the same request (after room was made
          // for it) ends the one before.
          this.#operations.get(call.requestId)?.trace.finish();
          this.#operations.set(call.requestId, { trace, stopped });
        }
        let response: Awaited<ReturnType<typeof ask>>;
        try {
          response = await runInAISDKOperation(trace, () =>
            agentContext.run(
              // The tab that asked, while it is still connected: a tool
              // that runs after it has gone is given no connection.
              whileConnected(
                {
                  agent: this.agent.self,
                  connection: originConnection,
                  request: undefined,
                  email: undefined
                },
                () => this.agent.getConnections()
              ) as never,
              ask
            )
          );
        } catch (error) {
          trace.fail(error);
          // `onError` observes what `onChatMessage` threw and may replace it
          // by throwing; the turn ends with the original either way, and a
          // caller waiting on it (`saveMessages`, `continueLastTurn`) gets
          // the replacement. A stop is not an error.
          if (!call.signal.aborted) {
            try {
              await this.agent.onError(error);
            } catch (replaced) {
              this.#onErrorReplaced.set(call.requestId, replaced);
            }
          }
          this.#thrownByApp = { error };
          throw error;
        } finally {
          if (asked !== transcript) {
            this.continuePromptShown--;
            this.agent.messages = withoutContinueCheckpoint(
              this.agent.messages
            );
          }
        }
        // It answered with a reply: however that reply ends, the hook
        // hears of it.
        if (response) this.#answered.add(call.requestId);
        return response;
      },
      hooks: {
        callEnded: ({ requestId, status, error }) => {
          const open = this.#operations.get(requestId);
          if (!open) return;
          this.#operations.delete(requestId);
          // Each of these does nothing when the span has ended already
          // (at the stop, or when `onChatMessage` threw).
          if (status === "aborted") open.stopped();
          else if (status === "error" || status === "retry") {
            open.trace.fail(
              error instanceof Error ? error : new Error(String(error))
            );
          } else open.trace.finish();
        },
        onResponse: async (result) => {
          this.shownQueued.delete(result.requestId);
          this.agent.agentToolTurnEnded(result);
          const waiter = this.#turnWaiters.get(result.requestId);
          // No caller waits on it (a tab's request): nothing gets it.
          if (!waiter) this.#onErrorReplaced.delete(result.requestId);
          this.#turnWaiters.delete(result.requestId);
          // Whether the model was asked: a turn stopped before it started
          // reports nothing to `onChatResponse`.
          const ran = this.#callContinues.has(result.requestId);
          const answered = this.#answered.delete(result.requestId);
          const continuation =
            this.#callContinues.get(result.requestId) ?? false;
          this.#callContinues.delete(result.requestId);
          // `this.agent.messages` follows storage through the Sessions change feed
          // (`mirrorTranscript`): the turn's writes are in it already.
          if (result.status === "error") {
            this.agent.emit("message:error", { error: result.error ?? "" });
          } else if (result.messageId !== undefined) {
            this.agent.emit("message:response");
          }
          if (result.status === "skipped") {
            waiter?.(result);
            return;
          }
          // A continuation that failed before it stored anything reports
          // the reply it was continuing.
          const message =
            result.messageId !== undefined
              ? ((await this.agent.session.getMessage(
                  result.messageId
                )) as UIMessage | null)
              : continuation && result.status === "error"
                ? ([...this.agent.messages]
                    .reverse()
                    .find((m) => m.role === "assistant") ?? null)
                : // A turn stopped before its reply held anything still
                  // reports how it ended, with the empty reply.
                  // So does a turn recovery gave up with nothing kept: that
                  // end is the turn's only one.
                  (result.status === "aborted" && ran) ||
                    (result.status === "error" && (answered || result.gaveUp))
                  ? ({
                      id: result.requestId,
                      role: "assistant",
                      parts: []
                    } as UIMessage)
                  : null;
          if (!message) {
            waiter?.(result);
            return;
          }
          waiter?.(result);
          // Delivered once the turn has left the lane, so the hook may start
          // a turn of its own; one at a time, never inside another.
          this.chatResponses.push({
            message,
            requestId: result.requestId,
            continuation,
            status: result.status,
            ...(result.error !== undefined && { error: result.error })
          });
          const delivered = this.agent.tasks
            .wait(result.requestId)
            .then(() => this.#deliverChatResponses());
          this.responseDeliveries.add(delivered);
          void delivered.finally(() =>
            this.responseDeliveries.delete(delivered)
          );
        },
        sanitizeForPersistence: (message) => this.agent.sanitize(message),
        // A provider that replays a tool round trip re-sends chunks for
        // calls the reply holds (#1404): they are dropped, as the release
        // dropped them.
        isReplay: (parts, chunk) =>
          isReplayChunk(parts as never, chunk as never),
        onRecovery: (context) => this.agent.onChatRecovery(context),
        // A tool call a cut-off reply left unanswered is settled by the
        // app's hook, as the release did.
        repairInterruptedToolPart: (part) =>
          this.agent.repairInterruptedToolPart(part as never) as never,
        // What the provider's error says: a rate limit or a transient
        // failure goes into bounded chat recovery, like a dropped stream
        // (#1964). An in-band error is the provider's answer.
        // A provider's error thrown out of `onChatMessage` is not tried
        // again: the host cannot know what the app's call did before it
        // threw (a tool may have run), so the turn ends with the error, as
        // in 0.12. One that fails the reply's stream is.
        classifyError: (error, inBand) =>
          (!inBand && isRecoverableStreamReadError(error)) ||
          (isTransientProviderError(error) &&
            !(this.#thrownByApp && this.#thrownByApp.error === error))
            ? "transient"
            : "terminal"
      },
      options: {
        // An approved call of a tool the tab declared waits for the tab's
        // result: the approval does not continue the reply.
        waitOnApprovedClientCalls: true,
        // Each is read when a turn runs, so a value an app sets after the
        // base class was built (a class field, its constructor) holds: this
        // host is made while the base class is.
        get hydrationByteBudget() {
          return agent.hydrationByteBudget;
        },
        get maxPersistedMessages() {
          return agent.maxPersistedMessages;
        },
        // The app's whole budget: the turn definition applies it. A stream
        // that sends nothing for the app's stall timeout is interrupted.
        get recovery() {
          const recovery = agent.chatRecovery;
          return {
            ...(typeof recovery === "object" && recovery),
            ...(agent.chatStreamStallTimeoutMs > 0 && {
              stallTimeoutMs: agent.chatStreamStallTimeoutMs
            })
          };
        }
      }
    };
  }
}
