/**
 * Think's chat wire protocol (`cf_agent_chat_*`) over a ThinkHarness
 * session, so `useAgentChat` from `agents/chat/react` (or
 * `@cloudflare/think/react`) talks to a ThinkHarness host unchanged.
 */
import type { UIMessage } from "ai";
import { LifecycleCapability } from "../../lifecycle/capability";
import type { CapabilityRequestContext } from "../../lifecycle/capability-runner";
import type { Connection } from "../../lifecycle/types";
import { parseProtocolMessage } from "../../chat/parse-protocol";
import { CHAT_MESSAGE_TYPES } from "../../chat/protocol";
import { frameText } from "../../chat/chat-frames";
import {
  chatDispatch,
  forgetTab,
  resumeChat,
  type ChatLane
} from "../../chat/chat-functions";
import type { ChatDeps } from "../../chat/chat-host";
import type {
  WebSocketHandlers,
  WebSocketMessage
} from "../../websockets/options";
import type { ThinkSessionEvent } from "./events";
import { ROOT_SESSION, type ThinkHarness } from "./harness";
import type { ThinkPendingOperation, ThinkSessionId } from "./types";

/** How many of the server's messages a ThinkChat holds for a tab's lists. */
const KNOWN_MESSAGES = 2000;

/** `WebSocket.OPEN`; the constant is not defined on every runtime's global. */
const OPEN = 1;

/**
 * The connections the chat protocol talks to: the WebSockets capability
 * fits as is.
 *
 * @experimental
 */
export type ThinkChatConnections = {
  getConnections(): Iterable<Connection>;
  use(handlers: ThinkChatHandlers): void;
};

/**
 * The handlers `ThinkChat` adds. Its connect takes the session's open
 * operations when the host has already read them for this connect, so
 * they are not read a second time.
 *
 * @internal
 */
export type ThinkChatHandlers = Omit<WebSocketHandlers, "onConnect"> & {
  onConnect?(
    ...args: [
      ...Parameters<NonNullable<WebSocketHandlers["onConnect"]>>,
      open?: readonly ThinkPendingOperation[]
    ]
  ): void | Promise<void>;
};

/** `ThinkChat`'s options. @experimental */
export type ThinkChatOptions = {
  readonly harness: ThinkHarness;
  /** The WebSockets capability the clients connect through. */
  readonly webSockets: ThinkChatConnections;
  /** The session the chat serves. Default: the root session. */
  readonly session?: ThinkSessionId;
  /**
   * `false`: the host's turns frame their own replies (the shared chat
   * dispatch: their chunks, their end, the transcript before it, and a
   * stream offered to a tab that connects). ThinkChat then sends only the
   * transcript on connect and when it changes outside a turn, and a clear.
   *
   * @internal The harness-backed Think.
   */
  readonly turnFrames?: false;
  /**
   * The recovering status to replay to a tab that connects while no turn
   * streams (#1620), or `null` when no recovery waits.
   *
   * @internal The harness-backed Think.
   */
  readonly recovering?: () => Promise<Record<string, unknown> | null>;
  /**
   * The session's transcript as the host shows it: the messages it holds
   * in memory (its window of the chat), read again first when `reread` is
   * set (something other than a turn wrote). Tabs are sent this, not a
   * read of the whole stored transcript.
   *
   * @internal The harness-backed Think.
   */
  readonly transcript?: (reread: boolean) => Promise<readonly UIMessage[]>;
};

function send(
  connection: Connection,
  frame: { readonly type: string; readonly [key: string]: unknown }
): void {
  // A sub-agent's connection is bridged through its root and has no state
  // of its own: it is sent to, and a closed one refuses the send below.
  const state = (connection as { readyState?: number }).readyState;
  if (state !== undefined && state !== OPEN) return;
  const text = frameText(frame);
  if (text === undefined) return;
  try {
    connection.send(text);
  } catch {
    // The socket closed between the state check and the send.
  }
}

