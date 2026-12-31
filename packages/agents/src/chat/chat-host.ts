/**
 * The chat module's host contract (design/rfc-slim-hosts.md, "The chat
 * module"): what a host gives the one chat-turn definition. A host supplies
 * `respond` (its model call) and optional hooks; the module owns the turn's
 * run, its stream and its stored reply.
 *
 * @internal Sibling-package support for `@cloudflare/think` and
 * `@cloudflare/ai-chat`, not a public API.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  __DO_NOT_USE_WILL_BREAK__agentContext as agentContext,
  type AgentContextStore
} from "../internal_context";
import {
  getConnectionFlag,
  isConnectionReadonly,
  registerInternalConnectionKeys,
  setConnectionFlag
} from "../websockets/connection-flags";
import { readUIMessageStream } from "ai";
import { deltaJoiner } from "./joined-deltas";
import { toolPartAsError } from "./tool-state";
import type { UIMessage, UIMessageChunk } from "ai";
import type { Session } from "../sessions/handle";
import type { Sessions } from "../sessions/sessions";
import type { Streams } from "../streams/streams";
import type { Tasks } from "../tasks/tasks";
import type {
  TaskCheckpoint,
  TaskJson,
  TaskStep,
  TaskValue
} from "../tasks/types";
import { withFiberStash } from "../fiber-stash";
import type { StreamWriter } from "../streams/types";
import type { Connection } from "../lifecycle/types";
import type { ClientToolSchema } from "./client-tools";
import type {
  ChatRecoveryConfig,
  ChatRecoveryContext,
  ChatRecoveryOptions
} from "./lifecycle";
import {
  chatRecoveryBackoffSeconds,
  retryAfterSeconds
} from "./recovery-backoff";
import {
  chatRecoveryAttemptNumber,
  evaluateChatRecoveryIncident,
  resolveChatRecoveryConfig
} from "./recovery-incident";
import type { ChatRecoveryIncident } from "./recovery-incident";
import { TaskSettlement } from "../tasks/settlement";
import {
  continuationWaitsOnClient,
  INTERRUPTED_TOOL_ERROR_TEXT,
  interruptedToolPartAsError,
  repairTranscriptBeforeTurn
} from "./before-turn";
import {
  replyIsRemovedAsEmpty,
  requestMessages,
  stripTrailingReasoning
} from "./repair-transcript";
import { settleInterruptedPart } from "./message-builder";
import { transcriptEndsInAnswer } from "./before-turn";
import { TaskCancellation } from "../tasks/replay";
import { frameText } from "./chat-frames";
import { ChatStreamStalledError } from "./stall-watchdog";
import { chunkCarriesContent } from "./recovery-codec";
import { sendIfOpen } from "./connection";
import { CHAT_MESSAGE_TYPES } from "./protocol";
import { responseSource } from "./reply-source";
import { ROW_VALUE_BYTES, utf8Length } from "../internal/platform-limits";
import { onlyServerToolCalls } from "./tab-tool-calls";
import {
  CHAT_REQUEST_CONTEXT_KEY,
  storableRequestContext
} from "./request-context";
export { CHAT_REQUEST_CONTEXT_KEY, storableRequestContext };
import {
  recentChatTerminal,
  recordRecentChatTerminal,
  type RecentTerminalsKv
} from "./recent-terminals";

/** The capabilities the chat functions are given. They own every row and job. */
export interface ChatDeps {
  readonly tasks: Tasks;
  readonly streams: Streams;
  readonly sessions: Sessions;
  /**
   * The tabs the chat's frames go to. Absent for a host that owns no
   * sockets (a harness inside an agent).
   */
  readonly webSockets?: {
    getConnections(): Iterable<Connection>;
    /**
     * Send a turn's frame to every tab but `without`, when the host sends
     * its frames itself (AIChatAgent's `broadcast`, which agent-tool runs
     * observe). Absent: each tab is sent the frame.
     */
    broadcast?(text: string, without: string[]): void;
  };
  /** The Sessions session the chat's transcript is in. */
  readonly session?: string;
  /**
   * The object's synchronous key-value storage (`ctx.storage.kv`). The chat
   * keeps the ends of its last requests there, so a tab that was away when
   * its request ended learns how it ended.
   */
  readonly kv: RecentTerminalsKv & { delete(key: string): unknown };
  /**
   * Publish an observability event where the hosts published it: the
   * `chat:*` events (`chat:transcript:repaired`, `chat:continuation:dropped`,
   * `chat:request:failed`) and what a tab did (`tool:result`,
   * `tool:approval`, `message:cancel`). Absent: none.
   */
  readonly emit?: (
    type: `chat:${string}` | "tool:result" | "tool:approval" | "message:cancel",
    payload: Record<string, unknown>
  ) => void;
  /**
   * What a host does to a message before it is stored (the hosts'
   * `sanitizeMessageForPersistence`), for a message the chat functions
   * write outside a turn: a tab's tool answer. Absent: stored as it is.
   */
  readonly sanitizeForPersistence?: (message: UIMessage) => UIMessage;
  /**
   * @internal The host's own view of the chat, when it keeps one that is
   * not the whole stored transcript (a window bounded in bytes): what a
   * tab is sent as the message list. `reread` reads storage first (for a
   * write made outside a turn), which re-windows the view; without it the
   * view is sent as it stands.
   */
  readonly transcript?: (reread: boolean) => Promise<readonly UIMessage[]>;
  /**
   * @internal The messages the host holds in memory, in step with every
   * stored write (the stored path to its newest message, whole or its
   * newest part). A turn whose transcript ends at the newest of them gives
   * the model these, and a message a tab sends back that equals the held
   * one is known to be stored as it is: neither reads the stored messages
   * again. The lists tabs are sent do not come from here. A host whose
   * list is not that path now (a window of it, or not current) answers
   * `undefined`: the dispatch then compares a tab's list with the host's
   * `transcript` view instead, and the turn reads the stored messages.
   */
  readonly heldMessages?: () => readonly UIMessage[] | undefined;
  /**
   * @internal Whether those held messages are the WHOLE stored path, not
   * its newest part within a byte budget. Only then may a transcript that
   * ends at an older message be taken from them (the list cut there): a
   * window cut at an older message would hold less than the stored path
   * to it does.
   */
  readonly heldIsWhole?: () => boolean | Promise<boolean>;
  /**
   * @internal Open one of the host's grouping spans around `run`: the
   * host's own helper (the Agent's `_withAgentSpan`), which adds its
   * component and identity. The chat module names the span and gives the
   * turn's attributes. Absent: `run` is called bare.
   */
  readonly span?: <T>(
    name: string,
    phase: string,
    attributes: Readonly<Record<string, string | number | boolean | undefined>>,
    run: () => T
  ) => T;
  /**
   * How a turn ended that ended without its handler running again (stopped
   * while it waited to be retried), as `hooks.onResponse` hears of every
   * other end: a turn ends once, and its host is told once.
   */
  readonly turnEnded?: (result: ChatTurnResult) => void | Promise<void>;
}

/**
 * One model call. Built from the task run and the transcript, never from a
 * closure, so a reset can build it again.
 */
export interface ChatModelCall {
  readonly session: string;
  /** The task run id. Every attempt of a turn keeps it. */
  readonly requestId: string;
  /** 1 on the first run, higher after a reset or a live interruption. */
  readonly attempt: number;
  /** Answer the question, or continue the reply a cut-off attempt left. */
  readonly mode: "answer" | "continue";
  readonly trigger:
    | "submit-message"
    | "regenerate-message"
    | "tool-answer"
    | "server";
  /** The user message this turn answers. */
  readonly questionId?: string;
  /** The assistant message a `continue` extends. */
  readonly replyId?: string;
  /**
   * What the model request is built from: the repaired transcript, ending
   * at this turn's question or reply, without the reasoning a stored reply
   * ends in ({@link requestMessages}).
   */
  readonly messages: readonly UIMessage[];
  /** The repaired transcript as it is stored, reasoning included. */
  readonly transcript: readonly UIMessage[];
  readonly clientTools: readonly ClientToolSchema[];
  readonly body?: Readonly<Record<string, unknown>>;
  /** Aborted by a stop, a clear, a supersede or a cancel of the run. */
  readonly signal: AbortSignal;
  /**
   * Run `fn` once as a durable step of the turn's run: after a reset the
   * journaled result is returned and `fn` does not run again. A server tool
   * call that must not repeat runs here.
   */
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /**
   * The turn's run checkpoint: state its tools keep across a reset (an
   * agent tool's progress and milestones), one statement per `set`.
   */
  readonly checkpoint: TaskCheckpoint;
}

/**
 * What `respond` returns: a stream of UI message chunks. A `Response` is read
 * as SSE when its content type says so, otherwise as plain text.
 */
export type ChatModelStream =
  | AsyncIterable<UIMessageChunk>
  | ReadableStream<UIMessageChunk>
  | Response
  | { toUIMessageStream(): ReadableStream<UIMessageChunk> };

/** A tool part an interruption cut off, as the repair hook sees it. */
export type InterruptedToolPart = UIMessage["parts"][number] & {
  toolCallId: string;
};

/** The hooks a host may give the chat-turn definition. */
export interface ChatHooks {
  /** After the reply is stored. */
  onResponse?(result: ChatTurnResult): void | Promise<void>;
  /** A turn found interrupted. Default: continue within the budget. */
  onRecovery?(
    context: ChatRecoveryContext
  ): ChatRecoveryOptions | void | Promise<ChatRecoveryOptions | void>;
  /**
   * @internal One call of `respond` is over: its reply was read to the end
   * (`completed`), stopped, failed, or will be asked again (`retry`). For
   * a host that keeps something open for the length of a call (a span).
   */
  callEnded?(end: {
    requestId: string;
    status: ChatTurnResult["status"] | "retry";
    error?: unknown;
  }): void;
  /** Default: every error is terminal. */
  classifyError?(
    error: unknown,
    inBand: boolean
  ): "terminal" | "transient" | "overflow";
  /**
   * What the tabs are told of a model call that failed for good, in place
   * of the error's own message: the app's say over the text a client
   * sees, live and replayed. Default: the error's message. `error` is the
   * failure's text when an earlier attempt failed (a retry the recovery
   * declined). The turn's result keeps the error's own message.
   */
  errorText?(
    error: unknown,
    context: { readonly requestId: string; readonly inBand: boolean }
  ): string;
  /** Make room, and say whether to call the model again. */
  onContextOverflow?(call: ChatModelCall): Promise<boolean>;
  /** Rewrite a chunk before it is stored and sent. */
  transformChunk?(chunk: UIMessageChunk): UIMessageChunk;
  /**
   * Whether a chunk repeats a call the reply already held before this
   * stream (a provider replaying an earlier tool round trip, #1404). Such a
   * chunk is dropped: neither stored nor sent. Default: none is. A host
   * that runs its tools itself asks again for a call it holds, and that
   * request is not a repeat.
   */
  isReplay?(
    parts: readonly UIMessage["parts"][number][],
    chunk: UIMessageChunk
  ): boolean;
  /** Rewrite a message before it is stored. */
  sanitizeForPersistence?(message: UIMessage): UIMessage;
  /**
   * Settle a tool part an interruption cut off. `tool.recovery` is the
   * tool's own setting when the host knows it: `"report"` (the default)
   * reports the call to the model as interrupted, `"rerun"` runs it again.
   * `null` drops the part from the reply: a call the model had not finished
   * writing, say, which a host does not keep.
   */
  repairInterruptedToolPart?(
    part: InterruptedToolPart,
    tool?: { recovery?: "report" | "rerun" }
  ): InterruptedToolPart | null;
}

/** The options a host gives the chat-turn definition. */
export interface ChatOptions {
  /**
   * `false` gives up on an interrupted turn. Otherwise the host's
   * `chatRecovery` budget decides, as it always has: `maxAttempts` attempts
   * without progress (an attempt that streamed more starts the count
   * again), the no-progress window, the work budget, the interrupted
   * attempts, and the app's `shouldKeepRecovering`. A turn past it ends
   * with `terminalMessage` and `onExhausted` is told why. A stream that
   * sends nothing for `stallTimeoutMs` is treated as interrupted.
   */
  readonly recovery?:
    | false
    | (Exclude<ChatRecoveryConfig, true> & {
        readonly stallTimeoutMs?: number;
      });
  /**
   * The most bytes of transcript a model call reads: the newest messages
   * that fit (always at least the latest). Unset reads the whole path.
   */
  readonly hydrationByteBudget?: number;
  /** Keep at most this many messages: the oldest go after each reply. */
  readonly maxPersistedMessages?: number;
  /**
   * Send the tab that asked the stored transcript before its turn's end
   * too, as Think does (#2119). Unset, it reads the reply from the stream
   * and the other tabs get the transcript.
   */
  readonly transcriptToOrigin?: boolean;
  /**
   * What a turn's end says when it was interrupted and the app declined to
   * continue it, for a host that released its own words for that end.
   */
  readonly notContinuedMessage?: string;
}

/** Whether any tab is connected to the host. */

/**
 * The longest delta one chunk carries, in UTF-16 code units: its JSON is
 * under a megabyte whatever its characters are (one that JSON escapes takes
 * six bytes), so it fits a stored chunk and a frame.
 */
const DELTA_UNITS = 150_000;

/**
 * A text, reasoning or tool-input delta longer than one chunk carries, as
 * several deltas of the same part that say the same; any other chunk as it
 * is.
 */
