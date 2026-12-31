/**
 * What a host's public methods and socket handler call, as functions over
 * the chat's capabilities (design/rfc-slim-hosts.md, "The chat module"):
 * start a turn, cancel one, clear the chat, answer a tool, and dispatch a
 * chat protocol frame. Each is a few lines over Tasks and Sessions; the turn
 * itself is the run of `chatTurnDefinition`.
 *
 * @internal Sibling-package support, not a public API.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Connection } from "../lifecycle/types";
import type { UIMessage } from "ai";
import type { TaskJson } from "../tasks/types";
import {
  CONTINUATION_COALESCE_MS,
  chatClientView,
  answerInStoredStream,
  storedStreamAwaits,
  chatTurnStreamId,
  continueRequestsOf,
  runningTurnsOf,
  type ContinueRequests,
  STOPPED_METADATA,
  liveTurnsOf,
  offeredIn,
  parkedIn,
  type ParkedTab,
  replayedIn,
  releaseParked,
  CHAT_CLEARED,
  interruptedTurn,
  recoveryEndsIn,
  recoveryOpen,
  retryingTurn,
  tellEnd,
  toldBefore,
  spanned,
  toldEndsIn,
  requestContextsOf,
  newestQuestion,
  distrustHeld,
  heldTrustIn,
  type ChatDeps,
  type ChatTurnInput
} from "./chat-host";
import { storedAsFacet } from "../dynamic-agents/facet-flag";
import { frameText } from "./chat-frames";
import { StreamNotFoundError } from "../streams/errors";
import {
  clearRecentChatTerminals,
  lastChatTerminalError,
  recentChatTerminal,
  recordRecentChatTerminal,
  type ChatRecentTerminal
} from "./recent-terminals";
import { mergeUserMessages } from "./merge-user-messages";
import { originMessageIds } from "./origin-message-ids";
import {
  chatOriginIn,
  isAddOnly,
  chatOriginOf,
  endedDeliveriesIn,
  forgetToldEnd,
  messageIdsOf,
  waitingDeliveriesIn
} from "./chat-host";
import { sendIfOpen } from "./connection";
import { CHAT_MESSAGE_TYPES, STREAM_RESUME_NONE_REASONS } from "./protocol";
import { parseChatRequest } from "./parse-protocol";
import {
  CHAT_REQUEST_CONTEXT_KEY as REQUEST_CONTEXT_KEY,
  heldAnswerRestorer,
  storableRequestContext,
  dropHeldAnswers,
  heldAnswerOf,
  storedHeldAnswers,
  storeHeldAnswer,
  type HeldAnswer
} from "./chat-host";
import { parseProtocolMessage } from "./parse-protocol";
import { isConnectionReadonly } from "../websockets/connection-flags";
import {
  applyToolUpdate,
  toolApprovalUpdate,
  toolResultUpdate,
  type ToolPartUpdate
} from "./tool-state";

/** Where a host runs its chat turns: its definition's name and its lane. */
export interface ChatLane {
  readonly definition: string;
  readonly lane: string;
  /** How a new message that arrives while turns wait or run joins them. */
  readonly arrival?: ChatArrival;
  /**
   * What `"merge"` stores for the questions one turn answers together:
   * `"one"` (the default) joins them into one user message, which keeps the
   * newest one's id; `"each"` keeps every question as a message of its own.
   * Each host passes the shape its docs state.
   */
  readonly merged?: "one" | "each";
  /**
   * The host removes the chat's oldest messages past a limit
   * (`maxPersistedMessages`). A message a tab lists before one the
   * transcript holds, and that the transcript does not hold, is then one
   * the limit removed, and is not stored again. Without it such a message
   * is stored, and the host reconciles it (a tab's own copy of a reply).
   */
  readonly trims?: boolean;
  /**
   * A question the tab sent again with its text changed (the same message
   * id, edited) is answered anew: the replies stored after it leave the
   * transcript, as they do when it is sent again unchanged. Without it the
   * edit is stored and its reply is added after what the transcript holds.
   */
  readonly editRestarts?: boolean;
}

/**
 * How a turn that arrives while others wait or run joins the lane (a host's
 * `messageConcurrency`): `"queue"` waits its turn; `"latest"` and `"merge"`
 * skip the waiting turns that arrived the same way, and answer their
 * questions too (the arriving turn carries their messages); `"drop"` is not
 * started at all; `{ debounceMs }` is `"latest"` that also waits for quiet.
 */
export type ChatArrival =
  | "queue"
  | "latest"
  | "merge"
  | "drop"
  | { readonly debounceMs: number };

/**
 * How much of a tab's list one read of stored messages covers, when the
 * host's own list does not vouch for them: this many messages, or fewer
 * once what the tab sent for them reaches this size (a stored message is
 * about the size of the one sent back).
 */
const COMPARED_BATCH_MESSAGES = 64;
const COMPARED_BATCH_BYTES = 1_000_000;

/**
 * The stored copy of each message in a tab's list, in the list's order, or
 * `null` for one the transcript does not hold.
 */
async function storedCopiesOf(
  deps: ChatDeps,
  session: ReturnType<ChatDeps["sessions"]["session"]>,
  sent: readonly UIMessage[]
): Promise<Array<UIMessage | null>> {
  const held: Array<UIMessage | null> = [];
  // A tab sends its whole list with every request. A message equal to the
  // one the host holds in memory is stored as it is: only the others are
  // read, so a long chat's request does not read every message again.
  const inMemory = new Map(
    (
      (heldTrustIn(deps.streams).trusted ? deps.heldMessages?.() : undefined) ??
      (await deps.transcript?.(false)) ??
      []
    ).map((message) => [message.id, message])
  );
  // The others are compared with what is stored, read a batch at a time:
  // a long list costs a statement a batch, never one a message.
  let batch: number[] = [];
  let batchBytes = 0;
  const readBatch = async (): Promise<void> => {
    if (batch.length === 0) return;
    const stored = await session.internal_messagesById(
      batch.map((i) => sent[i].id)
    );
    for (const i of batch) {
      held[i] = (stored.get(sent[i].id) as UIMessage | undefined) ?? null;
    }
    batch = [];
    batchBytes = 0;
  };
  for (let i = 0; i < sent.length; i++) {
    const text = JSON.stringify(sent[i]);
    const own = inMemory.get(sent[i].id);
    if (own !== undefined && JSON.stringify(own) === text) {
      held[i] = own;
      continue;
    }
    batch.push(i);
    batchBytes += text.length;
    if (
      batch.length >= COMPARED_BATCH_MESSAGES ||
      batchBytes >= COMPARED_BATCH_BYTES
    ) {
      await readBatch();
    }
  }
  await readBatch();
  return held;
}

/**
 * Start a chat turn: store the messages it brings, then start its run on the
 * lane. Returns the run id, which is the turn's request id.
 */
