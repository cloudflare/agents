/**
 * Route a live stream interruption into bounded recovery: a turn whose stream
 * stalled, or failed with a transient provider error, while its isolate is
 * still running. Shared by `AIChatAgent` and `Think`.
 *
 * The sequence is the one a deploy or eviction interruption goes through
 * after a restart, run from inside the turn:
 *
 * 1. Decide whether there is a reply to continue or a question to retry.
 * 2. Open or re-evaluate the incident. If the budget is spent, give up with
 *    the same terminal message as any other exhaustion.
 * 3. Ask the app (`onChatRecovery`).
 * 4. Store the partial reply, or drop it when the app said `persist: false`
 *    and it holds no settled tool result.
 * 5. Stop if the app said `continue: false`: the turn ends as the stream
 *    error it hit, and that outcome is recorded for a client that was away.
 * 6. Schedule a retry or a continue. A recovery attempt running this turn
 *    sees the new schedule on the incident and leaves the outcome to it.
 *
 * @internal Sibling-package support for AI Chat and Think.
 */

import type { UIMessage } from "ai";
import type { ClientToolSchema } from "./client-tools";
import type { ChatRecoveryContext, ChatRecoveryOptions } from "./lifecycle";
import { partialHasSettledToolResults } from "./recovery-codec";
import { currentTurnAttempt } from "./turn-task";
import type {
  ChatRecoveryAttemptInput,
  ChatRecoveryEngine,
  ChatRecoveryScheduleReason
} from "./recovery-engine";
import {
  chatRecoveryBackoffSeconds,
  retryAfterSeconds
} from "./recovery-engine";
import type {
  ChatRecoveryIncident,
  ChatRecoveryKind
} from "./recovery-incident";
import type { MessagePart } from "./message-builder";

/**
 * What the turn does next.
 *
 * - `"scheduled"`: recovery is scheduled. The turn closes its stream cleanly
 *   and sends no terminal error.
 * - `"exhausted"`: the budget is spent and the terminal message was
 *   delivered. The turn must not send its own.
 * - `"declined"`: the app returned `continue: false`. The turn delivers its
 *   ordinary terminal error, the text of the error that interrupted it. The
 *   terminal record is already written.
 * - `"failed"`: `onChatRecovery` threw, or routing itself failed. The turn
 *   delivers its ordinary terminal error.
 */
export type StreamInterruptionOutcome =
  | "scheduled"
  | "exhausted"
  | "declined"
  | "failed"
  /**
   * A user stopped the turn while it was routed here: nothing was
   * scheduled, and the incident ends `skipped` with `user_cancelled`. The
   * turn ends as a stopped one.
   */
  | "stopped";

/**
 * One live stream interruption to route: the interrupted reply, the chat
 * state the app's `onChatRecovery` reads, and what is the host's own (where
 * a dropped or kept partial goes, what a retry targets, and Think's
 * submission bookkeeping).
 */