function deltasThatFit(chunk: UIMessageChunk): UIMessageChunk[] {
  const field =
    chunk.type === "text-delta" || chunk.type === "reasoning-delta"
      ? "delta"
      : chunk.type === "tool-input-delta"
        ? "inputTextDelta"
        : undefined;
  if (field === undefined) return [chunk];
  // SAFETY: the three delta chunks carry their text in that field.
  const whole = (chunk as unknown as Record<string, string>)[field];
  if (typeof whole !== "string" || whole.length <= DELTA_UNITS) return [chunk];
  const pieces: UIMessageChunk[] = [];
  for (let at = 0; at < whole.length; at += DELTA_UNITS) {
    let end = Math.min(at + DELTA_UNITS, whole.length);
    // Never between the two halves of one character.
    const code = whole.charCodeAt(end - 1);
    if (end < whole.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    pieces.push({ ...chunk, [field]: whole.slice(at, end) } as UIMessageChunk);
    at = end - DELTA_UNITS;
  }
  return pieces;
}
function hasConnection(sockets: NonNullable<ChatDeps["webSockets"]>): boolean {
  for (const _ of sockets.getConnections()) return true;
  return false;
}

/** Whether a frame sent now goes anywhere: a tab, or the host's own sender. */
function reachesATab(sockets: NonNullable<ChatDeps["webSockets"]>): boolean {
  return sockets.broadcast !== undefined || hasConnection(sockets);
}

/** What a host supplies. */
export interface ChatHost {
  respond(call: ChatModelCall): Promise<ChatModelStream | undefined>;
  readonly hooks?: ChatHooks;
  readonly options?: ChatOptions;
}

/** How many stored messages a walk back from the newest reads at a time. */
const NEWEST_PAGE = 8;

/**
 * @internal The newest user message on the stored path, found from its
 * end: the messages after it (a reply, a tool's) are few, so this reads a
 * handful of messages whatever the chat's length.
 *
 * @param session - The chat's session.
 * @param stopAt - A message id to stop at: the search is over when the walk
 *   reaches it.
 * @returns `id`: the newest user message's id, when there is one before
 *   `stopAt` (or on the whole path, without `stopAt`). `reached`: whether
 *   the walk met `stopAt`.
 */
export async function newestQuestion(
  session: Session,
  stopAt?: string
): Promise<{ id?: string; reached: boolean }> {
  let after: string | undefined;
  for (;;) {
    const page = await session.internal_storedPathRows({
      skip: 0,
      limit: NEWEST_PAGE,
      ...(after !== undefined && { after })
    });
    for (const row of page) {
      if (row.id === stopAt) return { reached: true };
      const message = (await session.getMessage(row.id)) as {
        role?: string;
      } | null;
      if (message?.role === "user") return { id: row.id, reached: false };
    }
    if (page.length < NEWEST_PAGE) return { reached: false };
    after = page[page.length - 1].id;
  }
}

/** The size of each message a host holds, measured once. */
const heldSizes = new WeakMap<object, number>();

/** Encodes a held message's JSON to count its bytes. */
const heldEncoder = new TextEncoder();

/**
 * How large the messages a host holds in memory are, as bytes of JSON (the
 * unit a windowed read counts a stored row in): what `hydrationByteBudget`
 * is compared with before a turn takes them without reading storage. A
 * message is measured once.
 */
function heldSize(messages: readonly UIMessage[]): number {
  let total = 0;
  for (const message of messages) {
    let size = heldSizes.get(message);
    if (size === undefined) {
      size = heldEncoder.encode(JSON.stringify(message)).byteLength;
      heldSizes.set(message, size);
    }
    total += size;
  }
  return total;
}

/**
 * @internal The list a tab is sent: `messages` (the stored transcript),
 * then the messages the waiting turns of chat `session` hold, in lane order,
 * named in `queuedMessageIds` (a tab keeps them apart and draws them last).
 */
export function chatClientView<TMessage extends { id: string }>(
  tasks: Tasks,
  definition: string,
  session: string,
  messages: readonly TMessage[],
  defaultSession = ""
): { messages: TMessage[]; queuedMessageIds?: string[] } {
  const known = new Set(messages.map((message) => message.id));
  const queued: TMessage[] = [];
  for (const run of tasks.peekList({
    definition,
    status: ["pending"],
    results: false,
    order: "oldest"
  })) {
    const input = tasks.inputOf<ChatTurnInput>(run.runId);
    if ((input?.session ?? defaultSession) !== session) continue;
    for (const message of input?.messages ?? []) {
      if (known.has(message.id)) continue;
      known.add(message.id);
      queued.push(message as unknown as TMessage);
    }
  }
  return queued.length > 0
    ? {
        messages: [...messages, ...queued],
        queuedMessageIds: queued.map((message) => message.id)
      }
    : { messages: [...messages] };
}

/** @internal The user messages a client request came from, as its run notes them. */
export function messageIdsOf(
  metadata: Readonly<Record<string, unknown>> | undefined
): string[] | undefined {
  const ids = (metadata?.chat as { messageIds?: unknown } | undefined)
    ?.messageIds;
  return Array.isArray(ids) && ids.length > 0 ? (ids as string[]) : undefined;
}

/** The reason a chat clear cancels its turns with. */
export const CHAT_CLEARED = "chat cleared";

/** @internal A tab waiting for a turn's stream, and the probe it asked with. */
export interface ParkedTab {
  readonly connection: Connection;
  readonly probeId?: string;
  /**
   * It asked to resume (it acks the offer and gets the replay), rather than
   * waiting on a continuation its answer started (it gets the live frames).
   */
  readonly asked?: true;
  /**
   * The reply its answer asked to continue while another call of the same
   * step still waited on an answer: it keeps waiting until that answer
   * starts the continuation, rather than being told there is none.
   */
  readonly batch?: string;
}

/**
 * Tabs offered a turn's stream (`STREAM_RESUMING`) that have not acked it
 * yet, by connection id, with the turn's request id. They get none of its
 * live frames until the ack's replay: a tab would show them without the
 * chunks streamed before it.
 */
const offeredTabs = new WeakMap<Streams, Map<string, string>>();

/** @internal The tabs offered a stream and not acked yet, in this isolate. */
export function offeredIn(streams: Streams): Map<string, string> {
  let tabs = offeredTabs.get(streams);
  if (!tabs) offeredTabs.set(streams, (tabs = new Map()));
  return tabs;
}

/**
 * Tabs a turn's stream was replayed to (they acknowledged its offer), by
 * connection id, with the turn's request id. A tab is offered a stream
 * once and gets its replay once: an acknowledgement after that would send
 * it the turn's chunks, and its end, a second time.
 */
const replayedTabs = new WeakMap<Streams, Map<string, string>>();

/** @internal The tabs a stream was replayed to, in this isolate. */
export function replayedIn(streams: Streams): Map<string, string> {
  let tabs = replayedTabs.get(streams);
  if (!tabs) replayedTabs.set(streams, (tabs = new Map()));
  return tabs;
}

/** Tabs waiting for a turn's stream to start, by chat, in this isolate. */
const parkedTabs = new WeakMap<Streams, Map<string, Map<string, ParkedTab>>>();

/** @internal The tabs waiting for the next stream of chat `session`. */
export function parkedIn(
  streams: Streams,
  session: string
): Map<string, ParkedTab> {
  let chats = parkedTabs.get(streams);
  if (!chats) parkedTabs.set(streams, (chats = new Map()));
  let tabs = chats.get(session);
  if (!tabs) chats.set(session, (tabs = new Map()));
  return tabs;
}

/**
 * @internal Answer every parked tab with `frame`, each with the probe id it
 * asked with, and forget them.
 */
export function releaseParked(
  tabs: Map<string, ParkedTab>,
  frame: Readonly<Record<string, unknown>>
): void {
  for (const { connection, probeId } of tabs.values()) {
    sendIfOpen(
      connection,
      JSON.stringify({ ...frame, ...(probeId && { probeId }) })
    );
  }
  tabs.clear();
}

/** A turn streaming in this isolate, that a tool answer can join. */
export interface LiveTurn {
  readonly requestId: string;
  /** The id of the reply that streams, once it started. */
  replyId(): string | undefined;
  /**
   * The stored reply this attempt extends, and the seq of the first chunk
   * this attempt wrote to the turn's stream (none yet: `undefined`). The
   * chunks before it are earlier attempts', already in the stored reply.
   */
  continues():
    | {
        id: string;
        from: number | undefined;
        /**
         * The transcript this attempt read (the host's hydration window),
         * the reply it extends included.
         */
        transcript: readonly UIMessage[];
      }
    | undefined;
  /** The seq of the last chunk this attempt stored, once it stored one. */
  lastSeq(): number | undefined;
  /** The calls the reply holds with no answer yet, in the order asked. */
  waitingCalls(): string[];
  inject(chunk: UIMessageChunk): void;
  /** The reply as it stands, with everything streamed or injected so far. */
  snapshot(): Promise<UIMessage | undefined>;
  /**
   * Run `fn` once, when the reply's last waiting call is answered: by a
   * tab's answer or by a server tool's output.
   */
  whenAnswered(fn: () => void): void;
}

/**
 * The metadata a turn stopped before it started carries (`Tasks.patchMetadata`,
 * under `chat`): it keeps its place in the lane, and when its turn comes it
 * stores its question and ends without calling the model.
 */
export const STOPPED_METADATA = { key: "chat", field: "stopped" } as const;

/** The storage key of the replies an answer asked to continue. */
const CONTINUE_REQUESTS_KEY = "cf:chat:continue-requests";

/**
 * Replies whose batch an answer asked to continue, once it is answered.
 * Stored, so that the last answer of a batch still continues it when the
 * object was reset since an earlier one asked; read once per isolate and
 * written only when it changes.
 */
export interface ContinueRequests {
  readonly size: number;
  has(replyId: string): boolean;
  add(replyId: string): void;
  /** @returns whether it was there. */
  delete(replyId: string): boolean;
  /** The replies asked to continue. */
  list(): string[];
  clear(): void;
}

/** The storage key of the list of tool answers held for cut-off turns. */
const HELD_ANSWERS_KEY = "cf:chat:held-answers";
/** The storage key of one held answer, by its slot. */
const HELD_ANSWER_PREFIX = "cf:chat:held-answer:";

/**
 * @internal A tab's answer to a tool call of a turn that was cut off, held
 * until the attempt that recovers the turn has stored its reply. Stored, so
 * that a reset before then keeps it: the tab does not send it twice. The
 * list is in the order the answers came; each answer is a value of its own.
 */
export interface HeldAnswer {
  /** The call it answers. */
  readonly key: string;
  readonly session: string;
  /** The cut-off turn. */
  readonly requestId: string;
  readonly lane: { readonly definition: string; readonly lane: string };
  readonly autoContinue?: boolean;
  /** Where the answer itself is stored. */
  readonly slot: string;
}

/** @internal The held answers this chat host stored, oldest first. */
export function storedHeldAnswers(kv: ChatDeps["kv"]): HeldAnswer[] {
  const stored = kv.get<HeldAnswer[]>(HELD_ANSWERS_KEY);
  return Array.isArray(stored) ? stored : [];
}

/** @internal The answer a stored entry holds. */
export function heldAnswerOf(kv: ChatDeps["kv"], held: HeldAnswer): unknown {
  return kv.get(HELD_ANSWER_PREFIX + held.slot);
}

/**
 * @internal Store a held answer.
 *
 * @returns False when the answer is too large for a stored value: it is
 * held by this isolate only.
 */
export function storeHeldAnswer(
  kv: ChatDeps["kv"],
  held: HeldAnswer,
  answer: unknown
): boolean {
  try {
    kv.put(HELD_ANSWER_PREFIX + held.slot, answer);
  } catch {
    return false;
  }
  kv.put(HELD_ANSWERS_KEY, [...storedHeldAnswers(kv), held]);
  return true;
}

/** @internal Remove the stored held answers `drop` names. */
export function dropHeldAnswers(
  kv: ChatDeps["kv"],
  drop: (held: HeldAnswer) => boolean
): void {
  const stored = storedHeldAnswers(kv);
  const dropped = stored.filter(drop);
  if (dropped.length === 0) return;
  if (dropped.length === stored.length) kv.delete(HELD_ANSWERS_KEY);
  else {
    kv.put(
      HELD_ANSWERS_KEY,
      stored.filter((held) => !dropped.includes(held))
    );
  }
  for (const held of dropped) kv.delete(HELD_ANSWER_PREFIX + held.slot);
}

/**
 * @internal Set by the module that applies tool answers. Called when a
 * turn's attempt starts: the first time in an isolate, the answers an
 * isolate that is gone held for the chat are read back and applied.
 */
export const heldAnswerRestorer: {
  restore?: (deps: ChatDeps) => void;
} = {};

const continueRequests = new WeakMap<Streams, ContinueRequests>();

/** @internal The replies of this chat host an answer asked to continue. */
export function continueRequestsOf(deps: {
  streams: Streams;
  kv: ChatDeps["kv"];
}): ContinueRequests {
  const existing = continueRequests.get(deps.streams);
  if (existing) return existing;
  const stored = deps.kv.get<string[]>(CONTINUE_REQUESTS_KEY);
  const ids = new Set<string>(Array.isArray(stored) ? stored : []);
  const write = () => deps.kv.put(CONTINUE_REQUESTS_KEY, [...ids]);
  const wanted: ContinueRequests = {
    get size() {
      return ids.size;
    },
    has: (replyId) => ids.has(replyId),
    add: (replyId) => {
      if (ids.has(replyId)) return;
      ids.add(replyId);
      write();
    },
    delete: (replyId) => {
      if (!ids.delete(replyId)) return false;
      write();
      return true;
    },
    clear: () => {
      if (ids.size === 0) return;
      ids.clear();
      write();
    },
    list: () => [...ids]
  };
  continueRequests.set(deps.streams, wanted);
  return wanted;
}

/**
 * The turns streaming in this isolate, by session: at most one per lane.
 * Kept per Streams capability (one per chat host), in memory only: a turn
 * that a reset cut off is continued from its stream, not from here.
 */
const liveTurns = new WeakMap<Streams, Map<string, LiveTurn>>();

/** @internal The live turns of the chat whose stream log is `streams`. */
export function liveTurnsOf(streams: Streams): Map<string, LiveTurn> {
  let turns = liveTurns.get(streams);
  if (!turns) liveTurns.set(streams, (turns = new Map()));
  return turns;
}

/** A turn's attempt, from its start until it has returned. */
interface RunningTurn {
  /** The turn's request. */
  readonly requestId: string;
  /** Aborted once the turn is stopped. */
  readonly signal: AbortSignal;
  /** Resolves when the attempt has stored what it keeps and returned. */
  readonly ended: Promise<void>;
}

const runningTurns = new WeakMap<Streams, Map<string, RunningTurn>>();

/**
 * @internal The attempts running in this isolate, by session. Unlike a live
 * turn, an attempt is here until it has returned: a stopped one is still
 * storing what it keeps after its stream is gone.
 */
export function runningTurnsOf(streams: Streams): Map<string, RunningTurn> {
  let turns = runningTurns.get(streams);
  if (!turns) runningTurns.set(streams, (turns = new Map()));
  return turns;
}

/**
 * @internal Tell the tabs of `sockets` that `requestId` ended: those that
 * `among` picks are recorded as told.
 *
 * @returns The connection ids told before, which are not sent it again.
 *   Sockets that share an id (a tab's old socket and the one that replaced
 *   it) are one tab: told, or not, together.
 */
export function toldBefore(
  streams: Streams,
  sockets: { getConnections(): Iterable<Connection> },
  requestId: string,
  among: (connection: Connection) => boolean = () => true
): string[] {
  const first = new Map<string, boolean>();
  for (const connection of sockets.getConnections()) {
    if (!among(connection) || first.has(connection.id)) continue;
    first.set(connection.id, tellEnd(streams, connection.id, requestId));
  }
  return [...first].filter(([, isFirst]) => !isFirst).map(([id]) => id);
}

const recoveryEnds = new WeakMap<Streams, Set<string>>();

/**
 * @internal The requests whose recovery was said to be over in this
 * isolate, by the attempt that ended it or by the stop that cancelled an
 * attempt which never returned: the end is said once.
 */
export function recoveryEndsIn(streams: Streams): Set<string> {
  let ends = recoveryEnds.get(streams);
  if (!ends) recoveryEnds.set(streams, (ends = new Set()));
  // The oldest goes: an end is only looked up while its turn is stopped.
  if (ends.size >= 1024) {
    const oldest = ends.values().next().value;
    if (oldest !== undefined) ends.delete(oldest);
  }
  return ends;
}

/**
 * @internal Whether the turn `requestId` is being recovered: an attempt of
 * it was cut off or failed, and no attempt has ended it.
 */
export function recoveryOpen(deps: ChatDeps, requestId: string): boolean {
  return (
    deps.tasks.checkpointOf(requestId, INCIDENT_CHECKPOINT) !== undefined ||
    deps.tasks.checkpointOf(requestId, FAILED_CHECKPOINT) !== undefined
  );
}

/**
 * @internal Run `run` under the host's grouping span `name`, or bare when
 * the host gives none. A span adds no stored write and nothing awaited.
 */
export function spanned<T>(
  deps: ChatDeps,
  name: string,
  phase: string,
  attributes: Readonly<Record<string, string | number | boolean | undefined>>,
  run: () => T
): T {
  return deps.span ? deps.span(name, phase, attributes, run) : run();
}

const heldTrust = new WeakMap<Streams, { trusted: boolean; epoch: number }>();

/**
 * @internal Whether the messages a host holds in memory may stand in for
 * the stored chat, for the chat that uses `streams`.
 *
 * The held list follows every stored write, but it is only as good as what
 * was put in it: a list set from a snapshot, or one a write overtook while
 * a turn ran, can differ from storage in a message's content with the same
 * ids. So it is trusted only from the end of a turn that read the stored
 * chat (or a trusted list) and ended cleanly, with nothing else having
 * touched the chat meanwhile, until the next thing that is not such a turn:
 * a reset's recovery, a stop, a clear, an error, a tool answer or approval,
 * a write from outside a turn, a reply stored with a call still open. A
 * host that has just read the stored chat into its list (at its start) may
 * trust it too. Untrusted, the stored chat is read, which is always right.
 */
export function heldTrustIn(streams: Streams): {
  trusted: boolean;
  epoch: number;
} {
  let trust = heldTrust.get(streams);
  if (!trust) heldTrust.set(streams, (trust = { trusted: false, epoch: 0 }));
  return trust;
}

/**
 * @internal Something other than a clean turn touched the chat: the held
 * messages are not taken for the stored chat until a turn has read it again.
 */
export function distrustHeld(streams: Streams): void {
  const trust = heldTrustIn(streams);
  trust.trusted = false;
  trust.epoch++;
}

/** A tool part's states after which nothing more happens to it. */
const SETTLED_TOOL_STATES = new Set([
  "output-available",
  "output-error",
  "output-denied"
]);

/** Whether `message` holds a tool call that has not ended. */
function hasOpenToolCall(message: UIMessage): boolean {
  return message.parts.some((part) => {
    const { type, state } = part as { type: string; state?: string };
    return (
      (type.startsWith("tool-") || type === "dynamic-tool") &&
      (state === undefined || !SETTLED_TOOL_STATES.has(state))
    );
  });
}

/**
 * @internal `store` (an agent context) with its connection read live: that
 * same socket, while it is among `connections()` (never another socket that
 * has its id: `_pk` is client-supplied, so two sockets can share one): work
 * that outlives the tab that asked for it (a turn, an app's reply) is given
 * no current connection once the tab has gone, not a closed socket. A store
 * with no connection is returned as it is.
 */
export function whileConnected<
  Store extends { readonly connection?: { readonly id: string } | undefined }
>(
  store: Store | undefined,
  connections: () => Iterable<{ readonly id: string }> | undefined
): Store | undefined {
  const asker = store?.connection;
  if (store === undefined || asker === undefined) return store;
  return {
    ...store,
    get connection() {
      for (const connection of connections() ?? []) {
        if (connection === asker) return asker;
      }
      return undefined;
    }
  };
}

/**
 * @internal What a chat run's metadata keeps (as `chat`) of the connection
 * whose request, or tool answer, started it: its id, a key no other socket
 * has, and whether it was readonly.
 */
export type ChatOrigin = {
  readonly origin: string;
  readonly originSocket?: string;
  readonly originReadonly?: true;
};

/**
 * A socket's key for `originSocket`. It is made by the server and kept in
 * the socket's attachment, so it is the same after the object hibernates
 * and a new socket under the same id has none.
 */
const CF_CHAT_SOCKET_KEY = "_cf_chat_socket";
registerInternalConnectionKeys(CF_CHAT_SOCKET_KEY);

function socketKeyOf(connection: Connection): string | undefined {
  const key = getConnectionFlag(connection, CF_CHAT_SOCKET_KEY);
  return typeof key === "string" ? key : undefined;
}

/** @internal The `chat` metadata of a run that `connection` starts. */
export function chatOriginOf(connection: Connection): ChatOrigin {
  let key = socketKeyOf(connection);
  if (key === undefined) {
    key = crypto.randomUUID();
    setConnectionFlag(connection, CF_CHAT_SOCKET_KEY, key);
  }
  return {
    origin: connection.id,
    originSocket: key,
    ...(isConnectionReadonly(connection) && { originReadonly: true })
  };
}

/** @internal A run's `chat` metadata, when a connection started it. */
export function chatOriginIn(
  metadata: Readonly<Record<string, unknown>> | undefined
): ChatOrigin | undefined {
  const chat = metadata?.chat as Partial<ChatOrigin> | undefined;
  return typeof chat?.origin === "string" ? (chat as ChatOrigin) : undefined;
}

/**
 * @internal Whether a run's message `id` came from a readonly connection:
 * the run's input lists those ids (`addOnly`: its own, or carried from a
 * waiting turn it replaced), each stored only under an id the chat does not
 * hold when the turn starts. A readonly run recorded before the list
 * existed: all of its messages.
 */
export function isAddOnly(
  input: unknown,
  metadata: Readonly<Record<string, unknown>> | undefined,
  id: string
): boolean {
  const addOnly = (input as { readonly addOnly?: unknown } | null | undefined)
    ?.addOnly;
  return Array.isArray(addOnly)
    ? addOnly.includes(id)
    : chatOriginIn(metadata)?.originReadonly === true;
}

/**
 * @internal The agent context for work a run does for the connection that
 * started it: that socket while it is open, never another that has its id,
 * and still readonly for `setState()` once it has gone when it was. None
 * when no connection started the run, or it has gone and was writable.
 */
export function originContext(
  agent: unknown,
  origin: ChatOrigin | undefined,
  connections: () => Iterable<Connection>
): AgentContextStore | undefined {
  if (origin?.originSocket === undefined) return undefined;
  let socket: Connection | undefined;
  for (const connection of connections()) {
    if (socketKeyOf(connection) === origin.originSocket) {
      socket = connection;
    }
  }
  const readonlyCaller = origin.originReadonly === true;
  if (socket === undefined && !readonlyCaller) return undefined;
  return whileConnected(
    {
      agent,
      connection: socket,
      request: undefined,
      email: undefined,
      readonlyCaller
    },
    connections
  );
}

const requestContexts = new WeakMap<
  Streams,
  Map<string, <T>(work: () => T) => T>
>();

/**
 * @internal The context of each request whose turn has not started yet, by
 * request id, for the chat that uses `streams`: the request's handler
 * notes it when the turn is accepted (`AsyncLocalStorage.snapshot()`), and
 * the turn runs inside it. In memory only: a turn recovered after a reset
 * has no request here.
 */
export function requestContextsOf(
  streams: Streams
): Map<string, <T>(work: () => T) => T> {
  let contexts = requestContexts.get(streams);
  if (!contexts) requestContexts.set(streams, (contexts = new Map()));
  return contexts;
}

const toldEnds = new WeakMap<Streams, Map<string, Set<string>>>();

/**
 * @internal The requests each tab (by connection id) was told the end of,
 * live or replayed: a request ends once on a socket.
 */
export function toldEndsIn(streams: Streams): Map<string, Set<string>> {
  let ends = toldEnds.get(streams);
  if (!ends) toldEnds.set(streams, (ends = new Map()));
  return ends;
}

/**
 * @internal Record that `tab` is told how `requestId` ended.
 *
 * @returns `false` when it was told before: the end is not sent again.
 */
export function tellEnd(
  streams: Streams,
  tab: string,
  requestId: string
): boolean {
  const all = toldEndsIn(streams);
  let told = all.get(tab);
  if (!told) all.set(tab, (told = new Set()));
  if (told.has(requestId)) return false;
  // The oldest goes: a tab asks again for its newest requests.
  if (told.size >= 256) {
    const oldest = told.values().next().value;
    if (oldest !== undefined) told.delete(oldest);
  }
  told.add(requestId);
  return true;
}

const endedDeliveries = new WeakMap<Streams, Set<string>>();

/**
 * @internal The requests whose current delivery has sent its end in this
 * isolate, while its run may still be finishing (the host's response hook,
 * the run's report). A request delivered again then is a new delivery: it
 * waits for that run, and runs.
 */
export function endedDeliveriesIn(streams: Streams): Set<string> {
  let ended = endedDeliveries.get(streams);
  if (!ended) endedDeliveries.set(streams, (ended = new Set()));
  // The oldest goes: a delivery is looked up while its run finishes.
  if (ended.size >= 1024) {
    const oldest = ended.values().next().value;
    if (oldest !== undefined) ended.delete(oldest);
  }
  return ended;
}

/** A request delivered again that waits for its earlier delivery's run. */
interface WaitingDelivery {
  /** Stopped, or its chat cleared, while it waited: it does not run. */
  stopped: boolean;
  /** What its run would have kept: the tab that sent it, its messages' ids. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** The lane of the chat it was sent to: a clear of another leaves it. */
  readonly lane?: string;
}

const waitingDeliveries = new WeakMap<Streams, Map<string, WaitingDelivery>>();

/**
 * @internal The requests delivered again that wait, in this isolate, for
 * their earlier delivery's run to be over before they run. A stop that
 * arrives meanwhile is for the waiting delivery: it is marked, and does not
 * run.
 */
export function waitingDeliveriesIn(
  streams: Streams
): Map<string, WaitingDelivery> {
  let waiting = waitingDeliveries.get(streams);
  if (!waiting) waitingDeliveries.set(streams, (waiting = new Map()));
  return waiting;
}

/**
 * @internal Forget that any tab was told how `requestId` ended: the request
 * was delivered again and runs again, and that delivery has an end of its
 * own.
 */
export function forgetToldEnd(streams: Streams, requestId: string): void {
  for (const told of toldEndsIn(streams).values()) told.delete(requestId);
}

/**
 * Chunks after which the turn waits on work a replay must not repeat,
 * written at once rather than batched: a tool's call and outcome, and the
 * end of a step (the model is called again after it).
 */
const TOOL_EVENTS: ReadonlySet<string> = new Set([
  "tool-input-available",
  "tool-approval-request",
  "tool-output-available",
  "tool-output-error",
  "tool-output-denied",
  "finish-step"
]);

/**
 * When a turn's chunks are written: every 10 chunks or 512 KB, in one row
 * write, into the stream's newest block while it stays under 256 KB. A
 * crash loses at most the 9 chunks still buffered, as the hosts do today.
 */
export const CHUNK_BATCH = {
  maxChunks: 10,
  maxBytes: 512_000,
  fillBlocks: true
} as const;

/** The calls asked in `chunks` with no answer after them, in order. */
function waitingCallsOf(chunks: readonly UIMessageChunk[]): string[] {
  const waiting: string[] = [];
  for (const chunk of chunks) {
    const id = (chunk as { toolCallId?: unknown }).toolCallId;
    if (typeof id !== "string") continue;
    if (chunk.type === "tool-input-available") waiting.push(id);
    if (
      chunk.type === "tool-output-available" ||
      chunk.type === "tool-output-error" ||
      chunk.type === "tool-output-denied"
    ) {
      const at = waiting.indexOf(id);
      if (at >= 0) waiting.splice(at, 1);
    }
  }
  return waiting;
}

/** The tool name of a tool part: its `toolName`, or its `tool-<name>` type. */
function toolNameOf(part: UIMessage["parts"][number]): string | undefined {
  const record = part as { toolName?: unknown; type?: unknown };
  if (typeof record.toolName === "string") return record.toolName;
  return typeof record.type === "string" && record.type.startsWith("tool-")
    ? record.type.slice(5)
    : undefined;
}

/** The run's checkpoint key holding the reply a continuation extends. */
const BASE_CHECKPOINT = "chat:base";
/** The run's checkpoint key counting the stream chunks recovery discarded. */
const DISCARDED_CHECKPOINT = "chat:discarded";
/**
 * The run's checkpoint key for its recovery incident: what the budget
 * counted so far (attempts, progress, interrupted attempts), read by the
 * next attempt that finds this one cut off.
 */
const INCIDENT_CHECKPOINT = "chat:incident";
/** The run's checkpoint key holding the app's latest `stash()` data. */
const STASH_CHECKPOINT = "chat:stash";

/**
 * Whether the turn of `step` ended because its recovery gave up: the budget
 * was spent, or the app chose not to continue. A host that reports such an
 * end differently from a failed reply asks here.
 *
 * @internal
 */
export function chatRecoveryGaveUp(step: TaskStep): boolean {
  const status =
    step.checkpoint.get<ChatRecoveryIncident>(INCIDENT_CHECKPOINT)?.status;
  return status === "exhausted" || status === "skipped";
}
/**
 * The run's checkpoint key for the failure that sent it to be tried again
 * (a provider's transient error, a stalled stream): its text, and how many
 * recovery attempts have ended that way.
 */
const FAILED_CHECKPOINT = "chat:failed";
/**
 * Names this object's instance among a turn's attempts, by its Tasks: a
 * reset makes a new instance, whose attempts count the old one's as
 * interrupted, even when the isolate lives on.
 */
const instanceIds = new WeakMap<Tasks, string>();

function instanceId(tasks: Tasks): string {
  let id = instanceIds.get(tasks);
  if (id === undefined) {
    id = crypto.randomUUID();
    instanceIds.set(tasks, id);
  }
  return id;
}

/**
 * @internal How long after a tool answer its continuation asks the model.
 * Stopped before that, the continuation is dropped, not ended.
 */
export const CONTINUATION_COALESCE_MS = 50;

/**
 * The least time between two writes of a turn's buffer when its model
 * pauses. A reply streamed a chunk every 50 ms then writes about as many
 * rows as the batches alone do, and a reset loses at most this much of what
 * a paused model had sent.
 */
const PAUSE_FLUSH_MS = 250;

/** The run's checkpoint key: its request context was stored. */
const CONTEXT_CHECKPOINT = "chat:context";

/** The run's checkpoint key holding the id of the reply it stored. */
const REPLY_CHECKPOINT = "chat:reply";
/**
 * The run's checkpoint key: whether the chat held its question's id when
 * the turn started, the question being a readonly connection's.
 */
const QUESTION_HELD_CHECKPOINT = "chat:question-held";
/** The run's checkpoint key for the id its reply takes when it brings none. */
const REPLY_ID_CHECKPOINT = "chat:reply-id";

/** The model's own error, sent as an `error` chunk in the stream. */
class InBandStreamError extends Error {}

/** A stream that sent nothing for the stall timeout. */
/**
 * Whether a failure is a stream that stalled: the definition's own
 * watchdog, or a host's (its error, or the cause of the error it threw).
 */
function isStall(error: unknown): boolean {
  return (
    error instanceof StreamStalledError ||
    error instanceof ChatStreamStalledError ||
    (error instanceof Error && error.cause instanceof ChatStreamStalledError)
  );
}

class StreamStalledError extends Error {
  constructor(readonly ms: number) {
    // The released text, which apps show and match on.
    super(
      `Chat stream stalled: no activity for ${ms}ms; the turn was aborted by the stall watchdog.`
    );
    this.name = "StreamStalledError";
  }
}

/**
 * `chunks` until `signal` aborts: then the model's stream is cancelled and
 * this one closes, so a model that ignores its signal cannot hold a stopped
 * turn open.
 */
function untilStopped(
  chunks: ReadableStream<UIMessageChunk>,
  signal: AbortSignal
): ReadableStream<UIMessageChunk> {
  const reader = chunks.getReader();
  let onAbort: (() => void) | undefined;
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      onAbort = () => {
        void reader.cancel(signal.reason).catch(() => {});
        try {
          controller.close();
        } catch {
          // Already closed or errored.
        }
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (signal.aborted) return;
        if (next.done) {
          signal.removeEventListener("abort", onAbort!);
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        if (signal.aborted) return;
        signal.removeEventListener("abort", onAbort!);
        controller.error(error);
      }
    },
    cancel(reason) {
      signal.removeEventListener("abort", onAbort!);
      return reader.cancel(reason);
    }
  });
}