export async function submitTurn(
  deps: ChatDeps,
  lane: ChatLane,
  input: ChatTurnInput,
  options: {
    requestId?: string;
    idempotencyKey?: string;
    arrival?: ChatArrival;
    /** Store this turn's tools and body as the chat's request context. */
    storeContext?: boolean;
    /** Stops the turn, waiting or running, when it aborts. */
    signal?: AbortSignal;
    /** Keep the run after it settles, for a caller that reads it later. */
    retain?: boolean;
    /** The run's metadata (the core's own is under its `chat` key). */
    metadata?: Record<string, TaskJson>;
  } = {}
): Promise<{ requestId: string; dropped?: true }> {
  const session = deps.sessions.session(input.session ?? deps.session ?? "");
  // The turn stores the request's messages when it starts (after the
  // replies queued before it); it carries only those the transcript does not
  // already hold as they are, since a tab sends its whole list.
  const fresh: UIMessage[] = [];
  const arrival = options.arrival ?? "queue";
  const replaced: Array<{
    id: string;
    metadata: Readonly<Record<string, unknown>> | undefined;
  }> = [];
  // A turn that replaces the waiting ones answers their questions too: it
  // carries their messages, which they would have stored when they started.
  // A readonly connection's turn does not displace one: the waiting
  // message is carried, and the request's message of that id left out.
  const readonlyRequest =
    chatOriginIn(options.metadata)?.originReadonly === true;
  const carried = new Set<string>();
  // The messages a readonly connection brought, carried ones included: the
  // turn stores each only under an id the chat does not hold then.
  const addOnly = new Set<string>();
  if (arrival !== "queue" && arrival !== "drop") {
    for (const waiting of deps.tasks.peekList({
      definition: lane.definition,
      lane: lane.lane,
      status: ["pending"],
      results: false,
      order: "oldest"
    })) {
      if (
        waiting.waitReason !== "overlap" &&
        waiting.waitReason !== "debounce"
      ) {
        continue;
      }
      const waitingMetadata = deps.tasks.peek(waiting.runId)?.metadata;
      replaced.push({ id: waiting.runId, metadata: waitingMetadata });
      const waitingInput = deps.tasks.inputOf<ChatTurnInput>(waiting.runId);
      for (const message of waitingInput?.messages ?? []) {
        if (
          readonlyRequest ||
          !(input.messages ?? []).some((m) => m.id === message.id)
        ) {
          fresh.push(message);
          carried.add(message.id);
          if (isAddOnly(waitingInput, waitingMetadata, message.id)) {
            addOnly.add(message.id);
          }
        }
      }
    }
  }
  // Messages the transcript already holds that the tab sent back changed:
  // they are stored again as themselves, never as part of a new question.
  const edited = new Set<(typeof fresh)[number]>();
  // On a host that trims (`lane.trims`), a message the tab lists BEFORE one
  // the transcript still holds, and that the transcript does not hold, was
  // removed by the limit: a tab that still shows it sends it back, and it
  // is not stored again. Stored again it would land after the newer
  // messages, and the next trim would keep it and drop those.
  const sent = readonlyRequest
    ? (input.messages ?? []).filter((message) => !carried.has(message.id))
    : (input.messages ?? []);
  const held = await storedCopiesOf(deps, session, sent);
  let lastHeld = -1;
  for (let i = 0; i < sent.length; i++) if (held[i]) lastHeld = i;
  const removed = new Set<string>();
  for (let i = 0; i < sent.length; i++) {
    const message = sent[i];
    const stored = held[i];
    if (lane.trims && !stored && i < lastHeld) {
      removed.add(message.id);
      continue;
    }
    if (!stored || JSON.stringify(stored) !== JSON.stringify(message)) {
      fresh.push(message);
      if (stored) edited.add(message);
      if (readonlyRequest) addOnly.add(message.id);
    }
  }
  // `merge` joins the queued questions into one message, which keeps the
  // newest one's id (as the hosts' merge does). Only questions the
  // transcript does not hold yet are joined: one it holds was asked, and
  // perhaps answered, before. A message a readonly connection brought is
  // never joined: it stays a message of its own, after the joined one when
  // it came after the last of them.
  const asked = (m: (typeof fresh)[number]) =>
    m.role === "user" && !edited.has(m) && !addOnly.has(m.id);
  if (
    arrival === "merge" &&
    lane.merged !== "each" &&
    fresh.filter(asked).length > 1
  ) {
    spanned(
      deps,
      "merge_queued_messages",
      "turn",
      {
        "cloudflare.agents.turn.request_id": options.requestId,
        "cloudflare.agents.turn.trigger": input.trigger,
        "cloudflare.agents.turn.admission": "queue"
      },
      () => {
        const merged = mergeUserMessages(fresh.filter(asked));
        const last = fresh.length - 1 - [...fresh].reverse().findIndex(asked);
        const before = fresh.slice(0, last).filter((m) => !asked(m));
        const after = fresh.slice(last + 1);
        const later = after.filter((m) => addOnly.has(m.id));
        fresh.splice(
          0,
          fresh.length,
          ...before,
          ...after.filter((m) => !addOnly.has(m.id)),
          merged,
          ...later
        );
      }
    );
  }
  const {
    messages: _messages,
    questionId: named,
    addOnly: _addOnly,
    ...unanchored
  } = input;
  // The question the request names was removed with the rest, or left out
  // for a waiting turn's message of its id: the turn reads the transcript
  // the chat holds, not from a message it does not.
  const rest: Omit<ChatTurnInput, "messages"> =
    named !== undefined && (removed.has(named) || carried.has(named))
      ? unanchored
      : { ...unanchored, ...(named !== undefined && { questionId: named }) };
  // A host that serves a session other than its default one: the run
  // names it, so whoever reads the run alone knows whose turn it is.
  const placed: Omit<ChatTurnInput, "messages"> =
    deps.session && rest.session === undefined
      ? { ...rest, session: deps.session }
      : rest;
  // The question was sent again with its text changed, on a host where an
  // edit answers the question anew.
  const editedQuestion =
    lane.editRestarts === true &&
    named !== undefined &&
    [...edited].some((message) => message.id === named);
  const given: ChatTurnInput = {
    ...placed,
    ...(fresh.length > 0 && { messages: fresh }),
    ...((readonlyRequest || addOnly.size > 0) && {
      addOnly: fresh.filter((m) => addOnly.has(m.id)).map((m) => m.id)
    }),
    ...(editedQuestion && { questionEdited: true })
  };
  // The tools and body: a client's request stores them as the chat's
  // request context when its turn starts, and a turn that brings none reads
  // them then (`storeContext` makes a host turn store its own).
  const run: ChatTurnInput = options.storeContext
    ? { ...given, storeContext: true }
    : given;
  // A regenerate notes the questions the chat held when it arrived: one sent
  // after it makes it skip.
  // A client's request notes the user messages it came from: its end
  // frames echo them (`messageIds`), so the tab can tell which send ended.
  const origins =
    given.trigger === "submit-message" || given.trigger === "regenerate-message"
      ? originMessageIds(input.messages)
      : undefined;
  const chat: Record<string, TaskJson> = {
    ...((options.metadata?.chat as Record<string, TaskJson>) ?? {}),
    ...(origins && { messageIds: origins }),
    // Kept with the run after its input is gone: the session the turn
    // runs in, as the input names it.
    ...(placed.session && { session: placed.session }),
    // The newest question the chat holds now: a regenerate that finds a
    // newer one when it starts was overtaken.
    ...(given.trigger === "regenerate-message" && {
      question: (await newestQuestion(session)).id ?? ""
    })
  };
  const metadata =
    Object.keys(chat).length > 0
      ? { ...options.metadata, chat }
      : options.metadata;
  // A request delivered again after its turn sent its end is a new
  // delivery, even while that turn's run is still finishing (the host's
  // response hook runs after the end; a run's report after it returned):
  // joining that run would start nothing and say nothing. It waits for the
  // run to be over, then runs as any delivery does.
  // Looked up only for a request whose delivery ended in this isolate: a
  // first delivery reads nothing.
  if (
    options.requestId !== undefined &&
    endedDeliveriesIn(deps.streams).has(options.requestId)
  ) {
    const before = deps.tasks.peek(options.requestId);
    if (
      before !== undefined &&
      before !== null &&
      before.definition === lane.definition &&
      !deps.tasks.isSettled(options.requestId)
    ) {
      const waiting = {
        stopped: false,
        lane: lane.lane,
        ...(metadata && { metadata })
      };
      waitingDeliveriesIn(deps.streams).set(options.requestId, waiting);
      try {
        // However long the host's hook takes: joining the old run would
        // leave this delivery with no reply and no end.
        await deps.tasks.wait(options.requestId);
      } finally {
        waitingDeliveriesIn(deps.streams).delete(options.requestId);
      }
      // Stopped while it waited: it does not run. Its tab was told the
      // request ended when it asked for the stop.
      if (waiting.stopped) return { requestId: options.requestId };
    }
  }
  const receipt = await deps.tasks.run(lane.definition, run as never, {
    lane: lane.lane,
    retain: options.retain ?? false,
    ...(metadata !== undefined && { metadata }),
    policy: arrival === "merge" ? "latest" : arrival,
    // Its caller is here: the turn may start during startup too, so a host
    // that waits for it in its own start (an app's `onStart`) is not held
    // until the start it waits in has finished.
    local: {},
    ...(options.requestId !== undefined && { runId: options.requestId }),
    ...(options.idempotencyKey !== undefined && {
      idempotencyKey: options.idempotencyKey
    })
  });
  const dropped = (receipt as { dropped?: boolean }).dropped === true;
  if (options.signal && !dropped) {
    const signal = options.signal;
    const stop = () => void cancelTurn(deps, receipt.runId);
    if (signal.aborted) stop();
    else {
      signal.addEventListener("abort", stop, { once: true });
      // A long-lived signal outlives many turns: each one's listener goes
      // when its turn ends.
      void deps.tasks
        .wait(receipt.runId)
        .finally(() => signal.removeEventListener("abort", stop));
    }
  }
  // The tab that sent a replaced or dropped request learns it ended
  // without a reply (its turn never runs to say so).
  if (dropped) {
    endUnstarted(deps, receipt.runId, "skipped", metadata);
    // The tab put the dropped messages in its list: the stored one, sent
    // back, takes them out again.
    const origin = originOf(metadata);
    if (origin !== undefined && deps.webSockets) {
      const text = frameText({
        type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
        // The host's own view when it keeps one (a window of a long chat).
        messages: deps.transcript
          ? await deps.transcript(false)
          : await session.getHistory()
      } as { type: string });
      for (const connection of deps.webSockets.getConnections()) {
        if (connection.id === origin && text !== undefined) {
          sendIfOpen(connection, text);
        }
      }
    }
  } else {
    for (const run of replaced) {
      endUnstarted(deps, run.id, "skipped", run.metadata);
    }
  }
  return { requestId: receipt.runId, ...(dropped && { dropped: true }) };
}

/** The tab that sent a request, as its run's metadata records it. */
function originOf(
  metadata: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const origin = (metadata?.chat as { origin?: unknown } | undefined)?.origin;
  return typeof origin === "string" ? origin : undefined;
}

/**
 * @internal A request that ends without its turn running (stopped, replaced
 * or dropped before it started, or settled by its host outside a turn): its
 * end goes to the tab that sent it (to every tab when no tab sent it), and
 * is kept for a tab that comes back.
 */
export function endUnstarted(
  deps: ChatDeps,
  requestId: string,
  outcome: "skipped" | "aborted" | "completed" | "error",
  metadata: Readonly<Record<string, unknown>> | undefined,
  /** A tab that asked for this end (it stopped the request), told too. */
  asker?: Connection,
  /** What an `error` end says. */
  errorText?: string
): void {
  // Its turn never starts: the context noted for it goes.
  requestContextsOf(deps.streams).delete(requestId);
  const origin = originOf(metadata);
  const messageIds = messageIdsOf(metadata);
  const frame = {
    type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
    id: requestId,
    body: outcome === "error" ? (errorText ?? "") : "",
    done: true,
    outcome,
    ...(outcome === "error" && { error: true }),
    ...(messageIds && { messageIds })
  };
  recordRecentChatTerminal(deps.kv, frame);
  // The delivery has ended, though its run may still be in place (a queued
  // request stopped before its turn).
  endedDeliveriesIn(deps.streams).add(requestId);
  const text = frameText(frame as { type: string });
  if (text === undefined || !deps.webSockets) return;
  const reached = (connection: Connection) =>
    origin === undefined ||
    connection.id === origin ||
    connection.id === asker?.id;
  // A request ends once on a socket.
  const without = toldBefore(deps.streams, deps.webSockets, requestId, reached);
  for (const connection of deps.webSockets.getConnections()) {
    if (reached(connection) && !without.includes(connection.id)) {
      sendIfOpen(connection, text);
    }
  }
}

