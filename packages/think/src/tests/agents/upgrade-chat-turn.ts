import {
  createChatFiberSnapshot,
  createChatStreams,
  wrapChatFiberSnapshot,
  ReplyStreams,
  type ChatRecoveryContext,
  type ChatRecoveryOptions
} from "agents/chat";
import type { ChatResponseResult } from "../../think";
import type { LanguageModel, UIMessage } from "ai";
import { Think } from "../../think";
import { createMockModel } from "./think-session";

const RECOVERIES_KEY = "test:recoveries";
const RESPONSES_KEY = "test:responses";

/**
 * An agent upgraded over a chat turn think@0.24.0 was running: its Tasks
 * run under the release's definition, and the stash snapshot it kept.
 */
export class ThinkUpgradeChatTurnAgent extends Think {
  override getModel(): LanguageModel {
    return createMockModel((call) => {
      // Each model call's request, as `role: text` lines.
      const kv = this.ctx.storage.kv;
      const seen = kv.get<string[][]>("test:prompts") ?? [];
      seen.push(
        (call.prompt ?? []).map((message) => {
          const text =
            typeof message.content === "string"
              ? message.content
              : (message.content ?? [])
                  .map((part) =>
                    part.type === "text" ? (part.text ?? "") : ""
                  )
                  .join("");
          return `${message.role}: ${text}`;
        })
      );
      kv.put("test:prompts", seen);
      return "answered after the upgrade";
    });
  }

