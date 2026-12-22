/**
 * A Think with two actions that need a human: an approval-gated one and a
 * durable-pause one. Its tests drive actions through public calls; the
 * upgrade tests also seed a released pause straight into the ledger
 * (`seedReleasedPauseForTest`).
 * The model calls the action named in the prompt once, then answers with
 * the tool result it got.
 */
import type { LanguageModel, UIMessage } from "ai";
import aiPackage from "ai/package.json";
import { DECISION_TASK, parkDecision } from "../../action-ledger";
import { z } from "zod";
import { action, type Action } from "../../actions";
import { Think } from "../../think";
import {
  alarmIsDue,
  armReleaseAlarm,
  seedReleaseStorage,
  storageShape,
  type ReleaseDump,
  type StorageShape
} from "../../../../agents/src/tests/helpers/release-storage";
import releasedThinkStorage from "../../../../agents/src/tests/helpers/release-dumps/think.json";
import releasedThinkSubAgentStorage from "../../../../agents/src/tests/helpers/release-dumps/think-subagent.json";
import {
  heldRows,
  withSessionsExtras
} from "../../../../agents/src/tests/helpers/release-rows";

/** The keys a parent stores on a sub-agent it makes: which one it is. */
const SUB_AGENT_IDENTITY_KEYS = [
  "cf_agents_facet_name",
  "cf_agents_is_facet",
  "cf_agents_parent_path"
] as const;
import type {
  ActionAuthorizationDecision,
  StreamCallback,
  ToolCallContext,
  ToolCallDecision,
  TurnConfig,
  TurnContext
} from "../../think";

const COUNT_KEY = "test:charged";
const HOLD_ALWAYS_KEY = "test:hold-every-run";
const ACTIONS_OFFERED_FOR_KEY = "test:actions-offered-for";
const LEASE_KEY = "test:retry-lease-ms";
const HYDRATION_KEY = "test:hydration-budget";
const GRANT_KEY = "test:grant";
const REWRITE_KEY = "test:rewrite";
const SWEEP_KEY = "test:sweep-settled";
const GRANT_CONTEXT_KEY = "test:grant-context";
const MODEL_FAILS_KEY = "test:model-fails";
const MODEL_HOLD_KEY = "test:model-hold";
const GIVE_UP_KEY = "test:give-up";

function finish(controller: ReadableStreamDefaultController, reason: string) {
  controller.enqueue({
    type: "finish",
    finishReason: { unified: reason, raw: undefined },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 }
    }
  });
  controller.close();
}

/** Calls the action the prompt names; after a tool result, says what it got. */
/** Model calls to fail with a lost connection, and the calls made. */
let lostConnections = 0;
let providerUnavailable = 0;
/** The message of the provider's 503. */
let providerMessage = "Service Unavailable";
/** Model calls that answer with a stream that never says anything. */
let silentCalls = 0;
let breaksMidway = 0;
let breaksByThrowing = false;
/** The error object the model last threw for a 503 (this isolate). */
let lastProviderError: unknown;
let modelCalls = 0;

/**
 * The provider spec the model declares: the one whose file shape it emits
 * (`{ type: "data", data }`) where the installed AI SDK knows it (7), and
 * v3 on AI SDK 6, which reads that shape from a v3 model.
 */
const MODEL_SPEC = Number(aiPackage.version.split(".")[0]) >= 7 ? "v4" : "v3";