/** Stop the turn `requestId`, waiting, running or waiting to run again. */
export async function cancelTurn(
  deps: ChatDeps,
  requestId: string,
  /** Why, when the caller says: with none, readers report a plain abort. */
  reason?: string,
  /** The tab that asked for the stop: it is told the request ended. */
  asker?: Connection
): Promise<boolean> {
  // A stop: the held messages are not taken for the stored chat until a
  // turn has read it again.
  distrustHeld(deps.streams);
  // A delivery of this id that waits for the earlier one's run to be over
  // is the one being stopped: it does not run when its wait ends.
  const waitingDelivery = waitingDeliveriesIn(deps.streams).get(requestId);
  if (waitingDelivery) {
    waitingDelivery.stopped = true;
    // It is told the stop, once: the end its tab was told before was the
    // earlier delivery's.
    forgetToldEnd(deps.streams, requestId);
    endUnstarted(deps, requestId, "aborted", waitingDelivery.metadata, asker);
    return true;
  }
  // A turn stopped before it started keeps its place in the lane: when its
  // turn comes it stores its question, unanswered, and ends (the mark is on
  // its run, so a reset keeps it).
  // Its tab learns at once that it ended.
  const record = deps.tasks.peek(requestId);
  if (record?.status === "pending" && record.attempt === 0) {
    const marked = deps.tasks.patchMetadata(requestId, STOPPED_METADATA.key, {
      [STOPPED_METADATA.field]: true
    });
    // A continuation that never started has no end of its own to send: no
    // tab sent it, and the stop's own request ends with its end.
    const unseen =
      deps.tasks.inputOf<ChatTurnInput>(requestId)?.trigger === "tool-answer";
    if (marked && !unseen) {
      endUnstarted(deps, requestId, "aborted", record.metadata, asker);
    }
    return marked;
  }
  // A turn that waits out its retry, or one a reset cut that has not been
  // woken: neither has an attempt running, so neither says how it ended.
  const waitsToRetry = retryingTurn(deps, requestId);
  const retrying = waitsToRetry ?? interruptedTurn(deps, requestId);
  // Its reply is stored while the run still holds its place in the lane:
  // once the run ends, the next turn stores its question.
  // A clear keeps nothing of the turn.
  const kept = reason === CHAT_CLEARED ? undefined : await retrying?.keep();
  // Read before the cancel, which may drop the run's record.
  const recovering = !waitsToRetry && recoveryOpen(deps, requestId);
  const cancelled = await deps.tasks.cancel(requestId, reason);
  // A running attempt says how its recovery ended as it returns. One that
  // never returns (its model call ignores the stop) cannot: the recovery
  // is over all the same, and is said to be, once.
  if (cancelled && recovering) {
    const ends = recoveryEndsIn(deps.streams);
    if (!ends.has(requestId)) {
      ends.add(requestId);
      deps.emit?.("chat:recovery:skipped", {
        incidentId: requestId,
        requestId,
        // As the attempt would have said: a clear is not the user's stop.
        reason: reason === CHAT_CLEARED ? "cleared" : "user_cancelled"
      });
    }
  }
  if (cancelled && retrying) {
    await retrying.settle(false);
    // Its handler does not run again to say how it ended: every tab was
    // shown it streaming, so every tab is told, its recovery is over, and
    // its host hears of the end once.
    endUnstarted(deps, requestId, "aborted", undefined);
    // Its recovery is over too (the hosts' recovering status reads this).
    if (waitsToRetry)
      deps.emit?.("chat:recovery:skipped", {
        incidentId: requestId,
        requestId,
        reason: "user_cancelled"
      });
    await deps.turnEnded?.({
      requestId,
      status: "aborted",
      ...(kept !== undefined && { messageId: kept })
    });
  }
  return cancelled;
}

/**
 * Whether a continuation's run has not asked the model yet: it waits in
 * the lane, or it is inside the coalesce window after its answer. A stop
 * then drops it; later, the stop ends a running turn.
 */
function notYetAsked(run: { status: string; createdAt: number }): boolean {
  return (
    run.status === "pending" ||
    Date.now() - run.createdAt < CONTINUATION_COALESCE_MS
  );
}

/**
 * Stop every turn of the chat, waiting or running, and drop the
 * continuations tool answers asked for that have not started.
 */
export async function stopAllTurns(
  deps: ChatDeps,
  lane: ChatLane,
  reason?: string
): Promise<void> {
  const wanted = continueRequestsOf(deps);
  if (wanted.size > 0) {
    wanted.clear();
    deps.emit?.("chat:continuation:dropped", {
      requestId: null,
      reason: "stopped"
    });
  }
  releaseBatchTabs(deps);
  for (const run of deps.tasks.peekList({
    definition: lane.definition,
    lane: lane.lane,
    status: ["pending", "running"],
    results: false,
    order: "oldest"
  })) {
    const continuation =
      notYetAsked(run) &&
      deps.tasks.inputOf<ChatTurnInput>(run.runId)?.trigger === "tool-answer";
    await cancelTurn(deps, run.runId, reason);
    if (continuation) {
      deps.emit?.("chat:continuation:dropped", {
        requestId: run.runId,
        reason: "stopped"
      });
    }
  }
}

/**
 * A tab closed: it waits for no stream and is offered none (the chat's
 * in-memory records of it go).
 */
export function forgetTab(deps: ChatDeps, connectionId: string): void {
  // What the tab was told goes with its last socket: one that replaced
  // the closing socket under the same id is the same tab, still told.
  let open = 0;
  for (const connection of deps.webSockets?.getConnections() ?? []) {
    const state = (connection as { readyState?: number }).readyState;
    if (connection.id === connectionId && state === 1) open++;
  }
  if (open === 0) toldEndsIn(deps.streams).delete(connectionId);
  parkedIn(deps.streams, deps.session ?? "").delete(connectionId);
  offeredIn(deps.streams).delete(connectionId);
  replayedIn(deps.streams).delete(connectionId);
}

/** Clear the chat: no waiting or running turn goes on, and the transcript is emptied. */
export async function clearChat(deps: ChatDeps, lane: ChatLane): Promise<void> {
  // No request that waited keeps a context for a turn that will not run.
  requestContextsOf(deps.streams).clear();
  // A clear: the held messages are not taken for the stored chat until a
  // turn has read it again.
  distrustHeld(deps.streams);
  // The answers held for the chat's turns go with it: the ones stored are
  // not read back, and the ones this isolate holds are not applied.
  const heldHere = heldFor(deps);
  heldHere.clears++;
  heldHere.restored = true;
  dropHeldAnswers(deps.kv, (held) => held.session === (deps.session ?? ""));
  // A request delivered again that waits for its earlier delivery's run
  // does not run into the cleared chat: it ends with the chat, as the
  // turns that had not started do.
  for (const [id, delivery] of waitingDeliveriesIn(deps.streams)) {
    // Only this chat's: one sent to another chat of the host goes on.
    if (delivery.stopped || delivery.lane !== lane.lane) continue;
    delivery.stopped = true;
    forgetToldEnd(deps.streams, id);
    endUnstarted(deps, id, "skipped", delivery.metadata);
  }
  const waiting = deps.tasks.peekList({
    definition: lane.definition,
    lane: lane.lane,
    status: ["pending"],
    results: false
  });
  const retrying = waiting.flatMap((run) => {
    const turn = retryingTurn(deps, run.runId);
    return turn ? [{ id: run.runId, turn }] : [];
  });
  // The turns that had not started end skipped, and their tabs are told.
  const unstarted = waiting
    .filter((run) => (deps.tasks.peek(run.runId)?.attempt ?? 0) === 0)
    .map((run) => ({
      id: run.runId,
      metadata: deps.tasks.peek(run.runId)?.metadata
    }));
  // A tab waiting for a stream learns at once that none is coming (the
  // clear waits for a running turn to stop, which can take a while).
  const parked = parkedIn(deps.streams, deps.session ?? "");
  if (parked.size > 0) {
    releaseParked(parked, { type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE });
  }
  // The running turns whose recovery is open, read before the clear drops
  // their runs' records. Read from storage: a turn a reset cut, not woken
  // yet, is one, with no attempt in this isolate.
  const recovering = deps.tasks
    .peekList({
      definition: lane.definition,
      lane: lane.lane,
      status: ["running"],
      results: false
    })
    .map((run) => run.runId)
    .filter((id) => recoveryOpen(deps, id));
  await deps.tasks.clear(lane.lane, "chat cleared");
  for (const run of unstarted) {
    endUnstarted(deps, run.id, "skipped", run.metadata);
  }
  // A running attempt says how its recovery ended as it returns. One that
  // never returns (its model call ignores the stop), or that returns once
  // its run's record is gone, cannot: the recovery is over all the same,
  // and is said to be, once (as a stop says it).
  const ends = recoveryEndsIn(deps.streams);
  for (const id of recovering) {
    if (ends.has(id)) continue;
    ends.add(id);
    deps.emit?.("chat:recovery:skipped", {
      incidentId: id,
      requestId: id,
      reason: "cleared"
    });
  }

  for (const { id, turn } of retrying) {
    await turn.settle(false);
    // Its handler does not run again to say how it ended: every tab was
    // shown it streaming, so every tab is told, as a stop tells them.
    endUnstarted(deps, id, "aborted", undefined);
    // Its recovery is over too (the hosts' recovering status reads this).
    deps.emit?.("chat:recovery:skipped", {
      incidentId: id,
      requestId: id,
      reason: "cleared"
    });
  }
  await deps.sessions.session(deps.session ?? "").clearMessages();
  continueRequestsOf(deps).clear();
  clearRecentChatTerminals(deps.kv);
  // And the ones held while it was being cleared.
  dropHeldAnswers(deps.kv, (held) => held.session === (deps.session ?? ""));
}

