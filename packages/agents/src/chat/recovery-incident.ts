/**
 * Shared chat-recovery incident math.
 *
 * `@internal` — sibling-package support for `@cloudflare/ai-chat` and
 * `@cloudflare/think`, not a public API. See
 * `design/rfc-chat-recovery-foundation.md`.
 *
 * `@cloudflare/ai-chat` and `@cloudflare/think` previously hand-maintained a
 * byte-identical incident-budget decision (`_beginChatRecoveryIncident`) apart
 * from a package log prefix, the pending-interaction predicate name, and Think's
 * extra client-tool rehydration guard. This module is now the single source of
 * that decision — one pure function both packages call, with one test surface.
 *
 * Pure here means: no Durable Object storage, no global clock, no broadcasts.
 * The caller still owns storage I/O (reading the existing incident, sweeping
 * stale incidents, persisting the result), the progress counter, the
 * pending-interaction predicate, and event emission. This function receives the
 * already-resolved inputs and returns the next incident, whether it is
 * exhausted, and the observability events to emit — keeping the budget logic
 * unit-testable against a deterministic clock with no Workers runtime.
 *
 * The serialized `ChatRecoveryIncident` shape, the storage keys, and the
 * incident-id formula are all part of the persisted cutover contract (see the
 * RFC's "Cutover invariants" table) and MUST NOT change without a migration.
 */

import { KV_DELETE_MAX_KEYS } from "../internal/platform-limits";
import type {
  ChatRecoveryConfig,
  ChatRecoveryProgressContext,
  ResolvedChatRecoveryConfig
} from "./lifecycle";

/**
 * Whether a recovery is retrying an unanswered user turn or continuing a
 * partial assistant turn. Intentionally NOT part of the incident identity (see
 * {@link chatRecoveryIncidentId}).
 */
export type ChatRecoveryKind = "retry" | "continue";

/**
 * One recovery attempt in flight, recorded on the incident before the attempt
 * does anything heavy. `isolate` identifies the object instance that started
 * it; `token` identifies the attempt. An isolate killed by a memory-limit
 * reset cannot write anything, so it cannot clear this record: a later
 * isolate that finds a record it did not write knows that attempt died
 * (#2613).
 */
export type ChatRecoveryAttempt = {
  readonly isolate: string;
  readonly token: string;
};

/**
 * Why an incident evaluation is running.
 *
 * - `interrupted`: a later isolate is replaying a turn run whose isolate died
 *   before the run finished. The replay is itself an attempt, recorded as
 *   `attempt`.
 * - `stalled`: a live isolate caught a stalled or failed stream. Nothing
 *   died, so nothing is counted; transient retries are bounded by
 *   `transientRetries` instead.
 */
export type ChatRecoveryTrigger =
  | { readonly kind: "interrupted"; readonly attempt: ChatRecoveryAttempt }
  | { readonly kind: "stalled" };

/**
 * Durable per-incident recovery record.
 *
 * PERSISTED CONTRACT — this shape round-trips across deploys (including the
 * deploy that ships the shared engine, which is itself a deploy-mid-recovery).
 * Fields are added as optional so older persisted incidents keep recovering.
 */
export type ChatRecoveryIncident = {
  incidentId: string;
  requestId: string;
  /** Stable request ID for the whole continuation chain (the recovery root). */
  recoveryRootRequestId?: string;
  recoveryKind: ChatRecoveryKind;
  attempt: number;
  maxAttempts: number;
  status:
    | "detected"
    | "scheduled"
    | "attempting"
    | "completed"
    | "skipped"
    | "exhausted"
    | "failed";
  firstSeenAt: number;
  lastAttemptAt: number;
  /**
   * Epoch ms of the last attempt that observed forward progress. The recovery
   * budget is keyed to this (`now - lastProgressAt > noProgressTimeoutMs`), so a
   * turn that keeps producing content survives churn indefinitely while a
   * genuinely stuck turn is sealed within the window (#1637). Optional for
   * backward-compat — falls back to `firstSeenAt`.
   */
  lastProgressAt?: number;
  reason?: string;
  /**
   * The reply this incident was to continue held nothing and was removed, so
   * the attempt answers the question again. Written before the reply is
   * removed: the same continue payload is delivered again after a platform
   * transient, an eviction or a stable-timeout reschedule, and without this
   * that run would find no reply, take the conversation for changed and skip.
   */
  replyRemoved?: boolean;
  /**
   * The question the removed reply answered, recorded with
   * {@link replyRemoved}. A later run of the attempt answers it again only
   * while it is still the latest message.
   */
  replyRemovedFor?: string;
  /**
   * High-water mark of the durable, monotonic recovery-progress counter
   * observed for this incident. Distinguishes a turn making forward progress
   * but repeatedly interrupted by isolate resets (deploys) — which must NOT
   * exhaust the budget — from one that genuinely fails to advance. Sourced from
   * a persisted counter, never the compactable transcript (#1628).
   */
  progress?: number;
  /**
   * Value of the durable progress counter when this incident opened. The
   * runaway-loop work budget is `progress - workBaseline`, compared against
   * `maxRecoveryWork`. Optional for backward-compat — a missing baseline is
   * treated as the current marker (zero work so far), so an in-flight incident
   * from an older build is never falsely sealed.
   */
  workBaseline?: number;
  /**
   * How many of this turn's attempts were interrupted: their isolate died
   * before they finished. The original turn's death is counted when its run
   * is first replayed; every later death is found through the
   * `attemptsInFlight` entries it left behind. Never counted on the failure
   * path, because an isolate killed by a memory-limit reset cannot write
   * (#2613), and never reset by progress, because a turn that re-runs and
   * dies again streams output too. Reaching `maxInterruptedAttempts` seals the
   * incident with `reason="interrupted_attempts_exceeded"`. Optional for
   * backward-compat.
   */
  interruptedAttempts?: number;
  /**
   * The recovery attempts currently running for this turn. Each is written
   * and confirmed before it does any heavy work and removed when it
   * finishes, so a replay and a callback that overlap are tracked apart. An
   * entry written by another isolate means that isolate died mid-attempt;
   * however many entries it left, it counts as one interruption.
   */
  attemptsInFlight?: ChatRecoveryAttempt[];
  /**
   * What the recovery attempt scheduled for this incident will do: the
   * callback, and for a continue the reply it targets. A turn that continues
   * a reply reads it to tell whether this recovery was going to continue the
   * same one. Optional for backward-compat.
   */
  scheduled?: {
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry";
    targetMessageId?: string;
  };
  /**
   * How many times a recovery attempt was scheduled for this incident. A
   * running attempt compares it before and after its turn to tell that the
   * turn was cut off again and scheduled the next attempt. Optional for
   * backward-compat.
   */
  scheduleCount?: number;
  /**
   * The schedule ({@link scheduleCount}) whose turn has started. A recovery
   * callback is delivered at least once: after an isolate reset the same
   * payload runs again. If its turn had started, that turn was cut off, and
   * the interrupted turn's own recovery stores its partial and schedules the
   * next attempt. The callback delivered again reads this and leaves the
   * turn to it, so one interruption is continued once.
   */
  startedDelivery?: number;
  /**
   * The platform transient the last attempt hit, while the incident waits
   * for that attempt to run again. Cleared by the next schedule.
   */
  deferredError?: string;
  /**
   * Recoveries scheduled for this incident after a transient or rate-limited
   * stream error. Drives the retry backoff and is capped by `maxAttempts`.
   * Unlike `attempt`, it is not debounced and does not reset on progress: a
   * provider that fails every retry within seconds must still back off and
   * run out of attempts. Bumped by `ChatRecoveryEngine.recordTransientRetry`.
   */
  transientRetries?: number;
};

