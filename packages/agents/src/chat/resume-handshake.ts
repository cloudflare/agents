/**
 * Shared resume-handshake driver (rfc-chat-recovery-foundation, Tier-2).
 *
 * The server side of the WebSocket stream-resume protocol — the byte-parallel
 * block `@cloudflare/ai-chat` and `@cloudflare/think` previously hand-maintained
 * in lockstep, now shared here:
 * the proactive `STREAM_RESUMING` notify, the `STREAM_RESUME_REQUEST` decision
 * tree, the `STREAM_RESUME_ACK` decision tree, and the terminal-replay path
 * (#1645). The two hosts diverge only in the idle-connect payload (kept
 * host-owned, NOT here) and the use-chat-response message-type constant (a
 * {@link ResumeHandshakeHost} field).
 *
 * Frame shapes are frozen by the golden fixture in
 * `__tests__/resume-handshake-frames.ts`; this driver must keep emitting exactly
 * those bytes.
 *
 * `@internal` — sibling-package support, not a public API. See
 * `design/rfc-chat-recovery-foundation.md`.
 */

import type { Connection } from "agents";
import { sendIfOpen } from "./connection";
import {
  CHAT_MESSAGE_TYPES,
  STREAM_RESUME_NONE_REASONS,
  type StreamResumeNoneReason
} from "./protocol";
import type { ContinuationSlots } from "./continuation-state";
import type { PreStreamTurns } from "./pre-stream-turns";
import type { ReplyStreams } from "./reply-stream";
import { replayCompletedChunks, replayErroredChunks } from "./stream-rows";
import type { ChatRecentTerminal } from "./recent-terminals";
import { endedRequestOf, type EndedRequests } from "./chat-frames";

/** A pending terminal outcome captured before connect (#1645). */
export interface PendingChatTerminal {
  requestId: string;
  body: string;
  messageIds?: string[];
}

/**
 * The host-owned surface the resume handshake threads. `pendingResumeConnections`
 * (and the continuation `awaitingConnections` map) stay host-owned — they are
 * also touched by the streaming loop, which is NOT part of this extraction — so
 * the driver only reads/mutates them through this seam rather than owning them.
 */
export interface ResumeHandshakeHost {
  /** The host's use-chat-response message-type constant (wire string). */
  readonly responseMessageType: string;
  /** The host's stream log. Named as released hosts pass it. */
  readonly resumableStream: ReplyStreams;
  readonly continuation: ContinuationSlots<Connection>;
  /**
   * Accepted-but-not-yet-streamed turns (#1784). Optional: experimental
   * recovery adapters that don't track a pre-stream window omit it and keep the
   * legacy `resume_none` behavior. When present, the handshake parks a
   * reconnecting client here (sending a keep-waiting `STREAM_PENDING`) instead
   * of telling it there is nothing to resume.
   */
  readonly preStream?: PreStreamTurns<Connection>;
  /**
   * Connections notified of a resumable stream, excluded from live broadcast
   * until they ACK. Host-owned (shared with the streaming loop).
   */
  readonly pendingResumeConnections: Set<string>;
  /** Read the pending terminal outcome (#1645), or `null` when none survives. */
  pendingChatTerminal(): Promise<PendingChatTerminal | null>;
  /** Materialize an orphaned stream's partial into a persisted assistant message. */
  persistOrphanedStream(streamId: string): Promise<void>;
  /**
   * Whether the connection that owns the active continuation stream is still
   * connected. Optional: when omitted the handshake assumes it is (legacy
   * behavior). Hosts wire their live connection registry so a continuation
   * stream whose owner vanished on an abrupt (1006) reconnect can still be
   * resumed by the replacement connection (#1784).
   */
  isConnectionPresent?(connectionId: string): boolean;
  /**
   * Whether the host still holds the request's terminal frames and will
   * broadcast them once its message is persisted. Optional: hosts that send
   * the terminal frame with the stream's end omit it. While true, a resume
   * ACK gets the stored chunks without a terminal, so the connection learns
   * the outcome from the live frame that follows the transcript.
   */
  holdsTerminalFrames?(requestId: string): boolean;
  /**
   * The recorded terminal frame of one of `requestIds` that ended
   * (`recent-terminals.ts`), or `null`. Optional: without it a tab that was
   * away when its request ended learns nothing on resume.
   */
  recentTerminal?(requestIds: readonly string[]): ChatRecentTerminal | null;
  /**
   * Record a terminal frame the handshake sent one tab itself (an orphaned
   * stream's end), as `ChatFrames` records the ones it sends. Optional,
   * paired with {@link recentTerminal}.
   */
  recordTerminal?(frame: Record<string, unknown>): void;
  /**
   * Which tabs were sent which request's end (the host's
   * `ChatFrames.ended`), so the handshake tells a tab each end once.
   */
  readonly ended?: EndedRequests;
}

