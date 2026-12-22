import type { LanguageModel, ToolSet, UIMessage } from "ai";
import { tool } from "ai";
import { z } from "zod";
import type { ChatRecoveryContext, ChatRecoveryOptions } from "agents/chat";
import type { Adapter, Chat, ChatInstance } from "chat";
import { Message, parseMarkdown } from "chat";
import { Think } from "../../think";
import type { TurnConfig, TurnContext } from "../../think";
import { releaseDelivery, sendDelivery } from "agents/internal";
import { recoveredReplyId } from "../../messengers/recovered-reply";
import {
  messengerReplySink,
  recoverMessengerReply,
  sendMessengerReply
} from "../../messengers/reply-task";
import { telegramMessenger } from "../../messengers/telegram";
import { messengerChannel } from "../../channels";
import type { ThinkChannels } from "../../channels";
import {
  chatSdkMessenger,
  serializableMessengerEvent,
  type MessengerEvent,
  type ThinkMessengerRuntime,
  type ThinkMessengers
} from "../../messengers";

const fakeAdapter = {
  channelIdFromThreadId(threadId: string) {
    return threadId;
  },
  decodeThreadId(threadId: string) {
    return threadId;
  },
  deleteMessage() {
    return Promise.resolve();
  },
  editMessage() {
    return Promise.resolve({ id: "edited", raw: {}, threadId: "fake" });
  },
  encodeThreadId(threadId: string) {
    return threadId;
  },
  fetchMessages() {
    return Promise.resolve({ messages: [] });
  },
  fetchThread(threadId: string) {
    return Promise.resolve({
      channelId: threadId,
      id: threadId,
      isDM: false,
      metadata: {}
    });
  },
  handleWebhook() {
    return Promise.resolve(new Response("messenger"));
  },
  initialize() {
    return Promise.resolve();
  },
  postMessage() {
    return Promise.resolve({ id: "posted", raw: {}, threadId: "fake" });
  },
  removeReaction() {
    return Promise.resolve();
  },
  addReaction() {
    return Promise.resolve();
  },
  userName: "fake_bot"
} as unknown as Adapter;

/** Webhook body for {@link ThinkMessengerDeliveryTestAgent}. */
export interface FakeMessengerWebhook {
  author?: { fullName: string; userId: string };
  id: string;
  isMention?: boolean;
  text: string;
  threadId: string;
}

/**
 * Several messages delivered as one burst: the first takes the thread lock,
 * the rest are processed in-process while it waits out the burst window, so
 * outer request latency cannot push them past the window.
 */
export interface FakeMessengerBurstWebhook {
  burst: FakeMessengerWebhook[];
}

function lastUserText(prompt: unknown): string {
  const messages = Array.isArray(prompt) ? [...prompt].reverse() : [];
  const user = messages.find(
    (message: { role?: string }) => message.role === "user"
  ) as { content?: Array<{ type: string; text?: string }> } | undefined;
  return (user?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("");
}

/** Every user message's text in a model prompt, oldest first. */
function userTexts(prompt: unknown): string[] {
  const messages = Array.isArray(prompt) ? prompt : [];
  return messages
    .filter((message: { role?: string }) => message.role === "user")
    .map((message: { content?: Array<{ type: string; text?: string }> }) =>
      (message.content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("")
    );
}

function hasToolResult(prompt: unknown): boolean {
  return (
    Array.isArray(prompt) &&
    prompt.some((message: { role?: string }) => message.role === "tool")
  );
}

/** One model step that calls the `notify` tool. */
function notifyToolCallStream(): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({
        type: "tool-call",
        toolCallId: "notify-1",
        toolName: "notify",
        input: "{}"
      });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "tool-calls", raw: undefined },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 }
        }
      });
      controller.close();
    }
  });
}

/**
 * Drives real messenger replies end to end: each webhook is handed to the
 * runtime's own `Chat` (concurrency strategy, handlers, delivery), the model
 * reply streams back through the adapter's post/edit fallback, and both what
 * the model was asked and what the adapter sent are recorded in agent SQL.
 * Thread ids starting with `fake:dm` are direct messages.
 */
type RecoveryMode = "self" | "thread" | "exhaust" | "twice" | "empty" | "later";

/** The lock TTL of a `slow-` thread (the Chat SDK's is 30s). */
export const LOCK_TTL_FOR_TEST_MS = 3000;

export class ThinkMessengerDeliveryTestAgent extends Think {
  private _lockExtensions = 0;
  private _chat: ChatInstance | undefined;
  private _streamCalls = 0;
  override chatRecovery = { maxAttempts: 2 };

  /**
   * A test can hold the next onChatRecovery, to cut the recovery attempt
   * there with a reset, as the platform does during a deploy.
   */
  override async onChatRecovery(
    _ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    if (this.ctx.storage.kv.get<boolean>("test:hold-recovery")) {
      this.ctx.storage.kv.delete("test:hold-recovery");
      this.ctx.storage.kv.put("test:recovery-held", true);
      await new Promise<never>(() => {});
    }
    return {};
  }