// ── Persisted storage keys (cutover contract) ──────────────────────────────

export const CHAT_RECOVERY_INCIDENT_KEY_PREFIX = "cf:chat-recovery:incident:";
/**
 * The pre-derivation forward-progress counter: a KV integer bumped per
 * credited chunk. The marker is now derived from the stream log
 * (`ReplyStreams.progressMarker`), and this key is only read — once per
 * isolate, to seed the derived marker so it never reads lower than the
 * high-water mark an incident recorded before the upgrade. The chat hosts
 * no longer write it (earlier versions mirrored the derived marker's
 * durable part into it); `bumpChatRecoveryProgress` is for hosts that keep
 * the counter themselves.
 */
export const CHAT_RECOVERY_PROGRESS_KEY = "cf:chat-recovery:progress";
/**
 * Durable record of an in-progress recovery so a "recovering…" status (#1620)
 * can be broadcast live and survive the set/clear happening in different
 * isolates (a continuation runs in a later alarm invocation).
 */
export const CHAT_RECOVERING_KEY = "cf:chat:recovering";
/**
 * Durable record of the last turn that ended in a terminal error / abandoned
 * recovery (#1645). Replayed on the next reconnect via the resume handshake;
 * cleared when a later turn supersedes it.
 */
export const CHAT_LAST_TERMINAL_KEY = "cf:chat:last-terminal";

// ── Budget defaults and tuning constants ───────────────────────────────────

/**
 * Secondary backstop only. The primary recovery bound is the no-progress wall
 * clock; with alarm debounce this cap rarely binds (it catches a pathological
 * tight alarm-loop). Kept high so the no-progress window seals first under
 * normal deploy cadence (#1637).
 */
export const DEFAULT_CHAT_RECOVERY_MAX_ATTEMPTS = 10;
/**
 * Runaway-loop guard default — the framework-imposed backstop on cumulative
 * recovery WORK (durable stream segments, see below) since an incident opened.
 *
 * Originally `Infinity` (rfc-chat-recovery-work-budget): the SDK shipped the
 * *mechanism* but no default cap, so a progressing turn was never terminated on
 * its own. Production issue #1825 showed that this is a footgun: an isolate that
 * OOMs mid-stream still credits a little progress before it dies, which resets
 * BOTH progress-keyed bounds (the attempt cap and the no-progress window) on
 * every wake — and a fast crash loop (each attempt inside the alarm-debounce
 * window) pins the attempt counter too. With `maxRecoveryWork = Infinity` the
 * ONLY instrument whose meter still climbs across such a loop is disabled, so
 * recovery re-runs the turn (and its LLM calls) forever.
 *
 * A finite default closes that loop out of the box: work climbs regardless of
 * debounce/progress resets, so a content-emitting runaway is always sealed with
 * `reason="work_budget_exceeded"`. The value is deliberately generous — it
 * bounds wasted re-run cost without clipping a normal interrupted turn (work
 * only accrues from the first interruption until the turn completes, after which
 * the incident is deleted). A very long agentic turn under heavy interruption
 * that legitimately needs more should raise `maxRecoveryWork` (or set it to
 * `Infinity` to restore the pre-#1825 unbounded behavior).
 *
 * The unit is one durable stream segment — about ten packed streaming chunks,
 * or one settled tool result, which is flushed on its own — plus one per
 * explicit credit for forwarded sub-agent output. The marker is derived from
 * the stream log (`ReplyStreams.progressMarker`), so that is what it can
 * count. The earlier KV counter credited per milestone chunk and per five
 * seconds of deltas, a coarser measure of streamed text; 10 000 segments
 * (on the order of 100 000 chunks of re-run output) keeps the budget as
 * generous as 1 000 credits was for delta-heavy turns, and still finite.
 */
