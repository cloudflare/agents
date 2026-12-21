/**
 * Think's messengers, on Channels. Each messenger from
 * `getMessengers()` takes its webhooks through Think's Chat SDK `Chat` (the
 * release's state rows: subscriptions, thread locks, queued messages),
 * which decides what is answered, and where, as in Think. An event answered
 * here (`conversation: "self"`) joins the harness's default session through
 * `Channels.forHarness`, and its reply goes out through the messenger's Chat
 * SDK Channel as a delivery run, to the asking thread only. An event whose
 * conversation is a sub-agent's (`"thread"`, the default, or a resolver's
 * target) is answered there, and this object posts the reply to the thread
 * in a messenger reply run, as Think does.
 *
 * Durable: each turn's asker in KV until the turn settles (with Chat SDK
 * state, Channels' Streams and KV, and the deliveries' runs). In memory:
 * the definitions, the `Chat`, and the turns webhooks wait on.
 */

import type { UIMessage } from "ai";
import type { Adapter, Chat, Thread as ChatThread } from "chat";
import type { ThinkHarness } from "agents/harness/think";
import type { StreamCallback } from "../turn-types";
import {
  chatSdkChannel,
  deliverToSurfaces,
  sendDelivery
} from "agents/internal";
import {
  RECOVERED_REPLY_SINK,
  recoveredReplyId,
  recoveredReplyOutcome,
  type RecoveredReplyClaim,
  type RecoveredReplyPost
} from "../messengers/recovered-reply";
import {
  Channels,
  type ChannelMessageSurface,
  type ChannelsHost,
  type ConversationUpdate
} from "agents/experimental/channels";

/** A Channels turn's status, from its update. */
type TurnStatus = Extract<ConversationUpdate, { type: "turn" }>["turn"];