/** A client's answer to a tool call. */
export type ToolAnswer =
  | {
      kind: "result";
      toolCallId: string;
      output: unknown;
      state?: string;
      errorText?: string;
    }
  | {
      kind: "approval";
      toolCallId: string;
      approved: boolean;
      approvalId?: string;
    };

function continueWanted(deps: ChatDeps): ContinueRequests {
  return continueRequestsOf(deps);
}

/** What is held for later for one chat (a session of a host). */
interface HeldAnswers {
  /** The last answer held: the next waits for it. */
  last: Promise<void>;
  /** The calls an answer is held for: the first answer is the one. */
  readonly calls: Set<string>;
  /** The calls whose held answer is being applied now. */
  readonly applying: Set<string>;
  /** Whether this isolate has read back what one before it stored. */
  restored: boolean;
  /** Settles when what was read back for turns that had ended is applied. */
  ready: Promise<void>;
  /** How many times the chat was cleared: what was held before is void. */
  clears: number;
}

const heldAnswers = new WeakMap<object, Map<string, HeldAnswers>>();

function heldFor(deps: ChatDeps): HeldAnswers {
  let chats = heldAnswers.get(deps.streams);
  if (!chats) heldAnswers.set(deps.streams, (chats = new Map()));
  const chat = deps.session ?? "";
  let held = chats.get(chat);
  if (!held) {
    chats.set(
      chat,
      (held = {
        last: Promise.resolve(),
        calls: new Set(),
        applying: new Set(),
        restored: false,
        ready: Promise.resolve(),
        clears: 0
      })
    );
  }
  return held;
}

/**
 * The call an answer is held for. A decision is held only for the approval
 * the cut-off turn's stream asks for (one that names another is refused
 * before this), so one with the approval's id and one without are the
 * same call's answer.
 */
function heldKey(answer: ToolAnswer): string {
  return answer.toolCallId;
}

/**
 * Whether an answer is already held for the call of this cut-off turn: by
 * this isolate, or stored by one that is gone. A call's first answer is its
 * answer, as for a stored reply.
 */
function alreadyHeld(
  deps: ChatDeps,
  requestId: string,
  answer: ToolAnswer
): boolean {
  const held = heldFor(deps);
  const key = heldKey(answer);
  if (held.calls.has(key)) return true;
  // The held answer itself, on its way to the reply.
  if (held.applying.has(key)) return false;
  const session = deps.session ?? "";
  return storedHeldAnswers(deps.kv).some(
    (other) =>
      other.key === key &&
      other.session === session &&
      other.requestId === requestId
  );
}

/**
 * Apply a held answer once `when` has settled, and after the answers of
 * this chat held before it: each reads the reply the one before stored, so
 * two answers of one batch both land and the batch is seen complete once.
 * The answer is stored too, so a reset before then keeps it.
 *
 * @returns False when an answer is already held for the call.
 */
function applyLater(
  deps: ChatDeps,
  lane: ChatLane,
  /** The cut-off turn the answer is held for. */
  requestId: string,
  answer: ToolAnswer,
  options: { autoContinue?: boolean },
  when: Promise<unknown>,
  apply: () => Promise<unknown>,
  /** The answer is one read back from storage. */
  restored = false
): boolean {
  const held = heldFor(deps);
  const key = heldKey(answer);
  if (restored ? held.calls.has(key) : alreadyHeld(deps, requestId, answer)) {
    return false;
  }
  held.calls.add(key);
  const session = deps.session ?? "";
  const same = (other: HeldAnswer) =>
    other.key === key &&
    other.session === session &&
    other.requestId === requestId;
  if (!storedHeldAnswers(deps.kv).some(same)) {
    storeHeldAnswer(
      deps.kv,
      {
        key,
        session,
        requestId,
        lane: { definition: lane.definition, lane: lane.lane },
        ...(options.autoContinue && { autoContinue: true }),
        slot: crypto.randomUUID()
      },
      answer
    );
  }
  const settled = when.then(
    () => undefined,
    () => undefined
  );
  const clears = held.clears;
  held.last = Promise.all([held.last, settled])
    .then(() => {
      held.calls.delete(key);
      // The chat was cleared since: the answer went with it.
      if (held.clears !== clears) return;
      held.applying.add(key);
      return apply();
    })
    .then(
      () => undefined,
      (error: unknown) => {
        console.error("[chat] could not apply a tool answer:", error);
      }
    )
    .then(() => {
      held.applying.delete(key);
      // Applied, or refused: unless it is held again (the turn has not
      // ended yet), it is no longer kept.
      if (!held.calls.has(key)) dropHeldAnswers(deps.kv, same);
    });
  return true;
}

/**
 * Read back the answers an isolate that is gone held for this chat, once
 * in an isolate: no waiter of that isolate is left to apply them. Each is
 * applied in the order it came, when its turn has ended (now, if it has):
 * to the reply the turn stored, as any answer to a stored reply is. One
 * whose call is answered or gone is refused there, and no longer kept.
 */
function restoreHeldAnswers(deps: ChatDeps): void {
  const mine = heldFor(deps);
  if (mine.restored) return;
  mine.restored = true;
  const session = deps.session ?? "";
  let waits = false;
  let any = false;
  for (const held of storedHeldAnswers(deps.kv)) {
    if (held.session !== session) continue;
    const answer = heldAnswerOf(deps.kv, held) as ToolAnswer | undefined;
    if (answer === undefined) {
      dropHeldAnswers(deps.kv, (other) => other.slot === held.slot);
      continue;
    }
    const status = deps.tasks.peek(held.requestId)?.status;
    const open = status === "pending" || status === "running";
    const options = { autoContinue: held.autoContinue };
    any = true;
    waits ||= open;
    applyLater(
      deps,
      held.lane,
      held.requestId,
      answer,
      options,
      open ? deps.tasks.wait(held.requestId) : Promise.resolve(),
      () => answerTool(deps, held.lane, answer, options),
      true
    );
  }
  // Their turns have ended: a tab's frame waits until they are on the
  // stored reply, so its own answer reads the reply they wrote. (What
  // waits for a turn that is still open is ordered by the turn.)
  if (any && !waits) mine.ready = mine.last;
}

heldAnswerRestorer.restore = restoreHeldAnswers;

/** Tool answers being applied now, by chat, in this isolate. */
const answering = new WeakMap<object, Map<string, number>>();

function answeringIn(deps: ChatDeps): Map<string, number> {
  let counts = answering.get(deps.streams);
  if (!counts) answering.set(deps.streams, (counts = new Map()));
  return counts;
}

/**
 * Store a client's tool answer in the message that holds the call. With
 * `autoContinue`, a turn continues the reply once its last call is
 * answered. Returns whether the call was found and changed.
 */
export async function answerTool(
  deps: ChatDeps,
  lane: ChatLane,
  answer: ToolAnswer,
  options: {
    autoContinue?: boolean;
    /**
     * The tools the answering tab runs. When the answer settles its call and
     * lists some, they replace the stored ones, so its continuation runs
     * with the latest schemas.
     */
    clientTools?: unknown;
    /**
     * The tab that answered. Asking to continue, it waits for the
     * continuation's stream: offered it when it starts, or told there is
     * none.
     */
    connection?: Connection;
  } = {}
): Promise<boolean> {
  // An answer or an approval changes a stored reply or a streaming one:
  // the held messages are not taken for the stored chat until a turn has
  // read it again.
  distrustHeld(deps.streams);
  const counts = answeringIn(deps);
  const key = deps.session ?? "";
  // How the answering tab waited before this answer, if it did.
  let before: ParkedTab | undefined;
  if (options.autoContinue && options.connection) {
    // A tab already waiting (it asked to resume, with its probe) keeps
    // how it asked.
    const parked = parkedIn(deps.streams, key);
    before = parked.get(options.connection.id);
    parked.set(options.connection.id, {
      ...before,
      connection: options.connection
    });
  }
  counts.set(key, (counts.get(key) ?? 0) + 1);
  let applied = false;
  try {
    applied = await applyAnswer(deps, lane, answer, options);
    return applied;
  } finally {
    // An answer that changed nothing (its call is gone or already settled)
    // started nothing to wait for: its tab is sent no frame, and waits as
    // it did before it (an answer sent again leaves its wait as it was).
    if (!applied && options.autoContinue && options.connection) {
      const parked = parkedIn(deps.streams, key);
      if (before) parked.set(options.connection.id, before);
      else parked.delete(options.connection.id);
    }
    const left = (counts.get(key) ?? 1) - 1;
    if (left > 0) counts.set(key, left);
    else {
      counts.delete(key);
      // A tab that waited on this answer, which started no turn, learns
      // there is nothing to resume; a turn it started answers it instead.
      // A tab whose answer left a sibling call of its step waiting keeps
      // waiting: the answer that completes the step starts its turn.
      const parked = parkedIn(deps.streams, key);
      if (
        parked.size > 0 &&
        deps.tasks.peekList({
          definition: lane.definition,
          lane: lane.lane,
          status: ["pending", "running"],
          results: false
        }).length === 0
      ) {
        const kept = [...parked].filter(([, tab]) => awaitsBatch(deps, tab));
        for (const [id] of kept) parked.delete(id);
        releaseParked(parked, { type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE });
        for (const [id, tab] of kept) parked.set(id, tab);
      }
    }
  }
}