export const DEFAULT_CHAT_RECOVERY_MAX_WORK = 10_000;
/**
 * Default number of interrupted attempts a turn may accumulate before recovery
 * seals it with `reason="interrupted_attempts_exceeded"` (#2613). The original
 * turn counts, so a turn that dies every time runs the model at most five
 * times. A deterministic memory-limit reset dies every time; a deploy rarely
 * lands on the same turn five times in a row, so five tolerates churn while
 * still bounding a crash loop.
 */
export const DEFAULT_CHAT_RECOVERY_MAX_INTERRUPTED_ATTEMPTS = 5;
export const DEFAULT_CHAT_RECOVERY_STABLE_TIMEOUT_MS = 10_000;
/**
 * Delay before retrying a recovery that timed out waiting for stable state.
 * Gives an actively-churning isolate (e.g. a deploy in flight) time to settle.
 */
export const CHAT_RECOVERY_STABLE_RETRY_DELAY_SECONDS = 3;
export const DEFAULT_CHAT_RECOVERY_TERMINAL_MESSAGE =
  "The assistant was interrupted and could not recover. Please try again.";
/**
 * Incidents that have not seen a new attempt within this window are assumed
 * abandoned and swept so durable storage does not grow without bound.
 */
export const CHAT_RECOVERY_INCIDENT_TTL_MS = 60 * 60 * 1000;
/**
 * PRIMARY recovery bound (#1637): seal an incident that has made no forward
 * progress for this long. Keyed to `lastProgressAt`, which resets on every
 * progress-bearing attempt — so a turn that keeps producing content survives
 * deploy churn indefinitely, while a genuinely stuck turn dies within 5 min.
 */
export const DEFAULT_CHAT_RECOVERY_NO_PROGRESS_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Alarm debounce: recovery alarms bunched within this window collapse into a
 * single attempt. A deploy rollout drops/reconnects the socket several times
 * over ~11–22s; without this, one logical deploy would burn several attempts.
 */
export const CHAT_RECOVERY_ALARM_DEBOUNCE_MS = 30 * 1000;
/**
 * Staleness bound for the live "recovering…" flag (#1620). A flag older than
 * this is treated as abandoned so it can neither pin the indicator on forever
 * nor suppress a genuinely-new recovering signal. NOT a recovery budget.
 */
export const CHAT_RECOVERING_FLAG_TTL_MS = 15 * 60 * 1000;

// ── Pure helpers ───────────────────────────────────────────────────────────

/**
 * Resolve a raw `chatRecovery` config field into the fully-defaulted form the
 * engine reasons about. Durable recovery is always enabled; a legacy runtime
 * `false` value from previously compiled JavaScript safely receives defaults.
 */
export function resolveChatRecoveryConfig(
  raw: ChatRecoveryConfig | undefined
): ResolvedChatRecoveryConfig {
  const custom = typeof raw === "object" && raw !== null ? raw : undefined;
  return {
    maxAttempts: Math.max(
      1,
      Math.floor(custom?.maxAttempts ?? DEFAULT_CHAT_RECOVERY_MAX_ATTEMPTS)
    ),
    stableTimeoutMs: Math.max(
      0,
      Math.floor(
        custom?.stableTimeoutMs ?? DEFAULT_CHAT_RECOVERY_STABLE_TIMEOUT_MS
      )
    ),
    terminalMessage:
      custom?.terminalMessage ?? DEFAULT_CHAT_RECOVERY_TERMINAL_MESSAGE,
    noProgressTimeoutMs: Math.max(
      0,
      Math.floor(
        custom?.noProgressTimeoutMs ??
          DEFAULT_CHAT_RECOVERY_NO_PROGRESS_TIMEOUT_MS
      )
    ),
    maxRecoveryWork:
      typeof custom?.maxRecoveryWork === "number" && custom.maxRecoveryWork >= 0
        ? custom.maxRecoveryWork
        : DEFAULT_CHAT_RECOVERY_MAX_WORK,
    maxInterruptedAttempts: resolveMaxInterruptedAttempts(custom),
    ...(custom?.shouldKeepRecovering
      ? { shouldKeepRecovering: custom.shouldKeepRecovering }
      : {}),
    ...(custom?.onExhausted ? { onExhausted: custom.onExhausted } : {})
  };
}

/**
 * Read the interruption budget, honoring the deprecated `maxOomRetries` alias
 * as `maxOomRetries + 1` so an explicit retry count keeps its meaning. A
 * negative or non-numeric value falls back to the default; `Infinity` is kept
 * and disables the bound.
 */
function resolveMaxInterruptedAttempts(
  custom: Exclude<ChatRecoveryConfig, true> | undefined
): number {
  const attempts = custom?.maxInterruptedAttempts;
  if (typeof attempts === "number" && attempts >= 0) {
    return Math.max(1, Math.floor(attempts));
  }
  const legacyRetries = custom?.maxOomRetries;
  if (typeof legacyRetries === "number" && legacyRetries >= 0) {
    return Math.floor(legacyRetries) + 1;
  }
  return DEFAULT_CHAT_RECOVERY_MAX_INTERRUPTED_ATTEMPTS;
}

/**
 * Stable identifier for a recovery incident.
 *
 * `recoveryKind` is intentionally NOT part of the identity: a single
 * interrupted turn can flip between "retry" (no chunks persisted) and
 * "continue" (partial chunks exist) across restarts, and the attempt budget
 * must be shared so recovery stays bounded by `maxAttempts`. This formula is a
 * cutover invariant.
 */
