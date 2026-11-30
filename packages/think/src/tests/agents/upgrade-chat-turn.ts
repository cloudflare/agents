import {
  createChatFiberSnapshot,
  wrapChatFiberSnapshot,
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
    return createMockModel("answered after the upgrade");
  }

  protected override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<unknown[]>(RECOVERIES_KEY) ?? [];
    seen.push({ recoveryData: ctx.recoveryData, partialText: ctx.partialText });
    kv.put(RECOVERIES_KEY, seen);
    return {};
  }

  override onChatResponse(result: ChatResponseResult): void {
    const kv = this.ctx.storage.kv;
    const seen = kv.get<unknown[]>(RESPONSES_KEY) ?? [];
    seen.push({
      requestId: result.requestId,
      messageId: result.message.id,
      continuation: result.continuation,
      recovered: result.recovered === true
    });
    kv.put(RESPONSES_KEY, seen);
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