export type StreamInterruptionRoute = {
  /** The interrupted turn's request id. */
  requestId: string;
  /** Its stream. */
  streamId: string;
  /** What the turn had streamed of its reply. */
  partialParts: MessagePart[];
  /** Delay the recovery with exponential backoff (transient errors). */
  backoff?: boolean;
  /**
   * The error that interrupted the stream. Its message is what the client
   * is shown if the app declines to continue, and a provider's `Retry-After`
   * is read from it.
   */
  error: unknown;
  /**
   * How long the provider asked to wait, when the host knows better than
   * {@link retryAfterSeconds} reading `error`. Either one extends the
   * backoff, up to its cap.
   */
  retryAfterSeconds?: number;
  /** The stored transcript, read when the route needs it. */
  messages(): UIMessage[];
  /** The message ids the interrupted request came from (#2280). */
  originMessageIds?: string[];
  /** The tools and body the interrupted request ran with. */
  turnContext: {
    lastBody?: Record<string, unknown>;
    lastClientTools?: ClientToolSchema[];
  };
  /** The live turn's checkpoint and start, when this isolate ran it. */
  liveTurn?: { recoveryData: unknown; createdAt: number };
  /** The app's `onChatRecovery`. */
  onChatRecovery(
    context: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions | void>;
  /**
   * The unanswered user message to retry when no part of the reply is
   * stored, or `null` when there is none and recovery continues the reply.
   * Read before the incident opens and again after a partial was dropped.
   */
  retryTargetUserId(): Promise<string | null>;
  /**
   * Whether the partial reply holds anything the host stores (a partial
   * that is only the model's internal final-answer call, or only cut-off
   * reasoning, stores nothing). Absent: any part counts.
   */
  partialHoldsContent?(): boolean;
  /**
   * Store the partial reply (`keep`) or drop it. Returns the id of the
   * stored assistant message recovery should continue, if there is one.
   */
  resolvePartial(keep: boolean): Promise<string | undefined>;
  /**
   * The app declined to continue. Runs after the incident is marked and
   * before the terminal error is recorded. `errorText` is what the client is
   * shown.
   */
  onDeclined?(errorText: string): Promise<void>;
  /** Runs before the recovery is scheduled. */
  beforeSchedule?(incidentId: string, partialText: string): Promise<void>;
  /** Extra fields for the schedule payload. */
  scheduleData?(kind: ChatRecoveryKind): Promise<Record<string, unknown>>;
  /**
   * Runs after the recovery is scheduled. `chained` is true when the turn
   * was itself a recovery attempt.
   */
  afterSchedule?(chained: boolean): void;
};

/** What to schedule for an interrupted turn. */
export type RecoveredTurnSchedule = {
  incident: ChatRecoveryIncident;
  /** The kind to report. See {@link ChatRecoveryEngine.scheduleRecovery}. */
  recoveryKind: ChatRecoveryKind;
  /** The root of the chain of attempts this one belongs to. */
  recoveryRootRequestId: string;
  /**
   * The unanswered user message to answer again. When set, the attempt is a
   * retry. Otherwise it continues `targetAssistantId`.
   */
  retryUserId?: string | null;
  /** The stored reply to continue. */
  targetAssistantId?: string;
  /**
   * The tools and body the interrupted request ran with. Omitted when they
   * are not known (no snapshot survived), which leaves the stored ones.
   */
  requestContext?: { lastBody?: unknown; lastClientTools?: unknown } | null;
  /** The message ids the interrupted request came from (#2280). */
  originMessageIds?: string[];
  /** Host fields for the payload, such as `Think`'s `recoveredRequestId`. */
  extra?: Record<string, unknown>;
  delaySeconds?: number;
  reason?: ChatRecoveryScheduleReason;
  /** See `ChatRecoveryEngine.scheduleRecovery`. */
  into?: (attempt: ChatRecoveryAttemptInput) => boolean;
};

/**
 * Schedule the recovery attempt for an interrupted turn: a retry of
 * `retryUserId`, or a continue of `targetAssistantId`. This is the one place
 * the callback payload is built, for a turn interrupted live and for one
 * found after a restart.
 */
export async function scheduleRecoveredTurn(
  engine: ChatRecoveryEngine,
  input: RecoveredTurnSchedule
): Promise<boolean> {
  const { incident, requestContext } = input;
  return engine.scheduleRecovery({
    incident,
    delaySeconds: input.delaySeconds,
    reason: input.reason,
    into: input.into,
    recoveryKind: input.recoveryKind,
    callback: input.retryUserId
      ? "_chatRecoveryRetry"
      : "_chatRecoveryContinue",
    data: {
      ...(input.retryUserId
        ? { targetUserId: input.retryUserId }
        : input.targetAssistantId
          ? { targetAssistantId: input.targetAssistantId }
          : {}),
      originalRequestId: input.recoveryRootRequestId,
      incidentId: incident.incidentId,
      ...(requestContext
        ? {
            lastBody: requestContext.lastBody ?? null,
            lastClientTools: requestContext.lastClientTools ?? null
          }
        : {}),
      ...(input.originMessageIds
        ? { originMessageIds: input.originMessageIds }
        : {}),
      ...input.extra
    }
  });
}

/**
 * Route one live stream interruption. A failure of the routing itself (a
 * rejected incident write, say) degrades to `"failed"`, so the turn still
 * delivers its terminal error frame.
 */
export async function routeStreamInterruption(
  engine: ChatRecoveryEngine,
  host: StreamInterruptionRoute
): Promise<StreamInterruptionOutcome> {
  try {
    return await route(engine, host);
  } catch (error) {
    console.error(
      `${engine.turns.label} routing a stream interruption into recovery failed; delivering the terminal error`,
      error
    );
    return "failed";
  }
}

async function route(
  engine: ChatRecoveryEngine,
  host: StreamInterruptionRoute
): Promise<StreamInterruptionOutcome> {
  const { requestId, streamId, partialParts } = host;
  // Inside a recovery attempt the interrupted turn belongs to that attempt's
  // chain, and the next attempt must not join the run that schedules it.
  const chained = engine.activeRootRequestId !== undefined;
  // Read before anything awaits, so the incident's identity is the
  // transcript as it was when the stream was interrupted.
  const latestUserMessageId =
    [...host.messages()].reverse().find((m) => m.role === "user")?.id ?? null;
  const recoveryRootRequestId = engine.activeRootRequestId ?? requestId;

  // A turn that failed before it produced any part has nothing to continue.
  // Continuing would merge into the previous reply (#1691), so retry the
  // question, as a restart's recovery does.
  // The same when what it produced stores nothing: the hook is told the
  // question is asked again, which is what follows.
  const holdsContent = host.partialHoldsContent
    ? host.partialHoldsContent()
    : partialParts.length > 0;
  const lostReplyUserId = holdsContent ? null : await host.retryTargetUserId();
  const recoveryKind: ChatRecoveryKind = lostReplyUserId ? "retry" : "continue";

  const { incident, config, exhausted, stopped } = await engine.beginIncident({
    requestId,
    recoveryRootRequestId,
    latestUserMessageId,
    recoveryKind,
    trigger: "stalled"
  });
  const partialText = partialParts
    .filter(
      (part): part is MessagePart & { type: "text"; text: string } =>
        (part as { type?: string }).type === "text"
    )
    .map((part) => part.text)
    .join("");

  if (stopped) {
    // A user stopped the turn while it was routed: what it streamed is kept,
    // nothing is scheduled and nothing gives up.
    await host.resolvePartial(true);
    engine.endStopped(incident);
    return "stopped";
  }

  if (exhausted) {
    // The same give-up as deploy recovery, not the raw stream error.
    // `firstSeenAt` is the closest thing to the turn's start here.
    await host.resolvePartial(true);
    await engine.terminalize(
      incident,
      config,
      {
        text: partialText,
        parts: partialParts,
        hasSettledToolResults: partialHasSettledToolResults(partialParts)
      },
      streamId,
      incident.firstSeenAt
    );
    return "exhausted";
  }

  let options: ChatRecoveryOptions;
  try {
    options =
      (await host.onChatRecovery({
        incidentId: incident.incidentId,
        recoveryRootRequestId,
        attempt: incident.attempt,
        maxAttempts: incident.maxAttempts,
        recoveryKind,
        streamId,
        requestId,
        partialText,
        partialParts,
        recoveryData: host.liveTurn?.recoveryData ?? null,
        messages: [...host.messages()],
        ...host.turnContext,
        createdAt: host.liveTurn?.createdAt ?? incident.firstSeenAt
      })) ?? {};
  } catch (error) {
    console.error(
      `${engine.turns.label} onChatRecovery threw during stream recovery:`,
      error
    );
    await host.resolvePartial(true);
    await engine.updateIncident(
      incident.incidentId,
      "failed",
      error instanceof Error ? error.message : String(error)
    );
    return "failed";
  }

  // `persist: false` drops the partial unless it holds settled tool results:
  // work that is not idempotent and must not run again.
  const targetAssistantId = await host.resolvePartial(
    options.persist !== false || partialHasSettledToolResults(partialParts)
  );

  if (options.continue === false) {
    await engine.updateIncident(
      incident.incidentId,
      "skipped",
      "continue_disabled"
    );
    // The turn ends as the stream error it hit. The turn itself sends that
    // error frame. Record it here too, so a client that was away learns the
    // outcome when it reconnects.
    const errorText =
      host.error instanceof Error ? host.error.message : String(host.error);
    await host.onDeclined?.(errorText);
    await engine.turns.recordTerminalError(requestId, errorText);
    return "declined";
  }

  // A dropped partial can leave the user's message as the latest, so read
  // the retry target again.
  const retryUserId = targetAssistantId
    ? null
    : partialParts.length === 0
      ? lostReplyUserId
      : await host.retryTargetUserId();

  await host.beforeSchedule?.(incident.incidentId, partialText);
  // Stalls count too: a turn that streams a little and then stalls resets
  // the progress-keyed attempt cap every time, so this is its only bound.
  const retries = await engine.recordTransientRetry(incident.incidentId);
  // A provider that says how long to wait is believed, up to the cap.
  const delaySeconds = host.backoff
    ? chatRecoveryBackoffSeconds(
        retries,
        host.retryAfterSeconds ?? retryAfterSeconds(host.error)
      )
    : undefined;
  const kind: ChatRecoveryKind = retryUserId ? "retry" : "continue";
  const scheduled = await scheduleRecoveredTurn(engine, {
    incident,
    recoveryKind: kind,
    recoveryRootRequestId,
    retryUserId,
    targetAssistantId,
    requestContext: host.turnContext,
    originMessageIds: host.originMessageIds,
    extra: await host.scheduleData?.(kind),
    delaySeconds,
    reason: chained ? "chained_retry" : undefined,
    // The live turn's own run runs the attempt after the turn.
    into: currentTurnAttempt()
  });
  // A stop landed between the interruption and this schedule.
  if (!scheduled) return "stopped";
  host.afterSchedule?.(chained);
  return "scheduled";
}