export function chatRecoveryIncidentId(input: {
  requestId: string;
  recoveryRootRequestId?: string | null;
  latestUserMessageId?: string | null;
  recoveryKind: ChatRecoveryKind;
}): string {
  return [
    input.recoveryRootRequestId ?? input.requestId,
    input.latestUserMessageId ?? ""
  ].join(":");
}

/** Durable storage key for an incident record. */
export function chatRecoveryIncidentKey(incidentId: string): string {
  return `${CHAT_RECOVERY_INCIDENT_KEY_PREFIX}${encodeURIComponent(incidentId)}`;
}

/**
 * Select incident keys that have been inactive past the TTL. Pure over a map of
 * stored incidents; the caller performs the batched delete.
 */
export function selectStaleIncidentKeys(
  entries: Map<string, ChatRecoveryIncident | undefined>,
  now: number
): string[] {
  const staleKeys: string[] = [];
  for (const [key, incident] of entries) {
    const lastActive = incident?.lastAttemptAt ?? incident?.firstSeenAt ?? 0;
    if (now - lastActive > CHAT_RECOVERY_INCIDENT_TTL_MS) {
      staleKeys.push(key);
    }
  }
  return staleKeys;
}

/**
 * Sweep recovery incidents inactive past the TTL from durable storage. Lists by
 * the incident key prefix, selects stale keys (`selectStaleIncidentKeys`), and
 * batch-deletes them — the DO KV `delete([...])` accepts up to
 * `KV_DELETE_MAX_KEYS` per call, collapsing N awaited round-trips into
 * ceil(N / 128). Shared by `AIChatAgent` and `Think` so the sweep policy lives in
 * one place. See `design/rfc-chat-recovery-foundation.md`.
 */
export async function sweepStaleChatRecoveryIncidents(
  storage: Pick<DurableObjectStorage, "list" | "delete">,
  now: number
): Promise<void> {
  const entries = await storage.list<ChatRecoveryIncident>({
    prefix: CHAT_RECOVERY_INCIDENT_KEY_PREFIX
  });
  const staleKeys = selectStaleIncidentKeys(entries, now);
  for (let i = 0; i < staleKeys.length; i += KV_DELETE_MAX_KEYS) {
    await storage.delete(staleKeys.slice(i, i + KV_DELETE_MAX_KEYS));
  }
}

/**
 * List the persisted recovery incidents that are still live (status
 * `detected` / `scheduled` / `attempting`) — i.e. NOT yet terminalized
 * (`exhausted` / `failed`). Used by the alarm-boundary OOM circuit breaker
 * (#1825) to find the incident(s) it must seal when the in-DO budgets could not.
 * Lists by the incident key prefix so the storage layout stays encapsulated.
 */
export async function listActiveChatRecoveryIncidents(
  storage: Pick<DurableObjectStorage, "list">
): Promise<{ key: string; incident: ChatRecoveryIncident }[]> {
  const entries = await storage.list<ChatRecoveryIncident>({
    prefix: CHAT_RECOVERY_INCIDENT_KEY_PREFIX
  });
  const active: { key: string; incident: ChatRecoveryIncident }[] = [];
  for (const [key, incident] of entries) {
    if (
      incident &&
      (incident.status === "detected" ||
        incident.status === "scheduled" ||
        incident.status === "attempting")
    ) {
      active.push({ key, incident });
    }
  }
  return active;
}

/**
 * Read the durable monotonic recovery-progress counter (0 when unset). The value
 * feeds the no-progress budget decision; shared by `AIChatAgent` and `Think`.
 */
export async function readChatRecoveryProgress(
  storage: Pick<DurableObjectStorage, "get">
): Promise<number> {
  return (await storage.get<number>(CHAT_RECOVERY_PROGRESS_KEY)) ?? 0;
}

/**
 * Advance the KV progress counter by one.
 *
 * @deprecated Hosts no longer bump a counter per credited chunk: the marker
 * is derived from the stream log (`ReplyStreams.progressMarker`) and
 * explicit credits go through `ReplyStreams.creditProgress`. Kept for
 * code that still maintains the KV counter; a value written here is folded
 * into the derived marker on the next seed.
 */
export async function bumpChatRecoveryProgress(
  storage: Pick<DurableObjectStorage, "get" | "put">
): Promise<void> {
  const current = (await storage.get<number>(CHAT_RECOVERY_PROGRESS_KEY)) ?? 0;
  await storage.put(CHAT_RECOVERY_PROGRESS_KEY, current + 1);
}

/**
 * Throttle window for crediting a parent turn's recovery progress from forwarded
 * sub-agent (agent-tool) stream chunks (N9). Forwarding a child's chunks IS
 * forward progress for the parent, but the credit must not write storage per
 * token.
 */
export const AGENT_TOOL_STREAM_PROGRESS_BUMP_THROTTLE_MS = 5_000;

/**
 * Per-isolate throttle gate for agent-tool stream-progress crediting (N9). The
 * `_lastBumpAt` clock is in-memory, so it resets per isolate and the first
 * forwarded chunk after a restart always credits. `shouldCredit(now)` returns
 * `true` at most once per `AGENT_TOOL_STREAM_PROGRESS_BUMP_THROTTLE_MS` window and
 * records the time on each credit. Shared by `AIChatAgent` and `Think`.
 */
export class AgentToolStreamProgressThrottle {
  private _lastBumpAt = 0;
  shouldCredit(now: number): boolean {
    if (now - this._lastBumpAt < AGENT_TOOL_STREAM_PROGRESS_BUMP_THROTTLE_MS) {
      return false;
    }
    this._lastBumpAt = now;
    return true;
  }
}

/**
 * Throttle window for crediting recovery progress from mid-segment streaming
 * content (text/reasoning/tool-input deltas). A milestone chunk credits
 * unconditionally; deltas credit at most once per window so a long single
 * segment registers forward progress across crashes without writing storage per
 * token. 5s is far finer than the 300s no-progress budget, so any crash gap
 * longer than this window over an actively-streaming segment still credits.
 */