function actionModel(): LanguageModel {
  return {
    specificationVersion: MODEL_SPEC,
    provider: "test",
    modelId: "mock-actions",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(options: { prompt: { role: string; content: unknown }[] }) {
      modelCalls++;
      if (lostConnections > 0) {
        lostConnections--;
        return Promise.reject(new Error("Network connection lost."));
      }
      if (providerUnavailable > 0) {
        providerUnavailable--;
        lastProviderError = Object.assign(new Error(providerMessage), {
          name: "AI_APICallError",
          statusCode: 503
        });
        return Promise.reject(lastProviderError);
      }
      if (silentCalls > 0) {
        silentCalls--;
        return Promise.resolve({ stream: new ReadableStream({}) });
      }
      const last = options.prompt[options.prompt.length - 1];
      const prompt = JSON.stringify(options.prompt);
      // The reply after the tool result fails when the question asks so.
      if (last.role === "tool" && prompt.includes("then fail")) {
        return Promise.reject(new Error("the follow-up reply failed"));
      }
      let breakWhenRead: ReadableStreamDefaultController | undefined;
      const stream = new ReadableStream({
        pull() {
          breakWhenRead?.error(new Error("Network connection lost."));
        },
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          // Asked to continue a reply that already wrote text: an answer
          // naming the outcomes it can see.
          if (
            last.role === "user" &&
            JSON.stringify(last).includes("Continue your previous response")
          ) {
            const seen = [...prompt.matchAll(/charged\\*":(\d+)/g)].map(
              (match) => match[1]
            );
            controller.enqueue({ type: "text-start", id: "k" });
            controller.enqueue({
              type: "text-delta",
              id: "k",
              delta: ` continued with ${[...new Set(seen)].join(",")}`
            });
            controller.enqueue({ type: "text-end", id: "k" });
            finish(controller, "stop");
            return;
          }
          // "break midway": while armed, a call loses its connection after
          // half of the answer; the next one answers.
          if (prompt.includes("break midway")) {
            controller.enqueue({ type: "text-start", id: "b" });
            if (breaksMidway > 0) {
              breaksMidway--;
              controller.enqueue({
                type: "text-delta",
                id: "b",
                delta: "half"
              });
              if (breaksByThrowing) {
                // The stream itself breaks, as a dropped connection does,
                // once the half was read (an errored stream drops what
                // nobody read yet).
                breakWhenRead = controller;
                return;
              }
              // In band, as a provider reports a failure mid-stream.
              controller.enqueue({
                type: "error",
                error: new Error("Network connection lost.")
              });
              controller.close();
              return;
            }
            controller.enqueue({ type: "text-delta", id: "b", delta: "whole" });
            controller.enqueue({ type: "text-end", id: "b" });
            finish(controller, "stop");
            return;
          }
          // "just talk": a plain answer, no tool.
          if (
            last.role === "user" &&
            JSON.stringify(last).includes("just talk")
          ) {
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "ok" });
            controller.enqueue({ type: "text-end", id: "t" });
            finish(controller, "stop");
            return;
          }
          // "with a receipt": after the paused call, the next step says it
          // waits and sends a receipt; the step after the receipt answers it.
          if (last.role === "tool" && prompt.includes("with a receipt")) {
            const answered = JSON.stringify(last.content);
            if (answered.includes('"paused"')) {
              // "check first": the waiting step also thinks out loud.
              if (prompt.includes("check first")) {
                controller.enqueue({ type: "reasoning-start", id: "th" });
                controller.enqueue({
                  type: "reasoning-delta",
                  id: "th",
                  delta: "Waiting on a human."
                });
                controller.enqueue({ type: "reasoning-end", id: "th" });
              }
              controller.enqueue({ type: "text-start", id: "w" });
              controller.enqueue({
                type: "text-delta",
                id: "w",
                delta: "Once approved, it runs."
              });
              controller.enqueue({ type: "text-end", id: "w" });
              controller.enqueue({
                type: "tool-call",
                toolCallId: "receipt-1",
                toolName: "receipt",
                input: JSON.stringify({ amount: 5 })
              });
              finish(controller, "tool-calls");
              return;
            }
            if (answered.includes('"sent"')) {
              controller.enqueue({ type: "text-start", id: "r" });
              controller.enqueue({
                type: "text-delta",
                id: "r",
                delta: "The receipt went out."
              });
              controller.enqueue({ type: "text-end", id: "r" });
              // "check first": the answer also carries a file.
              if (prompt.includes("check first")) {
                controller.enqueue({
                  type: "file",
                  mediaType: "text/plain",
                  data: { type: "data", data: "NDI=" }
                });
              }
              finish(controller, "stop");
              return;
            }
          }
          // "pause in two steps": the step after the first parked call
          // parks a second; the step after that says both wait.
          if (
            last.role === "tool" &&
            prompt.includes("pause in two steps") &&
            JSON.stringify(last.content).includes('"paused"')
          ) {
            if (!prompt.includes("steps-b")) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "steps-b",
                toolName: "pauseCharge",
                input: JSON.stringify({ amount: 7 })
              });
              finish(controller, "tool-calls");
              return;
            }
            controller.enqueue({ type: "text-start", id: "w" });
            controller.enqueue({
              type: "text-delta",
              id: "w",
              delta: "Both wait for approval."
            });
            controller.enqueue({ type: "text-end", id: "w" });
            finish(controller, "stop");
            return;
          }
          if (last.role === "tool") {
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({
              type: "text-delta",
              id: "t",
              delta: `got ${JSON.stringify(last.content)}`
            });
            controller.enqueue({ type: "text-end", id: "t" });
            finish(controller, "stop");
            return;
          }
          const toolName =
            prompt.includes("receipt") && !prompt.includes("with a receipt")
              ? "receipt"
              : prompt.includes("maybe")
                ? "maybePauseCharge"
                : prompt.includes("keyed")
                  ? "keyedPauseCharge"
                  : prompt.includes("pause")
                    ? "pauseCharge"
                    : "charge";
          // "pause twice": one step parks two calls.
          if (
            last.role === "user" &&
            JSON.stringify(last).includes("pause twice")
          ) {
            for (const [id, amount] of [
              ["twice-a", 5],
              ["twice-b", 7]
            ] as const) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: id,
                toolName: "pauseCharge",
                input: JSON.stringify({ amount })
              });
            }
            finish(controller, "tool-calls");
            return;
          }
          // "ask the tab": the step also calls the tab's own tool.
          if (
            last.role === "user" &&
            JSON.stringify(last).includes("ask the tab")
          ) {
            controller.enqueue({
              type: "tool-call",
              toolCallId: "client-1",
              toolName: "client_action",
              input: JSON.stringify({ action: "go" })
            });
          }
          // "check first": the step says something before its call.
          if (
            last.role === "user" &&
            JSON.stringify(last).includes("check first")
          ) {
            controller.enqueue({ type: "text-start", id: "c" });
            controller.enqueue({
              type: "text-delta",
              id: "c",
              delta: "Checking first."
            });
            controller.enqueue({ type: "text-end", id: "c" });
          }
          // "big" asks for an amount the approval predicate parks.
          controller.enqueue({
            type: "tool-call",
            // One id per user turn: call-1 for the first.
            // "reuse ids": a provider that reuses tool call ids across turns.
            toolCallId:
              last.role === "user" && JSON.stringify(last).includes("reuse ids")
                ? "call-1"
                : `call-${options.prompt.filter((m) => m.role === "user").length}`,
            toolName,
            input: JSON.stringify({ amount: prompt.includes("big") ? 50 : 5 })
          });
          finish(controller, "tool-calls");
        }
      });
      return Promise.resolve({ stream });
    }
  } as unknown as LanguageModel;
}