/** A message's text, its text parts joined. */
function messageText(message: UIMessage | undefined): string {
  return (message?.parts ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}
import { Streams } from "agents/streams";
import type { Tasks } from "agents/tasks";
import {
  createMessengerChat,
  defaultConversationName,
  drainStrandedQueue,
  reviveMessengerThread,
  idempotencyKeyForEvent,
  normalizeMessengers,
  recoveredReplyPosts,
  withMessengerQueueTtl,
  type MessengerConcurrency,
  type MessengerThinkTarget,
  type NormalizedMessengerDefinition,
  type ThinkMessengers
} from "../messengers/chat-sdk";
import {
  deliverMessengerReply,
  ERROR_MESSENGER_RESPONSE,
  INTERRUPTED_MESSENGER_RESPONSE,
  messengerReplyRecoveryMode,
  reviveMessengerEvent
} from "../messengers/delivery";
import {
  RELEASED_REPLY_DEFINITION,
  registerMessengerReplySink,
  releasedSnapshot,
  sendMessengerReply,
  type RecordReplyStage,
  postApology
} from "../messengers/reply-task";
import {
  messengerContextFromEvent,
  serializableMessengerEvent,
  toMessengerUserMessage,
  type MessengerContext,
  type MessengerEvent
} from "../messengers/events";

/**
 * A capability installed before Think can know whether its app has any
 * messengers: it does nothing at startup, and starts (its schema, its
 * reads) only when the first messenger is mounted. An agent with no
 * messengers never pays for it.
 */
class StreamsStartedOnDemand extends Streams {
  #wanted = false;
  override async onStart(): Promise<void> {
    if (this.#wanted) await super.onStart();
  }
  /** Run the start that was held back. */
  async startNow(): Promise<void> {
    if (this.#wanted) return;
    this.#wanted = true;
    await super.onStart();
  }
}

/** As {@link StreamsStartedOnDemand}, for Channels. */
class ChannelsStartedOnDemand extends Channels {
  #wanted = false;
  override async onStart(): Promise<void> {
    if (this.#wanted) await super.onStart();
  }
  /** Run the start that was held back. */
  async startNow(): Promise<void> {
    if (this.#wanted) return;
    this.#wanted = true;
    await super.onStart();
  }
}

/** @internal */
export type ThinkMessengerChannels = {
  readonly channels: Channels;
  /**
   * Mount the app's messengers, once: called when Think has started far
   * enough to read them (after its session, context and transcript). With
   * none, nothing is started and nothing is read or written.
   */
  fill(messengers: ThinkMessengers): Promise<void>;
  /** Take a webhook for a messenger; `undefined` when none owns its path. */
  receive(request: Request): Promise<Response | undefined>;
  /** The messengers' ids. */
  readonly ids: readonly string[];
  /**
   * The messenger whose webhook sent user message `messageId`, while its
   * turn runs (the message's id is its event's).
   */
  channelOf(messageId: string): string | undefined;
  /** The messenger context of user message `messageId`, while its turn runs. */
  contextOf(messageId: string): MessengerContext | undefined;
  /** Post one piece of a recovered reply with this object's messenger. */
  deliverRecoveredReply(input: RecoveredReplyPost): Promise<{ chunks: number }>;
  /** Where a notice to messenger `id`'s `thread` is posted, if anywhere. */
  noticeSurface(
    id: string,
    thread: string | undefined
  ):
    | { post(text: string | { markdown: string }): Promise<unknown> }
    | undefined;
};

type ChannelEvent = Parameters<Channels["receive"]>[0];
type MessagePart = Extract<
  ChannelEvent,
  { type: "message" }
>["message"]["parts"][number];

/**
 * The messengers as Channels, or `undefined` when there are none. Only the
 * root object takes their webhooks, as in Think; whether this one is the
 * root is known only once it started (a sub-agent learns its path then), so
 * it is asked per request, and a sub-agent's Channels stay idle.
 *
 * @internal
 */
export function messengerChannels(options: {
  harness: ThinkHarness;
  tasks: Tasks;
  /** Whether this object is the root, not a sub-agent. */
  root(): boolean;
  /** Where each turn's asker is kept, so a reply after a reset finds it. */
  kv: SyncKvStorage;
  /** Where think@0.24.0 kept the replies it left unfinished. */
  storage: DurableObjectStorage;
  /** The Think object: Chat SDK state lives on its sub-agents. */
  parent: unknown;
  /** Read when the first webhook arrives, as Think reads it at start. */
  concurrency(): MessengerConcurrency;
  /**
   * The sub-agent a thread's conversation is in (`conversation: "thread"`,
   * the default, or a resolver's `subagent` target), as in Think: this
   * class unless the target names another.
   */
  subAgent(
    agentClass: unknown,
    name: string
  ): Promise<Required<MessengerThinkTarget>>;
}): ThinkMessengerChannels {
  // Empty until `fill()`: the app's messengers are read once Think has
  // started far enough for its `getMessengers()` to run, after this was
  // installed.
  const definitions: NormalizedMessengerDefinition[] = [];
  /**
   * The deliveries' first attempts of each operation, collected for every
   * answer waiting on it.
   */
  const attempts = new Map<string, Set<Promise<void>[]>>();
  /** Each waiting answer's operation, told when Channels settles the turn. */
  const settled = new Map<string, Set<() => void>>();
  let turnsHost: ChannelsHost | undefined;
  const streams = new StreamsStartedOnDemand({ name: "think-messengers" });
  /** Each running turn's first response in this isolate. */
  const firstResponses = new Map<string, string>();
  /**
   * Turns whose model call failed and was tried again in this isolate, with
   * what their first attempt had written: the later attempts are not
   * delivered live, but posted once the turn settles, as Think posts a
   * recovered reply (the rest of the answer, the apology, or the
   * empty-response text). A reset's rerun, in a new isolate, streams.
   */
  const retried = new Map<string, Promise<string>>();

  /** The text of saved message `id`, or "" when there is none. */
  async function textOf(id: string | undefined): Promise<string> {
    if (id === undefined) return "";
    const messages = await options.harness.session().messages();
    return messageText(messages.find((message) => message.id === id));
  }

  /** The text response `responseId` streamed (what went out live). */
  async function partialText(responseId: string): Promise<string> {
    let text = "";
    for await (const { chunk } of streams.read(responseId)) {
      const delta = chunk as { type?: unknown; delta?: unknown };
      if (delta.type === "text-delta" && typeof delta.delta === "string") {
        text += delta.delta;
      }
    }
    return text;
  }

  /** Post a retried turn's reply to its asker, as Think posts a recovered one. */
  async function postRetried(
    asker: ChannelMessageSurface,
    turn: Extract<TurnStatus, { status: "settled" }>,
    partial: Promise<string>
  ): Promise<void> {
    const definition = definitions.find((d) => d.id === asker.channelKey);
    const threadId = (asker.address as { threadId?: unknown }).threadId;
    if (!definition || typeof threadId !== "string") return;
    const posted = await partial;
    const text = await textOf(turn.messageIds.at(-1));
    // Posted as a recovered reply is: a durable delivery that keeps its
    // cursor, so a rejected part does not hold back the parts after it.
    const claim: RecoveredReplyClaim = {
      messengerId: definition.id,
      threadId,
      partialText: posted
    };
    const outcome = recoveredReplyOutcome(
      claim,
      turn.outcome === "failed" ? "interrupted" : "completed",
      text
    );
    // A new delivery: its first attempt runs now, so the webhook that
    // waits on it holds the thread until the reply is posted.
    await sendDelivery(
      options.tasks,
      RECOVERED_REPLY_SINK,
      recoveredReplyId(`retried:${turn.startedBy}`),
      claim,
      undefined,
      {
        progress: {
          outcome: outcome.outcome,
          ...(outcome.text !== undefined && { text: outcome.text })
        }
      }
    );
  }

  /**
   * Watch `operation`'s turn from before Channels takes it. `settled()`
   * resolves once Channels settled the turn, after every update before it
   * was published (so the turn's deliveries started). It waits for the
   * harness first; a turn Channels settled already (a repeated event) is no
   * longer in its snapshot.
   */
  function watchTurn(operation: string): TurnWatch {
    let resolve!: () => void;
    const seen = new Promise<void>((r) => (resolve = r));
    const waiters = settled.get(operation) ?? new Set();
    settled.set(operation, waiters.add(resolve));
    const release = () => {
      waiters.delete(resolve);
      if (waiters.size === 0 && settled.get(operation) === waiters) {
        settled.delete(operation);
      }
    };
    return {
      release,
      async settled() {
        try {
          await options.harness.session().wait(operation);
          const host = turnsHost;
          const snapshot =
            host && (await host.snapshot(host.defaultConversation()));
          const open = snapshot?.turns.some(
            (turn) => turn.startedBy === operation && turn.status !== "settled"
          );
          if (open) await seen;
        } finally {
          release();
        }
      }
    };
  }

  const channels = new ChannelsStartedOnDemand({
    harness: options.harness,
    streams,
    channels: Object.fromEntries([
      // Sees each turn settle after every update before it was published
      // (so its deliveries started), for the answer that waits on it.
      [
        TURNS_KEY,
        {
          mount(host: ChannelsHost) {
            turnsHost = host;
          },
          publish(_conversationId: string, update: ConversationUpdate) {
            if (update.type === "turn" && update.turn.status === "running") {
              const { startedBy, responseId } = update.turn;
              const first = firstResponses.get(startedBy);
              if (first === undefined) {
                firstResponses.set(startedBy, responseId);
              } else if (
                first !== responseId &&
                !retried.has(startedBy) &&
                // Its webhook still waits here: the model call failed and
                // was tried again. A reset's rerun has no live webhook.
                attempts.has(startedBy)
              ) {
                retried.set(startedBy, partialText(first));
              }
            }
            if (update.type === "turn" && update.turn.status === "settled") {
              const startedBy = update.turn.startedBy;
              firstResponses.delete(startedBy);
              const partial = retried.get(startedBy);
              retried.delete(startedBy);
              const kept = options.kv.get<ChannelMessageSurface>(
                askerKey(startedBy)
              );
              if (partial && kept) {
                const posting = postRetried(kept, update.turn, partial);
                // The answer that waits on the turn waits on this too.
                const waiting = attempts.get(startedBy);
                if (waiting) {
                  for (const mine of waiting) mine.push(posting);
                } else {
                  void posting.catch((error: unknown) =>
                    console.error(
                      "[Think] A retried reply was not posted",
                      error
                    )
                  );
                }
              }
              // A turn no webhook here waits on is one a reset cut off and
              // the harness ran again: the Chat handler that held its thread
              // died with the reset, so what queued behind it is drained, as
              // Think drains it after recovering a reply.
              const asker = options.kv.get<ChannelMessageSurface>(
                askerKey(startedBy)
              );
              if (asker && !attempts.has(startedBy)) {
                drainLater(asker);
              }
              // Its replies have started: the asker is not read again.
              options.kv.delete(askerKey(startedBy));
              options.kv.delete(contextKey(startedBy));
              for (const resolve of settled.get(update.turn.startedBy) ?? []) {
                resolve();
              }
            }
          }
        }
      ]
    ])
  });

  /** Failure notices being posted (see `onGiveUp` below). */
  const notices = new Map<string, Set<Promise<void>>>();

  /** The Channel one messenger's replies are delivered through. */
  const channelOfMessenger = (definition: NormalizedMessengerDefinition) => {
    const channel = chatSdkChannel({
      adapter: definition.adapter,
      name: definition.adapterName,
      path: definition.path,
      // The Chat below owns the adapter's webhooks and its chat
      // instance; this Channel only sends.
      initialize: () => chat().initialize(),
      ...(definition.userName && { userName: definition.userName })
    });
    return deliverToSurfaces(channel, {
      tasks: options.tasks,
      // A reply whose post the provider failed is not posted again (part
      // of it may be in the thread): the thread is told it could not be
      // answered, as when the reply runs in the thread's sub-agent and
      // as in 0.24.
      onGiveUp: (delivery) => {
        const notice = Promise.resolve(
          channel.deliver?.(
            delivery.surface,
            {
              markdown:
                definition.delivery?.errorResponseText ??
                ERROR_MESSENGER_RESPONSE
            },
            { delivery: { deliveryId: `${delivery.responseId}:not-sent` } }
          )
        ).then(
          () => undefined,
          (error: unknown) => {
            console.error("[Think] Messenger failure notice failed", error);
          }
        );
        // The event's handler waits for it before it lets the thread go,
        // so the notice is not overtaken by the next message's reply.
        // Its own thread only: another thread's handler does not wait.
        const thread = JSON.stringify(delivery.surface);
        const pending = notices.get(thread) ?? new Set();
        notices.set(thread, pending.add(notice));
        void notice.finally(() => {
          pending.delete(notice);
          if (pending.size === 0 && notices.get(thread) === pending) {
            notices.delete(thread);
          }
        });
        return notice;
      },
      // Every thread shares the default session, as in Think: a reply
      // goes to the thread whose message started its turn, only.
      asker: (startedBy) =>
        retried.has(startedBy)
          ? undefined
          : options.kv.get<ChannelMessageSurface>(askerKey(startedBy)),
      sending: (startedBy, attempt) =>
        attempts.get(startedBy)?.forEach((mine) => mine.push(attempt))
    });
  };

  /**
   * Answer one event the Chat routed here: it joins the default session,
   * and the handler (holding the thread's lock, as in Think) returns once
   * Channels settled the turn and its deliveries' first attempts ended (one
   * that failed and waits to retry is not waited for).
   */
  async function answer(
    definition: NormalizedMessengerDefinition,
    event: MessengerEvent
  ): Promise<void> {
    const eventId = idempotencyKeyForEvent(event);
    const author = event.message?.author ?? event.action?.user;
    const threadId = event.thread.id;
    const surface: ChannelMessageSurface = {
      channelKey: definition.id,
      version: 1,
      address: { threadId },
      label: `${definition.adapterName} · ${threadId}`,
      key: threadId
    };
    const mine: Promise<void>[] = [];
    const waiting = attempts.get(eventId) ?? new Set();
    attempts.set(eventId, waiting.add(mine));
    // Watched before Channels takes it, so its settling is seen.
    const turn = watchTurn(eventId);
    try {
      options.kv.put(askerKey(eventId), surface);
      // As in Think, the turn's messenger context, from the event.
      options.kv.put(contextKey(eventId), messengerContextFromEvent(event));
      await channels.receive(
        {
          type: "message",
          eventId,
          message: {
            id: eventId,
            role: "user",
            parts: messageParts(
              toMessengerUserMessage(event, definition.channelSpeakerLabel)
            )
          }
        },
        {
          route: definition.id,
          participant: {
            id: `${definition.adapterName}:${author?.userId ?? "unknown"}`
          },
          surface
        }
      );
      await turn.settled();
      await Promise.all(mine);
      // A delivery given up tells the thread before the thread is let go.
      await Promise.all(notices.get(JSON.stringify(surface)) ?? []);
      // Also here: a repeated event's turn settled before it came, and will
      // not settle again.
      options.kv.delete(askerKey(eventId));
      options.kv.delete(contextKey(eventId));
    } finally {
      turn.release();
      waiting.delete(mine);
      if (waiting.size === 0 && attempts.get(eventId) === waiting) {
        attempts.delete(eventId);
      }
    }
  }

  // TEMPORARY: remove in the next minor after this ships. A reply
  // think@0.24.0 left unfinished: answered again if no text of it went out,
  // apologized for if some did, as Think does; a completed one posts
  // nothing more.
  options.tasks.register(RELEASED_REPLY_DEFINITION, async (_input, step) => {
    const key = `__cf_messenger_recovery:${step.id}`;
    const kept = await options.storage.get(key);
    const snapshot = releasedSnapshot(kept);
    const event = snapshot && reviveMessengerEvent(snapshot.event);
    const definition =
      event && definitions.find((d) => d.id === event.messengerId);
    if (snapshot && event && definition) {
      const mode = messengerReplyRecoveryMode(snapshot.stage);
      try {
        if (mode === "answer") await answer(definition, event);
        if (mode === "apologize") {
          await chat().initialize();
          const { adapter } = definition;
          await postApology(
            {
              post: (markdown) =>
                adapter.postMessage(event.thread.id, { markdown })
            },
            definition.delivery?.interruptedResponseText ??
              INTERRUPTED_MESSENGER_RESPONSE,
            definition.delivery?.errorResponseText ?? ERROR_MESSENGER_RESPONSE,
            // The reply is over: a restart does not apologize again. The
            // snapshot stays, as completed, so that restart still knows
            // the thread whose queue it has to answer.
            () =>
              options.storage.put(key, {
                ...(kept as object),
                stage: "completed"
              })
          );
        }
      } finally {
        // As Think does after recovering a reply, even one that failed:
        // what queued behind it is answered, whatever the reply's stage.
        drainThread(definition, event.thread.id);
      }
    }
    await options.storage.delete(key);
  });

  // A recovered reply is posted as Think posts it (the sink is the
  // released-replies module's): the rest of the answer, from its cursor,
  // the apology, or the empty-response text.
  /** Post piece `input.chunk` of a recovered reply; how many there are. */
  async function deliverRecoveredReply(
    input: RecoveredReplyPost
  ): Promise<{ chunks: number }> {
    const definition = definitions.find((d) => d.id === input.messengerId);
    if (!definition) return { chunks: 0 };
    const posts = recoveredReplyPosts(definition, input);
    const post = posts[input.chunk];
    if (post !== undefined) {
      await chat().initialize();
      await definition.adapter.postMessage(input.threadId, post);
    }
    return { chunks: posts.length };
  }

  /** Drain the thread `asker` names, in the background. */
  function drainLater(asker: ChannelMessageSurface): void {
    const definition = definitions.find((d) => d.id === asker.channelKey);
    const threadId = (asker.address as { threadId?: unknown }).threadId;
    if (!definition || typeof threadId !== "string") return;
    drainThread(definition, threadId);
  }

  /** Drain `threadId`'s stranded queue, in the background. */
  function drainThread(
    definition: NormalizedMessengerDefinition,
    threadId: string
  ): void {
    const drain = () => drainStrandedQueue(chat(), definition, threadId);
    const keepAlive = (
      options.parent as {
        keepAliveWhile?: <T>(fn: () => Promise<T>) => Promise<T>;
      }
    ).keepAliveWhile;
    const running = keepAlive ? keepAlive.call(options.parent, drain) : drain();
    void running.catch((error: unknown) => {
      console.error(
        `[Think] Failed to drain messages queued on ${threadId}`,
        error
      );
    });
  }

  /**
   * Where an event's conversation is, as Think resolves it: here
   * (`"self"`), or a sub-agent's turn this object posts the reply of.
   */
  async function conversationOf(
    definition: NormalizedMessengerDefinition,
    event: MessengerEvent
  ): Promise<Required<MessengerThinkTarget> | "self"> {
    const conversation = definition.conversation ?? "thread";
    const target =
      typeof conversation === "function"
        ? await conversation(event)
        : conversation === "self"
          ? { target: "self" as const }
          : {
              name: defaultConversationName(event),
              target: "subagent" as const
            };
    if (target.target === "self") return "self";
    const stub = await options.subAgent(target.agentClass, target.name);
    // A live thread cannot cross the sub-agent RPC boundary.
    return {
      cancelChat: (requestId, reason) => stub.cancelChat(requestId, reason),
      chat: (userMessage, callback) => stub.chat(userMessage, callback),
      chatWithMessengerContext: (userMessage, callback, context) =>
        stub.chatWithMessengerContext(userMessage, callback, context)
    };
  }

  /**
   * Post a sub-agent's answer to `event` to its thread, as Think does. A
   * model call the sub-agent tried again after a transient failure, once
   * some text had streamed, is posted as Think posts a recovered reply: the
   * streamed part ends as it is, and the rest follows as its own post (or
   * the apology, if the retry failed).
   */
  async function replyFrom(
    target: Required<MessengerThinkTarget>,
    definition: NormalizedMessengerDefinition,
    event: MessengerEvent,
    thread: ChatThread,
    record: RecordReplyStage
  ): Promise<void> {
    const retried = { interrupted: false, rest: "", failed: false };
    const follow = (callback: StreamCallback): StreamCallback => {
      let streamed = false;
      return {
        onStart: (start) => callback.onStart(start),
        onEvent(json) {
          const chunk = JSON.parse(json) as { type?: string; delta?: string };
          if (retried.interrupted) {
            if (chunk.type === "text-delta") retried.rest += chunk.delta ?? "";
            return;
          }
          if (chunk.type === "text-delta" && chunk.delta) streamed = true;
          return callback.onEvent(json);
        },
        onDone: () => (retried.interrupted ? undefined : callback.onDone()),
        onError(error) {
          if (!retried.interrupted) return callback.onError(error);
          retried.failed = true;
        },
        // The sub-agent tries a cut model call again within the turn, and
        // goes on from where the cut attempt stopped. Before any text
        // there is nothing to end: the retry is the reply.
        onInterrupted(info) {
          if (!streamed || retried.interrupted) return;
          retried.interrupted = true;
          return callback.onInterrupted?.(info);
        }
      };
    };
    await deliverMessengerReply({
      event,
      onStage: record,
      policy: definition.delivery,
      snapshotEvent: serializableMessengerEvent(event),
      surface: thread,
      target: {
        cancelChat: target.cancelChat,
        chat: (message, callback) => target.chat(message, follow(callback)),
        chatWithMessengerContext: (message, callback, context) =>
          target.chatWithMessengerContext(message, follow(callback), context)
      },
      userMessage: toMessengerUserMessage(event, definition.channelSpeakerLabel)
    });
    if (!retried.interrupted) return;
    const posts =
      retried.failed || retried.rest === ""
        ? [
            definition.delivery?.interruptedResponseText ??
              INTERRUPTED_MESSENGER_RESPONSE
          ]
        : (definition.delivery?.splitText?.(retried.rest) ?? [retried.rest]);
    for (const post of posts) await thread.post(post);
  }

  /**
   * Answer an event the Chat routed here where its conversation is. In a
   * sub-agent's, as in Think: the sub-agent runs the turn, and this object
   * posts what it streams to the thread, in a reply run that a reset
   * answers again, or apologizes for, by the stage it reached.
   */
  async function route(
    definition: NormalizedMessengerDefinition,
    event: MessengerEvent,
    thread: ChatThread
  ): Promise<void> {
    const target = await conversationOf(definition, event);
    if (target === "self") return answer(definition, event);
    await sendMessengerReply(options.tasks, idempotencyKeyForEvent(event), {
      payload: {
        event: serializableMessengerEvent(event),
        thread: thread.toJSON()
      },
      answer: (record) => replyFrom(target, definition, event, thread, record)
    });
  }

  registerMessengerReplySink(options.tasks, () => ({
    async recoverReply(payload, stage, record) {
      const event = reviveMessengerEvent(payload.event);
      const definition = definitions.find((d) => d.id === event.messengerId);
      if (!definition) {
        throw new Error(
          `No messenger definition found for recovered messenger ${event.messengerId}`
        );
      }
      await chat().initialize();
      const thread = reviveMessengerThread(chat(), definition, payload.thread);
      const mode = messengerReplyRecoveryMode(stage);
      if (mode === "answer") {
        const target = await conversationOf(definition, event);
        if (target === "self") await answer(definition, event);
        else await replyFrom(target, definition, event, thread, record);
      }
      if (mode === "apologize") {
        // As Think posts it: plain text.
        await postApology(
          thread,
          definition.delivery?.interruptedResponseText ??
            INTERRUPTED_MESSENGER_RESPONSE,
          definition.delivery?.errorResponseText ?? ERROR_MESSENGER_RESPONSE,
          () => record("completed")
        );
        record("completed");
      }
    },
    drainAfterRecovery(payload) {
      const definition = definitions.find(
        (d) => d.id === payload.event.messengerId
      );
      if (definition) drainThread(definition, payload.event.thread.id);
    }
  }));

  let made: Chat<Record<string, Adapter>> | undefined;
  const chat = () =>
    (made ??= createMessengerChat({
      definitions,
      concurrency: withMessengerQueueTtl(options.concurrency()),
      parent: options.parent,
      onEvent: (definition, event, thread) => route(definition, event, thread)
    }));

  return {
    channels,
    get ids() {
      return definitions.map((definition) => definition.id);
    },
    async fill(messengers) {
      if (definitions.length > 0) {
        throw new Error("The messengers are already mounted");
      }
      const declared = normalizeMessengers(messengers);
      if (declared.some((definition) => definition.id === TURNS_KEY)) {
        throw new Error(`"${TURNS_KEY}" is reserved and is not a messenger id`);
      }
      if (declared.length === 0) return;
      for (const definition of declared) {
        channels.internal_addChannel(
          definition.id,
          channelOfMessenger(definition)
        );
        definitions.push(definition);
      }
      // The start held back until there was a messenger to start for.
      await streams.startNow();
      await channels.startNow();
    },
    channelOf(messageId) {
      return options.kv.get<ChannelMessageSurface>(askerKey(messageId))
        ?.channelKey;
    },
    contextOf(messageId) {
      return options.kv.get<MessengerContext>(contextKey(messageId));
    },
    deliverRecoveredReply,
    noticeSurface(id, thread) {
      const definition = definitions.find((d) => d.id === id);
      if (!definition || thread === undefined) return undefined;
      return {
        async post(text) {
          await chat().initialize();
          // A string goes as plain text, as Think posts it.
          return definition.adapter.postMessage(thread, text);
        }
      };
    },
    async receive(request) {
      if (!options.root()) return undefined;
      const pathname = new URL(request.url).pathname;
      const definition = definitions.find((d) => d.path === pathname);
      if (!definition) return undefined;
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      // Think's webhook check comes first: a request it refuses never
      // reaches the adapter.
      if (definition.verifyWebhook !== false) {
        const verdict = await definition.verifyWebhook(
          request.clone() as Request
        );
        if (verdict instanceof Response) return verdict;
        if (verdict === false) {
          return new Response("Unauthorized", { status: 401 });
        }
      }
      return chat().webhooks[definition.adapterName](request);
    }
  };
}

type TurnWatch = { settled(): Promise<void>; release(): void };

/** The key of the Channel that watches turns settle; not a messenger id. */
const TURNS_KEY = "think:turns";

function contextKey(eventId: string): string {
  return `cf_think_messenger_context:${eventId}`;
}

function askerKey(eventId: string): string {
  return `cf_think_messenger_asker:${eventId}`;
}

/** The user message Think builds for an event, as Channels message parts. */
function messageParts(message: UIMessage): MessagePart[] {
  const parts: MessagePart[] = [];
  for (const part of message.parts) {
    if (part.type === "text") parts.push({ type: "text", text: part.text });
    else if (part.type === "file") {
      parts.push({
        type: "file",
        url: part.url,
        mediaType: part.mediaType,
        ...(part.filename !== undefined && { filename: part.filename })
      });
    }
  }
  return parts;
}