async function applyAnswer(
  deps: ChatDeps,
  lane: ChatLane,
  answer: ToolAnswer,
  options: {
    autoContinue?: boolean;
    clientTools?: unknown;
    connection?: Connection;
  }
): Promise<boolean> {
  // The continuation's run names the tab that answered, as a request's
  // names the tab that sent it.
  const answeredFrom = options.connection
    ? { metadata: { chat: chatOriginOf(options.connection) } }
    : {};
  const storeTools = async () => {
    if (!Array.isArray(options.clientTools) || !options.clientTools.length)
      return;
    const session = deps.sessions.session(deps.session ?? "");
    const stored = await session.internal_config(REQUEST_CONTEXT_KEY);
    const context = stored
      ? (JSON.parse(stored) as Pick<ChatTurnInput, "body">)
      : {};
    await session.internal_setConfig(
      REQUEST_CONTEXT_KEY,
      storableRequestContext(
        JSON.stringify({ ...context, clientTools: options.clientTools })
      )
    );
  };
  const update: ToolPartUpdate =
    answer.kind === "result"
      ? toolResultUpdate(
          answer.toolCallId,
          answer.output,
          answer.state === "output-error" ? "output-error" : undefined,
          answer.errorText
        )
      : toolApprovalUpdate(
          answer.toolCallId,
          answer.approved,
          answer.approvalId
        );
  // A turn that was stopped and has not returned yet drops what joins its
  // stream, and stores what it keeps after: the answer waits for it, and
  // goes on the stored reply.
  const running = runningTurnsOf(deps.streams).get(deps.session ?? "");
  if (running?.signal.aborted) await running.ended;
  // An attempt that is recovering a cut-off turn works on its own copy of
  // the reply, rebuilt from the chunks the turn stored, and stores it when
  // it returns: an answer applied to the stored reply meanwhile would be
  // written over, and one put into the stream would be beside the
  // attempt's own writer. The answer is applied to the reply that attempt
  // stores, once it has returned. (A reply streaming now that holds the
  // call takes the answer itself, below.)
  if (
    running &&
    !running.signal.aborted &&
    !liveTurnsOf(deps.streams)
      .get(deps.session ?? "")
      ?.waitingCalls()
      .includes(answer.toolCallId) &&
    (await storedStreamAwaits(
      deps,
      running.requestId,
      answer.toolCallId,
      answer.kind,
      answer.kind === "approval" ? answer.approvalId : undefined
    ))
  ) {
    if (
      !applyLater(
        deps,
        lane,
        running.requestId,
        answer,
        options,
        running.ended,
        () => answerTool(deps, lane, answer, options)
      )
    ) {
      return false;
    }
    // Only an answer that is taken brings its tab's tools with it.
    await storeTools();
    return true;
  }
  // A decision on a call of the reply streaming now: the reply is stored
  // when its turn returns, and the decision is applied to it then.
  if (
    answer.kind === "approval" &&
    liveTurnsOf(deps.streams)
      .get(deps.session ?? "")
      ?.waitingCalls()
      .includes(answer.toolCallId)
  ) {
    // The decision is taken now and applied then: the tab's frame is
    // handled without waiting for the reply to end. It is held as an
    // answer to a cut-off turn is (stored, so a reset before the reply is
    // stored keeps it; the call's first decision is the one), and applied
    // as any answer is: counted while it is applied, so a tab that asks to
    // resume meanwhile waits for what it starts.
    const turn = runningTurnsOf(deps.streams).get(deps.session ?? "");
    if (turn) {
      return applyLater(
        deps,
        lane,
        turn.requestId,
        answer,
        options,
        turn.ended,
        () => answerTool(deps, lane, answer, options)
      );
    }
  }
  // The call is in the reply streaming now: the answer joins that stream.
  const live = liveTurnsOf(deps.streams).get(deps.session ?? "");
  if (live && answer.kind === "result") {
    if (live.waitingCalls().includes(answer.toolCallId)) {
      live.inject(
        (answer.state === "output-error"
          ? {
              type: "tool-output-error",
              toolCallId: answer.toolCallId,
              errorText: answer.errorText ?? "The tool failed."
            }
          : {
              type: "tool-output-available",
              toolCallId: answer.toolCallId,
              output: answer.output
            }) as never
      );
      await storeTools();
      // Every tab sees the call answered, as for an answer to a stored
      // reply: the reply as it stands, with the answer in it.
      const answered = await live.snapshot();
      const updated =
        answered &&
        frameText({
          type: CHAT_MESSAGE_TYPES.MESSAGE_UPDATED,
          message: deps.sanitizeForPersistence?.(answered) ?? answered
        } as { type: string });
      if (updated !== undefined && deps.webSockets) {
        for (const connection of deps.webSockets.getConnections()) {
          sendIfOpen(connection, updated);
        }
      }
      // An answer that asks to continue is remembered for its batch: once
      // the batch is answered (by any answer, or a server tool's output),
      // one continuation of that reply waits behind the streaming turn.
      const replyId = live.replyId();
      const wanted = continueWanted(deps);
      if (options.autoContinue && replyId !== undefined) wanted.add(replyId);
      if (replyId !== undefined && wanted.has(replyId)) {
        live.whenAnswered(() => {
          if (!wanted.delete(replyId)) return;
          submitTurn(
            deps,
            lane,
            { trigger: "tool-answer", replyId },
            { idempotencyKey: `continue:${live.requestId}`, ...answeredFrom }
          ).catch((error: unknown) => {
            console.error(
              "[chat] could not continue after a tool answer:",
              error
            );
          });
        });
      }
      return true;
    }
  }
  const clearsAtStart = heldFor(deps).clears;
  const session = deps.sessions.session(deps.session ?? "");
  // The call is almost always in the latest reply: read the whole path only
  // when it is not there.
  const leaf = (await session.getLatestLeaf()) as unknown as UIMessage | null;
  const history =
    leaf &&
    applyToolUpdate(
      leaf.parts as unknown as Array<Record<string, unknown>>,
      update
    )
      ? [leaf]
      : ((await session.getHistory()) as unknown as UIMessage[]);
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    const applied = applyToolUpdate(
      message.parts as unknown as Array<Record<string, unknown>>,
      update
    );
    // The newest message that holds the call decides: an answer it no
    // longer takes (a repeated decision) does not land on an older one.
    // A decision that names its approval goes on to the request it names.
    if (!applied) {
      if (
        !(answer.kind === "approval" && answer.approvalId !== undefined) &&
        message.parts.some(
          (part) =>
            (part as { toolCallId?: unknown }).toolCallId === answer.toolCallId
        )
      ) {
        return false;
      }
      continue;
    }
    if (!applied.changed) return false;
    const answered = {
      ...message,
      parts: applied.parts as unknown as UIMessage["parts"]
    };
    // Stored and sent as the host stores any message.
    const next = deps.sanitizeForPersistence?.(answered) ?? answered;
    // The chat was cleared while the reply was read: it is not put back.
    if (heldFor(deps).clears !== clearsAtStart) return false;
    await session.upsertMessage(next as never);
    await storeTools();
    // Every tab sees the call answered.
    const updated = frameText({
      type: CHAT_MESSAGE_TYPES.MESSAGE_UPDATED,
      message: next
    } as { type: string });
    if (updated !== undefined && deps.webSockets) {
      for (const connection of deps.webSockets.getConnections()) {
        sendIfOpen(connection, updated);
      }
    }
    // Only the latest reply continues: once a later message moved the chat
    // on, an answer for an older call is stored and nothing more.
    if (i !== history.length - 1) {
      if (options.autoContinue || continueWanted(deps).delete(next.id)) {
        deps.emit?.("chat:continuation:dropped", {
          requestId: null,
          reason: "moved_on"
        });
      }
      return true;
    }
    // One continuation per answered batch, however many answers race to
    // complete it; an earlier answer of the batch may have asked for it.
    const wanted = continueWanted(deps);
    if (options.autoContinue && waitsOnAnswer(next)) {
      wanted.add(next.id);
      // The answering tab waits for the continuation the step's last
      // answer starts.
      const parked = parkedIn(deps.streams, deps.session ?? "");
      const tab = options.connection && parked.get(options.connection.id);
      if (tab) parked.set(tab.connection.id, { ...tab, batch: next.id });
    }
    if (!waitsOnAnswer(next) && (options.autoContinue || wanted.has(next.id))) {
      wanted.delete(next.id);
      await submitTurn(
        deps,
        lane,
        { trigger: "tool-answer", replyId: next.id },
        {
          idempotencyKey: `continue:${next.id}:${answeredCalls(next)}`,
          ...answeredFrom
        }
      );
    }
    return true;
  }
  // No reply holds the call. A turn whose attempt was cut (a stall, a
  // reset) and whose reply has not been rebuilt yet has it only as the
  // chunks it stored. The tab does not send an answer twice, so it is kept:
  // The cut-off turn is the lane's oldest open run: the turns queued
  // behind it have streamed nothing.
  const [run] = deps.tasks.peekList({
    definition: lane.definition,
    lane: lane.lane,
    status: ["running", "pending"],
    order: "oldest",
    limit: 1,
    results: false
  });
  const held =
    run &&
    (await storedStreamAwaits(
      deps,
      run.runId,
      answer.toolCallId,
      answer.kind,
      answer.kind === "approval" ? answer.approvalId : undefined
    ));
  if (run && held) {
    // Applied to the reply the recovering attempt stores, once the turn
    // has ended: as an answer to any stored reply is, the tab's wish to
    // continue with it.
    const afterTheTurn = async () => {
      if (
        !applyLater(
          deps,
          lane,
          run.runId,
          answer,
          options,
          deps.tasks.wait(run.runId),
          () => answerTool(deps, lane, answer, options)
        )
      ) {
        return false;
      }
      await storeTools();
      return true;
    };
    // An answer already held for this call is its answer.
    if (alreadyHeld(deps, run.runId, answer)) return false;
    if (answer.kind !== "result" || !options.autoContinue) {
      // A decision has no chunk of its own. And a result whose tab did
      // not ask to continue does not join the chunks: the recovery would
      // go on from it.
      return afterTheTurn();
    }
    // The tab asked to continue: the answer joins the stored chunks, so
    // the attempt that recovers the turn rebuilds the reply with it and
    // goes on from there (and a reset before then keeps it).
    try {
      await answerInStoredStream(
        deps,
        run.runId,
        (answer.state === "output-error"
          ? {
              type: "tool-output-error",
              toolCallId: answer.toolCallId,
              errorText: answer.errorText ?? "The tool failed."
            }
          : {
              type: "tool-output-available",
              toolCallId: answer.toolCallId,
              output: answer.output
            }) as never
      );
    } catch {
      // Larger than a stored chunk can be (the reply's message can hold
      // it): applied to the stored reply instead.
      return afterTheTurn();
    }
    await storeTools();
    // If the recovery stops for another call of the batch, the answer to
    // that one continues, as this tab asked.
    if (held.replyId !== undefined) continueWanted(deps).add(held.replyId);
    return true;
  }
  return false;
}