const quiet: StreamCallback = {
  onStart() {},
  onEvent() {},
  onDone() {},
  onError() {}
};

/** One `onChatError` call, as the fixture saw it. */
type ChatErrorSeen = {
  error: string;
  stage?: string;
  requestId?: string;
  messagesPersisted?: boolean;
  thrown?: boolean;
  statusCode?: number;
  classification?: string;
};

export class ThinkActionsAgent extends Think {
  override getModel(): LanguageModel {
    if (this.ctx.storage.kv.get<boolean>(MODEL_FAILS_KEY)) {
      throw new Error("no model today");
    }
    if (this.ctx.storage.kv.get<boolean>(MODEL_HOLD_KEY)) {
      // Held: the model's first call waits until released (Think's
      // getModel() returns the model itself, not a promise of it).
      this.ctx.storage.kv.put(MODEL_HOLD_KEY, false);
      this.#modelEntered = true;
      const released = new Promise<void>((resolve) => {
        this.#releaseModel = resolve;
      });
      const model = actionModel() as unknown as {
        doStream(options: unknown): Promise<unknown>;
      };
      return {
        ...(model as object),
        async doStream(options: unknown) {
          await released;
          return model.doStream(options);
        }
      } as unknown as LanguageModel;
    }
    return actionModel();
  }

  #modelEntered = false;
  #releaseModel: (() => void) | undefined;

  /** Approves a parked call, then stops every chat, in one event. */
  async approveThenStopForTest(executionId: string): Promise<unknown> {
    const outcome = await this.approveExecution(executionId);
    await this.abortAllRequests();
    return outcome;
  }

  /**
   * Approves a parked call, waits for a stable chat, and cancels every chat
   * while that wait sees only the queued continuation. Returns what the wait
   * resolved with.
   */
  async approveWaitThenCancelForTest(executionId: string): Promise<boolean> {
    await this.approveExecution(executionId);
    const stable = this.waitUntilStable({ timeout: 2000 });
    await this.cancelAllChats();
    return stable;
  }

  /**
   * Approves a parked call, clears the chat and asks a new question, in one
   * event: the approval's continuation is still queued when the chat changes.
   */
  async approveThenClearAndSayForTest(
    executionId: string,
    text: string
  ): Promise<unknown> {
    const outcome = await this.approveExecution(executionId);
    await this.clearMessages();
    await this.say(text);
    return outcome;
  }

  /** The next `getModel()` waits until released. */
  holdModelForTest(): void {
    this.ctx.storage.kv.put(MODEL_HOLD_KEY, true);
  }

  modelEnteredForTest(): boolean {
    return this.#modelEntered;
  }

  releaseModelForTest(): void {
    this.#releaseModel?.();
  }

  /** Whether no operation is in flight (the last one has settled). */
  async idleForTest(): Promise<boolean> {
    return this.waitUntilStable({ timeout: 1_000 });
  }

  /** From now on, `getModel()` throws. */
  failModelForTest(): void {
    this.ctx.storage.kv.put(MODEL_FAILS_KEY, true);
  }

  #chatErrors: ChatErrorSeen[] = [];