  /** Whether this is the harness-backed Think (not the class). */
  #onTheHarness(): boolean {
    return "harness" in this;
  }

  async promptsForTest(): Promise<string[][]> {
    return this.ctx.storage.kv.get("test:prompts") ?? [];
  }

  /**
   * Where think@0.24.0 streamed its replies: the default Streams tables.
   * (The harness-backed Think streams into the harness's own.)
   */
  readonly #releasedStreams = createChatStreams();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // The class Think's own `streams` are those tables already.
    if (this.#onTheHarness()) this.lifecycle.use(this.#releasedStreams);
  }

  protected override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<unknown[]>(RECOVERIES_KEY) ?? [];
    seen.push({ recoveryData: ctx.recoveryData, partialText: ctx.partialText });
    kv.put(RECOVERIES_KEY, seen);
    return kv.get<ChatRecoveryOptions>("test:recovery") ?? {};
  }

  /** What `onChatRecovery` answers from now on. */
  async recoverWithForTest(options: ChatRecoveryOptions): Promise<void> {
    this.ctx.storage.kv.put("test:recovery", options);
  }

  override async onChatResponse(result: ChatResponseResult): Promise<void> {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<unknown[]>(RESPONSES_KEY) ?? [];
    seen.push({
      requestId: result.requestId,
      messageId: result.message.id,
      continuation: result.continuation,
      recovered: result.recovered === true
    });
    kv.put(RESPONSES_KEY, seen);
    // Asked to: this hook call stays open until the test lets it go, once.
    if (kv.get("test:hold-hook") === true) {
      kv.delete("test:hold-hook");
      await new Promise<void>((release) => {
        this.#releaseHook = release;
      });
    }
    // Asked to: the isolate ends while this hook runs, once.
    if (kv.get("test:die-in-hook") === true) {
      kv.delete("test:die-in-hook");
      await this.ctx.storage.sync();
      this.ctx.abort("test: reset while the response hook runs");
    }
  }

  #releaseHook: (() => void) | undefined;

  /** The next response hook call stays open until it is let go. */
  async holdNextHookForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:hold-hook", true);
  }

  /** Whether a response hook call is being held open in this isolate. */
  async hookHeldForTest(): Promise<boolean> {
    return this.#releaseHook !== undefined;
  }

  /** Let the held response hook call return. */
  async releaseHookForTest(): Promise<void> {
    this.#releaseHook?.();
    this.#releaseHook = undefined;
  }

  /** The next response hook call ends the isolate while it runs. */
  async dieInNextHookForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:die-in-hook", true);
  }

  /** A new question, run to its end: every turn queued before it ran. */
  async askAndWaitForTest(text: string): Promise<string> {
    const { submissionId } = await this.submitMessages([
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text }]
      } as UIMessage
    ]);
    return (await this.waitForSubmission(submissionId))?.status ?? "none";
  }

  /**
   * Leave what the release left when a reset fell while a finished turn's
   * `onChatResponse` was running: the question and the whole reply stored,
   * the hook owed under its key (as `_rememberPendingResponseHook` wrote
   * it), and the turn's run still open, as a Tasks run or as a fiber. Then
   * the isolate ends.
   */
  async leaveReleasedFinishedTurnForTest(as: "task" | "fiber"): Promise<void> {
    return this.leaveReleasedChatTurnForTest(as, true);
  }

  async #storeReleasedReply(): Promise<void> {
    await this.session.appendMessage({
      id: "a-done",
      role: "assistant",
      parts: [{ type: "text", text: "answered before the upgrade" }]
    } as UIMessage);
    await this.ctx.storage.put("cf_think_pending_response_hook:req-open", {
      requestId: "req-open",
      messageId: "a-done",
      continuation: false,
      status: "completed"
    });
  }

  /** End this isolate, as an eviction or a deploy does. */
  async resetIsolateForTest(): Promise<void> {
    await this.ctx.storage.sync();
    this.ctx.abort("test reset");
  }

  /**
   * Leave what the release left when the upgrade cut a turn off in the
   * middle of its reply: the question stored, the turn's run open (a Tasks
   * run or a fiber), and the reply's stream open under its request, with
   * the text a tab was already shown. Then the isolate ends.
   */
  async leaveReleasedStreamingTurnForTest(
    as: "task" | "fiber",
    streamed = "streamed before the upgrade; "
  ): Promise<void> {
    const streams = new ReplyStreams({
      streamStarted: () => {},
      streamEnded: () => {},
      originMessageIds: () => undefined,
      transaction: (fn) => this.ctx.storage.transactionSync(fn)
    });
    streams.open(
      this.#onTheHarness() ? this.#releasedStreams : this.streams,
      this.sql.bind(this)
    );
    const streamId = streams.start("req-open", { messageId: "a-partial" });
    for (const chunk of [
      { type: "start", messageId: "a-partial" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: streamed }
    ]) {
      streams.storeChunk(streamId, JSON.stringify(chunk));
    }
    streams.flushBuffer();
    return this.leaveReleasedChatTurnForTest(as);
  }

  async repliesForTest(): Promise<{ id: string; text: string }[]> {
    return ((await this.session.getHistory()) as UIMessage[])
      .filter((message) => message.role === "assistant")
      .map((message) => ({
        id: message.id,
        text: message.parts
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
      }));
  }

  async responsesForTest(): Promise<unknown[]> {
    return this.ctx.storage.kv.get(RESPONSES_KEY) ?? [];
  }

  /**
   * Leave what the release left when a reset cut a turn before any text:
   * the question stored, the turn's run (`chat_<nonce>`, definition
   * `__cf_internal_chat_turn`, input and metadata as
   * `_runWrappedChatRecoveryFiber` wrote them) still running, and its stash
   * under `__cf_chat_turn_snapshot:<runId>` in the release's envelope. Then
   * the isolate ends.
   */
  async leaveReleasedChatTurnForTest(
    as: "task" | "fiber" = "task",
    finished = false,
    /**
     * Questions sent while the turn ran: the release stored each when it
     * was sent and kept its queue in memory, so the upgrade finds them in
     * the transcript with nothing to run them.
     */
    queued = 0
  ): Promise<void> {
    if (as === "fiber") return this.#leaveReleasedFiberTurn(finished);
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    await this.session.appendMessage(question);
    if (finished) await this.#storeReleasedReply();
    for (let i = 1; i <= queued; i++) {
      await this.session.appendMessage({
        id: `u-queued-${i}`,
        role: "user",
        parts: [{ type: "text", text: `queued ${i}` }]
      } as UIMessage);
    }
    const now = Date.now();
    await this.ctx.storage.put(
      "__cf_chat_turn_snapshot:chat_n1",
      wrapChatFiberSnapshot(
        "__cfThinkChatFiberSnapshot",
        createChatFiberSnapshot({
          kind: "think-chat-turn",
          requestId: "req-open",
          recoveryRootRequestId: "req-open",
          continuation: false,
          messages: [question]
        }),
        { note: "stashed before the upgrade" }
      )
    );
    await this.tasks.importRun({
      runId: "chat_n1",
      definition: "__cf_internal_chat_turn",
      status: "running",
      attempt: 1,
      input: { requestId: "req-open", continuation: false, nonce: "n1" },
      metadata: { requestId: "req-open" },
      retain: false,
      createdAt: now - 2_000,
      startedAt: now - 2_000
    });
    // The isolate ends here, as the upgrade's deploy ends it: nothing of
    // the old code runs the turn again first.
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /**
   * The same turn as the release kept it where it ran chat turns as fibers
   * (think@0.24.0 in a sub-agent, older releases everywhere), after the
   * fiber rows' carry: a fiber run named `__cf_internal_chat_turn:<request>`
   * with the turn's snapshot as its checkpoint.
   */
  async #leaveReleasedFiberTurn(finished: boolean): Promise<void> {
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    await this.session.appendMessage(question);
    if (finished) await this.#storeReleasedReply();
    const now = Date.now();
    await this.tasks.importRun({
      runId: "fiber_n1",
      definition: "__cf_fiber",
      status: "running",
      attempt: 1,
      input: { name: "__cf_internal_chat_turn:req-open" },
      retain: false,
      checkpoint: {
        snapshot: wrapChatFiberSnapshot(
          "__cfThinkChatFiberSnapshot",
          createChatFiberSnapshot({
            kind: "think-chat-turn",
            requestId: "req-open",
            recoveryRootRequestId: "req-open",
            continuation: false,
            messages: [question]
          }),
          { note: "stashed before the upgrade" }
        ) as never
      },
      createdAt: now - 2_000,
      startedAt: now - 2_000
    });
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade");
  }

  /**
   * Leave a transcript think@0.24.0 stored for a question answered through
   * a tool: the reply that called the tool and holds its result, and the
   * continuation the release stored as a SECOND assistant message. With
   * `answered: false` the release stopped earlier: the reply waits on a
   * client tool's answer and no continuation exists yet.
   */
  async leaveReleasedToolTranscriptForTest(answered: boolean): Promise<void> {
    await this.session.appendMessage({
      id: "u-tool",
      role: "user",
      parts: [{ type: "text", text: "pick a number" }]
    });
    await this.session.appendMessage({
      id: "a-call",
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-pick",
          toolCallId: "tc-pick",
          input: {},
          ...(answered
            ? { state: "output-available", output: { picked: 42 } }
            : { state: "input-available" })
        }
      ]
    } as unknown as UIMessage);
    if (answered) {
      await this.session.appendMessage({
        id: "a-continued",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: "the release said 42", state: "done" }
        ]
      } as unknown as UIMessage);
    }
    await this.ctx.storage.sync();
    this.ctx.abort("test: the upgrade's deploy");
  }

  /** The stored transcript: each message's id, role and part types. */
  async storedShapeForTest(): Promise<
    { id: string; role: string; parts: string[] }[]
  > {
    return ((await this.session.getHistory()) as UIMessage[]).map(
      (message) => ({
        id: message.id,
        role: message.role,
        parts: message.parts.map((part) =>
          "state" in part ? `${part.type}:${String(part.state)}` : part.type
        )
      })
    );
  }

  /** The output stored on each tool call, by its call id. */
  async toolOutputsForTest(): Promise<Record<string, unknown>> {
    const outputs: Record<string, unknown> = {};
    for (const message of (await this.session.getHistory()) as UIMessage[]) {
      for (const part of message.parts) {
        if ("toolCallId" in part && "output" in part) {
          outputs[part.toolCallId] = part.output;
        }
      }
    }
    return outputs;
  }

  /**
   * Compact the conversation, as an app does: a summary over everything
   * but the newest message.
   */
  async compactForTest(): Promise<unknown> {
    this.session.onCompaction(async (messages) => {
      if (messages.length < 2) return null;
      return {
        summary: "summary of the earlier conversation",
        fromMessageId: messages[0].id,
        toMessageId: messages[messages.length - 2].id
      };
    });
    return this.session.compact();
  }

  async recoveriesForTest(): Promise<unknown[]> {
    return this.ctx.storage.kv.get(RECOVERIES_KEY) ?? [];
  }

  async snapshotLeftForTest(): Promise<boolean> {
    return (
      (await this.ctx.storage.get("__cf_chat_turn_snapshot:chat_n1")) !==
      undefined
    );
  }

  async transcriptForTest(): Promise<string[]> {
    return ((await this.session.getHistory()) as UIMessage[]).map(
      (message) =>
        `${message.role}: ${message.parts
          .map((part) => ("text" in part ? part.text : ""))
          .join("")}`
    );
  }
}