/** The answered tool calls of a message, as a stable key. */
function answeredCalls(message: UIMessage): string {
  return message.parts
    .filter((part) => {
      const state = (part as { state?: unknown }).state;
      return (
        state === "output-available" ||
        state === "output-error" ||
        state === "output-denied"
      );
    })
    .map((part) => (part as { toolCallId?: unknown }).toolCallId)
    .filter((id): id is string => typeof id === "string")
    .sort()
    .join(",");
}

/**
 * Tell the tabs waiting for a continuation a sibling answer was to start
 * that it is not coming (the continuations were stopped).
 */
function releaseBatchTabs(deps: ChatDeps): void {
  const parked = parkedIn(deps.streams, deps.session ?? "");
  const waiting = new Map(
    [...parked].filter(([, tab]) => tab.batch !== undefined)
  );
  for (const id of waiting.keys()) parked.delete(id);
  releaseParked(waiting, { type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE });
}

/**
 * Whether a parked tab waits for the continuation of a reply whose step
 * still waits on another answer.
 */
function awaitsBatch(deps: ChatDeps, tab: ParkedTab | undefined): boolean {
  return tab?.batch !== undefined && continueWanted(deps).has(tab.batch);
}

/** Whether a message still holds a tool call no answer settled. */
function waitsOnAnswer(message: UIMessage): boolean {
  return message.parts.some((part) => {
    const state = (part as { state?: unknown }).state;
    return (
      "toolCallId" in part &&
      (state === "input-available" || state === "approval-requested")
    );
  });
}

/** The turn of `lane` that is running now and has begun its reply, if any. */
async function streamingTurn(
  deps: ChatDeps,
  lane: ChatLane
): Promise<string | null> {
  const [running] = deps.tasks.peekList({
    definition: lane.definition,
    lane: lane.lane,
    status: ["running"],
    results: false
  });
  if (!running) return null;
  const status = await deps.streams.status(chatTurnStreamId(running.runId));
  if (status?.state !== "streaming") return null;
  // Its stream is open from before the host is asked for the reply. Until
  // the reply starts there is nothing to offer: the tab waits, and is
  // offered the stream at its first chunk or told there is none (#1784).
  const live = liveTurnsOf(deps.streams).get(deps.session ?? "");
  return status.cursor > 0 ||
    (live?.requestId === running.runId && live.replyId() !== undefined)
    ? running.runId
    : null;
}

/**
 * Answer a tab's resume request: offer it the turn that is streaming now
 * (`STREAM_RESUMING`), or tell it nothing streams (`STREAM_RESUME_NONE`).
 */
export async function resumeChat(
  deps: ChatDeps,
  lane: ChatLane,
  connection: Connection,
  probeId?: string,
  /** The request ids the tab still waits on, newest last. */
  requestIds: readonly string[] = []
): Promise<void> {
  const requestId = await streamingTurn(deps, lane);
  // A probe is a new reader on the same socket (a chat that mounted again):
  // what the socket was told of the requests it names does not count.
  if (probeId) {
    const told = toldEndsIn(deps.streams).get(connection.id);
    for (const id of requestIds) told?.delete(id);
  }
  // Requests the tab waits on that ended while it was away are ended first,
  // except the one announced below, whose end follows the ack.
  const endOthers = (except?: string) => {
    for (const id of requestIds) {
      if (id === except || id === requestId) continue;
      const ended = recentChatTerminal(deps.kv, [id]);
      if (
        ended &&
        ended.outcome !== "recovering" &&
        tellEnd(deps.streams, connection.id, id)
      ) {
        sendIfOpen(connection, endedFrame(ended));
      }
    }
  };
  if (requestId) {
    endOthers();
    // The tab waits for this stream to start no longer.
    parkedIn(deps.streams, deps.session ?? "").delete(connection.id);
    // One offer of a stream to a tab: a tab that has the offer, or has
    // had the replay, is not sent another (it would acknowledge that one
    // too, and get the turn's chunks and its end twice). A probe is a new
    // reader on the same socket (a chat that mounted again): it is
    // offered the stream and gets a replay of its own.
    const offered = offeredIn(deps.streams);
    const replayed = replayedIn(deps.streams);
    const has =
      offered.get(connection.id) === requestId ||
      replayed.get(connection.id) === requestId;
    if (has && !probeId) return;
    if (probeId) replayed.delete(connection.id);
    offered.set(connection.id, requestId);
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_RESUMING,
        id: requestId,
        ...(probeId && { probeId })
      })
    );
    return;
  }
  // A turn is accepted and has not streamed yet, or a tool answer is being
  // applied: the tab keeps waiting (#1784), and is offered the stream when
  // it starts or told there is none when the turn ends without one.
  const [waiting] = deps.tasks.peekList({
    definition: lane.definition,
    lane: lane.lane,
    status: ["pending", "running"],
    results: false,
    order: "oldest"
  });
  // A continuation is the answering tab's to wait on: another tab stays on
  // the live frames every tab gets, and is told there is nothing to resume.
  const parkedNow = parkedIn(deps.streams, deps.session ?? "");
  const continuationOnly =
    waiting !== undefined &&
    deps.tasks.inputOf<ChatTurnInput>(waiting.runId)?.trigger ===
      "tool-answer" &&
    !parkedNow.has(connection.id);
  if (continuationOnly) {
    endOthers();
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE,
        ...(probeId && { probeId })
      })
    );
    return;
  }
  // A tab that waits for the continuation its answer asked for, while a
  // sibling call of the step still waits on an answer, keeps waiting.
  const ownBatch = parkedNow.get(connection.id);
  if (
    waiting ||
    (answeringIn(deps).get(deps.session ?? "") ?? 0) > 0 ||
    awaitsBatch(deps, ownBatch)
  ) {
    endOthers();
    const parked = parkedNow;
    // A tab whose socket closed while it waited is dropped here; the rest
    // are answered when the turn streams or ends, or the answer is applied.
    for (const [id, tab] of parked) {
      if ((tab.connection as { readyState?: number }).readyState === 3) {
        parked.delete(id);
      }
    }
    parked.set(connection.id, {
      connection,
      asked: true,
      ...(probeId && { probeId }),
      ...(ownBatch?.batch !== undefined && { batch: ownBatch.batch })
    });
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_PENDING,
        ...(waiting && { id: waiting.runId }),
        ...(probeId && { probeId })
      })
    );
    return;
  }
  // The newest request the tab waits on that ended while it was away is
  // offered as a stream: its end follows the ack, the only frame a tab
  // surfaces as the request's outcome.
  // A tab that waits on none is offered the last turn, if it failed.
  const ended =
    requestIds.length > 0
      ? recentChatTerminal(deps.kv, requestIds)
      : lastChatTerminalError(deps.kv);
  // The same reader (no probe) asking again for a request whose end this
  // socket was already sent, live or replayed: there is nothing to resume,
  // and it is told so below. A request ends once on a socket, and an offer
  // it would acknowledge is never left without its end.
  const told = toldEndsIn(deps.streams).get(connection.id);
  const hadEnd =
    ended !== null &&
    ended !== undefined &&
    told?.has(ended.requestId) === true;
  if (ended && ended.outcome !== "recovering" && !(hadEnd && !probeId)) {
    endOthers(ended.requestId);
    // A probe is a new reader on the same socket (a chat that mounted
    // again): its acknowledgement gets the end replayed, though the socket
    // had it before.
    if (hadEnd) told?.delete(ended.requestId);
    if (replayedIn(deps.streams).get(connection.id) === ended.requestId) {
      replayedIn(deps.streams).delete(connection.id);
    }
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_RESUMING,
        id: ended.requestId,
        ...(probeId && { probeId })
      })
    );
    return;
  }
  // Nothing streams, waits or ended for it: the chat is idle, the only
  // answer by which a tab lets go of a turn it still shows (#1914).
  // The other requests it named are still told how they ended.
  if (ended && ended.outcome !== "recovering") endOthers(ended.requestId);
  sendIfOpen(
    connection,
    JSON.stringify({
      type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE,
      reason: STREAM_RESUME_NONE_REASONS.IDLE,
      ...(probeId && { probeId })
    })
  );
}

/** The frame that tells a tab how a request that ended while it was away ended. */
function endedFrame(ended: ChatRecentTerminal): string {
  return JSON.stringify({
    type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
    id: ended.requestId,
    body: ended.body,
    done: true,
    replay: true,
    ...(ended.error && { error: true }),
    ...(ended.outcome !== undefined && { outcome: ended.outcome }),
    ...(ended.continuation && { continuation: true }),
    ...(ended.messageIds && { messageIds: ended.messageIds })
  });
}