/** `chunks`, erroring with a stall when nothing arrives for `ms`. */
function watchStall(
  chunks: ReadableStream<UIMessageChunk>,
  ms: number | undefined,
  /** Calls already running when the stream starts (approved, continued). */
  alreadyRunning: Iterable<string> = [],
  clientTools: ReadonlySet<string> = new Set()
): ReadableStream<UIMessageChunk> {
  if (!ms || ms <= 0) return chunks;
  const reader = chunks.getReader();
  // Tool calls asked and not answered yet: while one runs, the model is
  // silent by design, and only the model's silence is a stall.
  const running = new Set<string>(alreadyRunning);
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        if (running.size === 0) {
          timer = setTimeout(() => reject(new StreamStalledError(ms)), ms);
        }
      });
      try {
        const next = await Promise.race([reader.read(), stalled]);
        if (next.done) {
          controller.close();
          return;
        }
        const id = (next.value as { toolCallId?: unknown }).toolCallId;
        if (typeof id === "string") {
          // A client tool runs in the tab, after this stream: it holds
          // nothing off.
          if (
            next.value.type === "tool-input-available" &&
            !clientTools.has(
              String((next.value as { toolName?: unknown }).toolName)
            )
          ) {
            running.add(id);
          } else if (
            // Waiting for an approval is not running; a preliminary output
            // (a tool's progress) is not its end.
            next.value.type === "tool-approval-request" ||
            (next.value.type === "tool-output-available" &&
              (next.value as { preliminary?: unknown }).preliminary !== true) ||
            next.value.type === "tool-output-error" ||
            next.value.type === "tool-output-denied"
          ) {
            running.delete(id);
          }
        }
        controller.enqueue(next.value);
      } catch (error) {
        void reader.cancel(error).catch(() => {});
        controller.error(error);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}

/** How a chat turn ended. */
export type ChatTurnResult = {
  readonly requestId: string;
  readonly status: "completed" | "error" | "aborted" | "skipped";
  /** The stored reply's id, when one was stored. */
  readonly messageId?: string;
  readonly error?: string;
  /** Why a "continue the last turn" was skipped. */
  readonly reason?: "nothing-to-continue" | "awaiting-client";
  /**
   * Recovery gave the turn up (the budget was spent, the app chose not to
   * continue, or its recovery hook threw): an `error` end that is the
   * turn's only one, whether or not a reply was kept.
   */
  readonly gaveUp?: true;
};

/** The input of a chat-turn run. */
export interface ChatTurnInput {
  /** `"continue"`: extend the last assistant message instead of answering. */
  readonly mode?: "continue";
  /** The session the turn is in, when one definition serves many. */
  readonly session?: string;
  readonly trigger: ChatModelCall["trigger"];
  readonly questionId?: string;
  readonly clientTools?: readonly ClientToolSchema[];
  readonly body?: Readonly<Record<string, unknown>>;
  /**
   * The messages the request brings that the transcript does not hold yet.
   * The turn stores them when it starts, so a question queued behind a
   * reply follows that reply.
   */
  readonly messages?: readonly UIMessage[];
  /** For a tool answer: the reply holding the answered call, to continue. */
  /**
   * @internal Whether the list the request brought ended at its question
   * (`false`: messages follow it there, the replies the tab still shows).
   * A question sent again with what followed it taken off starts a new
   * branch under it; one sent with the whole list is answered at the end.
   */
  readonly questionIsLast?: boolean;
  /**
   * @internal The question was stored before and the request brings it
   * again with its text changed, on a host where an edit answers the
   * question anew: its reply starts a new branch under it.
   */
  readonly questionEdited?: boolean;
  readonly replyId?: string;
  /**
   * @internal The ids of `messages` a readonly connection brought (its own,
   * or carried from a waiting turn this one replaced): the turn stores each
   * only under an id the chat does not hold then, and rewrites no stored
   * message from it. Kept beside the messages it names, so it is no larger
   * than they are.
   */
  readonly addOnly?: readonly string[];
  /** A host turn that stores its tools and body as the request context. */
  readonly storeContext?: true;
}

/**
 * @internal The progress credits a host gave turn `requestId` (run
 * metadata `chat.progressCredit`): an agent-tool child the turn waits on
 * streamed, which counts as the turn's progress, as released.
 */
export function progressCreditOf(deps: ChatDeps, requestId: string): number {
  const credit = (
    deps.tasks.peek(requestId)?.metadata?.chat as
      | { progressCredit?: unknown }
      | undefined
  )?.progressCredit;
  return typeof credit === "number" ? credit : 0;
}

/** The stream id a turn's reply is written under. */
export function chatTurnStreamId(requestId: string): string {
  return `chat-turn:${requestId}`;
}