/**
 * Drives the server side of the stream-resume protocol over a
 * {@link ResumeHandshakeHost}. Construct once per agent (the host wires its
 * `ReplyStreams` / `ContinuationSlots` / pending set in) and call the three
 * public methods from the host's existing onConnect / onMessage wiring, so
 * handler registration timing stays host-owned.
 */
export class ResumeHandshake {
  constructor(private readonly host: ResumeHandshakeHost) {}

  /**
   * `connection`, sending each request's end at most once to it: an end it
   * was sent already (live, by a replay, or by a stop) is dropped.
   */
  /** Each wrapped socket, to the socket it wraps. */
  readonly #wrapped = new WeakMap<Connection, Connection>();

  #once(connection: Connection): Connection {
    const ended = this.host.ended;
    if (!ended || this.#wrapped.has(connection)) return connection;
    const once = new Proxy(connection, {
      get(target, key) {
        if (key !== "send") {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (message: string) => {
          if (message.includes('"done":true')) {
            const requestId = endedRequestOf(
              JSON.parse(message) as Record<string, unknown>
            );
            if (requestId !== undefined) {
              if (ended.has(target, requestId)) return;
              ended.note(target, requestId);
            }
          }
          target.send(message);
        };
      }
    });
    this.#wrapped.set(once, connection);
    return once;
  }

  /**
   * The connections that ACKed the active stream, and its request id. A
   * connection in it already has the replay and the live broadcast, so a
   * later notice (the answer to its own resume request) must not park it
   * again: the tab dedupes that notice and never ACKs twice (#2703). Reset
   * when another request streams, so it holds at most one stream's tabs.
   */
  #acked: { requestId: string; ids: Set<string> } | null = null;

  /**
   * Per socket, by request: the reader (probe id) each offer of an ended
   * request answered, and the requests a NEW reader was offered after the
   * socket was told they ended: that reader's ACK is sent the end again.
   */
  readonly #offeredTo = new WeakMap<object, Map<string, string | undefined>>();
  readonly #reoffered = new WeakMap<object, Set<string>>();

  #offer(connection: Connection, requestId: string, probeId?: string): void {
    const socket = this.#wrapped.get(connection) ?? connection;
    const offered = this.#offeredTo.get(socket) ?? new Map();
    this.#offeredTo.set(socket, offered);
    const before = offered.get(requestId);
    offered.set(requestId, probeId);
    // The same reader asking again, or one with no probe id, was told.
    if (probeId === undefined || probeId === before) return;
    if (!this.host.ended?.has(socket, requestId)) return;
    const ids = this.#reoffered.get(socket) ?? new Set<string>();
    ids.add(requestId);
    this.#reoffered.set(socket, ids);
  }

  /**
   * Forget a closed connection: its resume offer and its ACK. A client
   * that reconnects reuses its connection id (PartySocket does), and the
   * new socket has neither the replay nor the live broadcast yet, so it
   * must be parked again until it ACKs.
   */
  release(connectionId: string): void {
    this.host.pendingResumeConnections.delete(connectionId);
    this.#acked?.ids.delete(connectionId);
  }