  async holdRecoveryOnceForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:hold-recovery", true);
  }

  async recoveryHeldForTest(): Promise<boolean> {
    return this.ctx.storage.kv.get<boolean>("test:recovery-held") === true;
  }

  /** Reset this agent's isolate, as an eviction or a deploy does. */
  async resetIsolateForTest(): Promise<void> {
    this.ctx.abort("test: forced reset");
  }

  /**
   * #2106: an agent named `recover-<mode>-…` fails its first model stream
   * mid-reply with an error classified as transient (`recover-exhaust-…`:
   * every stream; `recover-twice-…`: the first recovery too;
   * `recover-empty-…`: fails before any text, and recovery has none;
   * `recover-later-…`: a newer assistant message lands as recovery
   * completes), and
   * `recover-thread-…` answers in a per-thread sub-agent, which inherits the
   * mode from its parent's name.
   */
  private _recoveryMode(): RecoveryMode | undefined {
    const name = this.parentPath.at(-1)?.name ?? this.name;
    const mode = /^recover-(self|thread|exhaust|twice|empty|later)-/.exec(
      name
    )?.[1];
    return mode as RecoveryMode | undefined;
  }

  protected override _emit(
    type: Parameters<Think["_emit"]>[0],
    payload?: Record<string, unknown>
  ): void {
    super._emit(type, payload);
    if (
      type === "chat:recovery:completed" &&
      typeof payload?.incidentId === "string"
    ) {
      this._stagedAtCompletion = Promise.resolve(
        this._recoveredReplyState(payload.incidentId)
      );
    }
    if (
      type === "chat:recovery:completed" &&
      this._recoveryMode() === "later"
    ) {
      // Through the public view.
      (this.messages as UIMessage[]).push({
        id: crypto.randomUUID(),
        role: "assistant",
        parts: [{ type: "text", text: "a later reply" }]
      });
    }
  }

  override classifyChatError(): "transient" | undefined {
    return this._recoveryMode() ? "transient" : undefined;
  }

  private _releaseSlowModel = () => {};
  private readonly _slowModelHeld = new Promise<void>((resolve) => {
    this._releaseSlowModel = resolve;
  });

  /** Let a `slow-…` agent's model calls, held and later, run on. */
  /** How many times the heartbeat has extended a `slow-` thread's lock. */
  lockExtensionsForTest(): number {
    return this._lockExtensions;
  }

  releaseSlowModelForTest(): void {
    this._releaseSlowModel();
  }

  override getModel(): LanguageModel {
    const record = (text: string) => this._record("prompt", text);
    const recordEnd = (text: string) => this._record("stream-end", text);
    // A `threads-…` agent (or a thread's sub-agent of one) also records each
    // call's user history.
    const recordHistory = (
      this.parentPath.at(-1)?.name ?? this.name
    ).startsWith("threads-")
      ? (text: string) => this._record("history", text)
      : () => {};
    const mode = this._recoveryMode();
    const nextCall = () => ++this._streamCalls;
    // The agent's own name, or its parent's for a thread's sub-agent: the
    // modes below follow the agent the test named.
    const named = this.parentPath.at(-1)?.name ?? this.name;
    // An agent named `reset-…` resets in its first model call, mid-reply.
    // A thread's sub-agent resets its parent, which takes the sub-agent with
    // it, as a deploy does.
    const resetObject = async (reason: string) => {
      if (this.parentPath.length === 0) this.ctx.abort(reason);
      else
        await (
          this.env as unknown as {
            ThinkMessengerDeliveryTestAgent: DurableObjectNamespace<ThinkMessengerDeliveryTestAgent>;
          }
        ).ThinkMessengerDeliveryTestAgent.getByName(
          named
        ).resetIsolateForTest();
    };
    const resetOnce = /^(tg-(configured-)?)?reset-/.test(named)
      ? async () => {
          if (this.ctx.storage.kv.get("reset-done")) return;
          this.ctx.storage.kv.put("reset-done", true);
          await this.ctx.storage.sync();
          await resetObject("reset mid-reply");
        }
      : undefined;
    // An agent named `tg-resetmid-…` resets once its first text reached the
    // chat as a draft, mid-answer.
    const bot = named;
    const resetMidOnce =
      /^tg-resetmid-/.test(named) && !this.ctx.storage.kv.get("reset-done")
        ? async () => {
            this.ctx.storage.kv.put("reset-done", true);
            for (;;) {
              const calls = (await (
                await fetch(`https://fake-telegram.test/__calls?bot=${bot}`)
              ).json()) as Array<{ method: string }>;
              if (calls.some((call) => call.method.includes("Draft"))) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await this.ctx.storage.sync();
            await resetObject("reset mid-answer");
          }
        : undefined;
    // An agent named `slow-…` holds each model call until the test releases
    // it (`releaseSlowModelForTest`).
    // An agent named `queue-slowreset-…` holds its first model call until
    // the test releases it, then resets, mid-reply.
    const slowReset =
      this.name.startsWith("queue-slowreset-") &&
      !this.ctx.storage.kv.get("reset-done")
        ? async () => {
            this.ctx.storage.kv.put("reset-done", true);
            await this.ctx.storage.sync();
            this.ctx.abort("reset mid-reply");
          }
        : undefined;
    const slow = this.name.startsWith("slow-") || slowReset !== undefined;
    const held = () => this._slowModelHeld;
    // An agent named `notice-tool-…` calls its `notify` tool first.
    const callsNotifyTool = this.name.startsWith("notice-tool-");
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "messenger-delivery-mock",
      supportedUrls: {},
      doGenerate() {
        throw new Error("doGenerate not implemented in mock");
      },
      async doStream(options: { prompt: unknown }) {
        const prompt = lastUserText(options.prompt);
        if (callsNotifyTool && !hasToolResult(options.prompt)) {
          return { stream: notifyToolCallStream() };
        }
        record(prompt);
        recordHistory(userTexts(options.prompt).join("|"));
        await resetOnce?.();
        if (slow) {
          await held();
          recordEnd(prompt);
          await slowReset?.();
        }
        const call = nextCall();
        if (named.startsWith("stall-") && call === 1) {
          // Never sends a chunk; ends when the watchdog aborts the call.
          return {
            stream: new ReadableStream({
              start() {}
            })
          };
        }
        const fails =
          mode === "exhaust" ||
          (mode !== undefined && call === 1) ||
          (mode === "twice" && call === 2);
        const failDelta =
          mode === "empty" ? "" : call === 1 ? "Got " : "it was ";
        const deltas =
          mode === "empty"
            ? []
            : mode === "twice"
              ? ["successful"]
              : mode
                ? ["it"]
                : ["Got ", "it"];
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t" });
            if (fails) {
              if (failDelta) {
                controller.enqueue({
                  type: "text-delta",
                  id: "t",
                  delta: failDelta
                });
              }
              controller.enqueue({
                type: "error",
                error: new Error("upstream connection reset")
              });
              controller.close();
              return;
            }
            let first = true;
            for (const delta of deltas) {
              controller.enqueue({ type: "text-delta", id: "t", delta });
              if (first && resetMidOnce) await resetMidOnce();
              first = false;
            }
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0
                },
                outputTokens: { total: 1, text: 1, reasoning: 0 }
              }
            });
            controller.close();
          }
        });
        return { stream };
      }
    } as LanguageModel;
  }

  /** A `notice-tool-…` agent's tool posts a notice naming no channel. */
  override getTools(): ToolSet {
    if (!this.name.startsWith("notice-tool-")) return {};
    return {
      notify: tool({
        description: "Post a notice",
        inputSchema: z.object({}),
        execute: async () => {
          await this.deliverNotice("tool notice");
          return "posted";
        }
      })
    };
  }

  /**
   * An agent named `configured-…` (or `tg-configured-…`) declares its
   * messenger in `configureChannels()` instead of `getMessengers()`.
   */
  /** Read by an `async-config-…` agent's `configureChannels()`. */
  readonly #asyncVoice = "ASYNC VOICE";

  // A native `async` override, as an app writes it: the Agent wraps such a
  // method to wait for the agent's start unless it is called from inside it.
  override async configureChannels(): Promise<ThinkChannels> {
    // An agent named `async-config-…` configures its channels
    // asynchronously, reading a private field before its first await.
    if (this.name.startsWith("async-config-")) {
      return (async () => {
        const instructions = this.#asyncVoice;
        await Promise.resolve();
        return {
          voice: {
            kind: "voice" as const,
            ingress: { transport: "voice" as const },
            instructions
          }
        };
      })();
    }
    // A `tg-configured-…` agent declares its Telegram messenger here.
    // An `async-msgr-…` agent declares its messenger in an async
    // configureChannels(), as think@0.24.0 allowed.
    if (this.name.startsWith("async-msgr-")) {
      return (async () => {
        await Promise.resolve();
        return { fake: messengerChannel(this._messengers().fake) };
      })();
    }
    if (this.name.startsWith("tg-configured-")) {
      return { telegram: messengerChannel(this._messengers().telegram) };
    }
    if (!this.name.startsWith("configured-")) return {};
    return { fake: messengerChannel(this._messengers().fake) };
  }

  private _messengerReads: Array<{
    session: string;
    workspace: string;
    blocks: number;
    messages: number;
  }> = [];

  /** The tables the messengers' own Streams created in this object. */
  async messengerTablesForTest(): Promise<string[]> {
    return this.sql<{ name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name LIKE '%think_messengers%'
    `.map((row) => row.name);
  }

  /** Store a user message, as an earlier turn would have. */
  async storeUserMessageForTest(id: string, text: string): Promise<void> {
    await this.session.appendMessage({
      id,
      role: "user",
      parts: [{ type: "text", text }]
    });
  }

  /** What each call of a `reads-…` agent's getMessengers() could read. */
  async messengerReadsForTest(): Promise<
    Array<{
      session: string;
      workspace: string;
      blocks: number;
      messages: number;
    }>
  > {
    return this._messengerReads;
  }

  override getMessengers(): ThinkMessengers {
    // A `rootonly-…` agent's messengers can only be read at the root, as an
    // app's may be (root-only env or state): Think never reads a
    // sub-agent's.
    if (this.name.startsWith("rootonly-") && this.parentPath.length > 0) {
      throw new Error("getMessengers() was read on a sub-agent");
    }
    // A `reads-…` agent's messengers read what Think has set up by the
    // time it reads them: each read throws if it is not there yet.
    if (this.name.startsWith("reads-")) {
      this._messengerReads.push({
        session: typeof this.session.sessionId,
        workspace: typeof this.workspace,
        blocks: this.context.getBlocks().length,
        messages: this.messages.length
      });
    }
    return this.name.startsWith("async-msgr-") ||
      this.name.startsWith("none-") ||
      this.name.startsWith("configured-") ||
      this.name.startsWith("tg-configured-")
      ? {}
      : this._messengers();
  }

  private _messengers(): ThinkMessengers {
    // A `field-…` agent's messengers read a private field of the subclass,
    // which does not exist yet while Think's constructor runs.
    if (this.name.startsWith("field-")) void this.#asyncVoice;
    // #2313: an agent named `queue-…` answers each message as it arrives.
    if (this.name.startsWith("queue-")) this.messengerConcurrency = "queue";
    // An agent named `tg-…` talks to the fake Telegram Bot API (the test
    // config's outbound service), with its name as the bot token.
    if (this.name.startsWith("tg-")) {
      return {
        telegram: telegramMessenger({
          apiBaseUrl: "https://fake-telegram.test",
          token: this.name,
          userName: "probe_bot",
          verifyWebhook: false,
          // A `tg-self-…` agent answers in itself, not in the chat's
          // sub-agent.
          ...(this.name.startsWith("tg-self-") && {
            conversation: "self" as const
          })
        })
      };
    }
    return {
      fake: chatSdkMessenger({
        adapter: this._recordingAdapter(),
        // A `threads-…` agent answers each thread in its own sub-agent; an
        // `other-thread-…` one in a sub-agent of a class with no messengers.
        conversation: this.name.startsWith("other-thread-")
          ? (event) => ({
              target: "subagent" as const,
              agentClass: ThinkThreadWithoutMessengersTestAgent,
              name: `other:${event.thread.id}`
            })
          : this._recoveryMode() === "thread" ||
              (this.parentPath.at(-1)?.name ?? this.name).startsWith("threads-")
            ? "thread"
            : "self",
        provider: "fake",
        userName: "fake_bot",
        verifyWebhook: false,
        // A `label-…` agent names group speakers its own way.
        ...(this.name.startsWith("label-") && {
          channelSpeakerLabel: (author: { fullName?: string }) =>
            `Speaker ${author.fullName}`
        }),
        // A `split-…` agent posts each `|`-separated piece separately.
        ...(this.name.startsWith("split-") && {
          delivery: { splitText: (text: string) => text.split("|") }
        })
      }),
      // A `two-…` agent has a second messenger, which records its posts.
      ...(this.name.startsWith("two-") && {
        other: chatSdkMessenger({
          adapter: {
            ...fakeAdapter,
            name: "other",
            postMessage: (threadId: string) => {
              this.ctx.storage.kv.put("other-posts", [
                ...this.getOtherPostsForTest(),
                threadId
              ]);
              return Promise.resolve({ id: "other", raw: {}, threadId });
            }
          } as unknown as Adapter,
          provider: "other",
          userName: "fake_bot",
          verifyWebhook: false
        })
      })
    };
  }

  /** Model prompts and slow-mode stream ends, in order. */
  async getModelLog(): Promise<Array<{ kind: string; content: string }>> {
    this._ensureTable();
    return this.sql<{ kind: string; content: string }>`
      SELECT kind, content FROM messenger_delivery_log
      WHERE kind IN ('prompt', 'stream-end') ORDER BY seq ASC
    `;
  }

  async queueDepthForTest(threadId: string): Promise<number> {
    return (await this._chat?.getState().queueDepth(threadId)) ?? 0;
  }

  async isSubscribedForTest(threadId: string): Promise<boolean> {
    return (await this._chat?.getState().isSubscribed(threadId)) ?? false;
  }

  private _failNextPost = false;

  /**
   * Recovers an interrupted reply while a follow-up sits in the thread's
   * queue, as if the lock holder that would have drained it was evicted.
   * `stage: "streaming"` recovers a reply lost mid-stream, which apologizes;
   * `failPost` fails the recovered reply's first post; `retried` says the
   * caller replays recovery after a failure. Resolves to the recovery error
   * message, if any.
   */
  async recoverWithQueuedFollowUpForTest(options?: {
    enqueue?: boolean;
    failPost?: boolean;
    retried?: boolean;
    stage?: "accepted" | "streaming" | "completed";
    /** The reply's delivery gives up instead of recovering. */
    giveUp?: boolean;
  }): Promise<string | null> {
    const runtime = (
      this as unknown as { _messengerRuntime: ThinkMessengerRuntime }
    )._messengerRuntime;
    const chat = (
      runtime as unknown as { chat: Pick<Chat, "getState" | "initialize"> }
    ).chat;
    await chat.initialize();
    const threadId = "fake:dm-recovered";
    if (options?.enqueue !== false) {
      await chat.getState().enqueue(
        threadId,
        {
          enqueuedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          message: this._toMessage({ id: "f1", text: "follow up", threadId })
        },
        10
      );
    }
    this._failNextPost = options?.failPost ?? false;
    const event: MessengerEvent = {
      capabilities: {},
      kind: "direct-message",
      message: {
        attachments: [],
        author: { fullName: "Ada", userId: "user-ada" },
        id: "r1",
        providerMessageId: "r1",
        text: "hello"
      },
      messengerId: "fake",
      provider: "fake",
      thread: {
        id: threadId,
        isDirectMessage: true,
        providerThreadId: threadId
      }
    };
    try {
      const payload = {
        event,
        thread: {
          _type: "chat:Thread",
          adapterName: "fake",
          channelId: threadId,
          id: threadId,
          isDM: true
        }
      };
      if (options?.giveUp) {
        // What the delivery module hands its hook: the attempts' checkpoint,
        // where the reply was kept.
        await messengerReplySink(() => runtime).onGiveUp?.(
          new Error("gave up"),
          {},
          {
            get: <T>(key: string) =>
              (key === "reply" ? payload : undefined) as T | undefined
          }
        );
        return null;
      }
      await recoverMessengerReply(
        runtime,
        payload,
        options?.stage ?? "accepted",
        () => {},
        () => options?.retried ?? false
      );
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private _failPostForTest: string | null = null;

  /**
   * Where the incident's recovered reply stands: its released outcome,
   * `"held"` while it waits for one, `"delivered"` once it is gone.
   */
  private _recoveredReplyState(incidentId: string): string {
    const id = recoveredReplyId(incidentId);
    const record = this.tasks.peek(id);
    if (!record) return "delivered";
    return (
      this.tasks.checkpointOf<string>(id, "outcome") ??
      (record.waitReason === "park" ? "held" : "pending")
    );
  }

  /** Wait until the incident's recovered reply is delivered (or 10 s). */
  private async _untilRecoveredReplyDelivered(
    incidentId: string
  ): Promise<boolean> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (this.tasks.peek(recoveredReplyId(incidentId)) === undefined) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  }

  /** A settled reply as the released version kept it. */
  private async _seedLegacyRecoveredReply(
    incidentId: string,
    reply: Record<string, unknown>
  ): Promise<void> {
    // 0.24.0 ran here: its key, and what a start reads from it.
    this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    this._releaseRanSince = true;
    await this.ctx.storage.put(`cf_think_messenger_recovery:${incidentId}`, {
      messengerId: "fake",
      threadId: "fake:dm-split",
      partialText: "",
      ...reply
    });
  }

  private _replayRecoveredReplies(): Promise<void> {
    return (
      this as unknown as {
        _replayMessengerRecoveryDeliveries(): Promise<void>;
      }
    )._replayMessengerRecoveryDeliveries();
  }

  /**
   * Deliver a settled recovered reply: one the released version kept with
   * `posted` posts already out, moved on start (`replay: true`), or one
   * held and released by recovery (`replay: false`). `failPost` rejects
   * that post once. Returns whether the delivery then waits to retry, and
   * its cursor.
   */
  async deliverSettledRecoveryForTest(options: {
    text: string;
    posted?: number;
    failPost?: string;
    replay?: boolean;
  }): Promise<{
    incidentId: string;
    retrying: boolean;
    posted: number | undefined;
    delivered: boolean;
  }> {
    const incidentId = `${crypto.randomUUID()}:user-1`;
    const id = recoveredReplyId(incidentId);
    this._failPostForTest = options.failPost ?? null;
    if (options.replay) {
      await this._seedLegacyRecoveredReply(incidentId, {
        outcome: "completed",
        text: options.text,
        ...(options.posted !== undefined && { posted: options.posted })
      });
      await this._replayRecoveredReplies();
    } else {
      await sendDelivery(this.tasks, "think-messenger-recovery", id, {
        messengerId: "fake",
        threadId: "fake:dm-split",
        partialText: ""
      });
      await releaseDelivery(this.tasks, id, {
        outcome: "completed",
        text: options.text
      });
    }
    // Until it is delivered, or an attempt that posted failed and waits.
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      this.tasks.peek(id) !== undefined &&
      (this.tasks.peek(id)?.waitReason !== "retry" ||
        this.tasks.checkpointOf(id, "posted") === undefined)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return {
      incidentId,
      retrying: this.tasks.peek(id)?.waitReason === "retry",
      posted: this.tasks.checkpointOf<number>(id, "posted"),
      delivered: this.tasks.peek(id) === undefined
    };
  }

  /**
   * Keep a recovered reply as think@0.24.0 kept it, for the next start.
   * `failPost` rejects that post once, across a restart.
   */
  async seedReleasedRecoveryForTest(
    reply: Record<string, unknown>,
    failPost?: string
  ): Promise<void> {
    await this._seedLegacyRecoveredReply(
      `${crypto.randomUUID()}:user-1`,
      reply
    );
    if (failPost !== undefined) this.ctx.storage.kv.put("fail-post", failPost);
  }

  /** A post of exactly `text` that waits until the test lets it go. */
  private _heldPost:
    | {
        text: string;
        reached: boolean;
        release: () => void;
        gate: Promise<void>;
      }
    | undefined;

  /** Hold the next post of exactly `text` until `releaseHeldPostForTest`. */
  holdPostForTest(text: string): void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    this._heldPost = { text, reached: false, release, gate };
  }

  /** Whether the held post has been reached (and waits). */
  heldPostReachedForTest(): boolean {
    return this._heldPost?.reached === true;
  }

  releaseHeldPostForTest(): void {
    this._heldPost?.release();
    this._heldPost = undefined;
  }

  /** The provider rejects the next post of exactly `text`, once. */
  failPostOnceForTest(text: string): void {
    this.ctx.storage.kv.put("fail-post", text);
  }

  /** The next post of exactly `text` fails as a reset of the object does. */
  resetOnPostForTest(text: string): void {
    this.ctx.storage.kv.put("reset-post", text);
  }

  /** Whether the reset armed by `resetOnPostForTest` is still to come. */
  resetOnPostArmedForTest(): boolean {
    return this.ctx.storage.kv.get("reset-post") !== undefined;
  }

  /** Run the released reply runs that wait to be tried again, now. */
  async retryReleasedRepliesForTest(): Promise<void> {
    this.sql`
      UPDATE cf_agents_task_runs SET next_at = ${Date.now()}
      WHERE definition = '__cf_internal_messenger_reply'
    `;
    await this.tasks.runDue("__cf_internal_messenger_reply");
  }

  /** The stages of the reply snapshots think@0.24.0 left that are still kept. */
  async releasedReplyStagesForTest(): Promise<unknown[]> {
    const kept = await this.ctx.storage.list<{ stage?: unknown }>({
      prefix: "__cf_messenger_recovery:"
    });
    return [...kept.values()].map((snapshot) => snapshot.stage);
  }

  /** Reset the object, as the platform does: the next call starts it. */
  restartForTest(): void {
    this.ctx.abort("restart for test");
  }

  private _slowPostsForTest = false;

  /**
   * Release one held recovered reply twice at once, and run the start
   * replay beside it, with every post slow enough to overlap.
   */
  async deliverRecoveryConcurrentlyForTest(text: string): Promise<boolean> {
    const incidentId = `${crypto.randomUUID()}:user-1`;
    const id = recoveredReplyId(incidentId);
    await sendDelivery(this.tasks, "think-messenger-recovery", id, {
      messengerId: "fake",
      threadId: "fake:dm-split",
      partialText: ""
    });
    this._slowPostsForTest = true;
    try {
      const outcome = { outcome: "completed", text };
      await Promise.all([
        releaseDelivery(this.tasks, id, outcome),
        releaseDelivery(this.tasks, id, outcome),
        this._replayRecoveredReplies()
      ]);
      return await this._untilRecoveredReplyDelivered(incidentId);
    } finally {
      this._slowPostsForTest = false;
    }
  }

  /** Wait for a recovered reply that waits to retry to be delivered. */
  async awaitRecoveredReplyForTest(incidentId: string): Promise<boolean> {
    return this._untilRecoveredReplyDelivered(incidentId);
  }

  async getRecorded(
    kind: "prompt" | "post" | "edit" | "history"
  ): Promise<string[]> {
    this._ensureTable();
    return this.sql<{ content: string }>`
      SELECT content FROM messenger_delivery_log
      WHERE kind = ${kind} ORDER BY seq ASC
    `.map((row) => row.content);
  }

  /** What a thread's sub-agent (`conversation: "thread"`) recorded. */
  async getThreadRecordedForTest(
    name: string,
    kind: "prompt" | "post" | "edit" | "history"
  ): Promise<string[]> {
    const child = await this.subAgent(ThinkMessengerDeliveryTestAgent, name);
    return child.getRecorded(kind);
  }

  /** The authors a thread's sub-agent saw in `beforeTurn`. */
  async getThreadTurnAuthorsForTest(name: string): Promise<string[]> {
    const child = await this.subAgent(ThinkMessengerDeliveryTestAgent, name);
    return child.getTurnAuthorsForTest();
  }

  /** Write `value` under `key` in this object's storage. */
  async putForTest(key: string, value: unknown): Promise<void> {
    // What 0.24.0 kept is read at a start after it ran: its key says so.
    if (key.startsWith("cf_think_messenger_recovery:")) {
      this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    }
    await this.ctx.storage.put(key, value);
  }

  /** Write `value` under `key` in thread sub-agent `name`'s storage. */
  async seedThreadChildForTest(
    name: string,
    key: string,
    value: unknown
  ): Promise<void> {
    const child = await this.subAgent(ThinkMessengerDeliveryTestAgent, name);
    await child.putForTest(key, value);
  }

  /**
   * Write `value` under `key` in a resolver's sub-agent `name` of a class
   * with no messengers.
   */
  async seedOtherThreadChildForTest(
    name: string,
    key: string,
    value: unknown
  ): Promise<void> {
    const child = await this.subAgent(
      ThinkThreadWithoutMessengersTestAgent,
      name
    );
    await child.putForTest(key, value);
  }

  /** Start a resolver's sub-agent `name` of a class with no messengers. */
  async wakeOtherThreadChildForTest(name: string): Promise<void> {
    const child = await this.subAgent(
      ThinkThreadWithoutMessengersTestAgent,
      name
    );
    await child.getPromptsForTest();
  }

  /** What thread sub-agent `name`'s adapter posted (starting it). */
  async threadPostsForTest(name: string): Promise<string[]> {
    const child = await this.subAgent(ThinkMessengerDeliveryTestAgent, name);
    return (await child.getAdapterCalls()).map((call) => call.content);
  }

  /** What a resolver's sub-agent of another class recorded. */
  async getOtherThreadRecordedForTest(name: string): Promise<string[]> {
    const child = await this.subAgent(
      ThinkThreadWithoutMessengersTestAgent,
      name
    );
    return child.getPromptsForTest();
  }

  private _stagedAtCompletion: Promise<string | null> | undefined;

  /** Where the reply stood when recovery emitted `completed`. */
  async getStagedOutcomeAtCompletionForTest(): Promise<string | null> {
    return (await this._stagedAtCompletion) ?? null;
  }

  /**
   * A reply the released version kept unsettled, moved on start: delivered
   * as `interrupted` when its incident is gone, held while it recovers.
   */
  async replayOrphanedMessengerDeliveryForTest(options?: {
    activeIncident?: boolean;
  }): Promise<boolean> {
    const incidentId = `${crypto.randomUUID()}:user-1`;
    if (options?.activeIncident) {
      await this.ctx.storage.put(
        `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`,
        { incidentId, status: "scheduled" }
      );
    }
    await this._seedLegacyRecoveredReply(incidentId, {
      threadId: "fake:dm-orphan"
    });
    await this._replayRecoveredReplies();
    if (options?.activeIncident) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return this.tasks.peek(recoveredReplyId(incidentId)) === undefined;
    }
    return this._untilRecoveredReplyDelivered(incidentId);
  }

  /**
   * A reply the released version kept unsettled while its incident still
   * recovers, moved on start, then released by recovery before any alarm
   * ran: it must be held at once so the release finds it.
   */
  async releaseMigratedRecoveringReplyForTest(text: string): Promise<{
    heldAfterStart: boolean;
    delivered: boolean;
  }> {
    const incidentId = `${crypto.randomUUID()}:user-1`;
    await this.ctx.storage.put(
      `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`,
      { incidentId, status: "scheduled" }
    );
    await this._seedLegacyRecoveredReply(incidentId, {});
    await this._replayRecoveredReplies();
    const heldAfterStart =
      this.tasks.peek(recoveredReplyId(incidentId))?.waitReason === "park";
    await (
      this as unknown as {
        _releaseMessengerRecovery(
          incidentId: string,
          outcome: "completed" | "interrupted",
          text?: string
        ): Promise<void>;
      }
    )._releaseMessengerRecovery(incidentId, "completed", text);
    return {
      heldAfterStart,
      delivered: await this._untilRecoveredReplyDelivered(incidentId)
    };
  }

  /**
   * A reply run think@0.24.0 left interrupted: its snapshot in the storage
   * key that release wrote, its run replayed with no live reply. Returns
   * whether the key is gone afterwards.
   */
  async replayReleasedReplyForTest(
    stage: "accepted" | "streaming" | "completed" = "accepted"
  ): Promise<boolean> {
    const nonce = crypto.randomUUID();
    const threadId = "fake:dm-released";
    const event: MessengerEvent = {
      capabilities: {},
      kind: "direct-message",
      message: {
        attachments: [],
        author: { fullName: "Ada", userId: "user-ada" },
        createdAt: new Date(0),
        id: "rel1",
        providerMessageId: "rel1",
        text: "released hello"
      },
      messengerId: "fake",
      provider: "fake",
      thread: {
        id: threadId,
        isDirectMessage: true,
        providerThreadId: threadId
      }
    };
    const key = `__cf_messenger_recovery:msgr_${nonce}`;
    await this.ctx.storage.put(
      key,
      // The snapshot as think@0.24.0 wrote it.
      {
        type: "think:messenger-reply",
        stage,
        tag: { stage, kind: "interim", turnEnded: false },
        event,
        thread: {
          _type: "chat:Thread",
          adapterName: "fake",
          channelId: threadId,
          id: threadId,
          isDM: true
        }
      }
    );
    // Only a test that armed a reset expects the run to be cut: it is
    // tried again by Tasks, and the test reads what the cut left.
    const cutExpected = this.ctx.storage.kv.get("reset-post") !== undefined;
    await this.tasks
      .run(
        "__cf_internal_messenger_reply",
        { nonce },
        { runId: `msgr_${nonce}`, start: "now" }
      )
      .catch((error: unknown) => {
        if (!cutExpected) throw error;
      });
    return (await this.ctx.storage.get(key)) === undefined;
  }

  /**
   * Sends the same reply id twice, the second after the first was
   * answered; returns how many times it was answered.
   */
  async sendReplyTwiceForTest(): Promise<number> {
    let answered = 0;
    const id = `repeat-${crypto.randomUUID()}`;
    const send = () =>
      sendMessengerReply(this.tasks, id, {
        payload: { event: {} as MessengerEvent, thread: null },
        answer: async () => {
          answered++;
        }
      });
    await send();
    await send();
    return answered;
  }

  /** Whether any kept reply run's row still holds `text`. */
  async replyRowsHoldForTest(text: string): Promise<boolean> {
    const rows = this.sql<Record<string, unknown>>`
      SELECT * FROM cf_agents_task_runs
      WHERE definition = '__cf_delivery:messenger-reply'
    `;
    if (rows.length === 0) throw new Error("no reply run kept");
    return JSON.stringify(rows).includes(text);
  }

  /** Whether any delivery run kept (if any is) holds `text`. */
  async deliveryRowsHoldForTest(text: string): Promise<boolean> {
    const rows = this.sql<Record<string, unknown>>`
      SELECT * FROM cf_agents_task_runs WHERE definition LIKE '__cf_delivery:%'
    `;
    return JSON.stringify(rows).includes(text);
  }

  /** Messenger reply runs not yet settled. */
  async openReplyRunsForTest(): Promise<number> {
    return (
      this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM cf_agents_task_runs
        WHERE (
          definition IN (
            '__cf_internal_messenger_reply', '__cf_delivery:messenger-reply',
            '__cf_delivery:think-messenger-recovery'
          )
          -- Think sends replies through Channels.
          OR definition LIKE '__cf_delivery:channels:%'
        )
          AND status IN ('pending', 'running')
      `[0]?.n ?? 0
    );
  }

  /** The channel each turn ran on, as `beforeTurn` saw it. */
  override beforeTurn(ctx: TurnContext): TurnConfig | void {
    this.ctx.storage.kv.put("turn-authors", [
      ...this.getTurnAuthorsForTest(),
      ctx.messenger?.author?.userId ?? ""
    ]);
    this.ctx.storage.kv.put("turn-channels", [
      ...this.getTurnChannelsForTest(),
      this.activeChannel?.channelId ?? ""
    ]);
    this.ctx.storage.kv.put("turn-threads", [
      ...this.getTurnThreadsForTest(),
      this.getMessengerContext()?.thread.id ?? ""
    ]);
    this.ctx.storage.kv.put("channel-threads", [
      ...(this.ctx.storage.kv.get<string[]>("channel-threads") ?? []),
      this.activeChannel?.messenger?.thread.id ?? ""
    ]);
    // A `stall-…` agent's first model call sends nothing: the watchdog
    // aborts it and the turn tries again.
    if (this.name.startsWith("stall-")) {
      return { chatStreamStallTimeoutMs: 300 };
    }
  }

  /**
   * The messenger thread each response hook saw. A `notice-hook-…` agent
   * also posts a notice from it, naming no channel.
   */
  override async onChatResponse(): Promise<void> {
    this.ctx.storage.kv.put("response-threads", [
      ...(this.ctx.storage.kv.get<string[]>("response-threads") ?? []),
      this.getMessengerContext()?.thread.id ?? ""
    ]);
    if (this.name.startsWith("notice-hook-")) {
      await this.deliverNotice("hook notice");
    }
  }

  /** The thread each turn's channel context, and its response hook, had. */
  getContextThreadsForTest(): { channel: string[]; response: string[] } {
    return {
      channel: this.ctx.storage.kv.get<string[]>("channel-threads") ?? [],
      response: this.ctx.storage.kv.get<string[]>("response-threads") ?? []
    };
  }

  /**
   * A reply think@0.24.0 kept unsettled while its incident still recovered,
   * with the recovery job it had queued, for the next start.
   */
  async seedReleasedRecoveryJobForTest(): Promise<void> {
    const incidentId = `${crypto.randomUUID()}:user-1`;
    await this.ctx.storage.put(
      `cf:chat-recovery:incident:${encodeURIComponent(incidentId)}`,
      { incidentId, status: "scheduled" }
    );
    await this._seedLegacyRecoveredReply(incidentId, {
      threadId: "fake:dm-job"
    });
    const runId = `chatrec_${crypto.randomUUID()}`;
    // The Tasks tables exist before a row is written into them.
    await this.tasks.get(runId);
    const now = Date.now();
    this.sql`
      INSERT INTO cf_agents_task_runs
        (run_id, definition, input, status, metadata, idempotency_key,
         retain, attempt, next_at, cancel_requested, created_at, updated_at,
         checkpoint)
      VALUES
        (${runId}, '__cf_internal_chat_recovery',
         ${JSON.stringify({ callback: "_chatRecoveryRetry", data: { incidentId }, delaySeconds: 0 })},
         'pending', NULL, NULL, 0, 0, ${now}, 0, ${now}, ${now}, NULL)
    `;
  }

  /** The messenger thread each turn had, as `beforeTurn` saw it. */
  getTurnThreadsForTest(): string[] {
    return this.ctx.storage.kv.get<string[]>("turn-threads") ?? [];
  }

  /** The author each turn's messenger context named, as `beforeTurn` saw it. */
  getTurnAuthorsForTest(): string[] {
    return this.ctx.storage.kv.get<string[]>("turn-authors") ?? [];
  }

  /** Run a turn for a button press by `userId`, as a messenger's delivery does. */
  async runActionTurnForTest(userId: string): Promise<void> {
    await this.chatWithMessengerContext(
      "approve",
      { onStart() {}, onEvent() {}, onDone() {}, onError() {} },
      serializableMessengerEvent({
        action: {
          actionId: "approve",
          messageId: "m1",
          user: { fullName: "Grace", userId },
          value: "yes"
        },
        capabilities: {},
        kind: "action",
        messengerId: "fake",
        provider: "fake",
        thread: { id: "fake:dm-action", isDM: true }
      } as unknown as MessengerEvent)
    );
  }

  getTurnChannelsForTest(): string[] {
    return this.ctx.storage.kv.get<string[]>("turn-channels") ?? [];
  }

  async getAdapterCalls(): Promise<Array<{ kind: string; content: string }>> {
    this._ensureTable();
    return this.sql<{ kind: string; content: string }>`
      SELECT kind, content FROM messenger_delivery_log
      WHERE kind != 'prompt' ORDER BY seq ASC
    `;
  }

  /** Deliver a notice out of a turn; returns the transcript's texts. */
  async deliverNoticeForTest(
    text: string,
    options: { channel: string; thread: string; informModel?: boolean }
  ): Promise<string[]> {
    await this.deliverNotice(text, options);
    return (await this.getMessages()).flatMap((message) =>
      message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
    );
  }

  private _ensureTable(): void {
    this.sql`CREATE TABLE IF NOT EXISTS messenger_delivery_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, content TEXT
    )`;
  }

  /** The threads the `two-…` agent's second messenger posted to. */
  getOtherPostsForTest(): string[] {
    return this.ctx.storage.kv.get<string[]>("other-posts") ?? [];
  }

  /** Askers Think still keeps for its turns. */
  askersKeptForTest(): number {
    return [
      ...this.ctx.storage.kv.list({ prefix: "cf_think_messenger_asker:" })
    ].length;
  }

  /**
   * A notice to the messenger while a surface is bound, as
   * `deliverMessengerReply` binds its reply's; returns what it posted.
   */
  async noticeThroughBoundSurfaceForTest(text: string): Promise<string[]> {
    const posts: string[] = [];
    const restore = this.bindActiveDeliverySurface({
      post: async (message) => {
        posts.push(
          typeof message === "string"
            ? message
            : "markdown" in message
              ? message.markdown
              : "(stream)"
        );
      }
    });
    try {
      await this.deliverNotice(text, { channel: "telegram" });
    } finally {
      restore();
    }
    return posts;
  }

  /** A notice to a messenger with no thread; returns the error's text. */
  async deliverNoticeWithoutThreadForTest(): Promise<string> {
    try {
      await this.deliverNotice("hi", { channel: "fake" });
      return "delivered";
    } catch (error) {
      return String(error);
    }
  }

  /** Whether each post was plain text or Markdown, in order. */
  getPostShapesForTest(): string[] {
    return this.ctx.storage.kv.get<string[]>("post-shapes") ?? [];
  }

  /** The thread of every post, in order. */
  getPostThreadsForTest(): string[] {
    return this.ctx.storage.kv.get<string[]>("post-threads") ?? [];
  }

  private _record(kind: string, content: string): void {
    this._ensureTable();
    this.sql`
      INSERT INTO messenger_delivery_log (kind, content)
      VALUES (${kind}, ${content})
    `;
  }

  private _toMessage(webhook: FakeMessengerWebhook): Message {
    const author = webhook.author ?? { fullName: "Ada", userId: "user-ada" };
    return new Message({
      attachments: [],
      author: {
        fullName: author.fullName,
        isBot: false,
        isMe: false,
        userId: author.userId,
        userName: author.fullName.toLowerCase()
      },
      formatted: parseMarkdown(webhook.text),
      id: webhook.id,
      isMention: webhook.isMention,
      metadata: { dateSent: new Date(), edited: false },
      raw: {},
      text: webhook.text,
      threadId: webhook.threadId
    });
  }

  private _recordingAdapter(): Adapter {
    const text = (message: unknown) =>
      typeof message === "string"
        ? message
        : String((message as { markdown?: string }).markdown);
    const adapter = {
      ...fakeAdapter,
      name: "fake",
      editMessage: (threadId: string, _id: string, message: unknown) => {
        this._record("edit", text(message));
        return Promise.resolve({ id: "reply", raw: {}, threadId });
      },
      handleWebhook: async (request: Request) => {
        const body = (await request.json()) as
          | FakeMessengerWebhook
          | FakeMessengerBurstWebhook;
        const deliver = (webhook: FakeMessengerWebhook) =>
          this._chat?.processMessage(
            adapter,
            webhook.threadId,
            this._toMessage(webhook)
          );
        if (!("burst" in body)) {
          await deliver(body);
          return new Response("ok");
        }
        // The rest of the burst must arrive while the first message holds the
        // thread lock, or one of them becomes the leader instead.
        const state = this._chat?.getState();
        const leaderLocked = new Promise<void>((resolve) => {
          if (!state) return resolve();
          const acquireLock = state.acquireLock.bind(state);
          state.acquireLock = async (...args) => {
            state.acquireLock = acquireLock;
            const lock = await acquireLock(...args);
            resolve();
            return lock;
          };
        });
        const [first, ...rest] = body.burst;
        const leader = deliver(first);
        await leaderLocked;
        for (const webhook of rest) {
          await deliver(webhook);
        }
        await leader;
        return new Response("ok");
      },
      initialize: (chat: ChatInstance) => {
        this._chat = chat;
        if (this.name.startsWith("slow-")) {
          // Stand-in for the Chat SDK's fixed 30s lock: short enough that a
          // slow turn outlives it unless the lock is kept alive. The
          // heartbeat's extensions are counted, so a test waits on them
          // (`lockExtensionsForTest`) instead of on the clock.
          const state = chat.getState();
          const acquireLock = state.acquireLock.bind(state);
          const extendLock = state.extendLock.bind(state);
          state.acquireLock = (threadId, ttlMs) =>
            acquireLock(threadId, Math.min(ttlMs, LOCK_TTL_FOR_TEST_MS));
          state.extendLock = async (lock, ttlMs) => {
            const extended = await extendLock(
              lock,
              Math.min(ttlMs, LOCK_TTL_FOR_TEST_MS)
            );
            if (extended) this._lockExtensions++;
            return extended;
          };
        }
        return Promise.resolve();
      },
      isDM: (threadId: string) => threadId.startsWith("fake:dm"),
      postMessage: async (threadId: string, message: unknown) => {
        if (this._failNextPost) {
          this._failNextPost = false;
          throw new Error("post failed");
        }
        if (this._failPostForTest === text(message)) {
          this._failPostForTest = null;
          throw new Error("simulated post failure");
        }
        const held = this._heldPost;
        if (held && held.text === text(message)) {
          held.reached = true;
          await held.gate;
        }
        if (this.ctx.storage.kv.get("reset-post") === text(message)) {
          this.ctx.storage.kv.delete("reset-post");
          throw new Error("Network connection lost.");
        }
        // Kept across a restart: rejected once.
        if (this.ctx.storage.kv.get("fail-post") === text(message)) {
          this.ctx.storage.kv.delete("fail-post");
          throw new Error("simulated post failure");
        }
        if (this._slowPostsForTest) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        this._record("post", text(message));
        this.ctx.storage.kv.put("post-threads", [
          ...this.getPostThreadsForTest(),
          threadId
        ]);
        this.ctx.storage.kv.put("post-shapes", [
          ...(this.ctx.storage.kv.get<string[]>("post-shapes") ?? []),
          typeof message === "string" ? "text" : "markdown"
        ]);
        return { id: "reply", raw: {}, threadId };
      },
      startTyping: () => Promise.resolve()
    } as unknown as Adapter;
    return adapter;
  }
}