export const CHAT_STREAM_PROGRESS_CREDIT_THROTTLE_MS = 5_000;

/**
 * Per-isolate throttle gate for crediting recovery progress from mid-segment
 * streaming-content chunks — the delta arm of {@link shouldCreditStreamProgress}.
 * The `_lastBumpAt` clock is in-memory, so it resets per isolate and the first
 * delta after a restart always credits. Shared by `AIChatAgent` and `Think`.
 */
export class StreamProgressCreditThrottle {
  private _lastBumpAt = 0;
  shouldCredit(now: number): boolean {
    if (now - this._lastBumpAt < CHAT_STREAM_PROGRESS_CREDIT_THROTTLE_MS) {
      return false;
    }
    this._lastBumpAt = now;
    return true;
  }
}

// ── Terminal + recovering status storage glue ──────────────────────────────
//
// Durable records for the terminal-error / "recovering…" reconnect UX. The
// keys (`CHAT_LAST_TERMINAL_KEY`, `CHAT_RECOVERING_KEY`) and the flag TTL are
// cutover-contract constants above; these helpers were byte-identical in both
// packages apart from the recovering-broadcast wire-type enum and broadcast
// wrapper, which are passed in. Shared by `AIChatAgent` and `Think`.

/** Durable record of the last turn that ended in a terminal error (#1645). */
export type ChatTerminalRecord = {
  requestId: string;
  body: string;
  /** The request's originating user message ids (#2280). */
  messageIds?: string[];
};

/**
 * Persist a durable record of the last terminal turn so a client that
 * (re)connects after the turn ended still learns its outcome (#1645). Kept
 * until a later turn supersedes it ({@link clearChatTerminal}); a single record
 * is sufficient because only the most recent terminal is relevant.
 */
export async function recordChatTerminal(
  storage: Pick<DurableObjectStorage, "put">,
  requestId: string,
  body: string,
  messageIds?: string[]
): Promise<void> {
  const record: ChatTerminalRecord = { requestId, body };
  if (messageIds?.length) record.messageIds = messageIds;
  await storage.put(CHAT_LAST_TERMINAL_KEY, record);
}

/**
 * Clear the durable terminal record once a later turn supersedes it (#1645).
 *
 * @param endedRequestId - The turn that just ended without an error, when
 *   that is why the record is cleared. A record made for that same turn is
 *   kept: recovery gave up on it while it was still running (a live stall
 *   with the budget spent), and the turn then ended as aborted. The record
 *   is the only trace of the give-up for a client that was away.
 */
export async function clearChatTerminal(
  storage: Pick<DurableObjectStorage, "get" | "delete">,
  endedRequestId?: string
): Promise<void> {
  if (endedRequestId !== undefined) {
    const record = await storage.get<ChatTerminalRecord>(
      CHAT_LAST_TERMINAL_KEY
    );
    if (record?.requestId === endedRequestId) return;
  }
  await storage.delete(CHAT_LAST_TERMINAL_KEY);
}

/** Read the pending terminal record, or `null` if none is stored (#1645). */
export async function pendingChatTerminal(
  storage: Pick<DurableObjectStorage, "get">
): Promise<ChatTerminalRecord | null> {
  return (
    (await storage.get<ChatTerminalRecord>(CHAT_LAST_TERMINAL_KEY)) ?? null
  );
}

/** Durable record shape for the live "recovering…" flag (#1620). */
type RecoveringRecord = { requestId?: string; at?: number };

/**
 * Build the on-connect "recovering…" replay frame (#1620), or `null` when no
 * (non-stale) recovery is in progress. A client that connects between recovery
 * attempts (no active stream) reads the turn as working rather than frozen. A
 * record older than the flag TTL is treated as abandoned (its terminal-clear
 * never ran) and skipped, so a dead recovery can't show "recovering…" forever.
 * `messageType` is the package's recovering wire-type enum.
 */
export async function buildChatRecoveringFrame(
  storage: Pick<DurableObjectStorage, "get">,
  messageType: string,
  now: number
): Promise<Record<string, unknown> | null> {
  const recovering = await storage.get<RecoveringRecord>(CHAT_RECOVERING_KEY);
  if (
    !recovering ||
    now - (recovering.at ?? 0) >= CHAT_RECOVERING_FLAG_TTL_MS
  ) {
    return null;
  }
  return {
    type: messageType,
    recovering: true,
    ...(recovering.requestId ? { id: recovering.requestId } : {})
  };
}

/**
 * The number of the recovery attempt that follows: 1 after progress (a
 * recovery that moved the reply on starts its count again), the same
 * number for a second report inside the debounce window, else one more.
 *
 * @param existing - The turn's incident so far, if it has one.
 * @param currentProgress - The turn's progress now.
 * @param now - The time, in ms.
 * @internal
 */
export function chatRecoveryAttemptNumber(
  existing: Pick<
    ChatRecoveryIncident,
    "attempt" | "progress" | "lastAttemptAt"
  > | null,
  currentProgress: number,
  now: number
): number {
  if (existing == null) return 1;
  if (currentProgress > (existing.progress ?? 0)) return 1;
  if (now - existing.lastAttemptAt < CHAT_RECOVERY_ALARM_DEBOUNCE_MS) {
    return existing.attempt ?? 1;
  }
  return (existing.attempt ?? 0) + 1;
}