/**
 * Serves one ThinkHarness session over Think's chat WebSocket protocol and
 * its `GET …/get-messages` route. Install it on the Lifecycle after the
 * harness and the WebSockets capability:
 *
 * ```ts
 * readonly webSockets = new WebSockets();
 * readonly chat = new ThinkChat({ harness: this.harness, webSockets: this.webSockets });
 * readonly lifecycle = Lifecycle.install(this)
 *   .use(this.harness)
 *   .use(this.webSockets).use(this.chat);
 * ```
 *
 * Supported: chat requests (`submit-message` and `regenerate-message`),
 * cancel, clear, client tool results, approvals, and stream resume after
 * a reconnect or an eviction. Not supported: `messageConcurrency`
 * strategies other than queueing, client transcript sync, and the
 * recovery progress frame.
 *
 * @experimental The API may change between releases.
 */
export class ThinkChat extends LifecycleCapability {
  readonly #harness: ThinkHarness;
  readonly #webSockets: ThinkChatConnections;
  /** Whether this chat frames the turns' replies itself. */
  /**
   * Whether this class hands the tabs' frames to the chat module's dispatch
   * itself. A host that does so on its own (Think) says `turnFrames: false`.
   */
  readonly #dispatches: boolean;
  readonly #recovering: ThinkChatOptions["recovering"];
  readonly #transcript: ThinkChatOptions["transcript"];
  readonly #session: ThinkSessionId;
  /**
   * The session's messages that are not a user's, as the server stores
   * them, by id: what a tab's copies are replaced by before its list is
   * handed on. Filled as they are read or stored and kept right by the
   * session's `message` events (a message stored or changed), emptied by
   * `transcript` and `reset`; in memory, and the oldest go when it holds
   * more than {@link KNOWN_MESSAGES}.
   *
   * A running turn's own reply changes with no `message` event (a reply
   * continued after a tool's answer), so a copy held here can be older
   * than the stored one. That is safe for what it is used for: the list
   * goes to the chat module's dispatch, which reads the ids and their
   * order from it and stores only what the tab added; the turn reads the
   * transcript it gives the model from storage. Nothing here may be given
   * to the model or sent to a tab as the transcript.
   */
  readonly #known = new Map<string, UIMessage>();
  readonly #unobserve: () => void;

