import type { LanguageModel, UIMessage } from "ai";
import { Think } from "../../think";
import type { ChatResponseResult, TurnContext } from "../../think";
import { createMockModel } from "./think-session";

/** The key think@0.24.0 kept an owed `onChatResponse` under. */
const RELEASED_PENDING_RESPONSE_HOOK_PREFIX = "cf_think_pending_response_hook:";
const RESPONSES_KEY = "test:responses";
const ATTACHMENTS_KEY = "test:attachments";
const HOLD_FIRST_CALL_KEY = "test:hold-first-call";
const FIRST_CALL_SEEN_KEY = "test:first-call-seen";
const TURN_REQUEST_KEY = "test:turn-request";

/**
 * An agent upgraded over the owed response hook a release kept: a reply it
 * stored whose `onChatResponse` a reset cut off. It records every hook in
 * storage, so the record survives the restarts the test makes.
 */
export class ThinkUpgradeResponseHookAgent extends Think {
  override getModel(): LanguageModel {
    if (!this.ctx.storage.kv.get<boolean>(HOLD_FIRST_CALL_KEY)) {
      return createMockModel("upgrade response hook agent");
    }
    // Held: the first call never ends (a reset cuts it); later calls answer.
    const kv = this.ctx.storage.kv;
    return {
      specificationVersion: "v3",
      provider: "test",
      modelId: "upgrade-response-hook-held",
      supportedUrls: {},
      doGenerate() {
        throw new Error("doGenerate not implemented");
      },
      doStream() {
        const first = !kv.get<boolean>(FIRST_CALL_SEEN_KEY);
        if (first) kv.put(FIRST_CALL_SEEN_KEY, true);
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "Part" });
            if (first) return;
            controller.enqueue({ type: "text-delta", id: "t", delta: " done" });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
            });
            controller.close();
          }
        });
        return Promise.resolve({ stream });
      }
    } as LanguageModel;
  }

  override beforeTurn(ctx: TurnContext): void {
    this.ctx.storage.kv.put(TURN_REQUEST_KEY, ctx.requestId);
  }

  /**
   * Start a turn whose first model call never ends, and resolve once it is
   * running, with its request id.
   */
  async startHeldTurnForTest(): Promise<string> {
    this.ctx.storage.kv.put(HOLD_FIRST_CALL_KEY, true);
    void this.saveMessages([
      {
        id: "u-held",
        role: "user",
        parts: [{ type: "text", text: "held" }]
      } as UIMessage
    ]).catch(() => {});
    const deadline = Date.now() + 10_000;
    while (
      !this.ctx.storage.kv.get<boolean>(FIRST_CALL_SEEN_KEY) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const requestId = this.ctx.storage.kv.get<string>(TURN_REQUEST_KEY);
    if (!requestId) throw new Error("the held turn never started");
    return requestId;
  }

  /** What the app sets up in its `onStart`, as its hooks expect to find it. */
  #appStarted = false;

  override onStart(): void {
    this.#appStarted = true;
  }

  /** For each response hook call: whether the app's `onStart` had run. */
  async startedWhenHookRanForTest(): Promise<boolean[]> {
    return this.ctx.storage.kv.get("test:started-at-hook") ?? [];
  }

  /** From now on, across resets: the response hook throws. */
  async throwInHookForTest(): Promise<void> {
    this.ctx.storage.kv.put("test:hook-throws", true);
  }

  override onChatResponse(result: ChatResponseResult): void {
    const kv = this.ctx.storage.kv;
    kv.put("test:started-at-hook", [
      ...(kv.get<boolean[]>("test:started-at-hook") ?? []),
      this.#appStarted
    ]);
    const seen =
      kv.get<{ requestId: string; messageId: string; status: string }[]>(
        RESPONSES_KEY
      ) ?? [];
    seen.push({
      requestId: result.requestId,
      messageId: result.message.id,
      status: result.status
    });
    kv.put(RESPONSES_KEY, seen);
    kv.put(ATTACHMENTS_KEY, [
      ...(kv.get<Array<number | null>>(ATTACHMENTS_KEY) ?? []),
      Array.isArray(result.attachments) ? result.attachments.length : null
    ]);
    if (kv.get<boolean>("test:hook-throws")) {
      throw new Error("the app's response hook failed");
    }
  }

  /** Each hook's `attachments` length, or null when it had none. */
  async attachmentCountsForTest(): Promise<Array<number | null>> {
    return this.ctx.storage.kv.get(ATTACHMENTS_KEY) ?? [];
  }

  /**
   * Leave what think@0.24.0 left when a reset fell between storing a reply
   * and its hook: the question and the reply stored, and the hook owed under
   * its key, shaped as `_rememberPendingResponseHook` wrote it. `tag` names
   * the turn: `u-<tag>`, `a-<tag>` and `r-<tag>`.
   */
  /**
   * Leave an owed hook as think@0.24.0 kept it for `requestId`, the request
   * of a turn that is still running, over a stored reply.
   */
  async leaveReleasedOwedHookForRequestForTest(
    requestId: string
  ): Promise<void> {
    await this.ctx.storage.put(
      `${RELEASED_PENDING_RESPONSE_HOOK_PREFIX}${requestId}`,
      {
        requestId,
        messageId: "u-held",
        continuation: false,
        status: "completed"
      }
    );
    await this.ctx.storage.sync();
  }

  async leaveReleasedOwedHookForTest(tag = "owed"): Promise<void> {
    await this.session.appendMessage({
      id: `u-${tag}`,
      role: "user",
      parts: [{ type: "text", text: "hello" }]
    } as UIMessage);
    await this.session.appendMessage({
      id: `a-${tag}`,
      role: "assistant",
      parts: [{ type: "text", text: "the reply" }]
    } as UIMessage);
    await this.ctx.storage.put(
      `${RELEASED_PENDING_RESPONSE_HOOK_PREFIX}r-${tag}`,
      {
        requestId: `r-${tag}`,
        messageId: `a-${tag}`,
        continuation: false,
        status: "completed"
      }
    );
  }

  /** End this isolate, as an eviction or a deploy does. */
  resetIsolateForTest(): void {
    this.ctx.abort("test reset");
  }

  async responsesForTest(): Promise<
    { requestId: string; messageId: string; status: string }[]
  > {
    return this.ctx.storage.kv.get(RESPONSES_KEY) ?? [];
  }

  async stableWithinForTest(timeout: number): Promise<boolean> {
    return this.waitUntilStable({ timeout });
  }

  /** A key the release kept for a reply that is not stored. */
  async leaveReleasedOwedHookWithoutReplyForTest(): Promise<void> {
    await this.ctx.storage.put(
      `${RELEASED_PENDING_RESPONSE_HOOK_PREFIX}r-gone`,
      {
        requestId: "r-gone",
        messageId: "a-gone",
        continuation: false,
        status: "completed"
      }
    );
    await this.ctx.storage.sync();
  }

  /** How many owed-hook keys of the release are still stored. */
  async owedHookKeysForTest(): Promise<number> {
    return (
      await this.ctx.storage.list({
        prefix: RELEASED_PENDING_RESPONSE_HOOK_PREFIX
      })
    ).size;
  }

  async owedHookLeftForTest(): Promise<boolean> {
    return (
      (await this.ctx.storage.get(
        `${RELEASED_PENDING_RESPONSE_HOOK_PREFIX}r-owed`
      )) !== undefined
    );
  }
}