/**
 * Set or clear the live "recovering…" status (#1620). Persists a durable record
 * (so set/clear stay consistent across the isolates a recovery spans) and
 * broadcasts a recovering frame — but only on a genuine transition, so a
 * deploy/reconnect storm (which re-detects recovery many times) doesn't spam
 * the wire. A flag older than the TTL is stale: the owning incident was
 * abandoned without a terminal (e.g. the DO went idle before recovery could
 * resolve), so it is treated as not-recovering and can neither pin the
 * indicator on forever nor suppress a genuinely-new recovering signal.
 * `messageType` is the package's recovering wire-type enum; `broadcast` is the
 * package's chat-broadcast wrapper.
 */
export async function setChatRecovering(
  active: boolean,
  requestId: string | undefined,
  deps: {
    storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
    messageType: string;
    broadcast: (frame: Record<string, unknown>) => void;
    now: number;
  }
): Promise<void> {
  const { storage, messageType, broadcast, now } = deps;
  const existing = await storage.get<RecoveringRecord>(CHAT_RECOVERING_KEY);
  const activeExisting =
    existing && now - (existing.at ?? 0) < CHAT_RECOVERING_FLAG_TTL_MS;
  if (active) {
    if (activeExisting) return; // already recovering — idempotent, no re-broadcast
    await storage.put(CHAT_RECOVERING_KEY, {
      ...(requestId ? { requestId } : {}),
      at: now
    });
  } else {
    if (!existing) return; // not recovering — nothing to clear
    await storage.delete(CHAT_RECOVERING_KEY);
    requestId = requestId ?? existing.requestId;
  }
  broadcast({
    type: messageType,
    recovering: active,
    ...(requestId ? { id: requestId } : {})
  });
}

// ── Incident budget evaluation ─────────────────────────────────────────────

/**
 * Observability event produced by an incident evaluation or a status
 * transition, emitted by the caller. The `detected`/`attempt` events come from
 * the budget evaluation (begin path); the `scheduled` event comes from
 * `ChatRecoveryEngine.scheduleRecovery`; the `completed`/`skipped`/`failed`
 * events come from `ChatRecoveryEngine.updateIncident`. `reason` is carried only
 * by the `skipped`/`failed` transitions that record a cause.
 */
export type ChatRecoveryIncidentEvent = {
  type:
    | "chat:recovery:detected"
    | "chat:recovery:attempt"
    | "chat:recovery:scheduled"
    | "chat:recovery:completed"
    | "chat:recovery:skipped"
    | "chat:recovery:failed";
  incidentId: string;
  requestId: string;
  attempt: number;
  maxAttempts: number;
  recoveryKind: ChatRecoveryKind;
  reason?: string;
};

export type EvaluateChatRecoveryIncidentInput = {
  /** Recovery identity for this turn. */
  identity: {
    requestId: string;
    recoveryRootRequestId?: string | null;
    latestUserMessageId?: string | null;
    recoveryKind: ChatRecoveryKind;
  };
  /** Why this evaluation is running; decides whether it counts an interruption. */
  trigger: ChatRecoveryTrigger;
  /** Fully-resolved recovery config. */
  config: ResolvedChatRecoveryConfig;
  /** The existing incident for this identity, or `null` if this is fresh. */
  existing: ChatRecoveryIncident | null;
  /** Current value of the durable monotonic progress counter. */
  currentProgress: number;
  /**
   * What the turn has produced so far, when that is not the progress
   * counter: a caller whose progress leaves something out (chunks that only
   * frame a reply) still charges the recovery only for what came after it
   * began. Monotonic. Default: the progress counter.
   */
  currentWork?: number;
  /**
   * Whether the turn is parked on a pending CLIENT interaction (an
   * `input-available` client-tool part or an `approval-requested` part). Such a
   * turn is waiting on the human, not stuck, so it is budget-free.
   */
  awaitingClientInteraction: boolean;
  /** Injected clock (epoch ms) for deterministic tests. */
  now: number;
  /**
   * Invoked when `config.shouldKeepRecovering` throws. Lets each package keep
   * its own log prefix. A throwing predicate is treated as "keep recovering".
   */
  onShouldKeepRecoveringError?: (error: unknown) => void;
};

export type EvaluateChatRecoveryIncidentResult = {
  /** The next incident record to persist. */
  incident: ChatRecoveryIncident;
  /** Whether this incident is now sealed as exhausted. */
  exhausted: boolean;
  /** Observability events to emit, in order. */
  events: ChatRecoveryIncidentEvent[];
};

/**
 * Compute the next recovery incident and budget decision.
 *
 * This is the durable recovery budget — a faithful extraction of
 * `_beginChatRecoveryIncident` from both `AIChatAgent` and `Think`. The
 * instruments are decoupled by what they catch:
 *
 *  - STUCK — no-progress window: `lastProgressAt` resets on every
 *    progress-bearing attempt, so a turn that keeps producing content survives
 *    churn indefinitely; a stuck turn is sealed after `noProgressTimeoutMs`.
 *  - DEBOUNCE — alarms bunched within `CHAT_RECOVERY_ALARM_DEBOUNCE_MS` collapse
 *    into one attempt, so a single rollout's reconnect storm isn't N attempts.
 *  - ALARM-LOOP — the attempt cap (resets on progress) catches a tight
 *    no-progress alarm loop.
 *  - RUNAWAY — the work budget seals a loop that keeps emitting content but
 *    never converges. Keyed to WORK done, not wall-clock. Defaults to no cap.
 *  - CRASH-LOOP — the interruption budget counts attempts whose isolate died
 *    before they finished, and never resets on progress. The death is
 *    counted by whoever starts the next attempt, because the isolate that
 *    died cannot record anything (#2613).
 *  - CALLER — `shouldKeepRecovering` lets the integrator express a
 *    token/cost/step budget the SDK should not hardcode. Consulted only when no
 *    hard bound has already sealed the incident, and never on first detection.
 *
 * A turn parked on a pending client interaction is budget-free: every bound is
 * suppressed and the no-progress clock kept fresh.
 */