  /** @param options - The harness, its WebSockets, and the session to serve. */
  constructor(options: ThinkChatOptions) {
    super("think-chat");
    this.#harness = options.harness;
    this.#webSockets = options.webSockets;
    this.#session = options.session ?? ROOT_SESSION;
    this.#dispatches = options.turnFrames !== false;
    this.#recovering = options.recovering;
    this.#transcript = options.transcript;
    // The harness's turns frame their own replies to the tabs from here on
    // (their chunks, their end, the stored stream a tab resumes from), as
    // they do under Think: said before any turn can run.
    if (this.#dispatches) this.#deps();
    this.#webSockets.use({
      onConnect: (connection, _ctx, open) => this.#onConnect(connection, open),
      onMessage: (connection, message) => this.#onMessage(connection, message),
      onClose: (connection) => this.#forget(connection),
      onError: (connection) => this.#forget(connection)
    });
    this.#unobserve = this.#harness.observe((session, event) => {
      if (session === this.#session) this.#onEvent(event);
    });
  }

  /** Answer `GET …/get-messages` with the session's transcript. */
  async onRequest(
    context: CapabilityRequestContext
  ): Promise<Response | undefined> {
    const { request } = context;
    if (request.method !== "GET") return undefined;
    if (!new URL(request.url).pathname.endsWith("/get-messages")) {
      return undefined;
    }
    return Response.json(await this.#messages());
  }

  /** Stop listening to the harness. */
  dispose(): void {
    this.#unobserve();
  }

  // ── Connections ──────────────────────────────────────────────────────────

  /**
   * @param open - The session's open operations, when the host read them
   * for this connect: none open means nothing streams, with no read here.
   */
  async #onConnect(
    connection: Connection,
    open?: readonly ThinkPendingOperation[]
  ): Promise<void> {
    const session = this.#harness.session(this.#session);
    // A tab that connects while a turn streams is offered that turn and is
    // sent no message list before it: the list would replace what the tab
    // is about to be replayed. It gets the list when the turn ends. A
    // request that waits behind the turn is the exception: the tab is sent
    // the list at once, so it shows the waiting messages as queued.
    // Only a turn that has sent something can be replayed: one that has
    // started and not yet streamed leaves the tab with the list, as before.
    // The session's open operations: read here unless the host did.
    const pending =
      open ?? (this.#dispatches ? await session.pending() : undefined);
    const streaming =
      pending?.length === 0
        ? false
        : await this.#harness.isStreaming(this.#session);
    if (
      !streaming ||
      this.#harness.chatClientView(this.#session, []).queuedMessageIds
    ) {
      const messages = await this.#messages();
      send(connection, {
        type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
        // No operation open: none waits, so no message is queued and the
        // waiting ones are not read.
        ...(pending?.length === 0
          ? { messages }
          : this.#harness.chatClientView(this.#session, messages)),
        connect: true
      });
    }
    // A turn streams or waits to: the tab is offered its stream by the
    // chat module, which replays it from what the turn stored.
    if (this.#dispatches && (pending?.length ?? 0) > 0) {
      await resumeChat(this.#deps(), this.#lane(), connection);
    }
    // A turn being recovered: the tab learns it is working, not frozen.
    // The option answers null while the recovered attempt sends. It cannot
    // be read from \`streaming\`: a retry that waits still reads as streaming
    // on the harness (its first attempt's opening chunks are live).
    if (this.#recovering) {
      const frame = await this.#recovering();
      if (frame) send(connection, frame as never);
    }
  }

  #forget(connection: Connection): void {
    // What the chat module remembers of the tab goes with its socket.
    if (this.#dispatches) forgetTab(this.#deps(), connection.id);
  }

  /**
   * What the chat module's dispatch reads and writes for this session: the
   * harness's own Tasks, Streams and Sessions, with this object's key-value
   * store and these connections.
   */
  #deps(): ChatDeps {
    return this.#harness.chatDeps(
      this.#session,
      {
        // Read when used: the capability is constructed before it is installed.
        kv: {
          get: <T>(key: string) => this.lifecycle.storage.kv.get<T>(key),
          put: <T>(key: string, value: T) =>
            this.lifecycle.storage.kv.put(key, value),
          delete: (key: string) => this.lifecycle.storage.kv.delete(key)
        },
        webSockets: {
          getConnections: () => this.#webSockets.getConnections()
        },
        ...(this.#transcript && { transcript: this.#transcript })
      },
      // What observes the session beside the tabs (a Channel, an app's
      // listener) still hears the turn's own messages.
      true
    );
  }

  #lane(): ChatLane {
    return this.#harness.chatLane(this.#session);
  }

  async #onMessage(
    connection: Connection,
    raw: WebSocketMessage
  ): Promise<boolean> {
    if (typeof raw !== "string") return false;
    const event = parseProtocolMessage(raw);
    if (!event) return false;
    // A host that dispatches itself has taken every frame the chat module
    // handles; what is left (a tab's copy of the transcript) is not applied:
    // the transcript is the server's.
    if (!this.#dispatches) return true;
    const deps = this.#deps();
    // A stop of a turn that has started goes to the harness, the one keeper
    // of what it streamed; a request still waiting, one waiting out a
    // retry, or one a reset cut that has not been woken (no attempt runs to
    // end it) is the chat module's to end.
    if (event.type === "cancel") {
      const session = this.#harness.session(this.#session);
      const waiting = deps.tasks.peek(event.id);
      const backingOff =
        waiting?.status === "pending" && waiting.waitReason === "retry";
      if (
        !backingOff &&
        (await session.inspect(event.id))?.status === "running" &&
        this.#harness.attemptRuns(this.#session, event.id)
      ) {
        await session.abort(event.id);
        return true;
      }
    }
    // A tab answers only its own tools' calls: a result for a call the
    // server runs (or that waits here for an approval) is not taken.
    if (
      event.type === "tool-result" &&
      (await this.#harness.isClientCall(this.#session, event.toolCallId)) ===
        false
    ) {
      return true;
    }
    // A tab adds user messages only: its copies of the server's messages
    // are replaced by the stored ones, and any other message the transcript
    // does not hold is left out.
    const frame =
      event.type === "chat-request" ? await this.#serverOwned(raw) : raw;
    if (
      !(await chatDispatch(deps, this.#lane(), connection, frame, {
        // A request that waits behind a turn shows on every tab at once:
        // when it is accepted, not when the dispatch returns (in a
        // sub-agent that is when its turn has ended).
        accepted: () => this.showWaiting()
      }))
    ) {
      return true;
    }
    // A clear drops the client tools the tabs declared and the records of
    // the session's finished operations, with the chat.
    if (event.type === "clear") {
      await this.#harness.forgetClientTools(this.#session);
      this.#harness.forgetSettled(this.#session);
    }
    return true;
  }

  /**
   * A tab's chat request as the chat module is given it: a tab adds user
   * messages, and everything else in its list is the server's. So each
   * message of the list that is not a user's is replaced by the stored
   * message of that id (the tab's copy of it is never read: a copy rebuilt
   * from the stream may differ from what was stored, and must neither
   * change it nor be refused). The list keeps its ids and its order.
   *
   * One the transcript does not hold under its id is left out: nothing a
   * tab sends but a user message is stored or sent to the model.
   */
  async #serverOwned(raw: string): Promise<string> {
    let frame: { init?: { body?: unknown } };
    let body: { messages?: unknown };
    try {
      frame = JSON.parse(raw) as typeof frame;
      const text = frame.init?.body;
      if (typeof text !== "string") return raw;
      body = JSON.parse(text) as typeof body;
    } catch {
      return raw;
    }
    // Whatever is not a request with a list is the chat module's to answer
    // (a body that is not an object ends there with its reason).
    if (typeof body !== "object" || body === null) return raw;
    if (!Array.isArray(body.messages)) return raw;
    const messages = (body.messages as unknown[]).filter(
      (message): message is UIMessage =>
        typeof message === "object" && message !== null
    );
    if (messages.every((message) => message.role === "user")) return raw;
    // The server's copy of each: the one this object holds, and for one it
    // does not hold yet a read by its id. A long chat's list costs nothing
    // once its replies are held. The copies of THIS list are kept here for
    // the pass below: a list longer than the map holds pushes its own
    // earlier entries out of the map while it is filled.
    const stored = new Map<string, UIMessage>();
    const unknown: string[] = [];
    for (const message of messages) {
      if (message.role === "user" || typeof message.id !== "string") continue;
      const held = this.#known.get(message.id);
      if (held) stored.set(message.id, held);
      else unknown.push(message.id);
    }
    if (unknown.length > 0) {
      for (const message of (
        await this.#harness.storedMessages(this.#session, unknown)
      ).values()) {
        stored.set(message.id, message);
        this.#remember(message);
      }
    }
    const owned: UIMessage[] = [];
    for (const message of messages) {
      if (message.role === "user") {
        owned.push(message);
        continue;
      }
      // One the transcript does not hold is not the server's: left out.
      const held = stored.get(message.id);
      if (held) owned.push(held);
    }
    return JSON.stringify({
      ...frame,
      init: {
        ...frame.init,
        body: JSON.stringify({ ...body, messages: owned })
      }
    });
  }

  /** Hold the server's copy of a message that is not a user's. */
  #remember(message: UIMessage): void {
    if (message.role === "user") return;
    // The newest stay: a message set again moves to the end.
    this.#known.delete(message.id);
    this.#known.set(message.id, message);
    if (this.#known.size > KNOWN_MESSAGES) {
      for (const id of this.#known.keys()) {
        this.#known.delete(id);
        if (this.#known.size <= KNOWN_MESSAGES) break;
      }
    }
  }

  /** Message ids the app wrote with no broadcast: no transcript is sent. */
  readonly #quiet = new Set<string>();

  /** @internal Run `write`, sending no transcript for the messages `ids` it stores. */
  async withoutBroadcast<T>(
    ids: readonly string[],
    write: () => Promise<T>
  ): Promise<T> {
    const added = ids.filter((id) => !this.#quiet.has(id));
    for (const id of added) this.#quiet.add(id);
    try {
      return await write();
    } finally {
      for (const id of added) this.#quiet.delete(id);
    }
  }

  #onEvent(event: ThinkSessionEvent): void {
    // The turns frame their own replies: the transcript when it changes
    // outside a turn, and a clear, are what is sent from here.
    switch (event.type) {
      case "message": {
        // Stored now, or changed in place: the copy held is this one. A
        // host that dispatches itself never reads the copies: none kept.
        if (this.#dispatches) this.#remember(event.message);
        // Messages written while placing an operation (the user's, or a
        // tool answer applied); a running turn's arrive as chunks.
        // A turn carries what it stores (its question, its reply) to the
        // tabs in its own lists: the session's change feed tells of them
        // too, with no operation named.
        if (
          event.operationId === undefined &&
          this.#harness.framedByTurn(this.#session, event.message.id)
        ) {
          return;
        }
        if (
          event.operationId === undefined &&
          this.#quiet.has(event.message.id)
        ) {
          return;
        }
        // The tab that asked holds its own message: it is sent the
        // transcript once, with its turn's end.
        const requester =
          event.operationId === undefined
            ? undefined
            : this.#harness.originOfOperation(this.#session, event.operationId);
        // A message the app wrote outside a turn is read again: the
        // host's view may not hold it yet.
        void this.#broadcastTranscript(
          requester,
          event.operationId === undefined
        );
        return;
      }
      case "transcript":
        // Messages were removed or rewritten (a compaction, a deletion):
        // what is held is read again when a tab next lists it.
        this.#known.clear();
        void this.#broadcastTranscript(undefined, true);
        return;
      case "reset":
        this.#known.clear();
        for (const connection of this.#webSockets.getConnections()) {
          send(connection, { type: CHAT_MESSAGE_TYPES.CHAT_CLEAR });
        }
        return;
      default:
        return;
    }
  }

  /**
   * @internal Send every tab the transcript with the messages its waiting
   * requests hold, when any waits: a request that joined the queue shows
   * on the other tabs at once, as on Think.
   */
  async showWaiting(): Promise<void> {
    // The transcript is read only when a request waits: with none, which is
    // nearly every request, this is the one read of the waiting runs.
    if (!this.#harness.chatClientView(this.#session, []).queuedMessageIds) {
      return;
    }
    const view = this.#harness.chatClientView(
      this.#session,
      await this.#messages()
    );
    if (!view.queuedMessageIds) return;
    for (const connection of this.#webSockets.getConnections()) {
      send(connection, { type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES, ...view });
    }
  }

  /** The session's transcript: the host's view of it when it gives one. */
  async #messages(reread = false): Promise<UIMessage[]> {
    return this.#transcript
      ? [...(await this.#transcript(reread))]
      : this.#harness.session(this.#session).messages();
  }

  async #broadcastTranscript(except?: string, reread = false): Promise<void> {
    // With no tab to send it to, the transcript is not read.
    const tabs = [...this.#webSockets.getConnections()].filter(
      (connection) => connection.id !== except
    );
    if (tabs.length === 0) return;
    const view = this.#harness.chatClientView(
      this.#session,
      await this.#messages(reread)
    );
    for (const connection of tabs) {
      send(connection, { type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES, ...view });
    }
  }
}