  /**
   * Notify a connection that an active stream can be resumed; it should reply
   * with `STREAM_RESUME_ACK` to receive the replay.
   *
   * A connection can legitimately be notified more than once for the same
   * request — proactively from onConnect AND in response to its explicit
   * `STREAM_RESUME_REQUEST` (#1733). This is intentional and must NOT be deduped
   * here: an explicit request always deserves a response (else the client's
   * `reconnectToStream` hangs to its timeout with no replay), and the proactive
   * notify is required for clients that never send a request. The notify is one
   * tiny frame; the client dedupes its ACK so the buffer is not replayed twice.
   * Direct responses echo the opaque probe id; proactive notifications omit it.
   */
  notifyStreamResuming(connection: Connection, probeId?: string): void {
    const { resumableStream, pendingResumeConnections } = this.host;
    if (!resumableStream.hasActiveStream()) return;
    const sent = sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_RESUMING,
        id: resumableStream.activeRequestId,
        ...(probeId ? { probeId } : {})
      })
    );
    const requestId = resumableStream.activeRequestId;
    const acked =
      this.#acked?.requestId === requestId &&
      this.#acked.ids.has(connection.id);
    if (sent && !acked) {
      // Add to pending set — excluded from live broadcasts until they ACK to
      // receive the full stream replay.
      pendingResumeConnections.add(connection.id);
    }
  }

  /**
   * Handle a client `STREAM_RESUME_REQUEST`. The client sends this after its
   * message handler is registered, avoiding the race where a proactive
   * `STREAM_RESUMING` from onConnect arrives before the handler is ready.
   */
  async handleResumeRequest(
    connection: Connection,
    probeId?: string,
    /** The request ids the tab still waits on, newest last. */
    requestIds: readonly string[] = []
  ): Promise<void> {
    connection = this.#once(connection);
    const { resumableStream, continuation, preStream } = this.host;
    // The continuation whose stream comes next: its turn started, or not yet.
    const waiting = continuation.running ?? continuation.pending;
    let announced: string | null = null;
    if (resumableStream.hasActiveStream()) {
      // A request the tab waits on that ended while it was away, and a
      // recovery now streams under another id: end it first, or the tab
      // never learns it is over.
      for (const requestId of requestIds) {
        this.sendEnded(connection, requestId);
      }
      if (
        continuation.activeRequestId === resumableStream.activeRequestId &&
        continuation.activeConnectionId !== null &&
        continuation.activeConnectionId !== connection.id &&
        this._ownerStillPresent(continuation.activeConnectionId)
      ) {
        this._sendResumeNone(
          connection,
          STREAM_RESUME_NONE_REASONS.CONTINUATION_OWNED,
          probeId
        );
      } else {
        this.notifyStreamResuming(connection, probeId);
      }
    } else if (
      waiting !== null &&
      (waiting.connectionId === null || waiting.connectionId === connection.id)
    ) {
      // A continuation turn is accepted but its stream has not started yet.
      // Park the connection AND tell it to keep waiting (#1784) so its resume
      // probe does not time out before the continuation stream begins; the host
      // flushes `awaitingConnections` into `STREAM_RESUMING` on stream start.
      // Requests it waits on that ended meanwhile are ended first.
      for (const requestId of requestIds) this.sendEnded(connection, requestId);
      continuation.awaitingConnections.set(connection.id, connection);
      this._sendStreamPending(connection, waiting.requestId, probeId);
    } else if (
      (announced = await this._replayTerminalOnResume(connection, probeId)) !==
      null
    ) {
      // A turn terminalized while no client was connected (#1645): drive the
      // resume handshake so the terminal error frame can be delivered on the
      // resumed stream (the only path that surfaces as an error on the client)
      // once this connection ACKs — see `_replayTerminalOnAck`. Other
      // requests it waits on that ended are ended too; the announced one's
      // chunks and error follow the ACK.
      for (const requestId of requestIds) {
        if (requestId !== announced) this.sendEnded(connection, requestId);
      }
    } else if (
      this._replayRecentTerminalOnResume(connection, requestIds, probeId)
    ) {
      // A request this tab waits on ended while it was away (a request
      // replayed after a reset with no tab connected, or a turn that ended
      // while every tab reconnected). Its terminal frame follows the ACK.
    } else if (preStream?.park(connection, probeId)) {
      // A normal turn is accepted but its resumable stream has not started yet
      // (#1784). `park` enrolled the connection and sent `STREAM_PENDING`; the
      // host flushes it into `STREAM_RESUMING` on stream start, or releases it
      // with `STREAM_RESUME_NONE` if the turn settles without streaming.
    } else {
      // This is the only direct response that proves global inactivity: every
      // active, pending, terminal-replay, and pre-stream branch was exhausted.
      // The reason is backward-compatible (older clients ignore it) and lets a
      // reconnecting hook reconcile fallback streaming state without confusing
      // continuation-affinity denial for idle (#1914).
      this._sendResumeNone(
        connection,
        STREAM_RESUME_NONE_REASONS.IDLE,
        probeId
      );
    }
  }

  /**
   * Tell `connection` how `requestId` ended ({@link endedFrame}).
   *
   * @returns Whether a terminal frame was sent.
   */
  sendEnded(
    connection: Connection,
    requestId: string,
    frame: string | null = this.endedFrame(requestId)
  ): boolean {
    if (frame === null || this.host.ended?.has(connection, requestId)) {
      return false;
    }
    return sendIfOpen(this.#once(connection), frame);
  }

  /**
   * The frame that tells a tab how `requestId` ended, if its end was
   * recorded (a terminal the host broadcast, kept durably in the recent
   * terminals; a recovery that takes a request over records its end).
   * `null` for the active stream's request, for one whose terminal frames
   * are still held behind its transcript, for one with no recorded end, and
   * for a "recovering" one, which has not ended. Marked `replay`: the
   * request ended while the tab was away.
   */
  endedFrame(requestId: string): string | null {
    const { resumableStream } = this.host;
    if (
      (resumableStream.hasActiveStream() &&
        resumableStream.activeRequestId === requestId) ||
      this.host.holdsTerminalFrames?.(requestId)
    ) {
      return null;
    }
    const ended = this.host.recentTerminal?.([requestId]);
    if (!ended || ended.outcome === "recovering") return null;
    const messageIds =
      ended.messageIds ?? resumableStream.getOriginMessageIds(requestId);
    return JSON.stringify({
      body: ended.body,
      done: true,
      id: requestId,
      type: this.host.responseMessageType,
      replay: true,
      ...(ended.error && { error: true }),
      ...(messageIds && { messageIds }),
      ...(ended.outcome !== undefined && { outcome: ended.outcome })
    });
  }

  private _sendResumeNone(
    connection: Connection,
    reason: StreamResumeNoneReason,
    probeId?: string
  ): void {
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE,
        reason,
        ...(probeId ? { probeId } : {})
      })
    );
  }

  /** Send a keep-waiting `STREAM_PENDING` frame (#1784). */
  private _sendStreamPending(
    connection: Connection,
    requestId?: string,
    probeId?: string
  ): void {
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_PENDING,
        ...(requestId ? { id: requestId } : {}),
        ...(probeId ? { probeId } : {})
      })
    );
  }

  /** Whether the active continuation's owner connection is still present. */
  private _ownerStillPresent(connectionId: string): boolean {
    return this.host.isConnectionPresent
      ? this.host.isConnectionPresent(connectionId)
      : true;
  }

  /** Handle a client `STREAM_RESUME_ACK` for `requestId`. */
  async handleResumeAck(
    connection: Connection,
    requestId: string
  ): Promise<void> {
    const toldEnd = this.host.ended?.has(connection, requestId) ?? false;
    const socket = connection;
    connection = this.#once(connection);
    const { resumableStream, pendingResumeConnections, responseMessageType } =
      this.host;
    // An ACK for a stream other than the active one (a notice from before
    // that stream finished) leaves the connection waiting for the active
    // stream's ACK: it was told to resume that stream and gets its chunks
    // from the replay, not from the middle of the live broadcast.
    if (
      !resumableStream.hasActiveStream() ||
      resumableStream.activeRequestId === requestId
    ) {
      pendingResumeConnections.delete(connection.id);
    }
    // The tab was told this request ended (live, or by a stop): its replay
    // would only repeat what the transcript holds. A new reader on it (a
    // new probe id) offered the ended request again is sent the end again,
    // or it would wait for good.
    if (
      toldEnd &&
      !(
        resumableStream.hasActiveStream() &&
        resumableStream.activeRequestId === requestId
      )
    ) {
      if (this.#reoffered.get(socket)?.delete(requestId)) {
        // Its recorded end, or the failed turn's end kept for a tab that
        // was away (which a release may have left, with no record).
        const frame =
          this.endedFrame(requestId) ??
          (await this.#pendingEndFrame(requestId));
        if (frame !== null) sendIfOpen(socket, frame);
      }
      return;
    }
    if (
      resumableStream.hasActiveStream() &&
      resumableStream.activeRequestId === requestId
    ) {
      if (this.#acked?.requestId !== requestId) {
        this.#acked = { requestId, ids: new Set() };
      }
      this.#acked.ids.add(connection.id);
    }

    if (
      resumableStream.hasActiveStream() &&
      resumableStream.activeRequestId === requestId
    ) {
      const orphanedStreamId = resumableStream.replayChunks(
        connection,
        resumableStream.activeRequestId
      );
      // If the stream was orphaned (restored from SQLite after hibernation with
      // no live reader), reconstruct the partial assistant message from stored
      // chunks and persist it so it survives further page refreshes.
      if (orphanedStreamId) {
        // Recorded while the rows still hold the ids: the next stream's
        // start deletes them, and a tab that comes back then still learns
        // how the request ended.
        const messageIds = resumableStream.getOriginMessageIds(requestId);
        this.host.recordTerminal?.({
          id: requestId,
          body: "",
          done: true,
          outcome: "aborted",
          ...(messageIds && { messageIds })
        });
        await this.host.persistOrphanedStream(orphanedStreamId);
      }
    } else if (resumableStream.hasActiveStream()) {
      // Ignore ACKs for a different active stream request id.
    } else if (this.host.holdsTerminalFrames?.(requestId)) {
      // The stream closed (finished, recovering, or errored) but its message
      // is still being persisted; the held terminal frames are broadcast
      // after the transcript (#2334).
      resumableStream.replayClosedStreamChunks(connection, requestId);
    } else if (await this._replayTerminalOnAck(connection, requestId)) {
      // Delivered the pending terminal error frame on the resumed stream the
      // client just ACKed (#1645).
    } else if (
      resumableStream.latestStreamInfoForRequest(requestId)?.cutOff &&
      this._replayRecentTerminalOnAck(connection, requestId)
    ) {
      // A stream closed with no producer left (a recovery took the request
      // over, or the app declined it): what it held is in the transcript if
      // the app kept it, and must not come back if it did not. Only its
      // recorded end is sent.
    } else if (
      replayCompletedChunks(resumableStream.streamOps, connection, requestId)
    ) {
      // A stream that closed into recovery ends on "recovering", which is
      // not an end for the tab. A stop since then recorded the request's
      // real end; send it after the replay.
      if (resumableStream.getOutcome(requestId) === "recovering") {
        this._replayRecentTerminalOnAck(connection, requestId);
      }
    } else if (
      // No stored stream to replay: the recorded terminal frame of a request
      // that ended while this tab was away (a replayed request that never
      // streamed, or a stream whose rows its cutover deleted).
      !this._replayRecentTerminalOnAck(connection, requestId)
    ) {
      const messageIds = resumableStream.getOriginMessageIds(requestId);
      const outcome = resumableStream.getOutcome(requestId);
      sendIfOpen(
        connection,
        JSON.stringify({
          body: "",
          done: true,
          id: requestId,
          type: responseMessageType,
          replay: true,
          ...(messageIds && { messageIds }),
          ...(outcome && { outcome })
        })
      );
    }
  }

  /**
   * See {@link handleResumeRequest}: tell the tab how the requests it waits
   * on ended. The newest is announced, and its end follows the ACK.
   */
  private _replayRecentTerminalOnResume(
    connection: Connection,
    requestIds: readonly string[],
    probeId?: string
  ): boolean {
    const ended = this.host.recentTerminal?.(requestIds);
    if (!ended) return false;
    // The others that ended get their end at once, each once; the newest is
    // announced and replayed after the ACK.
    for (const requestId of requestIds) {
      if (requestId !== ended.requestId) this.sendEnded(connection, requestId);
    }
    this.#offer(connection, ended.requestId, probeId);
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_RESUMING,
        id: ended.requestId,
        ...(probeId ? { probeId } : {})
      })
    );
    return true;
  }

  /** Send the recorded terminal frame of a request that ended. */
  private _replayRecentTerminalOnAck(
    connection: Connection,
    requestId: string
  ): boolean {
    const ended = this.host.recentTerminal?.([requestId]);
    if (!ended) return false;
    const messageIds =
      ended.messageIds ??
      this.host.resumableStream.getOriginMessageIds(requestId);
    sendIfOpen(
      connection,
      JSON.stringify({
        body: ended.body,
        done: true,
        id: requestId,
        type: this.host.responseMessageType,
        replay: true,
        ...(ended.error && { error: true }),
        ...(ended.outcome !== undefined && { outcome: ended.outcome }),
        ...(ended.continuation && { continuation: true }),
        ...(messageIds && { messageIds })
      })
    );
    return true;
  }

  /**
   * Replay a pending terminal outcome (#1645) over the resume handshake so a
   * reconnecting client surfaces it exactly like a live exhaustion. The bare
   * terminal frame is dropped by the client unless it arrives on a resumed
   * stream — the only path that reaches the transport's stream reader and
   * becomes `useChat.error` — so we drive `STREAM_RESUMING` here and deliver the
   * error frame once the client ACKs (see {@link _replayTerminalOnAck}). Returns
   * `true` if a terminal was pending (and `STREAM_RESUMING` was sent).
   */
  private async _replayTerminalOnResume(
    connection: Connection,
    probeId?: string
  ): Promise<string | null> {
    const pending = await this.host.pendingChatTerminal();
    if (!pending) return null;
    this.#offer(connection, pending.requestId, probeId);
    sendIfOpen(
      connection,
      JSON.stringify({
        type: CHAT_MESSAGE_TYPES.STREAM_RESUMING,
        id: pending.requestId,
        ...(probeId ? { probeId } : {})
      })
    );
    return pending.requestId;
  }

  /**
   * Deliver the pending terminal error frame on the resumed stream the client
   * ACKed (#1645). The record is retained (not cleared) so concurrent reconnects
   * (e.g. multiple tabs) each learn the outcome; it is cleared when a later turn
   * supersedes it.
   */
  private async _replayTerminalOnAck(
    connection: Connection,
    requestId: string
  ): Promise<boolean> {
    const { resumableStream } = this.host;
    const pending = await this.host.pendingChatTerminal();
    if (!pending || pending.requestId !== requestId) return false;
    // Replay any partial content the errored stream produced before the error,
    // so the reconnecting client observes the same sequence a live client did —
    // content chunks, then the terminal error (#1575). If the connection drops
    // mid-replay, skip the terminal frame; the record is retained, so the next
    // reconnect retries the whole sequence.
    if (
      !replayErroredChunks(
        resumableStream.streamOps,
        connection,
        pending.requestId
      )
    ) {
      return true;
    }
    sendIfOpen(connection, this.#pendingEnd(pending));
    return true;
  }

  /**
   * The terminal error frame of a pending terminal; marked `replay` when it
   * repeats an end the tab was sent before.
   */
  #pendingEnd(pending: PendingChatTerminal, replay = false): string {
    const messageIds =
      pending.messageIds ??
      this.host.resumableStream.getOriginMessageIds(pending.requestId);
    return JSON.stringify({
      body: pending.body,
      done: true,
      error: true,
      id: pending.requestId,
      type: this.host.responseMessageType,
      ...(replay && { replay: true }),
      ...(messageIds && { messageIds })
    });
  }

  /**
   * {@link #pendingEnd} of the pending terminal, when it is `requestId`'s,
   * for a reader that is sent it again.
   */
  async #pendingEndFrame(requestId: string): Promise<string | null> {
    const pending = await this.host.pendingChatTerminal();
    return pending?.requestId === requestId
      ? this.#pendingEnd(pending, true)
      : null;
  }
}