/**
 * The tab acknowledged the offer: replay what the turn `requestId` has
 * streamed so far. Its later chunks reach the tab as they are sent.
 */
export async function replayTurn(
  deps: ChatDeps,
  connection: Connection,
  requestId: string,
  /**
   * The chat's lane: the stored messages are then sent as every list is,
   * with the waiting requests' messages named as queued.
   */
  lane?: ChatLane
): Promise<void> {
  const streamId = chatTurnStreamId(requestId);
  /**
   * `messages` as the list a tab is sent: with the waiting requests'
   * messages after them, named as queued, when the lane is known.
   */
  const listOf = (messages: readonly UIMessage[]): string | undefined =>
    frameText({
      type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
      ...(lane
        ? chatClientView(
            deps.tasks,
            lane.definition,
            deps.session ?? "",
            messages,
            deps.session ?? ""
          )
        : { messages })
    } as { type: string });
  /**
   * The stored messages, as the list a tab is sent: the host's own view
   * of the chat when it keeps one (a window of a long chat), as it
   * stands, which is what the tab was sent at connect; else all of them.
   */
  const storedList = async (): Promise<string | undefined> =>
    listOf(
      deps.transcript
        ? await deps.transcript(false)
        : ((await deps.sessions
            .session(deps.session ?? "")
            .getHistory()) as unknown as UIMessage[])
    );
  // The stream is replayed to a tab once: a second acknowledgement of it
  // (the tab was offered it twice, or answered twice) replays nothing.
  const replayed = replayedIn(deps.streams);
  if (replayed.get(connection.id) === requestId) return;
  replayed.set(connection.id, requestId);
  const offered = offeredIn(deps.streams);
  // Its live frames reach the tab again from here (or, if it acked another
  // stream, it waits on nothing).
  const release = () => {
    if (offered.get(connection.id) === requestId) offered.delete(connection.id);
  };
  if ((await deps.streams.status(streamId))?.state !== "streaming") {
    // It ended while the tab was away: its recorded end, after the stored
    // messages, which replace whatever the page had drawn when it left
    // (the reply's chunks are gone with its stream).
    release();
    const ended = recentChatTerminal(deps.kv, [requestId]);
    if (ended) {
      const text = await storedList();
      if (text !== undefined) sendIfOpen(connection, text);
      if (tellEnd(deps.streams, connection.id, requestId)) {
        sendIfOpen(connection, endedFrame(ended));
      }
    }
    return;
  }
  // A tab that was not held back (the one whose answer started the
  // turn) has had every live frame since the offer: a replay would send
  // them again.
  if (offered.get(connection.id) !== requestId) return;
  const input = deps.tasks.inputOf<ChatTurnInput>(requestId);
  const liveTurn = liveTurnsOf(deps.streams).get(deps.session ?? "");
  // The attempt that streams extends a stored reply (a tool answer's
  // continuation, or what an earlier attempt of this turn streamed before
  // it was cut off): the tab has that reply in its messages, so it is
  // replayed this attempt's chunks only, marked as the live frames are.
  // Without the mark a tab rebuilds the reply from its first chunk, and
  // this attempt's `start` drops everything before it.
  const extended =
    liveTurn?.requestId === requestId ? liveTurn.continues() : undefined;
  const replyId = extended
    ? extended.id
    : input?.trigger === "tool-answer" || input?.mode === "continue"
      ? (liveTurn?.replyId() ?? input.replyId)
      : undefined;
  const continuation: { continuation?: true; messageId?: string } =
    extended || input?.trigger === "tool-answer" || input?.mode === "continue"
      ? { continuation: true, ...(replyId && { messageId: replyId }) }
      : {};
  // Chunks of earlier attempts are left out: the tab gets the stored reply
  // they became first, as a tab back after the turn ended does. One that
  // loaded its messages before that reply was stored has nothing to extend.
  // It is the transcript the attempt itself read: the host's window of the
  // chat, already in memory, not a read of the whole chat.
  if (extended && extended.from !== 0) {
    const text = listOf(extended.transcript);
    if (text !== undefined) sendIfOpen(connection, text);
  }
  const sync = deps.streams.__DO_NOT_USE_WILL_BREAK__sync();
  /** The turn's attempt that streams now, if it still does. */
  const streaming = () => {
    const now = liveTurnsOf(deps.streams).get(deps.session ?? "");
    return now?.requestId === requestId ? now : undefined;
  };
  // The first chunk to replay: of a reply the attempt extends, its own
  // first (none yet: nothing).
  let from: number | undefined = extended ? extended.from : 0;
  try {
    for (;;) {
      // What this isolate buffered is written first. A write that fails
      // while the attempt still streams drops what was buffered: the
      // replay stops there and says so (the tab is released below, to the
      // live frames and the turn's own end), not read again for chunks
      // that will not come.
      try {
        sync.flush(streamId);
      } catch (error) {
        if (streaming()) throw error;
        // The stream settled meanwhile: nothing is left to write.
      }
      const before = from;
      if (from !== undefined) {
        const stop = new AbortController();
        try {
          for await (const batch of deps.streams.readBatches(streamId, {
            from,
            signal: stop.signal,
            onUpToDate: () => stop.abort()
          })) {
            for (const item of batch) {
              // As the live frame was: its seq, and a continuation's flag
              // and message (#1733); a continuation's start names no
              // message (#1229).
              const chunk =
                extended && (item.chunk as { type?: unknown }).type === "start"
                  ? { type: "start" }
                  : item.chunk;
              const text = frameText({
                type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
                id: requestId,
                body: JSON.stringify(chunk),
                done: false,
                replay: true,
                seq: item.seq,
                ...continuation
              } as { type: string });
              if (text !== undefined) sendIfOpen(connection, text);
              from = item.seq + 1;
            }
            if (stop.signal.aborted) break;
          }
        } catch (error) {
          // A clear removed the stream while it was being read (in a
          // sub-agent a clear can finish between two reads). There is
          // nothing more to replay: the tab is told the request's end
          // below, as when a turn ends under its replay.
          if (error instanceof StreamNotFoundError) break;
          if (!stop.signal.aborted) throw error;
        }
      }
      // The tab is held back from live frames until it is released below,
      // so a chunk the turn stored while that was read is in neither: read
      // again, until nothing is left, and release with nothing awaited in
      // between.
      const live = streaming();
      if (!live) break;
      if (from === undefined) {
        from = live.continues()?.from;
        if (from === undefined) break;
        continue;
      }
      const last = live.lastSeq();
      if (last === undefined || last < from) break;
      // A pass that read nothing new will not on the next either (what
      // the attempt stored is not in the stream): it does not go round.
      if (from === before) break;
    }
  } finally {
    release();
  }
  // The turn ended while its replay was read: the tab was held back from
  // its end frame too. It gets the recorded end, after the stored messages
  // (the chunks it missed are gone with the stream).
  if (!streaming()) {
    const ended = recentChatTerminal(deps.kv, [requestId]);
    if (ended && ended.outcome !== "recovering") {
      const text = await storedList();
      if (text !== undefined) sendIfOpen(connection, text);
      if (tellEnd(deps.streams, connection.id, requestId)) {
        sendIfOpen(connection, endedFrame(ended));
      }
      return;
    }
    // No end is recorded any more and the request's run is gone or
    // settled: a clear forgot the end with the chat, after the turn ended
    // under this replay. The tab was held back from the end the other tabs
    // were sent, and no live frame will follow: it is told here, once, that
    // the request is over. A run that is still open (waiting to be retried,
    // or cut by a reset and not woken yet) is not over: its end comes.
    const run = deps.tasks.peek(requestId);
    const open = run?.status === "pending" || run?.status === "running";
    if (!ended && !open) {
      if (tellEnd(deps.streams, connection.id, requestId)) {
        const text = frameText({
          type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
          id: requestId,
          body: "",
          done: true,
          outcome: "aborted",
          replay: true
        } as { type: string });
        if (text !== undefined) sendIfOpen(connection, text);
      }
      return;
    }
  }
  // The stream is still live: the tab draws what it replayed and keeps
  // listening.
  const text = frameText({
    type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
    id: requestId,
    body: "",
    done: false,
    replay: true,
    replayComplete: true,
    ...(continuation.continuation && { continuation: true })
  } as { type: string });
  if (text !== undefined) sendIfOpen(connection, text);
}

/** A tool call's part of a message (`tool-*` or `dynamic-tool`). */
function isToolPart(part: unknown): boolean {
  const type = (part as { readonly type?: unknown } | null)?.type;
  return (
    typeof type === "string" &&
    (type.startsWith("tool-") || type === "dynamic-tool")
  );
}

/**
 * A readonly connection adds new user messages only: a message its list
 * shares with the stored chat stands as stored, and of the others only its
 * user messages are kept, without tool parts (one left with no parts is
 * left out). Its request cannot add a reply, a tool call or a tool's
 * result, nor change a stored message. A message stored after this ran is
 * not changed either: its turn stores only ids the chat does not hold
 * (`incoming` in `chatTurnDefinition`).
 */
async function readonlyRequestMessages(
  deps: ChatDeps,
  sent: readonly UIMessage[]
): Promise<UIMessage[]> {
  const stored = await storedCopiesOf(
    deps,
    deps.sessions.session(deps.session ?? ""),
    sent
  );
  return sent.flatMap((message, i) => {
    const copy = stored[i];
    if (copy) return [copy];
    if (message.role !== "user") return [];
    if (!Array.isArray(message.parts) || !message.parts.some(isToolPart)) {
      return [message];
    }
    const parts = message.parts.filter((part) => !isToolPart(part));
    return parts.length > 0 ? [{ ...message, parts }] : [];
  });
}

/**
 * @internal A tab's chat request: accepted as a turn (stored as a run,
 * queued, merged or refused with a reason), then waited for.
 */