/** The chunks a stream holds now, without waiting for more. */
async function storedChunks(
  streams: Streams,
  streamId: string
): Promise<UIMessageChunk[]> {
  const chunks: UIMessageChunk[] = [];
  // What this isolate buffered is written first.
  streams.__DO_NOT_USE_WILL_BREAK__sync().flush(streamId);
  const stop = new AbortController();
  try {
    for await (const batch of streams.readBatches(streamId, {
      signal: stop.signal,
      onUpToDate: () => stop.abort()
    })) {
      for (const item of batch) {
        chunks.push(item.chunk as unknown as UIMessageChunk);
      }
      if (stop.signal.aborted) break;
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  }
  return chunks;
}

/** Metadata keys the UI message reader does not merge. */
const READER_SKIPPED_METADATA_KEYS = ["constructor", "prototype", "__proto__"];

/** The message a list of chunks builds, continuing `message` when given. */
async function messageOf(
  chunks: ReadableStream<UIMessageChunk>,
  message?: UIMessage
): Promise<UIMessage | undefined> {
  let last = message;
  let failure: { error: unknown } | undefined;
  const descriptors = new Map<string, unknown>();
  // The reader leaves out a metadata key named `constructor`, `prototype`
  // or `__proto__` when it merges a chunk's metadata into the message's.
  // They are an app's keys like any other: kept here, last value wins.
  const shadowing = new Map<string, unknown>();
  // A stream error (and an in-band error chunk) ends the read, and is
  // rethrown here: the caller decides whether the turn recovers.
  const joiner = deltaJoiner();
  const stream = chunks.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        if (chunk.type === "error") {
          failure ??= { error: new InBandStreamError(chunk.errorText) };
        }
        const metadata = (chunk as { messageMetadata?: unknown })
          .messageMetadata;
        if (metadata !== null && typeof metadata === "object") {
          for (const key of READER_SKIPPED_METADATA_KEYS) {
            if (Object.hasOwn(metadata, key)) {
              shadowing.set(key, (metadata as Record<string, unknown>)[key]);
            }
          }
        }
        if (chunk.type === "tool-approval-request") {
          const descriptor = (chunk as { approvalDescriptor?: unknown })
            .approvalDescriptor;
          if (descriptor !== undefined) {
            descriptors.set(chunk.toolCallId, descriptor);
          }
        }
        // Only the last snapshot is read, and the reader copies the whole
        // message for each chunk: a run of one part's deltas goes in as
        // one delta, so building a reply costs its size once.
        for (const out of joiner.push(chunk)) controller.enqueue(out);
      },
      flush(controller) {
        for (const out of joiner.end()) controller.enqueue(out);
      }
    })
  );
  // The reader keeps an approval request's id only: what the host said of
  // the call (`approvalDescriptor`) is put on the stored call here.
  const described = (snapshot: UIMessage): UIMessage => {
    if (
      shadowing.size > 0 &&
      snapshot.metadata !== null &&
      typeof snapshot.metadata === "object"
    ) {
      for (const [key, value] of shadowing) {
        Object.defineProperty(snapshot.metadata, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
    }
    if (descriptors.size === 0) return snapshot;
    for (const part of snapshot.parts) {
      const call = part as {
        toolCallId?: unknown;
        approval?: { descriptor?: unknown };
      };
      if (
        typeof call.toolCallId === "string" &&
        call.approval &&
        call.approval.descriptor === undefined &&
        descriptors.has(call.toolCallId)
      ) {
        call.approval.descriptor = descriptors.get(call.toolCallId);
      }
    }
    return snapshot;
  };
  try {
    for await (const snapshot of readUIMessageStream({
      stream,
      ...(message && { message }),
      terminateOnError: true,
      onError: (error) => {
        failure ??= { error };
      }
    })) {
      last = described(snapshot);
    }
  } catch (error) {
    // The reader throws the error chunk's text as its own error: the
    // model's error is the one kept.
    throw failure?.error ?? error;
  }
  if (failure) throw failure.error;
  return last;
}

/** A tool part whose call the interruption cut off before its output. */
function isCutOffTool(part: UIMessage["parts"][number]): boolean {
  const type = (part as { type?: unknown }).type;
  const state = (part as { state?: unknown }).state;
  return (
    typeof type === "string" &&
    (type.startsWith("tool-") || type === "dynamic-tool") &&
    (state === "input-streaming" ||
      state === "input-available" ||
      // Only progress, no result: the tool had not finished.
      (state === "output-available" &&
        (part as { preliminary?: unknown }).preliminary === true) ||
      // Approved: it ran, or was about to, in the turn that was cut off.
      (state === "approval-responded" &&
        (part as { approval?: { approved?: unknown } }).approval?.approved ===
          true))
  );
}

/**
 * Settle each tool part the interruption cut off: through the host's hook,
 * or reported to the model as interrupted.
 */
export function repairCutOffTools(
  message: UIMessage,
  hooks: ChatHooks | undefined,
  clientTools: readonly ClientToolSchema[]
): UIMessage {
  const answeredByClient = new Set(clientTools.map((tool) => tool.name));
  return {
    ...message,
    parts: message.parts.flatMap((part) => {
      // Text or reasoning the cut left mid-stream is finished as it is.
      if (
        (part.type === "text" || part.type === "reasoning") &&
        (part as { state?: unknown }).state === "streaming"
      ) {
        return { ...part, state: "done" } as typeof part;
      }
      if (!isCutOffTool(part)) return part;
      // A client tool call with its whole input waits for the tab's answer;
      // one cut off mid-input can never be answered, so it is settled.
      const name = toolNameOf(part);
      if (
        name !== undefined &&
        answeredByClient.has(name) &&
        // An approved client tool waits for the tab's result too.
        ((part as { state?: unknown }).state === "input-available" ||
          (part as { state?: unknown }).state === "approval-responded")
      ) {
        return part;
      }
      const toolPart = part as InterruptedToolPart;
      const own = hooks?.repairInterruptedToolPart?.(toolPart);
      // The host drops the call: it is not part of the reply kept.
      if (own === null) return [];
      return (
        own ??
        toolPartAsError(
          toolPart,
          "The tool call was interrupted before it finished."
        )
      );
    })
  };
}

/**
 * The chunks a reply's stream holds before the model is asked: its start,
 * the error that ended it, metadata, and what the approved tools gave. A
 * stream of only these did not reach the model.
 */
const CONTROL_CHUNKS = new Set<string>([
  "start",
  "error",
  "message-metadata",
  // What an approved tool gave, before the model was asked.
  "tool-output-available",
  "tool-output-error",
  "tool-output-denied"
]);

/**
 * The reply with each approved call that has no result reported to the
 * model as interrupted: the tool may have run. A call the tab runs waits
 * for the tab's result. The same message when it holds none.
 */
function settleApprovedCalls(
  message: UIMessage,
  clientTools: readonly ClientToolSchema[]
): UIMessage {
  const answeredByClient = new Set(clientTools.map((tool) => tool.name));
  let changed = false;
  const parts = message.parts.map((part) => {
    const name = toolNameOf(part);
    if (
      (part as { state?: unknown }).state !== "approval-responded" ||
      !isCutOffTool(part) ||
      (name !== undefined && answeredByClient.has(name))
    ) {
      return part;
    }
    changed = true;
    return {
      ...part,
      state: "output-error",
      errorText: INTERRUPTED_TOOL_ERROR_TEXT.interrupted
    } as typeof part;
  });
  return changed ? { ...message, parts } : message;
}

/** The reason a stop carries: Tasks' cancellation, an Error, or a string. */
function cancelReason(reason: unknown): string {
  if (reason instanceof TaskCancellation) return reason.reason ?? "";
  if (reason instanceof Error) return reason.message;
  return String(reason);
}

/**
 * @internal Says, by returning the reply's id, that the stored stream of the
 * turn `requestId` is still open and holds the tool call `toolCallId` with
 * no answer to it (`"result"`) or its approval request (`"approval"`): the
 * reply of
 * a turn whose attempt was cut (a stall, a reset) exists only there until
 * an attempt rebuilds it. What a recovery declined to keep is not looked at.
 */
export async function storedStreamAwaits(
  deps: ChatDeps,
  requestId: string,
  toolCallId: string,
  kind: "result" | "approval",
  /** The approval a decision names: one for another request is not this. */
  approvalId?: string
): Promise<{ replyId: string | undefined } | undefined> {
  const streamId = chatTurnStreamId(requestId);
  if ((await deps.streams.status(streamId))?.state !== "streaming") {
    return undefined;
  }
  const discarded =
    deps.tasks.checkpointOf<number>(requestId, DISCARDED_CHECKPOINT) ?? 0;
  // A reply the turn continues is the one its chunks go into.
  const base = deps.tasks.checkpointOf<{ id: string }>(
    requestId,
    BASE_CHECKPOINT
  );
  const chunks = (await storedChunks(deps.streams, streamId)).slice(discarded);
  const of = (chunk: UIMessageChunk) =>
    (chunk as { toolCallId?: unknown }).toolCallId === toolCallId;
  const answered = chunks.some(
    (chunk) =>
      of(chunk) &&
      ((chunk.type === "tool-output-available" &&
        (chunk as { preliminary?: unknown }).preliminary !== true) ||
        chunk.type === "tool-output-error" ||
        chunk.type === "tool-output-denied")
  );
  if (answered) return undefined;
  if (
    !chunks.some(
      (chunk) =>
        of(chunk) &&
        chunk.type ===
          (kind === "result"
            ? "tool-input-available"
            : "tool-approval-request") &&
        (kind === "result" ||
          approvalId === undefined ||
          (chunk as { approvalId?: unknown }).approvalId === approvalId)
    )
  ) {
    return undefined;
  }
  const start = chunks.find((chunk) => chunk.type === "start");
  return {
    replyId:
      base?.id ?? (start as { messageId?: string } | undefined)?.messageId
  };
}

/**
 * @internal Put a tab's answer to a tool call into the stored stream of the
 * turn `requestId`, which no attempt is writing: the attempt that recovers
 * the turn rebuilds its reply with the answer.
 */
export async function answerInStoredStream(
  deps: ChatDeps,
  requestId: string,
  answer: Extract<
    UIMessageChunk,
    { type: "tool-output-available" | "tool-output-error" }
  >
): Promise<void> {
  const writer = await deps.streams.open(chatTurnStreamId(requestId), {
    tag: requestId
  });
  writer.append(answer as never);
}

/**
 * @internal A turn waiting out its retry backoff, read before a cancel or a
 * clear: its handler does not run again, so whoever ends it settles its
 * stream. A stop keeps what it streamed as a stored reply, as a stop while
 * streaming does (`keep`, before the run ends, so the reply is stored in
 * its place before the next turn stores its question); a clear keeps
 * nothing. `undefined` for any other turn.
 */
export function retryingTurn(
  deps: ChatDeps,
  requestId: string
):
  | {
      keep(): Promise<string | undefined>;
      settle(keep: boolean): Promise<void>;
    }
  | undefined {
  const record = deps.tasks.peek(requestId);
  if (record?.status !== "pending" || record.waitReason !== "retry") {
    return undefined;
  }
  return unfinishedStream(deps, requestId);
}

/**
 * @internal The turn `requestId` when a reset cut its attempt and none of
 * its attempts runs in this isolate yet (it waits to be woken): cancelled
 * now, its handler never runs again to say how it ended.
 */
export function interruptedTurn(
  deps: ChatDeps,
  requestId: string
):
  | {
      keep(): Promise<string | undefined>;
      settle(keep: boolean): Promise<void>;
    }
  | undefined {
  if (deps.tasks.peek(requestId)?.status !== "running") return undefined;
  for (const turn of runningTurnsOf(deps.streams).values()) {
    if (turn.requestId === requestId) return undefined;
  }
  return unfinishedStream(deps, requestId);
}

/**
 * The stream of a turn whose handler will not run again: keep what it holds
 * as the turn's stored reply, and close it.
 */
function unfinishedStream(
  deps: ChatDeps,
  requestId: string
): {
  keep(): Promise<string | undefined>;
  settle(keep: boolean): Promise<void>;
} {
  const base = deps.tasks.checkpointOf<{ id: string; parts: number }>(
    requestId,
    BASE_CHECKPOINT
  );
  const discarded =
    deps.tasks.checkpointOf<number>(requestId, DISCARDED_CHECKPOINT) ?? 0;
  const input = deps.tasks.inputOf<ChatTurnInput>(requestId);
  const streamId = chatTurnStreamId(requestId);
  const session = deps.sessions.session(input?.session ?? deps.session ?? "");
  // A turn whose stream a reader replays after it ended (an agent-tool
  // run's parent, run metadata `chat.keepStream`) keeps it. Read now: the
  // run's record may be gone once it is cancelled.
  const keepStream =
    (
      deps.tasks.peek(requestId)?.metadata?.chat as
        | { keepStream?: unknown }
        | undefined
    )?.keepStream === true;
  // What a recovery declined to keep stays out of that reader's replay:
  // the run's end clears its checkpoints, the count among them, so it is
  // kept with the run now.
  if (keepStream && discarded > 0) {
    deps.tasks.patchMetadata(requestId, "agentTool", { discarded });
  }
  // What the turn streamed, as its stored reply.
  // The id of the reply it stored, if it stored one.
  const keep = async (): Promise<string | undefined> => {
    if ((await deps.streams.status(streamId))?.state !== "streaming") {
      return undefined;
    }
    const stored = (await storedChunks(deps.streams, streamId))
      .slice(discarded)
      .filter((chunk) => chunk.type !== "error");
    const baseMessage = base
      ? ((await session.getMessage(base.id)) as unknown as UIMessage | null)
      : null;
    const built = await messageOf(
      new ReadableStream({
        start(controller) {
          for (const chunk of stored) controller.enqueue(chunk);
          controller.close();
        }
      }),
      baseMessage && base
        ? { ...baseMessage, parts: baseMessage.parts.slice(0, base.parts) }
        : undefined
    ).catch(() => undefined);
    if (!built || built.parts.length === 0) return undefined;
    // Stored as the turn would have stored it: through the host's rule
    // for what a reply keeps.
    const kept = deps.sanitizeForPersistence?.(built) ?? built;
    // The rule may leave nothing of it: then nothing is stored, as for a
    // reply the turn itself stores.
    if (kept.parts.length === 0) return undefined;
    await session.upsertMessage(
      repairCutOffTools(kept, undefined, input?.clientTools ?? []) as never,
      input?.trigger === "regenerate-message" && input.questionId !== undefined
        ? { parentId: input.questionId }
        : {}
    );
    return kept.id;
  };
  return {
    keep,
    async settle(kept) {
      if ((await deps.streams.status(streamId))?.state !== "streaming") return;
      if (kept) await keep();
      const out = await deps.streams.open(streamId, { tag: requestId });
      out.close({ discard: !keepStream });
    }
  };
}

/**
 * @internal The alarm's memory-limit breaker sealed the run of turn
 * `requestId` (Tasks calls this before it fails the run): its handler does
 * not run again, so the turn is given up here as a spent budget gives one
 * up. What it streamed is kept, the app's `onExhausted` hears
 * `out_of_memory`, every tab gets the terminal message, and the host hears
 * of the end once.
 */
export async function giveUpSealedTurn(
  deps: ChatDeps,
  host: ChatHost,
  requestId: string
): Promise<void> {
  const record = deps.tasks.peek(requestId);
  if (record?.status !== "pending" && record?.status !== "running") return;
  const recovery = host.options?.recovery;
  const budget = resolveChatRecoveryConfig(
    recovery === false ? undefined : recovery
  );
  // Keeping the reply reads its stream: if that fails here, the end is
  // still said.
  let kept: string | undefined;
  const stream = unfinishedStream(deps, requestId);
  try {
    kept = await stream.keep();
    await stream.settle(false);
  } catch (error) {
    console.error("[agents/chat] a sealed turn's reply was not kept", error);
  }
  const exhausted = {
    incidentId: requestId,
    requestId,
    recoveryRootRequestId: requestId,
    attempt: record.attempt,
    maxAttempts: recovery === false ? 1 : budget.maxAttempts,
    recoveryKind:
      kept !== undefined ? ("continue" as const) : ("retry" as const),
    streamId: chatTurnStreamId(requestId),
    createdAt: record.createdAt,
    partialText: "",
    partialParts: [],
    reason: "out_of_memory" as const,
    terminalMessage: budget.terminalMessage
  };
  deps.emit?.("chat:recovery:exhausted", exhausted);
  try {
    await budget.onExhausted?.(exhausted);
  } catch (error) {
    console.error("[agents/chat] chatRecovery onExhausted hook threw", error);
  }
  const messageIds = messageIdsOf(record.metadata);
  const frame = {
    type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
    id: requestId,
    body: budget.terminalMessage,
    done: true,
    error: true,
    outcome: "error",
    ...(messageIds && { messageIds })
  };
  recordRecentChatTerminal(deps.kv, frame);
  const text = frameText(frame);
  const sockets = deps.webSockets;
  if (text !== undefined && sockets) {
    // A request ends once on a socket.
    const without = toldBefore(deps.streams, sockets, requestId);
    if (sockets.broadcast) sockets.broadcast(text, without);
    else {
      for (const connection of sockets.getConnections()) {
        if (!without.includes(connection.id)) sendIfOpen(connection, text);
      }
    }
  }
  await host.hooks?.onResponse?.({
    requestId,
    status: "error",
    error: budget.terminalMessage,
    gaveUp: true,
    ...(kept !== undefined && { messageId: kept })
  });
}

/**
 * `chunks`, with the start of a text or reasoning part a model's deltas came
 * without (some send `text-delta` alone, or with no id) put in front of its
 * first delta, as the hosts' message builder accepted them.
 */
function withPartStarts(
  chunks: ReadableStream<UIMessageChunk>,
  requestId: string
): ReadableStream<UIMessageChunk> {
  const open = new Set<string>();
  return chunks.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        const kind =
          chunk.type === "text-start" ||
          chunk.type === "text-delta" ||
          chunk.type === "text-end"
            ? "text"
            : chunk.type === "reasoning-start" ||
                chunk.type === "reasoning-delta" ||
                chunk.type === "reasoning-end"
              ? "reasoning"
              : undefined;
        if (kind === undefined) {
          controller.enqueue(chunk);
          return;
        }
        const given = (chunk as { id?: unknown }).id;
        const id = typeof given === "string" ? given : `${requestId}-${kind}`;
        const key = `${kind}:${id}`;
        const next = (
          given === id ? chunk : { ...chunk, id }
        ) as UIMessageChunk;
        if (chunk.type === `${kind}-start`) open.add(key);
        else if (!open.has(key)) {
          if (chunk.type === `${kind}-end`) return;
          open.add(key);
          controller.enqueue({ type: `${kind}-start`, id } as UIMessageChunk);
        }
        if (chunk.type === `${kind}-end`) open.delete(key);
        controller.enqueue(next);
      }
    })
  );
}

/** Read what `respond` returned as UI message chunks. */
function chunksOf(
  source: ChatModelStream,
  requestId: string
): ReadableStream<UIMessageChunk> {
  if (source instanceof ReadableStream) return source;
  if ("toUIMessageStream" in source) return source.toUIMessageStream();
  // A `text/event-stream` body is a UI message stream; any other body is
  // plain text, one text part.
  const response =
    source instanceof Response && source.body
      ? responseSource(source, source.body, requestId)
      : undefined;
  const iterable: AsyncIterable<UIMessageChunk> = response
    ? (response.chunks as AsyncIterable<UIMessageChunk>)
    : source instanceof Response
      ? (async function* () {})()
      : source;
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      // A body read that is waiting holds the generator: the body itself is
      // cancelled, which ends that read.
      response?.cancel?.();
      await iterator.return?.();
    }
  });
}

/** The turn whose `respond` the caller runs inside, by request id. */
const runningTurn = new AsyncLocalStorage<string>();

/**
 * Run `fn` as part of the turn of `step`: `runningChatTurn()` names it, and
 * the app's `stash()` keeps its data in the run's checkpoint, for the
 * recovery of an attempt that is cut off. Data that cannot be kept is
 * skipped, and never fails the turn.
 */
function inTurn<T>(requestId: string, step: TaskStep, fn: () => T): T {
  return runningTurn.run(requestId, () =>
    withFiberStash(
      {
        id: requestId,
        signal: step.signal,
        stash: (data) => {
          try {
            // SAFETY: stash data is JSON, as it always was; the write throws
            // on anything else. `stash(undefined)` clears it.
            step.checkpoint.set(STASH_CHECKPOINT, (data ?? null) as TaskJson);
          } catch (error) {
            console.warn("[chat] turn stash data not kept:", error);
          }
        }
      },
      fn
    )
  );
}

/**
 * `chunks`, read inside the turn's context: a host that produces its reply
 * as it is read (its hooks and tools run then) runs that code there too.
 */
function insideTurn(
  requestId: string,
  step: TaskStep,
  chunks: ReadableStream<UIMessageChunk>
): ReadableStream<UIMessageChunk> {
  const reader = chunks.getReader();
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      const next = await inTurn(requestId, step, () => reader.read());
      if (!next.done) return controller.enqueue(next.value);
      // Read to its end: the host's stream is not left locked.
      reader.releaseLock();
      controller.close();
    },
    cancel: (reason) => inTurn(requestId, step, () => reader.cancel(reason))
  });
}

/**
 * The request id of the chat turn the caller runs inside: set while the
 * turn definition calls the host's `respond`, and seen by everything that
 * call starts. `undefined` anywhere else. A host uses it to refuse what
 * would wait on the turn from inside it.
 *
 * @internal
 */
export function runningChatTurn(): string | undefined {
  return runningTurn.getStore();
}

/**
 * The one chat-turn task handler. The host registers it on its Tasks under
 * the name it chooses, and starts runs on the lane it chooses. A run builds
 * its model call from its input and the session's transcript, calls the
 * host's `respond`, writes every chunk to the run's stream and stores the
 * reply in the session.
 *
 * @param options.name - The definition's name, for the host's own records.
 */