/** Webhooks the guarded messenger's adapter handled, in this isolate. */
let guardedWebhooks = 0;

export class ThinkMessengerRouteTestAgent extends Think {
  getGuardedWebhooksForTest(): number {
    return guardedWebhooks;
  }

  override getMessengers(): ThinkMessengers {
    return {
      fake: chatSdkMessenger({
        adapter: fakeAdapter,
        provider: "fake",
        userName: "fake_bot",
        verifyWebhook: false
      }),
      guarded: chatSdkMessenger({
        adapter: {
          ...fakeAdapter,
          handleWebhook: () => {
            guardedWebhooks += 1;
            return Promise.resolve(new Response("guarded"));
          }
        } as unknown as typeof fakeAdapter,
        adapterName: "guarded",
        provider: "fake",
        userName: "fake_bot",
        verifyWebhook: () => false
      })
    };
  }

  /** A messenger webhook sent to a sub-agent of this class. */
  async webhookOnSubAgentForTest(): Promise<string> {
    // A sub-agent's stub takes fetch, though its type does not say so.
    const child = (await this.subAgent(
      ThinkMessengerRouteTestAgent,
      "kid"
    )) as unknown as {
      fetch(url: string, init: RequestInit): Promise<Response>;
    };
    const response = await child.fetch(
      "https://example.com/messengers/fake/webhook",
      { method: "POST" }
    );
    return response.text();
  }