async function acceptChatRequest(
  deps: ChatDeps,
  lane: ChatLane,
  connection: Connection,
  event: Extract<
    NonNullable<ReturnType<typeof parseProtocolMessage>>,
    { type: "chat-request" }
  >,
  onAccepted?: (requestId: string) => void | Promise<void>
): Promise<boolean> {
  const request = parseChatRequest(event.id, event.init.body);
  if (!("messages" in request)) {
    // A request that cannot run ends at once, with the reason; its end
    // is kept for the tab if it resumes by the request's id, and the
    // failure is published.
    const frame = {
      type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
      id: event.id,
      body: `Ignoring chat request ${event.id}: ${request.reason}`,
      done: true,
      error: true
    };
    recordRecentChatTerminal(deps.kv, frame);
    deps.emit?.("chat:request:failed", {
      requestId: event.id,
      stage: "parse",
      messagesPersisted: false,
      error: request.reason
    });
    const text = frameText(frame as { type: string });
    // Its tab is told how it ended, here: once.
    tellEnd(deps.streams, connection.id, event.id);
    if (text !== undefined) sendIfOpen(connection, text);
    return true;
  }
  let accepted: string | undefined;
  // The request's turn runs in this handler's context, whenever it starts.
  const contexts = requestContextsOf(deps.streams);
  contexts.set(event.id, AsyncLocalStorage.snapshot());
  try {
    const messages = isConnectionReadonly(connection)
      ? await readonlyRequestMessages(deps, request.messages)
      : request.messages;
    const question = [...messages].reverse().find((m) => m.role === "user");
    ({ requestId: accepted } = await submitTurn(
      deps,
      lane,
      {
        trigger: request.trigger,
        messages,
        ...(question && { questionId: question.id }),
        // Messages follow the question in the tab's list: it was not
        // sent again with its replies taken off.
        // Only a submit: a regenerate answers its question again
        // whatever the tab's list still shows after it.
        ...(question &&
          request.trigger === "submit-message" &&
          messages.at(-1)?.id !== question.id && {
            questionIsLast: false
          }),
        ...(request.clientTools && { clientTools: request.clientTools }),
        body: request.body
      },
      {
        requestId: request.requestId,
        // The tab that sent it, for an end its turn never sends.
        metadata: { chat: chatOriginOf(connection) },
        ...(request.trigger === "submit-message" &&
          lane.arrival && { arrival: lane.arrival })
      }
    ));
  } catch (error) {
    contexts.delete(event.id);
    // A request that cannot be accepted (its record cannot be written)
    // ends at once on its tab, with the reason.
    const text = frameText({
      type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
      id: event.id,
      body: error instanceof Error ? error.message : String(error),
      done: true,
      error: true
    } as { type: string });
    tellEnd(deps.streams, connection.id, event.id);
    if (text !== undefined) sendIfOpen(connection, text);
  }
  // A request that was not accepted, or was accepted under another id,
  // starts no turn under this one.
  if (accepted !== event.id) contexts.delete(event.id);
  if (accepted !== undefined) {
    await onAccepted?.(accepted);
    // In a sub-agent the frame's handler stays open until the request it
    // accepted has ended (its reply finished, it was stopped, failed,
    // cleared or superseded): the turn's spans then sit inside an open
    // handler, as on releases, and are not cut when the tab's next frame
    // arrives. A sub-agent's frames come as separate calls from its
    // parent, so a stop or a tool answer is still taken meanwhile. At a
    // root the socket's next frame waits for this handler to return, so
    // it returns here, as before. Nothing is done with how the request
    // ended, and nothing else waits on this.
    if (storedAsFacet(deps.kv)) {
      await deps.tasks.wait(accepted).then(
        () => {},
        () => {}
      );
    }
  }
  return true;
}

/**
 * Handle one inbound WebSocket message if it is a chat protocol frame that
 * starts, stops, clears or answers a turn.
 *
 * @returns `false` when it is not one of those: the host handles it.
 */
export async function chatDispatch(
  deps: ChatDeps,
  lane: ChatLane,
  connection: Connection,
  message: unknown,
  options: {
    /**
     * Called once a tab's chat request has been accepted (its turn is
     * stored: running, queued or merged), before the dispatch waits for
     * the request to end: what a host does on acceptance goes here, as the
     * dispatch returns only when the request has ended.
     */
    accepted?: (requestId: string) => void | Promise<void>;
  } = {}
): Promise<boolean> {
  if (typeof message !== "string") return false;
  const event = parseProtocolMessage(message);
  if (!event) return false;
  // A tab's frame may be the first thing a new isolate sees of the chat:
  // what an isolate before it held is applied before the frame is handled.
  // A clear takes it with the chat instead.
  if (event.type !== "clear") restoreHeldAnswers(deps);
  await heldFor(deps).ready;
  switch (event.type) {
    case "chat-request":
      return spanned(
        deps,
        "chat_interaction",
        "interaction",
        { "cloudflare.agents.turn.request_id": event.id },
        () => acceptChatRequest(deps, lane, connection, event, options.accepted)
      );
    case "cancel": {
      // A tab stops only the chat's turns: the id it names may be any run
      // of the agent's Tasks.
      const named = deps.tasks.peek(event.id);
      if (named !== undefined && named.definition !== lane.definition) {
        return true;
      }
      // A stop of the turn that streams drops what its answers asked to
      // continue; other replies keep theirs.
      const live = liveTurnsOf(deps.streams).get(deps.session ?? "");
      // The reply the stopped turn extends: the one it streams, or, for a
      // continuation that has not streamed yet, the one it continues.
      const replyId =
        (live?.requestId === event.id ? live.replyId() : undefined) ??
        deps.tasks.inputOf<ChatTurnInput>(event.id)?.replyId;
      if (replyId !== undefined && continueRequestsOf(deps).delete(replyId)) {
        deps.emit?.("chat:continuation:dropped", {
          requestId: null,
          reason: "stopped",
          stoppedRequestId: event.id
        });
      }
      // A continuation an answer already started for that reply, waiting
      // behind it, goes too.
      if (replyId !== undefined) {
        for (const run of deps.tasks.peekList({
          definition: lane.definition,
          lane: lane.lane,
          status: ["pending"],
          results: false
        })) {
          const input = deps.tasks.inputOf<ChatTurnInput>(run.runId);
          if (input?.trigger !== "tool-answer" || input.replyId !== replyId) {
            continue;
          }
          await cancelTurn(deps, run.runId);
          deps.emit?.("chat:continuation:dropped", {
            requestId: run.runId,
            reason: "stopped",
            stoppedRequestId: event.id
          });
        }
      }
      const stopped = await cancelTurn(deps, event.id, undefined, connection);
      // The request had ended before the stop arrived (a tab that came
      // back as its recovered reply finished, and stops it at once): the
      // tab is told how it ended, if this socket has not been. A request a
      // tab names always gets one end.
      if (!stopped) {
        const ended = recentChatTerminal(deps.kv, [event.id]);
        if (
          ended &&
          ended.outcome !== "recovering" &&
          tellEnd(deps.streams, connection.id, event.id)
        ) {
          sendIfOpen(connection, endedFrame(ended));
        }
      }
      deps.emit?.("message:cancel", { requestId: event.id });
      return true;
    }
    case "cancel-continuation": {
      const wanted = continueRequestsOf(deps);
      if (wanted.size > 0) {
        wanted.clear();
        deps.emit?.("chat:continuation:dropped", {
          requestId: null,
          reason: "stopped"
        });
      }
      releaseBatchTabs(deps);
      // A stop from a tab that waits for a tool continuation: the
      // continuation turns of the lane stop, waiting or running.
      for (const run of deps.tasks.peekList({
        definition: lane.definition,
        lane: lane.lane,
        status: ["pending", "running"],
        results: false
      })) {
        const input = deps.tasks.inputOf<ChatTurnInput>(run.runId);
        if (input?.trigger !== "tool-answer") continue;
        await cancelTurn(deps, run.runId);
        if (notYetAsked(run)) {
          deps.emit?.("chat:continuation:dropped", {
            requestId: run.runId,
            reason: "stopped"
          });
        }
      }
      return true;
    }
    case "clear":
      await clearChat(deps, lane);
      return true;
    case "tool-result":
      // A readonly connection does not answer a tool call: its answer
      // changes nothing, as one for a call that has gone.
      if (isConnectionReadonly(connection)) return true;
      deps.emit?.("tool:result", {
        toolCallId: event.toolCallId,
        toolName: event.toolName
      });
      await answerTool(
        deps,
        lane,
        {
          kind: "result",
          toolCallId: event.toolCallId,
          output: event.output,
          ...(event.state !== undefined && { state: event.state }),
          ...(event.errorText !== undefined && { errorText: event.errorText })
        },
        {
          autoContinue: event.autoContinue === true,
          clientTools: event.clientTools,
          connection
        }
      );
      return true;
    case "tool-approval":
      if (isConnectionReadonly(connection)) return true;
      deps.emit?.("tool:approval", {
        toolCallId: event.toolCallId,
        approved: event.approved
      });
      await answerTool(
        deps,
        lane,
        {
          kind: "approval",
          toolCallId: event.toolCallId,
          approved: event.approved,
          ...(event.approvalId !== undefined && {
            approvalId: event.approvalId
          })
        },
        { autoContinue: event.autoContinue === true, connection }
      );
      return true;
    case "stream-resume-request":
      await resumeChat(deps, lane, connection, event.probeId, event.requestIds);
      return true;
    case "stream-resume-ack":
      await replayTurn(deps, connection, event.id, lane);
      return true;
    // A tab pushing its whole transcript is the host's to handle (or
    // ignore): the core stores messages only with a turn.
    default:
      return false;
  }
}
