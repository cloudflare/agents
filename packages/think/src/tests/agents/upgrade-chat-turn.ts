import {
  createChatFiberSnapshot,
  wrapChatFiberSnapshot,
  type ChatRecoveryContext,
  type ChatRecoveryOptions
} from "agents/chat";
import type { LanguageModel, UIMessage } from "ai";
import { Think } from "../../think";
import { createMockModel } from "./think-session";

const RECOVERIES_KEY = "test:recoveries";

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

  /**
   * Leave what the release left when a reset cut a turn before any text:
   * the question stored, the turn's run (`chat_<nonce>`, definition
   * `__cf_internal_chat_turn`, input and metadata as
   * `_runWrappedChatRecoveryFiber` wrote them) still running, and its stash
   * under `__cf_chat_turn_snapshot:<runId>` in the release's envelope. Then
   * the isolate ends.
   */
  async leaveReleasedChatTurnForTest(
    as: "task" | "fiber" = "task"
  ): Promise<void> {
    if (as === "fiber") return this.#leaveReleasedFiberTurn();
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    await this.session.appendMessage(question);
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
  async #leaveReleasedFiberTurn(): Promise<void> {
    const question = {
      id: "u-open",
      role: "user",
      parts: [{ type: "text", text: "asked before the upgrade" }]
    } as UIMessage;
    await this.session.appendMessage(question);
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