  override onRequest(_request: Request): Response | Promise<Response> {
    return new Response("fallback");
  }
}

/**
 * A thread's conversation for a `MessengerConversationResolver` target of
 * another class: it declares no messengers, so its parent posts its reply.
 */
export class ThinkThreadWithoutMessengersTestAgent extends Think {
  /** Write `value` under `key` in this object's storage. */
  async putForTest(key: string, value: unknown): Promise<void> {
    // What 0.24.0 kept is read at a start after it ran: its key says so.
    if (key.startsWith("cf_think_messenger_recovery:")) {
      this.ctx.storage.kv.put("cf_agents:schema_version", 14);
    }
    await this.ctx.storage.put(key, value);
  }

  override getModel(): LanguageModel {
    const record = (text: string) =>
      this.ctx.storage.kv.put("prompts", [
        ...(this.ctx.storage.kv.get<string[]>("prompts") ?? []),
        text
      ]);
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "thread-without-messengers",
      supportedUrls: {},
      doGenerate() {
        throw new Error("doGenerate not implemented in mock");
      },
      async doStream(options: { prompt: unknown }) {
        record(lastUserText(options.prompt));
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({
              type: "text-delta",
              id: "t",
              delta: "Other reply"
            });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0
                },
                outputTokens: { total: 1, text: 1, reasoning: 0 }
              }
            });
            controller.close();
          }
        });
        return { stream };
      }
    } as LanguageModel;
  }

  getPromptsForTest(): string[] {
    return this.ctx.storage.kv.get<string[]>("prompts") ?? [];
  }
}