export async function evaluateChatRecoveryIncident(
  input: EvaluateChatRecoveryIncidentInput
): Promise<EvaluateChatRecoveryIncidentResult> {
  const {
    identity,
    trigger,
    config,
    existing,
    currentProgress,
    currentWork,
    awaitingClientInteraction,
    now
  } = input;

  const incidentId = chatRecoveryIncidentId(identity);
  const recoveryRootRequestId =
    identity.recoveryRootRequestId ?? identity.requestId;

  // Forward-progress detection. A mid-turn deploy resets the Durable Object;
  // the interrupted continuation is re-detected on the next wake. A turn that
  // followed real progress (more durably-produced content than the last attempt
  // saw) is environmental churn, not a poison turn.
  const prevProgress = existing?.progress ?? 0;
  const madeProgress = existing != null && currentProgress > prevProgress;

  // While a client interaction is pending the turn is budget-free, and the
  // no-progress clock is kept fresh so the turn has a full window once the human
  // finally answers.
  const lastProgressAt =
    madeProgress || awaitingClientInteraction
      ? now
      : (existing?.lastProgressAt ?? existing?.firstSeenAt ?? now);
  const noProgressExceeded =
    existing != null &&
    !awaitingClientInteraction &&
    now - lastProgressAt > config.noProgressTimeoutMs;

  // Reuse the durable progress counter as a work meter. Baseline is captured
  // when the incident opens; `work` is what the turn produced since.
  const progress = Math.max(prevProgress, currentProgress);
  const produced = Math.max(progress, currentWork ?? progress);
  const workBaseline = existing?.workBaseline ?? currentWork ?? currentProgress;
  const work = Math.max(0, produced - workBaseline);
  const workBudgetExceeded =
    existing != null &&
    Number.isFinite(config.maxRecoveryWork) &&
    work > config.maxRecoveryWork;

  // Interruption budget (#2613). The isolate that died cannot write, so the
  // death is counted by whoever starts the next attempt. A replay with no
  // incident yet is the original turn's death. Otherwise a death shows up as
  // `attemptsInFlight` entries left by another isolate. A second report of
  // the same death finds only this isolate's entries and counts nothing.
  // Neither progress nor debounce resets the count: a turn that re-runs and
  // dies again streams output, and can die faster than the debounce window.
  const newlyInterrupted =
    trigger.kind !== "interrupted"
      ? 0
      : existing == null
        ? 1
        : deadIsolateCount(existing.attemptsInFlight, trigger.attempt);
  const interruptedAttempts =
    (existing?.interruptedAttempts ?? 0) + newlyInterrupted;
  const interruptedBudgetExceeded =
    !awaitingClientInteraction &&
    interruptedAttempts >= config.maxInterruptedAttempts;

  const transientRetries = existing?.transientRetries ?? 0;
  const transientBudgetExceeded =
    existing != null &&
    !awaitingClientInteraction &&
    transientRetries >= config.maxAttempts;

  const debounced =
    existing != null &&
    !madeProgress &&
    now - existing.lastAttemptAt < CHAT_RECOVERY_ALARM_DEBOUNCE_MS;

  const attempt = chatRecoveryAttemptNumber(existing, currentProgress, now);

  // Consult the caller predicate only when no hard bound has already sealed the
  // incident — a buggy/expensive hook must not run after we've decided, and a
  // throwing hook must not wedge the turn (log and treat as "continue"). Never
  // called on first detection (existing == null).
  let abortedByCaller = false;
  if (
    existing != null &&
    !awaitingClientInteraction &&
    config.shouldKeepRecovering &&
    !noProgressExceeded &&
    !workBudgetExceeded &&
    !interruptedBudgetExceeded &&
    !transientBudgetExceeded &&
    attempt <= config.maxAttempts
  ) {
    try {
      const ctx: ChatRecoveryProgressContext = {
        incidentId,
        requestId: identity.requestId,
        recoveryRootRequestId,
        attempt,
        maxAttempts: config.maxAttempts,
        recoveryKind: identity.recoveryKind,
        work,
        ageMs: now - (existing.firstSeenAt ?? now)
      };
      const decision = await config.shouldKeepRecovering(ctx);
      abortedByCaller = decision === false;
    } catch (error) {
      input.onShouldKeepRecoveringError?.(error);
    }
  }

  const exhausted =
    !awaitingClientInteraction &&
    (interruptedBudgetExceeded ||
      noProgressExceeded ||
      workBudgetExceeded ||
      abortedByCaller ||
      transientBudgetExceeded ||
      attempt > config.maxAttempts);

  const incident: ChatRecoveryIncident = {
    incidentId,
    requestId: identity.requestId,
    recoveryRootRequestId,
    recoveryKind: identity.recoveryKind,
    attempt,
    maxAttempts: config.maxAttempts,
    status: exhausted ? "exhausted" : "attempting",
    firstSeenAt: existing?.firstSeenAt ?? now,
    lastAttemptAt: now,
    lastProgressAt,
    progress,
    workBaseline,
    ...(interruptedAttempts > 0 ? { interruptedAttempts } : {}),
    ...attemptsInFlightAfter(trigger, existing, exhausted),
    ...(transientRetries > 0 ? { transientRetries } : {}),
    // Carried across evaluations: a running attempt compares it before and
    // after its turn.
    ...(existing?.scheduleCount
      ? { scheduleCount: existing.scheduleCount }
      : {}),
    // Carried until the next schedule replaces the count it names: a
    // callback delivered again while this evaluation's recovery is still
    // deciding must not run the turn in the meantime.
    ...(existing?.startedDelivery !== undefined
      ? { startedDelivery: existing.startedDelivery }
      : {}),
    ...(exhausted
      ? {
          reason: interruptedBudgetExceeded
            ? "interrupted_attempts_exceeded"
            : workBudgetExceeded
              ? "work_budget_exceeded"
              : noProgressExceeded
                ? "no_progress_timeout"
                : abortedByCaller
                  ? "recovery_aborted"
                  : "max_attempts_exceeded"
        }
      : {})
  };

  const events: ChatRecoveryIncidentEvent[] = [];
  if (!existing) {
    events.push({
      type: "chat:recovery:detected",
      incidentId,
      requestId: identity.requestId,
      attempt,
      maxAttempts: config.maxAttempts,
      recoveryKind: identity.recoveryKind
    });
  }
  events.push({
    type: "chat:recovery:attempt",
    incidentId,
    requestId: identity.requestId,
    attempt,
    maxAttempts: config.maxAttempts,
    recoveryKind: identity.recoveryKind
  });

  return { incident, exhausted, events };
}