  override onChatError(
    error: unknown,
    ctx?: {
      stage?: string;
      requestId?: string;
      messagesPersisted?: boolean;
      classification?: string;
    }
  ): unknown {
    this.#chatErrors.push({
      error: error instanceof Error ? error.message : String(error),
      stage: ctx?.stage,
      requestId: ctx?.requestId,
      messagesPersisted: ctx?.messagesPersisted,
      // Whether the hook was handed the object the model threw.
      thrown: error === lastProviderError,
      statusCode: (error as { statusCode?: number } | null)?.statusCode,
      classification: ctx?.classification
    });
    // What the stored transcript held when the hook ran.
    this.#historyAtChatError = this.session.getHistory() as Promise<
      UIMessage[]
    >;
    // Asked to: the app says the error in its own words, or in the words
    // it was given.
    const reword = this.ctx.storage.kv.get<boolean | string>(
      "test:reword-errors"
    );
    return typeof reword === "string"
      ? new Error(reword)
      : reword
        ? new Error(
            `the app says: ${error instanceof Error ? error.message : String(error)}`
          )
        : error;
  }

  #historyAtChatError: Promise<UIMessage[]> | undefined;

  /** The assistant texts the stored transcript held when `onChatError` last ran. */
  async assistantTextsAtChatErrorForTest(): Promise<string[] | undefined> {
    const history = await this.#historyAtChatError;
    return history
      ?.filter((message) => message.role === "assistant")
      .map((message) =>
        message.parts
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("")
      );
  }

  #declineRecovery = false;

  /** From now on, `onChatRecovery` declines to recover a turn. */
  declineRecoveryForTest(): void {
    this.#declineRecovery = true;
  }

  protected override async onChatRecovery(
    ctx: Parameters<Think["onChatRecovery"]>[0]
  ): ReturnType<Think["onChatRecovery"]> {
    return this.#declineRecovery
      ? { continue: false }
      : super.onChatRecovery(ctx);
  }

  #chatResponses: { status: string; error?: string }[] = [];

  override onChatResponse(result: { status: string; error?: string }): void {
    this.#chatResponses.push({
      status: result.status,
      ...(result.error !== undefined && { error: result.error })
    });
  }

  /** What `onChatResponse` was called with, in this isolate. */
  chatResponsesForTest(): { status: string; error?: string }[] {
    return this.#chatResponses;
  }

  /**
   * From now on, a reply is given up after `maxAttempts` attempts, and its
   * tab is told `terminalMessage`.
   */
  giveUpAfterForTest(maxAttempts: number, terminalMessage: string): void {
    this.chatRecovery = { maxAttempts, terminalMessage };
  }

  /**
   * As `giveUpAfterForTest` with errors classified `transient`, kept for
   * the objects that start after this one; and the object is reset ONCE at
   * the moment a reply is given up (inside `onExhausted`), so the give-up
   * is made again by an object that saw no model call.
   */
  giveUpAcrossAResetForTest(maxAttempts: number, terminalMessage: string) {
    this.ctx.storage.kv.put(GIVE_UP_KEY, {
      maxAttempts,
      terminalMessage,
      resetOwed: true
    });
    this.#restoreGiveUpForTest();
  }

  /** The stored give-up settings, applied to this object. */
  #restoreGiveUpForTest(): boolean {
    const kept = this.ctx.storage.kv.get<{
      maxAttempts: number;
      terminalMessage: string;
      resetOwed: boolean;
    }>(GIVE_UP_KEY);
    if (!kept) return false;
    this.classifyChatError = () => "transient";
    this.chatRecovery = {
      maxAttempts: kept.maxAttempts,
      terminalMessage: kept.terminalMessage,
      onExhausted: async () => {
        const now = this.ctx.storage.kv.get<typeof kept>(GIVE_UP_KEY);
        if (!now?.resetOwed) return;
        // Stored first, so the reset happens once.
        this.ctx.storage.kv.put(GIVE_UP_KEY, { ...now, resetOwed: false });
        await this.ctx.storage.sync();
        this.ctx.abort("test: reset at the give-up");
      }
    };
    return true;
  }

  /** Whether this object started with stored give-up settings. */
  readonly #gaveUpSettings = this.#restoreGiveUpForTest();

  /** Whether the reset at the give-up has happened. */
  resetAtGiveUpDoneForTest(): boolean {
    return (
      this.#gaveUpSettings &&
      this.ctx.storage.kv.get<{ resetOwed: boolean }>(GIVE_UP_KEY)
        ?.resetOwed === false
    );
  }

  /**
   * The next `count` model calls say nothing, and a call that says nothing
   * for `stallMs` is a stall. The time is the subject: a stall is a model
   * call that stays silent that long.
   */
  staySilentForTest(count: number, stallMs: number): void {
    silentCalls = count;
    this.chatStreamStallTimeoutMs = stallMs;
  }

  /**
   * From now on, `onChatError` returns the error in the app's words, or an
   * error that says `as`.
   */
  rewordErrorsForTest(as?: string): void {
    this.ctx.storage.kv.put("test:reword-errors", as ?? true);
  }

  /** What `onChatError` was called with, in this isolate. */
  chatErrorsForTest(): ChatErrorSeen[] {
    return this.#chatErrors;
  }

  /** A question through `saveMessages`, run to its end; how it ended. */
  async saveForTest(text: string): Promise<string> {
    const result = await this.saveMessages([
      {
        id: `u-${crypto.randomUUID()}`,
        role: "user",
        parts: [{ type: "text", text }]
      } as UIMessage
    ]);
    return result.status;
  }

  /** From now on, assembling the system prompt throws. */
  failSystemPromptForTest(): void {
    this.ctx.storage.kv.put("test:system-fails", true);
  }

  override getSystemPrompt(): string {
    if (this.ctx.storage.kv.get<boolean>("test:system-fails")) {
      throw new Error("no prompt today");
    }
    return super.getSystemPrompt();
  }

  #hold: "before" | "after" | undefined;
  #runHeld = false;

  /**
   * The next action run in this isolate waits until a reset: before its
   * side effect, or after it and before the action returns.
   */
  holdNextRunForTest(at: "before" | "after"): void {
    this.#hold = at;
  }

  /** Every action run waits before its side effect, in every isolate. */
  holdEveryRunForTest(): void {
    this.ctx.storage.kv.put(HOLD_ALWAYS_KEY, true);
  }

  /** Whether an action run waits in this isolate. */
  runHeldForTest(): boolean {
    return this.#runHeld;
  }

  /** `actionLedgerPendingRetryLeaseMs` from the next start. */
  retryLeaseForTest(ms: number): void {
    this.ctx.storage.kv.put(LEASE_KEY, ms);
  }

  #actionReads = 0;

  /**
   * From now on the app offers its actions for the next `reads` reads of
   * `getActions()` and no longer after that.
   */
  offerActionsForReadsForTest(reads: number): void {
    this.#actionReads = 0;
    this.ctx.storage.kv.put(ACTIONS_OFFERED_FOR_KEY, reads);
  }

  override getActions(): Record<string, Action> {
    const offeredFor = this.ctx.storage.kv.get<number>(ACTIONS_OFFERED_FOR_KEY);
    if (offeredFor !== undefined && this.#actionReads++ >= offeredFor) {
      return {};
    }
    const run = async ({ amount }: { amount: number }) => {
      // Held before the side effect: once (this isolate), or on every run.
      if (this.#hold === "before" || this.ctx.storage.kv.get(HOLD_ALWAYS_KEY)) {
        this.#hold = undefined;
        this.#runHeld = true;
        await new Promise(() => {});
      }
      const count = (this.ctx.storage.kv.get<number>(COUNT_KEY) ?? 0) + 1;
      this.ctx.storage.kv.put(COUNT_KEY, count);
      // Held after the side effect, before the action returns.
      if (this.#hold === "after") {
        this.#hold = undefined;
        this.#runHeld = true;
        await new Promise(() => {});
      }
      return { charged: amount };
    };
    return {
      charge: action({
        description: "Charge the card",
        approvalSummary: "Charge the customer's card",
        approvalRisk: "high",
        permissions: ["billing:charge"],
        inputSchema: z.object({ amount: z.number() }),
        approval: true,
        execute: run
      }),
      receipt: action({
        description: "Send a receipt",
        inputSchema: z.object({ amount: z.number() }),
        execute: ({ amount }, ctx) => {
          ctx.attachReply({ type: "receipt", amount });
          // @ts-expect-error: a value that is not an attachment is ignored
          ctx.attachReply("not an attachment");
          return { sent: true };
        }
      }),
      maybePauseCharge: action({
        description: "Charge the card, after a human approves a large amount",
        kind: "durable-pause",
        // Parks only above 10.
        approval: ({ input }) => input.amount > 10,
        inputSchema: z.object({ amount: z.number() }),
        execute: run
      }),
      keyedPauseCharge: action({
        description: "Charge the card once per key, after a human approves",
        kind: "durable-pause",
        idempotencyKey: ({ input }) => `charge-${input.amount}`,
        inputSchema: z.object({ amount: z.number() }),
        execute: run
      }),
      pauseCharge: action({
        description: "Charge the card after a human approves",
        kind: "durable-pause",
        // Computed from the input.
        permissions: ({ input }) => [`billing:charge:${input.amount}`],
        inputSchema: z.object({ amount: z.number() }),
        execute: run
      })
    };
  }

  override authorizeTurn(ctx: TurnContext): ActionAuthorizationDecision {
    this.ctx.storage.kv.put(GRANT_CONTEXT_KEY, {
      trigger: ctx.trigger ?? null,
      hasSignal: ctx.abortSignal instanceof AbortSignal,
      ...(ctx.abortSignal?.aborted && { aborted: true })
    });
    const grant = this.ctx.storage.kv.get<string[]>(GRANT_KEY);
    return grant === undefined
      ? true
      : { allowed: true, grantedPermissions: grant };
  }

  override async onStart(): Promise<void> {
    const lease = this.ctx.storage.kv.get<number>(LEASE_KEY);
    if (lease !== undefined) this.actionLedgerPendingRetryLeaseMs = lease;
    if (this.ctx.storage.kv.get<boolean>(SWEEP_KEY)) {
      this.actionLedgerRetention = {
        ...this.actionLedgerRetention,
        settledMs: 0
      };
    }
  }

  /** Keep settled ledger rows for no time from the next start. */
  sweepSettledForTest(): void {
    this.ctx.storage.kv.put(SWEEP_KEY, true);
  }

  /** The action ledger's rows. */
  ledgerRowsForTest(): number {
    return this.tasks.peekList({ definition: "__cf_think_action_effect" })
      .length;
  }

  override beforeToolCall(ctx: ToolCallContext): ToolCallDecision | void {
    const amount = this.ctx.storage.kv.get<number>(REWRITE_KEY);
    if (amount === undefined || ctx.toolName !== "charge") return;
    return { action: "allow", input: { amount } };
  }

  /** Rewrite each `charge` call's input to this amount. */
  rewriteForTest(amount: number): void {
    this.ctx.storage.kv.put(REWRITE_KEY, amount);
  }

  /** The permissions the next turn is granted; `undefined` grants all. */
  grantForTest(permissions: string[] | undefined): void {
    if (permissions === undefined) this.ctx.storage.kv.delete(GRANT_KEY);
    else this.ctx.storage.kv.put(GRANT_KEY, permissions);
  }

  async toolOutputs(): Promise<unknown[]> {
    return this.messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        "toolCallId" in part && "output" in part ? [part.output] : []
      )
    );
  }

  /** What `authorizeTurn` was last told about its turn. */
  grantContext():
    | { trigger: string | null; hasSignal: boolean; aborted?: true }
    | undefined {
    return this.ctx.storage.kv.get(GRANT_CONTEXT_KEY);
  }

  /**
   * What a released Think left for a durable-pause action it parked: the
   * decision run (`actpause_…`, parked on the decision definition) and the
   * reply whose tool call ended with `{ status: "paused", executionId }`.
   */
  async seedReleasedPauseForTest(amount: number): Promise<string> {
    const executionId = `actpause_${crypto.randomUUID()}`;
    const toolCallId = `call-${crypto.randomUUID()}`;
    await parkDecision(this.tasks, {
      id: executionId,
      input: {
        kind: "action",
        action: "pauseCharge",
        toolCallId,
        requestId: null,
        input: { amount }
      },
      descriptor: {
        requestId: "",
        toolCallId,
        action: "pauseCharge",
        summary: "Charge the card after a human approves",
        input: { amount },
        permissions: [],
        kind: "durable-pause"
      }
    });
    await this.addMessages([
      {
        id: `user-${toolCallId}`,
        role: "user",
        parts: [{ type: "text", text: `pause and charge ${amount}` }]
      },
      {
        id: `reply-${toolCallId}`,
        role: "assistant",
        parts: [
          {
            type: "tool-pauseCharge",
            toolCallId,
            state: "output-available",
            input: { amount },
            output: {
              status: "paused",
              executionId,
              action: "pauseCharge",
              message: "This action is awaiting human approval."
            }
          }
        ]
      } as UIMessage
    ]);
    return executionId;
  }

  /** The conversation as stored, oldest first: each id, role and text. */
  async storedMessagesForTest(): Promise<
    Array<{ id: string; role: string; text: string }>
  > {
    const history = (await this.session.getHistory()) as UIMessage[];
    return history.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.parts
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("")
    }));
  }

  /**
   * A user message under `id`, by one of the programmatic ways in, run to
   * its end.
   */
  async askUnderIdForTest(
    by: "chat" | "saveMessages" | "submitMessages",
    id: string,
    text: string
  ): Promise<void> {
    const message = {
      id,
      role: "user",
      parts: [{ type: "text", text }]
    } as UIMessage;
    if (by === "chat") return this.chat(message, quiet);
    if (by === "saveMessages") {
      await this.saveMessages([message]);
      return;
    }
    const { submissionId } = await this.submitMessages([message]);
    await this.waitForSubmission(submissionId);
  }

  /** A question as a submission, not waited for: its id. */
  async submitForTest(text: string): Promise<string> {
    const { submissionId } = await this.submitMessages([
      { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }
    ]);
    return submissionId;
  }

  /** A submission's status and the error it reports. */
  async submissionForTest(
    submissionId: string
  ): Promise<{ status?: string; error?: string }> {
    const found = await this.inspectSubmission(submissionId);
    return { status: found?.status, error: found?.error };
  }

  /**
   * How old a running submission may be and still be recovered after a
   * reset, for every agent of this class until set back (the class's own
   * setting, which outlives a reset).
   */
  submissionsGoStaleAfterForTest(ms: number): number {
    const before = ThinkActionsAgent.submissionRecoveryStaleMs;
    ThinkActionsAgent.submissionRecoveryStaleMs = ms;
    return before;
  }

  /** A question as a submission, run to its end: the error it reports. */
  async submissionErrorForTest(text: string): Promise<string | undefined> {
    const { submissionId } = await this.submitMessages([
      { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }
    ]);
    await this.waitForSubmission(submissionId);
    return (await this.inspectSubmission(submissionId))?.error;
  }

  /** From now on, each turn asks for telemetry under that spelling. */
  async askForTelemetryForTest(
    spelling: "telemetry" | "experimental_telemetry"
  ): Promise<void> {
    this.ctx.storage.kv.put("test:telemetry", spelling);
  }

  #telemetryStarts: string[] = [];

  /** The function ids the turn's telemetry was started under. */
  async telemetryStartsForTest(): Promise<string[]> {
    return this.#telemetryStarts;
  }

  override beforeTurn(): TurnConfig | void {
    const spelling = this.ctx.storage.kv.get<
      "telemetry" | "experimental_telemetry"
    >("test:telemetry");
    if (spelling === undefined) return;
    // The app's own integration hears the model call start, under the
    // function id the app named.
    const settings = {
      isEnabled: true,
      functionId: "billing-turn",
      integrations: [
        {
          onStart: (event: { functionId?: string }) => {
            this.#telemetryStarts.push(event.functionId ?? "");
          }
        }
      ]
    } as unknown as NonNullable<TurnConfig["telemetry"]>;
    return { [spelling]: settings };
  }

  async say(text: string): Promise<void> {
    await this.chat(text, quiet);
  }

  /**
   * One `chat()` call, and what its callback heard besides chunks, in
   * order: `start`, then `done`, `error` or `interrupted`.
   */
  async chatOutcomesForTest(text: string | null): Promise<string[]> {
    const heard: string[] = [];
    // No text: a new reply over the history as it stands.
    await this.chat(text ?? [], {
      onStart: () => void heard.push("start"),
      onEvent() {},
      onDone: () => void heard.push("done"),
      onError: () => void heard.push("error"),
      onInterrupted: () => void heard.push("interrupted")
    });
    return heard;
  }

  /**
   * The next `count` "break midway" calls fail after half an answer: with
   * an error part in the stream, or by the stream itself breaking.
   */
  breakMidwayForTest(count: number, how: "in band" | "throws"): void {
    breaksMidway = count;
    breaksByThrowing = how === "throws";
  }

  /** The next `count` model calls lose their connection. */
  loseConnectionsForTest(count: number): void {
    lostConnections = count;
  }

  /** The next `count` model calls get the provider's 503. */
  failWithProvider503ForTest(
    count: number,
    message = "Service Unavailable"
  ): void {
    providerUnavailable = count;
    providerMessage = message;
  }

  /** A question through `chat()`: what its `onError` was told, if called. */
  /**
   * Replaces this object's storage with what a think@0.24.0 root left
   * (a dump the release wrote).
   * Returns what the storage is made of then, so a test can see the
   * release's storage is there before the restart.
   */
  async seedReleasedStorageForTest(): Promise<StorageShape> {
    await seedReleaseStorage(this.ctx, releasedThinkStorage as ReleaseDump);
    // Written before the isolate ends, as a deploy finds it.
    await this.ctx.storage.sync();
    return storageShape(this.ctx);
  }

  /** Ends the isolate as a deploy does: the next call starts this version. */
  async endIsolateForTest(): Promise<void> {
    // The release's alarm, set in the call that ends the isolate: it
    // fires in the version that starts next, not in this one.
    await armReleaseAlarm(this.ctx, releasedThinkStorage as ReleaseDump);
    this.ctx.abort("test: the upgrade");
  }

  /** Whether work is waiting to run: an alarm whose time has come. */
  async workIsWaitingForTest(): Promise<boolean> {
    return alarmIsDue(this.ctx);
  }

  /**
   * As `seedReleasedStorageForTest`, with a compaction over the first
   * exchange and a message stored in continuation chunks added in the
   * release's own table shapes (the recorded object had neither).
   */
  async seedReleasedRowsForTest(): Promise<{
    compacted: string[];
    chunked: { id: string; content: string };
  }> {
    const { dump, compacted, chunked } = withSessionsExtras(
      releasedThinkStorage as ReleaseDump
    );
    await seedReleaseStorage(this.ctx, dump);
    await this.ctx.storage.sync();
    return { compacted, chunked };
  }

  /**
   * One of the fixture's upgrade methods on this agent's sub-agent `name`,
   * its answer as JSON. A sub-agent has no alarm of its own: it is seeded
   * with the release's rows and no alarm, and its isolate ends with its
   * parent's (`endIsolateForTest` on the parent).
   */
  async inSubAgentForTest(
    name: string,
    method:
      | "seedReleasedRowsInSubAgentForTest"
      | "heldRowsForTest"
      | "historyForTest"
      | "instanceIdForTest"
      | "releasedProgressLeftForTest"
      | "say"
  ): Promise<string> {
    const child = await this.subAgent(ThinkActionsAgent, name);
    if (method === "say") {
      await child.say("hello");
      return "null";
    }
    const answer = await child[method]();
    return typeof answer === "string" ? answer : JSON.stringify(answer);
  }

  /**
   * As `inSubAgentForTest`, one level further down: the method runs on
   * sub-agent `name` of this agent's sub-agent `via`.
   */
  async inNestedSubAgentForTest(
    via: string,
    name: string,
    method: Parameters<ThinkActionsAgent["inSubAgentForTest"]>[1]
  ): Promise<string> {
    const child = await this.subAgent(ThinkActionsAgent, via);
    return child.inSubAgentForTest(name, method);
  }

  /**
   * What is left of the recovery progress the release counted: the rows of
   * its table (null when the table is gone) and whether its key is there.
   */
  async releasedProgressLeftForTest(): Promise<{
    rows: number | null;
    key: boolean;
  }> {
    const sql = this.ctx.storage.sql;
    const table =
      sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cf_agents_chat_progress'"
        )
        .toArray().length > 0;
    return {
      rows: table
        ? sql.exec("SELECT 1 FROM cf_agents_chat_progress").toArray().length
        : null,
      key: this.ctx.storage.kv.get("cf:chat-recovery:progress") !== undefined
    };
  }

  /** Made when this instance was: another value after the isolate ended. */
  readonly #instanceId = crypto.randomUUID();

  /** Which instance of the object answers: it changes when the isolate ends. */
  async instanceIdForTest(): Promise<string> {
    return this.#instanceId;
  }

  /** As `seedReleasedRowsForTest`, for a sub-agent: the dump without its alarm. */
  async seedReleasedRowsInSubAgentForTest(): Promise<{
    compacted: string[];
    chunked: { id: string; content: string };
    /** Read in this call, after the seeding: nothing has restored it. */
    storedAsFacet: boolean;
  }> {
    const { dump, compacted, chunked } = withSessionsExtras(
      releasedThinkStorage as ReleaseDump
    );
    // The three keys that say which sub-agent this is stay this object's
    // own: the seeding empties the key-value store, and without the flag
    // the next start would take this object for a root.
    const identity = SUB_AGENT_IDENTITY_KEYS.map(
      (key) => [key, this.ctx.storage.kv.get(key)] as const
    );
    await seedReleaseStorage(this.ctx, { ...dump, alarm: null });
    for (const [key, value] of identity) {
      if (value !== undefined) this.ctx.storage.kv.put(key, value);
    }
    await this.ctx.storage.sync();
    return {
      compacted,
      chunked,
      storedAsFacet: this.ctx.storage.kv.get("cf_agents_is_facet") === true
    };
  }

  /** Every row of this object's Sessions and Streams tables. */
  async heldRowsForTest(): Promise<string> {
    // As JSON: a row's values are not all of a type a stub returns.
    return JSON.stringify(heldRows(this.ctx));
  }

  /** The history a turn would read: each message whole, in order. */
  async historyForTest(): Promise<string> {
    return JSON.stringify(await this.session.getHistory());
  }

  /**
   * In a sub-agent: the storage a think@0.24.0 Think that was a sub-agent
   * left. The three keys that say whose sub-agent this is stay its own.
   */
  async seedReleasedSubAgentStorageForTest(): Promise<void> {
    await seedReleaseStorage(
      this.ctx,
      releasedThinkSubAgentStorage as ReleaseDump,
      {
        keepKey: (key) =>
          key === "cf_agents_facet_name" ||
          key === "cf_agents_is_facet" ||
          key === "cf_agents_parent_path"
      }
    );
    await this.ctx.storage.sync();
  }

  /** In a sub-agent: ends its isolate, as a deploy does. */
  async endSubAgentIsolateForTest(): Promise<void> {
    this.ctx.abort("test: the upgrade");
  }

  /**
   * One step of the sub-agent shape test on this agent's sub-agent `name`;
   * the answer as JSON. `busy` asks this root too: a sub-agent's wakes are
   * its root's.
   */
  async subAgentShapeStepForTest(
    name: string,
    step: "seed" | "end" | "turn" | "busy" | "shape"
  ): Promise<string> {
    if (step === "busy") {
      const dueWakes =
        this.ctx.storage.sql
          .exec<{ n: number }>(
            `SELECT COUNT(*) AS n FROM cf_agents_jobs
             WHERE (capability LIKE 'cf:facet-wake%'
               OR (capability = 'tasks' AND payload LIKE '%owner_path_key%'))
               AND time <= ?`,
            Date.now()
          )
          .toArray()[0]?.n ?? 0;
      if ((await alarmIsDue(this.ctx)) || dueWakes > 0) return "true";
    }
    const child = await this.subAgent(ThinkActionsAgent, name);
    if (step === "seed") {
      await child.seedReleasedSubAgentStorageForTest();
      return "null";
    }
    if (step === "end") {
      await child.endSubAgentIsolateForTest();
      return "null";
    }
    if (step === "turn")
      return JSON.stringify(await child.saveForTest("a question"));
    if (step === "busy")
      return JSON.stringify(await child.workIsWaitingForTest());
    return JSON.stringify(await child.storageShapeForTest());
  }

  /**
   * What this object's storage is made of (the Workspace's tables and
   * this fixture's own keys aside).
   */
  async storageShapeForTest(): Promise<StorageShape> {
    return storageShape(this.ctx, {
      ignoreTable: (name) =>
        name.startsWith("vfs_") ||
        name.startsWith("_vfs_") ||
        name === "computer_execution_runtime",
      // This fixture's own keys.
      ignoreKey: (key) => key.startsWith("test:")
    });
  }

  async chatErrorTextForTest(text: string | null): Promise<string | undefined> {
    let told: string | undefined;
    // No text: a new reply over the history as it stands.
    await this.chat(text ?? [], {
      onStart() {},
      onEvent() {},
      onDone() {},
      onError(error) {
        told = error;
      }
    });
    return told;
  }

  /** A question through `saveMessages`: what the call returns. */
  async saveResultForTest(
    text: string
  ): Promise<{ status: string; error?: string }> {
    const result = await this.saveMessages([
      { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }
    ]);
    return {
      status: result.status,
      ...("error" in result &&
        typeof result.error === "string" && { error: result.error })
    };
  }

  /** How many assistant messages the conversation holds. */
  async assistantMessagesForTest(): Promise<number> {
    return (await this.session.getHistory()).filter(
      (message) => message.role === "assistant"
    ).length;
  }

  modelCallsForTest(): number {
    return modelCalls;
  }

  /** From now on, the app's classifyChatError names every error `as`. */
  classifyErrorsAsForTest(
    as: "fatal" | "transient" | "rate_limit" | "context_overflow"
  ): void {
    this.classifyChatError = () => as;
  }

  /**
   * The decision runs still kept. Think keeps a decision's run until its
   * report has run to the end.
   */
  decisionRunsKeptForTest(): number {
    return this.tasks.peekList({ definition: DECISION_TASK }).length;
  }

  /** Ends this object once its writes are stored. */
  async resetStoredForTest(): Promise<void> {
    await this.ctx.storage.sync();
    this.ctx.abort("test: reset");
  }

  /** Ends this object, so the next call meets a fresh isolate. */
  resetForTest(): void {
    this.ctx.abort("test: reset");
  }

  attachmentsForTest(requestId?: string): unknown[] {
    return this.replyAttachments(requestId);
  }

  charged(): number {
    return this.ctx.storage.kv.get<number>(COUNT_KEY) ?? 0;
  }

  async toolStates(): Promise<string[]> {
    return this.messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        "toolCallId" in part ? [String(part.state)] : []
      )
    );
  }

  /**
   * The text written after the call's part in the message that holds it:
   * what the model said while the call waited.
   */
  textAfterCallForTest(toolCallId: string): string[] {
    for (const message of this.messages) {
      const index = message.parts.findIndex(
        (part) => "toolCallId" in part && part.toolCallId === toolCallId
      );
      if (index === -1) continue;
      return message.parts
        .slice(index + 1)
        .flatMap((part) => (part.type === "text" ? [part.text] : []));
    }
    return [];
  }

  // Read when the object is built, before the transcript is hydrated.
  override hydrationByteBudget: number =
    this.ctx.storage.kv.get<number>(HYDRATION_KEY) ?? 32 * 1024 * 1024;

  /** `hydrationByteBudget` from the next start. */
  hydrationBudgetForTest(bytes: number): void {
    this.ctx.storage.kv.put(HYDRATION_KEY, bytes);
  }

  /** The output of a call as stored, read from the whole history. */
  async storedOutputForTest(toolCallId: string): Promise<unknown> {
    const history = (await this.session.getHistory()) as UIMessage[];
    for (const message of history) {
      for (const part of message.parts) {
        if ("toolCallId" in part && part.toolCallId === toolCallId) {
          return (part as { output?: unknown }).output;
        }
      }
    }
    return undefined;
  }

  /** The text stored after a call in its message, from the whole history. */
  async storedTextAfterCallForTest(toolCallId: string): Promise<string[]> {
    const history = (await this.session.getHistory()) as UIMessage[];
    for (const message of history) {
      const index = message.parts.findIndex(
        (part) => "toolCallId" in part && part.toolCallId === toolCallId
      );
      if (index === -1) continue;
      return message.parts
        .slice(index + 1)
        .flatMap((part) => (part.type === "text" ? [part.text] : []));
    }
    return [];
  }

  /** The stored transcript, as a tab holds it. */
  messagesForTest(): UIMessage[] {
    return this.messages;
  }

  async lastText(): Promise<string> {
    const last = this.messages[this.messages.length - 1];
    return last.parts
      .flatMap((p) => (p.type === "text" ? [p.text] : []))
      .join("");
  }
}