export function chatTurnDefinition(
  deps: ChatDeps,
  host: ChatHost,
  options: { name?: string } = {}
): (
  input: unknown,
  step: TaskStep
) => Promise<ChatTurnResult | TaskSettlement> {
  const run = async (
    input: unknown,
    step: TaskStep
  ): Promise<ChatTurnResult | TaskSettlement> => {
    const given = (input ?? {}) as ChatTurnInput;
    const requestId = step.id;
    const sessionId = given.session ?? deps.session ?? "";
    const session = deps.sessions.session(sessionId);
    // The run's metadata, read once: what the turn takes from it (was it
    // stopped before it started, the tab that asked, the request's
    // messages, whether its stream is kept) is set before the turn starts
    // and does not change while it runs.
    const metadata = deps.tasks.peek(requestId)?.metadata;
    // Whether this attempt has said how the turn's recovery ended.
    let recoveryOver = false;
    const publish: NonNullable<ChatDeps["emit"]> = (type, payload) => {
      if (
        type === "chat:recovery:completed" ||
        type === "chat:recovery:skipped" ||
        type === "chat:recovery:exhausted" ||
        type === "chat:recovery:failed"
      ) {
        recoveryOver = true;
        // A stop that cancelled this attempt may have said so already.
        const ends = recoveryEndsIn(deps.streams);
        if (ends.has(requestId)) return;
        ends.add(requestId);
      }
      deps.emit?.(type, payload);
    };
    const client =
      given.trigger === "submit-message" ||
      given.trigger === "regenerate-message";
    // What the turn's grouping spans say of it.
    const turnAttributes = {
      "cloudflare.agents.turn.request_id": requestId,
      ...(given.trigger !== undefined && {
        "cloudflare.agents.turn.trigger": given.trigger
      }),
      "cloudflare.agents.turn.admission": "queue"
    };
    // A regenerate a question sent after it overtook has nothing to answer:
    // it never runs, and leaves the stored tools and body alone.
    if (
      given.trigger === "regenerate-message" &&
      step.checkpoint.get(CONTEXT_CHECKPOINT) === undefined
    ) {
      // The newest question the chat held when the regenerate was sent
      // (`""`: none). A user message newer than it, that the regenerate did
      // not bring itself, overtook it. Found from the path's end: a few
      // messages, whatever the chat's length.
      const noted = (metadata?.chat as { question?: unknown } | undefined)
        ?.question;
      if (typeof noted === "string") {
        const own = new Set(
          (given.messages ?? []).map((message) => message.id)
        );
        const newest = own.has(noted)
          ? { reached: true }
          : await newestQuestion(session, noted === "" ? undefined : noted);
        // The newest user message on the path is not the noted one: it
        // overtook the regenerate unless it is OLDER than the noted one,
        // which happens when an earlier regenerate moved the chat onto
        // another branch (the noted question is then off the path). The
        // path that ends at the noted question holds every question older
        // than it: read only in this case.
        let overtaken = false;
        if (newest.id !== undefined && !own.has(newest.id)) {
          const older =
            noted === ""
              ? []
              : ((await session.getHistory({
                  leafId: noted
                })) as UIMessage[]);
          overtaken = !older.some((message) => message.id === newest.id);
        }
        if (overtaken) {
          const frame = {
            type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
            id: requestId,
            body: "",
            done: true,
            outcome: "skipped",
            ...(messageIdsOf(metadata) && {
              messageIds: messageIdsOf(metadata)
            })
          };
          const text = frameText(frame);
          if (deps.webSockets && text !== undefined) {
            const without = toldBefore(
              deps.streams,
              deps.webSockets,
              requestId
            );
            for (const connection of deps.webSockets.getConnections()) {
              if (!without.includes(connection.id)) {
                sendIfOpen(connection, text);
              }
            }
          }
          recordRecentChatTerminal(deps.kv, frame);
          const skipped = { requestId, status: "skipped" } as const;
          await host.hooks?.onResponse?.(skipped);
          return skipped;
        }
      }
    }
    // The request context, once per turn: a client's request (or a host
    // turn told to) stores its tools and body; a turn that brings none
    // runs with the stored ones, read now.
    // A turn stopped before it started never ran: it leaves the context.
    const stoppedEarly =
      (
        metadata?.[STOPPED_METADATA.key] as Record<string, unknown> | undefined
      )?.[STOPPED_METADATA.field] === true;
    // A host turn fills what it does not bring from the stored context
    // first (it stores the result when told to); a client's request runs
    // with exactly what it sent.
    let run = given;
    if (
      !client &&
      (given.clientTools === undefined || given.body === undefined)
    ) {
      const stored = await session.internal_config(CHAT_REQUEST_CONTEXT_KEY);
      if (stored) {
        const context = JSON.parse(stored) as Pick<
          ChatTurnInput,
          "clientTools" | "body"
        >;
        const clientTools = given.clientTools ?? context.clientTools;
        const body = given.body ?? context.body;
        run = {
          ...given,
          ...(clientTools !== undefined && { clientTools }),
          ...(body !== undefined && { body })
        };
      }
    }
    // A readonly connection's question under an id the chat held when the
    // turn started (the reply that was streaming, say) is not stored: the
    // turn answers at the end of the chat, after the questions carried
    // with it. Decided once: a later attempt finds the question stored.
    if (
      run.questionId !== undefined &&
      (run.messages ?? []).some((m) => m.id === run.questionId) &&
      isAddOnly(run, metadata, run.questionId)
    ) {
      const held =
        step.checkpoint.get<boolean>(QUESTION_HELD_CHECKPOINT) ??
        (await session.getMessage(run.questionId)) !== null;
      step.checkpoint.set(QUESTION_HELD_CHECKPOINT, held);
      if (held) {
        const { questionId: _held, ...unanchored } = run;
        run = unanchored;
      }
    }
    const storeContext = async () => {
      if (stoppedEarly || step.checkpoint.get(CONTEXT_CHECKPOINT) !== undefined)
        return;
      await session.internal_setConfig(
        CHAT_REQUEST_CONTEXT_KEY,
        // One past the row budget is not kept (a later server turn runs
        // without it), as the hosts do today.
        storableRequestContext(
          run.clientTools?.length || (run.body && Object.keys(run.body).length)
            ? JSON.stringify({
                ...(run.clientTools?.length && {
                  clientTools: run.clientTools
                }),
                ...(run.body && { body: run.body })
              })
            : null
        )
      );
      step.checkpoint.set(CONTEXT_CHECKPOINT, true);
    };
    // A client's request stores its context when it starts; a host turn
    // told to stores it once it is sure to run (a "continue" with nothing
    // to continue leaves it alone).
    if (client) await storeContext();
    const streamId = chatTurnStreamId(requestId);
    // Every tab sees the reply as it streams, and how it ended.
    const send = (fields: Record<string, unknown>) => {
      const frame = {
        type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
        id: requestId,
        ...fields
      };
      const sockets = deps.webSockets;
      // Nothing is serialized for a host no tab is connected to (#2724).
      const text =
        sockets && reachesATab(sockets) ? frameText(frame) : undefined;
      if (sockets && text !== undefined) {
        const offered = offeredIn(deps.streams);
        const replayed = replayedIn(deps.streams);
        // A tab offered this stream gets it from the ack's replay. One that
        // never acknowledged the offer is still told the model's error and
        // the end, as they are sent: it waits on the turn, and no replay
        // will bring them. It has then had the turn's end.
        const ends = fields.done === true || fields.error === true;
        const without: string[] = [];
        for (const [tab, id] of offered) {
          if (id !== requestId) continue;
          if (!ends || replayed.get(tab) === requestId) without.push(tab);
          else if (fields.done === true) {
            offered.delete(tab);
            replayed.set(tab, requestId);
          }
        }
        // A request ends once on a socket: a tab told its end already (its
        // stop was answered at once, or a replay brought it) is not told
        // again. A turn handed to recovery has not ended.
        if (fields.done === true && fields.outcome !== "recovering") {
          without.push(
            ...toldBefore(
              deps.streams,
              sockets,
              requestId,
              (connection) => !without.includes(connection.id)
            )
          );
        }
        if (sockets.broadcast) sockets.broadcast(text, without);
        else {
          for (const connection of sockets.getConnections()) {
            if (!without.includes(connection.id)) sendIfOpen(connection, text);
          }
        }
      }
      // An end is kept, after it is sent, for a tab that is away now: by a
      // host that has tabs (one without sockets has no reader for it).
      if (fields.done === true && sockets) {
        recordRecentChatTerminal(deps.kv, frame);
      }
      // The delivery has ended, whoever heard it: what the host still does
      // for it (its response hook, the run's report) comes after its end.
      if (fields.done === true && fields.outcome !== "recovering") {
        endedDeliveriesIn(deps.streams).add(requestId);
      }
    };
    // A regenerated reply is a new branch under its question.
    // So is the reply to a question a tab sent again with the replies after
    // it taken off (a truncated list): the stored replies stay on the
    // branch the transcript leaves.
    const resent =
      run.trigger === "submit-message" &&
      run.questionId !== undefined &&
      // Not carried to be stored, or carried because its text was edited.
      (run.questionEdited === true ||
        !(run.messages ?? []).some((m) => m.id === run.questionId)) &&
      // The tab's list ended at that question: with the messages after it
      // still in the list, nothing is taken off and the reply is added at
      // the end.
      run.questionIsLast !== false &&
      // Only compared: the id, without reading the message.
      (await session.internal_latestLeafId()) !== run.questionId &&
      (await session.getMessage(run.questionId)) !== null;
    const placement =
      (run.trigger === "regenerate-message" || resent) &&
      run.questionId !== undefined
        ? { parentId: run.questionId }
        : {};
    // Tabs that asked to resume before this turn streamed.
    const parked = parkedIn(deps.streams, sessionId);
    const offerStream = () => {
      if (parked.size === 0) return;
      const offered = offeredIn(deps.streams);
      const replayed = replayedIn(deps.streams);
      // A tab waiting for the continuation of another reply (the chat moved
      // past it, or it was stopped) learns it is not coming: this stream
      // is not the one it waits for.
      const elsewhere = new Map(
        [...parked].filter(
          ([, tab]) => tab.batch !== undefined && tab.batch !== partial?.id
        )
      );
      for (const id of elsewhere.keys()) parked.delete(id);
      releaseParked(elsewhere, { type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE });
      for (const [id, tab] of parked) {
        // A tab that has this stream's offer, or its replay, is not
        // offered it again: it waits for nothing more.
        if (offered.get(id) === requestId || replayed.get(id) === requestId) {
          parked.delete(id);
          continue;
        }
        if (tab.asked) offered.set(id, requestId);
        // A tab parked by its own answer is not held back: it gets the
        // turn live from here, its end included, so the acknowledgement of
        // this offer has nothing to replay, whenever it comes.
        else replayed.set(id, requestId);
      }
      releaseParked(parked, {
        type: CHAT_MESSAGE_TYPES.STREAM_RESUMING,
        id: requestId
      });
    };
    // The reply this turn stored, when it stored one.
    let finalReply: UIMessage | undefined;
    // The transcript the turn read (repaired), once it read it.
    let turnTranscript: UIMessage[] | undefined;
    // The turn ended with an error and changed a stored message as it did
    // (an approved call stored as interrupted): the tabs get the list.
    let changedAtEnd = false;
    // The held messages' trust when this attempt read its transcript, and
    // the mark it left: the attempt trusts them again at its end only when
    // nothing else touched the chat since (see `heldTrustIn`).
    let heldAtStart: { trusted: boolean; epoch: number } | undefined;
    /** What the tabs are told of a failed model call: the host's say. */
    const failureText = (error: unknown, inBand: boolean): string => {
      const own = error instanceof Error ? error.message : String(error);
      try {
        return host.hooks?.errorText?.(error, { requestId, inBand }) ?? own;
      } catch (hookError) {
        console.error("[chat] errorText hook threw", hookError);
        return own;
      }
    };
    const report = async (
      result: ChatTurnResult,
      /** The model's own error chunk ended it: sent as an error frame. */
      inBand = false,
      /**
       * A host's "continue the last turn" that found nothing to continue:
       * no tab asked for it and none saw it start, so none is sent its end.
       */
      unseen = false,
      /**
       * What the request's end frame says, when not the result's status: a
       * clear that reaches a streaming reply ends its request `aborted`
       * for the tabs, as a stop does and as releases said.
       */
      frameOutcome: ChatTurnResult["status"] = result.status,
      /**
       * The error text the tabs are told, when not the result's: a model
       * failure's, as the host words it (`failureText`).
       */
      shown: string | undefined = result.error
    ) => {
      host.hooks?.callEnded?.({
        requestId,
        status: result.status,
        ...(result.error !== undefined && { error: result.error })
      });
      // A settled turn is not recovered: what it stashed for that goes.
      if (step.checkpoint.get(STASH_CHECKPOINT) != null) {
        step.checkpoint.set(STASH_CHECKPOINT, null);
      }
      // The held messages stand in for the stored chat again only after a
      // turn that ended cleanly with nothing else touching the chat: it
      // read the stored chat or a trusted list, and the list now holds
      // that and what the turn itself stored.
      if (heldAtStart !== undefined) {
        const trust = heldTrustIn(deps.streams);
        trust.trusted =
          trust.epoch === heldAtStart.epoch &&
          result.status === "completed" &&
          step.attempt === 1 &&
          finalReply !== undefined &&
          !hasOpenToolCall(finalReply);
      }
      // A turn that was being recovered ends its recovery with it, however
      // it ends (the hosts' recovering status reads this). A path that has
      // said so already is not repeated: this is for the others. A reply
      // that now waits on the client is one: the client's answer starts a
      // turn of its own.
      if (
        !recoveryOver &&
        (step.checkpoint.get(INCIDENT_CHECKPOINT) !== undefined ||
          step.checkpoint.get(FAILED_CHECKPOINT) !== undefined)
      ) {
        // What the recovery was of (a reply to continue, a question to
        // answer again), as the released events said. A turn tried again
        // after it failed before it streamed has no incident: its question
        // is answered again.
        const recoveryKind =
          step.checkpoint.get<ChatRecoveryIncident>(INCIDENT_CHECKPOINT)
            ?.recoveryKind ?? "retry";
        const ended = { incidentId: requestId, requestId, recoveryKind };
        if (result.status === "completed") {
          publish("chat:recovery:completed", ended);
        } else if (result.status === "error") {
          publish("chat:recovery:failed", ended);
        } else {
          const reason =
            result.reason === "awaiting-client"
              ? "awaiting_client_interaction"
              : !step.signal.aborted
                ? undefined
                : cancelReason(step.signal.reason) === CHAT_CLEARED
                  ? "cleared"
                  : "user_cancelled";
          publish("chat:recovery:skipped", {
            ...ended,
            ...(reason !== undefined && { reason })
          });
        }
      }
      // A stored reply that waits on no call has no batch left to continue.
      if (
        result.messageId !== undefined &&
        finalReply !== undefined &&
        !finalReply.parts.some((part) => {
          const state = (part as { state?: unknown }).state;
          return state === "input-available" || state === "approval-requested";
        })
      ) {
        continueRequestsOf(deps).delete(result.messageId);
      }
      // A tab still waiting learns there is no stream to resume.
      if (parked.size > 0) {
        releaseParked(parked, { type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE });
      }
      // A continuation's end says so, as its other frames do; a client
      // request's end names the messages it came from.
      const continuation =
        run.trigger === "tool-answer" || run.mode === "continue";
      const messageIds = messageIdsOf(metadata);
      // The tabs get the stored transcript with the reply: before the end
      // frame for a reply that finished (the other tabs; the one that asked
      // read it from the stream), after it for a stop, so what the stream
      // showed and the transcript did not keep is dropped, not merged with
      // the stream a tab still reads.
      const origin = (metadata?.chat as { origin?: unknown } | undefined)
        ?.origin;
      const sendTranscript = async (exceptOrigin: boolean) => {
        const sockets = deps.webSockets;
        if (!sockets || !hasConnection(sockets)) return;
        // The transcript the turn read, with its stored reply: read again
        // only when the turn ended before it read one.
        const history = turnTranscript
          ? finalReply
            ? [
                ...turnTranscript.filter((m) => m.id !== finalReply?.id),
                finalReply
              ]
            : turnTranscript
          : deps.transcript
            ? [...(await deps.transcript(false))]
            : ((await session.getHistory()) as UIMessage[]);
        // With the messages the waiting requests hold, named as queued.
        const text = frameText({
          type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
          ...(options.name
            ? chatClientView(
                deps.tasks,
                options.name,
                sessionId,
                history,
                deps.session ?? ""
              )
            : { messages: history })
        } as { type: string });
        if (text === undefined) return;
        for (const connection of sockets.getConnections()) {
          if (exceptOrigin && connection.id === origin) continue;
          sendIfOpen(connection, text);
        }
      };
      // A recovered reply is sent to the tab that asked too: what the chat
      // stored (repaired parts, sanitised, or not kept) need not be what the
      // tab put together from the attempts' streams. It goes after the end
      // frame, as a stop's does: a tab still reading the stream keeps what
      // it drew over a transcript.
      const recovered =
        step.attempt > 1 ||
        step.checkpoint.get(FAILED_CHECKPOINT) !== undefined;
      const transcriptAfterEnd =
        result.status === "aborted" ||
        (recovered && result.messageId !== undefined) ||
        changedAtEnd;
      if (result.messageId !== undefined && !transcriptAfterEnd) {
        // A continuation's tab gets it too: it answered, it did not send
        // the reply's question.
        await sendTranscript(
          client && host.options?.transcriptToOrigin !== true
        );
      }
      if (inBand && shown !== undefined) {
        send({
          body: shown,
          done: false,
          error: true,
          ...(continuation && { continuation: true })
        });
      }
      if (unseen) {
        // No frame: nothing ran.
      } else if (result.status !== "completed" && result.status !== "skipped") {
        // One error frame per failed reply: the model's own error was it.
        send({
          body: inBand ? "" : (shown ?? ""),
          done: true,
          error: result.status === "error" && !inBand,
          outcome: result.status,
          ...(continuation && { continuation: true }),
          ...(messageIds && { messageIds })
        });
      } else {
        send({
          body: "",
          done: true,
          outcome: frameOutcome,
          ...(continuation && { continuation: true }),
          ...(messageIds && { messageIds })
        });
      }
      // A tab away when the model's own error ended it learns that error:
      // the end is kept with it (the live end frame does not repeat it).
      if (inBand && shown !== undefined) {
        recordRecentChatTerminal(deps.kv, {
          id: requestId,
          done: true,
          error: true,
          body: shown,
          outcome: result.status,
          ...(continuation && { continuation: true }),
          ...(messageIds && { messageIds })
        });
      }
      if (transcriptAfterEnd) await sendTranscript(false);
      await host.hooks?.onResponse?.(result);
      return result;
    };
    /**
     * The cutover: the reply is stored, the stream settled and its rows
     * dropped, and the run marked as having stored it, in one transaction,
     * so a crash leaves the live stream or the stored reply, never neither,
     * and a replay after it does not answer again.
     */
    const storeReply = (
      out: StreamWriter,
      message: UIMessage | undefined
    ): Promise<string | undefined> =>
      spanned(deps, "persist_chat_result", "turn", turnAttributes, () =>
        storeReplyNow(out, message)
      );
    const storeReplyNow = async (
      out: StreamWriter,
      message: UIMessage | undefined
    ): Promise<string | undefined> => {
      const stored =
        message && (host.hooks?.sanitizeForPersistence?.(message) ?? message);
      if (!stored || stored.parts.length === 0) {
        out.close({ discard: true });
        return undefined;
      }
      finalReply = stored;
      const sync = session.__DO_NOT_USE_WILL_BREAK__sync();
      let after: (() => Promise<void>) | undefined;
      // A turn whose stream a reader replays after it ended (an agent-tool
      // run's parent, run metadata `chat.keepStream`) keeps it, completed.
      const keepStream =
        (metadata?.chat as { keepStream?: unknown } | undefined)?.keepStream ===
        true;
      try {
        out.close({
          discard: !keepStream,
          commit: () => {
            after = sync.upsert(stored as never, placement).after;
            step.checkpoint.set(REPLY_CHECKPOINT, stored.id);
          }
        });
      } catch (error) {
        sync.abandon();
        throw error;
      }
      // Settled by another path first: the reply still lands.
      if (after) await after();
      else {
        await session.upsertMessage(stored as never, placement);
        step.checkpoint.set(REPLY_CHECKPOINT, stored.id);
      }
      const max = host.options?.maxPersistedMessages;
      if (max !== undefined && max > 0) {
        const kept = await session.getHistory();
        if (kept.length > max) {
          await session.deleteMessages(
            kept.slice(0, kept.length - max).map((m) => m.id)
          );
        }
      }
      return stored.id;
    };
    // The chunks this attempt stored, to rebuild what it streamed if it
    // is stopped.
    const seen: UIMessageChunk[] = [];
    const streamOf = (chunks: readonly UIMessageChunk[]) =>
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        }
      });
    const recovery = host.options?.recovery;
    const budget = resolveChatRecoveryConfig(
      recovery === false ? undefined : recovery
    );
    const maxAttempts = recovery === false ? 1 : budget.maxAttempts;
    // A failure worth another attempt: the stream stays open, and the next
    // attempt continues it after a backoff, asking the app and the budget. A recovery attempt that fails this way counts against
    // `maxAttempts`, however little time passed.
    const tryAgainAfter = async (error: unknown) => {
      host.hooks?.callEnded?.({ requestId, status: "retry", error });
      const before = step.checkpoint.get<{ failures: number; retries: number }>(
        FAILED_CHECKPOINT
      );
      const failures = (before?.failures ?? 0) + 1;
      // A turn that has streamed nothing is not seen by the next attempt's
      // budget (it reads the stream): it is given up here once it has
      // failed `maxAttempts` times, so it cannot hold the lane for good.
      // No client interaction can be pending here: the attempt settled
      // every call the transcript left unanswered before it asked the model.
      if (failures >= maxAttempts && !(await deps.streams.status(streamId))) {
        const reason = "max_attempts_exceeded";
        const ended = {
          incidentId: requestId,
          requestId,
          attempt: failures,
          maxAttempts,
          recoveryKind: "retry" as const
        };
        const exhausted = {
          ...ended,
          recoveryRootRequestId: requestId,
          streamId,
          createdAt: step.createdAt,
          partialText: "",
          partialParts: [],
          reason,
          terminalMessage: budget.terminalMessage
        };
        // Published and told to the app, as a spent budget always was.
        publish("chat:recovery:exhausted", exhausted);
        try {
          await budget.onExhausted?.(exhausted);
        } catch (failure) {
          console.error(
            "[agents/chat] chatRecovery onExhausted hook threw",
            failure
          );
        }
        return report({
          requestId,
          status: "error",
          error: budget.terminalMessage,
          gaveUp: true
        });
      }
      // The failure is observed here, so the recovery is detected and its
      // attempt named here, before the retry is scheduled, as released
      // (`detected`: "an interrupted chat fiber is first observed"). The
      // next attempt does not say either again. `detected` is said once
      // for a recovery: on its first failure.
      // They say what the attempt that runs next will find: the reply is
      // continued only when the stream holds some of it (chunks that only
      // frame it are none), and the attempt is numbered as the turn's
      // budget numbers it.
      // A stalled stream is tried again at once, as released: the budget
      // bounds it. A provider's failure backs off, and a provider that
      // says how long to wait is believed, up to the cap.
      const wakeAt = isStall(error)
        ? Date.now()
        : Date.now() +
          chatRecoveryBackoffSeconds(failures, retryAfterSeconds(error)) * 1000;
      const discarded = step.checkpoint.get<number>(DISCARDED_CHECKPOINT) ?? 0;
      const stored = (await deps.streams.status(streamId))
        ? (await storedChunks(deps.streams, streamId)).slice(discarded)
        : [];
      const holdsReply = stored.some((chunk) =>
        chunkCarriesContent(chunk.type)
      );
      const counted =
        step.checkpoint.get<ChatRecoveryIncident>(INCIDENT_CHECKPOINT);
      const observed = {
        incidentId: requestId,
        requestId,
        attempt:
          counted || stored.length > 0
            ? chatRecoveryAttemptNumber(
                counted ?? null,
                discarded +
                  (holdsReply ? stored.length : 0) +
                  progressCreditOf(deps, requestId),
                // As at the time the attempt runs: its own look is then.
                wakeAt
              )
            : failures,
        maxAttempts,
        recoveryKind: holdsReply ? ("continue" as const) : ("retry" as const)
      };
      if (before === undefined && counted === undefined) {
        publish("chat:recovery:detected", observed);
      }
      publish("chat:recovery:attempt", observed);
      step.checkpoint.set(FAILED_CHECKPOINT, {
        text: error instanceof Error ? error.message : String(error),
        // Until the next attempt has looked: this one ended itself.
        live: true,
        // Its recovery's start was published above.
        announced: true,
        failures,
        retries:
          (before?.retries ?? 0) +
          (step.checkpoint.get(INCIDENT_CHECKPOINT) === undefined ? 0 : 1)
      });
      // The turn is being recovered from here on: its next attempt is
      // scheduled.
      publish("chat:recovery:scheduled", {
        incidentId: requestId,
        requestId,
        // The number the attempt event above carries, and the app's hook is
        // then given: 1 again after progress, not the count of failures.
        attempt: observed.attempt,
        maxAttempts,
        recoveryKind: "continue"
      });
      return TaskSettlement.retry(wakeAt);
    };

    // An earlier attempt of this run was cut off: what it streamed is the
    // reply this attempt continues.
    // This run already stored its reply (a reset came after the cutover,
    // before the run returned): it is done.
    const storedReply = step.checkpoint.get<string>(REPLY_CHECKPOINT);
    if (storedReply !== undefined) {
      return report({ requestId, status: "completed", messageId: storedReply });
    }
    // The request's messages go in now, after every reply queued before it.
    // Stopped before it started: it stores its question in its place in
    // the lane, and ends without calling the model.
    const stopped =
      step.attempt === 1 &&
      (
        metadata?.[STOPPED_METADATA.key] as Record<string, unknown> | undefined
      )?.[STOPPED_METADATA.field] === true;
    // A reply a tab sent back is a snapshot from before it finished: the
    // stored one stands.
    // What the host's sanitize hook threw on an incoming message: the
    // request ends as an error, as a reply whose save fails does.
    let incomingFailure: string | undefined;
    const incoming = async () => {
      const sent = run.messages ?? [];
      // A tab's messages answer the server's tool calls; they do not make
      // them (`onlyServerToolCalls`).
      const messages = client
        ? onlyServerToolCalls(
            sent,
            sent.some((message) => message.role === "assistant")
              ? ((heldTrustIn(deps.streams).trusted
                  ? deps.heldMessages?.()
                  : undefined) ??
                  (await deps.transcript?.(false)) ??
                  [])
              : []
          )
        : sent;
      for (const message of messages) {
        // A stopped client request still stores its question (the tab sent
        // it); a stopped server turn stores nothing.
        if (stopped && (message.role !== "user" || run.trigger === "server")) {
          continue;
        }
        // A message a readonly connection brought is stored only under an
        // id the chat does not hold, whatever was stored after it arrived.
        if (
          (message.role === "assistant" ||
            isAddOnly(run, metadata, message.id)) &&
          (await session.getMessage(message.id)) !== null
        ) {
          continue;
        }
        let stored: UIMessage;
        try {
          stored = host.hooks?.sanitizeForPersistence?.(message) ?? message;
        } catch (error) {
          incomingFailure =
            error instanceof Error ? error.message : String(error);
          return;
        }
        await session.upsertMessage(stored as never);
      }
    };
    if ((run.messages ?? []).length > 0) {
      await spanned(
        deps,
        "persist_incoming_messages",
        "turn",
        turnAttributes,
        incoming
      );
    }
    if (incomingFailure !== undefined) {
      return report({ requestId, status: "error", error: incomingFailure });
    }
    // The run ends aborted, as a stop of a running turn does.
    // Its tab was told it ended when it was stopped.
    if (stopped) {
      // A tab waiting for its stream learns there is none.
      const waiting = parkedIn(deps.streams, sessionId);
      if (waiting.size > 0) {
        releaseParked(waiting, { type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE });
      }
      await host.hooks?.onResponse?.({ requestId, status: "aborted" });
      return TaskSettlement.aborted("chat turn cancelled");
    }
    // A tool answer's continuation asks the model one coalesce window
    // after the answer, as it always has. A stop inside the window drops
    // it: the model is not asked, no tab is sent an end for it, and a tab
    // waiting for its stream learns there is none.
    if (run.trigger === "tool-answer" && step.attempt === 1) {
      const wait = step.createdAt + CONTINUATION_COALESCE_MS - Date.now();
      if (wait > 0 && !step.signal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, wait);
          function done() {
            clearTimeout(timer);
            step.signal.removeEventListener("abort", done);
            resolve();
          }
          step.signal.addEventListener("abort", done, { once: true });
        });
      }
      if (
        step.signal.aborted &&
        cancelReason(step.signal.reason) !== CHAT_CLEARED
      ) {
        const waiting = parkedIn(deps.streams, sessionId);
        if (waiting.size > 0) {
          releaseParked(waiting, {
            type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE
          });
        }
        // The stop that reached it says it was dropped.
        return TaskSettlement.aborted("chat turn cancelled");
      }
    }
    const earlier = await deps.streams.status(streamId);
    // A request id delivered again after its turn ended is a new delivery
    // (a new run's first attempt): whether it runs again or only reports
    // how the kept stream ended, its end is told once more, to each socket
    // once. An attempt that recovers a turn is the same delivery.
    // Whether this request id was delivered before, as far as the chat
    // still knows without a read of the transcript: a tab was told its
    // end, or its end is among the last recorded.
    const deliveredBefore =
      [...toldEndsIn(deps.streams).values()].some((told) =>
        told.has(requestId)
      ) || recentChatTerminal(deps.kv, [requestId]) !== null;
    if (
      step.attempt === 1 &&
      step.checkpoint.get(FAILED_CHECKPOINT) === undefined
    ) {
      forgetToldEnd(deps.streams, requestId);
      endedDeliveriesIn(deps.streams).delete(requestId);
    }
    if (earlier && earlier.state !== "streaming") {
      // How the request ended is what the chat recorded when it did (one
      // source: a give-up's text, an abort); the stream's own state and
      // error only when no end is recorded any more.
      const recorded = recentChatTerminal(deps.kv, [requestId]);
      const outcome =
        recorded?.outcome === "completed" ||
        recorded?.outcome === "error" ||
        recorded?.outcome === "aborted"
          ? recorded.outcome
          : recorded?.error
            ? "error"
            : undefined;
      const status =
        outcome ?? (earlier.state === "completed" ? "completed" : "error");
      const error =
        recorded?.error === true && recorded.body !== ""
          ? recorded.body
          : earlier.error;
      return report({
        requestId,
        status,
        ...(status === "error" && error !== undefined && { error })
      });
    }
    let partial: UIMessage | undefined;
    // The cut-off reply holds a tool's result: the tool ran, so the reply
    // is kept even when the app says not to keep it (#1631).
    let settledWork = false;
    // An attempt that died before its model sent anything left no stream:
    // it is a later attempt that did not end itself to be tried again. It
    // is counted and offered to the app like one that died mid-reply.
    const lastFailure = step.checkpoint.get<{
      text: string;
      failures: number;
      retries: number;
      live?: boolean;
    }>(FAILED_CHECKPOINT);
    const endedItself = lastFailure?.live === true;
    // Every recovery of a turn asks the app first, whatever path its
    // failure took: an attempt that failed before it streamed and ended
    // itself to be tried again is one too (the model call threw a
    // provider's rate limit), as is one that died before it streamed.
    if (earlier || step.attempt > 1 || endedItself) {
      // Chunks an earlier attempt streamed and recovery discarded are not
      // part of the reply.
      const stored = earlier
        ? (await storedChunks(deps.streams, streamId)).slice(
            step.checkpoint.get<number>(DISCARDED_CHECKPOINT) ?? 0
          )
        : [];
      const streamedCount =
        (step.checkpoint.get<number>(DISCARDED_CHECKPOINT) ?? 0) +
        stored.length;
      // Progress is every chunk stored, once the model has sent some of
      // the reply: chunks that only frame it (a start, a finish) are none
      // on their own, so attempts that begin a reply and are cut off
      // before any of it make no progress.
      const progressCount =
        (step.checkpoint.get<number>(DISCARDED_CHECKPOINT) ?? 0) +
        (stored.some((chunk) => chunkCarriesContent(chunk.type))
          ? stored.length
          : 0);
      // What this run streamed, not the reply it extends: a tool's result.
      // What a streaming tool reported while it ran (a preliminary
      // output) is not its result.
      settledWork = stored.some(
        (chunk) =>
          (chunk.type === "tool-output-available" &&
            (chunk as { preliminary?: unknown }).preliminary !== true) ||
          chunk.type === "tool-output-error" ||
          chunk.type === "tool-output-denied"
      );
      // A reply this run continues (a tool answer's) is the base the stream
      // extends: its first `parts` parts as they were when the run began.
      const base = step.checkpoint.get<{ id: string; parts: number }>(
        BASE_CHECKPOINT
      );
      const baseMessage = base
        ? ((await session.getMessage(base.id)) as unknown as UIMessage | null)
        : null;
      // An attempt that failed before it streamed, and ended itself to be
      // tried again, left nothing of the reply: there is no partial. The
      // reply it continues (a tool answer's) keeps its text and reasoning,
      // but a call it approved has no result and may have run: the app's
      // reply can throw the provider's error after it read the model's
      // stream, in which the tool ran. The host cannot know, so the call
      // is not run again: the model is told it was interrupted.
      if (!earlier && endedItself && baseMessage) {
        const settledBase = settleApprovedCalls(
          baseMessage,
          run.clientTools ?? []
        );
        if (settledBase !== baseMessage) {
          await session.upsertMessage(settledBase as never);
        }
      }
      const built =
        !earlier && endedItself
          ? undefined
          : await messageOf(
              new ReadableStream({
                start(controller) {
                  // An error the model sent is not part of the reply.
                  for (const chunk of stored) {
                    if (chunk.type !== "error") controller.enqueue(chunk);
                  }
                  controller.close();
                }
              }),
              baseMessage && base
                ? {
                    ...baseMessage,
                    parts: baseMessage.parts.slice(0, base.parts)
                  }
                : undefined
            );
      // The partial is stored as a reply is: what the host keeps out of
      // the transcript stays out after a recovery too.
      const sanitized =
        built && (host.hooks?.sanitizeForPersistence?.(built) ?? built);
      // A reply cut off in its reasoning does not keep it: the reply did
      // not complete that way, and a request whose last assistant block is
      // reasoning is rejected. One that held nothing else is not stored:
      // its question is answered again.
      const settled = sanitized && stripTrailingReasoning(sanitized);
      const removedReasoning =
        sanitized && settled
          ? sanitized.parts.length - settled.parts.length
          : 0;
      // A call the host's repair hook drops may be all the reply held:
      // then nothing is kept either, and its question is answered again.
      const repaired =
        settled && !replyIsRemovedAsEmpty(settled)
          ? repairCutOffTools(settled, host.hooks, run.clientTools ?? [])
          : undefined;
      if (repaired && !replyIsRemovedAsEmpty(repaired)) {
        partial = repaired;
        // A result the host's repair gave a call (one too large for the
        // stored stream, kept by the host) is work this run settled too.
        settledWork ||= repaired.parts
          .slice(base?.parts ?? 0)
          .some(
            (part) =>
              "toolCallId" in part &&
              part.state === "output-available" &&
              (part as { preliminary?: unknown }).preliminary !== true
          );
        await session.upsertMessage(partial as never, placement);
      } else if (removedReasoning > 0 || repaired) {
        // What it streamed is not part of the reply the next attempt writes.
        step.checkpoint.set(DISCARDED_CHECKPOINT, streamedCount);
      }
      if (sanitized && removedReasoning > 0) {
        publish("chat:transcript:repaired", {
          requestId,
          removedToolCalls: 0,
          normalizedInputs: 0,
          toolCallIds: [],
          removedReasoningParts: removedReasoning,
          ...(partial === undefined && { removedMessages: [sanitized] })
        });
      }
      // Drop what this run streamed: a reply it continues goes back to how
      // it was when the run began; a new reply is removed.
      const dropPartial = async () => {
        step.checkpoint.set(DISCARDED_CHECKPOINT, streamedCount);
        if (!partial) return;
        if (baseMessage && base) {
          await session.upsertMessage({
            ...baseMessage,
            parts: baseMessage.parts.slice(0, base.parts)
          } as never);
        } else {
          await session.deleteMessages([partial.id]);
        }
      };
      const partialParts = (partial?.parts ?? []) as never[];
      const partialText = (partial?.parts ?? [])
        .map((part) => ("text" in part ? String(part.text) : ""))
        .join("");
      // The budget over this turn's attempts, as the host's `chatRecovery`
      // sets it. What it counted is kept with the run.
      const counted =
        step.checkpoint.get<ChatRecoveryIncident>(INCIDENT_CHECKPOINT);
      const failed = step.checkpoint.get<{
        text: string;
        failures: number;
        retries: number;
        live?: boolean;
        announced?: boolean;
      }>(FAILED_CHECKPOINT);
      const thisAttempt = {
        isolate: instanceId(deps.tasks),
        token: crypto.randomUUID()
      };
      // A reply that waits on the client (a client tool's result, an
      // approval) is not stuck: the budget cannot give it up while it
      // waits. The app is still asked, since it may choose to drop it.
      const awaitsClient =
        partial !== undefined &&
        continuationWaitsOnClient(
          [partial],
          new Set((run.clientTools ?? []).map((tool) => tool.name))
        );
      const evaluated =
        recovery === false
          ? undefined
          : await evaluateChatRecoveryIncident({
              identity: {
                requestId,
                recoveryKind: partial ? "continue" : "retry"
              },
              // An attempt that ended itself to be tried again (a stall, a
              // transient failure) did not die: it is not an interrupted
              // attempt.
              trigger: failed?.live
                ? { kind: "stalled" }
                : { kind: "interrupted", attempt: thisAttempt },
              // Work is counted as released, one unit for ten chunks: the
              // budget is scaled to chunks here, and the app's hook is
              // told units.
              config: {
                ...budget,
                maxRecoveryWork: budget.maxRecoveryWork * CHUNK_BATCH.maxChunks,
                ...(budget.shouldKeepRecovering && {
                  shouldKeepRecovering: (context) =>
                    budget.shouldKeepRecovering?.({
                      ...context,
                      work: Math.ceil(context.work / CHUNK_BATCH.maxChunks)
                    }) ?? true
                })
              },
              existing: counted
                ? {
                    ...counted,
                    ...(failed &&
                      failed.retries > 0 && {
                        transientRetries: failed.retries
                      })
                  }
                : null,
              // Progress is every chunk streamed, so a little more counts,
              // and every credit the host gave the turn (an agent-tool
              // child it waits on streamed, run metadata
              // `chat.progressCredit`).
              currentProgress:
                progressCount + progressCreditOf(deps, requestId),
              // Work is every chunk streamed, framing included: what the
              // reply held when the recovery began is not charged to it.
              currentWork: streamedCount + progressCreditOf(deps, requestId),
              awaitingClientInteraction: awaitsClient,
              now: Date.now(),
              onShouldKeepRecoveringError: (error) =>
                console.error(
                  "[agents/chat] chatRecovery shouldKeepRecovering hook threw",
                  error
                )
            });
      if (evaluated) {
        // This attempt is in flight either way: if its isolate dies, the
        // next one counts it.
        const inFlight = failed?.live
          ? [
              ...(evaluated.incident.attemptsInFlight ?? []).filter(
                (attempt) => attempt.isolate === thisAttempt.isolate
              ),
              thisAttempt
            ]
          : evaluated.incident.attemptsInFlight;
        step.checkpoint.set(INCIDENT_CHECKPOINT, {
          ...evaluated.incident,
          ...(inFlight &&
            !evaluated.exhausted && { attemptsInFlight: inFlight })
        } as never);
        if (failed?.live) {
          step.checkpoint.set(FAILED_CHECKPOINT, { ...failed, live: false });
        } else if (!evaluated.exhausted) {
          // An attempt that died is counted above and bounded by this
          // budget. In a sub-agent the Lifecycle counts such attempts of a
          // job too and seals the job at its own, lower limit: its count
          // starts again, so this budget is the one that ends the turn.
          deps.tasks.interruptionsCounted(requestId);
        }
        // Published under the id every other event of this recovery and
        // `onRecovery` carry (the request's), so an app can pair a
        // recovery's start with its end. The budget's own record keeps its
        // key.
        for (const { type, ...event } of evaluated.events) {
          // An attempt that ended itself to be tried again said these as
          // it failed, before its retry was scheduled.
          // The recovery was detected when its first failure was seen,
          // whatever became of the attempts since.
          if (type === "chat:recovery:detected" && failed?.announced) continue;
          if (
            type === "chat:recovery:attempt" &&
            failed?.live &&
            failed.announced
          ) {
            continue;
          }
          publish(type, { ...event, incidentId: requestId });
        }
      }
      const exhausted = recovery === false || evaluated?.exhausted === true;
      const attempt = evaluated?.incident.attempt ?? step.attempt;
      let decision: ChatRecoveryOptions | void = undefined;
      if (!exhausted) {
        try {
          decision = await host.hooks?.onRecovery?.({
            incidentId: requestId,
            recoveryRootRequestId: requestId,
            attempt,
            maxAttempts,
            recoveryKind: partial ? "continue" : "retry",
            streamId,
            requestId,
            partialText,
            partialParts,
            // What the turn stashed, and the request it was sent with.
            recoveryData: step.checkpoint.get(STASH_CHECKPOINT) ?? null,
            ...(run.body !== undefined && { lastBody: { ...run.body } }),
            ...(run.clientTools !== undefined &&
              run.clientTools.length > 0 && {
                lastClientTools: [...run.clientTools]
              }),
            messages: (await session.getHistory()) as unknown as UIMessage[],
            createdAt: step.createdAt
          });
        } catch (error) {
          // The app's hook failed: the turn is given up, as released
          // (`recovery_error`): nothing continues past a hook that did not
          // say to, and the tab gets the app's terminal message. What was
          // streamed stays stored.
          const text = error instanceof Error ? error.message : String(error);
          console.error("[agents/chat] onRecovery hook threw", error);
          const writer = await deps.streams.open(streamId, { tag: requestId });
          writer.error(text);
          const ended = {
            incidentId: requestId,
            requestId,
            attempt,
            maxAttempts,
            recoveryKind: partial ? ("continue" as const) : ("retry" as const)
          };
          const exhausted = {
            ...ended,
            recoveryRootRequestId: requestId,
            streamId,
            createdAt: step.createdAt,
            partialText,
            partialParts,
            reason: "recovery_error" as const,
            terminalMessage: budget.terminalMessage
          };
          publish("chat:recovery:exhausted", exhausted);
          try {
            await budget.onExhausted?.(exhausted);
          } catch (failure) {
            console.error(
              "[agents/chat] chatRecovery onExhausted hook threw",
              failure
            );
          }
          return report({
            requestId,
            status: "error",
            error: budget.terminalMessage,
            gaveUp: true,
            ...(partial && { messageId: partial.id })
          });
        }
      }
      if (exhausted || decision?.continue === false) {
        // falls through below
      } else if (decision?.persist === false && !settledWork) {
        // Continue without what was streamed: the question is answered
        // again.
        await dropPartial();
        partial = undefined;
      }
      if (exhausted || decision?.continue === false) {
        // Given up: what was streamed stays stored (unless the app said
        // not to keep it), and the turn ends as an error.
        const dropped = decision?.persist === false && !settledWork;
        if (dropped) await dropPartial();
        // The reply the turn keeps, which its end names.
        const kept = partial && !dropped ? { messageId: partial.id } : {};
        const writer = await deps.streams.open(streamId, { tag: requestId });
        writer.error("interrupted");
        const ended = {
          incidentId: requestId,
          requestId,
          attempt,
          maxAttempts,
          recoveryKind: partial ? "continue" : "retry"
        };
        if (!evaluated?.exhausted) {
          publish("chat:recovery:skipped", {
            ...ended,
            reason: "continue_disabled"
          });
          if (evaluated) {
            step.checkpoint.set(INCIDENT_CHECKPOINT, {
              ...evaluated.incident,
              status: "skipped"
            } as never);
          }
          // A failed reply the app chose not to recover says so, as a
          // failed reply always has.
          if (failed?.text !== undefined) {
            publish("chat:request:failed", {
              requestId,
              stage: "stream",
              messagesPersisted: true,
              error: failed.text
            });
          }
          return report(
            {
              requestId,
              status: "error",
              // The failure the app chose not to recover from, when there
              // was one.
              error:
                failed?.text ??
                host.options?.notContinuedMessage ??
                "The turn was interrupted and not continued.",
              gaveUp: true,
              ...kept
            },
            false,
            false,
            undefined,
            // The tabs are told that failure as the host words it.
            failed?.text !== undefined
              ? failureText(failed.text, false)
              : undefined
          );
        }
        // The budget is spent: the app is told why, and the client gets the
        // message the app chose for it.
        const exhaustedContext = {
          incidentId: requestId,
          requestId,
          recoveryRootRequestId: requestId,
          attempt,
          maxAttempts,
          recoveryKind: partial ? ("continue" as const) : ("retry" as const),
          streamId,
          createdAt: step.createdAt,
          partialText,
          partialParts,
          reason: evaluated.incident.reason ?? "max_attempts_exceeded",
          terminalMessage: budget.terminalMessage
        };
        publish("chat:recovery:exhausted", exhaustedContext);
        try {
          await budget.onExhausted?.(exhaustedContext);
        } catch (error) {
          console.error(
            "[agents/chat] chatRecovery onExhausted hook threw",
            error
          );
        }
        return report({
          requestId,
          status: "error",
          error: budget.terminalMessage,
          gaveUp: true,
          ...kept
        });
      }
    }

    // The transcript up to this turn's question (a regenerate of an older
    // question sees nothing after it), or to the reply it continues.
    const history = async (): Promise<UIMessage[]> => {
      const leaf =
        run.trigger === "tool-answer" && run.replyId !== undefined
          ? { leafId: run.replyId }
          : run.questionId !== undefined &&
              !partial &&
              run.trigger !== "tool-answer" &&
              run.mode !== "continue" &&
              // A question the tab sent with the messages that follow it
              // still in its list is answered at the end of the transcript.
              run.questionIsLast !== false
            ? { leafId: run.questionId }
            : {};
      // The host's own list, when it is the stored path this transcript
      // ends: the whole of a long chat is then not read again for every
      // turn. Its last two messages are checked against the stored path's
      // (two rows, whatever the chat's length): a held list that an earlier
      // turn cut short (a regenerate that stored no reply) or that an app
      // changed differs there, and storage is read as before.
      // Only a first attempt takes it: an attempt that recovers a turn
      // reads the stored chat, which holds what the attempt before it
      // stored, whatever a start has since read into the host's list.
      const held =
        heldAtStart?.trusted && step.attempt === 1
          ? deps.heldMessages?.()
          : undefined;
      const newest = held?.at(-1);
      const limit = host.options?.hydrationByteBudget;
      if (
        held &&
        newest &&
        // A list that has outgrown the byte budget is read again, windowed.
        (limit === undefined ||
          !Number.isFinite(limit) ||
          limit <= 0 ||
          heldSize(held) <= limit)
      ) {
        const tail = await session.internal_storedPathRows({
          skip: 0,
          limit: 2
        });
        if (tail[0]?.id === newest.id && tail[1]?.id === held.at(-2)?.id) {
          if (leaf.leafId === undefined || leaf.leafId === newest.id) {
            return [...held];
          }
          // A transcript that ends at an older message of that list (a
          // regenerate of an earlier question): the list up to it, when
          // the host says the list is the WHOLE stored path. The path to a
          // message on the active path is that path's beginning; a window
          // of the path, cut there, would hold less than storage does.
          const at = held.findIndex((message) => message.id === leaf.leafId);
          if (at >= 0 && (await deps.heldIsWhole?.()) === true) {
            return held.slice(0, at + 1);
          }
        }
      }
      // A byte budget reads only the newest messages that fit it.
      const budget = host.options?.hydrationByteBudget;
      // Zero, a negative or no finite budget reads the whole path, as the
      // hosts' hydration does.
      if (budget !== undefined && Number.isFinite(budget) && budget > 0) {
        return (await session.getRecentHistory(budget, leaf))
          .messages as unknown as UIMessage[];
      }
      return (await session.getHistory(leaf)) as unknown as UIMessage[];
    };
    // From here the held messages are not trusted until this attempt ends
    // cleanly: whatever it was before decides what this attempt reads.
    {
      const trust = heldTrustIn(deps.streams);
      const trusted = trust.trusted;
      distrustHeld(deps.streams);
      heldAtStart = { trusted, epoch: trust.epoch };
    }
    const messages = await history();
    turnTranscript = messages;
    // "Continue the last turn", decided before anything is stored: with no
    // reply, or a reply still waiting on the client, there is nothing to
    // continue; a reply that holds nothing is removed and its question is
    // answered again.
    let answerAgain = false;
    if (
      !partial &&
      run.mode === "continue" &&
      run.trigger !== "tool-answer" &&
      step.checkpoint.get(BASE_CHECKPOINT) === undefined
    ) {
      const last = messages.at(-1);
      if (last?.role !== "assistant") {
        return report(
          { requestId, status: "skipped", reason: "nothing-to-continue" },
          false,
          true
        );
      }
      if (
        continuationWaitsOnClient(
          messages,
          new Set((run.clientTools ?? []).map((tool) => tool.name))
        )
      ) {
        return report(
          { requestId, status: "skipped", reason: "awaiting-client" },
          false,
          true
        );
      }
      if (replyIsRemovedAsEmpty(last)) {
        await session.deleteMessages([last.id]);
        messages.pop();
        answerAgain = true;
      }
    }
    // A tool answer's continuation has nothing to answer when the chat
    // moved on past its reply, when its reply already went on to the
    // model's answer, or when the reply still waits on a client. The answer
    // is stored either way, and the next turn's call reads it.
    if (
      !partial &&
      run.trigger === "tool-answer" &&
      step.checkpoint.get(BASE_CHECKPOINT) === undefined
    ) {
      // The chat's latest message, not the end of the path read up to the
      // reply.
      const latest = (await session.getLatestLeaf()) as { id?: string } | null;
      const dropped =
        run.replyId !== undefined && latest?.id !== run.replyId
          ? "moved_on"
          : transcriptEndsInAnswer(messages)
            ? "answered"
            : continuationWaitsOnClient(
                  messages,
                  new Set((run.clientTools ?? []).map((tool) => tool.name))
                )
              ? "awaiting_client"
              : undefined;
      if (dropped !== undefined) {
        publish("chat:continuation:dropped", {
          requestId,
          reason: dropped
        });
        return report({
          requestId,
          status: "skipped",
          ...(dropped === "awaiting_client" && {
            reason: "awaiting-client" as const
          })
        });
      }
    }
    if (!client && run.storeContext) await storeContext();
    // A tool answer continues the reply that asked for it (named, or the
    // latest); a host's "continue the last turn" does the same.
    if (
      !partial &&
      !answerAgain &&
      (run.trigger === "tool-answer" || run.mode === "continue")
    ) {
      const last = messages.at(-1);
      if (last?.role === "assistant") {
        partial = last;
        if (step.checkpoint.get(BASE_CHECKPOINT) === undefined) {
          step.checkpoint.set(BASE_CHECKPOINT, {
            id: last.id,
            parts: last.parts.length
          });
        }
      }
    }
    // Before the model is asked: a call the transcript leaves unanswered
    // that nothing will answer in time is settled (a provider rejects a
    // request holding a call with no result), and a reply that holds
    // nothing is removed. The repaired transcript is stored. A stored reply
    // that ends in reasoning is kept as it is (it may have completed that
    // way): the call's messages leave that reasoning out.
    const clientToolNames = new Set(
      (run.clientTools ?? []).map((tool) => tool.name)
    );
    const before = [...messages];
    let repaired: ReturnType<typeof repairTranscriptBeforeTurn>;
    try {
      repaired = repairTranscriptBeforeTurn(before, {
        continuation: partial !== undefined,
        clientToolNames,
        repairPart: (part) => {
          const own = host.hooks?.repairInterruptedToolPart?.(part as never);
          // `null` drops the call; no hook, or none of its own, errors it.
          return own === undefined
            ? interruptedToolPartAsError(part, { clientToolNames })
            : (own as UIMessage["parts"][number] | null);
        }
      });
    } catch (error) {
      // The host's repair hook threw: the request ends as an error, which
      // its tab and the host are told like any reply that failed before
      // it streamed.
      return report({
        requestId,
        status: "error",
        error: error instanceof Error ? error.message : String(error)
      });
    }
    if (partial !== undefined && repaired.keptToolCallIds.length > 0) {
      // A continuation whose reply still waits on a client: its answer
      // starts the continuation.
      return report({
        requestId,
        status: "skipped",
        reason: "awaiting-client"
      });
    }
    // It goes on to the model with the reply's calls answered: a wish to
    // continue that an answer of that batch left is met by this, and is
    // not kept for a call the model makes next.
    if (partial !== undefined) continueRequestsOf(deps).delete(partial.id);
    const emptied = new Set(repaired.emptyReplyIds);
    if (
      repaired.removedToolCalls > 0 ||
      repaired.normalizedInputs > 0 ||
      repaired.removedReasoningParts > 0 ||
      emptied.size > 0
    ) {
      publish("chat:transcript:repaired", {
        requestId,
        removedToolCalls: repaired.removedToolCalls,
        normalizedInputs: repaired.normalizedInputs,
        toolCallIds: repaired.toolCallIds,
        ...(repaired.removedReasoningParts > 0 && {
          removedReasoningParts: repaired.removedReasoningParts
        }),
        // As stored, reasoning included, so an app can keep its own copy.
        ...(emptied.size > 0 && {
          removedMessages: messages.filter((message) => emptied.has(message.id))
        })
      });
    }
    const changedByRepair = repaired.messages.some(
      (next, i) => !emptied.has(next.id) && next !== messages[i]
    );
    if (changedByRepair || emptied.size > 0) {
      await spanned(
        deps,
        "repair_interrupted_tools",
        "turn",
        turnAttributes,
        async () => {
          for (let i = 0; i < repaired.messages.length; i++) {
            const next = repaired.messages[i];
            if (emptied.has(next.id)) continue;
            if (next !== messages[i]) {
              await session.upsertMessage(next as never);
            }
          }
          if (emptied.size > 0) await session.deleteMessages([...emptied]);
        }
      );
    }
    messages.splice(
      0,
      messages.length,
      ...repaired.messages.filter((message) => !emptied.has(message.id))
    );
    // A request to continue is for the reply the transcript ends on. One
    // for an earlier reply of this transcript is for a batch the chat moved
    // past (a new question overtook it): it is dropped, so it is not kept
    // for good. One for a reply this transcript does not hold is another
    // session's, and stays.
    const wanted = continueRequestsOf(deps);
    if (wanted.size > 0) {
      const last = messages.at(-1);
      for (const replyId of wanted.list()) {
        if (last?.role === "assistant" && last.id === replyId) continue;
        if (await session.getMessage(replyId)) wanted.delete(replyId);
      }
    }
    // The reply a continuation extends, as the repair left it (only when
    // the repair changed it).
    if (partial !== undefined) {
      const index = repaired.messages.findIndex((m) => m.id === partial?.id);
      if (index !== -1 && repaired.messages[index] !== before[index]) {
        partial = repaired.messages[index];
      }
    }
    let call: ChatModelCall = {
      session: sessionId,
      requestId,
      attempt: step.attempt,
      mode: partial ? "continue" : "answer",
      trigger: run.trigger ?? "submit-message",
      ...(run.questionId !== undefined && { questionId: run.questionId }),
      ...(partial && { replyId: partial.id }),
      messages: requestMessages(messages, partial !== undefined),
      transcript: messages,
      clientTools: run.clientTools ?? [],
      ...(run.body !== undefined && { body: run.body }),
      signal: step.signal,
      step: <T>(name: string, fn: () => Promise<T>) =>
        step.do(name, () => fn() as Promise<TaskValue>) as Promise<T>,
      checkpoint: step.checkpoint
    };
    // The id of a reply that brings none of its own: the request's. A
    // request id delivered again finds that id stored (its first delivery's
    // reply): its reply is a new message with an id of its own, so it is
    // added, to the transcript and to what the host keeps of it, and does
    // not overwrite a message the turn's transcript has left behind. The
    // id is chosen once for the delivery: the attempts that recover it
    // extend the same message.
    let fallbackId = step.checkpoint.get<string>(REPLY_ID_CHECKPOINT);
    if (fallbackId === undefined) {
      fallbackId = `${requestId}-reply`;
      if (
        // Asked only when the request was delivered before, whatever asks
        // again (a resend, a regenerate, a question retention removed and
        // the tab sent again), or its question was sent again (it is stored
        // already, so the request does not carry it): a first delivery of
        // a new question reads nothing here.
        (deliveredBefore ||
          (run.trigger === "submit-message" &&
            run.questionId !== undefined &&
            !(run.messages ?? []).some((m) => m.id === run.questionId))) &&
        // Nothing of this delivery has streamed under an id yet: also true
        // for an attempt that takes over one that died before it chose.
        !earlier &&
        (await session.getMessage(fallbackId)) !== null
      ) {
        fallbackId = `${requestId}-reply-${crypto.randomUUID().slice(0, 8)}`;
        step.checkpoint.set(REPLY_ID_CHECKPOINT, fallbackId);
      }
    }
    let writer: StreamWriter | undefined;
    let reply: UIMessage | undefined;
    let overflowTried = false;
    for (;;) {
      let source: ChatModelStream | undefined;
      let modelChunks: ReadableStream<UIMessageChunk> | undefined;
      try {
        source = await inTurn(requestId, step, () => host.respond(call));
        // A reply that cannot be read (a body already taken) fails here,
        // before anything streamed, as a `respond` that throws does.
        if (source && !(step.signal.aborted && !writer)) {
          modelChunks = inTurn(requestId, step, () =>
            chunksOf(source as ChatModelStream, requestId)
          );
        }
      } catch (error) {
        // `respond` failed before anything streamed: a stop ends the turn
        // stopped, a transient failure retries, anything else ends it as
        // an error with the failure's message.
        if (step.signal.aborted) {
          writer?.close({ discard: true });
          return report({ requestId, status: "aborted" });
        }
        const verdict = host.hooks?.classifyError?.(error, false) ?? "terminal";
        if (verdict === "transient" && recovery !== false) {
          return tryAgainAfter(error);
        }
        // The result keeps the failure's own message; the tabs are told it
        // as the host words it, once the reply it continues is settled.
        const own = error instanceof Error ? error.message : String(error);
        // The reply this continues (a tool answer's): a call it approved
        // has no result and may have run before the app's reply threw. It
        // is stored as interrupted, so the next turn does not tell the
        // model it never ran.
        const continued = step.checkpoint.get<{ id: string }>(BASE_CHECKPOINT);
        const continuedReply = continued
          ? ((await session.getMessage(
              continued.id
            )) as unknown as UIMessage | null)
          : null;
        if (continuedReply) {
          const settledReply = settleApprovedCalls(
            continuedReply,
            run.clientTools ?? []
          );
          if (settledReply !== continuedReply) {
            await session.upsertMessage(settledReply as never);
            turnTranscript = turnTranscript?.map((message) =>
              message.id === settledReply.id ? settledReply : message
            );
            changedAtEnd = true;
          }
        }
        // A stream an earlier attempt left open ends with the error too:
        // its readers are not left waiting.
        const open =
          writer ??
          (earlier && earlier.state !== "completed"
            ? await deps.streams.open(streamId, { tag: requestId })
            : undefined);
        const text = failureText(error, false);
        open?.error(text);
        return report(
          { requestId, status: "error", error: own },
          false,
          false,
          undefined,
          text
        );
      }
      if (!source) {
        writer?.close({ discard: true });
        return report({ requestId, status: "skipped" });
      }
      // Stopped or cleared while the model was asked: nothing it sends is
      // the turn's (a model that ignores its signal answers anyway).
      if (step.signal.aborted && !writer) {
        void Promise.resolve(source)
          .then((value) =>
            value instanceof Response
              ? value.body?.cancel()
              : (value as ReadableStream).cancel?.()
          )
          .catch(() => {});
        return report({ requestId, status: "aborted" });
      }
      const out = (writer ??= await deps.streams.open(streamId, {
        tag: requestId
      }));
      // A text or reasoning part the reply was cut off in is closed: the
      // continuation writes a part of its own after it.
      // The reply's parts before this stream, which the reader mutates.
      const continuingBefore: UIMessage["parts"] = structuredClone(
        partial?.parts ?? []
      );
      const continuing = partial && {
        ...partial,
        parts: partial.parts.map(
          (part) => settleInterruptedPart(part as never) as typeof part
        )
      };
      let started = false;
      // Chunks are written in batches (`CHUNK_BATCH`), as the hosts' reply
      // streams do; a reader flushes first.
      const sync = deps.streams.__DO_NOT_USE_WILL_BREAK__sync();
      const deltaParts = new Set<string>();
      // The batch is also written when the model pauses (at the end of a
      // burst), so a reset while it is quiet keeps what it sent; but at most
      // once per `PAUSE_FLUSH_MS`, so a model that streams a chunk every few
      // milliseconds does not write each chunk as its own row.
      let pauseTimer: ReturnType<typeof setTimeout> | undefined;
      let lastPauseFlush = 0;
      const flushWhenQuiet = () => {
        if (pauseTimer !== undefined) return;
        pauseTimer = setTimeout(
          () => {
            pauseTimer = undefined;
            lastPauseFlush = Date.now();
            try {
              sync.flush(streamId);
            } catch {
              // The stream settled meanwhile: nothing is left to write.
            }
          },
          Math.max(0, lastPauseFlush + PAUSE_FLUSH_MS - Date.now())
        );
      };
      /** The seq of the first chunk this attempt stored. */
      let firstSeq: number | undefined;
      /** The seq of the last chunk this attempt stored. */
      let lastSeq: number | undefined;
      /** Store `chunk`; its seq goes on the frame the tabs get (#1951). */
      const record = (chunk: UIMessageChunk): number | undefined => {
        const json = JSON.stringify(chunk);
        const bytes = utf8Length(json);
        // One past what a row of the log holds (a tool's large result: a
        // large delta was split before this) is not stored there. The tabs
        // get it now and the reply's message holds it; a tab that joins
        // later gets it with the message.
        if (bytes > Math.min(sync.maxChunkBytes, ROW_VALUE_BYTES)) {
          console.warn(
            `[chat] A ${chunk.type} chunk of ${bytes} bytes is not kept for replay: it is larger than a stored chunk can be.`
          );
          return undefined;
        }
        const seq = sync.appendJson(streamId, json, bytes, CHUNK_BATCH);
        flushWhenQuiet();
        firstSeq ??= seq;
        lastSeq = seq;
        // A tool call's input and its outcome are written at once: a tool
        // runs for as long as it takes, and a reset while it runs must find
        // the call stored (or the tool would run again).
        // A preliminary output (progress) waits for the batch. The first
        // delta of a text or reasoning part is written at once, as the
        // hosts' reply streams do: a short reply cut off is kept.
        const partId = (chunk as { id?: unknown }).id;
        const firstDelta =
          (chunk.type === "text-delta" || chunk.type === "reasoning-delta") &&
          typeof partId === "string" &&
          !deltaParts.has(partId);
        if (firstDelta) deltaParts.add(partId);
        // A part's id may come back in a later step: its next first delta
        // is written at once too.
        if (
          (chunk.type === "text-end" || chunk.type === "reasoning-end") &&
          typeof partId === "string"
        ) {
          deltaParts.delete(partId);
        }
        if (
          firstDelta ||
          (TOOL_EVENTS.has(chunk.type) &&
            (chunk as { preliminary?: unknown }).preliminary !== true)
        ) {
          sync.flush(streamId);
        }
        return seq;
      };
      const liveKey = sessionId;
      const live = liveTurnsOf(deps.streams);
      const answered: Array<() => void> = [];
      const waitingCalls = () => waitingCallsOf(seen);
      const checkAnswered = () => {
        if (answered.length > 0 && waitingCalls().length === 0) {
          for (const fn of answered.splice(0)) fn();
        }
      };
      const clientToolNames = new Set(
        (run.clientTools ?? []).map((tool) => tool.name)
      );
      const recorded = watchStall(
        untilStopped(
          withPartStarts(
            // Read inside the turn's context, as the reply's hooks run.
            insideTurn(
              requestId,
              step,
              modelChunks ??
                inTurn(requestId, step, () =>
                  chunksOf(source as ChatModelStream, requestId)
                )
            ),
            requestId
          ),
          step.signal
        ),
        recovery === false ? undefined : recovery?.stallTimeoutMs,
        // An approved call of the reply continued runs with no new input.
        (continuing?.parts ?? []).flatMap((part) => {
          const record = part as {
            toolCallId?: unknown;
            state?: unknown;
            approval?: { approved?: unknown };
          };
          const name = toolNameOf(part);
          // An approved client tool runs in the tab, not here.
          return typeof record.toolCallId === "string" &&
            record.state === "approval-responded" &&
            record.approval?.approved === true &&
            !(name !== undefined && clientToolNames.has(name))
            ? [record.toolCallId]
            : [];
        }),
        clientToolNames
      ).pipeThrough(
        new TransformStream<UIMessageChunk, UIMessageChunk>({
          start(controller) {
            // A tool answer that arrives while this reply streams joins it
            // as a chunk, stored and sent like the model's.
            live.set(liveKey, {
              requestId,
              replyId: () => {
                const start = seen.find((chunk) => chunk.type === "start");
                return (start as { messageId?: string } | undefined)?.messageId;
              },
              continues: () =>
                continuing && {
                  id: continuing.id,
                  from: firstSeq,
                  transcript: turnTranscript ?? []
                },
              lastSeq: () => lastSeq,
              waitingCalls,
              snapshot: () =>
                messageOf(
                  streamOf(seen),
                  partial && {
                    ...partial,
                    parts: structuredClone(continuingBefore)
                  }
                ).catch(() => undefined),
              whenAnswered: (fn) => {
                answered.push(fn);
                checkAnswered();
              },
              // Stored and sent like the model's chunks, through the host's
              // chunk hook.
              inject: (chunk) => {
                const next = host.hooks?.transformChunk?.(chunk) ?? chunk;
                record(next);
                // An answer the tab gave is durable before it is acted on.
                sync.flush(streamId);
                seen.push(next);
                send({
                  body: JSON.stringify(next),
                  done: false,
                  ...(continuing && { continuation: true })
                });
                controller.enqueue(next);
                checkAnswered();
              }
            });
          },
          flush() {
            if (live.get(liveKey)?.requestId === requestId)
              live.delete(liveKey);
          },
          transform(chunk, controller) {
            // After a stop or a clear, what the model still sends is dropped.
            if (step.signal.aborted) return;
            // Every reply has an id: a continuation keeps the reply's, a new
            // reply keeps the model's or gets one from the run.
            if (!started) offerStream();
            // A continuation's start goes to the tabs without its message
            // id: a tab that gets one starts a second assistant message
            // instead of extending the reply (#1229).
            const replyBefore = continuingBefore;
            const forTabs = (c: UIMessageChunk): UIMessageChunk => {
              if (!continuing || c.type !== "start") return c;
              const { messageId: _id, ...rest } = c as { messageId?: string };
              return rest as UIMessageChunk;
            };
            if (!started && chunk.type !== "start") {
              started = true;
              const synthetic = {
                type: "start",
                messageId: continuing?.id ?? fallbackId
              } as UIMessageChunk;
              // Through the chunk hook like every other chunk, so a host
              // that mirrors the reply (ThinkHarness's live partial) holds
              // what the stream stores, in the same order.
              const start =
                inTurn(requestId, step, () =>
                  host.hooks?.transformChunk?.(synthetic)
                ) ?? synthetic;
              const startSeq = record(start);
              seen.push(start);
              // A new reply the model began with no start reaches the tabs as
              // the model sent it (a plain-text reply starts at its text);
              // a continuation's start marks it as one.
              if (continuing) {
                send({
                  body: JSON.stringify(forTabs(start)),
                  done: false,
                  seq: startSeq,
                  continuation: true,
                  messageId: continuing.id
                });
              }
              controller.enqueue(start);
            }
            started = true;
            const own =
              chunk.type === "start" && (continuing || !chunk.messageId)
                ? ({
                    ...chunk,
                    messageId: continuing?.id ?? fallbackId
                  } as UIMessageChunk)
                : chunk;
            // In the turn's context, as the reply's other hooks run: a
            // chunk hook may stash.
            const next =
              inTurn(requestId, step, () =>
                host.hooks?.transformChunk?.(own)
              ) ?? own;
            // An in-band error is stored only if it ends the turn, and the
            // tabs get it as an error frame when the turn ends.
            if (next.type === "error") {
              controller.enqueue(next);
              return;
            }
            // A call's input that arrives after its approval request is
            // followed by the request again: a tab moves the part to
            // `input-available` on the input, and would lose the approval.
            const asked =
              next.type === "tool-input-available"
                ? seen.find(
                    (c) =>
                      c.type === "tool-approval-request" &&
                      (c as { toolCallId?: unknown }).toolCallId ===
                        (next as { toolCallId?: unknown }).toolCallId
                  )
                : undefined;
            // A provider that replays an earlier tool round trip (#1404)
            // re-sends chunks for calls the reply holds: they are dropped,
            // neither sent (they move a settled part back on a tab) nor
            // stored (the reader would reopen the settled part). Judged
            // against the reply as it was before this stream.
            if (!asked && host.hooks?.isReplay?.(replyBefore, next)) return;
            const outs = asked ? [next, asked] : deltasThatFit(next);
            // A delta stored as several is one delta of the model's: every
            // piece is written before any is sent, so a reset keeps what
            // the tabs were sent of it.
            const split = !asked && outs.length > 1;
            const seqs = split ? outs.map(record) : undefined;
            if (split) sync.flush(streamId);
            for (const [at, out] of outs.entries()) {
              const seq = seqs ? seqs[at] : record(out);
              seen.push(out);
              checkAnswered();
              // A continuation's chunks name the message they go into.
              send({
                body: JSON.stringify(forTabs(out)),
                done: false,
                seq,
                ...(continuing && {
                  continuation: true,
                  messageId: continuing.id
                })
              });
              controller.enqueue(out);
            }
          }
        })
      );
      // What the reply streamed so far, stored as it ends cut off (a stop or
      // a failure): an open text part closed, reasoning it ends in dropped
      // (no provider takes a reply that ends that way), nothing stored when
      // it then holds nothing.
      const keepSoFar = async (
        /** The failure's text, as the tabs are told it, asked for last. */
        failed?: () => string
      ): Promise<string | undefined> => {
        // From the reply as it was before this stream: the reader has
        // already put what this stream sent into `continuing`.
        // A reply that failed before the model was asked (the app's call
        // refused the request) leaves a call the user approved, and that
        // did not start, as it was: the tab's result for it can still
        // arrive and continue the reply.
        const nothingRan =
          failed !== undefined &&
          seen.every((chunk) => CONTROL_CHUNKS.has(chunk.type));
        const approvedBefore = new Map<string, UIMessage["parts"][number]>();
        if (nothingRan) {
          // Decided call by call: a call the stream says nothing about did
          // not start. One whose result the stream holds keeps that result.
          const inStream = new Set(
            seen.map((chunk) => (chunk as { toolCallId?: unknown }).toolCallId)
          );
          for (const part of continuingBefore) {
            const call = part as { toolCallId?: unknown; state?: unknown };
            if (
              typeof call.toolCallId === "string" &&
              call.state === "approval-responded" &&
              !inStream.has(call.toolCallId)
            ) {
              approvedBefore.set(call.toolCallId, structuredClone(part));
            }
          }
        }
        const asApproved = <M extends UIMessage | undefined>(message: M): M =>
          message && approvedBefore.size > 0
            ? ({
                ...message,
                parts: message.parts.map(
                  (part) =>
                    approvedBefore.get(
                      (part as { toolCallId?: string }).toolCallId ?? ""
                    ) ?? part
                )
              } as M)
            : message;
        const base = partial && {
          ...partial,
          parts: structuredClone(continuingBefore).map(
            (part) => settleInterruptedPart(part as never) as typeof part
          )
        };
        const soFar = await messageOf(streamOf(seen), base).catch(() => base);
        const settled =
          soFar &&
          stripTrailingReasoning({
            ...soFar,
            parts: soFar.parts
              .map(
                (part) => settleInterruptedPart(part as never) as typeof part
              )
              // A text part the model had only opened holds nothing.
              .filter((part) => !(part.type === "text" && part.text === ""))
          });
        const keep = asApproved(
          settled && !replyIsRemovedAsEmpty(settled)
            ? repairCutOffTools(settled, host.hooks, run.clientTools ?? [])
            : undefined
        );
        // A failure with nothing to keep leaves its stream errored.
        if (!keep && failed !== undefined) {
          out.error(failed());
          return undefined;
        }
        return storeReply(out, keep);
      };
      try {
        reply = await messageOf(recorded, continuing);
        // A model stream that closed when the turn was stopped did not
        // finish: the turn ends stopped, as a thrown stop does.
        if (step.signal.aborted)
          throw step.signal.reason ?? new Error("stopped");
        // The reply was read to its end: what follows stores it.
        host.hooks?.callEnded?.({ requestId, status: "completed" });
        break;
      } catch (error) {
        if (live.get(liveKey)?.requestId === requestId) live.delete(liveKey);
        if (step.signal.aborted) {
          const cleared = cancelReason(step.signal.reason) === CHAT_CLEARED;
          // A turn that was being recovered is no longer: its recovery
          // ends with it (the hosts' recovering status reads this), as it
          // does for a stop or a clear during the retry backoff.
          if (
            step.checkpoint.get(INCIDENT_CHECKPOINT) !== undefined ||
            step.checkpoint.get(FAILED_CHECKPOINT) !== undefined
          ) {
            publish("chat:recovery:skipped", {
              incidentId: requestId,
              requestId,
              reason: cleared ? "cleared" : "user_cancelled"
            });
          }
          // A cleared chat keeps nothing of the turn: the host hears
          // `skipped`, as for a turn a clear reaches before it starts, and
          // the tabs are told the streaming request was `aborted`.
          if (cleared) {
            out.close({ discard: true });
            return report(
              { requestId, status: "skipped" },
              false,
              false,
              "aborted"
            );
          }
          // A stopped turn keeps what it streamed, as a stored reply.
          const kept = await keepSoFar();
          return report({
            requestId,
            status: "aborted",
            ...(kept && { messageId: kept })
          });
        }
        if (error instanceof StreamStalledError) {
          publish("chat:stream:stalled", {
            requestId,
            timeoutMs: error.ms
          });
        }
        const verdict =
          error instanceof StreamStalledError
            ? "transient"
            : (host.hooks?.classifyError?.(
                error,
                error instanceof InBandStreamError
              ) ?? "terminal");
        if (
          verdict === "overflow" &&
          !overflowTried &&
          (await host.hooks?.onContextOverflow?.(call))
        ) {
          // Room was made: ask the model again, once, with the transcript
          // as it is now.
          overflowTried = true;
          const transcript = await history();
          call = {
            ...call,
            messages: requestMessages(transcript, partial !== undefined),
            transcript
          };
          continue;
        }
        if (verdict === "transient" && recovery !== false) {
          return tryAgainAfter(error);
        }
        const own = error instanceof Error ? error.message : String(error);
        const inBand = error instanceof InBandStreamError;
        // A reply that failed as it streamed says so, as it always has.
        if (seen.length > 0 || inBand) {
          publish("chat:request:failed", {
            requestId,
            stage: "stream",
            messagesPersisted: true,
            error: own
          });
        }
        // What the tabs are told, as the host words it: asked for once
        // what the reply streamed is stored, so the host's hook finds it.
        let text: string | undefined;
        const shown = () => (text ??= failureText(error, inBand));
        // A failed reply keeps what it streamed too, and the tabs see it
        // stored before the error frame.
        const kept = await keepSoFar(shown);
        return report(
          {
            requestId,
            status: "error",
            error: own,
            ...(kept && { messageId: kept })
          },
          inBand,
          false,
          undefined,
          shown()
        );
      }
    }

    let storedId: string | undefined;
    try {
      storedId =
        reply && reply.parts.length > 0
          ? await storeReply(writer as StreamWriter, reply)
          : (writer?.close({ discard: true }), undefined);
    } catch (error) {
      // The finished reply could not be stored: the request ends as an
      // error, which its tab and the host are told like any failed reply.
      const text = error instanceof Error ? error.message : String(error);
      try {
        writer?.error(text);
      } catch {
        // The stream was settled before the store failed.
      }
      return report({ requestId, status: "error", error: text });
    }
    // A turn that was recovered on the way says so, as it always has.
    const recovered =
      step.checkpoint.get<ChatRecoveryIncident>(INCIDENT_CHECKPOINT);
    if (recovered) {
      publish("chat:recovery:completed", {
        incidentId: requestId,
        requestId,
        attempt: recovered.attempt,
        maxAttempts: recovered.maxAttempts,
        recoveryKind: recovered.recoveryKind
      });
    }
    return report({
      requestId,
      status: "completed",
      ...(storedId && { messageId: storedId })
    });
  };
  const attempt = (
    input: unknown,
    step: TaskStep
  ): Promise<ChatTurnResult | TaskSettlement> => {
    const sessionId =
      ((input ?? {}) as ChatTurnInput).session ?? deps.session ?? "";
    const running = runningTurnsOf(deps.streams);
    let end!: () => void;
    const mine: RunningTurn = {
      requestId: step.id,
      signal: step.signal,
      ended: new Promise<void>((resolve) => (end = resolve))
    };
    running.set(sessionId, mine);
    // The answers an isolate that is gone held for the chat's cut-off turn
    // (this one, or one that has ended since) are applied by this one.
    heldAnswerRestorer.restore?.(deps);
    // The run's own promise is returned: Tasks settles it no later than
    // before.
    const trigger = ((input ?? {}) as ChatTurnInput).trigger;
    // The turn runs in the context of the request that asked for it, when
    // that request's handler is here: a turn that waited behind another is
    // otherwise started by the one before it as that one ends, in the
    // context of a request whose handler is about to return, and what it
    // traces is cut off with that request.
    // Only what it traces follows the request: who the turn runs for (the
    // agent's own context: its connection, its request) stays what the run
    // was started with. A turn is not handled on a tab's behalf: the tab
    // may close while it runs, and a tool that asks for the current
    // connection is given none, as before.
    const requests = requestContextsOf(deps.streams);
    const entered = requests.get(step.id);
    requests.delete(step.id);
    // A turn that starts at once starts inside its request's handler, whose
    // context names the asking tab: the turn names it only while that tab
    // is still connected.
    const own = whileConnected(agentContext.getStore(), () =>
      deps.webSockets?.getConnections()
    );
    const inRequest = <T>(work: () => T): T =>
      entered
        ? entered(() => agentContext.run(own as never, work))
        : agentContext.run(own as never, work);
    const result = inRequest(() =>
      spanned(
        deps,
        "chat_turn",
        "turn",
        {
          "cloudflare.agents.turn.request_id": step.id,
          ...(trigger !== undefined && {
            "cloudflare.agents.turn.trigger": trigger
          }),
          "cloudflare.agents.turn.admission": "queue",
          ...(step.attempt > 1 && {
            "cloudflare.agents.turn.attempt": step.attempt
          })
        },
        () => run(input, step)
      )
    );
    const over = () => {
      if (running.get(sessionId) === mine) running.delete(sessionId);
      end();
    };
    result.then(over, over);
    return result;
  };
  // A stopped attempt still storing what it streamed is waited for by Tasks:
  // the lane's next run starts once it has returned.
  return attempt;
}