/**
 * How many other isolates left attempts in `recorded`. Each such isolate died
 * mid-attempt once, however many attempts it was running.
 */
function deadIsolateCount(
  recorded: ReadonlyArray<ChatRecoveryAttempt> | undefined,
  current: ChatRecoveryAttempt
): number {
  const dead = new Set<string>();
  for (const attempt of recorded ?? []) {
    if (attempt.isolate !== current.isolate) dead.add(attempt.isolate);
  }
  return dead.size;
}

/** The attempts in `recorded` that are still running in `current`'s isolate. */
function liveAttempts(
  recorded: ReadonlyArray<ChatRecoveryAttempt> | undefined,
  current: ChatRecoveryAttempt
): ChatRecoveryAttempt[] {
  return (recorded ?? []).filter(
    (attempt) => attempt.isolate === current.isolate
  );
}

/** Persist `attempts` only when there is at least one. */
function withAttemptsInFlight(attempts: ChatRecoveryAttempt[]): {
  attemptsInFlight?: ChatRecoveryAttempt[];
} {
  return attempts.length > 0 ? { attemptsInFlight: attempts } : {};
}

/**
 * The `attemptsInFlight` an incident opening leaves behind. A replay drops
 * the dead isolates' entries it just counted and adds itself, unless the
 * incident is now sealed; a stall leaves the running attempts untouched.
 */
function attemptsInFlightAfter(
  trigger: ChatRecoveryTrigger,
  existing: ChatRecoveryIncident | null,
  exhausted: boolean
): { attemptsInFlight?: ChatRecoveryAttempt[] } {
  if (trigger.kind === "interrupted") {
    const live = liveAttempts(existing?.attemptsInFlight, trigger.attempt);
    return withAttemptsInFlight(exhausted ? live : [...live, trigger.attempt]);
  }
  return withAttemptsInFlight([...(existing?.attemptsInFlight ?? [])]);
}

/** Input for {@link admitChatRecoveryAttempt}. */
export type AdmitChatRecoveryAttemptInput = {
  /** The persisted incident the attempt belongs to. */
  existing: ChatRecoveryIncident;
  /** The attempt about to start. */
  attempt: ChatRecoveryAttempt;
  /** Fully-resolved recovery config. */
  config: ResolvedChatRecoveryConfig;
  /** Whether the turn is parked on a pending client interaction. */
  awaitingClientInteraction: boolean;
};

/**
 * Admit one recovery attempt (a `_chatRecoveryContinue` / `_chatRecoveryRetry`
 * callback and the turn it starts) before it does any heavy work (#2613).
 *
 * Entries in `attemptsInFlight` left by other isolates are attempts that
 * died, for example to a memory-limit reset before or during their turn.
 * Each such isolate counts as one interrupted attempt and its entries are
 * dropped. The returned incident adds `attempt` to the running attempts,
 * unless the budget is spent, in which case the caller seals the incident
 * instead of running anything. A parked turn is budget-free: it is counted
 * but never sealed.
 *
 * @param input - The incident, the attempt about to start, and the budget.
 * @returns The incident to persist, and whether the budget is spent.
 */
export function admitChatRecoveryAttempt(
  input: AdmitChatRecoveryAttemptInput
): { incident: ChatRecoveryIncident; exhausted: boolean } {
  const { existing, attempt, config, awaitingClientInteraction } = input;
  const interruptedAttempts =
    (existing.interruptedAttempts ?? 0) +
    deadIsolateCount(existing.attemptsInFlight, attempt);
  const exhausted =
    !awaitingClientInteraction &&
    interruptedAttempts >= config.maxInterruptedAttempts;
  const live = liveAttempts(existing.attemptsInFlight, attempt);
  const { attemptsInFlight: _previous, ...rest } = existing;
  return {
    incident: {
      ...rest,
      ...(interruptedAttempts > 0 ? { interruptedAttempts } : {}),
      ...withAttemptsInFlight(exhausted ? live : [...live, attempt])
    },
    exhausted
  };
}

/**
 * Remove `attempt` from the running attempts once it finished in this
 * isolate. Other running attempts stay recorded.
 *
 * @param existing - The persisted incident.
 * @param attempt - The attempt that finished.
 * @returns The incident to persist, or `null` when `attempt` is not recorded.
 */
export function finishChatRecoveryAttempt(
  existing: ChatRecoveryIncident,
  attempt: ChatRecoveryAttempt
): ChatRecoveryIncident | null {
  const recorded = existing.attemptsInFlight ?? [];
  const remaining = recorded.filter((entry) => entry.token !== attempt.token);
  if (remaining.length === recorded.length) return null;
  const { attemptsInFlight: _finished, ...rest } = existing;
  return { ...rest, ...withAttemptsInFlight(remaining) };
}
